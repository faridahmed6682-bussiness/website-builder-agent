// Pass 2 slice S06 (auth) regression tests — R2-P2-S06-H1/H2, M1-M5,
// L1-L11. Run: npx tsx server/agent/__tests__/test-r2p2-s06-auth.ts
// No live Firebase/GitHub: Admin Auth + Firestore are fakes, GitHub and
// Identity Toolkit run against a stubbed fetch, and all file stores
// land in a tmp cwd.
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Firestore } from 'firebase-admin/firestore';

const REPO_ROOT = process.cwd();
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r2p2-s06-'));
process.chdir(TMP_DIR);
const DATA_DIR = path.join(TMP_DIR, 'data');
await fs.mkdir(DATA_DIR, { recursive: true });

const ADMIN = 'faridahmed6682@gmail.com';
const PA = 'a'.repeat(32);
const PB = 'b'.repeat(32);
const PC = 'c'.repeat(32);
const PD = 'd'.repeat(32);
const LONG_SERVER = 'test-server-value-0123456789abcdef0123';
const FAKE_GH = 'test-github-value-0001';
const FAKE_API_KEY = `AIza${'a'.repeat(35)}`;

function setEnv(name: string, value: string | undefined): void {
  process.env[name] = value === undefined ? '' : value;
}
setEnv('SERVER_AUTH_TOKEN', LONG_SERVER);
setEnv('GITHUB_TOKEN', undefined);
setEnv('GITHUB_TOKEN_ENCRYPTION_KEY', undefined);
setEnv('FIREBASE_CONFIG_ENCRYPTION_KEY', undefined);
setEnv('FIREBASE_CONFIG_ENCRYPTION_KEY_PREVIOUS', undefined);
setEnv('RENDER_EXTERNAL_URL', undefined);
setEnv('NODE_ENV', 'test');
setEnv('GITHUB_OAUTH_CLIENT_ID', 'test-client-id');
setEnv('GITHUB_OAUTH_CLIENT_SECRET', 'test-client-secret-value');

// --- fetch stub -------------------------------------------------------------
let ghUserStatus = 200;
let ghLogin = 'test-user';
let revokeStatus = 204;
const realFetch = globalThis.fetch;
globalThis.fetch = ((input: unknown, _init?: RequestInit): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  if (url === 'https://api.github.com/user') {
    if (ghUserStatus !== 200) {
      return Promise.resolve(new Response(JSON.stringify({ message: 'Bad credentials' }), { status: ghUserStatus, headers: { 'Content-Type': 'application/json' } }));
    }
    return Promise.resolve(new Response(
      JSON.stringify({ login: ghLogin, avatar_url: 'https://example.invalid/live.png' }),
      { status: 200, headers: { 'content-type': 'application/json', 'x-oauth-scopes': 'repo' } },
    ));
  }
  if (url.startsWith('https://api.github.com/applications/')) {
    return Promise.resolve(revokeStatus === 204
      ? new Response(null, { status: 204 })
      : new Response(JSON.stringify({ message: 'not found' }), { status: revokeStatus, headers: { 'Content-Type': 'application/json' } }));
  }
  if (url.startsWith('https://identitytoolkit.googleapis.com/')) {
    return Promise.resolve(new Response(JSON.stringify({ error: { message: 'MISSING_EMAIL' } }), { status: 400, headers: { 'Content-Type': 'application/json' } }));
  }
  return Promise.reject(new Error(`Unexpected fetch in test: ${url}`));
}) as typeof fetch;

// --- fake Firestore ---------------------------------------------------------
class FakeRef {
  constructor(
    private readonly fake: FakeFirestore,
    private readonly p: string,
  ) {}
  collection(name: string): FakeRef { return new FakeRef(this.fake, `${this.p}/${name}`); }
  doc(id: string): FakeRef { return new FakeRef(this.fake, `${this.p}/${id}`); }
  get(): Promise<{ exists: boolean; data: () => unknown }> {
    if (this.fake.hang) return new Promise(() => undefined);
    const data = this.fake.store.get(this.p);
    return Promise.resolve({ exists: data !== undefined, data: () => data });
  }
  set(data: Record<string, unknown>): Promise<void> {
    if (this.fake.hang) return new Promise(() => undefined);
    this.fake.store.set(this.p, { ...data });
    return Promise.resolve();
  }
  delete(): Promise<void> {
    if (this.fake.hang) return new Promise(() => undefined);
    this.fake.store.delete(this.p);
    return Promise.resolve();
  }
}
class FakeFirestore {
  readonly store = new Map<string, unknown>();
  hang = false;
  collection(name: string): FakeRef { return new FakeRef(this, name); }
}

const google = await import('../googleSignIn.ts');
const gh = await import('../githubAuth.ts');
const fb = await import('../firebaseConnect.ts');
const authMod = await import('../../auth.ts');
const registry = await import('../pairingRegistry.ts');
const { setFirestoreReadTimeoutMsForTests } = await import('../userKeyPools.ts');
const { deployStatus } = await import('../deployService.ts');
const { resolveGitHubToken } = await import('../githubPush.ts');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try { await fn(); } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
async function rm(file: string): Promise<void> {
  await fs.rm(file, { recursive: true, force: true }).catch(() => undefined);
}
const identityFile = (p: string) => path.join(DATA_DIR, `google-identity-${p}.json`);
const tokenFile = (p: string | null) => path.join(DATA_DIR, p ? `github-token-${p}.enc.json` : 'github-token.enc.json');

try {
  // H1: stored identity admin requires verified email.
  await check('H1: unverified admin profile stores/reads as user; verified as admin', async () => {
    const bad = await google.storeFirebaseIdentity(PA, { uid: 'uid-1', email: ADMIN, email_verified: false });
    assert.strictEqual(bad.role, 'user');
    assert.strictEqual((await google.getGoogleIdentity(PA))?.role, 'user');
    const good = await google.storeFirebaseIdentity(PB, { uid: 'uid-2', email: ADMIN, email_verified: true });
    assert.strictEqual(good.role, 'admin');
    assert.strictEqual(google.roleForEmail(ADMIN, false), 'user');
    assert.strictEqual(google.roleForEmail(ADMIN, true), 'admin');
    assert.strictEqual(google.roleForEmail(ADMIN), 'user');
  });

  await check('H1/L10: revalidation demotes unverified/removed/revoked-session identities', async () => {
    await google.storeFirebaseIdentity(PA, { uid: 'uid-1', email: 'someone@example.com', email_verified: true });
    const stub = (user: Record<string, unknown>) => google.setAdminAuthForTests({ getUser: async () => user } as never);
    stub({ disabled: false, email: ADMIN, emailVerified: false });
    assert.strictEqual((await google.getGoogleIdentity(PA))?.role, 'user', 'email changed to unverified admin must not grant admin');
    await google.storeFirebaseIdentity(PA, { uid: 'uid-1', email: ADMIN, email_verified: true });
    stub({ disabled: false, email: ADMIN, emailVerified: false });
    assert.strictEqual((await google.getGoogleIdentity(PA))?.role, 'user', 'unchanged email, now unverified, must demote');
    stub({ disabled: false, email: undefined, emailVerified: false });
    assert.strictEqual(await google.getGoogleIdentity(PA), null, 'removed email must read signed out');
    stub({ disabled: false, email: ADMIN, emailVerified: true, tokensValidAfterTime: new Date(Date.now() + 60_000).toISOString() });
    assert.strictEqual(await google.getGoogleIdentity(PA), null, 'session revoked after verification must read signed out');
    assert.strictEqual(await google.revalidateCheckpointUid('uid-1', Date.now() - 60_000), null);
    google.setAdminAuthForTests(undefined);
  });

  await check('L10: future verifiedAtMs beyond skew is expired', async () => {
    const now = Date.now();
    const base = { uid: 'u', email: 'x@example.com', role: 'user' as const };
    assert.strictEqual(google.isGoogleIdentityExpired({ ...base, verifiedAtMs: now + 24 * 3600_000 }, now), true);
    assert.strictEqual(google.isGoogleIdentityExpired({ ...base, verifiedAtMs: now + 60_000 }, now), false);
    assert.strictEqual(await google.revalidateCheckpointUid('u', now + 24 * 3600_000, now), null);
  });

  await check('L10: adoption refreshes verifiedAtMs and email_verified from verified profile', async () => {
    await rm(identityFile(PC));
    const old = Date.now() - 29 * 24 * 3600_000;
    await fs.writeFile(path.join(DATA_DIR, 'google-identity.json'), JSON.stringify({ uid: 'uid-9', email: ADMIN, role: 'admin', verifiedAtMs: old }), { mode: 0o600 });
    const res = await google.adoptLegacyIdentityForPairing(PC, { uid: 'uid-9', email: ADMIN, email_verified: true });
    assert.strictEqual(res.adopted, true);
    assert.ok((res.identity?.verifiedAtMs ?? 0) > old + 24 * 3600_000, 'verifiedAtMs must refresh on adoption');
    assert.strictEqual(res.identity?.email_verified, true);
    assert.strictEqual(res.identity?.role, 'admin');
    await rm(path.join(DATA_DIR, 'google-identity.json'));
  });

  // H2 + source-level route checks.
  const serverSrc = await fs.readFile(path.join(REPO_ROOT, 'server.ts'), 'utf-8');
  const useAuthSrc = await fs.readFile(path.join(REPO_ROOT, 'src/lib/useGoogleAuth.ts'), 'utf-8');
  const configSrc = await fs.readFile(path.join(REPO_ROOT, 'server/mcp/configRoutes.ts'), 'utf-8');
  await check('H2: deployed-environment helper + local-session gate', () => {
    const fn = (google as unknown as Record<string, unknown>).isDeployedEnvironment as (() => boolean) | undefined;
    assert.strictEqual(typeof fn, 'function', 'isDeployedEnvironment must be exported');
    setEnv('RENDER_EXTERNAL_URL', 'https://example.invalid');
    assert.strictEqual(fn?.(), true);
    setEnv('RENDER_EXTERNAL_URL', undefined);
    assert.strictEqual(fn?.(), false);
    const at = serverSrc.indexOf("app.post('/api/auth/local-session'");
    // R2-P3-S06: slice to the next route, not a fixed window — the
    // M1 unknown-registry comment pushed registerPairing past 1600.
    const block = serverSrc.slice(at, serverSrc.indexOf("app.post('/api/auth/unpair'", at));
    assert.ok(block.includes('isDeployedEnvironment()'), 'local-session must refuse deployed hosts');
    assert.ok(block.indexOf('isDeployedEnvironment()') < block.indexOf('registerPairing(pairingId);'));
  });
  await check('M2/M3: frontend sign-out always disconnects; refresh reconciles uid mismatch', () => {
    assert.ok(!useAuthSrc.includes('if (!fbUser) {\n        setUser(null);\n        return;'), 'sign-out must not skip server disconnect');
    assert.ok(useAuthSrc.includes("fetch(\n        '/api/google/disconnect'") || useAuthSrc.includes("'/api/google/disconnect'"));
    assert.ok(useAuthSrc.includes('/api/google/signin') && /mismatch|fbUser\.uid|currentUser\?\.uid/.test(useAuthSrc), 'refresh must re-sign-in when slot uid differs');
  });
  await check('M3/M4/L1/L7: server routes verify bearer, check revocation pre-store, relinquish owner, setup warns', () => {
    const connAt = serverSrc.indexOf("app.get('/api/google/connection'");
    const conn = serverSrc.slice(connAt, connAt + 1800);
    assert.ok(conn.includes('verifyFirebaseIdToken') && conn.includes('mismatch'), 'connection must verify bearer and report mismatch');
    const signinAt = serverSrc.indexOf("app.post('/api/google/signin'");
    const signin = serverSrc.slice(signinAt, signinAt + 14000);
    assert.ok(signin.indexOf('isPairingRevoked') !== -1 && signin.indexOf('isPairingRevoked') < signin.indexOf('storeFirebaseIdentity'), 'revocation checked before store');
    assert.ok(signin.indexOf('ensurePairingRegistryReady') < signin.indexOf('storeFirebaseIdentity'), 'hydrate before store');
    const discAt = serverSrc.indexOf("app.post('/api/google/disconnect'");
    // Pass3 lengthened disconnect (identity checks before relinquish).
    assert.ok(serverSrc.slice(discAt, discAt + 3600).includes('relinquishOwnerPairing(pairingId)'), 'disconnect must relinquish owner flag');
    const setupAt = serverSrc.indexOf("app.post('/api/firebase/setup'");
    const setup = serverSrc.slice(setupAt, setupAt + 2600);
    assert.ok(setup.includes('result.warning') && setup.includes('result.verified ?'), 'setup must mirror unverified warning');
    assert.ok(configSrc.includes("identity.role === 'admin'"), 'MCP acting identity must use verified-derived role');
  });

  await check('L1: relinquish clears owner; verified-admin re-register reclaims via marker', async () => {
    registry.setPairingRegistryFileForTests(path.join(DATA_DIR, 'pairings.json'));
    registry.registerPairing(PA);
    assert.strictEqual(registry.isOwnerPairing(PA), true);
    const relinquish = (registry as unknown as Record<string, unknown>).relinquishOwnerPairing as ((id: string) => boolean) | undefined;
    assert.strictEqual(typeof relinquish, 'function');
    assert.strictEqual(relinquish?.(PA), true);
    assert.strictEqual(registry.isOwnerPairing(PA), false);
    registry.registerPairing(PB, { claimOwnerIfNone: false });
    assert.strictEqual(registry.isOwnerPairing(PB), false);
    registry.registerPairing(PA, { claimOwnerIfNone: true });
    assert.strictEqual(registry.isOwnerPairing(PA), true, 'admin re-sign-in on relinquished pairing reclaims');
  });

  // M1: GitHub Firestore timeouts.
  await check('M1/L11: hung GitHub Firestore read/write/delete are bounded; write fallback warns', async () => {
    const fake = new FakeFirestore();
    fake.hang = true;
    gh.setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
    setFirestoreReadTimeoutMsForTests(50);
    try {
      const read = await gh.readStoredGitHubTokenWithError(PA);
      assert.strictEqual(read.token, null);
      assert.ok(read.error, 'hung read must surface error, not hang or env-fallback');
      assert.strictEqual(await gh.deleteStoredGitHubToken(PA), false);
      await rm(tokenFile(PA));
      const meta = await gh.storeGitHubToken(FAKE_GH, 'pat', PA) as { warning?: string };
      assert.ok(meta.warning && /local/i.test(meta.warning), `file fallback must warn, got ${JSON.stringify(meta)}`);
    } finally {
      setFirestoreReadTimeoutMsForTests(null);
      gh.setCloudHandleForTests(null);
    }
  });

  // M5/L2/L3 file-store behaviour.
  await check('M5: unlink failure (directory in place of file) reports delete failure', async () => {
    await rm(identityFile(PD));
    await fs.mkdir(identityFile(PD));
    assert.strictEqual((await google.disconnectFirebaseIdentity(PD)).success, false);
    await rm(identityFile(PD));
    await rm(tokenFile(PD));
    await fs.mkdir(tokenFile(PD));
    assert.strictEqual(await gh.deleteStoredGitHubToken(PD), false);
    const read = await gh.readStoredGitHubTokenWithError(PD);
    assert.ok(read.error, 'L3: unreadable token file must error, not read as absent');
    await rm(tokenFile(PD));
  });
  await check('L2: invalid pairing ids never touch the legacy slot', async () => {
    const legacy = path.join(DATA_DIR, 'google-identity.json');
    await fs.writeFile(legacy, JSON.stringify({ uid: 'legacy-uid', email: 'l@example.com', role: 'user', verifiedAtMs: Date.now() }), { mode: 0o600 });
    assert.strictEqual((await google.disconnectFirebaseIdentity('garbage')).success, false);
    assert.ok(await fs.readFile(legacy, 'utf-8'), 'legacy identity must survive invalid-id disconnect');
    await assert.rejects(() => google.storeFirebaseIdentity('garbage', { uid: 'u', email: 'x@example.com', email_verified: true }), /pairing/i);
    await assert.rejects(() => gh.storeGitHubToken(FAKE_GH, 'pat', 'garbage'), /pairing|pair this browser/i); // C1b refusal wording
    await assert.rejects(() => gh.newOAuthState('garbage'), /pairing/i);
    assert.strictEqual(await gh.deleteStoredGitHubToken('garbage'), false);
    await rm(legacy);
  });
  await check('L3: empty decrypted token is an error, not absent', async () => {
    setEnv('SERVER_AUTH_TOKEN', undefined);
    setEnv('GITHUB_TOKEN_ENCRYPTION_KEY', '11'.repeat(32));
    const key = Buffer.from('11'.repeat(32), 'hex');
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([cipher.update('', 'utf8'), cipher.final()]);
    await fs.writeFile(tokenFile(PB), JSON.stringify({
      iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64'),
      meta: { source: 'pat', login: 'test-user', createdAt: new Date().toISOString() },
    }), { mode: 0o600 });
    const read = await gh.readStoredGitHubTokenWithError(PB);
    assert.strictEqual(read.token, null);
    assert.ok(read.error, 'empty token must carry an error');
    setEnv('GITHUB_TOKEN_ENCRYPTION_KEY', undefined);
    setEnv('SERVER_AUTH_TOKEN', LONG_SERVER);
    await rm(tokenFile(PB));
  });

  // L4/L5/L6/L7 firebase.
  await check('L4/L7: multi-client notice and binding warning reach the connect result', async () => {
    const parsed = fb.parseGoogleServicesJson(JSON.stringify({
      project_info: { project_id: 'test-project-123', storage_bucket: 'test-project-123.appspot.com', project_number: '123' },
      client: [
        { client_info: { mobilesdk_app_id: '1:123:android:aaa' }, api_key: [{ current_key: FAKE_API_KEY }] },
        { client_info: { mobilesdk_app_id: '1:123:ios:bbb' }, api_key: [{ current_key: `AIza${'b'.repeat(35)}` }] },
      ],
    })) as { notice?: string } | null;
    assert.ok(parsed?.notice && /2 clients/.test(parsed.notice) && parsed.notice.includes('1:123:android:aaa'), `notice missing: ${JSON.stringify(parsed)}`);
    await rm(path.join(DATA_DIR, 'firebase-config.enc.json'));
    const stored = await fb.storeFirebaseConfig({
      ...(parsed as object),
      apiKey: FAKE_API_KEY, projectId: 'test-project-123',
      authDomain: 'other-project.firebaseapp.com', storageBucket: 'other-project.appspot.com',
    } as never);
    assert.ok(stored.warning && /authDomain/.test(stored.warning), `binding warning missing: ${JSON.stringify(stored)}`);
    assert.ok(stored.warning && /2 clients/.test(stored.warning), 'notice must ride into warning');
  });
  await check('L5: previous-key env var decrypts and re-encrypts under current key', async () => {
    await rm(path.join(DATA_DIR, 'firebase-config.enc.json'));
    await rm(path.join(DATA_DIR, 'firebase-enc-key'));
    setEnv('FIREBASE_CONFIG_ENCRYPTION_KEY', 'aa'.repeat(32));
    await fb.storeFirebaseConfig({ apiKey: FAKE_API_KEY, projectId: 'test-project-123', authDomain: 'test-project-123.firebaseapp.com' });
    setEnv('FIREBASE_CONFIG_ENCRYPTION_KEY', 'bb'.repeat(32));
    setEnv('FIREBASE_CONFIG_ENCRYPTION_KEY_PREVIOUS', 'aa'.repeat(32));
    const read = await fb.readFirebaseConfig();
    assert.strictEqual(read?.projectId, 'test-project-123');
    setEnv('FIREBASE_CONFIG_ENCRYPTION_KEY_PREVIOUS', undefined);
    const read2 = await fb.readFirebaseConfig();
    assert.strictEqual(read2?.projectId, 'test-project-123', 'config must be re-encrypted under current key on read');
    setEnv('FIREBASE_CONFIG_ENCRYPTION_KEY', undefined);
  });
  await check('L6: key persistence failure fails the save; concurrent first stores share one key', async () => {
    await rm(path.join(DATA_DIR, 'firebase-config.enc.json'));
    await rm(path.join(DATA_DIR, 'firebase-enc-key'));
    setEnv('FIREBASE_CONFIG_ENCRYPTION_KEY', undefined);
    await fs.symlink(path.join(TMP_DIR, 'no-such-dir', 'key'), path.join(DATA_DIR, 'firebase-enc-key'));
    await assert.rejects(
      () => fb.storeFirebaseConfig({ apiKey: FAKE_API_KEY, projectId: 'test-project-123', authDomain: 'test-project-123.firebaseapp.com' }),
      /Could not save|encryption key/i,
    );
    await rm(path.join(DATA_DIR, 'firebase-enc-key'));
    await rm(path.join(DATA_DIR, 'firebase-config.enc.json'));
    const [r1, r2] = await Promise.all([
      fb.storeFirebaseConfig({ apiKey: FAKE_API_KEY, projectId: 'test-project-123', authDomain: 'test-project-123.firebaseapp.com' }),
      fb.storeFirebaseConfig({ apiKey: FAKE_API_KEY, projectId: 'test-project-456', authDomain: 'test-project-456.firebaseapp.com' }),
    ]);
    assert.ok(r1.projectId && r2.projectId);
    assert.ok(await fb.readFirebaseConfig(), 'concurrent first stores must not orphan the config');
  });

  // L8 cookies + weak token.
  await check('L8: Secure cookie on https, not on localhost http; weak env token refused on deployed host and for encryption', async () => {
    const captured: Array<{ name: string; opts: Record<string, unknown> }> = [];
    const res = {
      cookie: (name: string, _v: string, opts: Record<string, unknown>) => { captured.push({ name, opts }); },
      clearCookie: () => undefined,
    };
    const httpsReq = { headers: { host: 'example.com', 'x-forwarded-proto': 'https' }, protocol: 'https' };
    authMod.setPairingIdCookie(httpsReq as never, res as never);
    assert.strictEqual(captured[0]?.opts.secure, true, 'pairing cookie must be Secure on https');
    captured.length = 0;
    const httpReq = { headers: { host: 'localhost:3000' }, protocol: 'http' };
    authMod.setPairingIdCookie(httpReq as never, res as never);
    assert.notStrictEqual(captured[0]?.opts.secure, true, 'localhost http must keep working');
    captured.length = 0;
    (authMod.setServerAuthCookie as (r: unknown, q?: unknown) => void)(res, httpsReq);
    assert.strictEqual(captured[0]?.opts.secure, true, 'auth cookie must be Secure on https');

    setEnv('RENDER_EXTERNAL_URL', 'https://example.invalid');
    setEnv('SERVER_AUTH_TOKEN', 'short');
    await assert.rejects(() => authMod.initServerAuth(), /at least 32/);
    setEnv('RENDER_EXTERNAL_URL', undefined);
    // Weak token must not become the encryption key: file key is used.
    await rm(path.join(DATA_DIR, 'github-enc-key'));
    await rm(tokenFile(PC));
    setEnv('GITHUB_TOKEN_ENCRYPTION_KEY', undefined);
    await gh.storeGitHubToken(FAKE_GH, 'pat', PC);
    const keyFile = await fs.readFile(path.join(DATA_DIR, 'github-enc-key'), 'utf-8').catch(() => null);
    assert.ok(keyFile, 'weak server token must fall through to the file key');
    setEnv('SERVER_AUTH_TOKEN', LONG_SERVER);
  });

  // L9 live login + deploy readiness + token resolution.
  await check('L9: connection returns live login; deploy readiness/resolution live-verify stored token', async () => {
    ghLogin = 'test-user';
    await rm(tokenFile(null));
    // C1b (merged on top of S06): a null pairing can neither store
    // into nor resolve the legacy slot — PA is the recorded owner
    // pairing (L1 above), so the L9 live-verify flow runs as PA.
    await assert.rejects(() => gh.storeGitHubToken(FAKE_GH, 'oauth', null), /pair/i);
    await gh.storeGitHubToken(FAKE_GH, 'oauth', PA);
    ghLogin = 'renamed-user';
    assert.strictEqual((await gh.getGitHubConnection(null)).connected, false, 'C1b: null pairing must not see any stored token');
    const conn = await gh.getGitHubConnection(PA);
    assert.ok(conn.connected && conn.login === 'renamed-user', `live login expected, got ${JSON.stringify(conn)}`);
    ghUserStatus = 401;
    try {
      const status = await deployStatus({ pairingId: PA });
      assert.strictEqual(status.githubConnected, false, 'revoked stored token must not read deploy-ready');
      await assert.rejects(() => resolveGitHubToken(undefined, PA), /not connected|rejected|revoked/i);
      await assert.rejects(() => resolveGitHubToken(undefined, null), /not connected/i, 'C1b: null pairing resolves no token');
    } finally {
      ghUserStatus = 200;
      ghLogin = 'test-user';
    }
  });

  // L11 revoke client-id binding + local-only warning + stored client id.
  await check('L11: 404 is already-gone only for the issuing client id; local-only store warns on deployed host', async () => {
    revokeStatus = 404;
    try {
      assert.strictEqual((await gh.revokeOAuthToken(FAKE_GH, 'other-client')).alreadyGone, false);
      assert.strictEqual((await gh.revokeOAuthToken(FAKE_GH, 'test-client-id')).alreadyGone, true);
      assert.strictEqual((await gh.revokeOAuthToken(FAKE_GH)).alreadyGone, false, 'unknown issuing client must not assume gone');
    } finally { revokeStatus = 204; }
    const stored = await gh.readStoredGitHubToken(PA);
    assert.strictEqual((stored?.meta as { oauthClientId?: string } | undefined)?.oauthClientId, 'test-client-id');
    setEnv('RENDER_EXTERNAL_URL', 'https://example.invalid');
    try {
      const meta = await gh.storeGitHubToken(FAKE_GH, 'pat', PD) as { warning?: string };
      assert.ok(meta.warning && /local|redeploy/i.test(meta.warning), `deployed file-only store must warn, got ${JSON.stringify(meta)}`);
    } finally { setEnv('RENDER_EXTERNAL_URL', undefined); }
  });
} finally {
  globalThis.fetch = realFetch;
  google.setAdminAuthForTests(undefined);
  gh.setCloudHandleForTests(null);
  setFirestoreReadTimeoutMsForTests(null);
}

if (failures.length > 0) {
  console.error(`r2p2-s06-auth: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`r2p2-s06-auth: all ${String(checks)} checks passed`);
