// Identity-read retry + fail-loud persistence tests (slice C, 3d35065
// audit follow-ups, 2026-12-06).
//
// Run: npx tsx server/agent/__tests__/test-google-signin-identity-retry.ts
// Exit 0 on pass, non-zero on failure.
//
// No live Firebase needed: the Firestore handle is a fake (setCloudHandleForTests)
// whose .get() can be made to fail a controlled number of times; the
// identity store's local-file cases use the real data/ dir with cleanup.
//
// Pins (HIGH #1 / MEDIUM #4):
//   - readIdentityFromFirestore retries a failing .get() up to 3 attempts
//     (backoff ~150ms, then ~300ms) and returns the identity once the
//     read succeeds; a missing doc / invalid shape reads as null with NO
//     retry and NO throw.
//   - After 3 failed attempts the read THROWS a coded error
//     (code GOOGLE_IDENTITY_READ_FAILED, clean retryable message) —
//     never a silent null.
//   - Per-attempt read timeout (Fix 3, 2026-12-06): a hung .get()
//     fails bounded with the same coded error after 3 timed-out
//     attempts; a single hung attempt still retries to success.
//   - A failed cloud read does NOT fall through to the local file: with
//     a valid identity file on disk and a failing cloud handle, the read
//     throws instead of returning the file identity.
//   - persistIdentity with no cloud handle FAILS LOUD on a deployed host
//     (RENDER_EXTERNAL_URL set, or NODE_ENV=production) with the same
//     clean retryable error as the Firestore-write failure, and writes
//     no file. With neither deployed signal set (local dev / tests) the
//     file fallback still works — test-google-signin.ts relies on it.
//   - persistIdentity with a mocked cloud handle writes to Firestore.
//   - Owner-claim guard (server.ts sign-in route): with no owner recorded
//     a non-admin first signer does NOT claim owner; an admin sign-in
//     claims it; a later non-admin registers only because an owner
//     already exists. Runtime semantics of the guarded registerPairing
//     call (the route's source shape is pinned in
//     test-pool-key-catalog-seed.ts).
//   - Sign-in mint ordering (LOW #5): verifyFirebaseIdToken runs BEFORE
//     setPairingIdCookie in the sign-in route source, so a failed
//     sign-in leaves no fresh pairing id.
//   - Job-turn identity (slice B patch, applied by slice C): createJob
//     persists the queue-time googleSub (verified uid, never
//     client-supplied); resolveTurnGoogleSub prefers the live token,
//     then the server-trusted job googleSub, then the pairing slot.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Firestore } from 'firebase-admin/firestore';

// Fake Firebase uids (test fixtures only — not real account ids).
const UID_A = 'firebase-uid-aaa-00000000000000000001';
const UID_B = 'firebase-uid-bbb-00000000000000000002';
const UID_C = 'firebase-uid-ccc-00000000000000000003';
const PAIRING_A = 'c'.repeat(32);
const PAIRING_B = 'd'.repeat(32);

process.env.SERVER_AUTH_TOKEN = 'test-server-token-for-signin-retry';

// Isolated cwd: identity files + jobs.json land in a tmp dir, never in
// the repo's data/ dir (createJob persists jobs.json under cwd).
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-signin-retry-'));
process.chdir(TMP_DIR);

const {
  getGoogleIdentity,
  storeFirebaseIdentity,
  setCloudHandleForTests,
  setFirebaseIdTokenVerifierForTests,
  isGoogleIdentityReadError,
  GOOGLE_IDENTITY_READ_FAILED,
} = await import('../googleSignIn.ts');

const {
  getOwnerPairingIds,
  registerPairing,
  isOwnerPairing,
  setPairingRegistryFileForTests,
  resetPairingRegistryForTests,
} = await import('../pairingRegistry.ts');

const { createJob, getJob } = await import('../jobs.ts');
const { resolveTurnGoogleSub } = await import('../apiOrchestrator.ts');
const { setFirestoreReadTimeoutMsForTests } = await import('../userKeyPools.ts');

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
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

// --- In-memory fake Firestore (only the chain googleSignIn uses) --------
// .get() fails `failGetTimes` times (transient) before answering, or
// hangs (never resolves) `hangGetTimes` times — the hang mode proves
// the per-attempt read timeout (Fix 3, 2026-12-06). Retry behaviour is
// observable via getCalls.
class FakeRef {
  constructor(
    private readonly store: Map<string, unknown>,
    private readonly path: string,
    private readonly state: { failGetTimes: number; hangGetTimes: number; getCalls: number; setCalls: number },
  ) {}

  collection(name: string): FakeRef {
    return new FakeRef(this.store, `${this.path}/${name}`, this.state);
  }

  doc(id: string): FakeRef {
    return new FakeRef(this.store, `${this.path}/${id}`, this.state);
  }

  get(): Promise<{ exists: boolean; data: () => unknown }> {
    this.state.getCalls += 1;
    if (this.state.hangGetTimes > 0) {
      this.state.hangGetTimes -= 1;
      return new Promise<{ exists: boolean; data: () => unknown }>(() => {});
    }
    if (this.state.failGetTimes > 0) {
      this.state.failGetTimes -= 1;
      return Promise.reject(new Error('fake Firestore unavailable'));
    }
    const data = this.store.get(this.path);
    return Promise.resolve({ exists: data !== undefined, data: () => data });
  }

  set(data: Record<string, unknown>): Promise<void> {
    this.state.setCalls += 1;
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
  readonly state = { failGetTimes: 0, hangGetTimes: 0, getCalls: 0, setCalls: 0 };

  collection(name: string): FakeRef {
    return new FakeRef(this.store, name, this.state);
  }
}

function identityDocPath(pairingId: string): string {
  return `nexus_users/test-uid/googleIdentities/${pairingId}`;
}

function validIdentity(email = 'faridahmed6682@gmail.com', uid = UID_A) {
  // Fresh verification time: the 30-day identity TTL (F2c) reads a
  // 2023 timestamp as expired, which would fail the retry/precedence
  // checks that assume a live stored identity.
  return { uid, email, email_verified: true, role: 'admin' as const, verifiedAtMs: Date.now() };
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const IDENTITY_A_FILE = path.join(DATA_DIR, `google-identity-${PAIRING_A}.json`);
const IDENTITY_B_FILE = path.join(DATA_DIR, `google-identity-${PAIRING_B}.json`);

const savedRenderUrl = process.env.RENDER_EXTERNAL_URL;
const savedNodeEnv = process.env.NODE_ENV;

async function main(): Promise<void> {
  const registryFile = path.join(TMP_DIR, 'pairings.json');
  try {
    // --- HIGH #1: identity-read retry ------------------------------------
    await check('read: transient .get() failures retry and then succeed', async () => {
      const fake = new FakeFirestore();
      fake.store.set(identityDocPath(PAIRING_A), validIdentity());
      fake.state.failGetTimes = 2;
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      const identity = await getGoogleIdentity(PAIRING_A);
      assert.equal(identity?.uid, UID_A);
      assert.equal(identity?.role, 'admin');
      assert.equal(fake.state.getCalls, 3, 'two failed attempts + one success');
    });

    await check('read: missing doc returns null with one attempt, no throw', async () => {
      const fake = new FakeFirestore();
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      assert.equal(await getGoogleIdentity(PAIRING_A), null);
      assert.equal(fake.state.getCalls, 1);
    });

    await check('read: invalid-shape doc returns null with one attempt, no throw', async () => {
      const fake = new FakeFirestore();
      fake.store.set(identityDocPath(PAIRING_A), { email: 'no-uid@example.com' });
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      assert.equal(await getGoogleIdentity(PAIRING_A), null);
      assert.equal(fake.state.getCalls, 1);
    });

    await check('read: 3 failed attempts throw the coded retryable error', async () => {
      const fake = new FakeFirestore();
      fake.store.set(identityDocPath(PAIRING_A), validIdentity());
      fake.state.failGetTimes = 10;
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      let thrown: unknown;
      try {
        await getGoogleIdentity(PAIRING_A);
      } catch (err) {
        thrown = err;
      }
      assert.ok(thrown instanceof Error, 'must throw after retries');
      assert.equal((thrown as { code?: unknown }).code, GOOGLE_IDENTITY_READ_FAILED);
      assert.equal((thrown as Error).message, 'Failed to read Google identity — please try again.');
      assert.equal(isGoogleIdentityReadError(thrown), true);
      assert.equal(isGoogleIdentityReadError(new Error('other')), false);
      assert.equal(isGoogleIdentityReadError(null), false);
      assert.equal(fake.state.getCalls, 3, 'exactly 3 attempts, then throw');
    });

    await check('read timeout (Fix 3): a hung .get() fails bounded with the coded error, never hangs', async () => {
      const fake = new FakeFirestore();
      fake.store.set(identityDocPath(PAIRING_A), validIdentity());
      fake.state.hangGetTimes = 10; // hangs on every attempt
      setFirestoreReadTimeoutMsForTests(50);
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      try {
        const start = Date.now();
        let thrown: unknown;
        try {
          await getGoogleIdentity(PAIRING_A);
        } catch (err) {
          thrown = err;
        }
        assert.ok(thrown instanceof Error, 'must throw after retries');
        assert.equal((thrown as { code?: unknown }).code, GOOGLE_IDENTITY_READ_FAILED);
        assert.equal(isGoogleIdentityReadError(thrown), true);
        assert.equal(fake.state.getCalls, 3, 'exactly 3 timed-out attempts, then throw');
        assert.ok(Date.now() - start < 5000, `bounded: took ${String(Date.now() - start)} ms`);
      } finally {
        setFirestoreReadTimeoutMsForTests(null);
      }
    });

    await check('read timeout (Fix 3): a first-attempt hang then a good read still returns the identity', async () => {
      const fake = new FakeFirestore();
      fake.store.set(identityDocPath(PAIRING_A), validIdentity());
      fake.state.hangGetTimes = 1;
      setFirestoreReadTimeoutMsForTests(50);
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      try {
        const identity = await getGoogleIdentity(PAIRING_A);
        assert.equal(identity?.uid, UID_A);
        assert.equal(identity?.role, 'admin');
        assert.equal(fake.state.getCalls, 2, 'one timed-out attempt + one success');
      } finally {
        setFirestoreReadTimeoutMsForTests(null);
      }
    });

    await check('read: a failed cloud read never falls through to the file', async () => {
      // A valid identity file exists for this pairing — the read must
      // still throw (a failed Firestore read is not "absent"), never
      // return the file identity.
      await fs.mkdir(DATA_DIR, { recursive: true });
      await fs.writeFile(IDENTITY_A_FILE, JSON.stringify(validIdentity()), { mode: 0o600 });
      const fake = new FakeFirestore();
      fake.state.failGetTimes = 10;
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      await assert.rejects(
        () => getGoogleIdentity(PAIRING_A),
        (err: unknown) => isGoogleIdentityReadError(err),
      );
      await fs.unlink(IDENTITY_A_FILE).catch(() => undefined);
    });

    // --- MEDIUM #4: fail loud with no cloud handle on a deployed host ----
    await check('persist: no cloud handle + RENDER_EXTERNAL_URL throws, writes no file', async () => {
      setCloudHandleForTests(null);
      setEnv('RENDER_EXTERNAL_URL', 'https://website-builder-agent.onrender.com');
      setEnv('NODE_ENV', undefined);
      await assert.rejects(
        () => storeFirebaseIdentity(PAIRING_A, { uid: UID_A, email: 'faridahmed6682@gmail.com', email_verified: true }),
        (err: unknown) => err instanceof Error && err.message === 'Could not save your Google sign-in — please try again.',
      );
      const fileExists = await fs.access(IDENTITY_A_FILE).then(() => true).catch(() => false);
      assert.equal(fileExists, false, 'a failed deployed sign-in must not leave a file-only identity');
    });

    await check('persist: no cloud handle + NODE_ENV=production throws too', async () => {
      setCloudHandleForTests(null);
      setEnv('RENDER_EXTERNAL_URL', undefined);
      setEnv('NODE_ENV', 'production');
      await assert.rejects(
        () => storeFirebaseIdentity(PAIRING_A, { uid: UID_A, email: 'faridahmed6682@gmail.com', email_verified: true }),
        (err: unknown) => err instanceof Error && err.message === 'Could not save your Google sign-in — please try again.',
      );
    });

    await check('persist: no cloud handle + no deployed signal keeps the file fallback', async () => {
      setCloudHandleForTests(null);
      setEnv('RENDER_EXTERNAL_URL', undefined);
      setEnv('NODE_ENV', undefined);
      const stored = await storeFirebaseIdentity(PAIRING_B, { uid: UID_A, email: 'faridahmed6682@gmail.com', email_verified: true });
      assert.equal(stored.uid, UID_A);
      assert.equal(stored.role, 'admin');
      assert.equal((await getGoogleIdentity(PAIRING_B))?.uid, UID_A);
    });

    await check('persist: mocked cloud handle writes to Firestore, no file', async () => {
      const fake = new FakeFirestore();
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      const stored = await storeFirebaseIdentity(PAIRING_A, { uid: UID_A, email: 'someone.else@example.com', email_verified: true });
      assert.equal(stored.role, 'user');
      const written = fake.store.get(identityDocPath(PAIRING_A)) as Record<string, unknown>;
      assert.equal(written.uid, UID_A);
      assert.equal(written.email, 'someone.else@example.com');
      assert.equal(written.role, 'user');
      assert.equal(fake.state.setCalls, 1);
      const fileExists = await fs.access(IDENTITY_A_FILE).then(() => true).catch(() => false);
      assert.equal(fileExists, false, 'cloud persist must not also write the file');
      assert.equal((await getGoogleIdentity(PAIRING_A))?.uid, UID_A);
    });

    // --- Owner-claim guard runtime semantics (sign-in route, server.ts) ---
    await check('guard: non-admin first signer never claims owner; admin does; later non-admin registers as non-owner', async () => {
      setPairingRegistryFileForTests(registryFile);
      resetPairingRegistryForTests();
      assert.deepEqual(getOwnerPairingIds(), []);
      const nonAdminRole: string = 'user';
      const adminRole: string = 'admin';
      // The route's guard, evaluated for a non-admin identity with no
      // owner recorded: must NOT register.
      const nonAdminFirst = getOwnerPairingIds().length > 0 || nonAdminRole === 'admin';
      assert.equal(nonAdminFirst, false);
      assert.deepEqual(getOwnerPairingIds(), []);
      assert.equal(isOwnerPairing(PAIRING_A), false);
      // An admin sign-in passes the guard and claims owner.
      const adminClaims = getOwnerPairingIds().length > 0 || adminRole === 'admin';
      assert.equal(adminClaims, true);
      registerPairing(PAIRING_A);
      assert.deepEqual(getOwnerPairingIds(), [PAIRING_A]);
      assert.equal(isOwnerPairing(PAIRING_A), true);
      // A later non-admin passes the guard only because an owner already
      // exists — and registers as a NON-owner pairing.
      const nonAdminLater = getOwnerPairingIds().length > 0 || nonAdminRole === 'admin';
      assert.equal(nonAdminLater, true);
      registerPairing(PAIRING_B);
      assert.equal(isOwnerPairing(PAIRING_B), false);
      assert.deepEqual(getOwnerPairingIds(), [PAIRING_A]);
    });

    // --- Job-turn identity (slice B patch, applied by slice C) ----------
    await check('job: createJob persists the queue-time googleSub; omitted means null', async () => {
      const withSub = await createJob('build a shop', 'session_job_a', PAIRING_A, UID_A);
      assert.equal(withSub.googleSub, UID_A);
      assert.equal(withSub.pairingId, PAIRING_A);
      assert.equal((await getJob(withSub.id))?.googleSub, UID_A);
      const withoutSub = await createJob('build a blog', 'session_job_b', PAIRING_B);
      assert.equal(withoutSub.googleSub, null);
      assert.equal((await getJob(withoutSub.id))?.googleSub, null);
    });

    await check('turn: resolveTurnGoogleSub prefers live token, then job googleSub, then pairing slot', async () => {
      // Pairing slot carries UID_B; the job googleSub carries UID_A.
      const fake = new FakeFirestore();
      fake.store.set(identityDocPath(PAIRING_A), validIdentity('someone.else@example.com', UID_B));
      setCloudHandleForTests({ db: fake as unknown as Firestore, uid: 'test-uid' });
      setFirebaseIdTokenVerifierForTests(async (idToken: string) => {
        if (idToken === 'good-token') {
          return { uid: UID_C, email: 'token@example.com', email_verified: true };
        }
        throw new Error('Invalid Firebase ID token.');
      });
      // Job googleSub beats the pairing slot (headless job turn case).
      assert.equal(await resolveTurnGoogleSub({ pairingId: PAIRING_A, googleSub: UID_A }), UID_A);
      // No googleSub: the pairing slot is used.
      assert.equal(await resolveTurnGoogleSub({ pairingId: PAIRING_A, googleSub: null }), UID_B);
      // A live verified token beats the job googleSub.
      assert.equal(await resolveTurnGoogleSub({ pairingId: PAIRING_A, idToken: 'good-token', googleSub: UID_A }), UID_C);
      // A stale token falls through to the job googleSub, not the slot.
      assert.equal(await resolveTurnGoogleSub({ pairingId: PAIRING_A, idToken: 'stale-token', googleSub: UID_A }), UID_A);
      // Nothing anywhere: signed out.
      assert.equal(await resolveTurnGoogleSub({ pairingId: null, googleSub: null }), null);
      setCloudHandleForTests(null);
    });

    // --- LOW #5: mint-after-verification ordering (route source) ---------
    await check('source: sign-in verifies before minting the pairing cookie', async () => {
      const testDir = path.dirname(new URL(import.meta.url).pathname);
      const serverText = await fs.readFile(path.join(testDir, '..', '..', '..', 'server.ts'), 'utf-8');
      const routeAt = serverText.indexOf("app.post('/api/google/signin'");
      assert.ok(routeAt !== -1, 'sign-in route must exist');
      const routeText = serverText.slice(routeAt, routeAt + 17000); // Pass3 lengthened the route (identity/owner relinquish); store is ~9.5k in
      const verifyAt = routeText.indexOf('verifyFirebaseIdToken(idToken)');
      // R2-P2-S07-M2: the mint forces a fresh id when the presented
      // pairing was revoked — pin that exact call, not the old bare one.
      const mintAt = routeText.indexOf('if (!pairingId) pairingId = setPairingIdCookie(req, res, { forceNew: mintingNew });');
      assert.ok(verifyAt !== -1 && mintAt !== -1, 'route must verify and mint (forceNew when the presented pairing was revoked)');
      assert.ok(verifyAt < mintAt, 'verification must precede the pairing-cookie mint so a failed sign-in leaves no fresh pairing id');
      assert.ok(routeText.includes('const identity = await storeFirebaseIdentity(pairingId, profile)'), 'verified profile must be stored under the minted pairing');
    });
  } finally {
    setFirestoreReadTimeoutMsForTests(null);
    setCloudHandleForTests(null);
    setFirebaseIdTokenVerifierForTests(null);
    setEnv('RENDER_EXTERNAL_URL', savedRenderUrl);
    setEnv('NODE_ENV', savedNodeEnv);
    setPairingRegistryFileForTests(null);
    resetPairingRegistryForTests();
    for (const f of [IDENTITY_A_FILE, IDENTITY_B_FILE]) {
      await fs.unlink(f).catch(() => undefined);
    }
    await fs.rm(TMP_DIR, { recursive: true, force: true });
  }

  if (failures.length > 0) {
    console.error(`\ntest-google-signin-identity-retry: ${String(checks - failures.length)}/${String(checks)} checks passed`);
    for (const f of failures) console.error(`  FAIL: ${f}`);
    process.exit(1);
  }
  console.log(`test-google-signin-identity-retry: ${String(checks)}/${String(checks)} checks passed`);
}

await main();
