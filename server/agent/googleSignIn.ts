// Google sign-in — Firebase Authentication (Google provider).
//
// User order (2026-12-06 ~00:02, main chat): "রেন্ডার থেকে কি সরাও আর
// গুগল সাইন ইন সিস্টেম করো" — remove the keys from Render and build the
// Google sign-in system. Safe order stands: build + prove sign-in FIRST,
// remove the Render env keys only after it is live.
//
// This REPLACES the Google Identity Services (GIS) implementation that
// shipped as aab54e2 (reversed 2026-12-06 ~00:44: the user chose
// Firebase sign-in instead — "GIS dropped"). There is no GIS code left
// in this file: no JWKS verification, no nonce mint/consume, no
// `google-auth-library`, no GOOGLE_SIGNIN_CLIENT_ID. The browser signs
// in with Firebase Auth (Google provider, Firebase client SDK), gets a
// Firebase ID token, and sends it to POST /api/google/signin as an
// `Authorization: Bearer` header — never in a JSON body, never stored —
// and the server verifies it with the Admin SDK —
// `admin.auth().verifyIdToken()` — which checks signature, issuer,
// audience (the Firebase project) and expiry. No client secret, no
// code exchange, no callback redirect.
//
// The Admin SDK is NOT initialised here: durableMemory.ts already
// initialises the one Admin app per process (env-gated on
// FIREBASE_SERVICE_ACCOUNT_JSON + AGENT_FIRESTORE_UID). This module
// reuses that app via getApp()/getAuth() — never a second app. When the
// SDK is unavailable (no service account), sign-in is unconfigured and
// every verification throws; nothing falls back to an unverified
// identity.
//
// The ID token expires in 1 hour and carries no refresh token, so
// NOTHING long-lived is stored or encrypted: the stored record is only
// the verified profile ({ uid, email, name, picture, email_verified,
// role, verifiedAtMs }) — plaintext, like the GitHub connection meta.
// The stable per-account key for the key pools is the Firebase `uid`
// (never the email — emails can change, and never the Google `sub` —
// the Firebase uid is a different value for the same person); see
// server/agent/userKeyPools.ts. The pairing id is only the browser slot
// selector (same as GitHub), never the identity.
//
// Admins (user order 2026-12-06 ~00:12): faridahmed6682@gmail.com and
// foridahmed6682@gmail.com are the two MAIN ADMINS. The admin list lives
// in ONE place — ADMIN_EMAILS + isAdmin() below — and every admin
// decision in the server calls isAdmin(); never duplicate the list.
// The sign-in identity record carries role 'admin' | 'user', and
// GET /api/google/connection returns it so the client can read it. No
// admin panel is built here (the user said the panel comes later).
import fs from 'fs/promises';
import path from 'path';
import { getApp, getApps } from 'firebase-admin/app';
import { getAuth, type Auth, type DecodedIdToken } from 'firebase-admin/auth';
import type { Firestore } from 'firebase-admin/firestore';
import { getFirestoreDb, getCloudUid } from './durableMemory.ts';
import { getWithReadTimeout } from './userKeyPools.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const IDENTITY_FILE = path.join(DATA_DIR, 'google-identity.json');

// ---------------------------------------------------------------------------
// Admins — THE single place the admin email list lives. Do not duplicate
// these addresses anywhere else in the server (or client) code: every
// admin decision calls isAdmin() here, so adding/removing an admin is a
// one-line change in this file. Comparison is case-insensitive (the user
// typed the second address without ".com" in chat — it is
// foridahmed6682@gmail.com, his known second account).
// ---------------------------------------------------------------------------
export const ADMIN_EMAILS: readonly string[] = Object.freeze([
  'faridahmed6682@gmail.com',
  'foridahmed6682@gmail.com',
]);

/** True when the email belongs to one of the two main admins. Trims and
 * lower-cases before comparing, so "FaridAhmed6682@GMAIL.COM" matches. */
export function isAdmin(email: string | null | undefined): boolean {
  const clean = (email || '').trim().toLowerCase();
  if (!clean) return false;
  return ADMIN_EMAILS.some((a) => a.toLowerCase() === clean);
}

export type GoogleUserRole = 'admin' | 'user';

/** The role for a Google email: 'admin' only for one of the two main
 * admins whose email is VERIFIED (R2-P2-S06-H1 — the stored-identity
 * path used to grant admin on the address alone, so an unverified
 * admin email that reached a stored record, or an account that
 * changed its email to an admin address without verification, read
 * as admin). Every other account — including an unverified or
 * unknown-verification admin address — is 'user'. */
export function roleForEmail(email: string | null | undefined, emailVerified?: boolean): GoogleUserRole {
  return isAdmin(email) && emailVerified === true ? 'admin' : 'user';
}

/** True only for a verified admin email — the single admin grant
 * test every consumer must use (never isAdmin(email) alone). */
export function isVerifiedAdmin(email: string | null | undefined, emailVerified?: boolean): boolean {
  return roleForEmail(email, emailVerified) === 'admin';
}

// ---------------------------------------------------------------------------
// Admin SDK handle — reused from durableMemory.ts, never re-initialised
// ---------------------------------------------------------------------------

/** The Firebase Admin Auth instance from the already-initialised app
 * (durableMemory.ts owns the one init per process), or null when the
 * Admin SDK is unavailable. Never throws. Calling getFirestoreDb()
 * first triggers durableMemory's lazy once-guarded init; without it
 * getApps() would stay empty even with the env vars set. */
function getAdminAuth(): Auth | null {
  // Test-only override (setAdminAuthForTests): lets the timeout tests
  // drive a hanging verifyIdToken / getUser with no live Firebase.
  // undefined = unset (normal path); null = SDK unavailable.
  if (authOverride !== undefined) return authOverride;
  getFirestoreDb();
  try {
    if (getApps().length === 0) return null;
    return getAuth(getApp());
  } catch {
    return null;
  }
}

/** Test-only Admin Auth handle override (see getAdminAuth). Production
 * never sets it. Pass undefined to clear the override. */
let authOverride: Auth | null | undefined;
export function setAdminAuthForTests(auth: Auth | null | undefined): void {
  authOverride = auth;
  invalidateGoogleIdentityCache();
}

/** True when the Firebase Admin SDK is available — i.e. sign-in can be
 * verified on this server. (The GIS Client ID is gone: there is no
 * client id to report anymore; GET /api/google/config reports this.)
 *
 * Deliberately an env-presence check, re-read on every call — NOT a
 * "the Admin app initialised" check. The old implementation returned
 * `getAdminAuth() !== null`, which was wrong in two ways:
 *   1. It routed through durableMemory's Firestore init, which
 *      additionally requires AGENT_FIRESTORE_UID — a Firestore concern.
 *      Token verification needs only the service-account credential;
 *      the identity store already falls back to a local file without
 *      a cloud store. A deployment with a valid service account but
 *      no UID reported sign-in unconfigured even though verification
 *      would have worked.
 *   2. initializeApp() is once-per-process, so a live-init check can
 *      never flip back to false after flipping true in the same
 *      process — the configured flag could never track the env var.
 * The value must at least parse as a JSON object (a garbage string is
 * not a service-account credential). Actual verification still fails
 * closed: defaultVerifyIdToken throws when the Admin SDK is
 * unavailable, whatever this reports. */
export function isGoogleSignInConfigured(): boolean {
  const json = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  if (!json) return false;
  try {
    const parsed: unknown = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    // L1: any JSON object used to report configured — `{}` or
    // `{"foo": 1}` parses, so /api/google/config said ready while
    // sign-in always failed (the Admin SDK cannot initialise from
    // it). Require the fields a service-account credential actually
    // needs: a non-empty `private_key` and `client_email`.
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.private_key !== 'string' || !rec.private_key.trim()) return false;
    if (typeof rec.client_email !== 'string' || !rec.client_email.trim()) return false;
    // R2-P1-S06-L2: a non-empty garbage string in `private_key` (truncated
    // key, pasted JWT) still reported configured, while the Admin SDK
    // cannot initialise from it — so /api/google/config said ready and
    // every sign-in failed. Require the key to look like a PEM block and
    // the client email to look like a service account
    // (@*.iam.gserviceaccount.com).
    if (!rec.private_key.includes('-----BEGIN PRIVATE KEY-----')) return false;
    return /^[^\s@]+@[^\s@]+\.iam\.gserviceaccount\.com$/.test(rec.client_email.trim());
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Identity record
// ---------------------------------------------------------------------------

export interface GoogleIdentity {
  /** Stable Firebase Auth uid — the per-account key-pool key. This is
   * NOT the Google `sub`: the Firebase uid is a different value for
   * the same person, and it is also the nexus_users/{uid} doc id for
   * that user's key pools. */
  uid: string;
  email: string;
  name?: string;
  picture?: string;
  email_verified?: boolean;
  /** 'admin' for the two main admins, 'user' otherwise (isAdmin). */
  role: GoogleUserRole;
  verifiedAtMs: number;
  /** Alias of verifiedAtMs (same value) — the timestamp field under
   * its shorter spelling. */
  verifiedAt?: number;
  /** R2-P3-S06-L8: store-time warning (identity IS stored; a stale
   * local copy could not be removed). Return-value only — never
   * persisted (writeIdentityToFirestore picks fields explicitly). */
  warning?: string;
}

export type GoogleConnection =
  | { connected: true; uid: string; email: string; name?: string; picture?: string; role: GoogleUserRole; verifiedAtMs: number }
  | { connected: false; error?: string };

/** The verified profile from a Firebase ID token — the input to
 * storeFirebaseIdentity and the output of verifyFirebaseIdToken. */
export interface FirebaseIdentityProfile {
  uid: string;
  email: string;
  email_verified: boolean;
  name?: string;
  picture?: string;
}

const PAIRING_ID_RE = /^[0-9a-f]{32}$/;
export function normalizePairingId(value: string | null | undefined): string | null {
  return typeof value === 'string' && PAIRING_ID_RE.test(value) ? value : null;
}

function identityFileFor(pairingId: string | null): string {
  return pairingId ? path.join(DATA_DIR, `google-identity-${pairingId}.json`) : IDENTITY_FILE;
}

function isGoogleIdentity(value: unknown): value is GoogleIdentity {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.uid === 'string' && !!v.uid &&
    typeof v.email === 'string' && !!v.email &&
    (v.role === 'admin' || v.role === 'user' || v.role === undefined) &&
    typeof v.verifiedAtMs === 'number'
  );
}

function withRole(identity: GoogleIdentity): GoogleIdentity {
  // The role is always derived from the email AND its verified flag
  // (R2-P2-S06-H1) — a stored record predating roles, one with a
  // stale role, or one carrying an unverified admin email is
  // corrected on read, never trusted as written.
  return { ...identity, role: roleForEmail(identity.email, identity.email_verified), verifiedAt: identity.verifiedAtMs };
}

/** Unlink a file, distinguishing "already gone" (ENOENT — success)
 * from a real failure (R2-P2-S06-M5: a swallowed unlink failure left
 * a stale file copy that resurrected the identity/token after a
 * reported-successful disconnect, once the cloud copy was gone).
 * Returns true when the file is gone afterwards. */
export async function unlinkIfExists(filePath: string): Promise<boolean> {
  try {
    await fs.unlink(filePath);
    return true;
  } catch (err) {
    if ((err as { code?: unknown })?.code === 'ENOENT') return true;
    console.error('[google-signin] Failed to remove a stored identity file:', err);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Cloud handle (same pattern as githubAuth.ts / durableMemory.ts)
// ---------------------------------------------------------------------------
interface CloudHandle {
  db: Firestore;
  uid: string;
}

let cloudOverride: CloudHandle | null = null;
export function setCloudHandleForTests(handle: CloudHandle | null): void {
  cloudOverride = handle;
  // Swapping the backing store must not serve identities cached from
  // the previous store (tests seed a fresh fake per check).
  invalidateGoogleIdentityCache();
}

function getCloudHandle(): CloudHandle | null {
  if (cloudOverride) return cloudOverride;
  const db = getFirestoreDb();
  const uid = getCloudUid();
  if (!db || !uid) return null;
  return { db, uid };
}

/** The Firestore doc id of the pre-pairing legacy identity slot. The
 * legacy doc is read ONLY by readLegacyIdentity (the adopt-first
 * migration path) — never by the general identity read. */
const LEGACY_DOC_ID = 'legacy';

/** Firestore doc ref for one identity slot. The caller names the doc
 * id explicitly — a pairing id, or LEGACY_DOC_ID for the migration
 * read. There is deliberately NO null → 'legacy' fallback here: the
 * old `pairingId ?? 'legacy'` let any null-pairing read inherit the
 * legacy identity (Fix 5, 2026-12-06). Mirrors githubAuth
 * tokenDocRef. The nexus_users/{uid} doc itself is never written. */
function identityDocRef(db: Firestore, uid: string, docId: string) {
  return db
    .collection('nexus_users')
    .doc(uid)
    .collection('googleIdentities')
    .doc(docId);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function readIdentityFromFirestore(docId: string): Promise<GoogleIdentity | null> {
  const handle = getCloudHandle();
  if (!handle) return null;
  // HIGH #1 (2026-12-06): a transient Firestore read failure used to
  // return null — "signed out" — so the turn ran without the caller's
  // pool ("no API key added") while the Keys page still showed it live.
  // Retry the read (exponential backoff ~150ms, then ~300ms); only a
  // missing doc or an invalid shape reads as absent. A failure after
  // retries throws a coded error so callers surface an honest 500
  // instead of a silent signed-out. Fix 3 (2026-12-06): each attempt
  // races its .get() against a rejecting 2500 ms timeout
  // (getWithReadTimeout, shared with userKeyPools.ts readPool) — a
  // hung read counts as a failed attempt and retries, instead of
  // blocking the loop forever.
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const snap = await getWithReadTimeout(identityDocRef(handle.db, handle.uid, docId).get());
      if (!snap.exists) return null;
      const data: unknown = snap.data();
      if (!isGoogleIdentity(data)) return null;
      return withRole(data);
    } catch (err) {
      lastErr = err;
      if (attempt < 2) await sleep(150 * 2 ** attempt);
    }
  }
  console.error('[google-signin] Failed to read Google identity from Firestore after 3 attempts:', lastErr);
  throw googleIdentityReadError();
}

/** Coded error for a Firestore identity read that failed after retries.
 * Shared contract with the pool-read half (slice A): a transient read
 * failure throws this; not-found returns null. Callers map the code to
 * an honest 500 — never to a silent null / 403. */
export const GOOGLE_IDENTITY_READ_FAILED = 'GOOGLE_IDENTITY_READ_FAILED';

export function googleIdentityReadError(): Error {
  const e = new Error('Failed to read Google identity — please try again.');
  (e as unknown as { code: string }).code = GOOGLE_IDENTITY_READ_FAILED;
  return e;
}

/** True when the error is a failed Firestore identity read after
 * retries (see googleIdentityReadError). Routes use this to tell a
 * transient read failure ("could not verify sign-in — try again")
 * apart from a genuinely signed-out caller. */
export function isGoogleIdentityReadError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === GOOGLE_IDENTITY_READ_FAILED
  );
}

async function writeIdentityToFirestore(identity: GoogleIdentity, docId: string): Promise<void> {
  const handle = getCloudHandle();
  if (!handle) throw new Error('Cloud storage is not configured.');
  // L5: the write used to be a bare .set() with no timeout — a hung
  // Firestore stalled the sign-in request indefinitely. Race it
  // through getWithReadTimeout like the reads (a timeout rejects, and
  // persistIdentity turns that into the clean retryable persist error).
  await getWithReadTimeout(identityDocRef(handle.db, handle.uid, docId).set({
    uid: identity.uid,
    email: identity.email,
    ...(identity.name ? { name: identity.name } : {}),
    ...(identity.picture ? { picture: identity.picture } : {}),
    ...(identity.email_verified !== undefined ? { email_verified: identity.email_verified } : {}),
    role: identity.role,
    verifiedAtMs: identity.verifiedAtMs,
    // schemaVersion 2: the Firebase-Auth shape (uid). Version 1 was
    // the GIS shape (sub) — a v1 doc fails isGoogleIdentity (no uid)
    // and reads as absent, so a stale GIS record can never be mistaken
    // for a Firebase identity.
    schemaVersion: 2,
    updatedAtMs: Date.now(),
  }));
}

async function deleteIdentityFromFirestore(docId: string): Promise<boolean> {
  const handle = getCloudHandle();
  if (!handle) return true;
  try {
    // L5: same bound as the write — a hung .delete() used to stall
    // disconnect indefinitely; a timeout reads as a failed delete.
    await getWithReadTimeout(identityDocRef(handle.db, handle.uid, docId).delete());
    return true;
  } catch (err) {
    console.error('[google-signin] Failed to delete Google identity from Firestore:', err);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Store / read / delete (Firestore first, local file fallback)
// ---------------------------------------------------------------------------

/** True when running on a deployed host, where data/ is wiped on every
 * redeploy — so a file-only identity cannot survive. Render sets
 * RENDER_EXTERNAL_URL on every service (server.ts already reads it at
 * boot); NODE_ENV=production is the server's own production gate
 * (server.ts D11 fail-loud block). Local dev and the test suite set
 * neither, so the file fallback stays available there. Both signals
 * are read from code that already uses them — no new signal invented. */
/** Exported for the local-session gate (R2-P2-S06-H2): the
 * unauthenticated local bootstrap must refuse a deployed host.
 * R2-P3-S06-L1: APP_URL / SITE_URL / PUBLIC_URL are public-deployment
 * signals elsewhere in the codebase (OAuth callback URL, browser-
 * worker self-hosts) — a public non-Render host setting only APP_URL
 * used to reopen the local-session owner claim. A non-localhost
 * value of any of them counts as deployed; localhost/loopback
 * values keep the Termux/dev flow working. */
export function isDeployedEnvironment(): boolean {
  if (Boolean((process.env.RENDER_EXTERNAL_URL || '').trim()) || process.env.NODE_ENV === 'production') return true;
  for (const name of ['APP_URL', 'SITE_URL', 'PUBLIC_URL'] as const) {
    const raw = (process.env[name] || '').trim();
    if (!raw) continue;
    let hostname = '';
    try {
      hostname = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase();
    } catch { /* unparseable — treated as deployed below */ }
    if (hostname === 'localhost' || hostname === '::1' || hostname.startsWith('127.') || hostname.endsWith('.local')) continue;
    return true;
  }
  return false;
}

async function persistIdentity(identity: GoogleIdentity, pairingId?: string | null): Promise<GoogleIdentity> {
  // R2-P2-S06-L2: a non-null id that fails validation must never
  // fall through to the legacy slot (only an explicit null pairing
  // is the legacy slot).
  if (pairingId && !normalizePairingId(pairingId)) {
    throw new Error('Invalid pairing id — refusing to store the Google identity in the legacy slot.');
  }
  const pairing = normalizePairingId(pairingId ?? null);
  if (pairing) identityCache.delete(pairing);
  const stored = withRole(identity);
  if (getCloudHandle()) {
    try {
      // A null pairing writes the legacy slot — stated explicitly at
      // this call site now that identityDocRef takes a plain doc id
      // (Fix 5). Only the READ path is closed to null; the store path
      // is unchanged, and no live caller stores with a null pairing
      // (the sign-in route mints one first).
      await writeIdentityToFirestore(stored, pairing ?? LEGACY_DOC_ID);
      // R2-P2-S06-M5 + R2-P3-S06-L8: a stale local file that cannot
      // be removed would resurrect this identity after a later
      // cloud delete — but the cloud identity is already live, so
      // reporting failure left the browser signed in at the
      // identity layer while the UI said sign-in failed and the
      // pairing was never registered. Mirror githubAuth.ts: return
      // the stored identity WITH a warning instead of throwing.
      if (!(await unlinkIfExists(identityFileFor(pairing)))) {
        console.error('[google-signin] Identity saved to cloud storage, but a stale local identity copy could not be removed.');
        return { ...stored, warning: 'Signed in and saved to cloud storage, but a stale local sign-in copy could not be removed — disconnect may need a retry.' };
      }
      return stored;
    } catch (err) {
      // FAIL LOUD (2026-12-06): a Firestore write failure used to
      // fall back silently to the ephemeral data/ file — on Render
      // Free data/ is wiped on every redeploy, so the identity died
      // at the next deploy and the next turn/test saw a signed-out
      // caller ("no API key added" / Test 403) while the Keys page
      // still showed the pool live. A sign-in whose identity cannot
      // be persisted must fail loudly instead of succeeding with an
      // identity that cannot survive a restart. The raw error is
      // logged server-side only; the caller gets a clean retryable
      // message (no credential or store detail leaves the server).
      console.error('[google-signin] Failed to persist Google identity to Firestore; refusing file-only fallback:', err);
      throw new Error('Could not save your Google sign-in — please try again.');
    }
  }
  // No cloud store configured. On a deployed host the file fallback is
  // a trap, not a store: data/ is wiped on every Render redeploy, so a
  // file-only identity dies at the next deploy and the next turn/test
  // sees a signed-out caller ("no API key added") while the Keys page
  // still shows the pool live. MEDIUM #4 (2026-12-06): fail loud with
  // the same clean retryable error as the Firestore-write failure.
  // Local dev / tests (neither deployed signal set) keep the file
  // fallback — test-google-signin.ts relies on it with no cloud handle.
  if (isDeployedEnvironment()) {
    console.error('[google-signin] No cloud store configured on a deployed host — refusing file-only identity (data/ is wiped on redeploy).');
    throw new Error('Could not save your Google sign-in — please try again.');
  }
  console.warn('[google-signin] No cloud store configured — identity is file-only and will not survive a redeploy.');
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(identityFileFor(pairing), JSON.stringify(stored, null, 2), { mode: 0o600 });
  return stored;
}

/** Read one identity record (Firestore doc, then the local file
 * fallback) and run it through the freshness gate. Shared by the
 * pairing-slot read and the migration-only legacy read — the doc id
 * and file are chosen by the caller, never defaulted here. */
async function readIdentityRecord(docId: string, filePath: string): Promise<GoogleIdentity | null> {
  // A failed Firestore read THROWS (coded GOOGLE_IDENTITY_READ_FAILED)
  // out of here — it is not "absent", so it must never fall through to
  // the local file below. Only a null cloud read (no handle, missing
  // doc, invalid shape) reaches the file fallback. A loaded identity
  // still passes through the freshness check below (TTL + Admin SDK
  // revalidation) and may read as absent — see revalidateStoredIdentity.
  const cloud = await readIdentityFromFirestore(docId);
  if (cloud) return revalidateStoredIdentity(cloud);
  try {
    const raw = await fs.readFile(filePath, 'utf-8');
    const parsed: unknown = JSON.parse(raw);
    if (!isGoogleIdentity(parsed)) return null;
    return revalidateStoredIdentity(withRole(parsed));
  } catch {
    return null;
  }
}

// A28-H4: short-TTL identity cache so the cheap front door does
// not pay Firestore + Admin getUser per request. 15s positive,
// 5s negative; invalidated on persist/disconnect.
const identityCache = new Map<string, { value: GoogleIdentity | null; expiresAt: number }>();
export function invalidateGoogleIdentityCache(pairingId?: string | null): void {
  const pairing = normalizePairingId(pairingId ?? null);
  if (pairing) identityCache.delete(pairing);
  else identityCache.clear();
}

async function readStoredIdentity(pairingId?: string | null): Promise<GoogleIdentity | null> {
  const pairing = normalizePairingId(pairingId ?? null);
  // Fix 5 (2026-12-06, structural legacy closure): a null pairing
  // reads as SIGNED OUT — it never falls through to the legacy slot.
  // The old path resolved the doc as `pairingId ?? 'legacy'`, so any
  // future caller that forgot its own null guard inherited the
  // owner's legacy identity. The guard now lives here, in the single
  // read function every identity consumer funnels through, so the
  // class of hole cannot be reopened by a future caller. The legacy
  // slot is readable only via readLegacyIdentity (migration path
  // only, below).
  if (!pairing) return null;
  const cached = identityCache.get(pairing);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const value = await readIdentityRecord(pairing, identityFileFor(pairing));
  if (identityCache.size >= 1000) identityCache.delete(identityCache.keys().next().value as string);
  identityCache.set(pairing, { value, expiresAt: Date.now() + (value ? 15_000 : 5_000) });
  return value;
}

/** The legacy-slot identity, for the adopt-first migration path ONLY
 * (adoptLegacyIdentityForPairing + readRawLegacyIdentity's
 * classification) and the migration tests. This is the ONLY read of
 * the legacy slot left in the server: no turn, route, pool or
 * connection probe ever calls it, so a cookie-less caller can never
 * inherit the legacy identity through it. The returned identity still
 * passes the TTL + Admin SDK freshness gate, exactly like a pairing
 * read. Exported (not module-private) only so the migration tests can
 * observe the legacy slot now that getGoogleIdentity(null) is
 * structurally null. */
export async function readLegacyIdentity(): Promise<GoogleIdentity | null> {
  return readIdentityRecord(LEGACY_DOC_ID, identityFileFor(null));
}

// ---------------------------------------------------------------------------
// Stored-identity freshness — TTL + Admin SDK revalidation (F2c, 2026-12-06)
// ---------------------------------------------------------------------------

/** How long a stored identity stays usable after its sign-in was
 * verified: 30 days.
 *
 * Evidence for a TTL (the audit's "the stored identity never expires —
 * verifiedAtMs is never revalidated anywhere in server/"): the stored
 * record is the SOLE credential for every path without a live token —
 * resumed/job turns (apiOrchestrator.ts resolveTurnGoogleSub step 3,
 * after the live token and the queue-time job googleSub), the Keys page
 * and router status (server.ts googleSubForRequest), the test-key gate
 * (server.ts:2437) and the connection probe — and the live-token path
 * itself falls back to the slot when token verification fails
 * (resolveTurnGoogleSub step 1 catch), so the token path does NOT
 * revalidate on every turn. Client sign-out deletes the record
 * (useGoogleAuth.ts signOut → POST /api/google/disconnect), but a slot
 * that is never disconnected, or an account later deleted/disabled in
 * Firebase Auth, would otherwise spend that uid's key pool forever.
 *
 * 30 days is conservative, not constant re-sign-in: the identity is
 * refreshed only by an explicit sign-in (the client POSTs
 * /api/google/signin only from the sign-in popup — a returning user
 * whose Firebase session restores from IndexedDB never re-stores it),
 * and a live chat turn with a fresh Bearer token bypasses the stored
 * identity entirely, so an active user is interrupted at most once a
 * month, only on the slot-based paths, by a Google popup that takes
 * seconds. Expiry yields null ("signed out — please sign in again"),
 * never another user's identity. */
export const GOOGLE_IDENTITY_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** True when the stored identity is past its TTL — verified more than
 * GOOGLE_IDENTITY_TTL_MS ago. A missing/non-finite verification time
 * is not a trustworthy session, so it reads as expired (fail closed).
 * A timestamp beyond a small future skew also reads as expired
 * (R2-P2-S06-L10). */
/** Clock-skew allowance for a verifiedAtMs slightly in the future. */
export const GOOGLE_IDENTITY_FUTURE_SKEW_MS = 5 * 60 * 1000;

export function isGoogleIdentityExpired(identity: GoogleIdentity, nowMs: number = Date.now()): boolean {
  if (!Number.isFinite(identity.verifiedAtMs)) return true;
  // R2-P2-S06-L10: a verifiedAtMs far in the future (clock skew or a
  // tampered record) used to read fresh forever — the negative age
  // never exceeded the TTL. Beyond a small skew it is not a
  // trustworthy session and reads as expired.
  if (identity.verifiedAtMs - nowMs > GOOGLE_IDENTITY_FUTURE_SKEW_MS) return true;
  return nowMs - identity.verifiedAtMs > GOOGLE_IDENTITY_TTL_MS;
}

/** Freshness gate for a loaded stored identity: TTL, then a live
 * Admin SDK revalidation where it is cheap and safe. Returns the
 * identity to use for this read, or null when it must read as absent
 * (signed out). Reads stay side-effect-free — nothing is written or
 * deleted here; a fresh sign-in overwrites a stale record. */
async function revalidateStoredIdentity(identity: GoogleIdentity): Promise<GoogleIdentity | null> {
  // TTL first: cheap, no network. No log identifiers — the message
  // names no uid, email or pairing id.
  if (isGoogleIdentityExpired(identity)) {
    console.warn('[google-signin] Stored Google identity expired (verified over 30 days ago) — treating as signed out; please sign in again.');
    return null;
  }
  // Live revalidation via the Admin SDK: one auth.getUser(uid) per
  // stored-identity read. Reads are low-frequency and user-initiated —
  // one per turn fallback / Keys-page call / connection probe, never a
  // loop — so the extra lookup is cheap, and it runs only when the SDK
  // is available. When it is unavailable (local dev / tests) the check
  // is skipped; the TTL above still bounds the record.
  const auth = getAdminAuth();
  if (!auth) return identity;
  try {
    // R2-P1-S06-M3: the bare getUser() used to stall this read forever
    // when the Auth backend hung — every stored-identity consumer (turn
    // fallback, Keys page, connection probe) funnels through here. Race
    // it through getWithReadTimeout like the Firestore reads; a timeout
    // lands in the transient branch below and fails OPEN on the stored
    // identity, exactly like any other Auth failure.
    const user = await getWithReadTimeout(auth.getUser(identity.uid));
    if (user.disabled) {
      console.warn('[google-signin] Stored Google identity belongs to a disabled Firebase account — treating as signed out.');
      return null;
    }
    // R2-P2-S06-L10: a session revoked after this identity was
    // verified (password change / refresh-token revocation sets
    // tokensValidAfterTime) must not keep spending the pool for the
    // rest of the 30-day TTL.
    const validAfterMs = user.tokensValidAfterTime ? Date.parse(user.tokensValidAfterTime) : NaN;
    if (Number.isFinite(validAfterMs) && validAfterMs > identity.verifiedAtMs) {
      console.warn('[google-signin] Stored Google identity predates a session revocation — treating as signed out.');
      return null;
    }
    // R2-P2-S06-H1: the live email AND its verified flag always win,
    // even when the address is unchanged — the old code returned the
    // stored record untouched then, so an unverified admin email
    // kept its stored admin role, and an account whose email was
    // removed kept the stored admin email indefinitely. No email on
    // the live account reads as signed out. No write-back here —
    // the next sign-in persists the fresh values.
    if (typeof user.email !== 'string' || !user.email) {
      console.warn('[google-signin] Stored Google identity account no longer has an email — treating as signed out.');
      return null;
    }
    return withRole({ ...identity, email: user.email, email_verified: user.emailVerified });
  } catch (err) {
    // The account no longer exists: the stored identity is for a
    // deleted account and must not spend that uid's pool.
    if ((err as { code?: unknown })?.code === 'auth/user-not-found') {
      console.warn('[google-signin] Stored Google identity belongs to a deleted Firebase account — treating as signed out.');
      return null;
    }
    // Any other Admin SDK failure is transient (network / Auth outage):
    // fail OPEN on the stored identity — a flaky Auth backend must not
    // sign the user out mid-turn. The TTL above still bounds the
    // record, and the failure is logged server-side only.
    console.warn('[google-signin] Firebase account revalidation failed; using the stored identity:', err);
    return identity;
  }
}

/** Freshness gate for a CHECKPOINTED uid (Fix 4 / F5a, 2026-12-06):
 * the SAME two checks revalidateStoredIdentity applies to a stored
 * identity — the 30-day GOOGLE_IDENTITY_TTL_MS, then a live Admin
 * SDK getUser check — applied to a bare uid plus the time it was
 * verified. A checkpoint stores only the uid string (no
 * verifiedAtMs), so the caller passes the checkpoint's updatedAt
 * (falling back to startedAt) as the verification-time proxy: the
 * checkpoint was written at turn start, so its timestamp is when
 * the uid was verified. Returns the uid when it may still be
 * trusted, or null when it must not be run as: expired, disabled,
 * or deleted (auth/user-not-found). Any OTHER Admin SDK failure is
 * transient (network / Auth outage) and fails OPEN — the TTL above
 * still bounds the uid — exactly like revalidateStoredIdentity.
 * When the Admin SDK is unavailable (local dev / tests) the live
 * check is skipped; the TTL still bounds the uid. No identifier is
 * ever logged. */
export async function revalidateCheckpointUid(
  uid: string,
  verifiedAtMs: number,
  nowMs: number = Date.now(),
): Promise<string | null> {
  // TTL first: cheap, no network. A missing/non-finite verification
  // time is not a trustworthy session, so it reads as expired (fail
  // closed) — the same rule as isGoogleIdentityExpired.
  if (!Number.isFinite(verifiedAtMs) || verifiedAtMs - nowMs > GOOGLE_IDENTITY_FUTURE_SKEW_MS || nowMs - verifiedAtMs > GOOGLE_IDENTITY_TTL_MS) {
    console.warn('[google-signin] Checkpointed Google uid expired (verified over 30 days ago) — not trusting it for resume; please sign in again.');
    return null;
  }
  // Live revalidation via the Admin SDK: one auth.getUser(uid) per
  // resume. Resumes are low-frequency (one per boot), so the extra
  // lookup is cheap, and it runs only when the SDK is available.
  // When it is unavailable (local dev / tests) the check is skipped;
  // the TTL above still bounds the uid.
  const auth = getAdminAuth();
  if (!auth) return uid;
  try {
    // R2-P1-S06-L1: same unbounded getUser as M3, on the resume path —
    // race it through getWithReadTimeout; a timeout fails OPEN on the
    // checkpointed uid via the transient branch below.
    const user = await getWithReadTimeout(auth.getUser(uid));
    if (user.disabled) {
      console.warn('[google-signin] Checkpointed Google uid belongs to a disabled Firebase account — not trusting it for resume.');
      return null;
    }
    // R2-P2-S06-L10: same session-revocation check as the stored
    // identity — a checkpoint verified before tokensValidAfterTime
    // must not resume as that uid.
    const validAfterMs = user.tokensValidAfterTime ? Date.parse(user.tokensValidAfterTime) : NaN;
    if (Number.isFinite(validAfterMs) && validAfterMs > verifiedAtMs) {
      console.warn('[google-signin] Checkpointed Google uid predates a session revocation — not trusting it for resume.');
      return null;
    }
    return uid;
  } catch (err) {
    // The account no longer exists: the checkpointed uid is for a
    // deleted account and must not spend that uid's pool.
    if ((err as { code?: unknown })?.code === 'auth/user-not-found') {
      console.warn('[google-signin] Checkpointed Google uid belongs to a deleted Firebase account — not trusting it for resume.');
      return null;
    }
    // Any other Admin SDK failure is transient (network / Auth
    // outage): fail OPEN on the checkpointed uid — a flaky Auth
    // backend must not strand a resume. The TTL above still bounds
    // the uid, and the failure is logged server-side only.
    console.warn('[google-signin] Firebase account revalidation failed; using the checkpointed uid:', err);
    return uid;
  }
}

/** Store a verified Firebase profile for this pairing slot (with its
 * admin-derived role). The profile comes only from
 * verifyFirebaseIdToken — never from the client body directly. */
export async function storeFirebaseIdentity(
  pairingId: string | null | undefined,
  profile: FirebaseIdentityProfile,
): Promise<GoogleIdentity> {
  const identity: GoogleIdentity = {
    uid: profile.uid,
    email: profile.email,
    ...(profile.name ? { name: profile.name } : {}),
    ...(profile.picture ? { picture: profile.picture } : {}),
    ...(profile.email_verified !== undefined ? { email_verified: profile.email_verified } : {}),
    role: roleForEmail(profile.email, profile.email_verified),
    verifiedAtMs: Date.now(),
  };
  return persistIdentity(identity, pairingId ?? null);
}

/** Boundary for the key-pool code: the verified identity for this
 * browser's pairing slot, or null when signed out. The identity
 * carries the Firebase `uid` (NOT the Google `sub`). Fix 5
 * (2026-12-06): a null pairing is structurally null here — the
 * legacy slot is never read — so callers need no null guard of
 * their own, though the existing ones stay as defence in depth. */
export async function getGoogleIdentity(pairingId?: string | null): Promise<GoogleIdentity | null> {
  return readStoredIdentity(pairingId ?? null);
}

/** The verified Firebase `uid` for this browser's pairing slot, or
 * null when signed out. Pool helpers take the uid only from here —
 * never from the client body/query. Same Fix 5 treatment as
 * getGoogleIdentity: a null pairing is structurally null (this
 * function had no live callers at the fix, but it shares the read
 * path, so it gets the same closure rather than a second chance at
 * the hole). */
export async function googleUidForPairing(pairingId?: string | null): Promise<string | null> {
  const identity = await readStoredIdentity(pairingId ?? null);
  return identity ? identity.uid : null;
}

// ---------------------------------------------------------------------------
// Legacy → pairing migration (F9, 2026-12-06)
// ---------------------------------------------------------------------------

export type LegacyAdoptionReason =
  | 'adopted'
  | 'no-pairing'
  | 'pairing-already-has-identity'
  | 'no-legacy-identity'
  | 'legacy-invalid'
  | 'email-mismatch'
  | 'uid-mismatch';

export interface LegacyIdentityAdoption {
  adopted: boolean;
  reason: LegacyAdoptionReason;
  /** The identity now stored in the pairing slot when adopted, or the
   * pre-existing pairing identity when the slot already had one. */
  identity?: GoogleIdentity;
}

/**
 * Adopt the legacy-slot identity into a pairing slot (F9 legacy→
 * pairing migration). The legacy slot is where sign-ins stored their
 * identity before 3d35065 started minting a pairing at sign-in
 * (Firestore `googleIdentities/legacy`, or the local
 * `data/google-identity.json` file); a browser that signed in before
 * the mint has an identity ONLY there, so its pairing slot reads
 * signed-out until the identity is adopted — or until the next fresh
 * sign-in.
 *
 * Safety rules (all enforced here, not left to callers):
 * - The pairing slot is NEVER overwritten: when it already holds an
 *   identity, adoption is a no-op and that identity is returned.
 * - The legacy record is only adopted when it passes isGoogleIdentity
 *   (readLegacyIdentity enforces this — a v1 GIS record or any other
 *   invalid shape reads as absent) and its role is re-derived from
 *   the email via withRole/isAdmin on read, never trusted as stored.
 * - The legacy identity is NEVER adopted for a different user: its
 *   email (case-insensitive) AND its uid must both match the
 *   just-verified profile. The uid check covers the recreated-account
 *   edge (same email, new Firebase uid after account deletion) —
 *   adopting the old uid would point the slot at a dead account's
 *   key pool. Callers pass only a server-verified profile (from
 *   verifyFirebaseIdToken), never anything client-supplied.
 * - The legacy record is NOT deleted here. Deletion is a separate
 *   decision (after the pairing slot is proven live); until then the
 *   legacy slot stays as the fallback it already is. Fix 5
 *   (2026-12-06) DECISION: still not deleted, deliberately. The
 *   legacy doc is the adoption source for EVERY not-yet-adopted
 *   pairing/browser of the same user — deleting it after one pairing
 *   adopts would strand the user's other browsers, which would then
 *   have no legacy identity left to adopt and no pairing identity
 *   until their next fresh sign-in. And since Fix 5 closed the
 *   general read path, the leftover doc is inert: nothing but the
 *   migration path can read it, and that path adopts it only for a
 *   matching verified profile. Copy-not-move stays the safe shape
 *   until the migration is proven live for all slots, at which point
 *   deletion can be decided on its own.
 *
 * Throws the coded GOOGLE_IDENTITY_READ_FAILED error when a Firestore
 * identity read fails persistently (callers treat that as "try again",
 * never as "signed out"), and throws the clean persist error when the
 * pairing-slot write cannot be saved. Callers that run adoption as a
 * best-effort migration step (sign-in, chat, jobs) catch and continue
 * — the verified store / token path remains authoritative there.
 */

/**
 * Raw legacy-slot read for migration classification only: the stored
 * value as-is (no isGoogleIdentity gate, no TTL), or null when nothing
 * is stored. Lets adoption tell an invalid-shape legacy record
 * ('legacy-invalid': v1 GIS shape, missing uid/email) apart from an
 * absent one ('no-legacy-identity') — the typed read returns null for
 * both. Mirrors readIdentityRecord's source order (Firestore doc,
 * then the local file). A persistent Firestore failure propagates
 * (the typed read above would already have thrown for it).
 */
async function readRawLegacyIdentity(): Promise<unknown> {
  const handle = getCloudHandle();
  if (handle) {
    // L5: the raw legacy read is awaited on the sign-in path (via
    // adoptLegacyIdentityForPairing) — a bare .get() with no timeout
    // stalled sign-in indefinitely when Firestore hung. Race it like
    // the typed reads; a timeout propagates like the typed read's
    // persistent failure (the sign-in route treats adoption as
    // best-effort and continues with the fresh verified store).
    const snap = await getWithReadTimeout(identityDocRef(handle.db, handle.uid, LEGACY_DOC_ID).get());
    if (snap.exists) return snap.data();
  }
  try {
    const raw = await fs.readFile(identityFileFor(null), 'utf-8');
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}
export async function adoptLegacyIdentityForPairing(
  pairingId: string | null | undefined,
  verified: { uid: string; email: string; email_verified?: boolean },
): Promise<LegacyIdentityAdoption> {
  const pairing = normalizePairingId(pairingId ?? null);
  if (!pairing) return { adopted: false, reason: 'no-pairing' };
  const existing = await readStoredIdentity(pairing);
  if (existing) return { adopted: false, reason: 'pairing-already-has-identity', identity: existing };
  const legacy = await readLegacyIdentity();
  if (!legacy) {
    // The typed read returns null for both "no legacy record" and "a
    // legacy record that fails isGoogleIdentity" — classify with a raw
    // read so callers (and the migration test) can tell them apart.
    const rawLegacy = await readRawLegacyIdentity();
    if (rawLegacy !== null && !isGoogleIdentity(rawLegacy)) {
      return { adopted: false, reason: 'legacy-invalid' };
    }
    return { adopted: false, reason: 'no-legacy-identity' };
  }
  const emailsMatch =
    legacy.email.trim().toLowerCase() === (verified.email || '').trim().toLowerCase();
  if (!emailsMatch) return { adopted: false, reason: 'email-mismatch' };
  if (legacy.uid !== verified.uid) return { adopted: false, reason: 'uid-mismatch' };
  // R2-P2-S06-L10/H1: the caller holds a just-verified profile, so
  // the adopted copy is stamped fresh (it used to keep the legacy
  // verifiedAtMs and could age out days after a fresh verification)
  // and carries the verified flag the role derivation requires.
  const stored = await persistIdentity(
    { ...legacy, verifiedAtMs: Date.now(), email_verified: verified.email_verified ?? legacy.email_verified },
    pairing,
  );
  return { adopted: true, reason: 'adopted', identity: stored };
}

/**
 * Test-facing alias for adoptLegacyIdentityForPairing, with the reason
 * names the migration test pins ('pairing-identity-exists',
 * 'legacy-invalid', 'email-mismatch', 'no-legacy-identity') and a
 * null identity (never undefined) on refusal. Same safety rules as
 * adoptLegacyIdentityForPairing — this only renames the outcome.
 */
export async function adoptLegacyIdentity(
  pairingId: string,
  profile: FirebaseIdentityProfile,
): Promise<{
  adopted: boolean;
  reason?: 'no-pairing' | 'no-legacy-identity' | 'pairing-identity-exists' | 'legacy-invalid' | 'email-mismatch';
  identity: GoogleIdentity | null;
}> {
  const result = await adoptLegacyIdentityForPairing(pairingId, { uid: profile.uid, email: profile.email, email_verified: profile.email_verified });
  if (result.adopted) return { adopted: true, identity: result.identity ?? null };
  let reason: 'no-pairing' | 'no-legacy-identity' | 'pairing-identity-exists' | 'legacy-invalid' | 'email-mismatch';
  switch (result.reason) {
    case 'no-pairing':
      // L8: the alias used to fall through to the default and report
      // 'no-legacy-identity' for an empty/invalid pairing id — the
      // real reason is that there is no pairing at all.
      reason = 'no-pairing';
      break;
    case 'pairing-already-has-identity':
      reason = 'pairing-identity-exists';
      break;
    case 'uid-mismatch':
      reason = 'email-mismatch';
      break;
    case 'legacy-invalid':
      reason = 'legacy-invalid';
      break;
    case 'email-mismatch':
      reason = 'email-mismatch';
      break;
    default:
      reason = 'no-legacy-identity';
      break;
  }
  return { adopted: false, reason, identity: result.identity ?? null };
}

async function deleteStoredIdentity(pairingId?: string | null): Promise<boolean> {
  const pairing = normalizePairingId(pairingId ?? null);
  // Explicit legacy doc id at the call site (Fix 5 — same shape as
  // the persist path). In practice pairing is never null here:
  // disconnectFirebaseIdentity refuses a null pairing first.
  const cloudOk = await deleteIdentityFromFirestore(pairing ?? LEGACY_DOC_ID);
  if (!cloudOk) return false;
  // R2-P2-S06-M5: only ENOENT is "already gone" — any other unlink
  // failure leaves a stale file that resurrects the identity on the
  // next cloud-miss read, so the delete reports failure.
  return unlinkIfExists(identityFileFor(pairing));
}

export async function getGoogleConnection(pairingId?: string | null): Promise<GoogleConnection> {
  // F2b (function-level): a caller with no pairing id must never read
  // the legacy identity — the legacy slot is not this browser's
  // identity, so a cookie-less probe reports signed out instead of
  // leaking it. The route guard (server.ts) enforces this too; the
  // function enforces it for every caller.
  if (!pairingId) return { connected: false };
  const identity = await readStoredIdentity(pairingId);
  if (!identity) return { connected: false };
  return {
    connected: true,
    uid: identity.uid,
    email: identity.email,
    ...(identity.name ? { name: identity.name } : {}),
    ...(identity.picture ? { picture: identity.picture } : {}),
    role: identity.role,
    verifiedAtMs: identity.verifiedAtMs,
  };
}

/** Disconnect: delete the stored identity record. There is no token to
 * revoke server-side for a Firebase ID-token flow (the ID token is
 * short-lived; the client signs out of Firebase Auth itself) —
 * "disconnect" is deleting the record, so the next connection probe
 * reports signed out. The user's key pool is NOT deleted (it is theirs
 * for the next sign-in). */
export async function disconnectFirebaseIdentity(pairingId?: string | null): Promise<{ success: boolean; error?: string }> {
  // F2b (function-level): a caller with no pairing id must never delete
  // the legacy identity record — disconnect touches only the caller's
  // own slot. The route guard (server.ts) 401s first; the function
  // refuses for every caller.
  if (!pairingId) {
    return { success: false, error: 'Sign in with Google first — disconnect needs a signed-in account.' };
  }
  // R2-P2-S06-L2: an invalid (non-32-hex) id used to normalise to
  // null inside deleteStoredIdentity and delete the LEGACY identity.
  if (!normalizePairingId(pairingId)) {
    return { success: false, error: 'Invalid pairing id — disconnect refused.' };
  }
  identityCache.delete(normalizePairingId(pairingId) as string);
  const deleted = await deleteStoredIdentity(pairingId);
  if (!deleted) {
    return { success: false, error: 'Could not delete the stored Google sign-in — the cloud store was unreachable and the sign-in is still stored. Try again.' };
  }
  return { success: true };
}

// ---------------------------------------------------------------------------
// Firebase ID-token verification (Admin SDK)
// ---------------------------------------------------------------------------

/** Minimal verified-token claims the override / default verifier must
 * supply. The default verifier maps the Admin SDK's DecodedIdToken
 * onto this shape. */
export interface FirebaseIdTokenClaims {
  uid: string;
  email: string;
  email_verified?: boolean;
  name?: string;
  picture?: string;
}

type IdTokenVerifier = (idToken: string) => Promise<FirebaseIdTokenClaims>;

let verifierOverride: IdTokenVerifier | null = null;
/** Test-only: replace Firebase verification with a stub (no live
 * Firebase needed). Production never sets it. */
export function setFirebaseIdTokenVerifierForTests(fn: IdTokenVerifier | null): void {
  verifierOverride = fn;
}

async function defaultVerifyIdToken(idToken: string): Promise<FirebaseIdTokenClaims> {
  const auth = getAdminAuth();
  if (!auth) {
    throw new Error('Google sign-in is not configured — Firebase Admin SDK is unavailable on the server.');
  }
  // R2-P1-S06-M2: the bare verifyIdToken() used to stall sign-in
  // forever when the Auth backend hung (or a cert fetch stalled) —
  // race it through getWithReadTimeout like the Firestore reads, and
  // rethrow a timeout as its own retryable error so the sign-in route
  // can answer 500 (not 400) for it.
  let decoded: DecodedIdToken;
  try {
    // R2-P2-S06-L10: checkRevoked — a revoked session's ID token
    // must not verify for its remaining lifetime.
    decoded = await getWithReadTimeout(auth.verifyIdToken(idToken, true));
  } catch (err) {
    if (err instanceof Error && err.message === 'Firestore read timeout') {
      throw new Error('Firebase ID token verification timed out — the Firebase Auth backend did not answer. Try signing in again.');
    }
    throw err;
  }
  return {
    uid: decoded.uid,
    email: typeof decoded.email === 'string' ? decoded.email : '',
    ...(decoded.email_verified !== undefined ? { email_verified: decoded.email_verified } : {}),
    ...(typeof decoded.name === 'string' ? { name: decoded.name } : {}),
    ...(typeof decoded.picture === 'string' ? { picture: decoded.picture } : {}),
  };
}

/**
 * Verify a Firebase ID token with the Admin SDK
 * (`admin.auth().verifyIdToken`): signature, issuer, audience (the
 * Firebase project) and expiry are all checked by the SDK — an
 * invalid, expired or wrong-audience token throws there. The explicit
 * checks below cover the stubbed verifier in tests too. Throws on any
 * failure — the route turns that into a 400/401, never a signed-in
 * session.
 *
 * - `uid` and `email` must be present — the pool key and the admin
 *   check both depend on them.
 * - R2-P1-S06-H1: an UNVERIFIED email must never sign in as admin.
 *   The server accepts any valid ID token for the project, not only
 *   Google-provider tokens, and an email/password account can be
 *   created for an admin address without verification — so a token
 *   whose email is one of the two admin addresses is rejected unless
 *   `email_verified` is true. Google-provider sign-ins always carry
 *   `email_verified: true`, so the real flow is unaffected. A
 *   non-admin unverified email still verifies (the flag rides
 *   through); only the admin grant is gated.
 */
export async function verifyFirebaseIdToken(idToken: string): Promise<FirebaseIdentityProfile> {
  if (!idToken || typeof idToken !== 'string') {
    throw new Error('No Firebase ID token was provided.');
  }
  const claims = await (verifierOverride ?? defaultVerifyIdToken)(idToken);
  if (!claims || typeof claims !== 'object') throw new Error('Firebase ID token could not be verified.');
  if (!claims.uid) throw new Error('Firebase ID token has no uid.');
  if (!claims.email) throw new Error('Firebase ID token has no email.');
  if (isAdmin(claims.email) && claims.email_verified !== true) {
    throw new Error('Firebase ID token email is not verified — an unverified email cannot sign in as an admin.');
  }
  return {
    uid: claims.uid,
    email: claims.email,
    email_verified: claims.email_verified === true,
    ...(claims.name ? { name: claims.name } : {}),
    ...(claims.picture ? { picture: claims.picture } : {}),
  };
}

// NOTE (Fix 5, 2026-12-06): the former signInWithFirebaseIdToken
// (verify + adopt-first + store) was DELETED here — it had ZERO live
// callers (only the migration tests). The live POST /api/google/signin
// route performs verify + adopt + store inline (server.ts), plus
// pairing minting and owner-claim registration the helper never did,
// so wiring the helper in would have meant a second Admin SDK
// verification per sign-in (the route must verify BEFORE minting, per
// LOW #5) and would have changed the route's observable outcome: the
// helper returns the adopted legacy copy (stale name, older
// verifiedAtMs), while the route unconditionally stores the fresh
// verified profile afterwards, so the fresh profile wins live. The
// adopt-first copy semantics live on in adoptLegacyIdentity /
// adoptLegacyIdentityForPairing (S1 in
// test-legacy-pairing-migration.ts); the sign-in seam is tested
// there via the route-faithful composition (verify → adopt → store).
