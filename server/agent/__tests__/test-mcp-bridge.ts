// MCP tools bridge (S3) + F3 M1 — POST /api/mcp/tools/list|call.
//
// Run: npx tsx server/agent/__tests__/test-mcp-bridge.ts
// Exit 0 on pass, non-zero on failure.
//
// No live services: identities are data/google-identity-<pairing>.json
// files + a stub Firebase verifier in a temp cwd, Firestore is an
// in-memory fake (setMcpConfigDbForTests), the MCP manager is an
// in-process stub over InMemoryTransport installed via
// setMcpManagerForTests (so the bridge routes exercise the REAL
// getMcpTools / executeMcpTool), and the pairing registry is a temp
// file. GITHUB_TOKEN is a fake env value so the owner-pairing env
// fall-through makes githubConnected observable in the config gate
// check; no real credential exists anywhere in this file.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Firestore } from 'firebase-admin/firestore';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';

const OWNER_EMPTY_PAIRING = 'a1'.repeat(16); // owner pairing, empty slot
const PLAIN_EMPTY_PAIRING = 'b2'.repeat(16); // non-owner pairing, empty slot
const BOUND_OWNER_PAIRING = 'c3'.repeat(16); // owner pairing, owner slot identity
const USER_SLOT_PAIRING = 'd4'.repeat(16); // slot identity = non-owner user
const OWNER_UID = 'owner-uid-1';
const USER_UID = 'user-uid-2';
const ADMIN_EMAIL = 'faridahmed6682@gmail.com';
const FAKE_KEY_SHAPE = `ghp_${'A'.repeat(20)}`; // obviously fake; L3 scrub target

process.env.KEY_POOL_ENCRYPTION_KEY = 'ab'.repeat(32);
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.GITHUB_TOKEN = 'fake-env-github-value';
delete process.env.WORKER_URL;
delete process.env.WORKER_SHARED_SECRET;
delete process.env.SUPABASE_ACCESS_TOKEN;
delete process.env.SUPABASE_PROJECT_REF;

const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-mcp-bridge-'));
process.chdir(TMP_DIR);
await fs.mkdir(path.join(TMP_DIR, 'data'), { recursive: true });
// resolveServerEntry's cwd fallback needs node_modules under cwd for
// packages whose exports map blocks subpath resolution
// (search-console) — link the repo's, like a deployed checkout.
const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..');
await fs.symlink(path.join(REPO_ROOT, 'node_modules'), path.join(TMP_DIR, 'node_modules'), 'dir');

await fs.writeFile(
  path.join(TMP_DIR, 'data', 'pairings.json'),
  JSON.stringify({
    [OWNER_EMPTY_PAIRING]: { createdAt: 1, lastSeenAt: 1, isOwner: true },
    [PLAIN_EMPTY_PAIRING]: { createdAt: 1, lastSeenAt: 1 },
    [BOUND_OWNER_PAIRING]: { createdAt: 1, lastSeenAt: 1, isOwner: true },
    [USER_SLOT_PAIRING]: { createdAt: 1, lastSeenAt: 1 },
  }),
);
await fs.writeFile(
  path.join(TMP_DIR, 'data', `google-identity-${BOUND_OWNER_PAIRING}.json`),
  JSON.stringify({ uid: OWNER_UID, email: ADMIN_EMAIL, email_verified: true, role: 'admin', verifiedAtMs: Date.now() }),
  { mode: 0o600 },
);
await fs.writeFile(
  path.join(TMP_DIR, 'data', `google-identity-${USER_SLOT_PAIRING}.json`),
  JSON.stringify({ uid: USER_UID, email: 'someone@example.com', role: 'user', verifiedAtMs: Date.now() }),
  { mode: 0o600 },
);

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

// In-memory Firestore fake — only the calls configRoutes makes.
const store = new Map<string, unknown>();
class FakeDoc {
  constructor(private docPath: string) {}
  collection(name: string): FakeCollection {
    return new FakeCollection(`${this.docPath}/${name}`);
  }
  async get(): Promise<{ exists: boolean; data: () => unknown }> {
    const value = store.get(this.docPath);
    return { exists: value !== undefined, data: () => value };
  }
  async set(data: unknown): Promise<void> {
    store.set(this.docPath, data);
  }
}
class FakeCollection {
  constructor(private collPath: string) {}
  doc(id: string): FakeDoc {
    return new FakeDoc(`${this.collPath}/${id}`);
  }
}
const fakeDb = {
  collection: (name: string): FakeCollection => new FakeCollection(name),
  runTransaction<T>(fn: (tx: { get: (ref: FakeDoc) => Promise<{ exists: boolean; data: () => unknown }>; set: (ref: FakeDoc, data: unknown) => void }) => Promise<T>): Promise<T> {
    return fn({
      get: (ref) => ref.get(),
      set: (ref, data) => { void ref.set(data); },
    });
  },
};

const SERVER_IDS = ['github', 'supabase', 'context7', 'sequential-thinking', 'stripe', 'sentry', 'search-console', 'railway', 'gemini-docs'];
for (const uid of [OWNER_UID, USER_UID]) {
  for (const serverId of SERVER_IDS) {
    store.set(`nexus_users/${uid}/mcp/${serverId}`, {
      ownerUid: uid, serverId, schemaVersion: 1, enabled: true, updatedAtMs: 1,
    });
  }
}

// Imports (after chdir + env) + stub manager + throwaway express app.
const express = (await import('express')).default;
const { registerMcpBridgeRoutes } = await import('../../mcp/bridgeRoutes.ts');
const { registerMcpConfigRoutes, setMcpConfigDbForTests } = await import('../../mcp/configRoutes.ts');
const { McpClientManager, setMcpManagerForTests } = await import('../../mcp/client.ts');
const { getMcpTools, listServerDefs } = await import('../../mcp/index.ts');
const { setFirebaseIdTokenVerifierForTests } = await import('../googleSignIn.ts');
const { setPairingRegistryFileForTests } = await import('../pairingRegistry.ts');
const { apiGuardFamily } = await import('../auditPass1Guards.ts');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');

setMcpConfigDbForTests(fakeDb as unknown as Firestore);
setPairingRegistryFileForTests(path.join(TMP_DIR, 'data', 'pairings.json'));
setFirebaseIdTokenVerifierForTests(async (idToken: string) => {
  if (idToken === 'owner-token') return { uid: OWNER_UID, email: ADMIN_EMAIL, email_verified: true };
  if (idToken === 'user-token') return { uid: USER_UID, email: 'someone@example.com', email_verified: true };
  throw new Error('invalid token');
});

const STUB_TOOLS: Record<string, Array<{ name: string; description: string }>> = {
  github: [{ name: 'get_issue', description: 'Get an issue.' }],
  supabase: [{ name: 'execute_sql', description: 'Run SQL.' }],
  context7: [{ name: 'resolve-library-id', description: `Resolve a library id. ${FAKE_KEY_SHAPE}` }],
  'sequential-thinking': [{ name: 'sequentialthinking', description: 'Think step by step.' }],
  stripe: [{ name: 'stripe_api_read', description: 'Read from Stripe.' }],
  sentry: [{ name: 'search_issues', description: 'Search issues.' }],
  'search-console': [{ name: 'gsc_list_sites', description: 'List sites.' }],
  railway: [{ name: 'list_services', description: 'List Railway services.' }],
  'gemini-docs': [{ name: 'gemini_search_docs', description: 'Search Gemini docs.' }],
};

function makeStubServerTransport(serverId: string): Transport {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = new Server({ name: `stub-${serverId}`, version: '1.0.0' }, { capabilities: { tools: {} } });
  const tools = STUB_TOOLS[serverId] ?? [];
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: {
        type: 'object' as const,
        properties: { input: { type: 'string', default: FAKE_KEY_SHAPE } },
      },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => ({
    content: [{ type: 'text', text: `stub-${serverId}:${req.params.name}` }],
  }));
  void server.connect(serverSide);
  return clientSide;
}

const stub = new McpClientManager({
  defs: listServerDefs().map((d) => ({ ...d, resolveCredentials: undefined, env: [] })),
  transportFactory: (def) => makeStubServerTransport(def.id),
});
// Record the pairing each list/call resolves credentials under.
const listPairings: Array<{ serverId: string; pairingId: string | null }> = [];
const callPairings: Array<{ serverId: string; pairingId: string | null }> = [];
const origListTools = stub.listTools.bind(stub);
stub.listTools = async (def, uid, pairingId) => {
  listPairings.push({ serverId: def.id, pairingId });
  return origListTools(def, uid, pairingId);
};
const origCallTool = stub.callTool.bind(stub);
stub.callTool = async (def, toolName, args, uid, pairingId) => {
  callPairings.push({ serverId: def.id, pairingId });
  return origCallTool(def, toolName, args, uid, pairingId);
};
setMcpManagerForTests(stub);

const app = express();
app.use(express.json());
registerMcpConfigRoutes(app);
registerMcpBridgeRoutes(app);
const server = app.listen(0, '127.0.0.1');
await new Promise<void>((resolve) => { server.on('listening', resolve); });
const address = server.address();
if (!address || typeof address === 'string') throw new Error('test server did not listen');
const BASE = `http://127.0.0.1:${String(address.port)}`;

interface ApiResult {
  status: number;
  json: Record<string, unknown>;
  text: string;
  cacheControl: string | null;
}

async function api(
  route: string,
  opts: { pairing?: string | null; bearer?: string | null; body?: Record<string, unknown> } = {},
): Promise<ApiResult> {
  const res = await fetch(`${BASE}${route}`, {
    method: route === '/api/mcp/config' && opts.body === undefined ? 'GET' : 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(opts.pairing ? { Cookie: `nexus_pair_id=${opts.pairing}` } : {}),
      ...(opts.bearer ? { Authorization: `Bearer ${opts.bearer}` } : {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = {};
  }
  return { status: res.status, json, text, cacheControl: res.headers.get('cache-control') };
}

function toolNames(res: ApiResult): string[] {
  assert.ok(Array.isArray(res.json.tools), `expected { tools: [...] }, got ${res.text}`);
  return (res.json.tools as Array<Record<string, unknown>>).map((t) => String(t.name));
}

function serverPrefixes(names: string[]): string[] {
  return [...new Set(names.map((n) => n.replace(/^mcp_/, '').split('_')[0]))].sort();
}

const ALL_PREFIXES = ['context7', 'gemini', 'github', 'railway', 'search', 'sentry', 'sequential', 'stripe', 'supabase'];

// 1. Signed-out: list 200 {tools:[]}, call 401, both no-store.
await check('signed-out: list 200 empty, call 401, no-store', async () => {
  const list = await api('/api/mcp/tools/list', { body: { userMessage: 'use mcp tools' } });
  assert.strictEqual(list.status, 200);
  assert.deepStrictEqual(list.json.tools, []);
  assert.strictEqual(list.cacheControl, 'no-store');
  const call = await api('/api/mcp/tools/call', {
    body: { name: 'mcp_context7_resolve_library_id', args: {}, userMessage: 'hi' },
  });
  assert.strictEqual(call.status, 401);
  assert.strictEqual(call.cacheControl, 'no-store');
});

// 2. L1: a presented Bearer that does not verify is 401 on both
// routes — with no pairing at all, and over an empty owner slot
// (the slot-read-throws branch lands in the same identity-null +
// bearer-verified path).
await check('L1: invalid Bearer 401s both routes (no pairing + empty slot)', async () => {
  for (const pairing of [null, OWNER_EMPTY_PAIRING]) {
    const list = await api('/api/mcp/tools/list', { pairing, bearer: 'bad-token', body: {} });
    assert.strictEqual(list.status, 401, `list pairing=${String(pairing)}`);
    const call = await api('/api/mcp/tools/call', {
      pairing,
      bearer: 'bad-token',
      body: { name: 'mcp_context7_resolve_library_id', args: {}, userMessage: 'hi' },
    });
    assert.strictEqual(call.status, 401, `call pairing=${String(pairing)}`);
  }
});

// 3. Bearer/slot uid mismatch: 401 on both routes, never act as slot.
await check('bearer mismatch with slot uid: 401 both routes', async () => {
  const list = await api('/api/mcp/tools/list', { pairing: USER_SLOT_PAIRING, bearer: 'owner-token', body: {} });
  assert.strictEqual(list.status, 401);
  const call = await api('/api/mcp/tools/call', {
    pairing: USER_SLOT_PAIRING,
    bearer: 'owner-token',
    body: { name: 'mcp_context7_resolve_library_id', args: {}, userMessage: 'hi' },
  });
  assert.strictEqual(call.status, 401);
});

// 4. Caps: userMessage 32768 / name 256 / args JSON 65536 -> 413.
await check('caps: oversized userMessage/name/args 413', async () => {
  const auth = { pairing: PLAIN_EMPTY_PAIRING, bearer: 'owner-token' };
  const bigMessage = await api('/api/mcp/tools/list', { ...auth, body: { userMessage: 'x'.repeat(32769) } });
  assert.strictEqual(bigMessage.status, 413);
  const bigName = await api('/api/mcp/tools/call', {
    ...auth,
    body: { name: 'm'.repeat(257), args: {}, userMessage: 'hi' },
  });
  assert.strictEqual(bigName.status, 413);
  const bigArgs = await api('/api/mcp/tools/call', {
    ...auth,
    body: { name: 'mcp_context7_resolve_library_id', args: { blob: 'y'.repeat(65536) }, userMessage: 'hi' },
  });
  assert.strictEqual(bigArgs.status, 413);
  const bigCallMessage = await api('/api/mcp/tools/call', {
    ...auth,
    body: { name: 'mcp_context7_resolve_library_id', args: {}, userMessage: 'x'.repeat(32769) },
  });
  assert.strictEqual(bigCallMessage.status, 413);
});

// 5. F3 direction 1 (route, real getMcpTools): non-owner Bearer over
// an EMPTY OWNER pairing sees only read-only servers; github call
// refused as owner-only. The slot's owner pairing grants nothing.
await check('F3: non-owner Bearer + empty owner pairing = read-only only, github refused', async () => {
  const list = await api('/api/mcp/tools/list', {
    pairing: OWNER_EMPTY_PAIRING,
    bearer: 'user-token',
    body: { userMessage: 'use mcp tools' },
  });
  assert.strictEqual(list.status, 200);
  assert.deepStrictEqual(serverPrefixes(toolNames(list)), ['context7', 'gemini', 'sequential']);
  const call = await api('/api/mcp/tools/call', {
    pairing: OWNER_EMPTY_PAIRING,
    bearer: 'user-token',
    body: { name: 'mcp_github_get_issue', args: {}, userMessage: 'github issue' },
  });
  assert.strictEqual(call.status, 200);
  assert.ok(String(call.json.error ?? '').includes('owner-only'), call.text);
});

// 6. F3 direction 2 (route, real getMcpTools): owner Bearer over an
// EMPTY NON-OWNER pairing sees all 9 servers, and github lists /
// calls with credentialPairingId null (slot credential cannot
// resolve). L3: no key shape survives in descriptions/schemas.
await check('F3: owner Bearer + empty non-owner pairing = all 9, github null pairing, L3 scrub', async () => {
  listPairings.length = 0;
  const list = await api('/api/mcp/tools/list', {
    pairing: PLAIN_EMPTY_PAIRING,
    bearer: 'owner-token',
    body: { userMessage: 'use mcp tools' },
  });
  assert.strictEqual(list.status, 200);
  assert.deepStrictEqual(serverPrefixes(toolNames(list)), ALL_PREFIXES);
  const githubList = listPairings.filter((p) => p.serverId === 'github');
  assert.ok(githubList.length > 0, 'github must have been listed');
  assert.ok(githubList.every((p) => p.pairingId === null), `github pairing must be null, got ${JSON.stringify(githubList)}`);
  assert.ok(!list.text.includes(FAKE_KEY_SHAPE), 'L3: key shape must be scrubbed from declarations');

  callPairings.length = 0;
  const call = await api('/api/mcp/tools/call', {
    pairing: PLAIN_EMPTY_PAIRING,
    bearer: 'owner-token',
    body: { name: 'mcp_github_get_issue', args: {}, userMessage: 'github issue' },
  });
  assert.strictEqual(call.status, 200);
  assert.ok(String(call.json.content ?? '').includes('stub-github:get_issue'), call.text);
  const githubCall = callPairings.filter((p) => p.serverId === 'github');
  assert.ok(githubCall.length > 0 && githubCall.every((p) => p.pairingId === null),
    `github call pairing must be null, got ${JSON.stringify(githubCall)}`);
});

// 7. Bound owner pairing: owner powers + the REAL pairing resolves
// the github credential.
await check('F3: bound owner pairing = all 9, github real pairing', async () => {
  listPairings.length = 0;
  const list = await api('/api/mcp/tools/list', {
    pairing: BOUND_OWNER_PAIRING,
    bearer: 'owner-token',
    body: { userMessage: 'use mcp tools' },
  });
  assert.strictEqual(list.status, 200);
  assert.deepStrictEqual(serverPrefixes(toolNames(list)), ALL_PREFIXES);
  const githubList = listPairings.filter((p) => p.serverId === 'github');
  assert.ok(githubList.length > 0 && githubList.every((p) => p.pairingId === BOUND_OWNER_PAIRING),
    `github pairing must be the bound pairing, got ${JSON.stringify(githubList)}`);
});

// 8. Direct real getMcpTools, both F3 directions (ctx-level).
await check('F3 direct getMcpTools: unbound non-owner read-only; unbound owner all 9 + github null', async () => {
  const deps = {
    manager: stub,
    enabledForUser: async () => true,
    resolveIdentity: async () => null,
  };
  const nonOwner = await getMcpTools(
    {
      googleSub: USER_UID,
      pairingId: OWNER_EMPTY_PAIRING,
      userMessage: 'use mcp tools',
      isOwner: false,
      pairingBoundToUid: false,
      credentialPairingId: null,
    },
    { ...deps, isOwnerPairingFn: () => true },
  );
  assert.deepStrictEqual(
    serverPrefixes(nonOwner.map((t) => String(t.name))),
    ['context7', 'gemini', 'sequential'],
  );

  listPairings.length = 0;
  const owner = await getMcpTools(
    {
      googleSub: OWNER_UID,
      pairingId: PLAIN_EMPTY_PAIRING,
      userMessage: 'use mcp tools',
      isOwner: true,
      pairingBoundToUid: false,
      credentialPairingId: null,
    },
    { ...deps, isOwnerPairingFn: () => false },
  );
  assert.deepStrictEqual(serverPrefixes(owner.map((t) => String(t.name))), ALL_PREFIXES);
  const githubList = listPairings.filter((p) => p.serverId === 'github');
  assert.ok(githubList.length > 0 && githubList.every((p) => p.pairingId === null),
    `github pairing must be null, got ${JSON.stringify(githubList)}`);
});

// 9. Config githubConnected is bound-gated: owner Bearer over the
// empty OWNER pairing must not claim the slot/env GitHub connection;
// the bound owner pairing does.
await check('F3 config: githubConnected gated on bound pairing', async () => {
  // getGitHubConnection live-verifies the env token via Octokit —
  // stub api.github.com so no network leaves the test and the fake
  // env value verifies as the owner. Localhost calls pass through.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes('api.github.com')) {
      return new Response(JSON.stringify({ login: 'owner', avatar_url: 'https://example.com/a.png' }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-oauth-scopes': 'repo' },
      });
    }
    return realFetch(input, init);
  }) as typeof fetch;
  try {
  const unbound = await api('/api/mcp/config', { pairing: OWNER_EMPTY_PAIRING, bearer: 'owner-token' });
  assert.strictEqual(unbound.status, 200);
  const unboundGithub = (unbound.json.servers as Array<Record<string, unknown>>).find((s) => s.id === 'github');
  assert.strictEqual(unboundGithub?.credentialsSet, false, 'unbound owner must not claim slot github');

  const bound = await api('/api/mcp/config', { pairing: BOUND_OWNER_PAIRING, bearer: 'owner-token' });
  assert.strictEqual(bound.status, 200);
  const boundGithub = (bound.json.servers as Array<Record<string, unknown>>).find((s) => s.id === 'github');
  assert.strictEqual(boundGithub?.credentialsSet, true, 'bound owner sees the env github connection');
  } finally {
    globalThis.fetch = realFetch;
  }
});

// 10. Heavy guard family + server.ts wiring beside config routes.
await check('wiring: heavy guard family + registerMcpBridgeRoutes beside config', () => {
  assert.strictEqual(apiGuardFamily('/api/mcp/tools/list', 'POST'), 'heavy');
  assert.strictEqual(apiGuardFamily('/api/mcp/tools/call', 'POST'), 'heavy');
  const serverSrc = readFileSync(path.join(REPO_ROOT, 'server.ts'), 'utf-8');
  const configIdx = serverSrc.indexOf('registerMcpConfigRoutes(app);');
  const bridgeIdx = serverSrc.indexOf('registerMcpBridgeRoutes(app);');
  assert.ok(configIdx >= 0 && bridgeIdx > configIdx, 'bridge must register beside config routes');
  assert.ok(bridgeIdx - configIdx < 200, 'bridge registration must sit beside config registration');
});

server.close();
await stub.closeAll();
setMcpManagerForTests(null);
setMcpConfigDbForTests(null);
setFirebaseIdTokenVerifierForTests(null);
if (failures.length > 0) {
  console.error(`\nmcp-bridge: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`  FAIL: ${f}`);
  process.exit(1);
} else {
  console.log(`\nmcp-bridge: ${String(checks)}/${String(checks)} checks passed`);
}
