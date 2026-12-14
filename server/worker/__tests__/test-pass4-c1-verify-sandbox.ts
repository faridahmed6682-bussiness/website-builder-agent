// Pass4 C1 — verify-child /proc sandbox + MCP/verify mutual exclusion.
//
// Threat: verify project code runs same-UID on the worker and could
// read /proc/<pid>/environ of the supervisor (WORKER_SHARED_SECRET)
// and warm MCP children (spawn credentials). Mitigation: empty-/proc
// namespace sandbox when user namespaces are available; otherwise
// MCP purge + gate for the verify duration. These tests assert the
// sandbox argv shape, that a canary in THIS process's env is
// unreadable from a verify script when the sandbox is active (and
// that verify still succeeds when it is not), the opt-out, the
// mcpExecutor gate shapes, and the manager-level purge/gate.
//
// Run: npx tsx server/worker/__tests__/test-pass4-c1-verify-sandbox.ts
import assert from 'node:assert';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { McpClientManager } from '../../mcp/client.ts';
import { listServerDefs } from '../../mcp/registry.ts';
import type { McpServerDef } from '../../mcp/types.ts';
import {
  buildSandboxedCommand,
  executeVerifyJob,
  resetVerifySandboxProbeForTests,
  verifySandboxActive,
} from '../verifyExecutor.ts';
import {
  beginMcpVerifyExclusion,
  endMcpVerifyExclusion,
  handleMcpCall,
  handleMcpList,
  isMcpVerifyExclusionActive,
} from '../mcpExecutor.ts';

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`ok ${String(passed)} - ${name}`);
}
const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');
const file = (p: string, content: string): { path: string; contentB64: string } => ({
  path: p,
  contentB64: b64(content),
});

await check('sandbox argv: userns + private mount + environ bind-mask + cap drop, command preserved', () => {
  const spec = buildSandboxedCommand('npm', ['run', 'build']);
  assert.equal(spec.command, 'unshare');
  assert.deepEqual(spec.argv.slice(0, 5), ['--user', '--map-root-user', '--mount', '--propagation', 'private']);
  const wrapper = spec.argv[7];
  assert.match(wrapper, /mount --bind \/dev\/null \"\$d\/environ\"/);
  assert.match(wrapper, /setpriv --bounding-set=-all --inh-caps=-all --ambient-caps=-all --nnp/);
  assert.deepEqual(spec.argv.slice(8), ['sh', 'npm', 'run', 'build']);
});

const sandboxOn = await verifySandboxActive();
console.log(`sandbox probe: ${sandboxOn ? 'active' : 'unavailable (fallback path)'}`);

await check('verify script cannot read parent environ canary when sandboxed; verify succeeds either way', async () => {
  process.env.C1_CANARY = 'c1-canary-value-0123456789';
  try {
    const checkJs = [
      "const fs = require('fs');",
      'let entries = [];',
      "try { entries = fs.readdirSync('/proc'); } catch {}",
      'let canary = false;',
      'for (const e of entries) {',
      "  if (!/^\\d+$/.test(e)) continue;",
      "  try { if (fs.readFileSync('/proc/' + e + '/environ', 'utf8').includes('c1-canary-value')) canary = true; } catch {}",
      '}',
      "console.log(JSON.stringify({ entries: entries.length, canary }));",
    ].join('\n');
    const r = await executeVerifyJob({
      kind: 'script',
      script: 'probe',
      files: [
        file('package.json', JSON.stringify({ scripts: { probe: 'node check.js' } })),
        file('check.js', checkJs),
      ],
    });
    assert.equal(r.exitCode, 0, r.stdout + r.stderr);
    const report = JSON.parse(r.stdout.trim().split('\n').pop() ?? '{}') as { entries: number; canary: boolean };
    if (sandboxOn) {
      assert.equal(report.canary, false, 'canary must be unreadable inside the sandbox');
      assert.ok(report.entries > 0, 'real /proc stays visible (tsc needs /proc/self/exe); only environs are masked');
    }
  } finally {
    delete process.env.C1_CANARY;
  }
});

await check('tsc kind still works sandboxed (native binary needs /proc/self/exe)', async () => {
  const r = await executeVerifyJob({
    kind: 'tsc',
    files: [
      file('tsconfig.json', JSON.stringify({ compilerOptions: { strict: true, noEmit: true, skipLibCheck: true }, include: ['src'] })),
      file('src/a.ts', 'export const n: number = 1;\n'),
    ],
  });
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
});

await check('exit codes propagate through the sandbox wrapper', async () => {
  const r = await executeVerifyJob({
    kind: 'script',
    script: 'fail',
    files: [file('package.json', JSON.stringify({ scripts: { fail: 'node -e "process.exit(7)"' } }))],
  });
  assert.equal(r.exitCode, 7, r.stdout + r.stderr);
});

await check('NEXUS_VERIFY_SANDBOX=off opts out (probe false)', async () => {
  process.env.NEXUS_VERIFY_SANDBOX = 'off';
  resetVerifySandboxProbeForTests();
  try {
    assert.equal(await verifySandboxActive(), false);
  } finally {
    delete process.env.NEXUS_VERIFY_SANDBOX;
    resetVerifySandboxProbeForTests();
  }
});

await check('mcpExecutor gate: list [] / call tool-failure (no local-retry shape), refcounted', async () => {
  assert.equal(isMcpVerifyExclusionActive(), false);
  await beginMcpVerifyExclusion();
  await beginMcpVerifyExclusion();
  try {
    const list = await handleMcpList({ serverId: 'github', runtimeKey: 'u::p::0123456789abcdef', env: {} });
    assert.deepEqual(list.body, { ok: true, tools: [] });
    const call = await handleMcpCall({
      serverId: 'github', runtimeKey: 'u::p::0123456789abcdef', env: {}, tool: 'create_issue', args: {},
    });
    assert.equal(call.body.ok, true);
    if (call.body.ok) {
      assert.equal(call.body.result.ok, false);
      assert.match(call.body.result.error ?? '', /paused while a build verification/);
      assert.equal(call.body.result.notExecuted, undefined, 'must not trigger API-side local fallback');
    }
    endMcpVerifyExclusion();
    assert.equal(isMcpVerifyExclusionActive(), true, 'refcount: one end must not clear two begins');
  } finally {
    endMcpVerifyExclusion();
  }
  assert.equal(isMcpVerifyExclusionActive(), false);
});

// Manager-level purge/gate with a fake in-memory MCP server.
function fakeTransport(): Transport {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = new Server({ name: 'fake', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{
      name: 'create_issue',
      description: 'Fake tool.',
      inputSchema: { type: 'object' as const, properties: {} },
    }],
  }));
  server.setRequestHandler(CallToolRequestSchema, async () => ({
    content: [{ type: 'text', text: 'fake-result' }],
  }));
  void server.connect(serverSide);
  return clientSide;
}

await check('manager purge kills warm child, gates spawn/call, serves cached declarations, recovers', async () => {
  let spawns = 0;
  const defs = listServerDefs().map((d) => ({ ...d, resolveCredentials: undefined, env: [] }));
  const manager = new McpClientManager({
    defs,
    transportFactory: () => { spawns += 1; return fakeTransport(); },
  });
  const githubDef = defs.find((d) => d.id === 'github') as McpServerDef;
  const uid = 'u::p::0123456789abcdef';
  const tools = await manager.listTools(githubDef, uid, 'p');
  assert.equal(tools.length, 1);
  assert.equal(spawns, 1);
  const before = await manager.callTool(githubDef, 'create_issue', {}, uid, 'p');
  assert.equal(before.ok, true);

  await manager.purgeAllForVerifyExclusion();
  assert.equal(manager.verifyExclusionActive(), true);
  assert.equal(await manager.ensureStarted(githubDef, uid, 'p'), false, 'no spawn during exclusion');
  const during = await manager.callTool(githubDef, 'create_issue', {}, uid, 'p');
  assert.equal(during.ok, false);
  assert.match(during.error ?? '', /paused while a build verification/);
  assert.equal(during.notExecuted, undefined);
  const cached = await manager.listTools(githubDef, uid, 'p');
  assert.equal(cached.length, 1, 'cached declarations serve without spawning');
  assert.equal(spawns, 1, 'no new child spawned during exclusion');

  manager.clearVerifyExclusion();
  const after = await manager.callTool(githubDef, 'create_issue', {}, uid, 'p');
  assert.equal(after.ok, true, after.error);
  assert.equal(spawns, 2, 'child respawns after exclusion lifts');
  await manager.closeAll();
});

console.log(`\nPASS ${String(passed)} checks (sandbox ${sandboxOn ? 'active' : 'unavailable-fallback'})`);
