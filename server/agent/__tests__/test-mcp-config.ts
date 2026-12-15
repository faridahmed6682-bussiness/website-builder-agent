// MCP config routes + store (slice E) — GET/POST /api/mcp/config.
//
// Run: npx tsx server/agent/__tests__/test-mcp-config.ts
// Exit 0 on pass, non-zero on failure.
//
// No live services needed: Firestore is an in-memory fake (injected via
// setMcpConfigDbForTests), identities are data/google-identity-<pairing>.json
// files in a temp cwd (chdir BEFORE importing — the agent modules resolve
// data paths at load), encryption uses KEY_POOL_ENCRYPTION_KEY from env,
// and the routes run on a throwaway express app on an ephemeral port.
// No real credentials, no network: the GitHub probe returns
// { connected: false } for a pairing with no stored token and no
// GITHUB_TOKEN env var, without calling GitHub.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Firestore } from 'firebase-admin/firestore';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';

const OWNER_PAIRING = 'a1'.repeat(16);
const USER_PAIRING = 'b2'.repeat(16);
const OWNER_UID = 'owner-uid-1';
const USER_UID = 'user-uid-2';
const SUPABASE_TOKEN = 'sbp_test_token_0123456789abcdef';
const SUPABASE_REF = 'abcdefghijklmnopqrst';

process.env.SERVER_AUTH_TOKEN = 'test-server-token-for-mcp';
process.env.KEY_POOL_ENCRYPTION_KEY = 'ab'.repeat(32);
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.GITHUB_TOKEN = '';
delete process.env.SUPABASE_ACCESS_TOKEN;
delete process.env.SUPABASE_PROJECT_REF;
delete process.env.MCP_GITHUB_ENABLED;
delete process.env.MCP_SUPABASE_ENABLED;
delete process.env.MCP_CONTEXT7_ENABLED;
delete process.env.MCP_SEQUENTIAL_THINKING_ENABLED;

const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-mcp-config-'));
process.chdir(TMP_DIR);
await fs.mkdir(path.join(TMP_DIR, 'data'), { recursive: true });

// Stored Google identities, one per pairing slot — the route resolves
// the acting uid from these files (never from the request body).
await fs.writeFile(
  path.join(TMP_DIR, 'data', `google-identity-${OWNER_PAIRING}.json`),
  JSON.stringify({ uid: OWNER_UID, email: 'faridahmed6682@gmail.com', email_verified: true, role: 'admin', verifiedAtMs: Date.now() }),
  { mode: 0o600 },
);
await fs.writeFile(
  path.join(TMP_DIR, 'data', `google-identity-${USER_PAIRING}.json`),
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

// ---------------------------------------------------------------------------
// In-memory Firestore fake — only the calls configRoutes makes.
// `failReads` makes every get() throw (M3: a Firestore read failure
// must be distinguishable from "no config").
const store = new Map<string, unknown>();
let failReads = false;

class FakeDoc {
  constructor(private docPath: string) {}
  collection(name: string): FakeCollection {
    return new FakeCollection(`${this.docPath}/${name}`);
  }
  async get(): Promise<{ exists: boolean; data: () => unknown }> {
    if (failReads) throw new Error('fake Firestore read failure');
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

let txChain: Promise<unknown> = Promise.resolve();
const fakeDb = {
  collection: (name: string): FakeCollection => new FakeCollection(name),
  // R2-P3-S21-L7: serialized transactions, like Firestore
  // contention retry — concurrent saves cannot interleave their
  // read-merge-write.
  runTransaction<T>(fn: (tx: { get: (ref: FakeDoc) => Promise<{ exists: boolean; data: () => unknown }>; set: (ref: FakeDoc, data: unknown) => void }) => Promise<T>): Promise<T> {
    const run = txChain.then(() => fn({
      get: (ref) => ref.get(),
      set: (ref, data) => { void ref.set(data); },
    }));
    txChain = run.catch(() => undefined);
    return run;
  },
};

// ---------------------------------------------------------------------------
// Imports (after chdir + env) + throwaway express app
// ---------------------------------------------------------------------------
const expressMod = await import('express');
const express = expressMod.default;
const {
  registerMcpConfigRoutes,
  setMcpConfigDbForTests,
  readMcpConfigDoc,
  readMcpConfigDocStrict,
  writeMcpConfigDoc,
  readMcpCredentialsForSpawn,
  mcpServerEnabledForSpawn,
  sequentialThinkingDefaultEnabled,
  mcpEnvDefaultEnabled,
} = await import('../../mcp/configRoutes.ts');
const { encryptSecretString, decryptSecretString } = await import('../userKeyPools.ts');
const { isMcpServerEnabledForUser } = await import('../../mcp/config.ts');
const { getServerDef } = await import('../../mcp/registry.ts');
// F2: the client core (stub manager installed via
// setMcpManagerForTests) is what the route restarts on a Supabase
// save; importing client.ts here is what wires the route to it.
const { McpClientManager, setMcpManagerForTests } = await import('../../mcp/client.ts');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');

setMcpConfigDbForTests(fakeDb as unknown as Firestore);

// C25-M1: the sequential-thinking Node>=24 gate lives in the
// env-default enable path (not only the def field it used to bypass).
await check('c25-m1: sequential-thinking default gated on Node major in env-default path', () => {
  assert.strictEqual(sequentialThinkingDefaultEnabled(22), false);
  assert.strictEqual(sequentialThinkingDefaultEnabled(23), false);
  assert.strictEqual(sequentialThinkingDefaultEnabled(24), true);
  assert.strictEqual(sequentialThinkingDefaultEnabled(26), true);
  // No env flag set (deleted above): default follows the runtime.
  assert.strictEqual(mcpEnvDefaultEnabled('sequential-thinking'), sequentialThinkingDefaultEnabled());
  assert.strictEqual(mcpEnvDefaultEnabled('context7'), true);
});

const app = express();
app.use(express.json());
registerMcpConfigRoutes(app);
const server = app.listen(0, '127.0.0.1');
await new Promise<void>((resolve) => { server.on('listening', resolve); });
const address = server.address();
if (!address || typeof address === 'string') throw new Error('test server did not listen');
const BASE = `http://127.0.0.1:${String(address.port)}`;

async function api(
  method: 'GET' | 'POST',
  pairing: string | null,
  body?: Record<string, unknown>,
): Promise<{ status: number; json: unknown; text: string }> {
  const res = await fetch(`${BASE}/api/mcp/config`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(pairing ? { Cookie: `nexus_pair_id=${pairing}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text) as unknown;
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function serversOf(json: unknown): Array<Record<string, unknown>> {
  assert.ok(isRecord(json) && Array.isArray(json.servers), 'expected { servers: [...] }');
  return json.servers as Array<Record<string, unknown>>;
}

function serverById(json: unknown, id: string): Record<string, unknown> {
  const found = serversOf(json).find((s) => s.id === id);
  assert.ok(found, `expected server ${id} in list`);
  return found as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// 1. Signed-out callers get 401 on both routes.
// ---------------------------------------------------------------------------
await check('signed-out: GET 401s, POST 401s', async () => {
  const get = await api('GET', null);
  assert.strictEqual(get.status, 401);
  const post = await api('POST', null, { serverId: 'context7', enabled: true });
  assert.strictEqual(post.status, 401);
});

// ---------------------------------------------------------------------------
// 2. Owner GET on a fresh store: all nine servers, read-only on by
//    default, owner-only off, nothing configured.
// ---------------------------------------------------------------------------
await check('owner GET fresh: 9 servers, read-only on / owner-only off', async () => {
  const res = await api('GET', OWNER_PAIRING);
  assert.strictEqual(res.status, 200);
  const servers = serversOf(res.json);
  assert.deepStrictEqual(servers.map((s) => s.id), ['github', 'supabase', 'context7', 'sequential-thinking', 'stripe', 'sentry', 'search-console', 'gemini-docs', 'railway']);
  assert.strictEqual(serverById(res.json, 'context7').enabled, true);
  assert.strictEqual(serverById(res.json, 'sequential-thinking').enabled, true);
  assert.strictEqual(serverById(res.json, 'github').enabled, false);
  assert.strictEqual(serverById(res.json, 'supabase').enabled, false);
  assert.strictEqual(serverById(res.json, 'stripe').enabled, false);
  assert.strictEqual(serverById(res.json, 'sentry').enabled, false);
  assert.strictEqual(serverById(res.json, 'search-console').enabled, false);
  assert.strictEqual(serverById(res.json, 'railway').enabled, false);
  assert.strictEqual(serverById(res.json, 'github').needsCredentials, true);
  assert.strictEqual(serverById(res.json, 'supabase').needsCredentials, true);
  assert.strictEqual(serverById(res.json, 'stripe').needsCredentials, true);
  assert.strictEqual(serverById(res.json, 'sentry').needsCredentials, true);
  assert.strictEqual(serverById(res.json, 'search-console').needsCredentials, true);
  assert.strictEqual(serverById(res.json, 'railway').needsCredentials, true);
  assert.strictEqual(serverById(res.json, 'context7').needsCredentials, false);
  assert.strictEqual(serverById(res.json, 'gemini-docs').enabled, true);
  assert.strictEqual(serverById(res.json, 'gemini-docs').needsCredentials, false);
  for (const s of servers) assert.strictEqual(s.credentialsSet, false);
});

// ---------------------------------------------------------------------------
// 3. Owner POST stores Supabase credentials encrypted; a spoofed uid in
//    the body is ignored — the doc lands under the token uid only.
// ---------------------------------------------------------------------------
await check('owner POST supabase: stored encrypted, body uid ignored', async () => {
  const res = await api('POST', OWNER_PAIRING, {
    serverId: 'supabase',
    enabled: true,
    uid: 'attacker-uid',
    credentials: { accessToken: SUPABASE_TOKEN, projectRef: SUPABASE_REF },
  });
  assert.strictEqual(res.status, 200, `POST failed: ${res.text}`);
  assert.ok(!res.text.includes(SUPABASE_TOKEN), 'POST response must not contain the token');
  assert.ok(!res.text.includes(SUPABASE_REF), 'POST response must not contain the project ref');
  const ownerDoc = store.get(`nexus_users/${OWNER_UID}/mcp/supabase`) as Record<string, unknown> | undefined;
  assert.ok(ownerDoc, 'expected a doc under the token uid');
  assert.strictEqual(ownerDoc.ownerUid, OWNER_UID);
  assert.strictEqual(ownerDoc.enabled, true);
  assert.ok(isRecord(ownerDoc.credentials), 'expected encrypted credentials on the doc');
  const storedToken = ownerDoc.credentials.accessToken;
  assert.strictEqual(typeof storedToken, 'string');
  assert.notStrictEqual(storedToken, SUPABASE_TOKEN, 'stored value must be ciphertext, not plaintext');
  assert.strictEqual(await decryptSecretString(storedToken as string, `${OWNER_UID}:supabase:accessToken`), SUPABASE_TOKEN, 'ciphertext must round-trip');
  const storedRef = ownerDoc.credentials.projectRef;
  assert.strictEqual(typeof storedRef, 'string');
  assert.notStrictEqual(storedRef, SUPABASE_REF);
  assert.strictEqual(await decryptSecretString(storedRef as string, `${OWNER_UID}:supabase:projectRef`), SUPABASE_REF);
  assert.strictEqual(store.has(`nexus_users/attacker-uid/mcp/supabase`), false, 'no doc may be created under a body-supplied uid');
});

// ---------------------------------------------------------------------------
// 4. Owner GET after save: credentialsSet true, and no credential value
//    anywhere in the payload — only set/not-set booleans.
// ---------------------------------------------------------------------------
await check('owner GET after save: credentialsSet, never a value', async () => {
  const res = await api('GET', OWNER_PAIRING);
  assert.strictEqual(res.status, 200);
  const supabase = serverById(res.json, 'supabase');
  assert.strictEqual(supabase.credentialsSet, true);
  assert.strictEqual(supabase.needsCredentials, false);
  assert.strictEqual(supabase.enabled, true);
  assert.ok(!res.text.includes(SUPABASE_TOKEN), 'GET payload must not contain the token');
  assert.ok(!res.text.includes(SUPABASE_REF), 'GET payload must not contain the project ref');
});

// ---------------------------------------------------------------------------
// 5. GitHub takes no credentials; unknown servers and bad shapes 400.
// ---------------------------------------------------------------------------
await check('POST validation: github credentials 400, unknown server 400', async () => {
  const gh = await api('POST', OWNER_PAIRING, { serverId: 'github', credentials: { token: 'ghp_x' } });
  assert.strictEqual(gh.status, 400);
  const unknown = await api('POST', OWNER_PAIRING, { serverId: 'nope', enabled: true });
  assert.strictEqual(unknown.status, 400);
  const empty = await api('POST', OWNER_PAIRING, { serverId: 'supabase' });
  assert.strictEqual(empty.status, 400);
  assert.strictEqual(store.has(`nexus_users/${OWNER_UID}/mcp/github`), false, 'a rejected GitHub write must not create a doc');
});

// ---------------------------------------------------------------------------
// 5b. M2 + L4: Search Console site shapes and the Railway token shape
//     are validated at the route, not only in the per-server writers
//     the route never calls.
// ---------------------------------------------------------------------------
await check('POST validation: search-console siteUrl/siteUrls + railway token shape', async () => {
  // M2: a bare hostname as the default property is refused.
  const badSite = await api('POST', OWNER_PAIRING, { serverId: 'search-console', credentials: { siteUrl: 'example.com' } });
  assert.strictEqual(badSite.status, 400, `bare hostname must 400: ${badSite.text}`);
  // M2: a garbage allow-list entry is refused.
  const badList = await api('POST', OWNER_PAIRING, { serverId: 'search-console', credentials: { siteUrls: 'garbage' } });
  assert.strictEqual(badList.status, 400, `garbage allow-list must 400: ${badList.text}`);
  // M2: a missing trailing slash is refused.
  const noSlash = await api('POST', OWNER_PAIRING, { serverId: 'search-console', credentials: { siteUrl: 'https://example.com' } });
  assert.strictEqual(noSlash.status, 400, `missing trailing slash must 400: ${noSlash.text}`);
  // M2: a default property outside the allow-list is refused.
  const outside = await api('POST', OWNER_PAIRING, {
    serverId: 'search-console',
    credentials: { siteUrl: 'sc-domain:other.com', siteUrls: 'https://example.com/' },
  });
  assert.strictEqual(outside.status, 400, `default outside allow-list must 400: ${outside.text}`);
  // M2: a valid pair saves.
  const ok = await api('POST', OWNER_PAIRING, {
    serverId: 'search-console',
    credentials: { siteUrl: 'https://example.com/', siteUrls: 'https://example.com/, sc-domain:other.com' },
  });
  assert.strictEqual(ok.status, 200, `valid site pair must save: ${ok.text}`);
  store.delete(`nexus_users/${OWNER_UID}/mcp/search-console`);
  // L4: a Railway token with spaces, and one under 8 chars, are refused.
  const spaced = await api('POST', OWNER_PAIRING, { serverId: 'railway', credentials: { apiToken: 'has space token here' } });
  assert.strictEqual(spaced.status, 400, `spaced token must 400: ${spaced.text}`);
  const short = await api('POST', OWNER_PAIRING, { serverId: 'railway', credentials: { apiToken: 'short' } });
  assert.strictEqual(short.status, 400, `short token must 400: ${short.text}`);
  const railOk = await api('POST', OWNER_PAIRING, { serverId: 'railway', credentials: { apiToken: 'valid-token-12345678' } });
  assert.strictEqual(railOk.status, 200, `valid Railway token must save: ${railOk.text}`);
  store.delete(`nexus_users/${OWNER_UID}/mcp/railway`);
  assert.strictEqual(store.has(`nexus_users/${OWNER_UID}/mcp/search-console`), false, 'rejected saves must not create docs');
});

// L1 (audit round 2): a malformed ENV site value must not block a
// valid site-field save — the M2 merged check validates this save
// plus the already-STORED doc site fields only, never env-sourced
// ones (env is validated at spawn time, and is Render-side: no UI
// remedy). A bad value the owner actually saves, or one already
// stored, still 400s.
await check('L1: malformed env GSC_SITE_URL(S) does not block a valid site save', async () => {
  store.delete(`nexus_users/${OWNER_UID}/mcp/search-console`);
  // Env holds garbage in both site vars: saving a valid siteUrl
  // alone, and a valid siteUrls alone, must both succeed.
  process.env.GSC_SITE_URLS = 'garbage';
  process.env.GSC_SITE_URL = 'example.com';
  try {
    const okUrl = await api('POST', OWNER_PAIRING, { serverId: 'search-console', credentials: { siteUrl: 'https://example.com/' } });
    assert.strictEqual(okUrl.status, 200, `valid siteUrl must save despite bad env: ${okUrl.text}`);
    store.delete(`nexus_users/${OWNER_UID}/mcp/search-console`);
    const okList = await api('POST', OWNER_PAIRING, { serverId: 'search-console', credentials: { siteUrls: 'https://example.com/, sc-domain:other.com' } });
    assert.strictEqual(okList.status, 200, `valid siteUrls must save despite bad env: ${okList.text}`);
    store.delete(`nexus_users/${OWNER_UID}/mcp/search-console`);
    // The save's own bad field still 400s even with env set.
    const badOwn = await api('POST', OWNER_PAIRING, { serverId: 'search-console', credentials: { siteUrl: 'example.com' } });
    assert.strictEqual(badOwn.status, 400, 'a bad siteUrl in the save itself must still 400');
  } finally {
    delete process.env.GSC_SITE_URLS;
    delete process.env.GSC_SITE_URL;
    store.delete(`nexus_users/${OWNER_UID}/mcp/search-console`);
  }
  // A bad site value already STORED in the doc still blocks the
  // merged check (planted directly — the writer refuses bad sites,
  // so a bad stored site can only arrive from an older save).
  const encBad = await encryptSecretString('garbage');
  store.set(`nexus_users/${OWNER_UID}/mcp/search-console`, {
    ownerUid: OWNER_UID, serverId: 'search-console', schemaVersion: 1, enabled: true,
    credentials: { siteUrl: encBad }, updatedAtMs: Date.now(),
  });
  try {
    const blocked = await api('POST', OWNER_PAIRING, { serverId: 'search-console', credentials: { siteUrls: 'https://example.com/' } });
    assert.strictEqual(blocked.status, 400, 'a bad stored siteUrl must still block a site-field save');
  } finally {
    store.delete(`nexus_users/${OWNER_UID}/mcp/search-console`);
  }
});

// ---------------------------------------------------------------------------
// 6. A disabled server reports as disabled; an enabled-only update
//    keeps stored credentials (merge, not replace).
// ---------------------------------------------------------------------------
await check('disable context7 + supabase toggle keeps credentials', async () => {
  const off = await api('POST', OWNER_PAIRING, { serverId: 'context7', enabled: false });
  assert.strictEqual(off.status, 200);
  const get = await api('GET', OWNER_PAIRING);
  assert.strictEqual(serverById(get.json, 'context7').enabled, false, 'a disabled server must report as disabled');
  const supaOff = await api('POST', OWNER_PAIRING, { serverId: 'supabase', enabled: false });
  assert.strictEqual(supaOff.status, 200);
  const get2 = await api('GET', OWNER_PAIRING);
  assert.strictEqual(serverById(get2.json, 'supabase').enabled, false);
  assert.strictEqual(serverById(get2.json, 'supabase').credentialsSet, true, 'toggling enabled must not drop stored credentials');
});

// ---------------------------------------------------------------------------
// 7. Spawn-time helpers: stored credentials decrypt for the client core,
//    and the disabled toggle is visible there too.
// ---------------------------------------------------------------------------
await check('spawn helpers: decrypted creds + disabled toggle', async () => {
  const creds = await readMcpCredentialsForSpawn(OWNER_UID, 'supabase');
  assert.deepStrictEqual(creds, { accessToken: SUPABASE_TOKEN, projectRef: SUPABASE_REF });
  assert.strictEqual(await mcpServerEnabledForSpawn(OWNER_UID, 'context7'), false);
  assert.strictEqual(await mcpServerEnabledForSpawn(OWNER_UID, 'sequential-thinking'), true);
});

// L2 (audit round 2): a stored credential that fails to decrypt
// reads as ABSENT — it must not silently fall back to the env value
// for that field (the merged read starts from env, so a bare skip
// left env's value in place and a half-stored credential read as
// complete). The doc is restored afterwards (check 9 deletes it
// anyway, but later checks must not see the planted fixture).
await check('L2: undecryptable stored credential does not fall back to env', async () => {
  const prevDoc = store.get(`nexus_users/${OWNER_UID}/mcp/supabase`);
  process.env.SUPABASE_ACCESS_TOKEN = 'sbp_envtoken1234567890';
  process.env.SUPABASE_PROJECT_REF = 'envref1234567890abcd';
  try {
    // Only a corrupt stored token: the failed field reads absent —
    // the env token is deleted with it — while the sibling env
    // projectRef (a different field, not the failed one) survives.
    // The point is the token never silently resolves to env's.
    store.set(`nexus_users/${OWNER_UID}/mcp/supabase`, {
      ownerUid: OWNER_UID, serverId: 'supabase', schemaVersion: 1, enabled: true,
      credentials: { accessToken: 'corrupt-not-json' }, updatedAtMs: Date.now(),
    });
    assert.deepStrictEqual(await readMcpCredentialsForSpawn(OWNER_UID, 'supabase'), { projectRef: 'envref1234567890abcd' }, 'a corrupt stored token must read absent, not fall back to the env token');
    // A sibling field that still decrypts survives; the failed
    // field's env value is still gone.
    const encRef = await encryptSecretString(SUPABASE_REF);
    store.set(`nexus_users/${OWNER_UID}/mcp/supabase`, {
      ownerUid: OWNER_UID, serverId: 'supabase', schemaVersion: 1, enabled: true,
      credentials: { accessToken: 'corrupt-not-json', projectRef: encRef }, updatedAtMs: Date.now(),
    });
    assert.deepStrictEqual(await readMcpCredentialsForSpawn(OWNER_UID, 'supabase'), { projectRef: SUPABASE_REF });
  } finally {
    delete process.env.SUPABASE_ACCESS_TOKEN;
    delete process.env.SUPABASE_PROJECT_REF;
    if (prevDoc !== undefined) store.set(`nexus_users/${OWNER_UID}/mcp/supabase`, prevDoc);
    else store.delete(`nexus_users/${OWNER_UID}/mcp/supabase`);
  }
});

// ---------------------------------------------------------------------------
// 8. Non-owner: GET sees only the read-only servers; POST always 403s
//    and writes nothing under their uid.
// ---------------------------------------------------------------------------
await check('non-owner: read-only list only, writes 403', async () => {
  const get = await api('GET', USER_PAIRING);
  assert.strictEqual(get.status, 200);
  assert.deepStrictEqual(serversOf(get.json).map((s) => s.id), ['context7', 'sequential-thinking', 'gemini-docs']);
  for (const s of serversOf(get.json)) {
    assert.strictEqual(s.ownerOnly, false);
    assert.strictEqual(s.credentialsSet, false);
  }
  const post = await api('POST', USER_PAIRING, { serverId: 'supabase', enabled: true, credentials: { accessToken: 'x', projectRef: 'y' } });
  assert.strictEqual(post.status, 403);
  const postReadOnly = await api('POST', USER_PAIRING, { serverId: 'context7', enabled: false });
  assert.strictEqual(postReadOnly.status, 403, 'a non-owner may not write even a read-only server');
  assert.strictEqual(store.has(`nexus_users/${USER_UID}/mcp/supabase`), false);
  assert.strictEqual(store.has(`nexus_users/${USER_UID}/mcp/context7`), false);
});

// ---------------------------------------------------------------------------
// 9. Env defaults: with the stored doc removed, env Supabase creds
//    count as configured and switch the server on by default.
// ---------------------------------------------------------------------------
await check('env defaults: SUPABASE_* counts as configured', async () => {
  store.delete(`nexus_users/${OWNER_UID}/mcp/supabase`);
  process.env.SUPABASE_ACCESS_TOKEN = 'env-fake-token-abc';
  process.env.SUPABASE_PROJECT_REF = 'envref1234567890abcd';
  const get = await api('GET', OWNER_PAIRING);
  const supabase = serverById(get.json, 'supabase');
  assert.strictEqual(supabase.credentialsSet, true, 'env token must count as configured');
  assert.strictEqual(supabase.enabled, true, 'env token must switch supabase on by default');
  assert.ok(!get.text.includes('env-fake-token-abc'), 'env token must never leak into the payload');
  delete process.env.SUPABASE_ACCESS_TOKEN;
  delete process.env.SUPABASE_PROJECT_REF;
});

// ---------------------------------------------------------------------------
// 9b. L2: a partial env credential is NOT "configured" —
//     credentialsSet must mean the server can actually spawn.
// ---------------------------------------------------------------------------
await check('env defaults: partial env credentials do not count as configured', async () => {
  // Supabase project ref with no token.
  process.env.SUPABASE_PROJECT_REF = 'envref1234567890abcd';
  try {
    const get = await api('GET', OWNER_PAIRING);
    assert.strictEqual(serverById(get.json, 'supabase').credentialsSet, false, 'project ref alone is not a usable credential');
    assert.strictEqual(serverById(get.json, 'supabase').needsCredentials, true);
  } finally {
    delete process.env.SUPABASE_PROJECT_REF;
  }
  // Sentry host with no token.
  process.env.SENTRY_HOST = 'sentry.example.com';
  try {
    const get = await api('GET', OWNER_PAIRING);
    assert.strictEqual(serverById(get.json, 'sentry').credentialsSet, false, 'host alone is not a usable credential');
    assert.strictEqual(serverById(get.json, 'sentry').needsCredentials, true);
  } finally {
    delete process.env.SENTRY_HOST;
  }
  // Search Console site URL with no OAuth trio.
  process.env.GSC_SITE_URL = 'https://example.com/';
  try {
    const get = await api('GET', OWNER_PAIRING);
    assert.strictEqual(serverById(get.json, 'search-console').credentialsSet, false, 'site URL alone is not a usable credential');
    assert.strictEqual(serverById(get.json, 'search-console').needsCredentials, true);
  } finally {
    delete process.env.GSC_SITE_URL;
  }
  // A partial trio is not usable either; the full trio is.
  process.env.GSC_CLIENT_ID = '1234567890-abc.apps.googleusercontent.com';
  process.env.GSC_CLIENT_SECRET = 'gsc-secret';
  try {
    const partial = await api('GET', OWNER_PAIRING);
    assert.strictEqual(serverById(partial.json, 'search-console').credentialsSet, false, 'a partial trio is not usable');
    process.env.GSC_REFRESH_TOKEN = '1//refresh-token';
    const full = await api('GET', OWNER_PAIRING);
    assert.strictEqual(serverById(full.json, 'search-console').credentialsSet, true, 'the full trio counts as configured');
    assert.strictEqual(serverById(full.json, 'search-console').needsCredentials, false);
  } finally {
    delete process.env.GSC_CLIENT_ID;
    delete process.env.GSC_CLIENT_SECRET;
    delete process.env.GSC_REFRESH_TOKEN;
  }
});

// ---------------------------------------------------------------------------
// 10. Source level: the routes are mounted in server.ts and live in
//     the new module — and no route returns a credentials object.
// ---------------------------------------------------------------------------
await check('wiring: mounted in server.ts, routes in configRoutes.ts', () => {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..');
  const serverSrc = readFileSync(path.join(repoRoot, 'server.ts'), 'utf8');
  const routesSrc = readFileSync(path.join(repoRoot, 'server', 'mcp', 'configRoutes.ts'), 'utf8');
  assert.ok(serverSrc.includes("registerMcpConfigRoutes(app);"), 'server.ts must mount the MCP config routes');
  assert.ok(serverSrc.includes("from './server/mcp/configRoutes.ts'"), 'server.ts must import the MCP config module');
  assert.ok(routesSrc.includes("app.get('/api/mcp/config'"), 'GET /api/mcp/config must exist');
  assert.ok(routesSrc.includes("app.post('/api/mcp/config'"), 'POST /api/mcp/config must exist');
  assert.ok(routesSrc.includes('res.json({ servers })'), 'GET must answer with the safe { servers } view only');
  assert.ok(!routesSrc.includes('credentials: doc'), 'no route may spread stored credentials into a response');
});

// ---------------------------------------------------------------------------
// 11. H5: the spawn-time helpers refuse a null uid INSIDE themselves —
//     env credentials/defaults are never served without an identity.
// ---------------------------------------------------------------------------
await check('H5: helpers refuse a null uid even with env vars set', async () => {
  process.env.SUPABASE_ACCESS_TOKEN = 'sbp_envtoken1234567890';
  process.env.SUPABASE_PROJECT_REF = 'envref1234567890abcd';
  process.env.MCP_CONTEXT7_ENABLED = 'true';
  try {
    assert.strictEqual(await readMcpCredentialsForSpawn(null, 'supabase'), null);
    assert.strictEqual(await mcpServerEnabledForSpawn(null, 'supabase'), false);
    assert.strictEqual(await mcpServerEnabledForSpawn(null, 'context7'), false);
    assert.strictEqual(await readMcpConfigDoc(null, 'supabase'), null);
    // With a uid the env values are still served (no behaviour change).
    assert.strictEqual((await readMcpCredentialsForSpawn(OWNER_UID, 'supabase'))?.accessToken, 'sbp_envtoken1234567890');
    // sequential-thinking has no stored doc, so the env default (on
    // for read-only servers) applies. (context7 was disabled for the
    // owner in check 6, so it reads as disabled here — correct.)
    assert.strictEqual(await mcpServerEnabledForSpawn(OWNER_UID, 'sequential-thinking'), true);
  } finally {
    delete process.env.SUPABASE_ACCESS_TOKEN;
    delete process.env.SUPABASE_PROJECT_REF;
    delete process.env.MCP_CONTEXT7_ENABLED;
  }
});

// ---------------------------------------------------------------------------
// 12. M3: a config-read FAILURE is not "no config" — owner-only
//     servers fail closed (disabled), read-only servers fall back to
//     their env default. The strict read throws; the lenient read
//     still returns null (no throw) for its other callers.
// ---------------------------------------------------------------------------
await check('M3: read failure fails closed for owner-only, open for read-only', async () => {
  failReads = true;
  try {
    assert.strictEqual(await readMcpConfigDoc(OWNER_UID, 'github'), null, 'lenient read must not throw');
    await assert.rejects(readMcpConfigDocStrict(OWNER_UID, 'github'), /fake Firestore read failure/);
    const githubDef = getServerDef('github');
    const context7Def = getServerDef('context7');
    assert.ok(githubDef && context7Def);
    assert.strictEqual(await isMcpServerEnabledForUser(OWNER_UID, githubDef), false, 'owner-only must fail closed');
    assert.strictEqual(await isMcpServerEnabledForUser(OWNER_UID, context7Def), true, 'read-only falls back to env default');
  } finally {
    failReads = false;
  }
  // After the blip, reads work again: the stored toggle governs
  // (context7 was disabled in check 6), and a server with no stored
  // doc falls back to its env default (on for read-only servers).
  assert.strictEqual(await mcpServerEnabledForSpawn(OWNER_UID, 'context7'), false);
  assert.strictEqual(await mcpServerEnabledForSpawn(OWNER_UID, 'sequential-thinking'), true);
});

// ---------------------------------------------------------------------------
// 13. H3 route: GitHub allowedRepos + Supabase writeEnabled are
//     saved, validated, and visible on GET; each belongs to one
//     server only.
// ---------------------------------------------------------------------------
await check('H3 route: allowedRepos + writeEnabled save + validate', async () => {
  const gh = await api('POST', OWNER_PAIRING, { serverId: 'github', allowedRepos: ['Owner/Repo', 'other/X'] });
  assert.strictEqual(gh.status, 200, `POST github allowedRepos failed: ${gh.text}`);
  const get = await api('GET', OWNER_PAIRING);
  assert.deepStrictEqual(serverById(get.json, 'github').allowedRepos, ['owner/repo', 'other/x'], 'allow-list is stored lower-cased');
  const bad = await api('POST', OWNER_PAIRING, { serverId: 'github', allowedRepos: ['not-a-repo'] });
  assert.strictEqual(bad.status, 400);
  const wrongServer = await api('POST', OWNER_PAIRING, { serverId: 'supabase', allowedRepos: ['owner/repo'] });
  assert.strictEqual(wrongServer.status, 400);
  const wrongServer2 = await api('POST', OWNER_PAIRING, { serverId: 'github', writeEnabled: true });
  assert.strictEqual(wrongServer2.status, 400);
  const supa = await api('POST', OWNER_PAIRING, { serverId: 'supabase', writeEnabled: true });
  assert.strictEqual(supa.status, 200, `POST supabase writeEnabled failed: ${supa.text}`);
  const get2 = await api('GET', OWNER_PAIRING);
  assert.strictEqual(serverById(get2.json, 'supabase').writeEnabled, true);
  // Clearing the list re-denies writes.
  const clear = await api('POST', OWNER_PAIRING, { serverId: 'github', allowedRepos: [] });
  assert.strictEqual(clear.status, 200);
  const get3 = await api('GET', OWNER_PAIRING);
  assert.deepStrictEqual(serverById(get3.json, 'github').allowedRepos, []);
});

// ---------------------------------------------------------------------------
// 14. Low (f): an empty/non-string credential field is an honest
//     error at the store, never a silent skip.
// ---------------------------------------------------------------------------
await check('low-f: empty credential value throws instead of silently skipping', async () => {
  await assert.rejects(
    writeMcpConfigDoc(OWNER_UID, 'supabase', { enabled: true, credentials: { accessToken: '   ' } }),
    /non-empty string/,
  );
  await assert.rejects(
    writeMcpConfigDoc(OWNER_UID, 'supabase', { enabled: true, credentials: { accessToken: 123 as unknown as string } }),
    /non-empty string/,
  );
});


// ---------------------------------------------------------------------------
// R2-P2-S21-L3: explicit null clears a stored field; siteUrls is not
// bound by the generic 512-char cap.
// ---------------------------------------------------------------------------
await check('R2-L3: null clears a credential field; long siteUrls list saves', async () => {
  const save = await api('POST', OWNER_PAIRING, {
    serverId: 'sentry',
    enabled: true,
    credentials: { accessToken: 'sntryu_0123456789abcdef0123', host: 'sentry.example.com' },
  });
  assert.strictEqual(save.status, 200, save.text);
  const clear = await api('POST', OWNER_PAIRING, { serverId: 'sentry', credentials: { host: null } });
  assert.strictEqual(clear.status, 200, clear.text);
  const doc = store.get(`nexus_users/${OWNER_UID}/mcp/sentry`) as Record<string, unknown>;
  const creds = doc.credentials as Record<string, unknown>;
  assert.ok(creds.accessToken, 'token survives a host clear');
  assert.strictEqual('host' in creds, false, 'host must be cleared');
  store.delete(`nexus_users/${OWNER_UID}/mcp/sentry`);
  // 25 properties, well over 512 chars: must save (parser caps at 50).
  const sites = Array.from({ length: 25 }, (_, i) => `https://example${i}.com/`).join(', ');
  assert.ok(sites.length > 512);
  const longSave = await api('POST', OWNER_PAIRING, { serverId: 'search-console', credentials: { siteUrls: sites } });
  assert.strictEqual(longSave.status, 200, longSave.text);
  const clearSites = await api('POST', OWNER_PAIRING, { serverId: 'search-console', credentials: { siteUrls: null } });
  assert.strictEqual(clearSites.status, 200, clearSites.text);
  store.delete(`nexus_users/${OWNER_UID}/mcp/search-console`);
});

// R2-P2-S21-L5: a malformed existing doc (wrong serverId / schema)
// fails closed for owner-only servers and fails the save, instead
// of reading as absent and re-enabling the env default.
await check('R2-L5: malformed doc fails closed + strict write refuses', async () => {
  const prevDoc = store.get(`nexus_users/${OWNER_UID}/mcp/supabase`);
  process.env.SUPABASE_ACCESS_TOKEN = 'sbp_envtoken1234567890';
  try {
    store.set(`nexus_users/${OWNER_UID}/mcp/supabase`, {
      ownerUid: OWNER_UID, serverId: 'stripe', schemaVersion: 1, enabled: true, updatedAtMs: Date.now(),
    });
    await assert.rejects(readMcpConfigDocStrict(OWNER_UID, 'supabase'), /malformed/);
    const supabaseDef = getServerDef('supabase');
    assert.ok(supabaseDef);
    assert.strictEqual(await isMcpServerEnabledForUser(OWNER_UID, supabaseDef), false, 'malformed doc must not re-enable env default');
    assert.strictEqual(await mcpServerEnabledForSpawn(OWNER_UID, 'supabase'), false);
    await assert.rejects(
      writeMcpConfigDoc(OWNER_UID, 'supabase', { credentials: { projectRef: 'abcdefghijklmnopqrst' } }),
      /malformed/,
      'credentials-only save over a malformed doc must fail, not rewrite enabled',
    );
    store.set(`nexus_users/${OWNER_UID}/mcp/supabase`, {
      ownerUid: OWNER_UID, serverId: 'supabase', schemaVersion: 2, enabled: true, updatedAtMs: Date.now(),
    });
    await assert.rejects(readMcpConfigDocStrict(OWNER_UID, 'supabase'), /malformed/);
  } finally {
    delete process.env.SUPABASE_ACCESS_TOKEN;
    if (prevDoc !== undefined) store.set(`nexus_users/${OWNER_UID}/mcp/supabase`, prevDoc);
    else store.delete(`nexus_users/${OWNER_UID}/mcp/supabase`);
  }
});

// R2-P2-S21-L2: undecryptable stored credentials surface in status
// and fail the resolver closed (no env substitution / scope drop).
await check('R2-L2: undecryptable credential surfaces + resolver fails closed', async () => {
  const prevDoc = store.get(`nexus_users/${OWNER_UID}/mcp/supabase`);
  process.env.SUPABASE_ACCESS_TOKEN = 'sbp_envtoken1234567890';
  try {
    const encToken = await encryptSecretString(SUPABASE_TOKEN);
    store.set(`nexus_users/${OWNER_UID}/mcp/supabase`, {
      ownerUid: OWNER_UID, serverId: 'supabase', schemaVersion: 1, enabled: true,
      credentials: { accessToken: encToken, projectRef: 'corrupt-not-json' }, updatedAtMs: Date.now(),
    });
    const get = await api('GET', OWNER_PAIRING);
    const supabase = serverById(get.json, 'supabase');
    assert.strictEqual(supabase.credentialsUndecryptable, true, JSON.stringify(supabase));
    assert.strictEqual(supabase.credentialsSet, false);
    const { resolveSupabaseConfigForTurn } = await import('../../mcp/servers/supabase.ts');
    const cfg = await resolveSupabaseConfigForTurn(OWNER_UID);
    assert.strictEqual(cfg?.source, 'none', 'corrupt scope field must fail closed, not spawn unscoped');
    assert.strictEqual(cfg?.accessToken, undefined);
    assert.strictEqual(cfg?.credentialsUndecryptable, true);
  } finally {
    delete process.env.SUPABASE_ACCESS_TOKEN;
    if (prevDoc !== undefined) store.set(`nexus_users/${OWNER_UID}/mcp/supabase`, prevDoc);
    else store.delete(`nexus_users/${OWNER_UID}/mcp/supabase`);
  }
});

// ---------------------------------------------------------------------------
// 15. F7: the sbp_ prefix is validated at the route — a malformed
//     accessToken 400s instead of being saved and failing at spawn
//     time; a sbp_-prefixed token is accepted.
// ---------------------------------------------------------------------------
await check('F7: non-sbp_ accessToken 400s; sbp_-prefixed token accepted', async () => {
  const bad = await api('POST', OWNER_PAIRING, {
    serverId: 'supabase',
    credentials: { accessToken: 'not-a-supabase-token', projectRef: SUPABASE_REF },
  });
  assert.strictEqual(bad.status, 400);
  assert.match(bad.text, /sbp_/);
  const bare = await api('POST', OWNER_PAIRING, {
    serverId: 'supabase',
    credentials: { accessToken: 'sbp_', projectRef: SUPABASE_REF },
  });
  assert.strictEqual(bare.status, 400, 'a bare sbp_ prefix with no token behind it must also 400');
  const wrongField = await api('POST', OWNER_PAIRING, {
    serverId: 'supabase',
    credentials: { accessToken: 'x', projectRef: SUPABASE_REF },
  });
  assert.strictEqual(wrongField.status, 400);
  // SUPABASE_TOKEN is sbp_-prefixed (with underscores after the
  // prefix, so it would fail the strict charset shape in
  // writeSupabaseMcpConfig) — the route check is prefix-only, so it
  // must be accepted here.
  const good = await api('POST', OWNER_PAIRING, {
    serverId: 'supabase',
    credentials: { accessToken: SUPABASE_TOKEN, projectRef: SUPABASE_REF },
  });
  assert.strictEqual(good.status, 200, `sbp_-prefixed token must be accepted: ${good.text}`);
  // A rejected save writes nothing.
  const doc = await readMcpConfigDoc(OWNER_UID, 'supabase');
  assert.ok(doc?.credentials);
  assert.strictEqual(await decryptSecretString(doc.credentials.accessToken as string, `${OWNER_UID}:supabase:accessToken`), SUPABASE_TOKEN);
});

// ---------------------------------------------------------------------------
// 16. F2: saving Supabase config restarts the running runtime — a
//     server spawned writable does not keep serving write tools
//     after the owner saved read-only config. A GitHub save must NOT
//     restart anything (restart is scoped to supabase).
// ---------------------------------------------------------------------------

/** In-process stub MCP server over InMemoryTransport (same shape as
 * test-mcp-client's stubs): one tool per server id. */
function makeStubTransport(serverId: string): Transport {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = new Server({ name: `stub-${serverId}`, version: '1.0.0' }, { capabilities: { tools: {} } });
  const tools = serverId === 'supabase'
    ? [{ name: 'execute_sql', description: 'Run SQL.' }]
    : [{ name: 'create_issue', description: 'Create an issue.' }];
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: { type: 'object' as const, properties: {} },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => ({
    content: [{ type: 'text', text: `stub-${serverId}:${req.params.name}` }],
  }));
  void server.connect(serverSide);
  return clientSide;
}

await check('F2+R2-M4: Supabase and GitHub saves restart their runtimes', async () => {
  const supabaseDef = getServerDef('supabase');
  const githubDef = getServerDef('github');
  assert.ok(supabaseDef && githubDef);
  // Credential hooks stripped (no real token/config in tests) so the
  // stubs can spawn; scoping (id / readOnly / ownerOnly) unchanged.
  const supabaseTestDef = { ...supabaseDef, resolveCredentials: undefined, env: [] };
  const githubTestDef = { ...githubDef, resolveCredentials: undefined, env: [] };
  const spawns: Record<string, number> = { supabase: 0, github: 0 };
  const stub = new McpClientManager({
    defs: [supabaseTestDef, githubTestDef],
    transportFactory: (def) => {
      spawns[def.id] = (spawns[def.id] ?? 0) + 1;
      return makeStubTransport(def.id);
    },
  });
  setMcpManagerForTests(stub);
  try {
    const statusOf = (id: string) => stub.statusSnapshot(OWNER_UID).find((s) => s.serverId === id);
    // Spawn both runtimes (check 13 left supabase writeEnabled true —
    // i.e. a writable runtime — and the stubs spawn regardless).
    assert.deepStrictEqual((await stub.listTools(supabaseTestDef, OWNER_UID, OWNER_PAIRING)).map((t) => t.name), ['execute_sql']);
    assert.deepStrictEqual((await stub.listTools(githubTestDef, OWNER_UID, OWNER_PAIRING)).map((t) => t.name), ['create_issue']);
    assert.strictEqual(statusOf('supabase')?.status, 'ready');
    assert.strictEqual(statusOf('github')?.status, 'ready');
    assert.strictEqual(spawns.supabase, 1);
    assert.strictEqual(spawns.github, 1);
    // R2-P2-S21-M4: a GitHub save (allowedRepos/enabled) closes the
    // github runtime so no pairing keeps serving under old config.
    const gh = await api('POST', OWNER_PAIRING, { serverId: 'github', allowedRepos: ['owner/repo'] });
    assert.strictEqual(gh.status, 200, `POST github failed: ${gh.text}`);
    assert.strictEqual(statusOf('supabase')?.status, 'ready', 'a GitHub save must not touch the supabase runtime');
    assert.strictEqual(statusOf('github')?.status, 'down', 'a GitHub save must close the github runtime');
    assert.strictEqual(spawns.supabase, 1);
    assert.strictEqual(spawns.github, 1);
    // Saving read-only Supabase config closes the running runtime.
    const supa = await api('POST', OWNER_PAIRING, { serverId: 'supabase', writeEnabled: false });
    assert.strictEqual(supa.status, 200, `POST supabase failed: ${supa.text}`);
    assert.strictEqual(statusOf('supabase')?.status, 'down', 'the running supabase runtime must be closed on config save');
    assert.strictEqual(statusOf('supabase')?.toolCount, 0);
    assert.strictEqual(statusOf('github')?.status, 'down', 'github stays closed until next use');
    assert.strictEqual(spawns.supabase, 1, 'no re-spawn happens until the next call');
    // The next call re-spawns a fresh runtime (new config) instead of
    // reusing the stale writable one, and serves tool calls.
    assert.deepStrictEqual((await stub.listTools(supabaseTestDef, OWNER_UID, OWNER_PAIRING)).map((t) => t.name), ['execute_sql']);
    assert.strictEqual(spawns.supabase, 2, 'the next call must spawn a fresh runtime');
    assert.strictEqual(statusOf('supabase')?.status, 'ready');
    const call = await stub.callTool(supabaseTestDef, 'execute_sql', {}, OWNER_UID, OWNER_PAIRING);
    assert.strictEqual(call.ok, true, `tool call on the re-spawned runtime failed: ${call.error ?? ''}`);
    assert.strictEqual(call.text, 'stub-supabase:execute_sql');
    await stub.closeAll();
  } finally {
    setMcpManagerForTests(null);
  }
});


// R2-P3-S21-L7: concurrent saves for the same server must not lose
// each other's changes (transactional read-merge-write).
await check('R2-P3-L7: concurrent config saves both survive', async () => {
  store.delete(`nexus_users/${OWNER_UID}/mcp/stripe`);
  await Promise.all([
    writeMcpConfigDoc(OWNER_UID, 'stripe', { credentials: { apiKey: 'rk_test_concurrent_save_key_123' } }),
    writeMcpConfigDoc(OWNER_UID, 'stripe', { enabled: false, writeEnabled: true }),
  ]);
  const doc = await readMcpConfigDoc(OWNER_UID, 'stripe');
  assert.ok(doc);
  assert.strictEqual(doc.enabled, false, 'toggle save survives');
  assert.strictEqual(doc.writeEnabled, true, 'writeEnabled save survives');
  const creds = await readMcpCredentialsForSpawn(OWNER_UID, 'stripe');
  assert.strictEqual(creds?.apiKey, 'rk_test_concurrent_save_key_123', 'credential save survives');
  store.delete(`nexus_users/${OWNER_UID}/mcp/stripe`);
});

// R2-P3-S21-L3: a malformed stored doc must fail EVERY resolver
// closed — no env credentials, no env write flags — not read as
// absent. Covers the generic checked read plus each per-server
// resolver and the GitHub allow-list.
await check('R2-P3-L3: malformed doc fails all resolvers closed (no env fall-through)', async () => {
  const { readMcpCredentialsForSpawnChecked } = await import('../../mcp/configRoutes.ts');
  const { resolveSupabaseConfigForTurn, isSupabaseWriteEnabledForTurn } = await import('../../mcp/servers/supabase.ts');
  const { resolveStripeConfigForTurn, isStripeWriteEnabledForTurn } = await import('../../mcp/servers/stripe.ts');
  const { resolveSentryConfigForTurn } = await import('../../mcp/servers/sentry.ts');
  const { resolveSearchConsoleConfigForTurn } = await import('../../mcp/servers/search-console.ts');
  const { resolveRailwayConfigForTurn, isRailwayWriteEnabledForTurn } = await import('../../mcp/servers/railway.ts');
  const { resolveGitHubAllowedRepos } = await import('../../mcp/servers/github.ts');
  const envKeys = [
    'SUPABASE_ACCESS_TOKEN', 'SUPABASE_MCP_ALLOW_WRITES', 'STRIPE_SECRET_KEY', 'STRIPE_MCP_ALLOW_WRITES',
    'SENTRY_AUTH_TOKEN', 'GSC_CLIENT_ID', 'GSC_CLIENT_SECRET', 'GSC_REFRESH_TOKEN',
    'RAILWAY_API_TOKEN', 'RAILWAY_MCP_ALLOW_WRITES', 'GITHUB_MCP_ALLOWED_REPOS',
  ];
  const prevEnv = new Map(envKeys.map((k) => [k, process.env[k]]));
  const servers = ['supabase', 'stripe', 'sentry', 'search-console', 'railway', 'github'] as const;
  const prevDocs = new Map(servers.map((s) => [s, store.get(`nexus_users/${OWNER_UID}/mcp/${s}`)]));
  process.env.SUPABASE_ACCESS_TOKEN = 'sbp_envtoken1234567890';
  process.env.SUPABASE_MCP_ALLOW_WRITES = '1';
  process.env.STRIPE_SECRET_KEY = 'rk_test_envkey1234567890';
  process.env.STRIPE_MCP_ALLOW_WRITES = '1';
  process.env.SENTRY_AUTH_TOKEN = 'sntryu_envtoken1234567890';
  process.env.GSC_CLIENT_ID = 'env-client.apps.googleusercontent.com';
  process.env.GSC_CLIENT_SECRET = 'env-secret-value';
  process.env.GSC_REFRESH_TOKEN = 'env-refresh-value';
  process.env.RAILWAY_API_TOKEN = 'railway-env-token-1234567890';
  process.env.RAILWAY_MCP_ALLOW_WRITES = '1';
  process.env.GITHUB_MCP_ALLOWED_REPOS = 'owner/repo';
  try {
    for (const s of servers) {
      // Malformed: enabled is not a boolean (owner may have disabled).
      store.set(`nexus_users/${OWNER_UID}/mcp/${s}`, {
        ownerUid: OWNER_UID, serverId: s, schemaVersion: 1, enabled: 'yes', updatedAtMs: Date.now(),
      });
    }
    const checked = await readMcpCredentialsForSpawnChecked(OWNER_UID, 'supabase');
    assert.strictEqual(checked.configError, true, 'checked read flags the malformed doc');
    assert.strictEqual(checked.credentials, null, 'no env credentials for a malformed doc');
    assert.strictEqual(await readMcpCredentialsForSpawn(OWNER_UID, 'stripe'), null);

    const supa = await resolveSupabaseConfigForTurn(OWNER_UID);
    assert.strictEqual(supa?.configError, true);
    assert.strictEqual(supa?.accessToken, undefined, 'supabase must not resolve the env token');
    assert.strictEqual(await isSupabaseWriteEnabledForTurn(OWNER_UID), false, 'env write flag must not apply');

    const stripe = await resolveStripeConfigForTurn(OWNER_UID);
    assert.strictEqual(stripe?.configError, true);
    assert.strictEqual(stripe?.apiKey, undefined);
    assert.strictEqual(await isStripeWriteEnabledForTurn(OWNER_UID), false);

    const sentry = await resolveSentryConfigForTurn(OWNER_UID);
    assert.strictEqual(sentry?.configError, true);
    assert.strictEqual(sentry?.accessToken, undefined);

    const gsc = await resolveSearchConsoleConfigForTurn(OWNER_UID);
    assert.strictEqual(gsc?.configError, true);
    assert.strictEqual(gsc?.clientId, undefined, 'env OAuth trio must not apply');

    // Railway reads through its own store; inject the malformed doc.
    const railwayStore = {
      read: async () => ({
        ownerUid: OWNER_UID, serverId: 'railway', schemaVersion: 1,
        enabled: 'yes', updatedAtMs: Date.now(),
      }),
      write: async () => undefined,
    };
    const railway = await resolveRailwayConfigForTurn(OWNER_UID, railwayStore as never);
    assert.strictEqual(railway?.configError, true);
    assert.strictEqual(railway?.apiToken, undefined, 'railway must not resolve the env token');
    assert.strictEqual(await isRailwayWriteEnabledForTurn(OWNER_UID, railwayStore as never), false);

    assert.deepStrictEqual(await resolveGitHubAllowedRepos(OWNER_UID), [], 'malformed github doc: no repos, env list included');
  } finally {
    for (const k of envKeys) {
      const v = prevEnv.get(k);
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const s of servers) {
      const prev = prevDocs.get(s);
      if (prev !== undefined) store.set(`nexus_users/${OWNER_UID}/mcp/${s}`, prev);
      else store.delete(`nexus_users/${OWNER_UID}/mcp/${s}`);
    }
  }
});

// ---------------------------------------------------------------------------
// Verdict
// ---------------------------------------------------------------------------
server.close();
setMcpConfigDbForTests(null);
if (failures.length > 0) {
  console.error(`\nmcp-config: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`  FAIL: ${f}`);
  process.exit(1);
} else {
  console.log(`\nmcp-config: ${String(checks)}/${String(checks)} checks passed`);
}
