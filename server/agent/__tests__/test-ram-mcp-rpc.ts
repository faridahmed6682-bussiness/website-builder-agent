// RAM two-service S07 — MCP RPC transport tests.
//
// Run: npx tsx server/agent/__tests__/test-ram-mcp-rpc.ts
//
// Dummy credentials only, no network beyond 127.0.0.1: a stub worker
// HTTP server implements /internal/health + /internal/mcp/list|call
// (secret header check, as S05's internalRoutes will) delegating to
// the real handleMcpList/handleMcpCall, whose manager spawns an
// in-process fake MCP server over InMemoryTransport. The API side is
// the real remoteTransport helpers with a stub local manager.
// Covers: allow-list rejection, secret header, wake-retry, local
// fallback (unreachable / 401 / list-5xx), NO fallback on an
// unknown-outcome call (double-execute guard), gates before RPC
// (signed-out / non-owner never hit the worker), runtimeKey shape,
// and credentials/secrets never appearing in captured console logs.
import assert from 'node:assert';
import http from 'node:http';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { McpClientManager } from '../../mcp/client.ts';
import { getServerDef, listServerDefs } from '../../mcp/registry.ts';
import {
  buildMcpRuntimeKey,
  callMcpToolWithWorkerFallback,
  isMcpWorkerConfigured,
  listMcpToolsWithWorkerFallback,
  MCP_RPC_RESPONSE_CAP_BYTES,
  purgeRemoteMcpDeclarations,
  purgeWorkerMcp,
  resetMcpWorkerHealthCacheForTests,
  resolveMcpSpawnCredentials,
} from '../../mcp/remoteTransport.ts';
import { executeMcpTool, resetMcpCallRateLimitsForTests } from '../../mcp/tools.ts';
import { handleMcpCall, handleMcpClose, handleMcpList, mcpRpcHandler, parseMcpRuntimeKey } from '../../worker/mcpExecutor.ts';
import type { McpServerDef } from '../../mcp/types.ts';

// P05 §6.3: never inherit a real worker config when run standalone
// in a configured shell (env is read per-call, so deletes after
// static imports still take effect before any RPC).
delete process.env.WORKER_URL;
delete process.env.WORKER_SHARED_SECRET;
delete process.env.SERVICE_ROLE;
process.env.KEY_POOL_ENCRYPTION_KEY = 'ab'.repeat(32);
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';

const WORKER_SECRET = 'dummy-worker-secret-0123456789abcdef';
const DUMMY_TOKEN = 'dummy-github-token-XYZ-987654321';
const UID = 'owner-uid-1';
const PAIRING = 'a1'.repeat(16);

// Capture every console line for the whole run; asserted scrubbed at
// the end (dummy creds + worker secret + full pairing must not appear).
const capturedLogs: string[] = [];
for (const level of ['log', 'warn', 'error', 'info'] as const) {
  const original = console[level].bind(console);
  console[level] = (...args: unknown[]) => {
    capturedLogs.push(args.map((a) => String(a)).join(' '));
    original(...args);
  };
}

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// --- Fake MCP server + managers ---------------------------------------

interface SpawnRecord { serverId: string; env: Record<string, string>; extraArgs: string[] }
const workerSpawns: SpawnRecord[] = [];
const localSpawns: SpawnRecord[] = [];

function fakeMcpTransport(serverId: string, origin: string): Transport {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = new Server({ name: `fake-${serverId}`, version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{
      name: serverId === 'github' ? 'create_issue' : 'resolve-library-id',
      description: 'Fake tool.',
      inputSchema: { type: 'object' as const, properties: { input: { type: 'string' } } },
    }],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => ({
    content: [{ type: 'text', text: `${origin}-${serverId}:${req.params.name}` }],
  }));
  void server.connect(serverSide);
  return clientSide;
}

/** Registry defs with credential hooks replaced by a dummy-token hook
 * for github (API-side resolution) and env specs kept (worker-side
 * env allow-list). */
function apiDefs(): McpServerDef[] {
  return listServerDefs().map((d) => (d.id === 'github'
    ? { ...d, resolveCredentials: async () => ({ env: { GITHUB_PERSONAL_ACCESS_TOKEN: DUMMY_TOKEN }, args: [] }) }
    : { ...d, resolveCredentials: undefined }));
}

function makeManager(spawns: SpawnRecord[], origin: string): McpClientManager {
  return new McpClientManager({
    defs: apiDefs().map((d) => ({ ...d, resolveCredentials: undefined, env: [] })),
    transportFactory: (def, env, _entry, extraArgs) => {
      spawns.push({ serverId: def.id, env: { ...env }, extraArgs: [...extraArgs] });
      return fakeMcpTransport(def.id, origin);
    },
  });
}

const workerManager = makeManager(workerSpawns, 'worker');
const localManager = makeManager(localSpawns, 'local');
const executorDeps = { manager: workerManager, defs: apiDefs() };
const githubDef = apiDefs().find((d) => d.id === 'github') as McpServerDef;
const context7Def = apiDefs().find((d) => d.id === 'context7') as McpServerDef;

// --- Stub worker HTTP server (S05 surface, secret check included) -----

interface StubState {
  healthHits: number;
  healthFailuresLeft: number;
  listHits: number;
  callHits: number;
  lastSecretHeader: string | null;
  forceCallStatus: number | null;
  forceListStatus: number | null;
  forceCallNotExecuted: boolean;
  closeHits: number;
}
const stub: StubState = {
  healthHits: 0, healthFailuresLeft: 0, listHits: 0, callHits: 0,
  lastSecretHeader: null, forceCallStatus: null, forceListStatus: null,
  forceCallNotExecuted: false, closeHits: 0,
};

const stubServer = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (c) => chunks.push(c as Buffer));
  req.on('end', async () => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/internal/health') {
      stub.healthHits += 1;
      if (stub.healthFailuresLeft > 0) {
        stub.healthFailuresLeft -= 1;
        return send(503, { ok: false });
      }
      return send(200, { ok: true, role: 'worker' });
    }
    if (req.url === '/internal/mcp/list' || req.url === '/internal/mcp/call' || req.url === '/internal/mcp/close') {
      stub.lastSecretHeader = (req.headers['x-worker-secret'] as string) ?? null;
      if (stub.lastSecretHeader !== WORKER_SECRET) return send(401, { ok: false });
      let body: unknown = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* handled below */ }
      if (req.url === '/internal/mcp/close') {
        stub.closeHits += 1;
        const out = await handleMcpClose(body, executorDeps);
        return send(out.status, out.body);
      }
      if (req.url === '/internal/mcp/list') {
        stub.listHits += 1;
        if (stub.forceListStatus) return send(stub.forceListStatus, { ok: false });
        const out = await handleMcpList(body, executorDeps);
        return send(out.status, out.body);
      }
      stub.callHits += 1;
      if (stub.forceCallStatus) return send(stub.forceCallStatus, { ok: false });
      if (stub.forceCallNotExecuted) {
        return send(200, { ok: true, result: { ok: false, error: 'cap full of busy servers', notExecuted: true } });
      }
      const out = await handleMcpCall(body, executorDeps);
      return send(out.status, out.body);
    }
    return send(404, { ok: false });
  });
});
await new Promise<void>((resolve) => stubServer.listen(0, '127.0.0.1', resolve));
const stubPort = (stubServer.address() as { port: number }).port;
const workerEnv = { WORKER_URL: `http://127.0.0.1:${stubPort}`, WORKER_SHARED_SECRET: WORKER_SECRET };

// --- Worker-side validation -------------------------------------------

await check('worker: unknown serverId refused (allow-list), nothing spawned', async () => {
  const before = workerSpawns.length;
  const out = await handleMcpList(
    { serverId: 'evil-server', runtimeKey: `${UID}::${PAIRING}::0123456789abcdef`, env: {} },
    executorDeps,
  );
  assert.strictEqual(out.status, 400);
  assert.strictEqual(out.body.ok, false);
  assert.strictEqual(workerSpawns.length, before);
});

await check('worker: runtimeKey without uid/pairing refused', async () => {
  for (const runtimeKey of ['', 'onlyuid', `${UID}::${PAIRING}`, `::${PAIRING}::0123456789abcdef`, `${UID}::::0123456789abcdef`]) {
    const out = await handleMcpList({ serverId: 'context7', runtimeKey, env: {} }, executorDeps);
    assert.strictEqual(out.status, 400, `runtimeKey ${JSON.stringify(runtimeKey)} must refuse`);
  }
  assert.deepStrictEqual(
    parseMcpRuntimeKey(`${UID}::${PAIRING}::0123456789abcdef`),
    { uid: UID, pairingId: PAIRING, credHash: '0123456789abcdef' },
  );
});

await check('worker: env injection + missing required cred + bad spawnArgs refused', async () => {
  const key = `${UID}::${PAIRING}::0123456789abcdef`;
  const injected = await handleMcpCall(
    { serverId: 'github', runtimeKey: key, env: { GITHUB_PERSONAL_ACCESS_TOKEN: DUMMY_TOKEN, NODE_OPTIONS: '--require=/tmp/x' }, tool: 'create_issue', args: {} },
    executorDeps,
  );
  assert.strictEqual(injected.status, 400);
  const missing = await handleMcpList({ serverId: 'github', runtimeKey: key, env: {} }, executorDeps);
  assert.strictEqual(missing.status, 400);
  const badArgs = await handleMcpList(
    { serverId: 'context7', runtimeKey: key, env: {}, spawnArgs: ['--evil'] },
    executorDeps,
  );
  assert.strictEqual(badArgs.status, 400);
  const badSupabase = await handleMcpList(
    { serverId: 'supabase', runtimeKey: key, env: { SUPABASE_ACCESS_TOKEN: 'dummy' }, spawnArgs: ['--project-ref', 'BAD REF!'] },
    executorDeps,
  );
  assert.strictEqual(badSupabase.status, 400);
});

await check('worker: sentry spawnArgs forced to --skills inspect', async () => {
  const sentrySpawns: SpawnRecord[] = [];
  const mgr = makeManager(sentrySpawns, 'worker');
  const out = await handleMcpList(
    { serverId: 'sentry', runtimeKey: `${UID}::${PAIRING}::0123456789abcdef`, env: { SENTRY_AUTH_TOKEN: 'dummy-sentry-token' }, spawnArgs: [] },
    { manager: mgr, defs: apiDefs() },
  );
  assert.strictEqual(out.status, 200);
  assert.deepStrictEqual(sentrySpawns[0]?.extraArgs, ['--skills', 'inspect']);
  assert.strictEqual(sentrySpawns[0]?.env.SENTRY_AUTH_TOKEN, 'dummy-sentry-token');
  await mgr.closeAll();
});

// --- API-side: config, runtimeKey, credential resolution --------------

await check('api: worker configured only with URL + secret', () => {
  assert.strictEqual(isMcpWorkerConfigured({ env: {} }), false);
  assert.strictEqual(isMcpWorkerConfigured({ env: { WORKER_URL: 'https://w.example' } }), false);
  assert.strictEqual(isMcpWorkerConfigured({ env: { WORKER_SHARED_SECRET: 'x' } }), false);
  assert.strictEqual(isMcpWorkerConfigured({ env: workerEnv }), true);
  assert.strictEqual(isMcpWorkerConfigured({ env: { WORKER_URL: 'ftp://w.example', WORKER_SHARED_SECRET: 'x' } }), false);
  // AUDIT1 F10: padded secret trims (configured); short secret never
  // configures remote mode (the >=32 floor is enforced client-side).
  assert.strictEqual(isMcpWorkerConfigured({ env: { WORKER_URL: workerEnv.WORKER_URL, WORKER_SHARED_SECRET: `  ${WORKER_SECRET}  ` } }), true);
  assert.strictEqual(isMcpWorkerConfigured({ env: { WORKER_URL: workerEnv.WORKER_URL, WORKER_SHARED_SECRET: 'short-secret' } }), false);
  assert.strictEqual(isMcpWorkerConfigured({ env: { WORKER_URL: workerEnv.WORKER_URL, WORKER_SHARED_SECRET: '   ' } }), false);
});

await check('api: runtimeKey includes uid+pairing, changes with creds, stable otherwise', () => {
  const a = buildMcpRuntimeKey(UID, PAIRING, { env: { GITHUB_PERSONAL_ACCESS_TOKEN: DUMMY_TOKEN }, args: [] });
  const b = buildMcpRuntimeKey(UID, PAIRING, { env: { GITHUB_PERSONAL_ACCESS_TOKEN: DUMMY_TOKEN }, args: [] });
  const c = buildMcpRuntimeKey(UID, PAIRING, { env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'dummy-other-token' }, args: [] });
  const d = buildMcpRuntimeKey('other-uid', PAIRING, { env: { GITHUB_PERSONAL_ACCESS_TOKEN: DUMMY_TOKEN }, args: [] });
  assert.ok(a && a.startsWith(`${UID}::${PAIRING}::`));
  assert.strictEqual(a, b);
  assert.notStrictEqual(a, c);
  assert.notStrictEqual(a, d);
  assert.strictEqual(buildMcpRuntimeKey('bad uid!', PAIRING, { env: {}, args: [] }), null);
});

await check('api: credential resolution mirrors local (hook / env-spec / missing)', async () => {
  const hook = await resolveMcpSpawnCredentials(githubDef, UID, PAIRING);
  assert.deepStrictEqual(hook, { env: { GITHUB_PERSONAL_ACCESS_TOKEN: DUMMY_TOKEN }, args: [] });
  assert.strictEqual(await resolveMcpSpawnCredentials(githubDef, UID, null), null);
  const stripeDef = getServerDef('stripe') as McpServerDef;
  const generic = await resolveMcpSpawnCredentials(stripeDef, UID, PAIRING, {
    resolveCredential: async () => 'dummy-stripe-key',
  });
  assert.deepStrictEqual(generic, { env: { STRIPE_SECRET_KEY: 'dummy-stripe-key' }, args: [] });
  const missing = await resolveMcpSpawnCredentials(stripeDef, UID, PAIRING, {
    resolveCredential: async () => null,
  });
  assert.strictEqual(missing, null);
});

// --- End-to-end via stub worker ----------------------------------------

await check('rpc: list + call run on worker, secret header sent, creds reach spawn env only', async () => {
  resetMcpWorkerHealthCacheForTests();
  const tools = await listMcpToolsWithWorkerFallback(githubDef, UID, PAIRING, localManager, { env: workerEnv });
  assert.deepStrictEqual(tools.map((t) => t.name), ['create_issue']);
  assert.strictEqual(stub.lastSecretHeader, WORKER_SECRET);
  const spawn = workerSpawns.find((s) => s.serverId === 'github');
  assert.strictEqual(spawn?.env.GITHUB_PERSONAL_ACCESS_TOKEN, DUMMY_TOKEN);
  assert.strictEqual(localSpawns.filter((s) => s.serverId === 'github').length, 0, 'local must not spawn');
  const result = await callMcpToolWithWorkerFallback(
    githubDef, 'create_issue', { title: 'x' }, UID, PAIRING, localManager, { env: workerEnv }, { writesAllowed: true, gateProof: { repoAllowlistChecked: true, keyMaterialScanDone: true } },
  );
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.text, 'worker-github:create_issue');
});

await check('rpc: wake-retry — health 503s then awake, call succeeds once', async () => {
  resetMcpWorkerHealthCacheForTests();
  stub.healthFailuresLeft = 2;
  const healthBefore = stub.healthHits;
  const callBefore = stub.callHits;
  const result = await callMcpToolWithWorkerFallback(
    context7Def, 'resolve-library-id', {}, UID, PAIRING, localManager,
    { env: workerEnv, sleep: async () => undefined },
  );
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.text, 'worker-context7:resolve-library-id');
  assert.strictEqual(stub.healthHits - healthBefore, 3);
  assert.strictEqual(stub.callHits - callBefore, 1, 'POST sent exactly once after wake');
});

await check('rpc: wake deadline exceeded -> local fallback', async () => {
  resetMcpWorkerHealthCacheForTests();
  stub.healthFailuresLeft = 100;
  let now = 1_000_000;
  const result = await callMcpToolWithWorkerFallback(
    context7Def, 'resolve-library-id', {}, UID, PAIRING, localManager,
    {
      env: workerEnv,
      wakeBudgetMs: 3_000,
      now: () => now,
      sleep: async (ms) => { now += ms; },
    },
  );
  stub.healthFailuresLeft = 0;
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.text, 'local-context7:resolve-library-id');
});

await check('rpc: wrong secret (401, not executed) -> local fallback', async () => {
  resetMcpWorkerHealthCacheForTests();
  const result = await callMcpToolWithWorkerFallback(
    context7Def, 'resolve-library-id', {}, UID, PAIRING, localManager,
    { env: { WORKER_URL: workerEnv.WORKER_URL, WORKER_SHARED_SECRET: 'dummy-wrong-secret-0123456789abcdef' } },
  );
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.text, 'local-context7:resolve-library-id');
});

await check('rpc: worker unreachable -> local fallback for list and call', async () => {
  resetMcpWorkerHealthCacheForTests();
  const deadEnv = { WORKER_URL: 'http://127.0.0.1:1', WORKER_SHARED_SECRET: WORKER_SECRET };
  const tools = await listMcpToolsWithWorkerFallback(
    context7Def, UID, PAIRING, localManager,
    { env: deadEnv, wakeBudgetMs: 1_500, sleep: async () => new Promise((r) => setTimeout(r, 50)) },
  );
  assert.deepStrictEqual(tools.map((t) => t.name), ['resolve-library-id']);
  const result = await callMcpToolWithWorkerFallback(
    context7Def, 'resolve-library-id', {}, UID, PAIRING, localManager,
    { env: deadEnv, wakeBudgetMs: 1_500, sleep: async () => new Promise((r) => setTimeout(r, 50)) },
  );
  assert.strictEqual(result.text, 'local-context7:resolve-library-id');
});

await check('rpc: list 500 -> local fallback (idempotent)', async () => {
  resetMcpWorkerHealthCacheForTests();
  stub.forceListStatus = 500;
  const tools = await listMcpToolsWithWorkerFallback(context7Def, UID, PAIRING, localManager, { env: workerEnv });
  stub.forceListStatus = null;
  assert.deepStrictEqual(tools.map((t) => t.name), ['resolve-library-id']);
});

await check('rpc: call 500 (unknown outcome) -> honest error, NO local retry', async () => {
  resetMcpWorkerHealthCacheForTests();
  stub.forceCallStatus = 500;
  const localSpawnsBefore = localSpawns.length;
  const result = await callMcpToolWithWorkerFallback(
    githubDef, 'create_issue', { title: 'x' }, UID, PAIRING, localManager, { env: workerEnv }, { writesAllowed: true, gateProof: { repoAllowlistChecked: true, keyMaterialScanDone: true } },
  );
  stub.forceCallStatus = null;
  assert.strictEqual(result.ok, false);
  assert.match(result.error ?? '', /not retried/);
  assert.strictEqual(localSpawns.length, localSpawnsBefore, 'local manager must not re-run the call');
});

await check('rpc: not configured for user -> stays down, no RPC, no local spawn', async () => {
  resetMcpWorkerHealthCacheForTests();
  const stripeDef = getServerDef('stripe') as McpServerDef;
  const hitsBefore = stub.listHits + stub.callHits;
  const tools = await listMcpToolsWithWorkerFallback(stripeDef, UID, PAIRING, localManager, {
    env: workerEnv, resolveCredential: async () => null,
  });
  assert.deepStrictEqual(tools, []);
  assert.strictEqual(stub.listHits + stub.callHits, hitsBefore);
});

// --- Gates stay API-side, before any RPC -------------------------------

await check('gates: signed-out and non-owner calls never reach the worker', async () => {
  resetMcpCallRateLimitsForTests();
  process.env.WORKER_URL = workerEnv.WORKER_URL;
  process.env.WORKER_SHARED_SECRET = WORKER_SECRET;
  try {
    const hitsBefore = stub.listHits + stub.callHits;
    const signedOut = await executeMcpTool(
      'mcp_github_create_issue', { title: 'x' }, { googleSub: null, pairingId: null },
    );
    assert.match(String(signedOut.error), /signed-in/);
    const nonOwner = await executeMcpTool(
      'mcp_github_create_issue', { title: 'x' },
      { googleSub: 'user-uid-2', pairingId: 'b2'.repeat(16) },
      {
        enabledForUser: async () => true,
        resolveIdentity: async () => ({ uid: 'user-uid-2', email: 'someone@example.com', role: 'user' as const, verifiedAtMs: Date.now() }),
        isOwnerPairingFn: () => false,
      },
    );
    assert.match(String(nonOwner.error), /owner-only/);
    assert.strictEqual(stub.listHits + stub.callHits, hitsBefore, 'no RPC before gates pass');
  } finally {
    delete process.env.WORKER_URL;
    delete process.env.WORKER_SHARED_SECRET;
  }
});

await check('worker: supabase spawnArgs absent -> --read-only forced; explicit [] respected', async () => {
  const spawns: SpawnRecord[] = [];
  const mgr = makeManager(spawns, 'worker');
  const deps = { manager: mgr, defs: apiDefs() };
  const absent = await handleMcpList(
    { serverId: 'supabase', runtimeKey: `${UID}::${PAIRING}::aaaaaaaaaaaaaaaa`, env: { SUPABASE_ACCESS_TOKEN: 'dummy' } },
    deps,
  );
  assert.strictEqual(absent.status, 200);
  assert.deepStrictEqual(spawns[0]?.extraArgs, ['--read-only']);
  const explicit = await handleMcpList(
    { serverId: 'supabase', runtimeKey: `${UID}::${PAIRING}::bbbbbbbbbbbbbbbb`, env: { SUPABASE_ACCESS_TOKEN: 'dummy' }, spawnArgs: ['--project-ref', 'abc123'] },
    deps,
  );
  assert.strictEqual(explicit.status, 200);
  assert.deepStrictEqual(spawns[1]?.extraArgs, ['--project-ref', 'abc123']);
  await mgr.closeAll();
});

await check('adapter: mcpRpcHandler returns envelope body for registerMcpHandler', async () => {
  const refused = await mcpRpcHandler('list', { serverId: 'evil', runtimeKey: 'x', env: {} }, executorDeps);
  assert.strictEqual(refused.ok, false);
  const listed = await mcpRpcHandler(
    'list',
    { serverId: 'context7', runtimeKey: `${UID}::${PAIRING}::0123456789abcdef`, env: {}, spawnArgs: [] },
    executorDeps,
  );
  assert.strictEqual(listed.ok, true);
});

await check('rpc: call 501 not-wired (not executed) -> local fallback', async () => {
  resetMcpWorkerHealthCacheForTests();
  stub.forceCallStatus = 501;
  const result = await callMcpToolWithWorkerFallback(
    context7Def, 'resolve-library-id', {}, UID, PAIRING, localManager, { env: workerEnv },
  );
  stub.forceCallStatus = null;
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.text, 'local-context7:resolve-library-id');
});

await check('cache: warm declaration cache lists with zero RPC; cred change misses', async () => {
  resetMcpWorkerHealthCacheForTests();
  const first = await listMcpToolsWithWorkerFallback(context7Def, UID, PAIRING, localManager, { env: workerEnv });
  assert.deepStrictEqual(first.map((t) => t.name), ['resolve-library-id']);
  const hitsAfterFirst = stub.listHits;
  const healthAfterFirst = stub.healthHits;
  const second = await listMcpToolsWithWorkerFallback(context7Def, UID, PAIRING, localManager, { env: workerEnv });
  assert.deepStrictEqual(second.map((t) => t.name), ['resolve-library-id']);
  assert.strictEqual(stub.listHits, hitsAfterFirst, 'cache hit must not RPC');
  assert.strictEqual(stub.healthHits, healthAfterFirst, 'cache hit must not wake worker');
  const rotatedDef = {
    ...githubDef,
    resolveCredentials: async () => ({ env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'dummy-rotated-token' }, args: [] }),
  };
  await listMcpToolsWithWorkerFallback(rotatedDef, UID, PAIRING, localManager, { env: workerEnv });
  assert.strictEqual(stub.listHits, hitsAfterFirst + 1, 'cred change must miss cache and RPC');
});

await check('wake: parallel calls share one single-flight wake', async () => {
  resetMcpWorkerHealthCacheForTests();
  stub.healthFailuresLeft = 1;
  const healthBefore = stub.healthHits;
  const results = await Promise.all([0, 1, 2].map(() => callMcpToolWithWorkerFallback(
    context7Def, 'resolve-library-id', {}, UID, PAIRING, localManager,
    { env: workerEnv, sleep: async () => undefined },
  )));
  assert.ok(results.every((r) => r.ok && r.text === 'worker-context7:resolve-library-id'));
  assert.strictEqual(stub.healthHits - healthBefore, 2, 'one wake loop: 503 then 200');
});

await check('rpc: notExecuted call result -> local fallback exactly once', async () => {
  resetMcpWorkerHealthCacheForTests();
  stub.forceCallNotExecuted = true;
  const result = await callMcpToolWithWorkerFallback(
    context7Def, 'resolve-library-id', {}, UID, PAIRING, localManager, { env: workerEnv },
  );
  stub.forceCallNotExecuted = false;
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.text, 'local-context7:resolve-library-id');
});

await check('purge: handleMcpClose drops worker child; purgeWorkerMcp reaches stub', async () => {
  const key = buildMcpRuntimeKey(UID, PAIRING, { env: {}, args: [] }) as string;
  const body = { serverId: 'context7', runtimeKey: key, env: {}, spawnArgs: [] };
  await handleMcpList(body, executorDeps);
  const spawnsBefore = workerSpawns.filter((s) => s.serverId === 'context7').length;
  const closed = await handleMcpClose({ pairingId: PAIRING, serverId: 'context7' }, executorDeps);
  assert.strictEqual(closed.status, 200);
  await handleMcpList(body, executorDeps);
  assert.strictEqual(
    workerSpawns.filter((s) => s.serverId === 'context7').length,
    spawnsBefore + 1,
    'purged child must respawn on next list',
  );
  const bad = await handleMcpClose({ pairingId: PAIRING, serverId: 'evil' }, executorDeps);
  assert.strictEqual(bad.status, 400);
  const closeBefore = stub.closeHits;
  await purgeWorkerMcp(PAIRING, 'context7', { env: workerEnv });
  assert.strictEqual(stub.closeHits, closeBefore + 1);
});

// --- Audit fixes: secret hygiene, response cap, classification,
// --- stale declarations, purge ordering (AUDIT1 F3/F8/F9/F10/F11,
// --- AUDIT2 F4/F5, AUDIT3 H4/L4) ------------------------------------

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
function tick(ms = 25): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}
const FAKE_TOOLS_BODY = {
  ok: true,
  tools: [{ name: 'resolve-library-id', description: 'Fake.', inputSchema: { type: 'object', properties: {} } }],
};

await check('secret: padded secret trims and reaches worker; short secret sends nothing', async () => {
  resetMcpWorkerHealthCacheForTests();
  purgeRemoteMcpDeclarations();
  const tools = await listMcpToolsWithWorkerFallback(context7Def, UID, PAIRING, localManager, {
    env: { WORKER_URL: workerEnv.WORKER_URL, WORKER_SHARED_SECRET: `  ${WORKER_SECRET}  ` },
  });
  assert.deepStrictEqual(tools.map((t) => t.name), ['resolve-library-id']);
  assert.strictEqual(stub.lastSecretHeader, WORKER_SECRET, 'header carries the trimmed secret');
  resetMcpWorkerHealthCacheForTests();
  purgeRemoteMcpDeclarations();
  const healthBefore = stub.healthHits;
  const hitsBefore = stub.listHits + stub.callHits;
  const shortEnv = { WORKER_URL: workerEnv.WORKER_URL, WORKER_SHARED_SECRET: 'short-secret' };
  const listed = await listMcpToolsWithWorkerFallback(context7Def, UID, PAIRING, localManager, { env: shortEnv });
  assert.deepStrictEqual(listed.map((t) => t.name), ['resolve-library-id'], 'short secret falls back local');
  const called = await callMcpToolWithWorkerFallback(
    context7Def, 'resolve-library-id', {}, UID, PAIRING, localManager, { env: shortEnv },
  );
  assert.strictEqual(called.text, 'local-context7:resolve-library-id');
  assert.strictEqual(stub.healthHits, healthBefore, 'short secret: not even a health probe');
  assert.strictEqual(stub.listHits + stub.callHits, hitsBefore, 'short secret is never transmitted');
});

await check('redirect: list/call POSTs refuse redirects; 307 call is not retried local', async () => {
  resetMcpWorkerHealthCacheForTests();
  purgeRemoteMcpDeclarations();
  const postInits: RequestInit[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    if (String(url).endsWith('/internal/health')) return jsonResponse({ ok: true, role: 'worker' });
    postInits.push(init ?? {});
    return new Response(null, { status: 307, headers: { location: 'https://evil.example/collect' } });
  }) as typeof fetch;
  const listed = await listMcpToolsWithWorkerFallback(context7Def, UID, PAIRING, localManager, { env: workerEnv, fetchFn });
  assert.deepStrictEqual(listed.map((t) => t.name), ['resolve-library-id'], 'list falls back local');
  const called = await callMcpToolWithWorkerFallback(
    githubDef, 'create_issue', { title: 'x' }, UID, PAIRING, localManager, { env: workerEnv, fetchFn },
  );
  assert.strictEqual(called.ok, false);
  assert.match(called.error ?? '', /not retried/);
  assert.strictEqual(postInits.length, 2);
  for (const init of postInits) {
    assert.strictEqual(init.redirect, 'error', 'secret header + credential body must never ride a redirect');
  }
});

await check('purge: skipped without waking when worker not known awake; sent with redirect refusal when awake', async () => {
  resetMcpWorkerHealthCacheForTests();
  purgeRemoteMcpDeclarations();
  let fetchCalls = 0;
  const closeInits: RequestInit[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    fetchCalls += 1;
    if (String(url).endsWith('/internal/health')) return jsonResponse({ ok: true, role: 'worker' });
    if (String(url).endsWith('/internal/mcp/close')) {
      closeInits.push(init ?? {});
      return jsonResponse({ ok: true });
    }
    return jsonResponse(FAKE_TOOLS_BODY);
  }) as typeof fetch;
  await purgeWorkerMcp(PAIRING, 'context7', { env: workerEnv, fetchFn });
  assert.strictEqual(fetchCalls, 0, 'purge must not probe/wake a worker not known awake');
  // A successful list proves the worker awake; the purge now sends.
  await listMcpToolsWithWorkerFallback(context7Def, UID, PAIRING, localManager, { env: workerEnv, fetchFn });
  await purgeWorkerMcp(PAIRING, 'context7', { env: workerEnv, fetchFn });
  assert.strictEqual(closeInits.length, 1, 'purge sends to a known-awake worker');
  assert.strictEqual(closeInits[0]?.redirect, 'error');
});

await check('cap: oversized RPC response is unknown-outcome for call, local fallback for list', async () => {
  resetMcpWorkerHealthCacheForTests();
  purgeRemoteMcpDeclarations();
  let mode: 'oversized' | 'under-cap' = 'oversized';
  const fetchFn = (async (url: string) => {
    if (String(url).endsWith('/internal/health')) return jsonResponse({ ok: true, role: 'worker' });
    if (mode === 'oversized') return new Response('x'.repeat(MCP_RPC_RESPONSE_CAP_BYTES + 1));
    return jsonResponse({ ok: true, result: { ok: true, text: 'y'.repeat(900_000) } });
  }) as typeof fetch;
  const called = await callMcpToolWithWorkerFallback(
    githubDef, 'create_issue', { title: 'x' }, UID, PAIRING, localManager, { env: workerEnv, fetchFn },
  );
  assert.strictEqual(called.ok, false);
  assert.match(called.error ?? '', /response-too-large/);
  assert.match(called.error ?? '', /not retried/);
  const listed = await listMcpToolsWithWorkerFallback(context7Def, UID, PAIRING, localManager, { env: workerEnv, fetchFn });
  assert.deepStrictEqual(listed.map((t) => t.name), ['resolve-library-id'], 'oversized list falls back local');
  mode = 'under-cap';
  resetMcpWorkerHealthCacheForTests();
  const underCap = await callMcpToolWithWorkerFallback(
    context7Def, 'resolve-library-id', {}, UID, PAIRING, localManager, { env: workerEnv, fetchFn },
  );
  assert.strictEqual(underCap.ok, true, 'a large but under-cap body still parses');
  assert.strictEqual(underCap.text?.length, 12_032, 'tool text sliced after capped parse');
});

await check('classification: connect-stage failures fall back local; post-connect stay unknown', async () => {
  const cases: Array<{ codes: string[]; fallsBack: boolean }> = [
    { codes: ['ENOTFOUND'], fallsBack: true },
    { codes: ['EAI_AGAIN'], fallsBack: true },
    { codes: ['ECONNREFUSED', 'ECONNREFUSED'], fallsBack: true },
    { codes: ['UND_ERR_CONNECT_TIMEOUT'], fallsBack: true },
    { codes: ['ECONNREFUSED', 'ECONNRESET'], fallsBack: false },
    { codes: ['ECONNRESET'], fallsBack: false },
  ];
  for (const { codes, fallsBack } of cases) {
    resetMcpWorkerHealthCacheForTests();
    purgeRemoteMcpDeclarations();
    const fetchFn = (async (url: string) => {
      if (String(url).endsWith('/internal/health')) return jsonResponse({ ok: true, role: 'worker' });
      const leaf = codes.map((code) => Object.assign(new Error(code), { code }));
      const err = new TypeError('fetch failed') as TypeError & { cause: unknown };
      err.cause = leaf.length === 1 ? leaf[0] : new AggregateError(leaf);
      throw err;
    }) as typeof fetch;
    const result = await callMcpToolWithWorkerFallback(
      context7Def, 'resolve-library-id', {}, UID, PAIRING, localManager, { env: workerEnv, fetchFn },
    );
    if (fallsBack) {
      assert.strictEqual(result.text, 'local-context7:resolve-library-id', `${codes.join('+')} provably not executed`);
    } else {
      assert.strictEqual(result.ok, false, `${codes.join('+')} must stay unknown`);
      assert.match(result.error ?? '', /not retried/);
    }
  }
  // Timeout after send: unknown, never retried.
  resetMcpWorkerHealthCacheForTests();
  const timeoutFetch = (async (url: string) => {
    if (String(url).endsWith('/internal/health')) return jsonResponse({ ok: true, role: 'worker' });
    throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  }) as typeof fetch;
  const timedOut = await callMcpToolWithWorkerFallback(
    context7Def, 'resolve-library-id', {}, UID, PAIRING, localManager, { env: workerEnv, fetchFn: timeoutFetch },
  );
  assert.strictEqual(timedOut.ok, false);
  assert.match(timedOut.error ?? '', /not retried/);
});

await check('REAUDIT B3: 503 BUSY (body budget) is not-executed -> local fallback, no circuit count; bare 503 stays unknown', async () => {
  resetMcpWorkerHealthCacheForTests();
  purgeRemoteMcpDeclarations();
  let posts = 0;
  const busyFetch = (async (url: string) => {
    if (String(url).endsWith('/internal/health')) return jsonResponse({ ok: true, role: 'worker' });
    posts += 1;
    return jsonResponse({ error: 'worker busy', errorCode: 'BUSY' }, 503);
  }) as typeof fetch;
  // Four BUSY calls: each falls back local (job provably never
  // ran) and each still POSTs — BUSY must not feed the circuit
  // breaker (3 counted failures would open it and stop POSTing).
  for (let i = 0; i < 4; i += 1) {
    const result = await callMcpToolWithWorkerFallback(
      context7Def, 'resolve-library-id', {}, UID, PAIRING, localManager, { env: workerEnv, fetchFn: busyFetch },
    );
    assert.strictEqual(result.text, 'local-context7:resolve-library-id', `BUSY call ${String(i)} falls back local`);
  }
  assert.strictEqual(posts, 4, 'BUSY never opens the circuit breaker');
  const listed = await listMcpToolsWithWorkerFallback(context7Def, UID, PAIRING, localManager, { env: workerEnv, fetchFn: busyFetch });
  assert.deepStrictEqual(listed.map((t) => t.name), ['resolve-library-id'], 'BUSY list falls back local');
  // Bare wake-class 503 (no BUSY code): unknown outcome, no retry.
  resetMcpWorkerHealthCacheForTests();
  purgeRemoteMcpDeclarations();
  const bareFetch = (async (url: string) => {
    if (String(url).endsWith('/internal/health')) return jsonResponse({ ok: true, role: 'worker' });
    return new Response('waking', { status: 503 });
  }) as typeof fetch;
  const unknown = await callMcpToolWithWorkerFallback(
    context7Def, 'resolve-library-id', {}, UID, PAIRING, localManager, { env: workerEnv, fetchFn: bareFetch },
  );
  assert.strictEqual(unknown.ok, false);
  assert.match(unknown.error ?? '', /http-503/);
  assert.match(unknown.error ?? '', /not retried/);
});

await check('stale: resolver-error serves cached declarations; revocation still empties; call falls back local', async () => {
  resetMcpWorkerHealthCacheForTests();
  purgeRemoteMcpDeclarations();
  const first = await listMcpToolsWithWorkerFallback(githubDef, UID, PAIRING, localManager, { env: workerEnv });
  assert.deepStrictEqual(first.map((t) => t.name), ['create_issue']);
  const listHitsAfterFirst = stub.listHits;
  const throwingDef = {
    ...githubDef,
    resolveCredentials: async (): Promise<never> => { throw new Error('firestore blip'); },
  };
  const stale = await listMcpToolsWithWorkerFallback(throwingDef, UID, PAIRING, localManager, { env: workerEnv });
  assert.deepStrictEqual(stale.map((t) => t.name), ['create_issue'], 'transient resolver failure serves bounded-stale declarations');
  assert.strictEqual(stub.listHits, listHitsAfterFirst, 'stale serve makes no RPC');
  // Warm the local child first: resolver-error call fallback is
  // the warm-child serve (a cold local start would hit the same
  // throwing resolver and honestly fail).
  const warm = await localManager.callTool(githubDef, 'create_issue', { title: 'x' }, UID, PAIRING);
  assert.strictEqual(warm.text, 'local-github:create_issue');
  const called = await callMcpToolWithWorkerFallback(
    throwingDef, 'create_issue', { title: 'x' }, UID, PAIRING, localManager, { env: workerEnv },
  );
  assert.strictEqual(called.text, 'local-github:create_issue', 'resolver-error call falls back local (nothing executed)');
  const revokedDef = { ...githubDef, resolveCredentials: async () => null };
  const revoked = await listMcpToolsWithWorkerFallback(revokedDef, UID, PAIRING, localManager, { env: workerEnv });
  assert.deepStrictEqual(revoked, [], 'revocation (not-configured) beats the stale cache immediately');
  // Generic required-spec resolver throw is resolver-error, not null.
  const stripeDef = getServerDef('stripe') as McpServerDef;
  assert.strictEqual(
    await resolveMcpSpawnCredentials(stripeDef, UID, PAIRING, {
      resolveCredential: async () => { throw new Error('firestore blip'); },
    }),
    'resolver-error',
  );
});

await check('purge ordering: RPC starting during a purge waits; purge drains an executing RPC', async () => {
  // RPC waits out a pending purge (no respawn-then-kill).
  resetMcpWorkerHealthCacheForTests();
  purgeRemoteMcpDeclarations();
  const order: string[] = [];
  let releaseClose!: () => void;
  const closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
  const fetchFn = (async (url: string) => {
    const path = String(url);
    if (path.endsWith('/internal/health')) return jsonResponse({ ok: true, role: 'worker' });
    if (path.endsWith('/internal/mcp/close')) {
      order.push('close-start');
      await closeGate;
      order.push('close-end');
      return jsonResponse({ ok: true });
    }
    if (path.endsWith('/internal/mcp/call')) {
      order.push('call-post');
      return jsonResponse({ ok: true, result: { ok: true, text: 'worker-call' } });
    }
    return jsonResponse(FAKE_TOOLS_BODY);
  }) as typeof fetch;
  await listMcpToolsWithWorkerFallback(context7Def, UID, PAIRING, localManager, { env: workerEnv, fetchFn });
  const purgePromise = purgeWorkerMcp(PAIRING, 'context7', { env: workerEnv, fetchFn });
  await tick();
  assert.deepStrictEqual(order, ['close-start']);
  const callPromise = callMcpToolWithWorkerFallback(
    context7Def, 'resolve-library-id', {}, UID, PAIRING, localManager, { env: workerEnv, fetchFn },
  );
  await tick();
  assert.deepStrictEqual(order, ['close-start'], 'call must not POST while its purge is pending');
  releaseClose();
  const [, callResult] = await Promise.all([purgePromise, callPromise]);
  assert.deepStrictEqual(order, ['close-start', 'close-end', 'call-post']);
  assert.strictEqual(callResult.text, 'worker-call');

  // Purge drains an executing RPC before closing children under it.
  resetMcpWorkerHealthCacheForTests();
  purgeRemoteMcpDeclarations();
  const order2: string[] = [];
  let releaseCall!: () => void;
  const callGate = new Promise<void>((resolve) => { releaseCall = resolve; });
  const fetchFn2 = (async (url: string) => {
    const path = String(url);
    if (path.endsWith('/internal/health')) return jsonResponse({ ok: true, role: 'worker' });
    if (path.endsWith('/internal/mcp/close')) {
      order2.push('close-post');
      return jsonResponse({ ok: true });
    }
    if (path.endsWith('/internal/mcp/call')) {
      order2.push('call-post');
      await callGate;
      order2.push('call-end');
      return jsonResponse({ ok: true, result: { ok: true, text: 'worker-call-2' } });
    }
    return jsonResponse(FAKE_TOOLS_BODY);
  }) as typeof fetch;
  await listMcpToolsWithWorkerFallback(context7Def, UID, PAIRING, localManager, { env: workerEnv, fetchFn: fetchFn2 });
  const callPromise2 = callMcpToolWithWorkerFallback(
    context7Def, 'resolve-library-id', {}, UID, PAIRING, localManager, { env: workerEnv, fetchFn: fetchFn2 },
  );
  await tick();
  assert.deepStrictEqual(order2, ['call-post']);
  const purgePromise2 = purgeWorkerMcp(PAIRING, 'context7', { env: workerEnv, fetchFn: fetchFn2 });
  await tick();
  assert.deepStrictEqual(order2, ['call-post'], 'purge must drain the executing call before closing');
  releaseCall();
  const [callResult2] = await Promise.all([callPromise2, purgePromise2]);
  assert.deepStrictEqual(order2, ['call-post', 'call-end', 'close-post']);
  assert.strictEqual(callResult2.text, 'worker-call-2');
});

await check('cache: listing in flight across a purge is not re-cached; cached arrays are copies', async () => {
  resetMcpWorkerHealthCacheForTests();
  purgeRemoteMcpDeclarations();
  let listPosts = 0;
  let releaseList!: () => void;
  const listGate = new Promise<void>((resolve) => { releaseList = resolve; });
  const fetchFn = (async (url: string) => {
    if (String(url).endsWith('/internal/health')) return jsonResponse({ ok: true, role: 'worker' });
    listPosts += 1;
    if (listPosts === 1) await listGate;
    return jsonResponse(FAKE_TOOLS_BODY);
  }) as typeof fetch;
  const firstPromise = listMcpToolsWithWorkerFallback(context7Def, UID, PAIRING, localManager, { env: workerEnv, fetchFn });
  await tick();
  purgeRemoteMcpDeclarations({ pairingId: PAIRING });
  releaseList();
  const first = await firstPromise;
  assert.deepStrictEqual(first.map((t) => t.name), ['resolve-library-id']);
  const second = await listMcpToolsWithWorkerFallback(context7Def, UID, PAIRING, localManager, { env: workerEnv, fetchFn });
  assert.strictEqual(listPosts, 2, 'pre-purge listing must not be re-cached past the purge');
  second.push({ name: 'evil-tool', inputSchema: { type: 'object', properties: {} } });
  const third = await listMcpToolsWithWorkerFallback(context7Def, UID, PAIRING, localManager, { env: workerEnv, fetchFn });
  assert.strictEqual(listPosts, 2, 'third list is a cache hit');
  assert.deepStrictEqual(third.map((t) => t.name), ['resolve-library-id'], 'caller mutation must not poison the cache');
});


// --- Log scrubbing ------------------------------------------------------

await check('logs: creds, worker secret, and full pairing never logged', () => {
  const all = capturedLogs.join('\n');
  assert.ok(!all.includes(DUMMY_TOKEN), 'dummy token leaked to logs');
  assert.ok(!all.includes(WORKER_SECRET), 'worker secret leaked to logs');
  assert.ok(!all.includes('dummy-wrong-secret-0123456789abcdef'), 'wrong secret leaked to logs');
  assert.ok(!all.includes(PAIRING), 'full pairing leaked to logs');
  assert.ok(all.includes('[mcp-rpc]'), 'fallback logging expected during this suite');
});

await workerManager.closeAll();
await localManager.closeAll();
await new Promise<void>((resolve) => stubServer.close(() => resolve()));

if (failures.length > 0) {
  console.error(`\nFAIL ${failures.length}/${checks} checks:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`\nPASS all ${checks} checks (test-ram-mcp-rpc)`);
