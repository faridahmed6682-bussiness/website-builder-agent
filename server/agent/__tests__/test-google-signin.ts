// Firebase Auth sign-in tests — verifyFirebaseIdToken, identity store,
// admin roles.
//
// Run: npx tsx server/agent/__tests__/test-google-signin.ts
// Exit 0 on pass, non-zero on failure.
//
// No live Firebase needed: verification runs against a stubbed verifier
// (setFirebaseIdTokenVerifierForTests, standing in for
// admin.auth().verifyIdToken); the identity store uses the local file
// fallback (no cloud handle set) with cleanup afterwards.
//
// Pins:
//   - isGoogleSignInConfigured needs FIREBASE_SERVICE_ACCOUNT_JSON only.
//   - verifyFirebaseIdToken: unknown / expired / tampered / missing uid /
//     missing email all rejected; the decoded uid + email_verified ride
//     through. An UNVERIFIED email is rejected for an admin address
//     (R2-P1-S06-H1) but still verifies for a non-admin.
//   - Admins (user order 2026-12-06 ~00:12): faridahmed6682@gmail.com
//     and foridahmed6682@gmail.com get role 'admin'; any other email
//     gets 'user'; the check is case-insensitive. The role is derived
//     server-side from the email, never trusted as stored.
//   - Identity: store/read/delete per pairing slot; two pairings never
//     share an identity; disconnect clears it; the connection response
//     carries the role.
//   - No nonce, no GIS client id: a verified Firebase ID token is the
//     only credential. A failed verification stores nothing.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Auth } from 'firebase-admin/auth';

// Fake Firebase uids (test fixtures only — not real account ids).
const UID_A = 'firebase-uid-aaa-00000000000000000001';
const UID_B = 'firebase-uid-bbb-00000000000000000002';
const UID_USER = 'firebase-uid-user-00000000000000000003';
const PAIRING_A = 'a'.repeat(32);
const PAIRING_B = 'b'.repeat(32);

process.env.SERVER_AUTH_TOKEN = 'test-server-token-for-signin';

const {
  isGoogleSignInConfigured,
  verifyFirebaseIdToken,
  getGoogleIdentity,
  storeFirebaseIdentity,
  disconnectFirebaseIdentity,
  getGoogleConnection,
  revalidateCheckpointUid,
  setAdminAuthForTests,
  setFirebaseIdTokenVerifierForTests,
} = await import('../googleSignIn.ts');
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

// Stub verifier (stands in for admin.auth().verifyIdToken): the token
// string selects the decoded payload. Unknown / expired / tampered
// tokens throw, modelling the Admin SDK rejecting them; malformed
// payloads (missing uid / missing email) are returned so the module's
// own validation must reject them. Kept as a named const so the
// timeout checks below can restore it after clearing the override.
const stubVerifier = async (idToken: string) => {
  if (idToken === 'good-admin') {
    return { uid: UID_A, email: 'faridahmed6682@gmail.com', email_verified: true, name: 'Farid Ahmed' };
  }
  if (idToken === 'good-admin-upper') {
    return { uid: UID_B, email: 'FORIDAHMED6682@GMAIL.COM', email_verified: true, name: 'Forid Ahmed' };
  }
  if (idToken === 'good-user') {
    return { uid: UID_USER, email: 'someone.else@example.com', email_verified: true, name: 'Someone Else' };
  }
  if (idToken === 'good-unverified') {
    return { uid: UID_A, email: 'faridahmed6682@gmail.com', email_verified: false };
  }
  if (idToken === 'good-unverified-user') {
    return { uid: UID_USER, email: 'someone.else@example.com', email_verified: false };
  }
  if (idToken === 'no-uid') {
    return { uid: '', email: 'faridahmed6682@gmail.com', email_verified: true };
  }
  if (idToken === 'no-email') {
    return { uid: UID_A, email: '', email_verified: true };
  }
  throw new Error('Invalid Firebase ID token.');
};
setFirebaseIdTokenVerifierForTests(stubVerifier);

const DATA_DIR = path.resolve(process.cwd(), 'data');
const IDENTITY_A_FILE = path.join(DATA_DIR, `google-identity-${PAIRING_A}.json`);
const IDENTITY_B_FILE = path.join(DATA_DIR, `google-identity-${PAIRING_B}.json`);

/** The sign-in flow the route performs: verify the Firebase ID token,
 * then store the verified profile under the pairing slot. */
async function signIn(idToken: string, pairingId: string) {
  const profile = await verifyFirebaseIdToken(idToken);
  return storeFirebaseIdentity(pairingId, profile);
}

async function main(): Promise<void> {
  const savedServiceAccount = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  try {
    await check('config: configured when FIREBASE_SERVICE_ACCOUNT_JSON is set', () => {
      setEnv('FIREBASE_SERVICE_ACCOUNT_JSON', '{"type":"service_account","project_id":"test","private_key":"-----BEGIN PRIVATE KEY-----\\ntest\\n-----END PRIVATE KEY-----\\n","client_email":"test@test.iam.gserviceaccount.com"}');
      assert.equal(isGoogleSignInConfigured(), true);
      setEnv('FIREBASE_SERVICE_ACCOUNT_JSON', undefined);
      assert.equal(isGoogleSignInConfigured(), false);
    });
    await check('config: a JSON object without the service-account fields is not configured (L1)', () => {
      // {} and {"foo": 1} used to report configured, while sign-in
      // always failed because the Admin SDK cannot initialise from
      // them — the fields a service account actually needs are required.
      setEnv('FIREBASE_SERVICE_ACCOUNT_JSON', '{}');
      assert.equal(isGoogleSignInConfigured(), false);
      setEnv('FIREBASE_SERVICE_ACCOUNT_JSON', '{"type":"service_account","project_id":"test"}');
      assert.equal(isGoogleSignInConfigured(), false);
      setEnv('FIREBASE_SERVICE_ACCOUNT_JSON', '{"type":"service_account","project_id":"test","private_key":"-----BEGIN PRIVATE KEY-----\\ntest\\n-----END PRIVATE KEY-----\\n"}');
      assert.equal(isGoogleSignInConfigured(), false);
      setEnv('FIREBASE_SERVICE_ACCOUNT_JSON', undefined);
      assert.equal(isGoogleSignInConfigured(), false);
    });
    await check('config: a malformed service-account key is not configured (R2-P1-S06-L2)', () => {
      // A non-empty garbage string in private_key (truncated key,
      // pasted JWT) used to report configured while the Admin SDK
      // cannot initialise from it — and a client_email that is not a
      // service-account address likewise. Both shapes are required.
      setEnv('FIREBASE_SERVICE_ACCOUNT_JSON', '{"type":"service_account","project_id":"test","private_key":"not-a-pem-key","client_email":"test@test.iam.gserviceaccount.com"}');
      assert.equal(isGoogleSignInConfigured(), false);
      setEnv('FIREBASE_SERVICE_ACCOUNT_JSON', '{"type":"service_account","project_id":"test","private_key":"-----BEGIN PRIVATE KEY-----\\ntest\\n-----END PRIVATE KEY-----\\n","client_email":"someone@example.com"}');
      assert.equal(isGoogleSignInConfigured(), false);
      setEnv('FIREBASE_SERVICE_ACCOUNT_JSON', '{"type":"service_account","project_id":"test","private_key":"-----BEGIN PRIVATE KEY-----\\ntest\\n-----END PRIVATE KEY-----\\n","client_email":"test@test.iam.gserviceaccount.com"}');
      assert.equal(isGoogleSignInConfigured(), true);
      setEnv('FIREBASE_SERVICE_ACCOUNT_JSON', undefined);
      assert.equal(isGoogleSignInConfigured(), false);
    });
    await check('config: no GIS client id is consulted anymore', () => {
      setEnv('GOOGLE_SIGNIN_CLIENT_ID', 'anything.apps.googleusercontent.com');
      setEnv('FIREBASE_SERVICE_ACCOUNT_JSON', undefined);
      assert.equal(isGoogleSignInConfigured(), false);
    });

    await check('verify: valid token passes with uid + email_verified', async () => {
      const p = await verifyFirebaseIdToken('good-admin');
      assert.equal(p.uid, UID_A);
      assert.equal(p.email, 'faridahmed6682@gmail.com');
      assert.equal(p.email_verified, true);
      assert.equal(p.name, 'Farid Ahmed');
    });
    await check('verify: unverified email is rejected for an admin address (R2-P1-S06-H1)', async () => {
      // The old test pinned the hole as intended behaviour
      // ('unverified email still verifies') — the stub token carries
      // the ADMIN email with email_verified: false, and must now be
      // rejected: an unverified-email token must never sign in as
      // admin.
      await assert.rejects(() => verifyFirebaseIdToken('good-unverified'), /not verified/);
    });
    await check('verify: unverified email still verifies for a non-admin (flag rides through)', async () => {
      const p = await verifyFirebaseIdToken('good-unverified-user');
      assert.equal(p.uid, UID_USER);
      assert.equal(p.email_verified, false);
    });
    for (const [token, label] of [
      ['unknown-token', 'unknown token'],
      ['expired-token', 'expired token'],
      ['tampered-token', 'tampered token'],
    ] as const) {
      await check(`verify: ${label} is rejected`, async () => {
        await assert.rejects(() => verifyFirebaseIdToken(token));
      });
    }
    for (const [token, label] of [
      ['no-uid', 'missing uid'],
      ['no-email', 'missing email'],
    ] as const) {
      await check(`verify: ${label} is rejected`, async () => {
        await assert.rejects(() => verifyFirebaseIdToken(token));
      });
    }
    await check('verify: a failed verification stores nothing', async () => {
      await assert.rejects(() => verifyFirebaseIdToken('tampered-token'));
      assert.equal(await getGoogleIdentity(PAIRING_A), null);
    });

    await check('sign-in: stores identity with admin role, connection carries it', async () => {
      const identity = await signIn('good-admin', PAIRING_A);
      assert.equal(identity.uid, UID_A);
      assert.equal(identity.email, 'faridahmed6682@gmail.com');
      const conn = await getGoogleConnection(PAIRING_A);
      assert.equal(conn.connected, true);
      if (conn.connected) {
        assert.equal(conn.uid, UID_A);
        assert.equal(conn.role, 'admin');
        assert.equal(conn.email, 'faridahmed6682@gmail.com');
      }
    });
    await check('sign-in: second admin email (upper-case) also gets admin role', async () => {
      await signIn('good-admin-upper', PAIRING_B);
      const conn = await getGoogleConnection(PAIRING_B);
      assert.equal(conn.connected, true);
      if (conn.connected) assert.equal(conn.role, 'admin');
    });
    await check('sign-in: regular user gets role user', async () => {
      await signIn('good-user', PAIRING_A);
      const stored = await getGoogleIdentity(PAIRING_A);
      assert.equal(stored?.role, 'user');
      assert.equal(stored?.uid, UID_USER);
    });
    await check('sign-in: a stale stored role is corrected on read, never trusted', async () => {
      const profile = await verifyFirebaseIdToken('good-admin');
      // Stored with the wrong role: the read must still derive admin.
      await storeFirebaseIdentity(PAIRING_A, { ...profile, role: 'user' } as never);
      assert.equal((await getGoogleIdentity(PAIRING_A))?.role, 'admin');
    });

    await check('identity: two pairings never share an identity', async () => {
      await storeFirebaseIdentity(PAIRING_A, { uid: UID_A, email: 'faridahmed6682@gmail.com', email_verified: true });
      await storeFirebaseIdentity(PAIRING_B, { uid: UID_B, email: 'foridahmed6682@gmail.com', email_verified: true });
      assert.equal((await getGoogleIdentity(PAIRING_A))?.uid, UID_A);
      assert.equal((await getGoogleIdentity(PAIRING_B))?.uid, UID_B);
    });
    await check('disconnect: deletes the record, connection reports signed out', async () => {
      const result = await disconnectFirebaseIdentity(PAIRING_A);
      assert.equal(result.success, true);
      assert.deepEqual(await getGoogleConnection(PAIRING_A), { connected: false });
      assert.equal(await getGoogleIdentity(PAIRING_A), null);
      assert.equal((await getGoogleIdentity(PAIRING_B))?.uid, UID_B);
    });

    // --- Timeout bounds (R2-P1-S06-M2/M3/L1) --------------------------------
    // A stub Admin Auth whose verifyIdToken / getUser never settle
    // (a hung Auth backend), driven through setAdminAuthForTests with
    // a 50 ms read timeout so the checks run fast instead of waiting
    // out the production 2500 ms.
    const hangingAuth = {
      verifyIdToken: () => new Promise<never>(() => {}),
      getUser: () => new Promise<never>(() => {}),
    } as unknown as Auth;
    await check('verify: a hung Auth backend times out instead of stalling sign-in (R2-P1-S06-M2)', async () => {
      setFirebaseIdTokenVerifierForTests(null);
      setAdminAuthForTests(hangingAuth);
      setFirestoreReadTimeoutMsForTests(50);
      try {
        await assert.rejects(() => verifyFirebaseIdToken('good-admin'), /timed out/);
      } finally {
        setFirestoreReadTimeoutMsForTests(null);
        setAdminAuthForTests(undefined);
        setFirebaseIdTokenVerifierForTests(stubVerifier);
      }
    });
    await check('identity: a hung Auth backend fails OPEN on the stored identity (R2-P1-S06-M3)', async () => {
      await storeFirebaseIdentity(PAIRING_A, { uid: UID_A, email: 'faridahmed6682@gmail.com', email_verified: true });
      setAdminAuthForTests(hangingAuth);
      setFirestoreReadTimeoutMsForTests(50);
      try {
        const stored = await getGoogleIdentity(PAIRING_A);
        assert.ok(stored, 'hung revalidation must fail open on the stored identity');
        assert.equal(stored.uid, UID_A);
      } finally {
        setFirestoreReadTimeoutMsForTests(null);
        setAdminAuthForTests(undefined);
      }
    });
    await check('checkpoint: a hung Auth backend fails OPEN on the checkpointed uid (R2-P1-S06-L1)', async () => {
      setAdminAuthForTests(hangingAuth);
      setFirestoreReadTimeoutMsForTests(50);
      try {
        assert.equal(await revalidateCheckpointUid(UID_A, Date.now()), UID_A);
      } finally {
        setFirestoreReadTimeoutMsForTests(null);
        setAdminAuthForTests(undefined);
      }
    });
  } finally {
    setFirebaseIdTokenVerifierForTests(null);
    // Guarded: on un-fixed code this test-only export does not exist
    // yet, and the finally must not crash before the failure summary
    // prints (the M2/M3/L1 checks themselves fail loudly above).
    setAdminAuthForTests?.(undefined);
    setFirestoreReadTimeoutMsForTests(null);
    setEnv('FIREBASE_SERVICE_ACCOUNT_JSON', savedServiceAccount);
    setEnv('GOOGLE_SIGNIN_CLIENT_ID', undefined);
    for (const f of [IDENTITY_A_FILE, IDENTITY_B_FILE]) {
      await fs.unlink(f).catch(() => undefined);
    }
  }

  if (failures.length > 0) {
    console.error(`\ntest-google-signin: ${String(checks - failures.length)}/${String(checks)} checks passed`);
    for (const f of failures) console.error(`  FAIL: ${f}`);
    process.exit(1);
  }
  console.log(`test-google-signin: ${String(checks)}/${String(checks)} checks passed`);
}

await main();
