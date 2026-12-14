// Per-user provider-key pools — Firebase Auth Google sign-in
// (2026-12-06, user order "রেন্ডার থেকে কি সরাও আর গুগল সাইন ইন
// সিস্টেম করো"). This REPLACES the GIS design (aab54e2): the pools are
// now keyed by the Firebase Auth `uid` from the verified ID token —
// NOT by the Google `sub`, which is a different value for the same
// person and is no longer used anywhere.
//
// Location: one pool doc per provider, directly under the user's own
// `nexus_users/{uid}` tree (the same tree the app shares; the console
// shows exactly two root collections, `nexus_users` and
// `nexus_users_by_email`, and the live rules already make
// `nexus_users/{uid}` owner-only):
//
//   nexus_users/{uid}/keyPools/{provider}        (doc id exactly gemini / groq / openrouter)
//   nexus_users/{uid}/settings/preferences
//
// What `{uid}` is: the acting user's Firebase Auth uid in project
// nexus-ai-9df20, taken ONLY from the verified Firebase ID token
// (googleSignIn.ts verifyFirebaseIdToken / getGoogleIdentity). It is
// both the Firestore root and the per-account key — there is no
// separate shared root anymore (the GIS design keyed the root by the
// single AGENT_FIRESTORE_UID env value and the account by Google sub).
// The `nexus_users/{uid}` doc itself is NEVER written. GIS-era pool
// docs (nexus_users/{uid}/keyPools/{googleSub}/providers/{provider},
// ownerSub-stamped) are NOT read by this code — they are orphaned, not
// migrated; the user re-adds his keys via the Keys page UI (bulk
// upload), which is the agreed migration route.
//
// Rules note: the server uses the Admin SDK, which BYPASSES security
// rules entirely — per-user isolation is enforced in server code here,
// rules are only defence-in-depth. The live rules (published
// 2026-11-23, deny-all default, owner read/write under
// nexus_users/{uid}) were summarised from the console as covering
// subcollections by wildcard; the exact rules text was not captured in
// this session, so the parent must confirm the wildcard line covers a
// new `keyPools` subcollection name — if the live rules enumerate
// subcollection names instead, publish the explicit block given in the
// implementation report (console flow only, never a rules file in the
// repo). No rules change is needed for admin: the two admin emails are
// ALREADY the admins in those rules (email-based, equal power), and the
// server-side isAdmin() in googleSignIn.ts mirrors that list.
//
// Every doc carries `ownerUid`, checked on EVERY read/write; a doc
// whose ownerUid does not match the caller is treated as not-found,
// never returned. Every helper takes the `uid` only from the verified
// token (googleSignIn.ts googleUidForPairing) — never from the client
// body/query/path. A helper that took a caller-supplied uid would be a
// hole.
//
// Key values are AES-256-GCM encrypted at rest (the githubAuth.ts
// pattern). The encryption key: KEY_POOL_ENCRYPTION_KEY env (64 hex or
// base64 32 bytes) > SHA-256 derived from SERVER_AUTH_TOKEN
// (domain-separated) > machine-local data/key-pool-enc-key (0600,
// generated once). Never reuse GITHUB_TOKEN_ENCRYPTION_KEY. Decryption
// happens server-side only (call path + one detailed pass for
// masked status/dedupe); values never leave the server.
//
// Fail closed like cloud memory: when Firestore is unavailable there are
// NO keys for that user — never another user's pool, never a silent
// fallback to env keys. A transient read failure is RETRIED, then
// reported honestly as a coded KEY_POOL_READ_FAILED error — it is never
// reported as "no keys" (that lie is what the 2026-12-06 live incident
// was: the first pool read after boot failed and the turn said "no API
// key added" for a pool holding 35 keys). After the Render env keys are
// removed, a signed-out visitor has no keys at all (NO_PROVIDER_KEYS,
// intended).
// There is NO server-side env→Firestore migration: the user adds his
// keys via the Keys page UI himself (bulk upload). No key value is ever
// printed, logged, or stored outside Firestore.
import crypto from 'node:crypto';
import fs from 'fs/promises';
import path from 'path';
import type { Firestore, Transaction } from 'firebase-admin/firestore';
import { getFirestoreDb } from './durableMemory.ts';
import { isOwnerPairing } from './pairingRegistry.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const KEY_FILE = path.join(DATA_DIR, 'key-pool-enc-key');

export type UserKeyProvider = 'gemini' | 'groq' | 'openrouter';
export const USER_KEY_PROVIDERS: readonly UserKeyProvider[] = ['gemini', 'groq', 'openrouter'];

export function isUserKeyProvider(value: unknown): value is UserKeyProvider {
  return value === 'gemini' || value === 'groq' || value === 'openrouter';
}

export const MAX_KEYS_PER_PROVIDER = 50;
export const MAX_POOL_LABEL_CHARS = 40;

/** A key value's format, by provider — the same prefix recogniser the
 * Keys-tab bulk upload uses (server.ts). Prefix-only on purpose: the
 * live test-before-save is what proves a key, not the shape. */
export function isValidPoolKeyFormat(provider: UserKeyProvider, value: string): boolean {
  const v = (value || '').trim();
  if (!v) return false;
  if (provider === 'gemini') return v.startsWith('AIza') || v.startsWith('AQ.');
  if (provider === 'groq') return v.startsWith('gsk_');
  return v.startsWith('sk-or-v1-');
}

interface EncryptedValue {
  iv: string;
  tag: string;
  data: string;
}

export interface UserPoolKeyEntry {
  /** Stable id: `key-<sha256-16 of value>` — never the value. */
  id: string;
  name: string;
  encrypted: EncryptedValue;
  /** First 4 chars only, computed at write time. */
  hint: string;
  projectId?: string;
  group?: string;
  disabled?: boolean;
  addedAtMs: number;
  lastTestedAtMs?: number;
  lastTestedOk?: boolean;
}

export interface UserKeyPoolDoc {
  ownerUid: string;
  provider: UserKeyProvider;
  schemaVersion: 1;
  updatedAtMs: number;
  keys: UserPoolKeyEntry[];
}

export interface MaskedPoolKey {
  id: string;
  provider: UserKeyProvider;
  name: string;
  /** First-4 hint only — never the value, never the ciphertext. */
  hint: string;
  projectId?: string;
  group?: string;
  disabled?: boolean;
  undecryptable?: boolean;
  /** SHA-256 of value when decryptable (dedupe/duplicate checks
   * incl. disabled rows — never the value itself). */
  valueHash?: string;
  hintLast4?: string;
  addedAtMs: number;
  status: 'live' | 'disabled';
}

/** A decrypted key for the LLM call path only. Values are used to call
 * the provider and never logged, persisted, or sent to a client. */
export interface PoolKeyForCall {
  id: string;
  provider: UserKeyProvider;
  apiKey: string;
  name: string;
  projectId?: string;
  group?: string;
}

export interface UserKeyPreferences {
  ownerUid: string;
  schemaVersion: 1;
  updatedAtMs: number;
  defaultModel?: string;
  chainOverrides?: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Cloud handle (same pattern as githubAuth.ts)
// ---------------------------------------------------------------------------
interface CloudHandle {
  db: Firestore;
  /** The acting user — their Firebase Auth uid, verified from the ID
   * token. It is BOTH the nexus_users/{uid} root AND the per-account
   * key: there is no separate shared root anymore (the GIS design keyed
   * the root by AGENT_FIRESTORE_UID and the account by Google sub). */
  uid: string;
}

let cloudOverride: CloudHandle | null = null;
/** Test-only cloud override: when set, the pool reads/writes below use
 * this handle instead of the env-gated Admin SDK. Production never
 * sets it. The `uid` on the handle is the test's acting user. */
export function setUserKeyPoolsCloudHandleForTests(handle: CloudHandle | null): void {
  cloudOverride = handle;
}

function getCloudHandle(uid: string): CloudHandle | null {
  if (cloudOverride) {
    // The override is a test double for ONE acting user: it only serves
    // the uid it was created for, so a test that swaps users must swap
    // the handle too — a wrong-uid read through the override is a test
    // bug, refused here rather than silently served.
    if (cloudOverride.uid !== uid) return null;
    return cloudOverride;
  }
  const db = getFirestoreDb();
  if (!db || !uid) return null;
  return { db, uid };
}

/** True when the Firestore pool store is reachable for this user.
 * False = fail closed (no keys), never a fallback. */
export function isUserKeyPoolsAvailable(uid: string | null | undefined): boolean {
  if (!uid) return false;
  return getCloudHandle(uid) !== null;
}

/** True when the per-login Firestore pool store is configured — the Admin
 * SDK is initialised (or a test cloud handle is set) — i.e. users CAN
 * hold pool keys. This is a STORE-level fact, not a per-user one: the
 * model catalog seeder has no acting user, so it cannot ask "does THIS
 * user have keys", and it must never read key material to answer a
 * catalog question. False = fail closed (no seeding), never a fallback.
 *
 * CONFIG-PRESENCE ONLY — it does NOT prove Firestore is reachable.
 * A live read can still fail after boot (first-read transient); see
 * probeKeyPoolStore() for the real reachability check. */
export function isPoolStoreAvailable(): boolean {
  if (cloudOverride) return true;
  return getFirestoreDb() !== null;
}

/** Code carried by a pool-read failure after retries (see readPool).
 * A read failure is NOT an empty pool: callers must never report it as
 * "no keys" — they either propagate it (per-turn paths) or degrade
 * explicitly (listing paths). The message carries no key material. */
export const KEY_POOL_READ_FAILED_CODE = 'KEY_POOL_READ_FAILED';

export function isKeyPoolReadFailed(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { code?: unknown }).code === KEY_POOL_READ_FAILED_CODE;
}

function keyPoolReadFailedError(): Error {
  const e = new Error('Failed to read key pool — please try again.');
  (e as { code?: string }).code = KEY_POOL_READ_FAILED_CODE;
  return e;
}

/** R2-P1-S05-M1: code carried when a pool doc EXISTS but fails
 * validation (or belongs to another owner). That is NOT an empty pool:
 * the old code built a fresh `{ keys: [] }` doc over it and the next
 * write silently destroyed every stored key (up to 50 per provider).
 * Callers must surface this honestly — never as "no keys", never by
 * overwriting. Recovery is deleting the corrupt doc (Firebase console)
 * and re-adding the keys; there is no in-app reset. */
export const KEY_POOL_DOC_INVALID_CODE = 'KEY_POOL_DOC_INVALID';

export function isKeyPoolDocInvalid(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { code?: unknown }).code === KEY_POOL_DOC_INVALID_CODE;
}

function keyPoolDocInvalidError(): Error {
  const e = new Error('Key pool data is unreadable — refusing to overwrite it. Delete the corrupt pool doc and re-add your keys.');
  (e as { code?: string }).code = KEY_POOL_DOC_INVALID_CODE;
  return e;
}

/** Log a present-but-invalid pool doc distinctly (provider + reason
 * only — never doc contents, never key material): the Keys tab shows
 * an empty pool for these docs, so without this line the corruption
 * is invisible in Render logs until a write is refused. */
function logInvalidPoolDoc(provider: UserKeyProvider, reason: 'invalid-shape' | 'wrong-owner'): void {
  console.error('[user-key-pools] pool doc present but unreadable', JSON.stringify({ provider, reason }));
}

/** R2-P1-S05-M1: classify a stored pool-doc snapshot for a WRITE:
 * null when absent (a fresh doc may be created), the doc when valid
 * and owned by the caller, otherwise THROW the coded invalid-doc
 * error — never a silent null, which is what let the caller build a
 * fresh empty-keys doc over the real one. */
function poolDocForWrite(data: unknown, uid: string, provider: UserKeyProvider): UserKeyPoolDoc | null {
  if (data === null || data === undefined) return null;
  if (!isPoolDoc(data, provider)) {
    logInvalidPoolDoc(provider, 'invalid-shape');
    throw keyPoolDocInvalidError();
  }
  if (data.ownerUid !== uid) {
    logInvalidPoolDoc(provider, 'wrong-owner');
    throw keyPoolDocInvalidError();
  }
  return data;
}

/** Delays between pool-read attempts: initial try, then 150 ms, 300 ms
 * — exactly 3 attempts total. Transient Firestore failures on the first
 * read after boot are the usual case (2026-12-06 live incident: the
 * first pool read failed and the gate reported "no API key added"). */
const POOL_READ_RETRY_DELAYS_MS = [150, 300];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Per-attempt timeout for a single Firestore doc read (Fix 3,
 * 2026-12-06): the same 2500 ms as the boot probe below. A hung read
 * must fail bounded instead of blocking its retry loop forever —
 * readPool and readIdentityFromFirestore (googleSignIn.ts) both race
 * each attempt through this helper. */
export const FIRESTORE_READ_TIMEOUT_MS = 2500;

let firestoreReadTimeoutMsOverride: number | null = null;
/** Test-only override for FIRESTORE_READ_TIMEOUT_MS (same pattern as
 * setUserKeyPoolsCloudHandleForTests): lets the timeout tests run with
 * a 50 ms bound instead of waiting out 3 x 2500 ms. Production never
 * sets it; tests must reset it to null when done. */
export function setFirestoreReadTimeoutMsForTests(ms: number | null): void {
  firestoreReadTimeoutMsOverride = ms;
}

/** R2-P1-S05-M2: a transaction is a read + a write + the SDK's own
 * retries with backoff on contention — NOT a single doc read. Racing
 * the whole transaction against the 2500 ms single-read bound made a
 * contended transaction report failure for a write that still
 * committed (an add then retries into "already in the pool"; a
 * delete/disable is believed not to have happened). Transactions get
 * their own 10 s bound, covering SDK retries; single reads/writes
 * keep the 2500 ms bound. */
export const FIRESTORE_TRANSACTION_TIMEOUT_MS = 10000;

let firestoreTransactionTimeoutMsOverride: number | null = null;
/** Test-only override for FIRESTORE_TRANSACTION_TIMEOUT_MS (same pattern
 * as setFirestoreReadTimeoutMsForTests). Production never sets it;
 * tests must reset it to null when done. */
export function setFirestoreTransactionTimeoutMsForTests(ms: number | null): void {
  firestoreTransactionTimeoutMsOverride = ms;
}

/** Race a Firestore read promise against a REJECTING timeout (same
 * Promise.race pattern as the boot probe: `sleep(...).then(() => {
 * throw ... })`). The rejection is what makes the caller's retry loop
 * treat a hung read as a failed attempt — sleep the backoff and retry
 * — instead of hanging forever. Shared with googleSignIn.ts
 * (readIdentityFromFirestore); that module imports it from here
 * (userKeyPools.ts imports nothing from googleSignIn.ts, so there is
 * no cycle). */
export async function getWithReadTimeout<T>(promise: Promise<T>, timeoutMs: number = firestoreReadTimeoutMsOverride ?? FIRESTORE_READ_TIMEOUT_MS): Promise<T> {
  // The timeout timer MUST be cleared once the race settles: the old
  // sleep()-race left a live timer per call (2.5 s reads, 10 s
  // transactions), so a process that had finished its work stayed
  // alive until the longest outstanding timer fired — that is what
  // hung test-slice05-key-pools on exit (60 s test override).
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => { reject(new Error('Firestore read timeout')); }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Cheap Firestore reachability probe for boot: one short-timeout read
 * of the pool collection (limit 1, no doc data read, nothing logged).
 * True = Firestore answered; false = unreachable, timed out, or the
 * Admin SDK is not initialised. Never throws. This is the check
 * isPoolStoreAvailable() cannot do (config-presence only). Wired at
 * boot in server.ts (startup log, alongside isPoolStoreAvailable).
 * Honours the module test cloud handle — like the pool reads and
 * isPoolStoreAvailable() — so the true path is exercisable in tests;
 * production never sets the override. */
export async function probeKeyPoolStore(timeoutMs = 2500): Promise<boolean> {
  try {
    const db = cloudOverride?.db ?? getFirestoreDb();
    if (!db) return false;
    await getWithReadTimeout(db.collection('nexus_users').limit(1).get(), timeoutMs);
    return true;
  } catch {
    return false;
  }
}

function poolDocRef(db: Firestore, uid: string, provider: UserKeyProvider) {
  return db
    .collection('nexus_users').doc(uid)
    .collection('keyPools').doc(provider);
}

function prefsDocRef(db: Firestore, uid: string) {
  return db
    .collection('nexus_users').doc(uid)
    .collection('settings').doc('preferences');
}

function cleanUid(uid: string | null | undefined): string | null {
  const s = (uid || '').trim();
  return s ? s : null;
}

// ---------------------------------------------------------------------------
// Encryption (AES-256-GCM, githubAuth.ts pattern — separate key per store)
// ---------------------------------------------------------------------------

function parseKey(value: string): Buffer | null {
  const v = (value || '').trim();
  try {
    if (/^[0-9a-fA-F]{64}$/.test(v)) return Buffer.from(v, 'hex');
    const b = Buffer.from(v, 'base64');
    if (b.length === 32) return b;
  } catch {
    return null;
  }
  return null;
}

export function deriveKeyPoolEncryptionKey(serverToken: string, allowShortLegacy = false): Buffer | null {
  const t = (serverToken || '').trim();
  if (!t || (!allowShortLegacy && t.length < 32)) return null;
  return crypto.createHash('sha256').update(`nexus-key-pool-enc-v1:${t}`).digest();
}

async function readExistingFileKey(): Promise<Buffer | null> {
  try {
    return parseKey(await fs.readFile(KEY_FILE, 'utf-8'));
  } catch (err) {
    // R2-P2-S05-L6: only a MISSING file reads as "no key yet". Any
    // other read error (permission, transient IO) propagates — the
    // old catch-all treated a valid-but-unreadable key file as
    // corrupt, renamed it away and generated a replacement, orphaning
    // every pool key encrypted under it.
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

/** Slice-05 L4: the in-flight file-key generation, shared by
 * concurrent first callers. getOrCreateFileKey's check-then-create
 * (read → generate → write) has no exclusivity: two concurrent first
 * calls could each generate a different 32-byte key, the last write
 * winning and keys encrypted under the loser's key becoming
 * undecryptable. The generation runs once, behind this promise; the
 * ref is cleared when it settles so a later call re-reads the file
 * (a rotated-away key is never served from a stale cache). Cross-
 * process exclusion is the 'wx' write in generateFileKey (R2 L3) —
 * this promise only covers callers in THIS process. */
let fileKeyGeneration: Promise<Buffer> | null = null;

async function getOrCreateFileKey(): Promise<Buffer> {
  const existing = await readExistingFileKey();
  if (existing) return existing;
  if (!fileKeyGeneration) {
    // No await between the check and the assignment, so two callers
    // racing here cannot both start a generation.
    fileKeyGeneration = generateFileKey().finally(() => {
      fileKeyGeneration = null;
    });
  }
  return fileKeyGeneration;
}

/** The generation half of getOrCreateFileKey: runs at most once at a
 * time (see fileKeyGeneration above). Re-reads the file first — a
 * concurrent process may have written a valid key after the caller's
 * initial read — and only then treats a present-but-unparsable file
 * as corrupt (preserved as .corrupt-<ts>, like the other stores). */
async function generateFileKey(): Promise<Buffer> {
  const rechecked = await readExistingFileKey();
  if (rechecked) return rechecked;
  await fs.mkdir(DATA_DIR, { recursive: true });
  // R2-P2-S05-L6: the corrupt-file path raced across processes — B
  // could rename away the VALID file A had just created. Re-read
  // immediately before claiming the file, and verify what was
  // actually claimed: a claimed file that parses is a winner's key,
  // restored exclusively (link, never overwrite) and used.
  const beforeClaim = await readExistingFileKey();
  if (beforeClaim) return beforeClaim;
  let present = true;
  try {
    await fs.access(KEY_FILE);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') present = false;
    else throw err;
  }
  if (present) {
    const backup = `${KEY_FILE}.corrupt-${String(Date.now())}-${String(process.pid)}`;
    let claimedByUs = true;
    try {
      await fs.rename(KEY_FILE, backup);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      claimedByUs = false;
      // Another process claimed it first. R2-P3-S05-L5: between its
      // rename and its restore/generate the key file is absent —
      // generating our own key in that window orphans the claimed
      // original. Wait briefly for the claimer to leave a valid key
      // file; only a claimer that never reappears (crash) falls
      // through to the exclusive-create below, and even then the
      // claimed backup stays a decryption candidate (see
      // getDecryptionKeys), so nothing is orphaned.
      for (let i = 0; i < 200; i++) {
        const raced = await readExistingFileKey();
        if (raced) return raced;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
    if (claimedByUs) {
      // R2-P3-S05-L5: a backup READ error is not "corrupt" — the old
      // catch-to-empty sent a valid claimed key down the
      // generate-a-replacement path on a transient IO error. Only a
      // successful read that does not parse is corrupt; read errors
      // propagate with the backup left in place.
      const claimed = parseKey(await fs.readFile(backup, 'utf-8'));
      if (claimed) {
        try {
          await fs.link(backup, KEY_FILE);
          await fs.unlink(backup).catch(() => undefined);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
            // A third process created its own key in the restore
            // window. Adopt the file's key as primary but KEEP the
            // claimed backup: getDecryptionKeys consults
            // .corrupt-* backups as decryption candidates, so pool
            // keys encrypted under the claimed original still
            // decrypt instead of being silently orphaned.
            const current = await readExistingFileKey();
            if (current) {
              console.error(`[user-key-pools] Key-pool encryption key conflict: another process created a new key file while a valid claimed key was being restored. The claimed key is preserved as ${backup} and remains a decryption candidate; new keys encrypt under the current key file.`);
              return current;
            }
          }
          throw err;
        }
        return claimed;
      }
      console.error(`[user-key-pools] Key-pool encryption key file is corrupt — preserved as ${backup}; generating a new key. Keys encrypted with the old key can no longer be decrypted and must be re-added.`);
    }
  }
  const generated = crypto.randomBytes(32);
  // R2-P1-S05-L3: exclusive create — the in-process shared promise
  // (L4) cannot exclude a SECOND PROCESS sharing the data dir, and
  // the last writer used to win with a different key (keys encrypted
  // under the loser's key became undecryptable, surfacing only later
  // via the allUndecryptable report). 'wx' fails with EEXIST when
  // another process created the file first; re-read and use the
  // winner's key instead of overwriting it. A file that exists but
  // still does not parse after the race is not ours to replace — the
  // error propagates instead of silently destroying its key.
  try {
    await fs.writeFile(KEY_FILE, generated.toString('hex'), { mode: 0o600, flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
      const raced = await readExistingFileKey();
      if (raced) return raced;
    }
    throw err;
  }
  return generated;
}

async function getPrimaryEncryptionKey(): Promise<Buffer> {
  const envKey = process.env.KEY_POOL_ENCRYPTION_KEY;
  if (envKey) {
    const parsed = parseKey(envKey);
    if (parsed) return parsed;
    // Pass1 A02-M11: set-but-malformed must fail loudly, never
    // silently encrypt new keys under a different key.
    throw new Error('KEY_POOL_ENCRYPTION_KEY is set but is not a 32-byte hex/base64 value — refusing to encrypt pool keys under a fallback key. Fix the env var.');
  }
  const derived = deriveKeyPoolEncryptionKey(process.env.SERVER_AUTH_TOKEN || '');
  if (derived) return derived;
  if (process.env.RENDER || process.env.NODE_ENV === 'production') {
    throw new Error('KEY_POOL_ENCRYPTION_KEY is required in deployed environments — refusing the ephemeral file-key fallback.');
  }
  return getOrCreateFileKey();
}

// C02-L2: legacy decryption candidates (no-AAD / constant-AAD /
 // token-derived / file+backup keys when an env primary exists) are
 // a migration window, not forever: open until 2027-02-01, or when
 // KEY_POOL_LEGACY_DECRYPT=1 explicitly; =0 closes immediately.
 // Rows opened via a legacy path are re-encrypted on read.
export function legacyDecryptAllowed(nowMs: number = Date.now()): boolean {
  const flag = (process.env.KEY_POOL_LEGACY_DECRYPT || '').trim();
  if (flag === '1') return true;
  if (flag === '0') return false;
  return nowMs < Date.parse('2027-02-01T00:00:00Z');
}
let decryptionKeysCache: { atMs: number; envFingerprint: string; keys: Buffer[] } | null = null;
async function getDecryptionKeys(): Promise<Buffer[]> {
  // Cache key includes the key-file identity: a fresh file key
  // generated by another process must invalidate cached candidates
  // immediately, not after the TTL (slice05 R2-L3 race).
  const keyFileStat = await fs.stat(KEY_FILE).catch(() => null);
  const backupNames = await fs.readdir(DATA_DIR).then(
    (names) => names.filter((n) => n.startsWith('key-pool-enc-key.corrupt-')).sort().join(','),
    () => '',
  );
  const envFingerprint = crypto.createHash('sha256')
    .update(`${process.env.KEY_POOL_ENCRYPTION_KEY ?? ''}\u0000${process.env.SERVER_AUTH_TOKEN ?? ''}\u0000${keyFileStat ? `${String(keyFileStat.ino)}:${String(keyFileStat.mtimeMs)}:${String(keyFileStat.size)}` : 'none'}\u0000${backupNames}`).digest('hex');
  if (decryptionKeysCache && decryptionKeysCache.envFingerprint === envFingerprint
      && Date.now() - decryptionKeysCache.atMs < 10_000) return decryptionKeysCache.keys;
  const out: Buffer[] = [];
  const push = (b: Buffer | null): void => {
    if (b && !out.some((x) => x.equals(b))) out.push(b);
  };
  const envKey = process.env.KEY_POOL_ENCRYPTION_KEY;
  if (envKey) push(parseKey(envKey));
  if (envKey && !legacyDecryptAllowed()) { decryptionKeysCache = { atMs: Date.now(), envFingerprint, keys: out }; return out; }
  push(deriveKeyPoolEncryptionKey(process.env.SERVER_AUTH_TOKEN || '', true)); // legacy decrypt only
  // L6: an unreadable file key yields no candidate here (decryption
  // fails closed to null) — generation is the path that must refuse.
  push(await readExistingFileKey().catch(() => null));
  // R2-P3-S05-L5: corrupt-claim backups are decryption candidates.
  // A claimed file that actually held a valid key (restore-window
  // race, or a claim whose restore lost to an interloper's key)
  // survives only as key-pool-enc-key.corrupt-<ts>-<pid>; without
  // consulting it, every pool key encrypted under that original is
  // orphaned. Decryption-only: encryption always uses the primary
  // key above. Unparsable/unreadable backups yield no candidate.
  try {
    const names = (await fs.readdir(DATA_DIR))
      .filter((n) => n.startsWith('key-pool-enc-key.corrupt-'))
      .sort()
      .slice(-16);
    for (const name of names) {
      push(parseKey(await fs.readFile(path.join(DATA_DIR, name), 'utf-8').catch(() => '')));
    }
  } catch { /* no data dir yet — no backups */ }
  decryptionKeysCache = { atMs: Date.now(), envFingerprint, keys: out };
  return out;
}

function encryptValue(key: Buffer, value: string, aad?: string): EncryptedValue {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) cipher.setAAD(Buffer.from(aad, 'utf8'));
  const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

function decryptValue(key: Buffer, enc: EncryptedValue, aad?: string): string {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(enc.iv, 'base64'));
  if (aad) decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(Buffer.from(enc.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(enc.data, 'base64')), decipher.final()]).toString('utf8');
}

function tryDecryptInfo(enc: EncryptedValue, keys: Buffer[], aad?: string): { value: string; legacy: boolean } | null {
  for (let ki = 0; ki < keys.length; ki++) {
    const key = keys[ki];
    for (const candidateAad of aad ? [aad, undefined] : [undefined]) {
      if (candidateAad === undefined && aad && !legacyDecryptAllowed()) continue;
      try {
        return { value: decryptValue(key, enc, candidateAad), legacy: ki > 0 || candidateAad !== aad };
      } catch { /* wrong key/AAD — next candidate */ }
    }
  }
  return null;
}
function tryDecrypt(enc: EncryptedValue, keys: Buffer[], aad?: string): string | null {
  return tryDecryptInfo(enc, keys, aad)?.value ?? null;
}
export function poolValueHash(value: string): string {
  return crypto.createHash('sha256').update((value || '').trim()).digest('hex');
}
export function poolKeyAad(uid: string, provider: string, keyId: string): string {
  return `keypool:v1:${uid}:${provider}:${keyId}`;
}

/** Encrypt one credential string for a store that keeps credentials
 * outside the key pools (MCP config, server/mcp/configRoutes.ts).
 * Returns ONE opaque serialized string (JSON of {iv, tag, data}) —
 * never the plaintext, never a bare ciphertext fragment. Uses the
 * same AES-256-GCM key as the pools (getPrimaryEncryptionKey), so a
 * key-pool encryption-key rotation covers this store too. The caller
 * stores the returned string verbatim and never logs it. */
export async function encryptSecretString(value: string, context?: string): Promise<string> {
  const key = await getPrimaryEncryptionKey();
  const aad = context ? `secret-string:v2:${context}` : 'secret-string:v1';
  return JSON.stringify(encryptValue(key, value, aad));
}

/** Decrypt a string produced by encryptSecretString. Returns null when
 * the payload is malformed or no decryption key fits (e.g. the key was
 * encrypted under a rotated-away key) — the caller treats that as
 * "not configured" and asks the owner to re-enter the credential,
 * never as a plaintext fallback. Only the MCP client core calls this,
 * at spawn time; routes never decrypt. */
export async function decryptSecretString(serialized: string, context?: string): Promise<string | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const enc = parsed as Record<string, unknown>;
  if (typeof enc.iv !== 'string' || typeof enc.tag !== 'string' || typeof enc.data !== 'string') return null;
  const keys = await getDecryptionKeys();
  const bound = context
    ? tryDecrypt({ iv: enc.iv, tag: enc.tag, data: enc.data }, keys, `secret-string:v2:${context}`)
    : null;
  // Legacy constant-AAD payloads open only in the migration window.
  if (bound) return bound;
  if (context && !legacyDecryptAllowed()) return null;
  return tryDecrypt({ iv: enc.iv, tag: enc.tag, data: enc.data }, keys, 'secret-string:v1');
}

/** Stable per-value id — the same value is the same key in every pool. */
export function poolKeyIdForValue(value: string, uid?: string | null): string {
  const material = uid ? `${uid}\u0000${(value || '').trim()}` : (value || '').trim();
  return `key-${crypto.createHash('sha256').update(material).digest('hex').slice(0, 16)}`;
}
export function safeKeyHint(value: string): string {
  const v = (value || '').trim();
  return v.length > 8 ? v.slice(0, 4) : '…';
}

function normalizePoolLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_POOL_LABEL_CHARS) return undefined;
  if (!/^[A-Za-z0-9._@-]+$/.test(trimmed)) return undefined;
  return trimmed;
}

// R2-P2-S05-L5: bound every stored field the way the add path bounds
// it — a corrupt/tampered doc must fail into KEY_POOL_DOC_INVALID
// instead of cross-sending keys, unmasking a hint, or reading an
// over-cap pool in full.
const MAX_POOL_KEY_NAME_CHARS = 200;

function isPoolKeyEntry(value: unknown): value is UserPoolKeyEntry {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  const enc = v.encrypted as Record<string, unknown> | undefined;
  const labelOk = (x: unknown): boolean =>
    x === undefined || (typeof x === 'string' && normalizePoolLabel(x) === x);
  return (
    typeof v.id === 'string' && !!v.id && v.id.length <= 128 &&
    typeof v.name === 'string' && v.name.length <= MAX_POOL_KEY_NAME_CHARS &&
    !!enc && typeof enc === 'object' &&
    typeof enc.iv === 'string' && !!enc.iv && enc.iv.length <= 128 &&
    typeof enc.tag === 'string' && !!enc.tag && enc.tag.length <= 128 &&
    typeof enc.data === 'string' && !!enc.data && enc.data.length <= 8192 &&
    typeof v.hint === 'string' && v.hint.length <= 4 &&
    (v.disabled === undefined || typeof v.disabled === 'boolean') &&
    labelOk(v.projectId) && labelOk(v.group) &&
    (v.lastTestedAtMs === undefined || (typeof v.lastTestedAtMs === 'number' && Number.isFinite(v.lastTestedAtMs) && v.lastTestedAtMs >= 0)) &&
    (v.lastTestedOk === undefined || typeof v.lastTestedOk === 'boolean') &&
    typeof v.addedAtMs === 'number' && Number.isFinite(v.addedAtMs) && v.addedAtMs >= 0
  );
}

function isPoolDoc(value: unknown, provider?: UserKeyProvider): value is UserKeyPoolDoc {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  if (!Array.isArray(v.keys) || v.keys.length > MAX_KEYS_PER_PROVIDER) return false;
  if (!v.keys.every(isPoolKeyEntry)) return false;
  const ids = new Set((v.keys as UserPoolKeyEntry[]).map((k) => k.id));
  const ciphertexts = new Set((v.keys as UserPoolKeyEntry[]).map((k) => k.encrypted.data));
  return (
    v.schemaVersion === 1 &&
    typeof v.updatedAtMs === 'number' && Number.isFinite(v.updatedAtMs) && v.updatedAtMs >= 0 &&
    ciphertexts.size === v.keys.length &&
    typeof v.ownerUid === 'string' &&
    // Bound to the doc path being read: keys stored under the wrong
    // provider doc must never be decrypted and sent to that provider.
    (provider !== undefined
      ? v.provider === provider
      : (v.provider === 'gemini' || v.provider === 'groq' || v.provider === 'openrouter')) &&
    ids.size === v.keys.length
  );
}

function toMasked(entry: UserPoolKeyEntry, provider: UserKeyProvider): MaskedPoolKey {
  return {
    id: entry.id,
    provider,
    name: entry.name,
    hint: entry.hint,
    ...(entry.projectId ? { projectId: entry.projectId } : {}),
    ...(entry.group ? { group: entry.group } : {}),
    ...(entry.disabled ? { disabled: true } : {}),
    addedAtMs: entry.addedAtMs,
    status: entry.disabled ? 'disabled' : 'live',
  };
}

// ---------------------------------------------------------------------------
// Pool read / write — every path asserts ownerUid === uid, fail closed.
// ---------------------------------------------------------------------------

/** Read one provider's pool doc for this user, or null when absent,
 * unavailable, or owned by someone else (tampered ownerUid reads as
 * not-found, never returned). A missing doc, an invalid doc, or a
 * wrong ownerUid is NOT an error — null exactly as before. Only a
 * throw from the read itself is a read failure: the read is retried
 * with backoff, and on final failure this THROWS a coded
 * KEY_POOL_READ_FAILED error (never a silent null — a silent null is
 * what made the gate report "no API key added" for a pool that
 * exists). */
export async function readPool(uid: string | null | undefined, provider: UserKeyProvider): Promise<UserKeyPoolDoc | null> {
  const clean = cleanUid(uid);
  if (!clean || !isUserKeyProvider(provider)) return null;
  const handle = getCloudHandle(clean);
  if (!handle) return null;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= POOL_READ_RETRY_DELAYS_MS.length; attempt++) {
    try {
      // Fix 3 (2026-12-06): each attempt races its .get() against a
      // rejecting 2500 ms timeout (getWithReadTimeout, same pattern as
      // the boot probe) — a hung read counts as a failed attempt and
      // retries, instead of blocking the loop forever.
      const snap = await getWithReadTimeout(poolDocRef(handle.db, handle.uid, provider).get());
      if (!snap.exists) return null;
      const data: unknown = snap.data();
      if (!isPoolDoc(data, provider)) {
        logInvalidPoolDoc(provider, 'invalid-shape');
        throw keyPoolDocInvalidError();
      }
      if (data.ownerUid !== clean) {
        logInvalidPoolDoc(provider, 'wrong-owner');
        throw keyPoolDocInvalidError();
      }
      return data;
    } catch (err) {
      if (isKeyPoolDocInvalid(err)) throw err;
      lastErr = err;
      if (attempt < POOL_READ_RETRY_DELAYS_MS.length) {
        await sleep(POOL_READ_RETRY_DELAYS_MS[attempt]);
      }
    }
  }
  console.error('[user-key-pools] Failed to read key pool after retries:', lastErr);
  throw keyPoolReadFailedError();
}

async function writePool(uid: string, provider: UserKeyProvider, doc: UserKeyPoolDoc): Promise<void> {
  const handle = getCloudHandle(uid);
  if (!handle) throw new Error('Key pools are unavailable — cloud storage is not configured.');
  const stamped: UserKeyPoolDoc = { ...doc, ownerUid: uid, provider, schemaVersion: 1, updatedAtMs: Date.now() };
  // Slice-05 L3: the write races the same 2500 ms rejecting timeout as
  // the reads (Fix 3) — a hung Firestore write must fail bounded
  // instead of hanging the API request indefinitely. A timeout
  // rejection does not cancel an in-flight write; for these
  // idempotent pool writes a late commit is benign.
  await getWithReadTimeout(poolDocRef(handle.db, handle.uid, provider).set(stamped, { merge: true }));
}

/** Slice-05 M3: run a pool-doc read-modify-write inside a Firestore
 * transaction when the handle supports it (the real Admin SDK), so
 * two concurrent writers (two Keys-tab bulk uploads, two browser
 * tabs, a delete racing an add) cannot silently drop each other's
 * keys — the old read-then-`set` let the last writer win over a stale
 * read. `mutate` must be IDEMPOTENT and derive the next doc from the
 * doc it is handed: the SDK retries it on contention (ABORTED /
 * UNAVAILABLE), so it may run more than once. A mutate that returns
 * null makes no write. A plain Error thrown by `mutate` (e.g. pool
 * full) is NOT retried by the SDK and propagates unchanged.
 *
 * Test doubles without runTransaction fall back to the plain
 * read-modify-write (raw read + writePool) — the same behaviour as
 * before, for fakes only.
 *
 * R2-P1-S05-M2: the whole transaction is raced against the
 * TRANSACTION timeout (10 s), not the 2500 ms single-read bound — a
 * contended transaction retries inside the SDK, and a timeout
 * rejection does not cancel an in-flight commit, so the short bound
 * reported failure for writes that still landed. A timeout rejection
 * here still does not cancel the commit; the 10 s bound covers the
 * SDK's retries, it does not eliminate the race.
 *
 * R2-P1-S05-M1: a present-but-invalid (or wrong-owner) doc is a coded
 * KEY_POOL_DOC_INVALID throw out of mutatePool, never a null the
 * mutate callback would rebuild as an empty pool over the real keys. */
async function mutatePool(
  uid: string,
  provider: UserKeyProvider,
  mutate: (doc: UserKeyPoolDoc | null) => UserKeyPoolDoc | null,
): Promise<boolean> {
  const handle = getCloudHandle(uid);
  if (!handle) throw new Error('Key pools are unavailable — cloud storage is not configured.');
  const ref = poolDocRef(handle.db, handle.uid, provider);
  if (typeof handle.db.runTransaction === 'function') {
    return getWithReadTimeout(
      handle.db.runTransaction(async (tx: Transaction) => {
        const snap = await tx.get(ref);
        const data: unknown = snap.exists ? snap.data() : null;
        const doc = poolDocForWrite(data, uid, provider);
        const next = mutate(doc);
        if (!next) return false;
        tx.set(ref, { ...next, ownerUid: uid, provider, schemaVersion: 1, updatedAtMs: Date.now() }, { merge: true });
        return true;
      }),
      firestoreTransactionTimeoutMsOverride ?? FIRESTORE_TRANSACTION_TIMEOUT_MS,
    );
  }
  // No runTransaction on the handle (test doubles only): plain
  // read-modify-write against a raw snapshot, classified the same way
  // — readPool cannot tell "absent" from "invalid", so it cannot serve
  // this path. No retry loop here; the fallback is fakes only.
  const snap = await getWithReadTimeout(ref.get());
  const data: unknown = snap.exists ? snap.data() : null;
  const doc = poolDocForWrite(data, uid, provider);
  const next = mutate(doc);
  if (!next) return false;
  await writePool(uid, provider, next);
  return true;
}

export interface AddPoolKeysInput {
  key: string;
  name?: string;
  projectId?: string;
  group?: string;
}

export interface AddPoolKeysResult {
  /** C02-M3 + C03-M9: per-candidate results keyed by input INDEX
   * (hints collide — every Gemini key shares AIza). `added` rows also
   * carry their input index. Server contract: hint is always
   * first4+ellipsis; added id is the bare pool id here, callers
   * prefix pool-<provider>- for the API shape. */
  added: Array<MaskedPoolKey & { index: number }>;
  rejected: Array<{ hint: string; reason: string; index: number }>;
  results: Array<{ index: number; id?: string; hint: string; reason?: string }>;
}

/** Add keys to this user's pool (live-test-before-save happens in the
 * route, as for the JSON pools — this helper only validates format,
 * dedupes by value, encrypts and stamps). Throws when the cloud store
 * is unavailable — the route turns that into a 500, never a silent
 * "saved" that did not persist. */
export async function addKeysToPool(
  uid: string | null | undefined,
  provider: UserKeyProvider,
  raws: AddPoolKeysInput[],
): Promise<AddPoolKeysResult> {
  const clean = cleanUid(uid);
  if (!clean) throw new Error('A signed-in Google account is required to add keys to a pool.');
  if (!isUserKeyProvider(provider)) throw new Error('Unknown provider for key pool.');
  // Validate + encrypt BEFORE the transaction: format, label and
  // within-batch dedupe do not depend on the stored doc, so they stay
  // outside it. Dedupe against the stored pool and the cap happen
  // INSIDE mutatePool, against the doc the transaction read.
  const candidates: Array<{ index: number; value: string; hint: string; projectId?: string; group?: string; name: string }> = [];
  const rejected: AddPoolKeysResult['rejected'] = [];
  const seenIds = new Set<string>();
  const now = Date.now();
  for (let index = 0; index < raws.length; index++) {
    const raw = raws[index];
    const value = (raw.key || '').trim();
    const hint = value.length > 8 ? `${value.slice(0, 4)}…` : '…';
    if (!value) {
      rejected.push({ index, hint, reason: 'Key value is empty.' });
      continue;
    }
    if (!isValidPoolKeyFormat(provider, value)) {
      rejected.push({ index, hint, reason: 'Unrecognized key format for this provider.' });
      continue;
    }
    const id = poolKeyIdForValue(value, clean);
    if (seenIds.has(id)) {
      rejected.push({ index, hint, reason: 'This key is already in the pool.' });
      continue;
    }
    const projectId = normalizePoolLabel(raw.projectId);
    const group = normalizePoolLabel(raw.group);
    if (raw.projectId !== undefined && raw.projectId.trim() !== '' && !projectId) {
      rejected.push({ index, hint, reason: 'Project label may only use letters, numbers, ".", "_", "@" and "-", at most 40 characters.' });
      continue;
    }
    if (raw.group !== undefined && raw.group.trim() !== '' && !group) {
      rejected.push({ index, hint, reason: 'Group label may only use letters, numbers, ".", "_", "@" and "-", at most 40 characters.' });
      continue;
    }
    candidates.push({
      index, value, hint: safeKeyHint(value),
      name: ((raw.name || '').trim() || `${provider} key`).slice(0, MAX_POOL_KEY_NAME_CHARS),
      ...(projectId ? { projectId } : {}), ...(group ? { group } : {}),
    });
    seenIds.add(id);
  }
  if (candidates.length === 0) return { added: [], rejected, results: rejected.map((r) => ({ index: r.index, hint: r.hint, reason: r.reason })) };
  const encKey = await getPrimaryEncryptionKey();
  const decryptionKeys = await getDecryptionKeys();
  let landed: Array<MaskedPoolKey & { index: number }> = [];
  let blocked: AddPoolKeysResult['rejected'] = [];
  let landedResults: AddPoolKeysResult['results'] = [];
  await mutatePool(clean, provider, (doc) => {
    const existing: UserKeyPoolDoc = doc ?? {
      ownerUid: clean,
      provider,
      schemaVersion: 1 as const,
      updatedAtMs: Date.now(),
      keys: [],
    };
    const ids = new Set(existing.keys.map((k) => k.id));
    const nextKeys = [...existing.keys];
    const landedNow: Array<MaskedPoolKey & { index: number }> = [];
    const blockedNow: AddPoolKeysResult['rejected'] = [];
    const landedNowResults: AddPoolKeysResult['results'] = [];
    // Value dedupe INSIDE the transaction against ALL rows incl.
    // disabled (decrypting them) and legacy ids (B02-M5).
    const existingValues = new Map<string, UserPoolKeyEntry>();
    const undecryptableIds = new Set<string>();
    for (const row of existing.keys) {
      const v = tryDecrypt(row.encrypted, decryptionKeys, poolKeyAad(clean, provider, row.id));
      if (v === null) undecryptableIds.add(row.id); else existingValues.set(v, row);
    }
    for (const cand of candidates) {
      const id = poolKeyIdForValue(cand.value, clean);
      if (ids.has(id) || existingValues.has(cand.value)) {
        blockedNow.push({ index: cand.index, hint: `${cand.hint}…`, reason: undecryptableIds.has(id)
          ? 'A stored copy of this key cannot be decrypted — delete it first, then re-add.'
          : 'This key is already in the pool.' });
        continue;
      }
      if (nextKeys.length >= MAX_KEYS_PER_PROVIDER) {
        blockedNow.push({ index: cand.index, hint: `${cand.hint}…`, reason: `Pool cap of ${String(MAX_KEYS_PER_PROVIDER)} keys reached.` });
        continue;
      }
      const entry: UserPoolKeyEntry = {
        id, name: cand.name, hint: cand.hint,
        encrypted: encryptValue(encKey, cand.value, poolKeyAad(clean, provider, id)),
        ...(cand.projectId ? { projectId: cand.projectId } : {}),
        ...(cand.group ? { group: cand.group } : {}),
        addedAtMs: now,
      };
      nextKeys.push(entry);
      ids.add(id);
      existingValues.set(cand.value, entry);
      landedNow.push({ ...toMasked(entry, provider), index: cand.index });
      landedNowResults.push({ index: cand.index, id, hint: `${cand.hint}…` });
    }
    landed = landedNow;
    blocked = blockedNow;
    landedResults = landedNowResults;
    if (landedNow.length === 0) return null;
    return { ...existing, keys: nextKeys };
  });
  const allRejected = [...rejected, ...blocked];
  return { added: landed, rejected: allRejected,
    results: [...landedResults, ...allRejected.map((r) => ({ index: r.index, hint: r.hint, reason: r.reason }))]
      .sort((a, b) => a.index - b.index) };
}

/** Delete one key from this user's pool. False when the pool/key does
 * not exist (or belongs to someone else — indistinguishable by design).
 * Only the owner uid can delete: the ref is built from the token uid.
 * A pool READ failure on the fallback path throws KEY_POOL_READ_FAILED
 * (it is not "not found") — callers that must not fail the turn catch
 * it explicitly; inside a transaction the failure surfaces as the raw
 * Firestore error instead. */
export async function deletePoolKey(
  uid: string | null | undefined,
  provider: UserKeyProvider,
  keyId: string,
): Promise<boolean> {
  const clean = cleanUid(uid);
  if (!clean || !isUserKeyProvider(provider)) return false;
  // C02-L6: a tampered/legacy doc may hold the same value twice
  // under different ids — deleting one must not leave a copy.
  let duplicateIds = new Set<string>([keyId]);
  try {
    const detailed = await readPoolDetailed(clean, provider);
    const target = detailed.masked.find((m) => m.id === keyId);
    if (target?.valueHash) {
      duplicateIds = new Set(detailed.masked.filter((m) => m.valueHash === target.valueHash).map((m) => m.id));
    }
  } catch { /* coded read errors surface from mutatePool below */ }
  return mutatePool(clean, provider, (doc) => {
    if (!doc) return null;
    const next = doc.keys.filter((k) => !duplicateIds.has(k.id));
    if (next.length === doc.keys.length) return null;
    return { ...doc, keys: next };
  });
}

/** C02-L1: ONE decrypt pass returning masked rows + usable keys
 * together (status used to decrypt twice). Masked rows carry a
 * value hash + last-4 for dedupe; never a value/ciphertext. */
export async function readPoolDetailed(uid: string | null | undefined, provider: UserKeyProvider): Promise<{ masked: MaskedPoolKey[]; usable: PoolKeyForCall[] }> {
  const doc = await readPool(uid, provider);
  if (!doc) return { masked: [], usable: [] };
  const clean = cleanUid(uid) || '';
  const keys = await getDecryptionKeys();
  const masked: MaskedPoolKey[] = [];
  const usable: PoolKeyForCall[] = [];
  const seenValues = new Set<string>();
  const legacyIds: string[] = [];
  for (const k of doc.keys) {
    const info = tryDecryptInfo(k.encrypted, keys, poolKeyAad(clean, provider, k.id));
    if (info?.legacy) legacyIds.push(k.id);
    masked.push({
      ...toMasked(k, provider),
      undecryptable: info === null,
      ...(info ? { valueHash: poolValueHash(info.value), hintLast4: info.value.slice(-4) } : {}),
    });
    // C02-L6: duplicate values in a tampered doc serve once.
    if (info && !k.disabled && !seenValues.has(info.value)) {
      seenValues.add(info.value);
      usable.push({ id: k.id, provider, apiKey: info.value, name: k.name,
        ...(k.projectId ? { projectId: k.projectId } : {}),
        ...(k.group ? { group: k.group } : {}) });
    }
  }
  if (legacyIds.length) void reencryptLegacyRows(clean, provider, legacyIds).catch(() => undefined);
  return { masked, usable };
}
async function reencryptLegacyRows(uid: string, provider: UserKeyProvider, ids: string[]): Promise<void> {
  const encKey = await getPrimaryEncryptionKey().catch(() => null);
  if (!encKey) return;
  const keys = await getDecryptionKeys();
  await mutatePool(uid, provider, (doc) => {
    if (!doc) return null;
    let changed = false;
    const next = doc.keys.map((row) => {
      if (!ids.includes(row.id)) return row;
      const info = tryDecryptInfo(row.encrypted, keys, poolKeyAad(uid, provider, row.id));
      if (!info?.legacy) return row;
      changed = true;
      return { ...row, encrypted: encryptValue(encKey, info.value, poolKeyAad(uid, provider, row.id)) };
    });
    return changed ? { ...doc, keys: next } : null;
  });
}
/** Masked rows for the Keys tab — never a value, never ciphertext. */
export async function listMaskedPool(uid: string | null | undefined, provider: UserKeyProvider): Promise<MaskedPoolKey[]> {
  return (await readPoolDetailed(uid, provider)).masked;
}

export async function listMaskedPools(uid: string | null | undefined): Promise<MaskedPoolKey[]> {
  const per = await Promise.all(USER_KEY_PROVIDERS.map((provider) => listMaskedPool(uid, provider)));
  return per.flat();
}

/** Decrypt this user's keys for the LLM call path ONLY. Returns [] when
 * the cloud store is unavailable (fail closed) or the pool is genuinely
 * empty. A pool READ failure is NOT an empty pool: readPool throws the
 * coded KEY_POOL_READ_FAILED error after retries, and this propagates
 * it unchanged. A key that cannot be decrypted is skipped — but the
 * skip is VISIBLE, never silent (F4): every undecryptable entry is
 * logged with its provider + key id + first-4 hint ONLY (never the
 * value, never ciphertext), the per-provider counts are reported, and
 * when ALL of a provider's enabled keys are undecryptable the report
 * carries `allUndecryptable: true` plus a distinct log line — so a pool
 * that lists "35/35 ACTIVE" (the `isActive` flag on masked rows) can
 * never hide the fact that none of its keys can actually be used.
 * Decryption itself is unchanged: same candidate keys, same
 * tryDecrypt, same skip — only the visibility around the skip. */
export interface PoolKeysForCallReport {
  keys: PoolKeyForCall[];
  provider: UserKeyProvider;
  /** Enabled entries attempted (disabled entries are not attempted). */
  attempted: number;
  /** Enabled entries that decrypted successfully. */
  decrypted: number;
  /** Enabled entries skipped because no decryption key could open them. */
  undecryptable: number;
  /** Ids (never values) of the undecryptable entries, for the log/UI. */
  undecryptableIds: string[];
  /** True when the pool held enabled keys but NONE of them decrypted —
   * the pool looks populated/active yet yields no usable key. False for
   * a genuinely empty pool. */
  allUndecryptable: boolean;
}

/** Same read as readPoolKeysForCall, plus the decryption report above.
 * Callers that need to surface an all-dead pool (Keys page, gate,
 * turn summary) should use this instead of the bare array. */
export async function readPoolKeysForCallDetailed(uid: string | null | undefined, provider: UserKeyProvider): Promise<PoolKeysForCallReport> {
  const doc = await readPool(uid, provider);
  const report: PoolKeysForCallReport = {
    keys: [],
    provider,
    attempted: 0,
    decrypted: 0,
    undecryptable: 0,
    undecryptableIds: [],
    allUndecryptable: false,
  };
  if (!doc) return report;
  const keys = await getDecryptionKeys();
  for (const entry of doc.keys) {
    if (entry.disabled) continue;
    report.attempted += 1;
    const value = tryDecrypt(entry.encrypted, keys, poolKeyAad(cleanUid(uid) || '', provider, entry.id));
    if (value === null) {
      report.undecryptable += 1;
      report.undecryptableIds.push(entry.id);
      // Structured, greppable, no key material: provider + stable id +
      // the first-4 hint the masked rows already expose. The hint lets
      // the owner tell WHICH key is dead (e.g. a pre-encryption-key
      // rotation entry) without ever printing a value or ciphertext.
      console.error('[user-key-pools] pool key undecryptable', JSON.stringify({
        provider,
        keyId: entry.id,
        hint: entry.hint,
      }));
      continue;
    }
    report.decrypted += 1;
    report.keys.push({
      id: entry.id,
      provider,
      apiKey: value,
      name: entry.name,
      ...(entry.projectId ? { projectId: entry.projectId } : {}),
      ...(entry.group ? { group: entry.group } : {}),
    });
  }
  if (report.attempted > 0 && report.decrypted === 0) {
    report.allUndecryptable = true;
    // Distinct line so an all-dead pool is unmissable in Render logs:
    // a masked "35/35 ACTIVE" list must never be the last word.
    console.error('[user-key-pools] ALL pool keys undecryptable', JSON.stringify({
      provider,
      attempted: report.attempted,
      undecryptable: report.undecryptable,
    }));
  }
  return report;
}

export async function readPoolKeysForCall(uid: string | null | undefined, provider: UserKeyProvider): Promise<PoolKeyForCall[]> {
  return (await readPoolKeysForCallDetailed(uid, provider)).keys;
}

/** Mark a pool key disabled (401) or re-enable it. Only the owner uid
 * can do this — the ref is built from the token uid. A pool READ
 * failure on the fallback path throws KEY_POOL_READ_FAILED (it is not
 * "no such key"); inside a transaction the failure surfaces as the raw
 * Firestore error instead. */
export async function setPoolKeyDisabled(
  uid: string | null | undefined,
  provider: UserKeyProvider,
  keyId: string,
  disabled: boolean,
): Promise<boolean> {
  const clean = cleanUid(uid);
  if (!clean || !isUserKeyProvider(provider)) return false;
  // Slice-05 M3: disable inside the transaction, so a concurrent add
  // cannot be dropped by a stale-read wholesale write.
  return mutatePool(clean, provider, (doc) => {
    if (!doc) return null;
    const entry = doc.keys.find((k) => k.id === keyId);
    if (!entry) return null;
    if ((entry.disabled === true) === disabled) return null; // no-op: no write
    if (disabled) entry.disabled = true;
    else delete entry.disabled;
    return doc;
  });
}

// ---------------------------------------------------------------------------
// Preferences (per-user model prefs)
// ---------------------------------------------------------------------------

async function readPreferencesStrict(uid: string | null | undefined): Promise<UserKeyPreferences | null> {
  const clean = cleanUid(uid);
  if (!clean) return null;
  const handle = getCloudHandle(clean);
  if (!handle) return null;
  try {
    // Slice-05 L3: the read races the same 2500 ms rejecting timeout
    // as the pool reads (Fix 3) — a hung Firestore read must fail
    // bounded instead of hanging the API request indefinitely.
    const snap = await getWithReadTimeout(prefsDocRef(handle.db, handle.uid).get());
    if (!snap.exists) return null;
    const data: unknown = snap.data();
    if (!data || typeof data !== 'object') return null;
    const v = data as Record<string, unknown>;
    if (v.ownerUid !== clean) return null;
    return {
      ownerUid: clean,
      schemaVersion: 1,
      updatedAtMs: typeof v.updatedAtMs === 'number' ? v.updatedAtMs : Date.now(),
      ...(typeof v.defaultModel === 'string' && v.defaultModel.length <= 200 ? { defaultModel: v.defaultModel } : {}),
      ...(() => {
        if (!v.chainOverrides || typeof v.chainOverrides !== 'object' || Array.isArray(v.chainOverrides)) return {};
        const out: Record<string, string> = {};
        for (const [k, val] of Object.entries(v.chainOverrides as Record<string, unknown>).slice(0, 32)) {
          if (k.length <= 64 && typeof val === 'string' && val.length <= 200) out[k] = val;
        }
        return { chainOverrides: out };
      })(),
    };
  } catch (err) {
    console.error('[user-key-pools] Failed to read preferences:', err);
    throw err; // C02-L5: write path must not treat failure as empty
  }
}
export async function readPreferences(uid: string | null | undefined): Promise<UserKeyPreferences | null> {
  return readPreferencesStrict(uid).catch(() => null);
}

export async function writePreferences(
  uid: string | null | undefined,
  prefs: { defaultModel?: string | null; chainOverrides?: Record<string, string> | null },
): Promise<void> {
  const clean = cleanUid(uid);
  if (!clean) throw new Error('A signed-in Google account is required to save preferences.');
  const handle = getCloudHandle(clean);
  if (!handle) throw new Error('Key pools are unavailable — cloud storage is not configured.');
  // Slice-05 L3: the write races the same 2500 ms rejecting timeout
  // as the reads (Fix 3) — a hung Firestore write must fail bounded
  // instead of hanging the API request indefinitely.
  const existing = await readPreferencesStrict(clean);
  const boundedModel = typeof prefs.defaultModel === 'string' ? prefs.defaultModel.slice(0, 200) : prefs.defaultModel;
  const nextDoc = {
    ownerUid: clean,
    schemaVersion: 1,
    updatedAtMs: Date.now(),
    ...((prefs.defaultModel !== undefined ? boundedModel : existing?.defaultModel)
      ? { defaultModel: prefs.defaultModel !== undefined ? boundedModel : existing?.defaultModel } : {}),
    ...((prefs.chainOverrides !== undefined ? prefs.chainOverrides : existing?.chainOverrides)
      ? { chainOverrides: Object.fromEntries(
          Object.entries((prefs.chainOverrides ?? existing?.chainOverrides) as Record<string, string>).slice(0, 32)
            .filter(([k, v]) => k.length <= 64 && typeof v === 'string' && v.length <= 200),
        ) } : {}),
  };
  // C02-L5: transactional read-modify-write when supported so
  // concurrent partial updates cannot drop each other's field;
  // full-doc set inside (removed chainOverrides stay removed).
  const ref = prefsDocRef(handle.db, handle.uid);
  if (typeof handle.db.runTransaction === 'function') {
    await getWithReadTimeout(handle.db.runTransaction(async (tx: Transaction) => {
      const snap = await tx.get(ref);
      const cur = snap.exists ? snap.data() as Record<string, unknown> : null;
      const merged = { ...nextDoc,
        ...(prefs.defaultModel === undefined && typeof cur?.defaultModel === 'string' ? { defaultModel: cur.defaultModel } : {}),
        ...(prefs.chainOverrides === undefined && cur?.chainOverrides && typeof cur.chainOverrides === 'object' ? { chainOverrides: cur.chainOverrides } : {}),
      };
      if (prefs.defaultModel === null) delete (merged as Record<string, unknown>).defaultModel;
      if (prefs.chainOverrides === null) delete (merged as Record<string, unknown>).chainOverrides;
      tx.set(ref, merged);
    }), firestoreTransactionTimeoutMsOverride ?? FIRESTORE_TRANSACTION_TIMEOUT_MS);
    return;
  }
  await getWithReadTimeout(ref.set(nextDoc));
}

// ---------------------------------------------------------------------------
// Restore gating + legacy claiming
// ---------------------------------------------------------------------------

/** The redeploy self-heal (restoreServerKeysFromLocal) must NEVER run
 * signed-out and must never seed one user's keys into another user's
 * pool: it may run only when a Google identity is present. The client
 * restore checks this before sending anything, and the server rejects
 * restore-flagged POSTs without an identity (see server.ts
 * POST /api/secrets). */
export function canRestoreServerKeys(uid: string | null | undefined): boolean {
  return cleanUid(uid) !== null;
}

export interface LegacyKeyStamp {
  addedBy?: string | null;
  googleSub?: string | null;
}

/**
 * Legacy claiming (pure helper — the file writes live in the JSON-pool
 * code): unstamped keys belong to the legacy owner. On first Google
 * sign-in, the keys this browser's owner added are claimed by exactly
 * that one account (stamped with its `uid`); keys owned by anyone else
 * are left untouched and never become visible to the new account. The
 * `ownerKey` is the caller's pairing owner ('legacy' for the legacy
 * owner); a key is claimable when its pairing stamp matches the caller
 * (unstamped/'legacy' keys belong to the legacy owner only).
 */
export function claimLegacyKeysForGoogleSub<T extends LegacyKeyStamp>(
  keys: T[],
  uid: string,
  ownerKey: string,
): { claimed: T[]; claimedCount: number } {
  const clean = cleanUid(uid);
  if (!clean) return { claimed: keys, claimedCount: 0 };
  let claimedCount = 0;
  const claimed = keys.map((k) => {
    if (k.googleSub) return k;
    const addedBy = k.addedBy ?? null;
    const isCallersOwn = (addedBy === null || addedBy === 'legacy')
      ? isOwnerPairing(ownerKey) // B02-H1
      : addedBy === ownerKey;
    if (!isCallersOwn) return k;
    claimedCount++;
    return { ...k, googleSub: clean };
  });
  return { claimed, claimedCount };
}
