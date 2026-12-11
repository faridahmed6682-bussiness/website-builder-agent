// Round-3 security audit fixes (2026-12-03) — M1/M2/L1.
//
// M1: disconnecting a stored GitHub token while GITHUB_TOKEN is also
// set returned a bare (PAT-only) success while the env token kept the
// connection live. The connection is now re-read AFTER the delete and
// the result carries ENV_DISCONNECT_MESSAGE when still connected via
// env (combined with the PAT warning when both apply).
// M2: scrubKeyMaterial missed Groq `gsk_` keys and fine-grained
// `github_pat_` PATs, so system logs could store them verbatim. Both
// shapes are now scrubbed, and sanitizeTestKeyError shares the one
// regex so the two paths cannot drift again.
// L1: listRouterKeys / readGeminiKeysFromStores failed open when
// ownerKey was omitted — the full unfiltered pool came back. The
// default is now env-only; the whole pool needs an explicit
// { unfiltered: true } (server-side catalog reads only).
//
// Every check below is a NEGATIVE CONTROL where the finding allows
// it: each assertion FAILS on the pre-fix behaviour and passes only
// with the fix.
//
// Run: npx tsx server/agent/__tests__/test-r3-security-fixes.ts
// Exit 0 on pass, non-zero on failure.
//
// No live services needed: all state lives in a temp cwd's data/ dir
// (chdir BEFORE importing — the agent modules resolve data paths at
// load), keys are fake values, fetch is stubbed (GitHub user + revoke
// only — any other fetch is a failure), Firestore is an in-memory fake.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const PAIRING_A = 'aa'.repeat(16);
const PAIRING_B = 'bb'.repeat(16);

const FAKE_ENV_GEMINI = 'AIzaFakeEnvGeminiKeyForR3Test000000000';
const FAKE_ROUTER_KEY_A = 'fake-router-key-a-r3';
const FAKE_ROUTER_KEY_B = 'fake-router-key-b-r3';
const FAKE_SECRET_KEY_A = 'fake-secret-key-a-r3';
const FAKE_SECRET_KEY_B = 'fake-secret-key-b-r3';
const FAKE_GROQ_KEY = `gsk_${'A'.repeat(52)}`;
const FAKE_FINE_PAT = `github_pat_${'B'.repeat(22)}_${'C'.repeat(59)}`;
const FAKE_CLASSIC_PAT = `ghp_${'D'.repeat(36)}`;
const FAKE_SK_KEY = `sk-${'E'.repeat(32)}`;
const FAKE_AIZA_KEY = `AIza${'F'.repeat(35)}`;
const FAKE_GH_PAT = 'ghp_FAKEGHPATFORR3TEST';
const FAKE_GH_ENV = 'ghp_FAKEGHENVTOKENR3TEST';

process.env.SERVER_AUTH_TOKEN = 'r3-test-server-token-0123456789abcdef';
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.GEMINI_API_KEY = FAKE_ENV_GEMINI;
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.GITHUB_OAUTH_CLIENT_ID = 'test-client-id';
process.env.GITHUB_OAUTH_CLIENT_SECRET = 'test-client-secret';

const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r3-secfix-'));
process.chdir(TMP_DIR);

// --- Fixtures ---------------------------------------------------------------
await fs.mkdir(path.join(TMP_DIR, 'data'), { recursive: true });
await fs.writeFile(path.join(TMP_DIR, 'data', 'router-keys.json'), JSON.stringify([
  { id: 'rk-a', provider: 'gemini', key: FAKE_ROUTER_KEY_A, addedBy: PAIRING_A },
  { id: 'rk-b', provider: 'gemini', key: FAKE_ROUTER_KEY_B, addedBy: PAIRING_B },
]), 'utf-8');
await fs.writeFile(path.join(TMP_DIR, '.secrets.json'), JSON.stringify([
  { id: 'sk-a', provider: 'gemini', name: 'A key', apiKey: FAKE_SECRET_KEY_A, isActive: true, addedBy: PAIRING_A },
  { id: 'sk-b', provider: 'gemini', name: 'B key', apiKey: FAKE_SECRET_KEY_B, isActive: true, addedBy: PAIRING_B },
]), 'utf-8');

// --- In-memory fake Firestore (only the chain githubAuth uses) --------------
class FakeRef {
  constructor(
    private readonly store: Map<string, unknown>,
    private readonly path: string,
  ) {}

  collection(name: string): FakeRef {
    return new FakeRef(this.store, `${this.path}/${name}`);
  }

  doc(id: string): FakeRef {
    return new FakeRef(this.store, `${this.path}/${id}`);
  }

  get(): Promise<{ exists: boolean; data: () => unknown }> {
    const data = this.store.get(this.path);
    return Promise.resolve({ exists: data !== undefined, data: () => data });
  }

  set(data: Record<string, unknown>): Promise<void> {
    this.store.set(this.path, { ...data });
    return Promise.resolve();
  }

  delete(): Promise<void> {
    this.store.delete(this.path);
    return Promise.resolve();
  }
}

class FakeFirestore {
  readonly store = new Map<string, unknown>();

  collection(name: string): FakeRef {
    return new FakeRef(this.store, name);
  }
}

const fake = new FakeFirestore();

const {
  deleteStoredGitHubToken,
  disconnectGitHubToken,
  getGitHubConnection,
  getGitHubToken,
  readStoredGitHubToken,
  setCloudHandleForTests,
  storeLegacyGitHubTokenForTests,
} = await import('../githubAuth.ts');
import type { Firestore } from 'firebase-admin/firestore';
const { listRouterKeys } = await import('../../router/keys.ts');
const { readGeminiKeysFromStores } = await import('../modelChain.ts');
const { addSystemLog, getSystemLogs, scrubKeyMaterial, sanitizeTestKeyError } = await import('../apiOrchestrator.ts');

setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
// C1b: legacy-slot resolution is owner-pairing-only; the M1 checks run
// as a recorded owner pairing (isolated registry in the temp cwd).
const OWNER_PAIRING = 'dd'.repeat(16);
const { registerPairing, setPairingRegistryFileForTests, setPairingRegistryMirrorForTests } =
  await import('../pairingRegistry.ts');
setPairingRegistryFileForTests(path.join(process.cwd(), 'data', 'pairings.json'));
setPairingRegistryMirrorForTests(null);
registerPairing(OWNER_PAIRING);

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

function setEnv(name: string, value: string | undefined): void {
  process.env[name] = value === undefined ? '' : value;
}

// --- Fetch stub: GitHub user + OAuth revoke only -----------------------------
const realFetch = globalThis.fetch;
globalThis.fetch = (input: unknown, init?: RequestInit): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  if (url === 'https://api.github.com/user') {
    return Promise.resolve(
      new Response(
        JSON.stringify({ login: 'fake-user', avatar_url: 'https://example.invalid/avatar.png' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
  }
  if (url.startsWith('https://api.github.com/applications/') && (init?.method || 'GET').toUpperCase() === 'DELETE') {
    return Promise.resolve(new Response(null, { status: 204 }));
  }
  return Promise.reject(new Error(`Unexpected fetch in test: ${url}`));
};

try {
  // -------------------------------------------------------------------------
  // M1 — stored-token + env-token coexistence on disconnect
  // -------------------------------------------------------------------------
  await check('M1: PAT disconnect with GITHUB_TOKEN set warns about BOTH the PAT and the env token', async () => {
    setEnv('GITHUB_TOKEN', FAKE_GH_ENV);
    await storeLegacyGitHubTokenForTests(FAKE_GH_PAT, 'pat');
    const before = await getGitHubConnection(OWNER_PAIRING);
    const beforeSource = before.connected ? before.source : 'none';
    assert.strictEqual(before.connected, true, 'precondition: stored PAT connected');
    assert.strictEqual(beforeSource, 'pat', 'precondition: source is pat');
    const result = await disconnectGitHubToken(OWNER_PAIRING);
    assert.strictEqual(result.success, true);
    assert.ok(
      typeof result.message === 'string' && result.message.includes('still valid at GitHub'),
      `must keep the PAT warning, got ${result.message ?? 'no message'}`,
    );
    assert.ok(
      typeof result.message === 'string' && result.message.includes('GITHUB_TOKEN'),
      `must add the env warning, got ${result.message ?? 'no message'}`,
    );
    assert.strictEqual(await readStoredGitHubToken(), null, 'stored PAT must be deleted');
    const after = await getGitHubConnection(OWNER_PAIRING);
    const afterSource = after.connected ? after.source : 'none';
    assert.strictEqual(after.connected, true, 'status must still report connected via env');
    assert.strictEqual(afterSource, 'env', 'status source must be env after the delete');
    const live = await getGitHubToken(OWNER_PAIRING);
    assert.ok(live, 'env token must still be the live token');
    assert.strictEqual(live.source, 'env');
  });

  await check('M1: PAT disconnect with NO env token warns about the PAT only', async () => {
    setEnv('GITHUB_TOKEN', undefined);
    await storeLegacyGitHubTokenForTests(FAKE_GH_PAT, 'pat');
    const result = await disconnectGitHubToken(OWNER_PAIRING);
    assert.strictEqual(result.success, true);
    assert.ok(
      typeof result.message === 'string' && result.message.includes('still valid at GitHub'),
      `must keep the PAT warning, got ${result.message ?? 'no message'}`,
    );
    assert.ok(
      typeof result.message === 'string' && !result.message.includes('GITHUB_TOKEN'),
      `must not warn about an env token that is not set, got ${result.message ?? 'no message'}`,
    );
    assert.strictEqual((await getGitHubConnection(OWNER_PAIRING)).connected, false, 'no env token means truly disconnected');
  });

  await check('M1: OAuth disconnect with GITHUB_TOKEN set warns about the env token (no PAT warning)', async () => {
    setEnv('GITHUB_TOKEN', FAKE_GH_ENV);
    await storeLegacyGitHubTokenForTests('gho_test-oauth-token-r3', 'oauth');
    const result = await disconnectGitHubToken(OWNER_PAIRING);
    assert.strictEqual(result.success, true);
    assert.ok(
      typeof result.message === 'string' && result.message.includes('GITHUB_TOKEN'),
      `must warn the env token stays live, got ${result.message ?? 'no message'}`,
    );
    assert.ok(
      typeof result.message === 'string' && !result.message.includes('still valid at GitHub'),
      'OAuth disconnect must not carry the PAT warning',
    );
    assert.strictEqual(await readStoredGitHubToken(), null, 'OAuth token must be deleted after a confirmed revocation');
    const after = await getGitHubConnection(OWNER_PAIRING);
    const afterSource = after.connected ? after.source : 'none';
    assert.strictEqual(after.connected, true, 'status must still report connected via env');
    assert.strictEqual(afterSource, 'env');
  });

  await check('M1: disconnect with no stored token and no env token stays a bare success', async () => {
    setEnv('GITHUB_TOKEN', undefined);
    await deleteStoredGitHubToken();
    assert.strictEqual(await readStoredGitHubToken(), null, 'precondition: no stored token');
    const result = await disconnectGitHubToken(OWNER_PAIRING);
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.message, undefined, 'nothing live means nothing to warn about');
    setEnv('GITHUB_TOKEN', FAKE_GH_ENV);
  });

  // -------------------------------------------------------------------------
  // M2 — scrubKeyMaterial covers gsk_ and github_pat_
  // -------------------------------------------------------------------------
  await check('M2: scrubKeyMaterial redacts a Groq gsk_ key', () => {
    const out = scrubKeyMaterial(`Groq 401 invalid key ${FAKE_GROQ_KEY} end`);
    assert.strictEqual(out.includes(FAKE_GROQ_KEY), false, 'Groq key must not survive scrubbing');
    assert.ok(out.includes('[key-redacted]'), 'scrubbed text must carry the placeholder');
  });

  await check('M2: scrubKeyMaterial redacts a fine-grained github_pat_ PAT', () => {
    const out = scrubKeyMaterial(`GitHub auth failed for ${FAKE_FINE_PAT} end`);
    assert.strictEqual(out.includes(FAKE_FINE_PAT), false, 'fine-grained PAT must not survive scrubbing');
    assert.ok(out.includes('[key-redacted]'), 'scrubbed text must carry the placeholder');
  });

  await check('M2: addSystemLog stores neither shape in message nor details', () => {
    addSystemLog({
      level: 'error',
      category: 'execution',
      message: `Groq call failed: invalid key ${FAKE_GROQ_KEY}`,
      details: `GitHub call failed: bad credentials ${FAKE_FINE_PAT}`,
    });
    const latest = getSystemLogs()[0];
    assert.ok(latest, 'a log entry must exist');
    assert.strictEqual(latest.message.includes(FAKE_GROQ_KEY), false, 'message must not store the Groq key');
    assert.strictEqual((latest.details || '').includes(FAKE_FINE_PAT), false, 'details must not store the PAT');
    assert.ok(!getSystemLogs().some((e) => `${e.message} ${e.details || ''}`.includes(FAKE_GROQ_KEY)), 'no stored entry may hold the Groq key');
    assert.ok(!getSystemLogs().some((e) => `${e.message} ${e.details || ''}`.includes(FAKE_FINE_PAT)), 'no stored entry may hold the PAT');
  });

  await check('M2: previously-covered shapes still scrub (AIza / sk- / ghp_ / Bearer)', () => {
    assert.strictEqual(scrubKeyMaterial(`key ${FAKE_AIZA_KEY}`).includes(FAKE_AIZA_KEY), false);
    assert.strictEqual(scrubKeyMaterial(`key ${FAKE_SK_KEY}`).includes(FAKE_SK_KEY), false);
    assert.strictEqual(scrubKeyMaterial(`key ${FAKE_CLASSIC_PAT}`).includes(FAKE_CLASSIC_PAT), false);
    assert.strictEqual(scrubKeyMaterial('Bearer abcdef12345678').includes('abcdef12345678'), false);
  });

  await check('M2: plain text without key shapes passes through unchanged (no over-scrubbing)', () => {
    const plain = 'quota exceeded for project my-project';
    assert.strictEqual(scrubKeyMaterial(plain), plain, 'ordinary log text must survive verbatim');
  });

  await check('M2: sanitizeTestKeyError shares the regex — a gsk_ echo returns the generic message', () => {
    const out = sanitizeTestKeyError(`Groq 401 invalid key ${FAKE_GROQ_KEY}`, 'groq');
    assert.strictEqual(out.includes(FAKE_GROQ_KEY), false, 'the Groq key must never round-trip in a test-key error');
    assert.strictEqual(out, 'Could not verify this key — check the key and try again.');
    const outPat = sanitizeTestKeyError(`auth failed ${FAKE_FINE_PAT}`, 'gemini');
    assert.strictEqual(outPat.includes(FAKE_FINE_PAT), false, 'the PAT must never round-trip in a test-key error');
  });

  // -------------------------------------------------------------------------
  // L1 — key pools fail closed without an ownerKey
  // -------------------------------------------------------------------------
  await check('L1: unscoped listRouterKeys is env-only (no pairing dashboard/secrets key)', async () => {
    const keys = await listRouterKeys('gemini');
    assert.ok(keys.length > 0, 'env keys must still be returned unscoped');
    assert.ok(keys.every((k) => k.source === 'env'), `unscoped pool must be env-only, got ${JSON.stringify(keys.map((k) => k.id))}`);
    assert.ok(!keys.some((k) => k.id === 'rk-a' || k.id === 'rk-b' || k.id === 'sk-a' || k.id === 'sk-b'), 'no pairing key may leak to an unscoped read');
  });

  await check('L1: listRouterKeys with an owner still returns only that owner’s keys', async () => {
    const aKeys = await listRouterKeys('gemini', { ownerKey: PAIRING_A });
    const aIds = aKeys.map((k) => k.id);
    assert.ok(aIds.includes('rk-a') && aIds.includes('sk-a'), `A must see its own keys, got ${JSON.stringify(aIds)}`);
    assert.ok(!aIds.includes('rk-b') && !aIds.includes('sk-b'), `A must not see B keys, got ${JSON.stringify(aIds)}`);
  });

  await check('L1: listRouterKeys with { unfiltered: true } returns the whole pool (catalog escape hatch)', async () => {
    const keys = await listRouterKeys('gemini', { unfiltered: true });
    const ids = keys.map((k) => k.id);
    assert.ok(ids.includes('rk-a') && ids.includes('rk-b'), `unfiltered pool must hold both pairings’ keys, got ${JSON.stringify(ids)}`);
  });

  await check('L1: unscoped readGeminiKeysFromStores is env-only', async () => {
    const keys = await readGeminiKeysFromStores();
    assert.ok(keys.includes(FAKE_ENV_GEMINI), 'env key must still be returned unscoped');
    assert.ok(!keys.includes(FAKE_ROUTER_KEY_A) && !keys.includes(FAKE_ROUTER_KEY_B), 'no dashboard key may leak to an unscoped read');
    assert.ok(!keys.includes(FAKE_SECRET_KEY_A) && !keys.includes(FAKE_SECRET_KEY_B), 'no secrets-pool key may leak to an unscoped read');
  });

  await check('L1: readGeminiKeysFromStores with an owner returns only that owner’s keys (+ env)', async () => {
    const bKeys = await readGeminiKeysFromStores(PAIRING_B);
    assert.ok(bKeys.includes(FAKE_ENV_GEMINI), 'env keys stay shared for a scoped read');
    assert.ok(bKeys.includes(FAKE_ROUTER_KEY_B) && bKeys.includes(FAKE_SECRET_KEY_B), `B must see its own keys, got ${JSON.stringify(bKeys)}`);
    assert.ok(!bKeys.includes(FAKE_ROUTER_KEY_A) && !bKeys.includes(FAKE_SECRET_KEY_A), 'B must not see A’s keys');
  });

  await check('L1: readGeminiKeysFromStores with { unfiltered: true } returns the whole pool', async () => {
    const keys = await readGeminiKeysFromStores(undefined, { unfiltered: true });
    assert.ok(keys.includes(FAKE_ROUTER_KEY_A) && keys.includes(FAKE_ROUTER_KEY_B), 'catalog read must see both pairings’ dashboard keys');
    assert.ok(keys.includes(FAKE_SECRET_KEY_A) && keys.includes(FAKE_SECRET_KEY_B), 'catalog read must see both pairings’ secrets keys');
  });
} finally {
  globalThis.fetch = realFetch;
  setCloudHandleForTests(null);
}

if (failures.length > 0) {
  console.error(`r3-security-fixes: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`r3-security-fixes: all ${String(checks)} checks passed`);
