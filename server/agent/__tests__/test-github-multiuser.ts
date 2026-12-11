// Multi-user GitHub connections — each paired browser gets its own
// GitHub token slot, and one pairing's token is NEVER used for another
// pairing's deploy.
//
// Run: npx tsx server/agent/__tests__/test-github-multiuser.ts
// Exit 0 on pass, non-zero on failure.
//
// Regression: the site used to keep ONE GitHub connection (the legacy
// doc/file) for every browser, so a second person connecting would
// overwrite the owner's token — and their deploys would push with the
// owner's token. Now POST /api/auth/pair mints a per-pairing id
// (nexus_pair_id cookie) and each pairing stores its token in its own
// slot: Firestore nexus_users/{uid}/githubTokens/{pairingId} or local
// file data/github-token-{pairingId}.enc.json. C1b: the legacy slot is
// the OWNER's — only a recorded owner pairing resolves it; a null or
// malformed pairing resolves nothing.
//
// No live GitHub or Firestore needed: Octokit is tested against a
// stubbed fetch (a different login per test token, matched on the
// Authorization header), Firestore is an in-memory fake injected via
// setCloudHandleForTests, and the local-file cases use the real data/
// dir with backup/restore (same pattern as
// test-github-token-persist.ts).

import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';

const TEST_SERVER_TOKEN = 'test-server-token-for-multiuser-tests';
const TEST_TOKEN_LEGACY = 'gho_test-multiuser-legacy';
const TEST_TOKEN_A = 'gho_test-multiuser-aaa';
const TEST_TOKEN_B = 'gho_test-multiuser-bbb';
const PAIRING_A = 'aa'.repeat(16);
const PAIRING_B = 'bb'.repeat(16);
const PAIRING_OWNER = 'dd'.repeat(16);
const DATA_DIR = path.resolve(process.cwd(), 'data');
const TOKEN_FILE = path.join(DATA_DIR, 'github-token.enc.json');
const KEY_FILE = path.join(DATA_DIR, 'github-enc-key');
const TOKEN_FILE_A = path.join(DATA_DIR, `github-token-${PAIRING_A}.enc.json`);
const TOKEN_FILE_B = path.join(DATA_DIR, `github-token-${PAIRING_B}.enc.json`);

// Env is read at call time by githubAuth, but set it before the import
// anyway (same pattern as test-github-token-persist.ts).
process.env.SERVER_AUTH_TOKEN = TEST_SERVER_TOKEN;
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.GITHUB_TOKEN = '';

const {
  deleteStoredGitHubToken,
  getGitHubConnection,
  getGitHubToken,
  getGitHubTokenReadError,
  normalizePairingId,
  readStoredGitHubToken,
  setCloudHandleForTests,
  storeGitHubToken, storeLegacyGitHubTokenForTests,
} = await import('../githubAuth.ts');
const { resolveGitHubToken } = await import('../githubPush.ts');
const { registerPairing, setPairingRegistryFileForTests, setPairingRegistryMirrorForTests } =
  await import('../pairingRegistry.ts');
// C1b: legacy resolution is owner-pairing-only. Isolated registry:
// PAIRING_OWNER registers first (claims ownership), A/B are non-owners.
const REGISTRY_FILE = path.join(DATA_DIR, 'pairings-multiuser-test.json');
await fs.rm(REGISTRY_FILE, { force: true });
setPairingRegistryFileForTests(REGISTRY_FILE);
setPairingRegistryMirrorForTests(null);
registerPairing(PAIRING_OWNER);
registerPairing(PAIRING_A);
registerPairing(PAIRING_B);
import type { Firestore } from 'firebase-admin/firestore';

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function setEnv(name: string, value: string | undefined): void {
  // Empty string is falsy everywhere these vars are read, so it is
  // equivalent to unset for the checks below and avoids the
  // dynamic-delete lint rule.
  process.env[name] = value === undefined ? '' : value;
}

// ---------------------------------------------------------------------------
// In-memory fake Firestore (only the chain githubAuth uses:
// collection().doc().collection().doc().get()/set()/delete()).
// ---------------------------------------------------------------------------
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

// ---------------------------------------------------------------------------
// fetch stub for Octokit (GET https://api.github.com/user only). The
// login returned depends on WHICH test token the request carries, so a
// crossed token is caught by the login, not just the token text.
// ---------------------------------------------------------------------------
const TOKEN_LOGINS = new Map<string, string>([
  [TEST_TOKEN_LEGACY, 'legacy-user'],
  [TEST_TOKEN_A, 'user-a'],
  [TEST_TOKEN_B, 'user-b'],
]);

const realFetch = globalThis.fetch;

function authorizationHeader(init?: RequestInit): string {
  const headers = init?.headers;
  if (!headers) return '';
  if (headers instanceof Headers) return headers.get('authorization') || '';
  if (Array.isArray(headers)) {
    for (const [name, value] of headers) {
      if (name.toLowerCase() === 'authorization') return value;
    }
    return '';
  }
  return headers.authorization || headers.Authorization || '';
}

globalThis.fetch = (input: unknown, init?: RequestInit): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  if (url === 'https://api.github.com/user') {
    const auth = input instanceof Request ? input.headers.get('authorization') || '' : authorizationHeader(init);
    for (const [token, login] of TOKEN_LOGINS) {
      if (auth.includes(token)) {
        return Promise.resolve(
          new Response(JSON.stringify({ login, avatar_url: 'https://example.invalid/avatar.png' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      }
    }
    return Promise.resolve(
      new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401, headers: { 'content-type': 'application/json' } }),
    );
  }
  return Promise.reject(new Error(`Unexpected fetch in test: ${url}`));
};

// ---------------------------------------------------------------------------
// Ambient-state backup / restore (same pattern as test-github-token-persist.ts).
// ---------------------------------------------------------------------------
const savedEnv: Record<string, string | undefined> = {
  SERVER_AUTH_TOKEN: process.env.SERVER_AUTH_TOKEN,
  GITHUB_TOKEN_ENCRYPTION_KEY: process.env.GITHUB_TOKEN_ENCRYPTION_KEY,
  GITHUB_TOKEN: process.env.GITHUB_TOKEN,
};
let backupTokenFile: string | null = null;
let backupTokenFileA: string | null = null;
let backupTokenFileB: string | null = null;
let backupKeyFile: string | null = null;

async function readIfExists(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, 'utf-8');
  } catch {
    return null;
  }
}

async function removeIfExists(file: string): Promise<void> {
  await fs.unlink(file).catch(() => undefined);
}

function legacyDocPath(): string {
  return 'nexus_users/test-uid/server/githubToken';
}

function pairingDocPath(pairingId: string): string {
  return `nexus_users/test-uid/githubTokens/${pairingId}`;
}

try {
  backupTokenFile = await readIfExists(TOKEN_FILE);
  backupTokenFileA = await readIfExists(TOKEN_FILE_A);
  backupTokenFileB = await readIfExists(TOKEN_FILE_B);
  backupKeyFile = await readIfExists(KEY_FILE);
  await removeIfExists(TOKEN_FILE);
  await removeIfExists(TOKEN_FILE_A);
  await removeIfExists(TOKEN_FILE_B);
  await removeIfExists(KEY_FILE);

  const fake = new FakeFirestore();
  const fakeDb = fake as unknown as Firestore;
  const useCloud = (): void => {
    setCloudHandleForTests({ db: fakeDb, uid: 'test-uid' });
  };
  const useLocalOnly = (): void => {
    setCloudHandleForTests(null);
  };

  await check('invalid pairing ids normalize to null (no slot, C1b)', () => {
    assert.strictEqual(normalizePairingId(null), null);
    assert.strictEqual(normalizePairingId(undefined), null);
    assert.strictEqual(normalizePairingId(''), null);
    assert.strictEqual(normalizePairingId('not-a-pairing-id'), null);
    assert.strictEqual(normalizePairingId('zz'.repeat(16)), null, 'non-hex must not pass');
    assert.strictEqual(normalizePairingId('aa'.repeat(15)), null, 'too short must not pass');
    assert.strictEqual(normalizePairingId(PAIRING_A), PAIRING_A);
  });

  await check('each pairing stores in its own Firestore doc, legacy untouched', async () => {
    useCloud();
    const legacyMeta = await storeLegacyGitHubTokenForTests(TEST_TOKEN_LEGACY, 'oauth');
    assert.strictEqual(legacyMeta.login, 'legacy-user');
    const metaA = await storeGitHubToken(TEST_TOKEN_A, 'oauth', PAIRING_A);
    assert.strictEqual(metaA.login, 'user-a');
    const metaB = await storeGitHubToken(TEST_TOKEN_B, 'pat', PAIRING_B);
    assert.strictEqual(metaB.login, 'user-b');
    assert.strictEqual(metaB.source, 'pat');
    assert.ok(fake.store.get(legacyDocPath()), 'legacy doc must exist');
    assert.ok(fake.store.get(pairingDocPath(PAIRING_A)), 'pairing A doc must exist');
    assert.ok(fake.store.get(pairingDocPath(PAIRING_B)), 'pairing B doc must exist');
    assert.strictEqual(await readIfExists(TOKEN_FILE), null, 'no local file must be written when cloud is configured');
    assert.strictEqual(await readIfExists(TOKEN_FILE_A), null);
    assert.strictEqual(await readIfExists(TOKEN_FILE_B), null);
  });

  await check('each pairing reads only its own token (no cross-slot fallback)', async () => {
    useCloud();
    // C1b: the legacy token resolves for the OWNER pairing only —
    // a null pairing gets nothing.
    assert.strictEqual(await getGitHubToken(null), null, 'null pairing must not resolve the legacy token');
    const legacy = await getGitHubToken(PAIRING_OWNER);
    assert.ok(legacy);
    assert.strictEqual(legacy.token, TEST_TOKEN_LEGACY);
    const a = await getGitHubToken(PAIRING_A);
    assert.ok(a);
    assert.strictEqual(a.token, TEST_TOKEN_A);
    assert.strictEqual(a.source, 'oauth');
    const b = await getGitHubToken(PAIRING_B);
    assert.ok(b);
    assert.strictEqual(b.token, TEST_TOKEN_B);
    assert.strictEqual(b.source, 'pat');
    const connA = await getGitHubConnection(PAIRING_A);
    assert.ok(connA.connected);
    assert.strictEqual(connA.login, 'user-a');
    const connB = await getGitHubConnection(PAIRING_B);
    assert.ok(connB.connected);
    assert.strictEqual(connB.login, 'user-b');
    const connLegacy = await getGitHubConnection(PAIRING_OWNER);
    assert.ok(connLegacy.connected);
    assert.strictEqual(connLegacy.login, 'legacy-user');
    assert.strictEqual(getGitHubTokenReadError(), null);
  });

  await check('deploy path never sees another pairing token text', async () => {
    useCloud();
    // resolveGitHubToken is the exact function the deploy push calls.
    const tokenForA = await resolveGitHubToken(undefined, PAIRING_A);
    const tokenForB = await resolveGitHubToken(undefined, PAIRING_B);
    const tokenForLegacy = await resolveGitHubToken(undefined, PAIRING_OWNER);
    assert.strictEqual(tokenForA, TEST_TOKEN_A);
    assert.strictEqual(tokenForB, TEST_TOKEN_B);
    assert.strictEqual(tokenForLegacy, TEST_TOKEN_LEGACY);
    assert.ok(!tokenForB.includes('aaa'), 'B deploy token must not contain A token material');
    assert.ok(!tokenForA.includes('bbb'), 'A deploy token must not contain B token material');
  });

  await check('a pairing with no stored token gets nothing (no legacy fallback)', async () => {
    useCloud();
    const unknownPairing = 'cc'.repeat(16);
    const read = await readStoredGitHubToken(unknownPairing);
    assert.strictEqual(read, null, 'an unknown pairing must read null even though legacy + A + B exist');
    const token = await getGitHubToken(unknownPairing);
    assert.strictEqual(token, null);
    const conn = await getGitHubConnection(unknownPairing);
    assert.strictEqual(conn.connected, false);
  });

  await check('disconnect for A deletes only A doc', async () => {
    useCloud();
    await deleteStoredGitHubToken(PAIRING_A);
    assert.strictEqual(fake.store.get(pairingDocPath(PAIRING_A)), undefined, 'A doc must be deleted');
    assert.ok(fake.store.get(pairingDocPath(PAIRING_B)), 'B doc must survive A disconnect');
    assert.ok(fake.store.get(legacyDocPath()), 'legacy doc must survive A disconnect');
    assert.strictEqual(await getGitHubToken(PAIRING_A), null);
    const b = await getGitHubToken(PAIRING_B);
    assert.ok(b);
    assert.strictEqual(b.token, TEST_TOKEN_B);
  });

  await check('file fallback is per-pairing and never touches the legacy file', async () => {
    useLocalOnly();
    await removeIfExists(TOKEN_FILE);
    await removeIfExists(TOKEN_FILE_A);
    await removeIfExists(TOKEN_FILE_B);
    const metaA = await storeGitHubToken(TEST_TOKEN_A, 'oauth', PAIRING_A);
    assert.strictEqual(metaA.login, 'user-a');
    assert.ok(await readIfExists(TOKEN_FILE_A), 'per-pairing file must exist after local-only store');
    assert.strictEqual(await readIfExists(TOKEN_FILE), null, 'legacy file must not be written by a pairing store');
    assert.strictEqual(await readIfExists(TOKEN_FILE_B), null, 'B file must not be written by an A store');
    const readA = await readStoredGitHubToken(PAIRING_A);
    assert.ok(readA);
    assert.strictEqual(readA.token, TEST_TOKEN_A);
    assert.strictEqual(await readStoredGitHubToken(PAIRING_B), null, 'B must read null when only A stored locally');
    // Legacy stored locally afterwards stays separate.
    await storeLegacyGitHubTokenForTests(TEST_TOKEN_LEGACY, 'pat');
    assert.ok(await readIfExists(TOKEN_FILE), 'legacy file must exist after legacy store');
    const readLegacy = await readStoredGitHubToken(null);
    assert.ok(readLegacy);
    assert.strictEqual(readLegacy.token, TEST_TOKEN_LEGACY);
    const readAAfter = await readStoredGitHubToken(PAIRING_A);
    assert.ok(readAAfter);
    assert.strictEqual(readAAfter.token, TEST_TOKEN_A, 'A must still read its own token after a legacy store');
    // Disconnect A locally deletes only A's file.
    await deleteStoredGitHubToken(PAIRING_A);
    assert.strictEqual(await readIfExists(TOKEN_FILE_A), null, 'A file must be deleted');
    assert.ok(await readIfExists(TOKEN_FILE), 'legacy file must survive A disconnect');
  });
} finally {
  // Restore ambient state.
  globalThis.fetch = realFetch;
  setCloudHandleForTests(null);
  await removeIfExists(REGISTRY_FILE);
  for (const [k, v] of Object.entries(savedEnv)) setEnv(k, v);
  await removeIfExists(TOKEN_FILE);
  await removeIfExists(TOKEN_FILE_A);
  await removeIfExists(TOKEN_FILE_B);
  await removeIfExists(KEY_FILE);
  if (backupTokenFile !== null) {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(TOKEN_FILE, backupTokenFile, { mode: 0o600 });
  }
  if (backupTokenFileA !== null) {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(TOKEN_FILE_A, backupTokenFileA, { mode: 0o600 });
  }
  if (backupTokenFileB !== null) {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(TOKEN_FILE_B, backupTokenFileB, { mode: 0o600 });
  }
  if (backupKeyFile !== null) {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(KEY_FILE, backupKeyFile, { mode: 0o600 });
  }
}

if (failures.length > 0) {
  console.error(`github-multiuser: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`github-multiuser: all ${String(checks)} checks passed`);
