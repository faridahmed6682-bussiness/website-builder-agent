// GitHub one-click connect — OAuth App flow + PAT fallback.
//
// Token storage: AES-256-GCM encrypted at rest. The token survives Render
// redeploys: when cloud storage is configured (Firebase Admin SDK —
// FIREBASE_SERVICE_ACCOUNT_JSON + AGENT_FIRESTORE_UID, see
// server/agent/durableMemory.ts), the encrypted token lives in Firestore at
// nexus_users/{uid}/server/githubToken and is read from there first. When
// cloud is not configured it falls back to the local file
// data/github-token.enc.json (which a Render redeploy wipes — reconnect
// once after enabling cloud, and it persists from then on).
// The encryption key, in order: (1) derived with SHA-256, domain-separated,
// from SERVER_AUTH_TOKEN (already in Render env vars, survives redeploys);
// (2) env GITHUB_TOKEN_ENCRYPTION_KEY (64 hex chars or base64 32 bytes);
// (3) a machine-local key generated once and kept in data/github-enc-key
// (never committed — data/ is gitignored). Decryption tries each candidate
// key in order, so a token encrypted under an older key stays readable.
// The token value is NEVER logged, NEVER returned by any endpoint, and NEVER
// embedded in a URL (unlike the legacy /api/github/sync git-remote approach).
//
// Multi-user (Feature B): every token function takes an optional
// `pairingId` (null = the legacy/default user, exact current behaviour).
// A pairing id (see server/auth.ts resolvePairingId) gets its own slot —
// Firestore `nexus_users/{uid}/githubTokens/{pairingId}` or local file
// `data/github-token-{pairingId}.enc.json`. The encryption key does NOT
// depend on the pairing, so a token encrypted under the legacy path
// decrypts under a pairing path. HARD rule: one pairing's stored token is
// NEVER used for another pairing's deploy — the read/write paths below
// always resolve the slot from the given pairingId and never fall back
// to a different pairing's slot.
//
// C1b (Pass 2 Critical, sibling of the C1 github_import mint gate):
// the LEGACY slot and the GITHUB_TOKEN env var are the OWNER's
// credential, and "no pairing" used to select them — any cookie-less
// or malformed-pairing caller resolved the owner's token through
// every GitHub tool, push/deploy, status and connection door. Token
// RESOLUTION (getGitHubTokenWithError / getGitHubConnection /
// disconnectGitHubToken below) is therefore pairing-bound at this
// shared point, so a future caller cannot forget the gate: a
// null/malformed/revoked pairing resolves NOTHING, a valid non-owner
// (or unknown) pairing resolves only its own slot, and only a
// recorded owner pairing (pairingRegistry.isOwnerPairing) may fall
// through to the legacy stored token and then the env var. Storing is
// gated the same way (storeGitHubToken below): a null/malformed/
// revoked pairing cannot WRITE the legacy slot either — otherwise a
// cookie-less connect-pat/OAuth caller could plant its own token
// where the owner pairing's fallthrough would pick it up. Only the
// raw read/delete slot primitives stay slot-addressed for the
// revoke flows and tests; they are not a resolution door.
import crypto from 'node:crypto';
import fs from 'fs/promises';
import path from 'path';
import type { Firestore } from 'firebase-admin/firestore';
import { loadOctokit } from './lazyDeps.ts';
import { getCloudUid, getFirestoreDb } from './durableMemory.ts';
import { isOwnerPairing, isPairingRevoked } from './pairingRegistry.ts';
import { getWithReadTimeout } from './userKeyPools.ts';
import { isDeployedEnvironment, unlinkIfExists } from './googleSignIn.ts';
import { atomicWriteFile } from './atomicFile.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const TOKEN_FILE = path.join(DATA_DIR, 'github-token.enc.json');
const KEY_FILE = path.join(DATA_DIR, 'github-enc-key');

/** A pairing id is a 128-bit random hex id minted at pair time (see
 * server/auth.ts). Anything else is not a pairing — it selects NO
 * slot at resolution time (C1b), never the legacy one. */
const PAIRING_ID_RE = /^[0-9a-f]{32}$/;
export function normalizePairingId(value: string | null | undefined): string | null {
  return typeof value === 'string' && PAIRING_ID_RE.test(value) ? value : null;
}

/** C1b: who may resolve a GitHub token, and how far the fallthrough
 * may go. Null = no access at all (null/malformed/revoked pairing —
 * in particular NOT the legacy slot and NOT the env var, which are
 * the owner's credential). `mayUseLegacy` is true only for a
 * recorded owner pairing: its own slot first, then the legacy stored
 * token, then GITHUB_TOKEN. A valid non-owner or unknown pairing
 * resolves its own slot only. Never derive this from
 * ownerKeyForPairing/isOwnerKey — null maps to the legacy owner key
 * there, which is exactly the hole being closed. */
function githubTokenAccess(
  pairingId: string | null | undefined,
): { pairing: string; mayUseLegacy: boolean } | null {
  const pairing = normalizePairingId(pairingId ?? null);
  if (pairing === null) return null;
  if (isPairingRevoked(pairing)) return null;
  return { pairing, mayUseLegacy: isOwnerPairing(pairing) };
}

/** Local token file for a pairing: the legacy file for null, a per-pairing
 * file otherwise. The id is validated above, so it is safe in a filename. */
function tokenFileFor(pairingId: string | null): string {
  return pairingId ? path.join(DATA_DIR, `github-token-${pairingId}.enc.json`) : TOKEN_FILE;
}

export type GitHubTokenSource = 'oauth' | 'pat' | 'env';

export interface GitHubConnectionMeta {
  source: GitHubTokenSource;
  login: string;
  avatarUrl?: string;
  createdAt: string;
  /** R2-P2-S06-L11: the OAuth App client id that issued this token
   * (oauth source only), recorded at connect time so disconnect can
   * tell a genuinely-revoked token (404 from the issuing app) from
   * a token issued by a different/rotated app (404, still live). */
  oauthClientId?: string;
  /** R2-P2-S06-L11: connect-time warning for the caller (e.g. the
   * token could only be saved to the local file). Never persisted. */
  warning?: string;
}

interface StoredTokenFile {
  iv: string;
  tag: string;
  data: string;
  meta: GitHubConnectionMeta;
}

/** One stored-token read, with its failure carried alongside the
 * result (M1, 2026-12-09): the read error used to live in the
 * module-level `lastTokenReadError`, so two concurrent reads for
 * different pairings could cross-contaminate — request A (stored
 * token undecryptable) set the error while request B reset it, and
 * A's caller then fell through to the GITHUB_TOKEN env fallback
 * (the D15 outcome). Callers use `error` from THIS read only; the
 * module variable survives solely as the backwards-compatible
 * getGitHubTokenReadError() getter for existing tests. */
export interface StoredGitHubTokenResult {
  token: string | null;
  meta: GitHubConnectionMeta | null;
  /** Why no token could be read, when known (malformed/decrypt).
   * Null = no stored token, or the read succeeded. */
  error: string | null;
}

// ---------------------------------------------------------------------------
// Encryption key
// ---------------------------------------------------------------------------

function parseKey(value: string): Buffer | null {
  const v = value.trim();
  try {
    if (/^[0-9a-fA-F]{64}$/.test(v)) return Buffer.from(v, 'hex');
    const b = Buffer.from(v, 'base64');
    if (b.length === 32) return b;
  } catch {
    return null;
  }
  return null;
}

/**
 * Derive the token-encryption key from the server auth token: SHA-256,
 * domain-separated, so the derived key is usable only for this purpose
 * and cannot be confused with the server token itself. SERVER_AUTH_TOKEN
 * already lives in Render env vars and survives redeploys, so a token
 * encrypted with this key stays decryptable after a redeploy. Returns
 * null when no server token is configured.
 */
export function deriveGitHubTokenKey(serverToken: string): Buffer | null {
  const t = (serverToken || '').trim();
  if (!t) return null;
  return crypto.createHash('sha256').update(`nexus-github-token-enc-v1:${t}`).digest();
}

/** Read the machine-local key file if it exists. Never generates one. */
async function readExistingFileKey(): Promise<Buffer | null> {
  try {
    const existing = await fs.readFile(KEY_FILE, 'utf-8');
    return parseKey(existing);
  } catch {
    return null;
  }
}

/** Minimum SERVER_AUTH_TOKEN length for it to double as the
 * token-encryption key source (R2-P2-S06-L8 — mirrors
 * MIN_SERVER_AUTH_TOKEN_LENGTH in server/auth.ts): a short
 * human-chosen token makes a leaked ciphertext brute-forceable
 * offline. Decryption still tries a legacy short-token derivation
 * so an already-stored token stays readable; only ENCRYPTION
 * refuses it. */
export const MIN_SERVER_TOKEN_FOR_ENCRYPTION = 32;

/** R2-P2-S06-L6: in-flight file-key generation, shared by
 * concurrent first stores — two unserialised generations could
 * pick different keys, last write wins, and the token encrypted
 * under the loser was orphaned. Cleared when the attempt settles. */
let fileKeyPromise: Promise<Buffer> | null = null;
function getOrCreateFileKey(): Promise<Buffer> {
  if (!fileKeyPromise) {
    fileKeyPromise = createFileKey().finally(() => { fileKeyPromise = null; });
  }
  return fileKeyPromise;
}

/** Machine-local key: read the existing file key, or generate + persist one. */
async function createFileKey(): Promise<Buffer> {
  const existing = await readExistingFileKey();
  if (existing) return existing;
  await fs.mkdir(DATA_DIR, { recursive: true });
  // A key file that exists but is unparseable is handled by the caller
  // path below (readExistingFileKey returns null, but the file is still
  // there) — preserve it before overwriting, as before (D15).
  try {
    await fs.access(KEY_FILE);
    const backup = `${KEY_FILE}.corrupt-${String(Date.now())}`;
    await fs.rename(KEY_FILE, backup).catch((e: unknown) => { console.error('[github-auth] Could not preserve corrupt encryption key as ' + backup + ':', e); });
    console.error(`[github-auth] GitHub encryption key file is corrupt (unparseable) — preserved as ${backup}; generating a new key. Any stored GitHub token encrypted with the old key can no longer be decrypted and must be reconnected.`);
  } catch {
    // No key file at all — generate one below.
  }
  const generated = crypto.randomBytes(32);
  await fs.writeFile(KEY_FILE, generated.toString('hex'), { mode: 0o600 });
  return generated;
}

/**
 * Primary key for ENCRYPTING (first write wins the key choice):
 * derived-from-SERVER_AUTH_TOKEN > GITHUB_TOKEN_ENCRYPTION_KEY env >
 * machine-local file.
 */
async function getPrimaryEncryptionKey(): Promise<Buffer> {
  const serverToken = (process.env.SERVER_AUTH_TOKEN || '').trim();
  if (serverToken && serverToken.length < MIN_SERVER_TOKEN_FOR_ENCRYPTION) {
    console.error('[github-auth] SERVER_AUTH_TOKEN is set but shorter than 32 characters — refusing to derive the GitHub token encryption key from it (a short token is brute-forceable offline). Set a long random SERVER_AUTH_TOKEN; using the next key source meanwhile.');
  } else {
    const derived = deriveGitHubTokenKey(serverToken);
    if (derived) return derived;
  }
  const envKey = process.env.GITHUB_TOKEN_ENCRYPTION_KEY;
  if (envKey) {
    const parsed = parseKey(envKey);
    if (parsed) return parsed;
    console.warn('[github-auth] GITHUB_TOKEN_ENCRYPTION_KEY is set but not a 32-byte hex/base64 value; ignoring it.');
  }
  return getOrCreateFileKey();
}

/**
 * All candidate keys for DECRYPTING, in priority order, deduplicated.
 * A token encrypted under an older key (e.g. the file key, before the
 * server-token derivation existed) stays readable. Never generates a
 * file key — only reads one that already exists.
 */
async function getDecryptionKeys(): Promise<Buffer[]> {
  const out: Buffer[] = [];
  const push = (b: Buffer | null): void => {
    if (b && !out.some((x) => x.equals(b))) out.push(b);
  };
  push(deriveGitHubTokenKey(process.env.SERVER_AUTH_TOKEN || ''));
  const envKey = process.env.GITHUB_TOKEN_ENCRYPTION_KEY;
  if (envKey) push(parseKey(envKey));
  push(await readExistingFileKey());
  return out;
}

/** Try each candidate key in order; null when none decrypts the payload. */
function tokenAad(pairingId: string | null, meta: GitHubConnectionMeta): Buffer {
  // B10-L8 + Pass3 C10-L9: bind ciphertext to slot + ALL meta
  // (avatarUrl/createdAt included — they were transplantable).
  return Buffer.from(`github-token-v2|${pairingId ?? 'legacy'}|${meta.source}|${meta.login}|${meta.oauthClientId ?? ''}|${meta.avatarUrl ?? ''}|${meta.createdAt}`, 'utf8');
}
function legacyTokenAad(pairingId: string | null, meta: GitHubConnectionMeta): Buffer {
  return Buffer.from(`github-token|${pairingId ?? 'legacy'}|${meta.source}|${meta.login}|${meta.oauthClientId ?? ''}`, 'utf8');
}
/** Decrypt trying current AAD, then legacy AAD, then no-AAD.
 * `legacy` marks records that must be re-encrypted under the
 * current AAD (Pass3 C10-L9 migration). */
function tryDecryptRecord(stored: StoredTokenFile, keys: Buffer[], pairingId: string | null = null): { token: string; legacy: boolean } | null {
  for (const key of keys) {
    try {
      return { token: decryptToken(key, stored, tokenAad(pairingId, stored.meta)), legacy: false };
    } catch { /* try legacy forms below */ }
    try {
      return { token: decryptToken(key, stored, legacyTokenAad(pairingId, stored.meta)), legacy: true };
    } catch { /* try no-AAD below */ }
    try {
      return { token: decryptToken(key, stored), legacy: true };
    } catch {
      // Wrong key for this payload — try the next candidate.
    }
  }
  return null;
}
const aadMigrationsInFlight = new Set<string>();
/** Best-effort re-encryption of a legacy-AAD/no-AAD record under
 * the current AAD, in the same store it was read from. */
function migrateLegacyTokenRecord(token: string, meta: GitHubConnectionMeta, pairingId: string | null, fromCloud: boolean): void {
  const slot = pairingId ?? 'legacy';
  if (aadMigrationsInFlight.has(slot)) return;
  aadMigrationsInFlight.add(slot);
  void (async () => {
    try {
      const key = await getPrimaryEncryptionKey();
      const file: StoredTokenFile = { ...encryptToken(key, token, tokenAad(pairingId, meta)), meta };
      if (fromCloud && getCloudHandle()) {
        await writeTokenToFirestore(file, pairingId);
      } else {
        await fs.mkdir(DATA_DIR, { recursive: true });
        await atomicWriteFile(tokenFileFor(pairingId), JSON.stringify(file, null, 2));
        await fs.chmod(tokenFileFor(pairingId), 0o600).catch(() => {});
      }
    } catch (err) {
      console.error('[github-auth] Legacy token AAD migration failed (record still readable):', err);
    } finally {
      aadMigrationsInFlight.delete(slot);
    }
  })();
}

function encryptToken(key: Buffer, token: string, aad?: Buffer): { iv: string; tag: string; data: string } {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) cipher.setAAD(aad);
  const data = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

function decryptToken(key: Buffer, stored: StoredTokenFile, aad?: Buffer): string {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(stored.iv, 'base64'));
  if (aad) decipher.setAAD(aad);
  decipher.setAuthTag(Buffer.from(stored.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(stored.data, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

// ---------------------------------------------------------------------------
// Firestore persistence (survives Render redeploys — the local data/ disk
// does not). Same doc convention as durableMemory.ts: under
// nexus_users/{uid}/..., never writing the {uid} doc itself.
// ---------------------------------------------------------------------------
const FIRESTORE_COLLECTION = 'server';
const FIRESTORE_DOC_ID = 'githubToken';
/** Per-pairing tokens live in their own collection (same doc shape as the
 * legacy doc, keyed by the pairing id). */
const FIRESTORE_PAIRING_COLLECTION = 'githubTokens';

interface CloudHandle {
  db: Firestore;
  uid: string;
}

/**
 * Test-only cloud override (see server/agent/__tests__/test-github-token-persist.ts).
 * When set, the Firestore read/write/delete below use this handle instead
 * of the env-gated Admin SDK. Production never sets it.
 */
let cloudOverride: CloudHandle | null = null;
export function setCloudHandleForTests(handle: CloudHandle | null): void {
  cloudOverride = handle;
}

function getCloudHandle(): CloudHandle | null {
  if (cloudOverride) return cloudOverride;
  const db = getFirestoreDb();
  const uid = getCloudUid();
  if (!db || !uid) return null;
  return { db, uid };
}

/** Firestore doc ref for a pairing's token: the legacy doc for null, the
 * per-pairing doc otherwise. */
function tokenDocRef(db: Firestore, uid: string, pairingId: string | null) {
  if (pairingId) {
    return db.collection('nexus_users').doc(uid).collection(FIRESTORE_PAIRING_COLLECTION).doc(pairingId);
  }
  return db.collection('nexus_users').doc(uid).collection(FIRESTORE_COLLECTION).doc(FIRESTORE_DOC_ID);
}

function isStoredTokenFile(value: unknown): value is StoredTokenFile {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  const meta = v.meta as Record<string, unknown> | undefined;
  return (
    typeof v.iv === 'string' &&
    typeof v.tag === 'string' &&
    typeof v.data === 'string' &&
    !!meta &&
    typeof meta === 'object' &&
    (meta.source === 'oauth' || meta.source === 'pat') &&
    typeof meta.login === 'string' &&
    typeof meta.createdAt === 'string'
  );
}

/** Read the encrypted token from Firestore. Null token when cloud is
 * not configured or no doc exists. A doc that exists but cannot be
 * decrypted carries `error` and returns null without falling back —
 * a decrypt failure is a real problem, not "not connected" (D15).
 * A READ failure carries `error` too (R2-P1-S06-M1): the stored token
 * may be alive in Firestore but unreachable, and a null-with-no-error
 * read used to fall through to the legacy GITHUB_TOKEN env token —
 * the D15 wrong-account deploy, via a new path. The error rides in
 * the returned result (M1) — never in module state — so concurrent
 * reads for different pairings cannot see each other's failure. */
async function readTokenFromFirestore(pairingId: string | null): Promise<StoredGitHubTokenResult> {
  const handle = getCloudHandle();
  if (!handle) return { token: null, meta: null, error: null };
  try {
    // R2-P2-S06-M1: bound the read like the Google identity store —
    // a hung Firestore used to stall status/connect/disconnect/
    // deploy/revoke/unpair indefinitely. A timeout lands in the
    // catch below and surfaces as the read-error result.
    const snap = await getWithReadTimeout(tokenDocRef(handle.db, handle.uid, pairingId).get());
    if (!snap.exists) return { token: null, meta: null, error: null };
    const stored: unknown = snap.data();
    if (!isStoredTokenFile(stored)) {
      console.error('[github-auth] Firestore GitHub token doc is malformed.');
      return { token: null, meta: null, error: 'Stored GitHub token in Firestore is malformed. Reconnect GitHub.' };
    }
    const keys = await getDecryptionKeys();
    const record = tryDecryptRecord(stored, keys, pairingId);
    const token = record?.token ?? null;
    if (record?.legacy && token) migrateLegacyTokenRecord(token, stored.meta, pairingId, true);
    if (token === null || token === '') {
      // D15: a stored token that cannot be decrypted used to return null
      // silently — record the failure loudly and surface it via the
      // read result / /api/github/status instead. R2-P2-S06-L3: an
      // empty decrypted token is the same class — it used to read
      // as absent and reopen the env-token fallback.
      console.error('[github-auth] Firestore GitHub token is unreadable — decryption failed.');
      return { token: null, meta: null, error: 'Stored GitHub token could not be decrypted (key changed or doc corrupt). Reconnect GitHub.' };
    }
    return { token, meta: stored.meta, error: null };
  } catch (err) {
    // R2-P1-S06-M1: a Firestore READ failure is a real problem, not
    // "no token" — returning error: null here let the caller fall
    // through to the local file (normally absent) and then to the
    // legacy env token, deploying under the wrong account during a
    // Firestore blip. getGitHubTokenWithError refuses the env fallback
    // whenever this read carries an error, so callers fail loudly.
    console.error('[github-auth] Failed to read GitHub token from Firestore:', err);
    return { token: null, meta: null, error: 'Stored GitHub token could not be read — try again.' };
  }
}

/** Write the encrypted token to Firestore. Throws on failure — the
 * caller falls back to the local file so connecting still works. */
async function writeTokenToFirestore(file: StoredTokenFile, pairingId: string | null): Promise<void> {
  const handle = getCloudHandle();
  if (!handle) throw new Error('Cloud storage is not configured.');
  const meta: Record<string, unknown> = {
    source: file.meta.source,
    login: file.meta.login,
    createdAt: file.meta.createdAt,
  };
  if (file.meta.avatarUrl) meta.avatarUrl = file.meta.avatarUrl;
  if (file.meta.oauthClientId) meta.oauthClientId = file.meta.oauthClientId;
  // R2-P2-S06-M1: bound the write — a timeout rejects and the
  // caller falls back to the local file (with a warning, L11).
  await getWithReadTimeout(tokenDocRef(handle.db, handle.uid, pairingId).set({
    iv: file.iv,
    tag: file.tag,
    data: file.data,
    meta,
    schemaVersion: 1,
    updatedAtMs: Date.now(),
  }));
}

/** Delete the encrypted token from Firestore. Returns false when the
 * cloud delete failed (the caller must NOT delete the local file copy
 * then — see deleteStoredGitHubToken). True when there is no cloud
 * handle or the delete succeeded. */
async function deleteTokenFromFirestore(pairingId: string | null): Promise<boolean> {
  const handle = getCloudHandle();
  if (!handle) return true;
  try {
    // R2-P2-S06-M1: bound the delete — a timeout reads as a failed
    // delete, exactly like a rejected one.
    await getWithReadTimeout(tokenDocRef(handle.db, handle.uid, pairingId).delete());
    return true;
  } catch (err) {
    console.error('[github-auth] Failed to delete GitHub token from Firestore:', err);
    return false;
  }
}

/** Read the `x-oauth-scopes` header off an Octokit response (a plain
 * object or a Headers instance), case-insensitively. Null when the
 * header is absent or empty. */
function oauthScopesFromHeaders(headers: unknown): string[] | null {
  if (!headers || typeof headers !== 'object') return null;
  let raw: unknown;
  if (typeof (headers as Headers).get === 'function') {
    raw = (headers as Headers).get('x-oauth-scopes');
  } else {
    for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
      if (k.toLowerCase() === 'x-oauth-scopes') { raw = v; break; }
    }
  }
  if (typeof raw !== 'string' || !raw.trim()) return null;
  return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

/** L-R2-9: does this token carry the `repo` scope the push needs?
 * true (has it), false (provably lacks it), null (cannot tell —
 * fine-grained PATs and installation tokens do not expose scopes
 * through this header, so they are accepted here and fail loudly at
 * push time if they really lack access). Exported for the
 * /api/github/status route, which live-verifies the resolved token
 * and must apply the same scope check (R2-P1-S06-L4). */
export function tokenRepoScope(headers: unknown): boolean | null {
  const scopes = oauthScopesFromHeaders(headers);
  if (scopes === null) return null;
  return scopes.includes('repo');
}

// ---------------------------------------------------------------------------
// Store / read / delete
// ---------------------------------------------------------------------------

/** Connect flow entry point. C1b write gate, mirroring the resolution
 * gate: a null/malformed/revoked pairing stores NOTHING — it used to
 * select the legacy slot, so a cookie-less connect-pat or OAuth
 * callback overwrote the owner's legacy stored token with the
 * caller's own, which the owner pairing's legacy fallthrough would
 * then push/deploy with. A valid pairing (owner or not) stores into
 * its OWN slot only; the legacy slot is read-only legacy state now,
 * reachable solely through the owner fallthrough above. */
const githubSlotLocks = new Map<string, Promise<unknown>>();
async function withGitHubSlotLock<T>(pairingId: string | null, fn: () => Promise<T>): Promise<T> {
  // B10-L8: connect/disconnect for one pairing are serialised.
  const key = pairingId ?? 'legacy';
  const prev = githubSlotLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => { release = r; });
  const chained = prev.then(() => mine);
  githubSlotLocks.set(key, chained);
  await prev.catch(() => undefined);
  try { return await fn(); } finally {
    release();
    if (githubSlotLocks.get(key) === chained) githubSlotLocks.delete(key);
  }
}

export async function storeGitHubToken(
  token: string,
  source: 'oauth' | 'pat',
  pairingId?: string | null,
): Promise<GitHubConnectionMeta> {
  const access = githubTokenAccess(pairingId ?? null);
  if (!access) {
    throw new Error('Pair this browser first, then connect GitHub — a GitHub token can only be stored for a paired browser.');
  }
  return withGitHubSlotLock(access.pairing, () => writeStoredGitHubToken(token, source, access.pairing));
}

/** Test-only seam: seed the pre-C1b legacy slot (a token stored
 * before pairings existed) so tests can prove the gate around it.
 * Production code must use storeGitHubToken — nothing may write the
 * legacy slot at runtime any more. */
export async function storeLegacyGitHubTokenForTests(
  token: string,
  source: 'oauth' | 'pat',
): Promise<GitHubConnectionMeta> {
  return writeStoredGitHubToken(token, source, null);
}

/** Raw slot writer: `pairing` is an already-normalized pairing id,
 * or null for the legacy slot (test seeding only — see above). */
async function writeStoredGitHubToken(
  token: string,
  source: 'oauth' | 'pat',
  pairing: string | null,
): Promise<GitHubConnectionMeta> {
  const Octokit = await loadOctokit();
  const octokit = new Octokit({ auth: token, request: { timeout: 30_000 } });
  const userRes = await octokit.rest.users.getAuthenticated();
  const user = userRes.data;
  // L-R2-9: validate the `repo` scope at connect time, not mid-deploy.
  // A token with read-only / wrong scopes used to store as "connected"
  // and only fail later as a push error. The OAuth flow always requests
  // `scope: 'repo'`, so this bites the PAT path.
  if (tokenRepoScope(userRes.headers) === false) {
    throw new Error('This GitHub token does not have the `repo` scope — pushing needs it. Reconnect with a token that has repo scope (a PAT needs the repo checkbox ticked).');
  }
  // Pass1 A10-L7: fine-grained PATs expose no scopes header, so the
  // check above cannot tell — a token with NO repository access
  // stored as "connected" and failed at first push. Probe repo
  // visibility and warn (not refuse: the user may fix the token's
  // repo selection without reconnecting).
  let repoAccessWarning: string | undefined;
  if (tokenRepoScope(userRes.headers) === null) {
    try {
      const repos = await octokit.rest.repos.listForAuthenticatedUser({ per_page: 1 });
      if (!Array.isArray(repos.data) || repos.data.length === 0) {
        repoAccessWarning = 'GitHub connected, but this token cannot see any repository yet — if it is a fine-grained PAT, select the repositories it may access in GitHub Settings, or pushes will fail.';
      }
    } catch { /* cannot tell — do not block the connect */ }
  }
  const meta: GitHubConnectionMeta = {
    source,
    login: user.login,
    avatarUrl: user.avatar_url,
    createdAt: new Date().toISOString(),
    // R2-P2-S06-L11: remember which OAuth App issued the token.
    ...(source === 'oauth' && process.env.GITHUB_OAUTH_CLIENT_ID
      ? { oauthClientId: process.env.GITHUB_OAUTH_CLIENT_ID }
      : {}),
  };
  const key = await getPrimaryEncryptionKey();
  const enc = encryptToken(key, token, tokenAad(pairing, meta));
  const file: StoredTokenFile = { ...enc, meta };
  // One clear path per environment: Firestore when cloud is configured
  // (survives redeploys), the local file otherwise. If the Firestore
  // write fails, fall back to the file so connecting still works — the
  // token just will not survive a redeploy until cloud is reachable.
  let warning: string | undefined = repoAccessWarning;
  if (getCloudHandle()) {
    try {
      await writeTokenToFirestore(file, pairing);
      // One source of truth — drop any stale local copy.
      // R2-P2-S06-M5: a stale copy that cannot be removed would
      // resurrect after a later cloud delete — surface it instead
      // of swallowing the unlink failure.
      if (!(await unlinkIfExists(tokenFileFor(pairing)))) {
        warning = [warning, 'GitHub connected and saved to cloud storage, but a stale local token copy could not be removed — disconnect may need a retry.'].filter(Boolean).join(' ');
      }
      return warning ? { ...meta, warning } : meta;
    } catch (err) {
      console.error('[github-auth] Failed to persist GitHub token to Firestore; falling back to local file:', err);
      // R2-P2-S06-L11: the file fallback used to report plain
      // success — on a deployed host that token dies at the next
      // redeploy with no warning in the connect response.
      warning = [warning, 'GitHub connected, but the token could only be saved locally (cloud storage unreachable) — it will not survive a redeploy. Reconnect once cloud storage is back.'].filter(Boolean).join(' ');
    }
  } else if (isDeployedEnvironment()) {
    warning = [warning, 'GitHub connected, but the token was saved locally only (no cloud storage configured) — it will not survive a redeploy.'].filter(Boolean).join(' ');
  }
  await fs.mkdir(DATA_DIR, { recursive: true });
  await atomicWriteFile(tokenFileFor(pairing), JSON.stringify(file, null, 2));
  await fs.chmod(tokenFileFor(pairing), 0o600).catch(() => {});
  return warning ? { ...meta, warning } : meta;
}

/** Last stored-token read failure, if any (null = no token file, or the
 * last read succeeded). Set by readStoredGitHubToken on a parse/decrypt
 * failure — surfaced in /api/github/status instead of a silent null. */
let lastTokenReadError: string | null = null;
export function getGitHubTokenReadError(): string | null {
  return lastTokenReadError;
}

/** Read the stored token for a pairing, carrying any read failure
 * alongside the result (M1): callers decide from THIS read's
 * `error`, never from module state, so a concurrent read for
 * another pairing can neither clear nor invent this read's failure.
 * `error` is non-null only when a stored token exists but cannot be
 * parsed/decrypted; a missing token reads as `{ token: null, error:
 * null }`. */
export async function readStoredGitHubTokenWithError(pairingId?: string | null): Promise<StoredGitHubTokenResult> {
  const pairing = normalizePairingId(pairingId ?? null);
  // Firestore first when configured — it survives redeploys; the local
  // file is the fallback for installs without cloud storage.
  const cloud = await readTokenFromFirestore(pairing);
  if (cloud.token) return cloud;
  if (cloud.error) return cloud;
  let raw: string;
  try {
    raw = await fs.readFile(tokenFileFor(pairing), 'utf-8');
  } catch (err) {
    // R2-P2-S06-L3: only ENOENT means "no stored token yet". Any
    // other read failure (permissions, IO) used to read as absent
    // and reopen the legacy env-token fallback — the local-file
    // twin of the Firestore read-failure fix.
    if ((err as { code?: unknown })?.code === 'ENOENT') {
      return { token: null, meta: null, error: null };
    }
    console.error('[github-auth] Stored GitHub token file could not be read:', err);
    return { token: null, meta: null, error: 'Stored GitHub token could not be read — try again.' };
  }
  try {
    const stored: unknown = JSON.parse(raw);
    if (!isStoredTokenFile(stored)) throw new Error('Malformed stored token file.');
    const keys = await getDecryptionKeys();
    const record = tryDecryptRecord(stored, keys, pairing);
    const token = record?.token ?? null;
    if (record?.legacy && token) migrateLegacyTokenRecord(token, stored.meta, pairing, false);
    if (token === null || token === '') throw new Error('Decryption failed with every candidate key.');
    return { token, meta: stored.meta, error: null };
  } catch (err) {
    // D15: a stored token that cannot be decrypted used to return null
    // silently — the UI just said "not connected" while a token file sat
    // there unreadable. Record the failure loudly and surface it in the
    // read result / /api/github/status instead.
    console.error('[github-auth] Stored GitHub token is unreadable — decryption failed:', err);
    return { token: null, meta: null, error: 'Stored GitHub token could not be decrypted (key changed or file corrupt). Reconnect GitHub.' };
  }
}

export async function readStoredGitHubToken(pairingId?: string | null): Promise<{ token: string; meta: GitHubConnectionMeta } | null> {
  const read = await readStoredGitHubTokenWithError(pairingId ?? null);
  // Back-compat only: existing tests read the last error via
  // getGitHubTokenReadError(). No production caller consults the
  // module variable anymore (M1) — they use the returned `error`.
  lastTokenReadError = read.error;
  return read.token ? { token: read.token, meta: read.meta as GitHubConnectionMeta } : null;
}

/** R4-F3: delete the stored token. Returns true when the token is
 * gone from every store, false when the Firestore delete failed — in
 * that case the local file copy is KEPT (not deleted) and the caller
 * must report the failure instead of claiming success: the next
 * Firestore-first read would otherwise resurrect the "deleted" token
 * while the user was told Disconnect worked. */
export async function deleteStoredGitHubToken(pairingId?: string | null): Promise<boolean> {
  // R2-P2-S06-L2: an invalid id must never delete the legacy slot.
  if (pairingId && !normalizePairingId(pairingId)) return false;
  const pairing = normalizePairingId(pairingId ?? null);
  const cloudOk = await deleteTokenFromFirestore(pairing);
  if (!cloudOk) return false;
  // R2-P2-S06-M5: only ENOENT is "already gone" — another unlink
  // failure leaves a stale file that resurrects the token on the
  // next cloud-miss read, so the delete reports failure.
  return unlinkIfExists(tokenFileFor(pairing));
}

/** Message the UI must show after a PAT disconnect (R1 M1): a PAT
 * cannot be revoked via the API, so the token stays valid at GitHub
 * until the user deletes it there. */
export const PAT_DISCONNECT_MESSAGE =
  'Disconnected locally — your PAT is still valid at GitHub; delete it in GitHub Settings → Developer settings → Personal access tokens.';

/** Message the UI must show after an env-token disconnect (R2 L3-R):
 * there is no stored token to delete, so the server's GITHUB_TOKEN
 * env var stays live and the next status check reports connected
 * again — the user must unset it on the server to fully disconnect. */
export const ENV_DISCONNECT_MESSAGE =
  'Disconnected the stored token — the server\u2019s GITHUB_TOKEN env var is still set; unset it on the server to fully disconnect.';

/** Message the UI must show after a force disconnect (R2-P3-S06-L5):
 * the stored record was deleted without revocation confirmation, so
 * the token may still be valid at GitHub until revoked there. */
export const FORCE_DISCONNECT_MESSAGE =
  'Disconnected locally without revocation confirmation — the GitHub token may still be valid; revoke it in GitHub Settings → Applications → Authorized OAuth Apps.';

export interface GitHubDisconnectResult {
  success: boolean;
  /** Message the UI must show on success (the PAT warning). */
  message?: string;
  /** Why the disconnect did not happen; the token is still stored. */
  error?: string;
  /** R2-P3-S06-L5: revocation could not be confirmed — the UI may
   * offer an explicit force disconnect (delete without revocation
   * confirmation, with FORCE_DISCONNECT_MESSAGE). */
  forceAvailable?: boolean;
}

/**
 * Disconnect the stored GitHub token for a pairing (R1 M1/M2).
 *
 * - OAuth: revoke at GitHub FIRST. A failed revocation keeps the
 *   stored token and reports an error instead of `{ success: true }`
 *   — the local copy is the only handle on the token, and deleting
 *   it after a failed revoke would leave a live token with no way
 *   to retry revocation.
 * - PAT: PATs cannot be revoked via the API, so the stored token is
 *   deleted and the result carries PAT_DISCONNECT_MESSAGE, which the
 *   UI must show — the token stays valid at GitHub until deleted
 *   there. The stored-token deletion itself is unchanged.
 * - Env: when the connection source is the server's GITHUB_TOKEN env
 *   var (R2 L3-R) there is no stored token to delete — the env var
 *   stays live, so the result carries ENV_DISCONNECT_MESSAGE instead
 *   of a bare success the UI would render as "disconnected" while the
 *   next status check reports connected again. The env fallback is
 *   legacy-only, so a paired caller never gets this message.
 * - Coexistence (R3 M1): a stored token AND the env var can both be
 *   set. Deleting the stored token must not report a bare (or
 *   PAT-only) success while the env token keeps the connection live —
 *   the connection is re-read AFTER the delete, and when it is still
 *   connected via source 'env' the result carries
 *   ENV_DISCONNECT_MESSAGE (combined with PAT_DISCONNECT_MESSAGE
 *   when the deleted token was a PAT). The at-entry snapshot cannot
 *   decide this: it describes the stored token, not what survives it.
 * - A failed stored-token delete is reported, not claimed (the R4-F3
 *   rule the route already applied to the delete step).
 */
export async function disconnectGitHubToken(
  pairingId?: string | null,
  options?: { force?: boolean },
): Promise<GitHubDisconnectResult> {
  const access0 = githubTokenAccess(pairingId ?? null);
  if (!access0) return disconnectGitHubTokenInner(pairingId, options);
  return withGitHubSlotLock(access0.pairing, () => disconnectGitHubTokenInner(pairingId, options));
}

async function disconnectGitHubTokenInner(
  pairingId?: string | null,
  options?: { force?: boolean },
): Promise<GitHubDisconnectResult> {
  // R2-P3-S06-L5: explicit force disconnect — delete the stored
  // record(s) without revocation confirmation. Offered by the UI
  // only after a plain disconnect returned forceAvailable (a
  // client-mismatch/unconfirmed revocation, e.g. a pre-L11 record
  // with no recorded issuing app whose OAuth App is gone — plain
  // disconnect could never complete for it). The C1b access gate
  // below still applies; force never widens whose slots are touched.
  const force = options?.force === true;
  // C1b: disconnect is a resolution door too — a null/malformed/
  // revoked pairing must not revoke or delete the OWNER's legacy
  // stored token (it used to, by selecting the legacy slot).
  const access = githubTokenAccess(pairingId ?? null);
  if (!access) {
    return { success: false, error: 'GitHub is not connected for this browser pairing — pair this browser first, then disconnect.' };
  }
  const conn = await getGitHubConnection(access.pairing);
  // The stored tokens at entry are needed for the OAuth revoke below
  // and for the PAT warning. The env case is decided by the POST-delete
  // re-read (R3 M1), not by this snapshot. An owner pairing disconnects
  // BOTH its own slot and the legacy slot (C1b owner flow): deleting
  // only its own would resurrect the legacy connection on the next
  // read, the same coexistence trap as R3 M1.
  const entryReads = [
    await readStoredGitHubTokenWithError(access.pairing),
    ...(access.mayUseLegacy ? [await readStoredGitHubTokenWithError(null)] : []),
  ];
  // An entry that cannot be READ (decrypt/Firestore failure) might be
  // a live OAuth token: deleting it unrevoked would leave it valid
  // at GitHub with no handle left (R2-P1-S06-L3, extended to both
  // owner slots). Fail and keep everything so disconnect can retry.
  if (!force && entryReads.some((read) => read.error)) {
    return { success: false, forceAvailable: true, error: 'Could not confirm revocation of the GitHub OAuth token — the stored token could not be read, so the token is still valid and still stored. Try disconnecting again, or force disconnect to delete the stored record.' };
  }
  const storedEntries = entryReads
    .filter((read) => read.token !== null)
    .map((read) => ({ token: read.token as string, meta: read.meta as GitHubConnectionMeta }));
  const storedAtEntry = storedEntries[0] ?? null;
  // R2-P1-S06-L3: when the connection says OAuth but the stored entry
  // could not be read, revocation cannot be confirmed — fail instead
  // of deleting the stored copy and reporting success with a live
  // token at GitHub and no handle left to ever revoke it with.
  // The stored entry's own meta also decides the revoke
  // (R2-P1-S06-L4): getGitHubConnection now live-verifies a stored
  // token, so during a GitHub outage it reports not-connected for a
  // stored OAuth token — the revoke must still be attempted from the
  // stored record, or an outage would delete the token without
  // revoking it.
  if (!force && ((conn.connected && conn.source === 'oauth') || storedEntries.some((e) => e.meta.source === 'oauth'))) {
    if (!storedAtEntry) {
      return { success: false, forceAvailable: true, error: 'Could not confirm revocation of the GitHub OAuth token — the stored token could not be read, so the token is still valid and still stored. Try disconnecting again, or force disconnect to delete the stored record.' };
    }
    // C1b: revoke EVERY stored OAuth entry this disconnect deletes
    // (owner: own slot + legacy slot) — deleting one unrevoked would
    // leave a live token with no handle left to revoke it with.
    // R2-P2-S06-L11: each entry is revoked under its recorded
    // issuing OAuth App, and a client-mismatch 404 does not prove
    // the token is gone.
    for (const entry of storedEntries.filter((e) => e.meta.source === 'oauth')) {
      const revocation = await revokeOAuthToken(entry.token, entry.meta.oauthClientId);
      // M2 (2026-12-09): a token the user already revoked in GitHub
      // Settings answers 404 — there is nothing left to revoke, so
      // the stored record is deleted instead of leaving disconnect
      // permanently stuck (every retry failed the same way while
      // status kept reporting the dead token as connected). Only a
      // genuinely unconfirmed revocation (no OAuth App, 5xx,
      // network failure) keeps the token and reports an error.
      if (!revocation.revoked && !revocation.alreadyGone) {
        // R2-P2-S06-L11: a 404 from a different (rotated/recreated)
        // OAuth App, or with no recorded issuing app, does not prove
        // the token is gone — keep the record and say how to proceed
        // instead of deleting the only handle on a possibly-live token.
        if (revocation.clientMismatch) {
          return { success: false, forceAvailable: true, error: 'Could not confirm revocation of the GitHub OAuth token — it was issued by a different GitHub OAuth App than the one now configured (or its issuing app was never recorded), so it may still be valid and is still stored. Reconnect GitHub (which replaces it under the current app) then disconnect again, or force disconnect to delete the stored record.' };
        }
        return { success: false, forceAvailable: true, error: 'Could not revoke the GitHub OAuth token — GitHub did not confirm revocation, so the token is still valid and still stored. Try disconnecting again, or force disconnect to delete the stored record.' };
      }
      if (revocation.alreadyGone) {
        console.error('[github-auth] GitHub OAuth token was already revoked at GitHub (404) — deleting the stored record.');
      }
    }
  }
  const deletedOwn = await deleteStoredGitHubToken(access.pairing);
  const deletedLegacy = access.mayUseLegacy ? await deleteStoredGitHubToken(null) : true;
  const deleted = deletedOwn && deletedLegacy;
  if (!deleted) {
    return { success: false, error: 'Could not delete the stored GitHub token — the cloud store was unreachable and the token is still stored. Try disconnecting again.' };
  }
  // R3 M1: re-read the connection AFTER the delete instead of trusting
  // the at-entry snapshot — a stored token and GITHUB_TOKEN can
  // coexist, and only the post-delete read knows what is still live.
  const after = await getGitHubConnection(access.pairing);
  // R4 L2: the live re-read alone cannot decide the env warning — its
  // env branch returns `connected: false` on ANY Octokit throw, so a
  // disconnect during a GitHub outage would return a bare success
  // while GITHUB_TOKEN stays live (and the next status check, once
  // GitHub recovers, reports connected again). The env var's presence
  // decides the warning as well as the live re-read: for the owner
  // pairing (C1b: the only caller the env fallback applies to) a set
  // GITHUB_TOKEN means the env warning applies even when the live
  // check failed. A non-owner pairing never gets this message — the
  // env fallback is owner-only (see getGitHubToken /
  // getGitHubConnection).
  const envStillLive = (after.connected && after.source === 'env') ||
    (access.mayUseLegacy && Boolean(process.env.GITHUB_TOKEN?.trim()));
  const messages: string[] = [];
  // R2-P3-S06-L5: a forced delete of an OAuth (or unreadable)
  // record carries the still-valid warning, PAT-style.
  if (force && (storedEntries.some((e) => e.meta.source === 'oauth') || entryReads.some((read) => read.error))) {
    messages.push(FORCE_DISCONNECT_MESSAGE);
  }
  // R2-P1-S06-L4: the stored entry's meta also decides the PAT
  // warning — getGitHubConnection now live-verifies, so during a
  // GitHub outage it reports not-connected for a stored PAT and the
  // warning would be lost even though the token is deleted.
  if ((conn.connected && conn.source === 'pat') || storedEntries.some((e) => e.meta.source === 'pat')) {
    messages.push(PAT_DISCONNECT_MESSAGE);
  }
  if (envStillLive) {
    messages.push(ENV_DISCONNECT_MESSAGE);
  }
  if (messages.length > 0) {
    return { success: true, message: messages.join(' ') };
  }
  return { success: true };
}
/** Same resolution as getGitHubToken, but the stored-token read failure
 * rides in the returned `error` (M1) instead of the module-level
 * `lastTokenReadError` — the /api/github/status route used to read the
 * getter after getGitHubToken, which no longer sets module state, so a
 * stale error from another pairing/request could be reported here, or a
 * genuine decrypt failure could surface as plain "not connected". */
/**
 * L5 (pass3 S09): classify a GitHub connection-check failure. Only a
 * 401 proves the token dead/revoked. A 403 without rate-limit headers
 * is cannot-tell — SSO enforcement, abuse detection and secondary
 * rate limiting all answer 403 — and must not be reported as
 * "rejected — may have been revoked".
 */
export function classifyGitHubConnectionError(
  status: unknown,
  headers: Record<string, unknown> = {},
): 'rejected' | 'rate-limited' | 'cannot-tell' | 'unreachable' {
  if (status === 429) return 'rate-limited';
  if (status === 403
    && (String(headers['x-ratelimit-remaining'] ?? '') === '0'
      || headers['retry-after'] !== undefined)) return 'rate-limited';
  if (status === 401) return 'rejected';
  if (status === 403) return 'cannot-tell';
  return 'unreachable';
}

function connectionErrorClass(err: unknown): ReturnType<typeof classifyGitHubConnectionError> {
  const e = err as { status?: unknown; response?: { headers?: Record<string, unknown> } };
  return classifyGitHubConnectionError(e?.status, e?.response?.headers ?? {});
}

type GitHubVerifyResult =
  | { kind: 'ok'; login: string; avatarUrl?: string }
  | { kind: 'dead'; error: string }
  | { kind: 'transient'; error: string };

/** B10-L8: concurrent verifications of the same token share one
 * GitHub call (in-flight dedupe; no result cache, so a revocation
 * is never masked). Keyed by token hash, never the token itself. */
const verifyInFlight = new Map<string, Promise<GitHubVerifyResult>>();
/** Tokens PROVEN dead by a live check (hash → when). The unverified
 * spawn-time walk skips these, so a 401 refusal sticks without a
 * live call per spawn. */
const provenDeadTokenHashes = new Map<string, number>();
function tokenHash(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}
function isProvenDead(token: string): boolean {
  // Pass3 C10-L3: a proven-dead token stays proven dead until the
  // slot's token changes (a new token hashes differently) — the
  // old 10-minute expiry let MCP spawn with it again.
  return provenDeadTokenHashes.has(tokenHash(token));
}
function markProvenDead(token: string): void {
  provenDeadTokenHashes.set(tokenHash(token), Date.now());
  // Bounded: prune oldest entries (insertion order).
  while (provenDeadTokenHashes.size > 256) {
    const oldest = provenDeadTokenHashes.keys().next().value;
    if (oldest === undefined) break;
    provenDeadTokenHashes.delete(oldest);
  }
}
function verifyGitHubTokenLive(token: string, label: string): Promise<GitHubVerifyResult> {
  // Pass3 C10-L3 note: an ok-verdict cache was tried and removed —
  // it masked revocation/scope-loss within its TTL (status kept
  // reporting connected). In-flight dedupe above is the bound.
  const key = crypto.createHash('sha256').update(token).digest('hex');
  const existing = verifyInFlight.get(key);
  if (existing) return existing;
  const run = (async (): Promise<GitHubVerifyResult> => {
    try {
      const Octokit = await loadOctokit();
      const octokit = new Octokit({ auth: token, request: { timeout: 30_000 } });
      const userRes = await octokit.rest.users.getAuthenticated();
      if (tokenRepoScope(userRes.headers) === false) {
        return { kind: 'dead', error: `${label} does not have the \`repo\` scope — deploys need it. Reconnect GitHub with a token that has repo scope.` };
      }
      return { kind: 'ok', login: userRes.data.login, avatarUrl: userRes.data.avatar_url };
    } catch (err) {
      const cls = connectionErrorClass(err);
      if (cls === 'rejected') return { kind: 'dead', error: `${label} was rejected by GitHub (HTTP 401) — it may have been revoked. Reconnect GitHub.` };
      if (cls === 'rate-limited') return { kind: 'transient', error: `GitHub rate-limited the connection check — ${label} is not proven dead. Wait a few minutes and try again.` };
      if (cls === 'cannot-tell') return { kind: 'transient', error: `GitHub returned HTTP 403 for the token check — this is usually SSO enforcement, abuse detection, or throttling, and ${label} is not proven dead. Wait a few minutes, check SSO authorization, and try again.` };
      return { kind: 'transient', error: `GitHub could not be reached to verify ${label} — try again.` };
    }
  })();
  verifyInFlight.set(key, run);
  void run.finally(() => { if (verifyInFlight.get(key) === run) verifyInFlight.delete(key); });
  return run;
}

interface ResolvedGitHubCredential {
  token: string | null;
  source: GitHubTokenSource | null;
  login: string | null;
  avatarUrl?: string;
  createdAt?: string;
  error: string | null;
  storedToken: boolean;
  /** Token returned unverified because GitHub could not tell. */
  transient: boolean;
}

/** B10-M3: ONE resolution path for connection + token. Slots are
 * tried own → legacy (owner only) → env (owner only); a PROVEN-dead
 * token in ANY slot falls through to the next (the old split:
 * connection fell through, token resolution returned the dead
 * own-slot token; a dead legacy slot blocked env). The token
 * returned is the token that was verified (or, on a transient
 * cannot-tell, the first stored token with `transient` set —
 * connection reporting says not-connected, push fails loudly). */
async function resolveGitHubCredential(pairingId?: string | null): Promise<ResolvedGitHubCredential> {
  const none: ResolvedGitHubCredential = { token: null, source: null, login: null, error: null, storedToken: false, transient: false };
  const access = githubTokenAccess(pairingId ?? null);
  if (!access) return none;
  const slots: Array<string | null> = access.mayUseLegacy ? [access.pairing, null] : [access.pairing];
  let deadError: string | null = null;
  let sawStored = false;
  // Pass3 C10-L3: a transient verdict on one slot must not block
  // a later slot that verifies cleanly — remember the first
  // transient and keep walking.
  let firstTransient: ResolvedGitHubCredential | null = null;
  for (const slot of slots) {
    const stored = await readStoredGitHubTokenWithError(slot);
    if (stored.error) {
      // D15: decrypt/read failure never falls through silently.
      return { ...none, error: stored.error, storedToken: true };
    }
    if (!stored.token) continue;
    sawStored = true;
    const meta = stored.meta as GitHubConnectionMeta;
    const verdict = await verifyGitHubTokenLive(stored.token, 'The stored GitHub token');
    if (verdict.kind === 'ok') {
      return { token: stored.token, source: meta.source, login: verdict.login || meta.login, avatarUrl: verdict.avatarUrl ?? meta.avatarUrl, createdAt: meta.createdAt, error: null, storedToken: true, transient: false };
    }
    if (verdict.kind === 'transient') {
      firstTransient ??= { token: stored.token, source: meta.source, login: meta.login, avatarUrl: meta.avatarUrl, createdAt: meta.createdAt, error: verdict.error, storedToken: true, transient: true };
      continue;
    }
    markProvenDead(stored.token);
    deadError = verdict.error; // proven dead: fall through
  }
  if (!access.mayUseLegacy) {
    return firstTransient ?? { ...none, error: deadError, storedToken: sawStored };
  }
  const envToken = process.env.GITHUB_TOKEN?.trim();
  if (envToken) {
    const verdict = await verifyGitHubTokenLive(envToken, 'The GITHUB_TOKEN env token');
    if (verdict.kind === 'ok') {
      return { token: envToken, source: 'env', login: verdict.login, avatarUrl: verdict.avatarUrl, error: null, storedToken: sawStored, transient: false };
    }
    if (verdict.kind === 'transient') {
      return firstTransient ?? { token: envToken, source: 'env', login: null, error: verdict.error, storedToken: sawStored, transient: true };
    }
    markProvenDead(envToken);
    return firstTransient ?? { ...none, error: verdict.error, storedToken: sawStored };
  }
  return firstTransient ?? { ...none, error: deadError, storedToken: sawStored };
}

export async function getGitHubTokenWithError(pairingId?: string | null): Promise<{ token: { token: string; source: GitHubTokenSource } | null; error: string | null }> {
  const resolved = await resolveGitHubCredential(pairingId ?? null);
  if (resolved.token && resolved.source) {
    // Transient cannot-tell: token still returned, no credential error
    // (500/network fall through — only a proven-dead 401 refuses).
    return { token: { token: resolved.token, source: resolved.source }, error: null };
  }
  return { token: null, error: resolved.error };
}

export async function getGitHubToken(pairingId?: string | null): Promise<{ token: string; source: GitHubTokenSource } | null> {
  // Unverified slot walk (own → legacy → env) for spawn-time callers
  // (GitHub MCP): no live GitHub call per spawn. Verified resolution
  // with dead-slot fallthrough is getGitHubTokenWithError /
  // getGitHubConnection above (B10-M3).
  const access = githubTokenAccess(pairingId ?? null);
  if (!access) return null;
  const slots: Array<string | null> = access.mayUseLegacy ? [access.pairing, null] : [access.pairing];
  for (const slot of slots) {
    const stored = await readStoredGitHubTokenWithError(slot);
    if (stored.error) return null;
    if (stored.token && stored.meta && !isProvenDead(stored.token)) return { token: stored.token, source: stored.meta.source };
  }
  if (access.mayUseLegacy) {
    const envToken = process.env.GITHUB_TOKEN?.trim();
    if (envToken && !isProvenDead(envToken)) return { token: envToken, source: 'env' };
  }
  return null;
}

/** C06-M4: like getGitHubToken but distinguishes a transient
 * token-store read failure from "not connected" — folding the two
 * made a Firestore blip read as revocation on the MCP path. */
export async function getGitHubTokenWithTransientFlag(pairingId?: string | null): Promise<{ token: { token: string; source: GitHubTokenSource } | null; transientError: boolean }> {
  const access = githubTokenAccess(pairingId ?? null);
  if (!access) return { token: null, transientError: false };
  const slots: Array<string | null> = access.mayUseLegacy ? [access.pairing, null] : [access.pairing];
  for (const slot of slots) {
    const stored = await readStoredGitHubTokenWithError(slot);
    if (stored.error) return { token: null, transientError: true };
    if (stored.token && stored.meta && !isProvenDead(stored.token)) {
      return { token: { token: stored.token, source: stored.meta.source }, transientError: false };
    }
  }
  if (access.mayUseLegacy) {
    const envToken = process.env.GITHUB_TOKEN?.trim();
    if (envToken && !isProvenDead(envToken)) return { token: { token: envToken, source: 'env' }, transientError: false };
  }
  return { token: null, transientError: false };
}

export async function getGitHubConnection(pairingId?: string | null): Promise<
  | { connected: true; source: GitHubTokenSource; login: string; avatarUrl?: string; createdAt?: string }
  | { connected: false; error?: string; storedToken?: boolean }
> {
  const resolved = await resolveGitHubCredential(pairingId ?? null);
  if (resolved.token && resolved.source && !resolved.transient) {
    return {
      connected: true,
      source: resolved.source,
      login: resolved.login ?? '',
      avatarUrl: resolved.avatarUrl,
      createdAt: resolved.createdAt,
    };
  }
  return {
    connected: false,
    ...(resolved.error ? { error: resolved.error } : {}),
    ...(resolved.storedToken ? { storedToken: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// OAuth App flow
// ---------------------------------------------------------------------------

export function isOAuthConfigured(): boolean {
  return Boolean(process.env.GITHUB_OAUTH_CLIENT_ID && process.env.GITHUB_OAUTH_CLIENT_SECRET);
}

/**
 * Absolute OAuth callback URL. Fallback chain (R-HIGH-1):
 *   APP_URL → RENDER_EXTERNAL_URL → https://<request Host> → Origin.
 * Never rely on `Origin` for a navigation/redirect flow — browsers often
 * omit it on top-level navigations, and it is the least trustworthy of
 * the three. The Host header is used ONLY to build this absolute URL,
 * never for anything else. Localhost hosts get http://, anything else
 * gets https://.
 *
 * L-R2-12: with no APP_URL / RENDER_EXTERNAL_URL configured, a REMOTE
 * Host header is NOT trusted — a spoofed Host steers the post-OAuth
 * redirect (with the `?github=connected|error=` marker) to an attacker
 * host. The OAuth start is refused with a configuration error instead.
 * Localhost stays usable for local development, and a missing host
 * still falls back to Origin / a relative URL (same-origin, unsteerable).
 */
export function getOAuthCallbackUrl(reqOrigin: string, reqHost?: string): string {
  const appUrl = (process.env.APP_URL || '').replace(/\/$/, '');
  if (appUrl) return `${appUrl}/api/github/oauth/callback`;
  const renderUrl = (process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
  if (renderUrl) return `${renderUrl}/api/github/oauth/callback`;
  const host = (reqHost || '').trim();
  if (host) {
    // R4-F6: exact match on the bare host (port stripped) — the old
    // prefix check let `localhost.evil.com` / `127.0.0.1.evil.com`
    // count as local and steered the callback URL to an attacker host.
    // L2: an IPv6 loopback host arrives as `[::1]:3000` — splitting on
    // ':' turned it into `[`, which matched nothing and refused local
    // development over IPv6. Strip brackets first, then the port, and
    // accept `::1`. (A trailing-dot `localhost.` stays refused: the
    // R4-F6 test pins the exact bare-host match, and the slice asks
    // only for `::1`.)
    let bareHost = host.toLowerCase();
    if (bareHost.startsWith('[')) {
      const close = bareHost.indexOf(']');
      bareHost = close >= 0 ? bareHost.slice(1, close) : bareHost.slice(1);
    } else {
      bareHost = bareHost.split(':')[0];
    }
    const isLocal = bareHost === 'localhost' || bareHost === '127.0.0.1' || bareHost === '::1';
    if (!isLocal) {
      throw new Error('GitHub OAuth is not configured: set APP_URL (or RENDER_EXTERNAL_URL) to this site\'s public URL so the OAuth callback URL is fixed instead of trusting the request Host header.');
    }
    return `http://${host}/api/github/oauth/callback`;
  }
  const origin = (reqOrigin || '').replace(/\/$/, '');
  if (/^https?:\/\//i.test(origin)) return `${origin}/api/github/oauth/callback`;
  return '/api/github/oauth/callback';
}

// One-time state values (10 min expiry) to prevent CSRF on the callback.
// R-LOW-10: states live in memory AND in data/github-oauth-states.json,
// so a server restart between /oauth/start and /oauth/callback does not
// invalidate the state. Expired entries are pruned on every call.
const STATES_FILE = path.join(DATA_DIR, 'github-oauth-states.json');
/** R2 S01 M-6: an OAuth state is bound to the pairing that started the
 * flow, so the callback stores the token in THAT pairing's slot even
 * when it arrives without a pairing cookie. pairingId null = the flow
 * was started by the legacy owner (no pairing cookie). */
interface OAuthStateRecord { expiry: number; pairingId: string | null; ip?: string; }
/** RAM S10 (R05 U10): count cap — states had a 10-min TTL but no
 * bound on how many could be minted inside the window (and each
 * mint re-persists the whole map). Past the cap the earliest-expiry
 * state is evicted; that flow just re-clicks Connect. */
export const OAUTH_STATES_MAX_ENTRIES = 1000;
const oauthStates = new Map<string, OAuthStateRecord>();

/** Test-only: how many OAuth states are currently held. */
export function oauthStateCountForTests(): number {
  return oauthStates.size;
}
let oauthStatesLoadPromise: Promise<void> | null = null;

async function loadOAuthStates(): Promise<void> {
  if (!oauthStatesLoadPromise) {
    oauthStatesLoadPromise = (async () => {
      try {
        const raw = await fs.readFile(STATES_FILE, 'utf-8');
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          const now = Date.now();
          for (const [s, exp] of Object.entries(parsed)) {
            if (s.length > 128 || oauthStates.size >= OAUTH_STATES_MAX_ENTRIES) continue;
            // New format: { expiry, pairingId }. Old format (pre-R2): a
            // bare expiry number — loads as legacy-bound (pairingId null),
            // so a flow started just before the deploy still completes
            // into the legacy slot it started from.
            if (typeof exp === 'number' && exp > now) {
              oauthStates.set(s, { expiry: exp, pairingId: null });
            } else if (exp && typeof exp === 'object' && !Array.isArray(exp)) {
              const rec = exp as Record<string, unknown>;
              if (typeof rec.expiry === 'number' && rec.expiry > now) {
                // R2-P2-S06-L2: a persisted state bound to an invalid
                // pairing id is dropped, never loaded as legacy.
                if (typeof rec.pairingId === 'string' && rec.pairingId && !normalizePairingId(rec.pairingId)) continue;
                oauthStates.set(s, {
                  expiry: rec.expiry,
                  pairingId: typeof rec.pairingId === 'string' ? rec.pairingId : null,
                  ...(typeof rec.ip === 'string' && rec.ip.length <= 64 ? { ip: rec.ip } : {}),
                });
              }
            }
          }
        }
      } catch {
        // No persisted states yet (or corrupt — start empty; a corrupt
        // states file only costs a re-click on the connect button).
      }
    })();
  }
  await oauthStatesLoadPromise;
}

function pruneOAuthStates(): void {
  const now = Date.now();
  for (const [s, rec] of oauthStates) {
    if (rec.expiry <= now) oauthStates.delete(s);
  }
  // RAM S10: hard count cap — evict earliest-expiry first.
  while (oauthStates.size > OAUTH_STATES_MAX_ENTRIES) {
    let victim: string | undefined;
    let victimExpiry = Infinity;
    for (const [s, rec] of oauthStates) {
      if (rec.expiry < victimExpiry) { victim = s; victimExpiry = rec.expiry; }
    }
    if (victim === undefined) break;
    oauthStates.delete(victim);
  }
}

/** Serialises persistOAuthStates calls (L-R2-11): two concurrent
 * persists used to share one pid-only temp path, so interleaved writes
 * could leave a torn github-oauth-states.json and the next load started
 * empty (a user mid-OAuth got `invalid_state` and had to re-click
 * Connect). Each persist now writes its own unique temp file, and
 * persists run one at a time so the last write always holds the full
 * current map — no torn file, no lost state. */
let persistOAuthStatesQueue: Promise<void> = Promise.resolve();
async function persistOAuthStates(): Promise<void> {
  const run = persistOAuthStatesQueue.then(async () => {
    try {
      await fs.mkdir(DATA_DIR, { recursive: true });
      const obj: Record<string, OAuthStateRecord> = {};
      const now = Date.now();
      for (const [s, rec] of oauthStates) {
        if (rec.expiry > now) obj[s] = rec;
      }
      await atomicWriteFile(STATES_FILE, JSON.stringify(obj), { mode: 0o600 }); // C20-M12
    } catch (e) {
      console.error('[github-auth] Failed to persist OAuth states:', e);
    }
  });
  persistOAuthStatesQueue = run.catch(() => undefined);
  await run;
}

// Pass2 B28-M4: minting persisted the whole states file per state;
// coalesce mints within 250 ms into one write. Consume/burn stay
// immediate (single-use must survive a restart).
let persistDebounceTimer: ReturnType<typeof setTimeout> | null = null;
function persistOAuthStatesDebounced(): void {
  if (persistDebounceTimer) return;
  persistDebounceTimer = setTimeout(() => {
    persistDebounceTimer = null;
    void persistOAuthStates();
  }, 250);
  persistDebounceTimer.unref?.();
}

export async function newOAuthState(pairingId?: string | null, ipKey?: string): Promise<string> {
  // R2-P2-S06-L2: never bind a state to an invalid pairing id —
  // the callback would store the token into the legacy slot.
  if (pairingId && !normalizePairingId(pairingId)) {
    throw new Error('Invalid pairing id — refusing to start the GitHub OAuth flow.');
  }
  await loadOAuthStates();
  pruneOAuthStates();
  // A28-M5: per-pairing cap (3 live states) and refuse at the
  // global cap instead of evicting another pairing's flow.
  const bound = pairingId ?? null;
  let own = 0;
  let ownIp = 0;
  for (const rec of oauthStates.values()) {
    if (rec.pairingId === bound) own += 1;
    if (ipKey && rec.ip === ipKey) ownIp += 1;
  }
  if (own >= 3) throw new Error('Too many GitHub connect attempts in progress — please finish or wait a few minutes.');
  // Pass2 B28-M4: per-IP live-state cap — pairing rotation filled
  // the global 1,000-state cap and locked everyone out.
  if (ipKey && ownIp >= 10) throw new Error('Too many GitHub connect attempts from this network — please wait a few minutes.');
  if (oauthStates.size >= OAUTH_STATES_MAX_ENTRIES) {
    throw new Error('GitHub connect is busy right now — please try again in a few minutes.');
  }
  const state = crypto.randomBytes(24).toString('hex');
  oauthStates.set(state, { expiry: Date.now() + 10 * 60 * 1000, pairingId: pairingId ?? null, ...(ipKey ? { ip: ipKey } : {}) });
  persistOAuthStatesDebounced();
  return state;
}

export async function consumeOAuthState(state: string): Promise<boolean> {
  await loadOAuthStates();
  pruneOAuthStates();
  const rec = oauthStates.get(state);
  oauthStates.delete(state);
  await persistOAuthStates();
  return Boolean(rec && rec.expiry > Date.now());
}

/** Consume a state and return the pairing it was bound to (null = the
 * legacy owner started the flow). `{ ok: false }` when the state is
 * unknown, expired, or already consumed — the callback must refuse
 * those outright instead of falling back to the pairing cookie (R2
 * S01 M-6: the cookie fallback is what let a replayed state land its
 * token in the legacy slot). */
export async function consumeOAuthStateOwner(
  state: string,
): Promise<{ ok: true; pairingId: string | null } | { ok: false }> {
  await loadOAuthStates();
  pruneOAuthStates();
  const rec = oauthStates.get(state);
  oauthStates.delete(state);
  await persistOAuthStates();
  if (!rec || rec.expiry <= Date.now()) return { ok: false };
  return { ok: true, pairingId: rec.pairingId };
}

/** Pass1 A10-H1/L5: validate a state WITHOUT consuming it. The
 * callback peeks first, checks the pairing-cookie binding, exchanges
 * the code, and only then consumes — a failed exchange no longer
 * burns the state, and a cookie mismatch can refuse (and burn) the
 * state before any token exists. */
export async function peekOAuthStateOwner(
  state: string,
): Promise<{ ok: true; pairingId: string | null } | { ok: false }> {
  await loadOAuthStates();
  pruneOAuthStates();
  const rec = oauthStates.get(state);
  if (!rec || rec.expiry <= Date.now()) return { ok: false };
  return { ok: true, pairingId: rec.pairingId };
}

/** Burn a state without using it (cookie-binding mismatch). */
export async function burnOAuthState(state: string): Promise<void> {
  await loadOAuthStates();
  if (oauthStates.delete(state)) await persistOAuthStates();
}

export function buildAuthorizeUrl(callbackUrl: string, state: string): string {
  const params = new URLSearchParams({
    client_id: process.env.GITHUB_OAUTH_CLIENT_ID || '',
    redirect_uri: callbackUrl,
    scope: 'repo',
    state,
  });
  return `https://github.com/login/oauth/authorize?${params.toString()}`;
}

export async function exchangeCodeForToken(code: string, redirectUri: string): Promise<string> {
  // ERR-H4: bound the OAuth exchange — a hung GitHub used to stall the login callback forever.
  const res = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    redirect: 'error', // Pass3 C17-L4: credentialed fixed-host leg
    signal: AbortSignal.timeout(30_000),
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: process.env.GITHUB_OAUTH_CLIENT_ID,
      client_secret: process.env.GITHUB_OAUTH_CLIENT_SECRET,
      code,
      redirect_uri: redirectUri,
    }),
  });
  // R-LOW-9: a non-JSON error body (e.g. an HTML error page) used to
  // throw a raw SyntaxError from res.json() — parse leniently and throw
  // the HTTP status instead, so the caller gets a usable message.
  const body = (await res.json().catch(() => null)) as { access_token?: string; error?: string; error_description?: string } | null;
  if (!res.ok || !body?.access_token) {
    throw new Error(body?.error_description || body?.error || `GitHub token exchange failed (HTTP ${String(res.status)})`);
  }
  return body.access_token;
}

/**
 * Revoke an OAuth App token at GitHub (DELETE /applications/:client_id/token).
 * PATs cannot be revoked via the API — the caller must tell the user to delete
 * the PAT in GitHub Settings. Returns whether GitHub confirmed the
 * revocation, and whether the token was already gone at GitHub (M2):
 * a 404 means the user already revoked it in GitHub Settings (or it
 * never existed) — the caller treats that as revoked and deletes the
 * stored record instead of leaving disconnect permanently stuck.
 */
export interface OAuthRevokeResult {
  revoked: boolean;
  /** True when GitHub answered 404 AND the configured client id is
   * the app that issued the token — the token is already gone. */
  alreadyGone: boolean;
  /** R2-P2-S06-L11: the token was issued by a different OAuth App
   * than the one configured (or the issuing app is unrecorded), so
   * a 404 proves nothing about the token still being live. */
  clientMismatch?: boolean;
}

export async function revokeOAuthToken(token: string, issuingClientId?: string): Promise<OAuthRevokeResult> {
  const clientId = process.env.GITHUB_OAUTH_CLIENT_ID;
  const clientSecret = process.env.GITHUB_OAUTH_CLIENT_SECRET;
  if (!clientId || !clientSecret) return { revoked: false, alreadyGone: false };
  // R2-P2-S06-L11: a known-different issuing app can never revoke
  // this token — do not even ask, and never read its 404 as gone.
  if (issuingClientId && issuingClientId !== clientId) {
    return { revoked: false, alreadyGone: false, clientMismatch: true };
  }
  try {
    const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    const res = await fetch(
      `https://api.github.com/applications/${encodeURIComponent(clientId)}/token`,
      {
        method: 'DELETE',
        redirect: 'error', // Pass3 C17-L4
        // ERR-H4: bound the revocation call (same 30 s as the token exchange).
        signal: AbortSignal.timeout(30_000),
        headers: {
          Authorization: `Basic ${basic}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
        body: JSON.stringify({ access_token: token }),
      },
    );
    if (res.status === 204) return { revoked: true, alreadyGone: false };
    if (res.status === 404) {
      // Only the issuing app's 404 proves the token is gone; with
      // no recorded issuing app (pre-L11 record) it is unconfirmed.
      return issuingClientId === clientId
        ? { revoked: false, alreadyGone: true }
        : { revoked: false, alreadyGone: false, clientMismatch: true };
    }
    return { revoked: false, alreadyGone: false };
  } catch {
    return { revoked: false, alreadyGone: false };
  }
}
