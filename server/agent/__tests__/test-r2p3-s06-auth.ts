// Pass 3 slice S06 (auth) regression tests — R2-P3-S06-M1/M2, L1-L8.
// Run: npx tsx server/agent/__tests__/test-r2p3-s06-auth.ts
// No live Firebase/GitHub: Firestore is a fake, GitHub and Identity
// Toolkit run against a stubbed fetch, file stores land in a tmp cwd.
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Firestore } from 'firebase-admin/firestore';

const REPO_ROOT = process.cwd();
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r2p3-s06-'));
process.chdir(TMP_DIR);
const DATA_DIR = path.join(TMP_DIR, 'data');
await fs.mkdir(DATA_DIR, { recursive: true });

const PA = 'a'.repeat(32);
const PB = 'b'.repeat(32);
const FAKE_GH = 'test-github-value-0001';
const FAKE_API_KEY = `AIza${'a'.repeat(35)}`;

function setEnv(name: string, value: string | undefined): void {
  process.env[name] = value === undefined ? '' : value;
}
setEnv('SERVER_AUTH_TOKEN', 'test-server-value-0123456789abcdef0123');
setEnv('GITHUB_TOKEN', undefined);
setEnv('GITHUB_TOKEN_ENCRYPTION_KEY', undefined);
setEnv('FIREBASE_CONFIG_ENCRYPTION_KEY', undefined);
setEnv('FIREBASE_CONFIG_ENCRYPTION_KEY_PREVIOUS', undefined);
setEnv('RENDER_EXTERNAL_URL', undefined);
setEnv('APP_URL', undefined);
setEnv('SITE_URL', undefined);
setEnv('PUBLIC_URL', undefined);
setEnv('NODE_ENV', 'test');
setEnv('GITHUB_OAUTH_CLIENT_ID', 'test-client-id');
setEnv('GITHUB_OAUTH_CLIENT_SECRET', 'test-client-secret-value');

// --- fetch stub -------------------------------------------------------------
let ghUserStatus = 200;
let ghRateLimit = false;
let revokeStatus = 204;
const realFetch = globalThis.fetch;
globalThis.fetch = ((input: unknown): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  if (url === 'https://api.github.com/user') {
    if (ghRateLimit) {
      return Promise.resolve(new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json', 'x-ratelimit-remaining': '0', 'retry-after': '60' },
      }));
    }
    if (ghUserStatus !== 200) {
      return Promise.resolve(new Response(JSON.stringify({ message: 'Bad credentials' }), { status: ghUserStatus, headers: { 'Content-Type': 'application/json' } }));
    }
    return Promise.resolve(new Response(
      JSON.stringify({ login: 'test-user', avatar_url: 'https://example.invalid/a.png' }),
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
    const data = this.fake.store.get(this.p);
    return Promise.resolve({ exists: data !== undefined, data: () => data });
  }
  set(data: Record<string, unknown>): Promise<void> {
    this.fake.store.set(this.p, { ...data });
    return Promise.resolve();
  }
  delete(): Promise<void> {
    this.fake.store.delete(this.p);
    return Promise.resolve();
  }
}
class FakeFirestore {
  readonly store = new Map<string, unknown>();
  collection(name: string): FakeRef { return new FakeRef(this, name); }
}

const google = await import('../googleSignIn.ts');
const gh = await import('../githubAuth.ts');
const fb = await import('../firebaseConnect.ts');
const authMod = await import('../../auth.ts');
const registry = await import('../pairingRegistry.ts');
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
const tokenFile = (p: string) => path.join(DATA_DIR, `github-token-${p}.enc.json`);
const configFile = path.join(DATA_DIR, 'firebase-config.enc.json');

try {
  registry.setPairingRegistryFileForTests(path.join(DATA_DIR, 'pairings.json'));
  registry.registerPairing(PA); // owner pairing for the C1b gates

  const serverSrc = await fs.readFile(path.join(REPO_ROOT, 'server.ts'), 'utf-8');
  const useAuthSrc = await fs.readFile(path.join(REPO_ROOT, 'src/lib/useGoogleAuth.ts'), 'utf-8');

  // M1: post-store revocation re-check + hydrate-known gate in sign-in.
  await check('M1: sign-in re-checks revocation after store and defers on unknown registry', async () => {
    const at = serverSrc.indexOf("app.post('/api/google/signin'");
    const block = serverSrc.slice(at, serverSrc.indexOf("app.get('/api/google/connection'", at));
    const storeAt = block.indexOf('storeFirebaseIdentity');
    assert.ok(storeAt !== -1);
    assert.ok(block.indexOf('isPairingRevoked', storeAt) !== -1, 'revocation must be re-checked after the store');
    assert.ok(/(?:const|let) registryKnown = await ensurePairingRegistryReady\(\)/.test(block), 'sign-in must consume settled-vs-unknown');
    assert.ok(block.includes('503'), 'presented pairing + unknown registry must defer (503), not store/register');
    assert.ok(/claimOwnerIfNone: registryKnown && identity\.role === 'admin'/.test(block), 'owner claim must wait for a known registry');
    // ensure* reports known state: no mirror = known (file is the home).
    registry.setPairingRegistryMirrorForTests(null);
    assert.strictEqual(await registry.ensurePairingRegistryReady(), true, 'no-mirror registry is known');
  });

  // M2: re-encrypt-on-read must not resurrect/overwrite.
  await check('M2: re-encrypt-on-read cannot resurrect a disconnected config', async () => {
    await rm(configFile);
    await rm(path.join(DATA_DIR, 'firebase-enc-key'));
    setEnv('FIREBASE_CONFIG_ENCRYPTION_KEY', 'aa'.repeat(32));
    await fb.storeFirebaseConfig({ apiKey: FAKE_API_KEY, projectId: 'test-project-123', authDomain: 'test-project-123.firebaseapp.com' });
    const blob = await fs.readFile(configFile, 'utf-8');
    setEnv('FIREBASE_CONFIG_ENCRYPTION_KEY', 'bb'.repeat(32));
    setEnv('FIREBASE_CONFIG_ENCRYPTION_KEY_PREVIOUS', 'aa'.repeat(32));
    for (let i = 0; i < 10; i++) {
      await fs.writeFile(configFile, blob, { mode: 0o600 });
      const readP = fb.readFirebaseConfig();
      const deleteP = fb.deleteFirebaseConfig();
      await Promise.all([readP, deleteP]);
      const after = await fs.readFile(configFile, 'utf-8').catch(() => null);
      assert.strictEqual(after, null, `iteration ${String(i)}: disconnect must win over re-encrypt-on-read`);
    }
    // A newer connect must win over a stale re-encrypt too.
    await fs.writeFile(configFile, blob, { mode: 0o600 });
    const readP = fb.readFirebaseConfig();
    const storeP = fb.storeFirebaseConfig({ apiKey: FAKE_API_KEY, projectId: 'test-project-456', authDomain: 'test-project-456.firebaseapp.com' });
    await Promise.all([readP, storeP]);
    setEnv('FIREBASE_CONFIG_ENCRYPTION_KEY_PREVIOUS', undefined);
    assert.strictEqual((await fb.readFirebaseConfig())?.projectId, 'test-project-456', 'newer config must not be overwritten by stale re-encrypt');
    setEnv('FIREBASE_CONFIG_ENCRYPTION_KEY', undefined);
  });

  // L1: public-URL env signals count as deployed.
  await check('L1: APP_URL/SITE_URL/PUBLIC_URL (non-localhost) are deployed signals', () => {
    for (const name of ['APP_URL', 'SITE_URL', 'PUBLIC_URL']) {
      setEnv(name, 'https://example.invalid');
      assert.strictEqual(google.isDeployedEnvironment(), true, `${name} public URL must count as deployed`);
      setEnv(name, 'http://localhost:3000');
      assert.strictEqual(google.isDeployedEnvironment(), false, `${name} localhost must stay local (Termux flow)`);
      setEnv(name, undefined);
    }
    setEnv('APP_URL', 'http://127.0.0.1:3000');
    assert.strictEqual(google.isDeployedEnvironment(), false, 'loopback APP_URL must stay local');
    setEnv('APP_URL', undefined);
  });

  // L2/L3: client sign-out 401 + refresh generation guard.
  await check('L2/L3: sign-out tolerates disconnect 401; refresh guards the sign-in POST', () => {
    assert.ok(!useAuthSrc.includes('!fbUser && res.status === 401'), '401 must be tolerated regardless of Firebase user');
    assert.ok(useAuthSrc.includes('res.status !== 401'), 'disconnect 401 = nothing stored server-side');
    const refreshAt = useAuthSrc.indexOf('const refresh');
    const refresh = useAuthSrc.slice(refreshAt, useAuthSrc.indexOf('useEffect', refreshAt));
    const postAt = refresh.indexOf("fetchAuthJson('/api/google/signin'");
    assert.ok(postAt !== -1);
    // R2-P3-S27-M1 shape: shouldAutoAlignGoogleSession carries the
    // generation + fresh-uid guards, evaluated before the POST.
    assert.ok(refresh.slice(0, postAt).includes('generationCurrent: generation === generationRef.current'), 'generation must be checked before the sign-in POST');
    assert.ok(refresh.slice(0, postAt).includes("freshFbUid: getFirebaseAuth()?.currentUser?.uid"), 'the Firebase user must be re-checked before the sign-in POST');
    assert.ok(!refresh.includes('fall through to the slot profile'), 'proven mismatch must not fall through to the stale slot profile');
    assert.ok(refresh.includes('setUser(null)'), 'auto-sign-in failure with mismatch shows signed-out');
  });

  // L4: self-consistent mismatch still carries the binding caveat.
  await check('L4: verified connect always carries the key/project binding caveat', async () => {
    await rm(configFile);
    const stored = await fb.storeFirebaseConfig({
      apiKey: FAKE_API_KEY, projectId: 'other-project-9',
      authDomain: 'other-project-9.firebaseapp.com', storageBucket: 'other-project-9.appspot.com',
    });
    assert.strictEqual(stored.verified, true);
    assert.ok(stored.warning && /does not prove|not prove|only proves/.test(stored.warning) && /belongs to/.test(stored.warning),
      `binding caveat missing: ${JSON.stringify(stored)}`);
  });

  // L5: pre-existing OAuth token (no recorded issuing app) force-disconnect.
  await check('L5: stranded OAuth record can be force-disconnected', async () => {
    await gh.storeGitHubToken(FAKE_GH, 'oauth', PA);
    // Simulate a pre-L11 record: strip the recorded issuing app.
    const raw = JSON.parse(await fs.readFile(tokenFile(PA), 'utf-8')) as { meta: Record<string, unknown> };
    delete raw.meta.oauthClientId;
    await fs.writeFile(tokenFile(PA), JSON.stringify(raw, null, 2), { mode: 0o600 });
    ghUserStatus = 401;
    revokeStatus = 404;
    try {
      const conn = await gh.getGitHubConnection(PA) as { connected: boolean; storedToken?: boolean };
      assert.strictEqual(conn.connected, false);
      assert.strictEqual(conn.storedToken, true, 'UI must learn a stored record exists so disconnect stays reachable');
      const first = await gh.disconnectGitHubToken(PA) as { success: boolean; forceAvailable?: boolean };
      assert.strictEqual(first.success, false, 'unconfirmed revocation still keeps the record on a plain disconnect');
      assert.strictEqual(first.forceAvailable, true, 'force-disconnect must be offered');
      assert.ok(await fs.readFile(tokenFile(PA), 'utf-8'), 'record kept until force');
      const forced = await (gh.disconnectGitHubToken as (p: string, o?: { force?: boolean }) => Promise<{ success: boolean; message?: string }>)(PA, { force: true });
      assert.strictEqual(forced.success, true, `force disconnect must succeed: ${JSON.stringify(forced)}`);
      assert.ok(forced.message && /still be valid|revoke/i.test(forced.message), 'force disconnect must warn the token may still be valid');
      assert.strictEqual(await fs.readFile(tokenFile(PA), 'utf-8').catch(() => null), null, 'record deleted by force disconnect');
    } finally {
      ghUserStatus = 200;
      revokeStatus = 204;
    }
    // Route + UI wiring.
    assert.ok(serverSrc.includes('forceAvailable'), 'disconnect route must surface forceAvailable');
    const buttonSrc = await fs.readFile(path.join(REPO_ROOT, 'src/components/GitHubConnectButton.tsx'), 'utf-8');
    assert.ok(buttonSrc.includes('force'), 'GitHub button must offer the force path');
  });

  // L6: rate-limit is cannot-tell for deploy resolution.
  await check('L6: rate-limited connection check hands the stored token to the push', async () => {
    await gh.storeGitHubToken(FAKE_GH, 'pat', PA);
    ghRateLimit = true;
    try {
      const conn = await gh.getGitHubConnection(PA);
      assert.strictEqual(conn.connected, false);
      assert.ok(!conn.connected && /rate-limited/i.test(conn.error || ''));
      assert.strictEqual(await resolveGitHubToken(undefined, PA), FAKE_GH, 'rate limit must not refuse a not-proven-dead token');
    } finally { ghRateLimit = false; }
  });

  // L7: cookie clear covers the Secure variant; https public URL signal.
  await check('L7: clearing emits both Secure and non-Secure variants', () => {
    const cleared: Array<{ name: string; opts: Record<string, unknown> }> = [];
    const res = {
      cookie: () => undefined,
      clearCookie: (name: string, opts: Record<string, unknown>) => { cleared.push({ name, opts }); },
    };
    const httpReq = { headers: { host: 'example.com' }, protocol: 'http' };
    authMod.clearPairingIdCookie(res as never, httpReq as never);
    assert.ok(cleared.some((c) => c.opts.secure === true), 'clear must include a Secure variant for a Secure-set cookie');
    assert.ok(cleared.some((c) => c.opts.secure !== true), 'clear must include the non-Secure variant for localhost');
    cleared.length = 0;
    authMod.clearServerAuthCookie(res as never, httpReq as never);
    assert.ok(cleared.some((c) => c.opts.secure === true), 'auth cookie clear must include Secure variant');
    setEnv('APP_URL', 'https://example.invalid');
    try {
      assert.strictEqual(authMod.requestIsHttps(httpReq as never), true, 'https APP_URL is an https host signal');
    } finally { setEnv('APP_URL', undefined); }
  });

  // L8: cloud identity live + stale-file unlink failure = success + warning.
  await check('L8: identity store succeeds with warning when stale-file unlink fails', async () => {
    const fake = new FakeFirestore();
    google.setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
    const identityFile = path.join(DATA_DIR, `google-identity-${PB}.json`);
    await rm(identityFile);
    await fs.mkdir(identityFile); // unlink of a directory fails
    try {
      const identity = await google.storeFirebaseIdentity(PB, { uid: 'uid-8', email: 'someone@example.com', email_verified: true }) as { uid: string; warning?: string };
      assert.strictEqual(identity.uid, 'uid-8', 'stored identity must be returned, not a 500');
      assert.ok(identity.warning && /stale|local/i.test(identity.warning), `warning expected: ${JSON.stringify(identity)}`);
      assert.ok(fake.store.size > 0, 'cloud identity doc must exist');
    } finally {
      google.setCloudHandleForTests(null);
      await rm(identityFile);
    }
  });
  // M1 (known-empty): a completed hydrate load with no cloud doc
  // and no file is known-empty — sign-in/owner claim must not be
  // deferred forever on a fresh registry.
  await check('M1: completed unsettled hydrate is known-empty, owner claim proceeds', async () => {
    registry.setPairingRegistryFileForTests(path.join(DATA_DIR, 'pairings-fresh.json'));
    registry.setPairingRegistryMirrorForTests({
      load: async () => null,
      save: async () => undefined,
      lastLoadOutcome: () => 'empty',
    } as never);
    assert.strictEqual(await registry.ensurePairingRegistryReady(), true, 'known-empty registry must not defer sign-in');
    registry.registerPairing(PB);
    assert.strictEqual(registry.isOwnerPairing(PB), true, 'first registration on known-empty registry claims owner');
    registry.setPairingRegistryMirrorForTests(null);
    registry.setPairingRegistryFileForTests(path.join(DATA_DIR, 'pairings.json'));
  });
  // M1 (unknown): load() null WITHOUT a provably-empty outcome is
  // an outage, not a fresh registry — ensure must report unknown
  // (sign-in defers) and registration must withhold the owner claim.
  await check('M1: unsettled-unknown hydrate reports unknown, claim withheld', async () => {
    registry.setPairingRegistryFileForTests(path.join(DATA_DIR, 'pairings-unknown.json'));
    registry.setPairingRegistryMirrorForTests({
      load: async () => null,
      save: async () => undefined,
      lastLoadOutcome: () => 'unknown',
    } as never);
    assert.strictEqual(await registry.ensurePairingRegistryReady(), false, 'outage-empty must not read as known-empty');
    registry.registerPairing(PB);
    assert.strictEqual(registry.isOwnerPairing(PB), false, 'owner claim withheld while registry unknown');
    registry.setPairingRegistryMirrorForTests(null);
    registry.setPairingRegistryFileForTests(path.join(DATA_DIR, 'pairings.json'));
  });
} finally {
  globalThis.fetch = realFetch;
  google.setCloudHandleForTests(null);
  gh.setCloudHandleForTests(null);
}

if (failures.length > 0) {
  console.error(`r2p3-s06-auth: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`r2p3-s06-auth: all ${String(checks)} checks passed`);
