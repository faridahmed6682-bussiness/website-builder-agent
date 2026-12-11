// GitHub token persistence — the stored OAuth/PAT token must survive a
// Render redeploy (data/ is ephemeral disk) via Firestore.
//
// Run: npx tsx server/agent/__tests__/test-github-token-persist.ts
// Exit 0 on pass, non-zero on failure.
//
// Regression: the encrypted token used to live only in
// data/github-token.enc.json, so every Render redeploy wiped it and the
// user was disconnected (Deploy dialog: "GitHub NOT connected") even
// though the deployStatus fix (3b35ad0) made the dialog read the stored
// token. The token now persists in Firestore
// (nexus_users/{uid}/server/githubToken) when cloud storage is configured,
// with the local file as fallback; the encryption key is derived from
// SERVER_AUTH_TOKEN first, so it survives redeploys too.
//
// No live GitHub or Firestore needed: Octokit is tested against a stubbed
// fetch, Firestore is an in-memory fake injected via
// setCloudHandleForTests, and the local-file cases use the real data/
// dir with backup/restore (same pattern as test-deploy-status.ts).

import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';

const TEST_SERVER_TOKEN = 'test-server-token-for-persist-tests';
const TEST_TOKEN_A = 'gho_test-token-aaa-firestore';
const TEST_TOKEN_B = 'gho_test-token-bbb-file';
const TEST_TOKEN_C = 'gho_test-token-ccc-local-only';
const TEST_TOKEN_D = 'gho_test-token-ddd-legacy-file-key';
const DATA_DIR = path.resolve(process.cwd(), 'data');
const TOKEN_FILE = path.join(DATA_DIR, 'github-token.enc.json');
const KEY_FILE = path.join(DATA_DIR, 'github-enc-key');

// Env is read at call time by githubAuth, but set it before the import
// anyway (same pattern as test-deploy-status.ts).
process.env.SERVER_AUTH_TOKEN = TEST_SERVER_TOKEN;
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.GITHUB_TOKEN = '';

const {
  deriveGitHubTokenKey,
  deleteStoredGitHubToken,
  disconnectGitHubToken,
  getGitHubConnection,
  getGitHubToken,
  getGitHubTokenReadError,
  readStoredGitHubToken,
  setCloudHandleForTests,
  storeLegacyGitHubTokenForTests,
} = await import('../githubAuth.ts');
// C1b: legacy-slot resolution is owner-pairing-only, so every ambient
// "legacy owner" resolution below runs as a recorded owner pairing
// (isolated registry file; first registration claims ownership). The
// stored tokens stay in the legacy slot, exactly as production has
// them, and the owner pairing falls through to them.
const OWNER_PAIRING = 'f6'.repeat(16);
const REGISTRY_FILE = path.join(DATA_DIR, 'pairings-token-persist-test.json');
const { registerPairing, setPairingRegistryFileForTests, setPairingRegistryMirrorForTests } =
  await import('../pairingRegistry.ts');
await fs.rm(REGISTRY_FILE, { force: true });
setPairingRegistryFileForTests(REGISTRY_FILE);
setPairingRegistryMirrorForTests(null);
registerPairing(OWNER_PAIRING);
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
    private readonly shouldFailGet?: (() => boolean) | null,
  ) {}

  collection(name: string): FakeRef {
    return new FakeRef(this.store, `${this.path}/${name}`, this.shouldFailGet);
  }

  doc(id: string): FakeRef {
    return new FakeRef(this.store, `${this.path}/${id}`, this.shouldFailGet);
  }

  get(): Promise<{ exists: boolean; data: () => unknown }> {
    if (this.shouldFailGet?.()) return Promise.reject(new Error('Firestore unavailable (test)'));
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
  /** Test hook: while set, get() rejects whenever it returns true
   * (R2-P1-S06-M1/L3 — transient Firestore read failures). */
  failGet: (() => boolean) | null = null;

  collection(name: string): FakeRef {
    return new FakeRef(this.store, name, () => (this.failGet?.() ?? false));
  }
}

// ---------------------------------------------------------------------------
// fetch stub for Octokit (GET https://api.github.com/user only) + the
// OAuth revoke endpoint (DELETE /applications/:client_id/token, R1 M2).
// ---------------------------------------------------------------------------
const realFetch = globalThis.fetch;
let revokeStatus = 204;
// R2-P1-S06-L4: the live-verify behaviour of getGitHubConnection —
// the stubbed GET /user answers 200 with no x-oauth-scopes header by
// default (fine-grained-PAT shape: scope unknown, accepted); the
// checks below drive a scope-less token (x-oauth-scopes without
// `repo`) and a rejected token (401) through these two knobs.
let ghUserStatus = 200;
let ghScopes: string | null = null;
globalThis.fetch = (input: unknown, init?: RequestInit): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  if (url === 'https://api.github.com/user') {
    if (ghUserStatus !== 200) {
      return Promise.resolve(
        new Response(JSON.stringify({ message: 'Bad credentials' }), {
          status: ghUserStatus,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }
    return Promise.resolve(
      new Response(
        JSON.stringify({ login: 'test-user', avatar_url: 'https://example.invalid/avatar.png' }),
        { status: 200, headers: { 'content-type': 'application/json', ...(ghScopes ? { 'x-oauth-scopes': ghScopes } : {}) } },
      ),
    );
  }
  if (url.startsWith('https://api.github.com/applications/') && (init?.method || 'GET').toUpperCase() === 'DELETE') {
    // Revocation: 204 confirms, anything else is a failure (R1 M2).
    return Promise.resolve(
      revokeStatus === 204
        ? new Response(null, { status: 204 })
        : new Response(JSON.stringify({ message: 'revoke failed' }), {
            status: revokeStatus,
            headers: { 'Content-Type': 'application/json' },
          }),
    );
  }
  return Promise.reject(new Error(`Unexpected fetch in test: ${url}`));
};

// ---------------------------------------------------------------------------
// Ambient-state backup / restore (same pattern as test-deploy-status.ts).
// ---------------------------------------------------------------------------
const savedEnv: Record<string, string | undefined> = {
  SERVER_AUTH_TOKEN: process.env.SERVER_AUTH_TOKEN,
  GITHUB_TOKEN_ENCRYPTION_KEY: process.env.GITHUB_TOKEN_ENCRYPTION_KEY,
  GITHUB_TOKEN: process.env.GITHUB_TOKEN,
  GITHUB_OAUTH_CLIENT_ID: process.env.GITHUB_OAUTH_CLIENT_ID,
  GITHUB_OAUTH_CLIENT_SECRET: process.env.GITHUB_OAUTH_CLIENT_SECRET,
};
let backupTokenFile: string | null = null;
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

function tokenDocPath(): string {
  return 'nexus_users/test-uid/server/githubToken';
}

try {
  backupTokenFile = await readIfExists(TOKEN_FILE);
  backupKeyFile = await readIfExists(KEY_FILE);
  await removeIfExists(TOKEN_FILE);
  await removeIfExists(KEY_FILE);

  const fake = new FakeFirestore();
  const fakeDb = fake as unknown as Firestore;
  const useCloud = (): void => {
    setCloudHandleForTests({ db: fakeDb, uid: 'test-uid' });
  };
  const useLocalOnly = (): void => {
    setCloudHandleForTests(null);
  };

  await check('key derivation is stable and domain-separated', () => {
    const k1 = deriveGitHubTokenKey(TEST_SERVER_TOKEN);
    const k2 = deriveGitHubTokenKey(TEST_SERVER_TOKEN);
    assert.ok(k1);
    assert.ok(k2);
    assert.strictEqual(k1.length, 32);
    assert.ok(k1.equals(k2), 'same server token derives the same key');
    const k3 = deriveGitHubTokenKey('a-different-server-token');
    assert.ok(k3);
    assert.ok(!k1.equals(k3), 'a different server token derives a different key');
    assert.ok(!k1.equals(Buffer.from(TEST_SERVER_TOKEN, 'utf8')), 'derived key is not the raw server token');
    assert.strictEqual(deriveGitHubTokenKey(''), null);
    assert.strictEqual(deriveGitHubTokenKey('   '), null);
  });

  await check('store writes to Firestore, not the file, when cloud is configured', async () => {
    useCloud();
    const meta = await storeLegacyGitHubTokenForTests(TEST_TOKEN_A, 'oauth');
    assert.strictEqual(meta.login, 'test-user');
    assert.strictEqual(meta.source, 'oauth');
    const doc = fake.store.get(tokenDocPath()) as Record<string, unknown> | undefined;
    assert.ok(doc, 'Firestore doc must exist after store');
    assert.strictEqual(typeof doc.iv, 'string');
    assert.strictEqual(typeof doc.tag, 'string');
    assert.strictEqual(typeof doc.data, 'string');
    const docMeta = doc.meta as Record<string, unknown>;
    assert.strictEqual(docMeta.source, 'oauth');
    assert.strictEqual(docMeta.login, 'test-user');
    assert.strictEqual(await readIfExists(TOKEN_FILE), null, 'no local token file must be written when cloud is configured');
  });

  await check('token survives a simulated redeploy (data/ wiped, Firestore intact)', async () => {
    useCloud();
    // Simulate the Render redeploy: everything under data/ is gone.
    await removeIfExists(TOKEN_FILE);
    await removeIfExists(KEY_FILE);
    const read = await readStoredGitHubToken();
    assert.ok(read, 'token must still be readable after data/ is wiped');
    assert.strictEqual(read.token, TEST_TOKEN_A);
    assert.strictEqual(read.meta.login, 'test-user');
    assert.strictEqual(getGitHubTokenReadError(), null);
  });

  await check('Firestore wins over a stale local file', async () => {
    // Store a DIFFERENT token via the local file path (cloud off).
    useLocalOnly();
    await storeLegacyGitHubTokenForTests(TEST_TOKEN_B, 'pat');
    assert.ok(await readIfExists(TOKEN_FILE), 'local file must exist after local-only store');
    // Cloud back on: the Firestore copy (token A) must win.
    useCloud();
    const read = await readStoredGitHubToken();
    assert.ok(read);
    assert.strictEqual(read.token, TEST_TOKEN_A);
    assert.strictEqual(read.meta.source, 'oauth');
  });

  await check('disconnect deletes the Firestore copy and the file', async () => {
    useCloud();
    await deleteStoredGitHubToken();
    assert.strictEqual(fake.store.get(tokenDocPath()), undefined, 'Firestore doc must be deleted');
    assert.strictEqual(await readIfExists(TOKEN_FILE), null, 'local file must be deleted');
    const read = await readStoredGitHubToken();
    assert.strictEqual(read, null);
  });

  await check('file fallback still works when cloud is not configured', async () => {
    useLocalOnly();
    const meta = await storeLegacyGitHubTokenForTests(TEST_TOKEN_C, 'oauth');
    assert.strictEqual(meta.login, 'test-user');
    assert.strictEqual(fake.store.size, 0, 'nothing must be written to Firestore when cloud is off');
    assert.ok(await readIfExists(TOKEN_FILE), 'local file must exist after local-only store');
    const read = await readStoredGitHubToken();
    assert.ok(read);
    assert.strictEqual(read.token, TEST_TOKEN_C);
  });

  await check('legacy file-key token stays readable after the key-order change', async () => {
    useLocalOnly();
    await removeIfExists(TOKEN_FILE);
    await removeIfExists(KEY_FILE);
    // Store with NO server token and NO env key: the machine-local file
    // key is used (the pre-change behaviour).
    setEnv('SERVER_AUTH_TOKEN', undefined);
    setEnv('GITHUB_TOKEN_ENCRYPTION_KEY', undefined);
    await storeLegacyGitHubTokenForTests(TEST_TOKEN_D, 'pat');
    assert.ok(await readIfExists(KEY_FILE), 'file key must have been generated');
    assert.ok(await readIfExists(TOKEN_FILE), 'local file must exist');
    // Now the server token is configured (the post-change world): the
    // derived key cannot decrypt the old payload, but the file-key
    // fallback must still read it.
    setEnv('SERVER_AUTH_TOKEN', TEST_SERVER_TOKEN);
    const read = await readStoredGitHubToken();
    assert.ok(read, 'token encrypted under the legacy file key must stay readable');
    assert.strictEqual(read.token, TEST_TOKEN_D);
    assert.strictEqual(getGitHubTokenReadError(), null);
  });

  await check('env encryption key still round-trips through the file', async () => {
    useLocalOnly();
    await removeIfExists(TOKEN_FILE);
    await removeIfExists(KEY_FILE);
    setEnv('SERVER_AUTH_TOKEN', undefined);
    setEnv('GITHUB_TOKEN_ENCRYPTION_KEY', '22'.repeat(32));
    const meta = await storeLegacyGitHubTokenForTests(TEST_TOKEN_C, 'pat');
    assert.strictEqual(meta.source, 'pat');
    assert.strictEqual(await readIfExists(KEY_FILE), null, 'no file key must be generated when an env key is set');
    const read = await readStoredGitHubToken();
    assert.ok(read);
    assert.strictEqual(read.token, TEST_TOKEN_C);
  });

  // --- R1 M1: a PAT disconnect deletes the stored token AND warns
  // that the PAT stays valid at GitHub until deleted there.
  await check('R1 M1: PAT disconnect deletes the token and returns the delete-at-GitHub warning', async () => {
    useCloud();
    setEnv('SERVER_AUTH_TOKEN', TEST_SERVER_TOKEN);
    setEnv('GITHUB_TOKEN_ENCRYPTION_KEY', '');
    await storeLegacyGitHubTokenForTests(TEST_TOKEN_B, 'pat');
    const result = await disconnectGitHubToken(OWNER_PAIRING);
    assert.strictEqual(result.success, true);
    assert.ok(
      typeof result.message === 'string' && result.message.includes('still valid at GitHub'),
      `PAT disconnect must warn the token is still valid at GitHub, got ${String(result.message)}`,
    );
    assert.ok(
      typeof result.message === 'string' && result.message.includes('Personal access tokens'),
      'PAT disconnect must point at GitHub Settings → Personal access tokens',
    );
    assert.strictEqual(await readStoredGitHubToken(), null, 'PAT must be deleted locally');
    assert.strictEqual(fake.store.get(tokenDocPath()), undefined, 'Firestore doc must be deleted');
  });

  // --- R2 L3-R: an env-token disconnect must warn that GITHUB_TOKEN
  // stays live — the old code returned a bare success the UI rendered
  // as "GitHub disconnected" while the next status check reported
  // connected again.
  await check('R2 L3-R: env-token disconnect warns GITHUB_TOKEN stays live', async () => {
    useCloud();
    setEnv('SERVER_AUTH_TOKEN', TEST_SERVER_TOKEN);
    setEnv('GITHUB_TOKEN_ENCRYPTION_KEY', '');
    setEnv('GITHUB_TOKEN', 'ghp_FAKEENVTOKEN');
    await deleteStoredGitHubToken();
    assert.strictEqual(await readStoredGitHubToken(), null, 'precondition: no stored token');
    const result = await disconnectGitHubToken(OWNER_PAIRING);
    assert.strictEqual(result.success, true);
    assert.ok(
      typeof result.message === 'string' && result.message.includes('GITHUB_TOKEN'),
      `env disconnect must warn about GITHUB_TOKEN, got ${result.message ?? 'no message'}`,
    );
    assert.ok(
      typeof result.message === 'string' && result.message.includes('unset it'),
      `env disconnect must say to unset it, got ${result.message ?? 'no message'}`,
    );
    // The warning is honest: the env token is still the live token.
    const live = await getGitHubToken(OWNER_PAIRING);
    assert.ok(live, 'env token must still be live after the disconnect');
    assert.strictEqual(live.source, 'env');
  });

  await check('R2 L3-R: disconnect with no stored token and no env token stays a bare success', async () => {
    useCloud();
    setEnv('SERVER_AUTH_TOKEN', TEST_SERVER_TOKEN);
    setEnv('GITHUB_TOKEN', undefined);
    await deleteStoredGitHubToken();
    assert.strictEqual(await readStoredGitHubToken(), null, 'precondition: no stored token');
    const result = await disconnectGitHubToken(OWNER_PAIRING);
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.message, undefined, 'no env token set means nothing to warn about');
    setEnv('GITHUB_TOKEN', 'ghp_FAKEENVTOKEN');
  });

  // --- R3 M1: a stored token that cannot be decrypted must NOT fall
  // through to the env token. The old getGitHubToken returned the env
  // token whenever the stored read came back null, so a push deployed
  // under the env token's account while /api/github/status reported a
  // decrypt error (D15 honoured by status, bypassed by push).
  await check('R3 M1: undecryptable stored token blocks the env fallback in getGitHubToken', async () => {
    useLocalOnly();
    setEnv('SERVER_AUTH_TOKEN', TEST_SERVER_TOKEN);
    setEnv('GITHUB_TOKEN_ENCRYPTION_KEY', '');
    await removeIfExists(TOKEN_FILE);
    await removeIfExists(KEY_FILE);
    await storeLegacyGitHubTokenForTests(TEST_TOKEN_C, 'pat');
    // Corrupt the ciphertext so decryption fails with every key.
    const raw = await readIfExists(TOKEN_FILE);
    assert.ok(raw, 'token file must exist before corrupting it');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    assert.strictEqual(typeof parsed.data, 'string');
    const data = String(parsed.data);
    parsed.data = `${data.slice(0, -2)}AA`;
    await fs.writeFile(TOKEN_FILE, JSON.stringify(parsed), 'utf-8');
    setEnv('GITHUB_TOKEN', 'ghp_FAKEENVTOKEN');
    const read = await readStoredGitHubToken();
    assert.strictEqual(read, null, 'corrupt token must not read');
    assert.ok(getGitHubTokenReadError(), 'a read error must be recorded for the corrupt token');
    const token = await getGitHubToken(OWNER_PAIRING);
    assert.strictEqual(token, null, 'getGitHubToken must NOT fall back to the env token when the stored token is undecryptable');
    const conn = await getGitHubConnection(OWNER_PAIRING);
    assert.strictEqual(conn.connected, false, 'status must not report connected on a decrypt failure');
    assert.ok(
      typeof conn.error === 'string' && /could not be decrypted/i.test(conn.error),
      `status must surface the decrypt error, got ${String(conn.error)}`,
    );
    // And with no stored token at all, the env fallback still works.
    await removeIfExists(TOKEN_FILE);
    assert.strictEqual(await readStoredGitHubToken(), null, 'precondition: no stored token after removal');
    assert.strictEqual(getGitHubTokenReadError(), null, 'no stored token means no read error');
    const envToken = await getGitHubToken(OWNER_PAIRING);
    assert.ok(envToken, 'env fallback must still work when no stored token exists');
    assert.strictEqual(envToken.source, 'env');
    setEnv('GITHUB_TOKEN', '');
  });

  // --- R2-P1-S06-M1: a transient Firestore failure in the token read
  // must NOT fall through to the env token — the stored token is alive
  // but unreachable, and the old code read the failed read as "no
  // token" and deployed under the env token's account (the D15
  // wrong-account deploy, via a new path).
  await check('R2-P1-S06-M1: a transient Firestore read failure refuses the env fallback', async () => {
    useCloud();
    setEnv('SERVER_AUTH_TOKEN', TEST_SERVER_TOKEN);
    setEnv('GITHUB_TOKEN_ENCRYPTION_KEY', '');
    setEnv('GITHUB_TOKEN', 'ghp_FAKEENVTOKEN');
    await storeLegacyGitHubTokenForTests(TEST_TOKEN_A, 'oauth');
    fake.failGet = () => true;
    try {
      const token = await getGitHubToken(OWNER_PAIRING);
      assert.strictEqual(token, null, 'env fallback must be refused when the stored-token read fails');
      const conn = await getGitHubConnection(OWNER_PAIRING);
      assert.strictEqual(conn.connected, false, 'status must not report connected on a read failure');
      assert.ok(
        typeof conn.error === 'string' && /could not be read/i.test(conn.error),
        `status must surface the read error, got ${String(conn.error)}`,
      );
      assert.strictEqual(await readStoredGitHubToken(), null, 'failed read must not return a token');
      assert.ok(getGitHubTokenReadError(), 'a read error must be recorded for the failed read');
    } finally {
      fake.failGet = null;
    }
    // Reads restored: the stored token is readable again.
    const read = await readStoredGitHubToken();
    assert.ok(read, 'token must still be readable after the blip');
    assert.strictEqual(read.token, TEST_TOKEN_A);
    setEnv('GITHUB_TOKEN', '');
  });

  // --- R2-P1-S06-L3: when the connection says OAuth but the stored
  // entry cannot be re-read, revocation cannot be confirmed — the
  // disconnect must fail with the token kept, not delete the stored
  // copy and report success with a live token at GitHub.
  await check('R2-P1-S06-L3: OAuth disconnect fails (token kept) when the stored entry cannot be re-read', async () => {
    useCloud();
    setEnv('SERVER_AUTH_TOKEN', TEST_SERVER_TOKEN);
    setEnv('GITHUB_TOKEN_ENCRYPTION_KEY', '');
    setEnv('GITHUB_TOKEN', '');
    await storeLegacyGitHubTokenForTests(TEST_TOKEN_A, 'oauth');
    setEnv('GITHUB_OAUTH_CLIENT_ID', 'test-client-id');
    setEnv('GITHUB_OAUTH_CLIENT_SECRET', 'test-client-secret');
    revokeStatus = 204;
    // The connection reads succeed (owner pairing: own slot, then
    // legacy slot — gets 1-2); the stored-entry re-reads inside
    // disconnect (gets 3+) fail.
    let getCalls = 0;
    fake.failGet = () => ++getCalls >= 3;
    let result: { success: boolean; error?: string } | undefined;
    try {
      result = await disconnectGitHubToken(OWNER_PAIRING);
    } finally {
      fake.failGet = null;
    }
    assert.ok(result, 'disconnect must return a result');
    assert.strictEqual(result.success, false, 'unconfirmed revocation must not report success');
    assert.ok(
      typeof result.error === 'string' && /could not confirm revocation/i.test(result.error),
      `error must say revocation could not be confirmed, got ${String(result.error)}`,
    );
    const read = await readStoredGitHubToken();
    assert.ok(read, 'token must be kept so revocation can be retried');
    assert.strictEqual(read.token, TEST_TOKEN_A);
  });

  // --- R2-P1-S06-L4: a stored token is live-verified on the
  // connection path — a token revoked at GitHub, or with its `repo`
  // scope removed after connect, must report a reconnect error
  // instead of "connected" until a deploy fails at push time.
  await check('R2-P1-S06-L4: a stored token without repo scope reports not connected', async () => {
    useCloud();
    setEnv('SERVER_AUTH_TOKEN', TEST_SERVER_TOKEN);
    setEnv('GITHUB_TOKEN_ENCRYPTION_KEY', '');
    setEnv('GITHUB_TOKEN', '');
    await storeLegacyGitHubTokenForTests(TEST_TOKEN_A, 'oauth');
    ghScopes = 'read:user';
    try {
      const conn = await getGitHubConnection(OWNER_PAIRING);
      assert.strictEqual(conn.connected, false, 'a scope-less stored token must not report connected');
      assert.ok(
        typeof conn.error === 'string' && /repo scope/.test(conn.error),
        `error must name the repo scope, got ${String(conn.error)}`,
      );
    } finally {
      ghScopes = null;
    }
    // With the scope header absent (fine-grained-PAT shape) the token
    // is accepted again.
    const connOk = await getGitHubConnection(OWNER_PAIRING);
    assert.strictEqual(connOk.connected, true, 'a token with unknown scope must still report connected');
  });

  await check('R2-P1-S06-L4: a stored token rejected by GitHub reports a reconnect error', async () => {
    useCloud();
    setEnv('SERVER_AUTH_TOKEN', TEST_SERVER_TOKEN);
    setEnv('GITHUB_TOKEN_ENCRYPTION_KEY', '');
    await storeLegacyGitHubTokenForTests(TEST_TOKEN_A, 'oauth');
    ghUserStatus = 401;
    try {
      const conn = await getGitHubConnection(OWNER_PAIRING);
      assert.strictEqual(conn.connected, false, 'a revoked stored token must not report connected');
      assert.ok(
        typeof conn.error === 'string' && /rejected|revoked/i.test(conn.error),
        `error must say the token was rejected, got ${String(conn.error)}`,
      );
    } finally {
      ghUserStatus = 200;
    }
  });

  // --- R1 M2: a failed OAuth revocation keeps the token and reports
  // an error instead of { success: true }.
  await check('R1 M2: OAuth disconnect with no OAuth App configured keeps the token and reports an error', async () => {
    useCloud();
    setEnv('SERVER_AUTH_TOKEN', TEST_SERVER_TOKEN);
    setEnv('GITHUB_TOKEN_ENCRYPTION_KEY', '');
    await storeLegacyGitHubTokenForTests(TEST_TOKEN_A, 'oauth');
    // No OAuth App credentials: revokeOAuthToken reports
    // { revoked: false, alreadyGone: false } without ever calling
    // GitHub — the revocation cannot be confirmed.
    setEnv('GITHUB_OAUTH_CLIENT_ID', undefined);
    setEnv('GITHUB_OAUTH_CLIENT_SECRET', undefined);
    const result = await disconnectGitHubToken(OWNER_PAIRING);
    assert.strictEqual(result.success, false, 'failed revocation must not report success');
    assert.ok(
      typeof result.error === 'string' && result.error.includes('still valid'),
      `error must say the token is still valid, got ${String(result.error)}`,
    );
    const read = await readStoredGitHubToken();
    assert.ok(read, 'token must be kept so revocation can be retried');
    assert.strictEqual(read.token, TEST_TOKEN_A);
  });

  await check('R1 M2: OAuth disconnect with a GitHub 500 on revoke keeps the token', async () => {
    useCloud();
    setEnv('SERVER_AUTH_TOKEN', TEST_SERVER_TOKEN);
    setEnv('GITHUB_TOKEN_ENCRYPTION_KEY', '');
    await storeLegacyGitHubTokenForTests(TEST_TOKEN_D, 'oauth');
    setEnv('GITHUB_OAUTH_CLIENT_ID', 'test-client-id');
    setEnv('GITHUB_OAUTH_CLIENT_SECRET', 'test-client-secret');
    revokeStatus = 500;
    try {
      const result = await disconnectGitHubToken(OWNER_PAIRING);
      assert.strictEqual(result.success, false, 'GitHub 500 on revoke must not report success');
      const read = await readStoredGitHubToken();
      assert.ok(read, 'token must be kept after a failed revoke');
      assert.strictEqual(read.token, TEST_TOKEN_D);
    } finally {
      revokeStatus = 204;
    }
  });

  await check('R1 M2: OAuth disconnect with a GitHub 404 on revoke deletes the token (already revoked)', async () => {
    useCloud();
    setEnv('SERVER_AUTH_TOKEN', TEST_SERVER_TOKEN);
    setEnv('GITHUB_TOKEN_ENCRYPTION_KEY', '');
    await storeLegacyGitHubTokenForTests(TEST_TOKEN_D, 'oauth');
    setEnv('GITHUB_OAUTH_CLIENT_ID', 'test-client-id');
    setEnv('GITHUB_OAUTH_CLIENT_SECRET', 'test-client-secret');
    // 404 = the user already revoked the token in GitHub Settings —
    // there is nothing left to revoke, so disconnect must delete the
    // stored record instead of staying permanently stuck.
    revokeStatus = 404;
    try {
      const result = await disconnectGitHubToken(OWNER_PAIRING);
      assert.strictEqual(result.success, true, 'a 404 revoke must not fail disconnect');
      const read = await readStoredGitHubToken();
      assert.strictEqual(read, null, 'token must be deleted after a 404 revoke');
    } finally {
      revokeStatus = 204;
    }
  });

  await check('R1 M2: OAuth disconnect with a confirmed revocation deletes the token', async () => {
    useCloud();
    setEnv('SERVER_AUTH_TOKEN', TEST_SERVER_TOKEN);
    setEnv('GITHUB_TOKEN_ENCRYPTION_KEY', '');
    // R4 L1: do NOT rely on file-order state for the env precondition
    // — the R3 M1 check above ends with GITHUB_TOKEN='' (and the
    // intervening checks never restore it), so set it explicitly here.
    setEnv('GITHUB_TOKEN', 'ghp_FAKEENVTOKEN');
    await storeLegacyGitHubTokenForTests(TEST_TOKEN_C, 'oauth');
    setEnv('GITHUB_OAUTH_CLIENT_ID', 'test-client-id');
    setEnv('GITHUB_OAUTH_CLIENT_SECRET', 'test-client-secret');
    revokeStatus = 204;
    const result = await disconnectGitHubToken(OWNER_PAIRING);
    assert.strictEqual(result.success, true);
    // GITHUB_TOKEN is set (see above), so the env token keeps the
    // connection live after the OAuth token is deleted — the result
    // must carry the env warning, not a bare success. It must still
    // carry no PAT warning (an OAuth token was deleted, not a PAT).
    assert.ok(
      typeof result.message === 'string' && result.message.includes('GITHUB_TOKEN'),
      `OAuth disconnect with a live env token must warn about GITHUB_TOKEN, got ${String(result.message)}`,
    );
    assert.ok(
      typeof result.message === 'string' && !result.message.includes('still valid at GitHub'),
      'OAuth disconnect must not carry the PAT warning',
    );
    assert.strictEqual(await readStoredGitHubToken(), null, 'token must be deleted after a confirmed revocation');
  });

  // --- R4 L1: the PAT + live-env coexistence case had NO test at all
  // (the R1 M1 PAT check runs with GITHUB_TOKEN=''), so the R3
  // coexistence fix had zero passing coverage for a stored PAT. A
  // PAT disconnect with a live env token must carry BOTH warnings —
  // the PAT stays valid at GitHub AND the env var keeps the
  // connection live — not a PAT-only message and not a bare success.
  await check('R4 L1: PAT disconnect with a live env token warns about both the PAT and GITHUB_TOKEN', async () => {
    useCloud();
    setEnv('SERVER_AUTH_TOKEN', TEST_SERVER_TOKEN);
    setEnv('GITHUB_TOKEN_ENCRYPTION_KEY', '');
    setEnv('GITHUB_TOKEN', 'ghp_FAKEENVTOKEN');
    await storeLegacyGitHubTokenForTests(TEST_TOKEN_B, 'pat');
    const result = await disconnectGitHubToken(OWNER_PAIRING);
    assert.strictEqual(result.success, true);
    assert.ok(
      typeof result.message === 'string' && result.message.includes('still valid at GitHub'),
      `PAT+env disconnect must warn the PAT is still valid at GitHub, got ${String(result.message)}`,
    );
    assert.ok(
      typeof result.message === 'string' && result.message.includes('GITHUB_TOKEN'),
      `PAT+env disconnect must warn about GITHUB_TOKEN, got ${result.message}`,
    );
    assert.strictEqual(await readStoredGitHubToken(), null, 'PAT must be deleted locally');
    assert.strictEqual(fake.store.get(tokenDocPath()), undefined, 'Firestore doc must be deleted');
    const live = await getGitHubToken(OWNER_PAIRING);
    assert.ok(live, 'env token must still be live after the PAT disconnect');
    assert.strictEqual(live.source, 'env');
  });
} finally {
  // Restore ambient state.
  globalThis.fetch = realFetch;
  setCloudHandleForTests(null);
  await removeIfExists(REGISTRY_FILE);
  for (const [k, v] of Object.entries(savedEnv)) setEnv(k, v);
  await removeIfExists(TOKEN_FILE);
  await removeIfExists(KEY_FILE);
  if (backupTokenFile !== null) {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(TOKEN_FILE, backupTokenFile, { mode: 0o600 });
  }
  if (backupKeyFile !== null) {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(KEY_FILE, backupKeyFile, { mode: 0o600 });
  }
}

if (failures.length > 0) {
  console.error(`github-token-persist: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`github-token-persist: all ${String(checks)} checks passed`);
