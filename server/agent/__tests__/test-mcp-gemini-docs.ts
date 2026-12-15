// Gemini API Docs MCP (the one keyless read-only HTTP def) + the four
// official Gemini skills vendored from google-gemini/gemini-skills.
//
// Run: npx tsx server/agent/__tests__/test-mcp-gemini-docs.ts
// Exit 0 on pass, non-zero on failure.
//
// No network: the endpoint itself was verified live when the def was
// added (tools/list = gemini_search_docs + gemini_get_doc, keyless);
// here a stub transport proves the http start path, and mutated defs
// prove the fail-closed guards (non-https, write-capable, env specs,
// credentials on the wire) refuse before any transport is built.
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
delete process.env.MCP_GEMINI_DOCS_ENABLED;

import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';

import {
  GEMINI_DOCS_MCP_TOOLS,
  GEMINI_DOCS_MCP_URL,
  geminiDocsDef,
  isGeminiDocsMcpTool,
} from '../../mcp/servers/gemini-docs.ts';
import { getServerDef, isKnownServerId, KNOWN_SERVER_IDS } from '../../mcp/registry.ts';
import { isKnownMcpTool, isMcpWriteTool, KNOWN_MCP_TOOLS } from '../../mcp/knownTools.ts';
import { McpClientManager } from '../../mcp/client.ts';
import { isRegisterableMcpTool, relevantMcpServerIds, visibleServerDefsForTurn } from '../../mcp/tools.ts';
import { isMcpServerId, MCP_SERVERS, mcpEnvDefaultEnabled } from '../../mcp/configRoutes.ts';
import { MCP_SERVER_IDS } from '../../worker/internalRoutes.ts';
import type { McpServerDef } from '../../mcp/types.ts';
import { getSkillByName, matchSkillsForPrompt } from '../skillsRegistry.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

let checks = 0;
const failures: string[] = [];
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  PASS ${name}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL ${name}: ${msg}`);
  }
}

function stubTransport(): Transport {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = new Server({ name: 'stub-gemini-docs', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: GEMINI_DOCS_MCP_TOOLS.map((name) => ({
      name,
      description: `Stub ${name}.`,
      inputSchema: { type: 'object' as const, properties: { query: { type: 'string' } } },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => ({
    content: [{ type: 'text' as const, text: `stub-gemini-docs:${req.params.name}` }],
  }));
  void server.connect(serverSide);
  return clientSide;
}

await check('def: fixed keyless read-only https endpoint, default on, any signed-in user', () => {
  assert.strictEqual(geminiDocsDef.id, 'gemini-docs');
  assert.strictEqual(geminiDocsDef.transport, 'http');
  assert.strictEqual(geminiDocsDef.url, 'https://gemini-api-docs-mcp.dev');
  assert.strictEqual(GEMINI_DOCS_MCP_URL, geminiDocsDef.url);
  assert.strictEqual(geminiDocsDef.readOnly, true);
  assert.strictEqual(geminiDocsDef.requiresAuth, 'none');
  assert.strictEqual(geminiDocsDef.ownerOnly, false);
  assert.strictEqual(geminiDocsDef.defaultEnabled, true);
  assert.deepStrictEqual(geminiDocsDef.env, []);
  assert.strictEqual(geminiDocsDef.resolveCredentials, undefined);
});

await check('registry + worker mirror + config catalog all know gemini-docs', () => {
  assert.ok(isKnownServerId('gemini-docs'));
  assert.ok((KNOWN_SERVER_IDS as readonly string[]).includes('gemini-docs'));
  assert.strictEqual(getServerDef('gemini-docs'), geminiDocsDef);
  assert.ok((MCP_SERVER_IDS as readonly string[]).includes('gemini-docs'),
    'worker MCP_SERVER_IDS mirror must include gemini-docs');
  assert.ok(isMcpServerId('gemini-docs'));
  const ui = MCP_SERVERS.find((s) => s.id === 'gemini-docs');
  assert.ok(ui, 'config catalog must list gemini-docs');
  assert.strictEqual(ui.ownerOnly, false);
  assert.deepStrictEqual(ui.credentialFields, []);
});

await check('env default: on like context7, MCP_GEMINI_DOCS_ENABLED=0 turns it off', () => {
  assert.strictEqual(mcpEnvDefaultEnabled('gemini-docs'), true);
  process.env.MCP_GEMINI_DOCS_ENABLED = '0';
  try {
    assert.strictEqual(mcpEnvDefaultEnabled('gemini-docs'), false);
  } finally {
    delete process.env.MCP_GEMINI_DOCS_ENABLED;
  }
});

await check('allowlist: exactly the two verified read-only tools, no write classification', () => {
  assert.deepStrictEqual([...(KNOWN_MCP_TOOLS['gemini-docs'] ?? [])], [...GEMINI_DOCS_MCP_TOOLS]);
  for (const tool of GEMINI_DOCS_MCP_TOOLS) {
    assert.ok(isKnownMcpTool('gemini-docs', tool), `${tool} must be known`);
    assert.ok(isRegisterableMcpTool('gemini-docs', tool), `${tool} must be registerable`);
    assert.strictEqual(isMcpWriteTool('gemini-docs', tool), false, `${tool} must not be a write tool`);
    assert.ok(isGeminiDocsMcpTool(`mcp_gemini_docs_${tool}`));
  }
  assert.strictEqual(isKnownMcpTool('gemini-docs', 'gemini_delete_doc'), false,
    'an upstream-added tool stays uncallable until allow-listed');
  assert.strictEqual(isGeminiDocsMcpTool('mcp_gemini_docs_gemini_delete_doc'), false);
});

await check('scoping + relevance: signed-in non-owner sees it; Gemini API turns match', () => {
  const visible = visibleServerDefsForTurn([geminiDocsDef], { signedIn: true, isOwner: false });
  assert.deepStrictEqual(visible.map((d) => d.id), ['gemini-docs']);
  assert.deepStrictEqual(visibleServerDefsForTurn([geminiDocsDef], { signedIn: false, isOwner: false }), []);
  assert.ok(relevantMcpServerIds('how do I use function calling with the Gemini API?')?.includes('gemini-docs'));
  assert.ok(relevantMcpServerIds('জেমিনি দিয়ে চ্যাটবট বানাও')?.includes('gemini-docs'));
  assert.ok(!(relevantMcpServerIds('write a poem about the moon') ?? []).includes('gemini-docs'));
});

await check('http start path: stub transport lists + calls through the manager', async () => {
  const mgr = new McpClientManager({
    defs: [geminiDocsDef],
    transportFactory: () => stubTransport(),
  });
  try {
    const tools = await mgr.listTools(geminiDocsDef, 'user-uid-1', 'a1'.repeat(16));
    assert.deepStrictEqual(tools.map((t) => t.name), [...GEMINI_DOCS_MCP_TOOLS]);
    const res = await mgr.callTool(geminiDocsDef, 'gemini_search_docs', { query: 'function calling' }, 'user-uid-1', 'a1'.repeat(16));
    assert.strictEqual(res.ok, true, res.error ?? '');
    assert.ok((res.text ?? '').includes('stub-gemini-docs:gemini_search_docs'));
  } finally {
    await mgr.closeAll();
  }
});

await check('guards: mutated http defs refuse before any transport is built', async () => {
  const badDefs: Array<[string, McpServerDef]> = [
    ['non-https url', { ...geminiDocsDef, url: 'http://gemini-api-docs-mcp.dev' }],
    ['url with embedded credentials', { ...geminiDocsDef, url: 'https://user:pass@gemini-api-docs-mcp.dev' }],
    ['write-capable', { ...geminiDocsDef, readOnly: false } as unknown as McpServerDef],
    ['owner-only', { ...geminiDocsDef, ownerOnly: true } as unknown as McpServerDef],
    ['env spec', { ...geminiDocsDef, env: [{ name: 'GEMINI_API_KEY', credentialField: 'apiKey', required: true }] }],
    ['hook returning credentials', {
      ...geminiDocsDef,
      resolveCredentials: async () => ({ env: { GEMINI_API_KEY: 'x' }, args: [] }),
    }],
  ];
  for (const [label, def] of badDefs) {
    let built = 0;
    const mgr = new McpClientManager({
      defs: [def],
      transportFactory: () => { built += 1; return stubTransport(); },
    });
    try {
      const tools = await mgr.listTools(def, 'user-uid-1', 'a1'.repeat(16));
      assert.deepStrictEqual(tools, [], `${label}: must list nothing`);
      assert.strictEqual(built, 0, `${label}: transport must never be built`);
      const snap = mgr.statusSnapshot('user-uid-1').find((s) => s.serverId === 'gemini-docs');
      assert.strictEqual(snap?.status, 'failed', `${label}: server must be marked failed`);
    } finally {
      await mgr.closeAll();
    }
  }
});

await check('skills: four official Gemini skills registered, vendored, attributed', () => {
  const names = ['gemini-api-dev', 'gemini-live-api-dev', 'gemini-api-cli', 'gemini-omni-flash-api'];
  for (const name of names) {
    const skill = getSkillByName(name);
    assert.ok(skill, `${name} must be in the registry`);
    assert.strictEqual(skill.category, 'gemini');
    assert.ok(skill.instructions.includes(`server/agent/skills/gemini/${name}/SKILL.md`),
      `${name} instructions must point at the vendored file`);
    const abs = path.join(REPO_ROOT, 'server/agent/skills/gemini', name, 'SKILL.md');
    const text = fs.readFileSync(abs, 'utf-8');
    assert.ok(text.startsWith('---'), `${name} SKILL.md keeps upstream frontmatter`);
    assert.ok(text.includes(`name: ${name}`), `${name} frontmatter name must match the registry name`);
    assert.ok(text.length > 5_000, `${name} SKILL.md must be the full upstream text, got ${String(text.length)} chars`);
  }
  const license = fs.readFileSync(path.join(REPO_ROOT, 'server/agent/skills/gemini/LICENSE'), 'utf-8');
  assert.ok(license.includes('Apache License'), 'vendored LICENSE must be the upstream Apache-2.0 text');
  const readme = fs.readFileSync(path.join(REPO_ROOT, 'server/agent/skills/gemini/README.md'), 'utf-8');
  assert.ok(readme.includes('google-gemini/gemini-skills'), 'attribution README must name the source repo');
  assert.ok(readme.includes('Apache'), 'attribution README must name the license');
});

await check('skills: matching preloads the right Gemini skill', () => {
  const live = matchSkillsForPrompt('build a realtime voice agent with the Gemini Live API');
  assert.ok(live.some((s) => s.name === 'gemini-live-api-dev'),
    `expected gemini-live-api-dev in ${live.map((s) => s.name).join(', ')}`);
  const dev = matchSkillsForPrompt('write TypeScript code calling the Gemini API with @google/genai function calling');
  assert.ok(dev.some((s) => s.name === 'gemini-api-dev'),
    `expected gemini-api-dev in ${dev.map((s) => s.name).join(', ')}`);
});

if (failures.length > 0) {
  console.error(`\ntest-mcp-gemini-docs: ${String(failures.length)}/${String(checks)} FAILED`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`\ntest-mcp-gemini-docs: all ${String(checks)} checks passed`);
