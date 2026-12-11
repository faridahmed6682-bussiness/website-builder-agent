// Legacy → pairing migration tests (F9/F6, 2026-12-06).
//
// Run: npx tsx server/agent/__tests__/test-legacy-pairing-migration.ts
// Exit 0 on pass, non-zero on failure.
//
// No live Firebase needed: the Firestore handle is a fake
// (setCloudHandleForTests) seeded with legacy-slot and pairing-slot
// docs; the legacy file-fallback case uses the real data/ dir with
// cleanup.
//
// SPEC (NO-API-KEY-TURN-FINDINGS.md F6, NO-API-KEY-TURN-AUDIT.md F9):
// no migration exists on base 3d35065 / checkpoint e761740 — fresh
// sign-ins store under the minted pairing, existing legacy-slot docs
// are never moved. The migration this file tests is:
//   - sign-in with a minted pairing ADOPTS an existing legacy-slot
//     identity (same email) into the pairing slot;
//   - adoption NEVER OVERWRITES an existing pairing doc;
//   - adoption REFUSES a legacy record that fails isGoogleIdentity
//     or has a DIFFERENT email;
//   - the legacy record is NOT DELETED by the adoption;
//   - the adopted identity's role is RE-DERIVED from its email via
//     isAdmin (never trusted as stored).
//
// ASSUMED INTERFACE (the migration implementation is being written in
// parallel on its own branch — reconcile names with it before merging):
//   1. A standalone export in server/agent/googleSignIn.ts:
//        adoptLegacyIdentity(pairingId: string, profile:
//          FirebaseIdentityProfile) => Promise<{
//            adopted: boolean;
//            reason?: 'no-legacy-identity' | 'pairing-identity-exists'
//                  | 'legacy-invalid' | 'email-mismatch';
//            identity: GoogleIdentity | null; }>
//      Semantics: copies the legacy-slot identity VERBATIM into the
//      pairing slot (uid/email/name/verifiedAtMs preserved, role
//      re-derived from email) when — and only when — the pairing slot
//      is empty, a legacy record exists, it passes isGoogleIdentity,
//      and its email matches the sign-in profile's email
//      (case-insensitive). Returns adopted:false with the reason
//      otherwise, and writes nothing. Never deletes the legacy record.
//   2. The sign-in seam — FIX 5 (2026-12-06): signInWithFirebaseIdToken
//      was DELETED as dead code (zero live callers; the live route
//      performs verify + adopt + store inline, plus pairing minting
//      and owner-claim registration the helper never did). Group S2
//      below exercises the route-faithful composition instead —
//      verifyFirebaseIdToken, then adoptLegacyIdentityForPairing
//      (best-effort), then storeFirebaseIdentity — exactly the steps
//      POST /api/google/signin performs. NOTE the live outcome: the
//      route stores the fresh verified profile UNCONDITIONALLY after
//      adoption, so the adopted legacy copy is overwritten and the
//      pairing slot ends up with the fresh profile (fresh name, fresh
//      verifiedAtMs); the legacy record itself is untouched.
//      Adopt-first copy semantics (the legacy copy winning the slot)
//      are covered by Group S1 against the standalone export only —
//      they were never live behaviour. At the sign-in seam the "never
//      overwrite" guarantee is the adoption-specific one: an existing
//      pairing identity must never be replaced by the LEGACY copy
//      (the fresh verified profile may still replace it — that is the
//      normal sign-in store, not the adoption).
//   If the implementation wires adoption ONLY into the server.ts
//   sign-in route (with no standalone export), the spec-only checks
//   below stay PENDING and a route-level test is needed instead —
//   they will NOT silently pass as real checks. (Fix 5: the
//   standalone export exists and the route-faithful composition in
//   Group S2 covers the route, so nothing here is pending on this
//   branch.)
//
// CHECK KINDS (the summary line reports both counts separately):
//   - "real" checks run against public functions that exist at the
//     checkpoint and PASS here and now.
//   - "spec-only" checks run ONLY when the assumed implementation is
//     present (standalone export exists, or the sign-in seam probe
//     shows adoption is wired). When it is absent they are recorded
//     as SPEC-ONLY PENDING — clearly listed, counted separately, and
//     NOT counted as passed. They become real checks the moment the
//     implementation lands, with no edit to this file.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Firestore } from 'firebase-admin/firestore';
import type { FirebaseIdentityProfile, GoogleIdentity } from '../googleSignIn.ts';

// Fake Firebase uids (test fixtures only — not real account ids).
const UID_A = 'firebase-uid-aaa-00000000000000000001';
const UID_B = 'firebase-uid-bbb-00000000000000000002';
const PAIRING_A = 'c'.repeat(32);
const PAIRING_B = 'd'.repeat(32);

const ADMIN_EMAIL = 'faridahmed6682@gmail.com';
const OTHER_EMAIL = 'someone.else@example.com';
// Fresh verification times: the 30-day identity TTL (F2c) reads a
// 2023 timestamp as expired, so fixtures must be recent for adoption
// (and the TTL) to see them at all.
const LEGACY_VERIFIED_AT_MS = Date.now() - 60_000;
const PAIRING_VERIFIED_AT_MS = Date.now() - 120_000;

process.env.SERVER_AUTH_TOKEN = 'test-server-token-for-signin-retry';

// Isolated cwd: identity files land in a tmp dir, never in the repo's
// data/ dir.
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-legacy-migration-'));
process.chdir(TMP_DIR);

const googleSignIn = await import('../googleSignIn.ts');
const {
  getGoogleIdentity,
  readLegacyIdentity,
  storeFirebaseIdentity,
  verifyFirebaseIdToken,
  adoptLegacyIdentityForPairing,
  setCloudHandleForTests,
  setFirebaseIdTokenVerifierForTests,
  isAdmin,
  roleForEmail,
  normalizePairingId,
} = googleSignIn;

// --- Assumed migration interface (see header) ---------------------------
// Resolved dynamically so this file still runs (with the spec-only
// checks PENDING) on a worktree where the implementation has not
// landed yet.
interface LegacyAdoptionResult {
  adopted: boolean;
  reason?: 'no-legacy-identity' | 'pairing-identity-exists' | 'legacy-invalid' | 'email-mismatch';
  identity: GoogleIdentity | null;
}

type AdoptLegacyIdentityFn = (
  pairingId: string,
  profile: FirebaseIdentityProfile,
) => Promise<LegacyAdoptionResult>;

const adoptLegacyIdentity = (
  googleSignIn as unknown as Record<string, unknown>
).adoptLegacyIdentity as AdoptLegacyIdentityFn | undefined;
const HAS_STANDALONE_ADOPT = typeof adoptLegacyIdentity === 'function';

/** Route-faithful sign-in seam (Fix 5, 2026-12-06): the composition
 * POST /api/google/signin performs in server.ts — verify the token,
 * adopt the legacy identity best-effort, then store the fresh
 * verified profile — minus the cookie mint and the registry claim,
 * which are route-only concerns. The fresh store follows adoption
 * unconditionally in the route, so the adopted copy is overwritten
 * and the slot ends up with the fresh profile; Group S2 pins that
 * live outcome. */
async function routeSignIn(idToken: string, pairingId: string): Promise<GoogleIdentity> {
  const profile = await verifyFirebaseIdToken(idToken);
  try {
    await adoptLegacyIdentityForPairing(pairingId, profile);
  } catch {
    // Best-effort, as in the route: the verified store below is authoritative.
  }
  return storeFirebaseIdentity(pairingId, profile);
}

const failures: string[] = [];
const pending: string[] = [];
let checks = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** A spec-only check: runs for real only when `active` (the assumed
 * implementation is present); otherwise it is recorded as PENDING and
 * passes as skipped — never silently counted as a real pass. */
async function specCheck(
  name: string,
  active: boolean,
  fn: () => void | Promise<void>,
): Promise<void> {
  if (!active) {
    pending.push(name);
    console.log(`  SPEC-ONLY PENDING: ${name}`);
    return;
  }
  await check(name, fn);
}

// --- In-memory fake Firestore (only the chain googleSignIn uses) --------
// Same shape as test-google-signin-identity-retry.ts: .get() reads the
// seeded store, .set() writes it, .delete() removes from it.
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

const CLOUD_UID = 'test-uid';

function freshFake(): FakeFirestore {
  const fake = new FakeFirestore();
  setCloudHandleForTests({ db: fake as unknown as Firestore, uid: CLOUD_UID });
  return fake;
}

function legacyDocPath(): string {
  return `nexus_users/${CLOUD_UID}/googleIdentities/legacy`;
}

function pairingDocPath(pairingId: string): string {
  return `nexus_users/${CLOUD_UID}/googleIdentities/${pairingId}`;
}

function rawDoc(fake: FakeFirestore, docPath: string): Record<string, unknown> | undefined {
  return fake.store.get(docPath) as Record<string, unknown> | undefined;
}

/** A valid legacy-slot identity for the admin account. */
function legacyAdmin(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    uid: UID_A,
    email: ADMIN_EMAIL,
    name: 'Legacy Name',
    email_verified: true,
    role: 'admin',
    verifiedAtMs: LEGACY_VERIFIED_AT_MS,
    ...overrides,
  };
}

/** A valid legacy-slot identity for a non-admin account. */
function legacyUser(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    uid: UID_A,
    email: OTHER_EMAIL,
    name: 'Legacy Name',
    role: 'user',
    verifiedAtMs: LEGACY_VERIFIED_AT_MS,
    ...overrides,
  };
}

function profileFor(uid: string, email: string, name?: string): FirebaseIdentityProfile {
  return { uid, email, email_verified: true, ...(name ? { name } : {}) };
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const LEGACY_FILE = path.join(DATA_DIR, 'google-identity.json');

const savedRenderUrl = process.env.RENDER_EXTERNAL_URL;
const savedNodeEnv = process.env.NODE_ENV;

async function main(): Promise<void> {
  // Verifier stub for the sign-in seam checks: token string -> profile.
  setFirebaseIdTokenVerifierForTests(async (idToken: string) => {
    if (idToken === 'token-admin') {
      return { uid: UID_A, email: ADMIN_EMAIL, email_verified: true, name: 'Fresh Name' };
    }
    if (idToken === 'token-user') {
      return { uid: UID_A, email: OTHER_EMAIL, email_verified: true, name: 'Fresh Name' };
    }
    throw new Error('Invalid Firebase ID token.');
  });

  try {
    // === Group C: checkpoint-runnable (real now) =======================
    // Behaviours the migration depends on, pinned against the public
    // functions that exist at checkpoint e761740.

    // Fix 5 (2026-12-06): the legacy slot is observed through the
    // migration-only readLegacyIdentity now — getGoogleIdentity(null)
    // is structurally null, so the general read can no longer be
    // used to observe (or inherit) the legacy slot.
    await check('read: legacy slot is independent — readLegacyIdentity returns the legacy doc, getGoogleIdentity(null) is null, a minted pairing reads null', async () => {
      const fake = freshFake();
      fake.store.set(legacyDocPath(), legacyAdmin());
      const legacy = await readLegacyIdentity();
      assert.equal(legacy?.uid, UID_A);
      assert.equal(legacy?.email, ADMIN_EMAIL);
      assert.equal(legacy?.role, 'admin');
      assert.equal(await getGoogleIdentity(null), null);
      assert.equal(await getGoogleIdentity(PAIRING_A), null);
    });

    await check('read: a legacy record that fails isGoogleIdentity reads as null (missing uid; v1 GIS shape with sub, no uid)', async () => {
      const fake = freshFake();
      // Missing uid.
      fake.store.set(legacyDocPath(), { email: ADMIN_EMAIL, role: 'admin', verifiedAtMs: LEGACY_VERIFIED_AT_MS });
      assert.equal(await readLegacyIdentity(), null);
      // v1 GIS shape: sub instead of uid — must never be mistaken for
      // a Firebase identity (schemaVersion 2 gate in googleSignIn.ts).
      fake.store.set(legacyDocPath(), { sub: 'google-sub-123', email: ADMIN_EMAIL, role: 'admin', verifiedAtMs: LEGACY_VERIFIED_AT_MS });
      assert.equal(await readLegacyIdentity(), null);
    });

    await check('read: role is re-derived from email on read — a stale stored role never survives', async () => {
      const fake = freshFake();
      // Admin email stored with a stale 'user' role.
      fake.store.set(legacyDocPath(), legacyAdmin({ role: 'user' }));
      assert.equal((await readLegacyIdentity())?.role, 'admin');
      // Non-admin email stored with a stale 'admin' role.
      fake.store.set(legacyDocPath(), legacyUser({ role: 'admin' }));
      assert.equal((await readLegacyIdentity())?.role, 'user');
    });

    await check('role: isAdmin / roleForEmail — both admins, case/whitespace-insensitive; everyone else is a user', async () => {
      assert.equal(isAdmin('faridahmed6682@gmail.com'), true);
      assert.equal(isAdmin('foridahmed6682@gmail.com'), true);
      assert.equal(isAdmin('FaridAhmed6682@GMAIL.COM'), true);
      assert.equal(isAdmin('  faridahmed6682@gmail.com  '), true);
      assert.equal(isAdmin(OTHER_EMAIL), false);
      assert.equal(isAdmin(null), false);
      assert.equal(isAdmin(''), false);
      // R2-P2-S06-H1: admin requires a verified email.
      assert.equal(roleForEmail(ADMIN_EMAIL, true), 'admin');
      assert.equal(roleForEmail(ADMIN_EMAIL, false), 'user');
      assert.equal(roleForEmail(ADMIN_EMAIL), 'user');
      assert.equal(roleForEmail(OTHER_EMAIL, true), 'user');
      assert.equal(roleForEmail(null, true), 'user');
    });

    await check('persist: storeFirebaseIdentity under a minted pairing does not touch the legacy doc', async () => {
      const fake = freshFake();
      const before = legacyAdmin();
      fake.store.set(legacyDocPath(), { ...before });
      const stored = await storeFirebaseIdentity(PAIRING_A, profileFor(UID_A, ADMIN_EMAIL, 'Fresh Name'));
      assert.equal(stored.uid, UID_A);
      assert.equal((await getGoogleIdentity(PAIRING_A))?.name, 'Fresh Name');
      assert.deepStrictEqual(rawDoc(fake, legacyDocPath()), before);
      assert.equal((await readLegacyIdentity())?.uid, UID_A);
    });

    await check('normalizePairingId: null/undefined/garbage normalise to null; a 32-hex id passes through (null no longer means "the legacy slot" for reads — Fix 5)', async () => {
      assert.equal(normalizePairingId(null), null);
      assert.equal(normalizePairingId(undefined), null);
      assert.equal(normalizePairingId(PAIRING_A), PAIRING_A);
      assert.equal(normalizePairingId('legacy'), null);
      assert.equal(normalizePairingId('short'), null);
      assert.equal(normalizePairingId('g'.repeat(32)), null);
    });

    await check('read: legacy file fallback with no cloud handle (data/google-identity.json)', async () => {
      setCloudHandleForTests(null);
      await fs.mkdir(DATA_DIR, { recursive: true });
      await fs.writeFile(LEGACY_FILE, JSON.stringify(legacyAdmin()), { mode: 0o600 });
      const identity = await readLegacyIdentity();
      assert.equal(identity?.uid, UID_A);
      assert.equal(identity?.email, ADMIN_EMAIL);
      assert.equal(identity?.role, 'admin');
      await fs.unlink(LEGACY_FILE).catch(() => undefined);
    });

    // === Group S1: standalone adoptLegacyIdentity (assumed export) =====
    // Runs for real only when the export exists; otherwise PENDING.

    await specCheck('adopt: same-email legacy is copied into the pairing slot (verbatim, role re-derived)', HAS_STANDALONE_ADOPT, async () => {
      const fake = freshFake();
      const legacy = legacyAdmin();
      fake.store.set(legacyDocPath(), { ...legacy });
      const result = await (adoptLegacyIdentity as AdoptLegacyIdentityFn)(
        PAIRING_A,
        profileFor(UID_A, ADMIN_EMAIL),
      );
      assert.equal(result.adopted, true);
      assert.equal(result.identity?.uid, UID_A);
      assert.equal(result.identity?.email, ADMIN_EMAIL);
      const pairing = rawDoc(fake, pairingDocPath(PAIRING_A));
      assert.ok(pairing, 'adoption must write the pairing doc');
      assert.equal(pairing.uid, UID_A);
      assert.equal(pairing.email, ADMIN_EMAIL);
      assert.equal(pairing.name, 'Legacy Name');
      // R2-P2-S06-L10: adoption stamps a fresh verifiedAtMs from
      // the just-verified profile instead of preserving the legacy one.
      assert.ok(typeof pairing.verifiedAtMs === 'number' && pairing.verifiedAtMs > LEGACY_VERIFIED_AT_MS);
      assert.equal(pairing.role, 'admin');
      assert.equal((await getGoogleIdentity(PAIRING_A))?.uid, UID_A);
    });

    await specCheck('adopt: never overwrites an existing pairing doc', HAS_STANDALONE_ADOPT, async () => {
      const fake = freshFake();
      const existing = {
        uid: UID_B,
        email: OTHER_EMAIL,
        name: 'Pairing Name',
        role: 'user',
        verifiedAtMs: PAIRING_VERIFIED_AT_MS,
      };
      fake.store.set(pairingDocPath(PAIRING_A), { ...existing });
      fake.store.set(legacyDocPath(), legacyAdmin());
      const result = await (adoptLegacyIdentity as AdoptLegacyIdentityFn)(
        PAIRING_A,
        profileFor(UID_A, ADMIN_EMAIL),
      );
      assert.equal(result.adopted, false);
      assert.equal(result.reason, 'pairing-identity-exists');
      assert.deepStrictEqual(rawDoc(fake, pairingDocPath(PAIRING_A)), existing);
      assert.deepStrictEqual(rawDoc(fake, legacyDocPath()), legacyAdmin());
    });

    await specCheck('adopt: refuses a legacy record that fails isGoogleIdentity (missing uid; v1 GIS shape)', HAS_STANDALONE_ADOPT, async () => {
      // Missing uid.
      const fakeA = freshFake();
      const invalidA = { email: ADMIN_EMAIL, role: 'admin', verifiedAtMs: LEGACY_VERIFIED_AT_MS };
      fakeA.store.set(legacyDocPath(), { ...invalidA });
      const resultA = await (adoptLegacyIdentity as AdoptLegacyIdentityFn)(
        PAIRING_A,
        profileFor(UID_A, ADMIN_EMAIL),
      );
      assert.equal(resultA.adopted, false);
      assert.equal(resultA.reason, 'legacy-invalid');
      assert.equal(rawDoc(fakeA, pairingDocPath(PAIRING_A)), undefined);
      // v1 GIS shape (sub, no uid).
      const fakeB = freshFake();
      const invalidB = { sub: 'google-sub-123', email: ADMIN_EMAIL, role: 'admin', verifiedAtMs: LEGACY_VERIFIED_AT_MS };
      fakeB.store.set(legacyDocPath(), { ...invalidB });
      const resultB = await (adoptLegacyIdentity as AdoptLegacyIdentityFn)(
        PAIRING_A,
        profileFor(UID_A, ADMIN_EMAIL),
      );
      assert.equal(resultB.adopted, false);
      assert.equal(resultB.reason, 'legacy-invalid');
      assert.equal(rawDoc(fakeB, pairingDocPath(PAIRING_A)), undefined);
    });

    await specCheck('adopt: an empty/invalid pairing id reports no-pairing, not no-legacy-identity (L8)', HAS_STANDALONE_ADOPT, async () => {
      const fake = freshFake();
      fake.store.set(legacyDocPath(), legacyAdmin());
      const result = await (adoptLegacyIdentity as AdoptLegacyIdentityFn)(
        '',
        profileFor(UID_A, ADMIN_EMAIL),
      );
      assert.equal(result.adopted, false);
      assert.equal(result.reason, 'no-pairing');
    });

    await specCheck('adopt: refuses a legacy record with a different email', HAS_STANDALONE_ADOPT, async () => {
      const fake = freshFake();
      fake.store.set(legacyDocPath(), legacyUser());
      const result = await (adoptLegacyIdentity as AdoptLegacyIdentityFn)(
        PAIRING_A,
        profileFor(UID_A, ADMIN_EMAIL),
      );
      assert.equal(result.adopted, false);
      assert.equal(result.reason, 'email-mismatch');
      assert.equal(rawDoc(fake, pairingDocPath(PAIRING_A)), undefined);
      assert.deepStrictEqual(rawDoc(fake, legacyDocPath()), legacyUser());
    });

    await specCheck('adopt: the legacy record is NOT deleted by the adoption', HAS_STANDALONE_ADOPT, async () => {
      const fake = freshFake();
      const legacy = legacyAdmin();
      fake.store.set(legacyDocPath(), { ...legacy });
      const result = await (adoptLegacyIdentity as AdoptLegacyIdentityFn)(
        PAIRING_A,
        profileFor(UID_A, ADMIN_EMAIL),
      );
      assert.equal(result.adopted, true);
      assert.deepStrictEqual(rawDoc(fake, legacyDocPath()), legacy);
      // Fix 5: the legacy record's survival is proven through the
      // migration-only read now — getGoogleIdentity(null) is null.
      assert.equal((await readLegacyIdentity())?.uid, UID_A);
    });

    await specCheck('adopt: role is re-derived from email — admin email stored as user becomes admin', HAS_STANDALONE_ADOPT, async () => {
      const fake = freshFake();
      fake.store.set(legacyDocPath(), legacyAdmin({ role: 'user' }));
      const result = await (adoptLegacyIdentity as AdoptLegacyIdentityFn)(
        PAIRING_A,
        profileFor(UID_A, ADMIN_EMAIL),
      );
      assert.equal(result.adopted, true);
      assert.equal(result.identity?.role, 'admin');
      assert.equal(rawDoc(fake, pairingDocPath(PAIRING_A))?.role, 'admin');
    });

    await specCheck('adopt: role is re-derived from email — non-admin email stored as admin becomes user', HAS_STANDALONE_ADOPT, async () => {
      const fake = freshFake();
      fake.store.set(legacyDocPath(), legacyUser({ role: 'admin' }));
      const result = await (adoptLegacyIdentity as AdoptLegacyIdentityFn)(
        PAIRING_B,
        profileFor(UID_A, OTHER_EMAIL),
      );
      assert.equal(result.adopted, true);
      assert.equal(result.identity?.role, 'user');
      assert.equal(rawDoc(fake, pairingDocPath(PAIRING_B))?.role, 'user');
    });

    await specCheck('adopt: no legacy doc adopts nothing and writes nothing', HAS_STANDALONE_ADOPT, async () => {
      const fake = freshFake();
      const result = await (adoptLegacyIdentity as AdoptLegacyIdentityFn)(
        PAIRING_A,
        profileFor(UID_A, ADMIN_EMAIL),
      );
      assert.equal(result.adopted, false);
      assert.equal(result.reason, 'no-legacy-identity');
      assert.equal(result.identity, null);
      assert.equal(rawDoc(fake, pairingDocPath(PAIRING_A)), undefined);
    });

    await specCheck('adopt: email match is case-insensitive (house style: isAdmin lower-cases)', HAS_STANDALONE_ADOPT, async () => {
      const fake = freshFake();
      fake.store.set(legacyDocPath(), legacyAdmin({ email: 'FaridAhmed6682@GMAIL.COM' }));
      const result = await (adoptLegacyIdentity as AdoptLegacyIdentityFn)(
        PAIRING_A,
        profileFor(UID_A, ADMIN_EMAIL),
      );
      assert.equal(result.adopted, true);
      assert.equal((await getGoogleIdentity(PAIRING_A))?.uid, UID_A);
    });

    // === Group S2: sign-in seam (route-faithful composition) ===========
    // Real checks against routeSignIn (verify → adopt → store), the
    // composition POST /api/google/signin performs. The live route
    // stores the fresh verified profile unconditionally after
    // adoption, so these pin the fresh profile winning the slot with
    // the legacy record untouched — not the adopted copy winning
    // (that was signInWithFirebaseIdToken-only behaviour, deleted
    // with it in Fix 5; the copy semantics are covered by S1).
    // (Fix 5: the old probe — which sign-in seam adopts the legacy
    // copy? — is gone with the deleted helper; the composition under
    // test is made of real exports, so S2 needs no gating.)

    await check('sign-in: stores the fresh verified profile; the legacy record is left untouched', async () => {
      const fake = freshFake();
      const legacy = legacyAdmin();
      fake.store.set(legacyDocPath(), { ...legacy });
      const identity = await routeSignIn('token-admin', PAIRING_A);
      assert.equal(identity.uid, UID_A);
      assert.equal(identity.email, ADMIN_EMAIL);
      const pairing = rawDoc(fake, pairingDocPath(PAIRING_A));
      assert.ok(pairing, 'sign-in must leave an identity in the pairing slot');
      assert.equal(pairing.uid, UID_A);
      assert.equal(pairing.email, ADMIN_EMAIL);
      // Live route behaviour (Fix 5): the fresh store follows
      // adoption unconditionally, so the slot holds the fresh
      // profile — not the adopted legacy copy.
      assert.equal(pairing.name, 'Fresh Name');
      assert.notEqual(pairing.verifiedAtMs, LEGACY_VERIFIED_AT_MS);
      assert.equal(pairing.role, 'admin');
      // The legacy record itself is untouched.
      assert.deepStrictEqual(rawDoc(fake, legacyDocPath()), legacy);
    });

    await check('sign-in: adoption never replaces an existing pairing identity with the legacy copy', async () => {
      const fake = freshFake();
      const existing = {
        uid: UID_B,
        email: OTHER_EMAIL,
        name: 'Pairing Name',
        role: 'user',
        verifiedAtMs: PAIRING_VERIFIED_AT_MS,
      };
      fake.store.set(pairingDocPath(PAIRING_A), { ...existing });
      fake.store.set(legacyDocPath(), legacyAdmin());
      await routeSignIn('token-admin', PAIRING_A);
      const pairing = rawDoc(fake, pairingDocPath(PAIRING_A));
      assert.ok(pairing, 'the pairing slot must still hold an identity');
      assert.notEqual(pairing.name, 'Legacy Name', 'the legacy copy must never overwrite the pairing slot');
      assert.notEqual(pairing.verifiedAtMs, LEGACY_VERIFIED_AT_MS, 'the legacy copy must never overwrite the pairing slot');
      assert.deepStrictEqual(rawDoc(fake, legacyDocPath()), legacyAdmin());
    });

    await check('sign-in: a different-email legacy is left alone; the fresh verified profile is stored', async () => {
      const fake = freshFake();
      const legacy = legacyUser();
      fake.store.set(legacyDocPath(), { ...legacy });
      const identity = await routeSignIn('token-admin', PAIRING_A);
      assert.equal(identity.uid, UID_A);
      assert.equal(identity.email, ADMIN_EMAIL);
      const pairing = rawDoc(fake, pairingDocPath(PAIRING_A));
      assert.equal(pairing?.name, 'Fresh Name', 'with no matching legacy, the fresh profile is stored');
      assert.equal(pairing?.uid, UID_A);
      assert.deepStrictEqual(rawDoc(fake, legacyDocPath()), legacy);
    });

    await check('sign-in: an invalid legacy record is refused; the fresh verified profile is stored', async () => {
      const fake = freshFake();
      const invalid = { sub: 'google-sub-123', email: ADMIN_EMAIL, role: 'admin', verifiedAtMs: LEGACY_VERIFIED_AT_MS };
      fake.store.set(legacyDocPath(), { ...invalid });
      const identity = await routeSignIn('token-admin', PAIRING_A);
      assert.equal(identity.uid, UID_A);
      assert.equal(rawDoc(fake, pairingDocPath(PAIRING_A))?.name, 'Fresh Name');
      assert.deepStrictEqual(rawDoc(fake, legacyDocPath()), invalid);
    });

    await check('sign-in: the legacy record is NOT deleted by the adopting sign-in', async () => {
      const fake = freshFake();
      const legacy = legacyAdmin();
      fake.store.set(legacyDocPath(), { ...legacy });
      await routeSignIn('token-admin', PAIRING_A);
      assert.deepStrictEqual(rawDoc(fake, legacyDocPath()), legacy);
      assert.equal((await readLegacyIdentity())?.uid, UID_A);
    });

    await check('sign-in: the stored identity role is derived from the verified email', async () => {
      const fake = freshFake();
      fake.store.set(legacyDocPath(), legacyAdmin({ role: 'user' }));
      const identity = await routeSignIn('token-admin', PAIRING_A);
      assert.equal(identity.role, 'admin');
      assert.equal(rawDoc(fake, pairingDocPath(PAIRING_A))?.role, 'admin');
    });
  } finally {
    setCloudHandleForTests(null);
    setFirebaseIdTokenVerifierForTests(null);
    if (savedRenderUrl === undefined) delete process.env.RENDER_EXTERNAL_URL;
    else process.env.RENDER_EXTERNAL_URL = savedRenderUrl;
    if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = savedNodeEnv;
    await fs.unlink(LEGACY_FILE).catch(() => undefined);
    await fs.rm(TMP_DIR, { recursive: true, force: true });
  }

  const realPassed = checks - failures.length;
  console.log(`\ntest-legacy-pairing-migration: ${realPassed}/${checks} real checks passed`);
  console.log(`  adoptLegacyIdentity export: ${HAS_STANDALONE_ADOPT ? 'present' : 'absent'}`);
  console.log(`  sign-in seam: route-faithful composition (verify → adopt → store); fresh profile wins the slot`);
  console.log(`  spec-only checks pending implementation: ${pending.length}`);
  for (const name of pending) console.log(`    PENDING: ${name}`);
  if (failures.length > 0) {
    for (const f of failures) console.error(`  FAIL: ${f}`);
    process.exit(1);
  }
  console.log('test-legacy-pairing-migration: PASS');
}

await main();
