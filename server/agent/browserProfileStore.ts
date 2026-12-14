// Per-identity encrypted cookie/profile store for the Live Browser.
//
// Login persistence: cookies imported from the user's own browser
// (cookies.txt / Playwright storageState JSON) or captured from a live
// session are stored ENCRYPTED at rest, one profile per identity scope,
// and restored into that identity's live sessions so sites open signed
// in. Ported from the feat/login-persistence WIP (old base ec85691) and
// finished for the pass3 identity model — the WIP's single global
// "owner" identity would have shared one profile across every pairing
// that passed the live-browser gate, so it is NOT kept.
//
// Identity scope (browserProfileScopeId — computed server-side by the
// caller from the verified identity + pairing, NEVER from a
// client-supplied field):
//   - owner pool (owner pairing / legacy / verified admin) -> 'owner'
//     (the symmetric owner pool sessionOwnership.ownerMatches uses, so
//     the owner's browsers share one profile signed in or not);
//   - a signed-in visitor -> 'uid:<sha256(uid)>' (follows the account
//     across pairings; the raw uid never appears in a scope, file name,
//     Firestore doc id, or log);
//   - a signed-out visitor -> 'pairing:<pairingId>' (that browser only).
// A profile saved signed-out is merged into the uid profile the first
// time that pairing presents its stored Google identity
// (mergeBrowserProfiles, called by the routes) — never on a Bearer-only
// claim, so one account cannot absorb another browser's profile.
//
// Storage: the encrypted envelope lives in data/browser-profiles/
// <sha256(scope)>.enc.json (0600) AND, when Firestore is configured, in
// nexus_users/{cloudUid}/serverState/browser-profile-<hash prefix> via
// the durable-registries mirror — the same serverState home the other
// registries use, so a Render redeploy (ephemeral disk) restores it.
// Only ciphertext reaches Firestore or disk: {version, updatedAtMs,
// iv, tag, data} (AES-256-GCM). Deletes write a tombstone envelope to
// both homes so a deleted profile cannot resurrect from the cloud copy.
//
// Encryption key: BROWSER_PROFILE_ENCRYPTION_KEY when set (32-byte
// hex/base64; malformed fails loudly — setting or changing it orphans
// profiles encrypted under the old key), else the already-deployed
// KEY_POOL_ENCRYPTION_KEY, else a key derived from SERVER_AUTH_TOKEN
// (>= 32 chars, the fileStoreMirror precedent). The per-scope key is
// HKDF-derived from that primary, and the GCM AAD is the scope hash, so
// an envelope copied into another identity's slot fails to decrypt.
// With no durable env key, production refuses to store (an ephemeral
// file key would orphan every profile on redeploy); local dev falls
// back to a generated 0600 file key and status says durableKey: false.
//
// Cookie VALUES are never logged and never returned by the status/view
// API (domains, counts and expiry only). Values leave this module only
// via getCookiesForRestore, server-side, for injection into a live
// session owned by the same identity.
import crypto from 'node:crypto';
import fs from 'fs/promises';
import path from 'path';
import type { CloudMirror } from './cloudMirror.ts';

export interface BrowserCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** Epoch SECONDS; -1 = session cookie (no expiry). */
  expires: number;
  secure: boolean;
  httpOnly: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

interface BrowserProfileDomainStatus {
  domain: string;
  count: number;
  sessionCount: number;
  expiredCount: number;
  expiringSoonCount: number;
  /** ISO timestamps, null when every cookie is a session cookie.
   * earliestExpiry counts only unexpired cookies. */
  earliestExpiry: string | null;
  latestExpiry: string | null;
}

export interface BrowserProfileStatus {
  stored: boolean;
  total: number;
  sessionCount: number;
  expiredCount: number;
  /** Cookies expiring within 7 days (re-import soon). */
  expiringSoonCount: number;
  earliestExpiry: string | null;
  latestExpiry: string | null;
  updatedAt: string | null;
  /** True when the encryption key comes from a durable env var. */
  durableKey: boolean;
  /** Where the envelope read came from / will survive a redeploy. */
  storage: 'firestore' | 'file' | 'file-cloud-unavailable';
  /** Last write reached Firestore; null when Firestore is unconfigured. */
  cloudSynced: boolean | null;
  domains: BrowserProfileDomainStatus[];
}

export interface BrowserProfileImportResult {
  status: BrowserProfileStatus;
  imported: number;
  skippedExpired: number;
  skippedInvalid: number;
  /** Cookies dropped to stay within the count/size caps. */
  prunedOverCap: number;
}

export class BrowserProfileError extends Error {
  code: string;
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
  }
}

/** Worker inject cap (POST /api/browser/live/:sessionId/cookies). */
const MAX_PROFILE_COOKIES = 1000;
const MAX_VALUE_LENGTH = 8192;
/** Serialized-cookie budget: base64 ciphertext stays well under the
 * Firestore mirror's 900 KB document budget. */
const MAX_PROFILE_BYTES = 600_000;
const EXPIRING_SOON_MS = 7 * 24 * 60 * 60 * 1000;
const READ_CACHE_TTL_MS = 30_000;

function dataDir(): string {
  return process.env.BROWSER_PROFILE_DATA_DIR
    ? path.resolve(process.env.BROWSER_PROFILE_DATA_DIR)
    : path.resolve(process.cwd(), 'data');
}

function profilesDir(): string {
  return path.join(dataDir(), 'browser-profiles');
}

function keyFile(): string {
  return path.join(dataDir(), 'browser-profile-enc-key');
}

// ---------------------------------------------------------------------------
// Identity scope
// ---------------------------------------------------------------------------

export interface BrowserProfileIdentity {
  /** Server-verified Firebase uid, or null when signed out. */
  uid?: string | null;
  /** Verified admin (roleForEmail) — admins share the owner pool. */
  isAdmin?: boolean;
  /** ownerKeyForPairing(pairingId) for the caller. */
  ownerKey: string;
  /** isOwnerKey(ownerKey) — computed by the caller (sessionOwnership). */
  isOwnerKey: boolean;
}

/** The one scope rule (see header). Pure; unit-tested. */
export function browserProfileScopeId(identity: BrowserProfileIdentity): string {
  if (identity.isOwnerKey || identity.isAdmin) return 'owner';
  const uid = (identity.uid || '').trim();
  if (uid) return `uid:${crypto.createHash('sha256').update(uid, 'utf8').digest('hex')}`;
  return `pairing:${identity.ownerKey}`;
}

const SCOPE_RE = /^(owner|uid:[0-9a-f]{64}|pairing:[A-Za-z0-9_-]{1,128})$/;

function assertScope(scope: string): void {
  if (!SCOPE_RE.test(scope)) {
    throw new BrowserProfileError('Invalid browser profile identity.', 'BAD_SCOPE');
  }
}

function scopeHash(scope: string): string {
  return crypto.createHash('sha256').update(scope, 'utf8').digest('hex');
}

function profileFile(scope: string): string {
  return path.join(profilesDir(), `${scopeHash(scope)}.enc.json`);
}

// ---------------------------------------------------------------------------
// Encryption key
// ---------------------------------------------------------------------------

function parseKey(value: string): Buffer | null {
  const v = value.trim();
  if (/^[0-9a-fA-F]{64}$/.test(v)) return Buffer.from(v, 'hex');
  try {
    const b = Buffer.from(v, 'base64');
    if (b.length === 32) return b;
  } catch {
    return null;
  }
  return null;
}

/** Env-derived primary key, or null when no durable env key is set.
 * A set-but-malformed key throws: silently encrypting under a different
 * key would orphan every stored profile (userKeyPools precedent). */
function envPrimaryKey(): Buffer | null {
  for (const name of ['BROWSER_PROFILE_ENCRYPTION_KEY', 'KEY_POOL_ENCRYPTION_KEY'] as const) {
    const raw = process.env[name];
    if (raw) {
      const parsed = parseKey(raw);
      if (parsed) return parsed;
      throw new BrowserProfileError(
        `${name} is set but is not a 32-byte hex/base64 value — refusing to store browser logins under a fallback key. Fix the env var.`,
        'BAD_KEY_CONFIG',
      );
    }
  }
  const token = (process.env.SERVER_AUTH_TOKEN || '').trim();
  if (token.length >= 32) {
    return crypto.createHash('sha256').update(`nexus-browser-profile-primary-v1:${token}`).digest();
  }
  return null;
}

function hasDurableProfileKey(): boolean {
  try {
    return envPrimaryKey() !== null;
  } catch {
    return false;
  }
}

async function getPrimaryKey(): Promise<Buffer> {
  const envKey = envPrimaryKey();
  if (envKey) return envKey;
  if (process.env.RENDER || process.env.NODE_ENV === 'production') {
    throw new BrowserProfileError(
      'No durable encryption key is configured (set KEY_POOL_ENCRYPTION_KEY or BROWSER_PROFILE_ENCRYPTION_KEY) — refusing to store browser logins under an ephemeral key that a redeploy would orphan.',
      'NO_DURABLE_KEY',
    );
  }
  await fs.mkdir(dataDir(), { recursive: true });
  try {
    const existing = await fs.readFile(keyFile(), 'utf-8');
    const parsed = parseKey(existing);
    if (parsed) return parsed;
    const backup = `${keyFile()}.corrupt-${String(Date.now())}`;
    await fs.rename(keyFile(), backup).catch((e: unknown) => {
      console.error('[browser-profile] Could not preserve corrupt encryption key:', e);
    });
    console.error('[browser-profile] Encryption key file is corrupt — preserved as a .corrupt backup; generating a new key. Stored browser profiles encrypted with the old key must be re-imported.');
  } catch {
    // no key file yet — generate below
  }
  const generated = crypto.randomBytes(32);
  try {
    await fs.writeFile(keyFile(), generated.toString('hex'), { mode: 0o600, flag: 'wx' });
    return generated;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      const raced = parseKey(await fs.readFile(keyFile(), 'utf-8').catch(() => ''));
      if (raced) return raced;
    }
    throw err;
  }
}

/** Per-scope key: HKDF from the primary, so one scope's key material
 * never decrypts another scope's envelope even before the AAD check. */
async function scopeKey(scope: string): Promise<Buffer> {
  const primary = await getPrimaryKey();
  return Buffer.from(crypto.hkdfSync(
    'sha256',
    primary,
    'nexus-browser-profile-v1',
    scopeHash(scope),
    32,
  ));
}

// ---------------------------------------------------------------------------
// Cookie parsing / validation (pure — unit tested). Shape rules mirror
// browserWorker.validateLiveSessionCookies so a stored cookie can always
// be re-injected; anything the worker would refuse is refused at import.
// ---------------------------------------------------------------------------

const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,256}$/;
const DOMAIN_RE = /^\.?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

function normalizeCookieDomain(raw: string): string | null {
  const d = raw.trim().toLowerCase();
  if (!d || d.length > 253) return null;
  // A dotted domain is required (a bare public suffix like ".com" would
  // match every host under it on restore); localhost is the one
  // single-label exception, for local-dev sign-ins.
  if (d === 'localhost') return d;
  if (!DOMAIN_RE.test(d)) return null;
  return d;
}

/** Validate + normalize one cookie; null when unusable. Values are kept
 * verbatim (only length/charset-capped) — trimming would break sessions.
 * Empty values are deletion markers, never stored. */
function normalizeCookie(raw: Partial<BrowserCookie>): BrowserCookie | null {
  const name = typeof raw.name === 'string' ? raw.name : '';
  const value = typeof raw.value === 'string' ? raw.value : '';
  const domain = typeof raw.domain === 'string' ? normalizeCookieDomain(raw.domain) : null;
  if (!COOKIE_NAME_RE.test(name)) return null;
  if (!domain || !value || value.length > MAX_VALUE_LENGTH) return null;
  // eslint-disable-next-line no-control-regex -- deliberate control-char refusal, mirrors browserWorker
  if (/[;\u0000-\u001f\u007f]/.test(value)) return null;
  const expiresRaw = typeof raw.expires === 'number' && Number.isFinite(raw.expires) ? raw.expires : -1;
  // Playwright uses -1 for session; Netscape uses 0. Normalize both to -1.
  // Values past year 2100 are almost certainly milliseconds — convert.
  let expires = expiresRaw <= 0 ? -1 : Math.floor(expiresRaw);
  if (expires > 4102444800) expires = Math.floor(expires / 1000);
  if (expires > 4102444800) return null;
  const cookiePath = typeof raw.path === 'string' && raw.path.startsWith('/')
    && raw.path.length <= 512 && !/[\s\u0000-\u001f\u007f]/.test(raw.path) // eslint-disable-line no-control-regex -- deliberate, mirrors browserWorker
    ? raw.path
    : '/';
  const sameSite = raw.sameSite === 'Strict' || raw.sameSite === 'Lax' || raw.sameSite === 'None'
    ? raw.sameSite
    : undefined;
  return {
    name,
    value,
    domain,
    path: cookiePath,
    expires,
    // SameSite=None without Secure is rejected by Chromium on inject.
    secure: Boolean(raw.secure) || sameSite === 'None',
    httpOnly: Boolean(raw.httpOnly),
    ...(sameSite ? { sameSite } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parse an import payload: Netscape cookies.txt (incl. the `#HttpOnly_`
 * prefix written by "Get cookies.txt LOCALLY"), a JSON cookie array, or a
 * Playwright storageState object `{cookies: [...]}` (origins/localStorage
 * are not imported — cookies only).
 */
export function parseCookieImport(text: string): { cookies: BrowserCookie[]; invalid: number; truncated: number } {
  const trimmed = text.trim();
  if (!trimmed) return { cookies: [], invalid: 0, truncated: 0 };
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new BrowserProfileError('That JSON could not be parsed — paste a cookies.txt export or a storageState JSON.', 'BAD_IMPORT');
    }
    const list: unknown[] = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.cookies)
        ? parsed.cookies
        : [];
    if (list.length === 0) {
      throw new BrowserProfileError('No cookies found in that JSON — expected an array or {cookies: [...]}.', 'BAD_IMPORT');
    }
    const cookies: BrowserCookie[] = [];
    let invalid = 0;
    let truncated = 0;
    for (const item of list) {
      if (cookies.length >= MAX_PROFILE_COOKIES) { truncated++; continue; }
      if (!isRecord(item)) { invalid++; continue; }
      const c = normalizeCookie({
        name: typeof item.name === 'string' ? item.name : '',
        value: typeof item.value === 'string' ? item.value : '',
        domain: typeof item.domain === 'string' ? item.domain : '',
        path: typeof item.path === 'string' ? item.path : '/',
        expires: typeof item.expires === 'number' ? item.expires : -1,
        secure: item.secure === true,
        httpOnly: item.httpOnly === true,
        sameSite: item.sameSite === 'Strict' || item.sameSite === 'Lax' || item.sameSite === 'None'
          ? item.sameSite
          : undefined,
      });
      if (c) cookies.push(c); else invalid++;
    }
    return { cookies, invalid, truncated };
  }
  // Netscape cookies.txt: domain, includeSubdomains, path, secure, expires, name, value
  const cookies: BrowserCookie[] = [];
  let invalid = 0;
  let truncated = 0;
  for (const line of trimmed.split(/\r?\n/)) {
    const raw = line.trim();
    if (!raw) continue;
    let httpOnly = false;
    let body = raw;
    if (body.startsWith('#HttpOnly_')) {
      httpOnly = true;
      body = body.slice('#HttpOnly_'.length);
    } else if (body.startsWith('#')) {
      continue; // comment header
    }
    if (cookies.length >= MAX_PROFILE_COOKIES) { truncated++; continue; }
    const parts = body.split('\t');
    if (parts.length < 7) { invalid++; continue; }
    const [domain, , cookiePath, secure, expires, name, ...rest] = parts;
    const c = normalizeCookie({
      name: name || '',
      value: rest.join('\t'),
      domain: domain || '',
      path: cookiePath || '/',
      expires: Number(expires) || -1,
      secure: (secure || '').toUpperCase() === 'TRUE',
      httpOnly,
    });
    if (c) cookies.push(c); else invalid++;
  }
  return { cookies, invalid, truncated };
}

function isExpired(cookie: BrowserCookie, nowMs: number): boolean {
  return cookie.expires > 0 && cookie.expires * 1000 <= nowMs;
}

/** Host matches a cookie domain (exact or subdomain of a dotted domain). */
export function cookieMatchesHost(cookieDomain: string, host: string): boolean {
  const d = cookieDomain.replace(/^\./, '').toLowerCase();
  const h = host.toLowerCase();
  return h === d || h.endsWith(`.${d}`);
}

function cookieKey(c: BrowserCookie): string {
  return `${c.domain}\n${c.path}\n${c.name}`;
}

interface ProfileMeta {
  updatedAtMs: number | null;
  storage: BrowserProfileStatus['storage'];
  cloudSynced: boolean | null;
}

function statusFromCookies(cookies: BrowserCookie[], meta: ProfileMeta, nowMs: number): BrowserProfileStatus {
  const byDomain = new Map<string, BrowserCookie[]>();
  for (const c of cookies) {
    const list = byDomain.get(c.domain) ?? [];
    list.push(c);
    byDomain.set(c.domain, list);
  }
  const summarize = (list: BrowserCookie[]) => {
    let session = 0;
    let expired = 0;
    let soon = 0;
    let earliest: number | null = null;
    let latest: number | null = null;
    for (const c of list) {
      if (c.expires <= 0) { session++; continue; }
      const ms = c.expires * 1000;
      if (ms <= nowMs) { expired++; continue; }
      if (ms - nowMs <= EXPIRING_SOON_MS) soon++;
      earliest = earliest === null ? ms : Math.min(earliest, ms);
      latest = latest === null ? ms : Math.max(latest, ms);
    }
    return { session, expired, soon, earliest, latest };
  };
  const all = summarize(cookies);
  const domains: BrowserProfileDomainStatus[] = [...byDomain.entries()]
    .map(([domain, list]) => {
      const s = summarize(list);
      return {
        domain,
        count: list.length,
        sessionCount: s.session,
        expiredCount: s.expired,
        expiringSoonCount: s.soon,
        earliestExpiry: s.earliest === null ? null : new Date(s.earliest).toISOString(),
        latestExpiry: s.latest === null ? null : new Date(s.latest).toISOString(),
      };
    })
    .sort((a, b) => a.domain.localeCompare(b.domain));
  return {
    stored: cookies.length > 0,
    total: cookies.length,
    sessionCount: all.session,
    expiredCount: all.expired,
    expiringSoonCount: all.soon,
    earliestExpiry: all.earliest === null ? null : new Date(all.earliest).toISOString(),
    latestExpiry: all.latest === null ? null : new Date(all.latest).toISOString(),
    updatedAt: meta.updatedAtMs === null ? null : new Date(meta.updatedAtMs).toISOString(),
    durableKey: hasDurableProfileKey(),
    storage: meta.storage,
    cloudSynced: meta.cloudSynced,
    domains,
  };
}

// ---------------------------------------------------------------------------
// Encrypted envelope + file/Firestore homes
// ---------------------------------------------------------------------------

export interface BrowserProfileEnvelope {
  version: 1;
  updatedAtMs: number;
  /** Tombstone: profile deleted; both homes keep this so the cloud copy
   * cannot resurrect a deleted profile after a redeploy. */
  deleted?: true;
  /** Last explicit delete (whole profile or one domain), epoch ms.
   * Automatic capture-on-close from a tab opened at/before this time
   * is skipped, so closing a pre-delete tab cannot resurrect what the
   * user deleted; a tab opened after the delete captures normally. */
  lastDeleteAtMs?: number;
  iv?: string;
  tag?: string;
  data?: string;
}

/** Shape check for the Firestore mirror validator + file reads. */
function validateBrowserProfileEnvelope(value: unknown): BrowserProfileEnvelope | null {
  if (!isRecord(value) || value.version !== 1) return null;
  const updatedAtMs = value.updatedAtMs;
  if (typeof updatedAtMs !== 'number' || !Number.isFinite(updatedAtMs)
    || updatedAtMs < 0 || updatedAtMs > Date.now() + 300_000) return null;
  const lastDeleteRaw = value.lastDeleteAtMs;
  const lastDeleteAtMs = typeof lastDeleteRaw === 'number' && Number.isFinite(lastDeleteRaw)
    && lastDeleteRaw >= 0 && lastDeleteRaw <= Date.now() + 300_000
    ? lastDeleteRaw
    : undefined;
  if (value.deleted === true) {
    return { version: 1, updatedAtMs, deleted: true, ...(lastDeleteAtMs !== undefined ? { lastDeleteAtMs } : {}) };
  }
  const { iv, tag, data } = value;
  if (typeof iv !== 'string' || typeof tag !== 'string' || typeof data !== 'string') return null;
  if (iv.length > 64 || tag.length > 64 || data.length > 1_200_000) return null;
  return { version: 1, updatedAtMs, iv, tag, data, ...(lastDeleteAtMs !== undefined ? { lastDeleteAtMs } : {}) };
}

type MirrorFactory = (scopeHashHex: string) => CloudMirror<BrowserProfileEnvelope> | null;
let mirrorFactoryOverride: MirrorFactory | null = null;
const mirrorCache = new Map<string, CloudMirror<BrowserProfileEnvelope> | null>();

/** Test-only mirror injection (in-memory fake; production never sets it). */
export function setBrowserProfileMirrorForTests(factory: MirrorFactory | null): void {
  mirrorFactoryOverride = factory;
  mirrorCache.clear();
  readCache.clear();
}

async function getMirror(scope: string): Promise<CloudMirror<BrowserProfileEnvelope> | null> {
  const hash = scopeHash(scope);
  if (mirrorCache.has(hash)) return mirrorCache.get(hash) ?? null;
  let mirror: CloudMirror<BrowserProfileEnvelope> | null = null;
  if (mirrorFactoryOverride) {
    mirror = mirrorFactoryOverride(hash);
  } else {
    // Lazy: durableRegistries pulls the registries + firebase-admin;
    // unit tests of the pure store must not pay for (or cycle through) it.
    try {
      const { firestoreMirror } = await import('./durableRegistries.ts');
      mirror = firestoreMirror<BrowserProfileEnvelope>(
        `browser-profile-${hash.slice(0, 32)}`,
        validateBrowserProfileEnvelope,
      );
    } catch (err) {
      console.error('[browser-profile] Firestore mirror unavailable (file-only):', err instanceof Error ? err.message : 'unknown');
      mirror = null;
    }
  }
  mirrorCache.set(hash, mirror);
  return mirror;
}

// Serialize read-modify-write per scope so concurrent import/delete/
// capture cannot clobber each other (in-process; the Firestore mirror's
// version check is the cross-process guard).
const scopeLocks = new Map<string, Promise<unknown>>();
function withScopeLock<T>(scope: string, fn: () => Promise<T>): Promise<T> {
  const prev = scopeLocks.get(scope) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  scopeLocks.set(scope, run.catch(() => undefined));
  return run;
}

interface ReadResult {
  cookies: BrowserCookie[];
  meta: ProfileMeta;
  /** Last explicit delete time, or null. Pre-marker tombstones fall
   * back to their updatedAtMs (the delete time). */
  lastDeleteAtMs: number | null;
}

const readCache = new Map<string, { atMs: number; result: ReadResult }>();

async function readFileEnvelope(scope: string): Promise<BrowserProfileEnvelope | null> {
  let raw: string;
  try {
    raw = await fs.readFile(profileFile(scope), 'utf-8');
  } catch {
    return null;
  }
  try {
    return validateBrowserProfileEnvelope(JSON.parse(raw) as unknown);
  } catch {
    return null; // corrupt file: the cloud copy (if any) still stands
  }
}

async function writeFileEnvelope(scope: string, envelope: BrowserProfileEnvelope): Promise<void> {
  await fs.mkdir(profilesDir(), { recursive: true });
  const target = profileFile(scope);
  const tmp = `${target}.tmp-${String(process.pid)}-${crypto.randomBytes(4).toString('hex')}`;
  await fs.writeFile(tmp, JSON.stringify(envelope), { mode: 0o600 });
  await fs.rename(tmp, target);
}

async function decryptEnvelope(scope: string, envelope: BrowserProfileEnvelope): Promise<BrowserCookie[]> {
  if (envelope.deleted) return [];
  try {
    const key = await scopeKey(scope);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv ?? '', 'base64'));
    decipher.setAAD(Buffer.from(scopeHash(scope), 'utf8'));
    decipher.setAuthTag(Buffer.from(envelope.tag ?? '', 'base64'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(envelope.data ?? '', 'base64')),
      decipher.final(),
    ]).toString('utf8');
    const payload = JSON.parse(plain) as { cookies?: unknown };
    return (Array.isArray(payload.cookies) ? payload.cookies : [])
      .map((c) => (isRecord(c) ? normalizeCookie(c as Partial<BrowserCookie>) : null))
      .filter((c): c is BrowserCookie => c !== null);
  } catch (err) {
    if (err instanceof BrowserProfileError) throw err;
    // Never silently read as "no profile" — the user must know to
    // re-import, and a write must not clobber the unreadable envelope.
    console.error('[browser-profile] Stored profile is unreadable — decryption failed:', err instanceof Error ? err.message : 'unknown');
    throw new BrowserProfileError(
      'Saved browser logins could not be decrypted (encryption key changed or file corrupt). Delete the saved profile and import again.',
      'DECRYPT_FAILED',
    );
  }
}

/**
 * Read the profile, merging the file and Firestore homes by updatedAtMs
 * (cloud wins ties; a strictly newer file is pushed up, a newer cloud
 * envelope is written back to the file). When the cloud load fails the
 * outcome is "unknown", never "empty": reads with no local file and all
 * writes refuse rather than claim/overwrite an unseen profile.
 */
async function readProfile(scope: string, opts?: { forWrite?: boolean }): Promise<ReadResult> {
  assertScope(scope);
  if (!opts?.forWrite) {
    const cached = readCache.get(scope);
    if (cached && Date.now() - cached.atMs < READ_CACHE_TTL_MS) return cached.result;
  }
  const fileEnvelope = await readFileEnvelope(scope);
  const mirror = await getMirror(scope);
  let cloudEnvelope: BrowserProfileEnvelope | null = null;
  let cloudState: 'unconfigured' | 'empty' | 'record' | 'unknown' = 'unconfigured';
  if (mirror) {
    try {
      const loaded = mirror.loadWithOutcome
        ? await mirror.loadWithOutcome()
        : { outcome: 'record' as const, record: await mirror.load() };
      if (loaded.outcome === 'unknown') cloudState = 'unknown';
      else if (loaded.record) { cloudState = 'record'; cloudEnvelope = loaded.record.data; }
      else cloudState = 'empty';
    } catch {
      cloudState = 'unknown';
    }
  }
  if (cloudState === 'unknown' && (opts?.forWrite || !fileEnvelope)) {
    throw new BrowserProfileError(
      'Saved browser logins could not be checked right now (cloud store unreachable) — please try again in a moment.',
      'CLOUD_UNAVAILABLE',
    );
  }
  let chosen = fileEnvelope;
  let storage: ProfileMeta['storage'] = cloudState === 'unknown' ? 'file-cloud-unavailable' : 'file';
  let cloudSynced: boolean | null = mirror ? cloudState !== 'unknown' : null;
  const cloudWins = cloudEnvelope !== null
    && (!fileEnvelope || cloudEnvelope.updatedAtMs >= fileEnvelope.updatedAtMs);
  if (cloudWins) {
    chosen = cloudEnvelope;
    storage = 'firestore';
  }
  // Decrypt BEFORE any sync between homes: an envelope that does not
  // belong to this scope (copied file, wrong key) must never be pushed
  // into the other home, where it would poison later reads.
  const cookies = chosen ? await decryptEnvelope(scope, chosen) : [];
  if (cloudWins && cloudEnvelope
    && (!fileEnvelope || cloudEnvelope.updatedAtMs > fileEnvelope.updatedAtMs)) {
    await writeFileEnvelope(scope, cloudEnvelope).catch(() => undefined);
  } else if (!cloudWins && fileEnvelope && mirror && cloudState !== 'unknown'
    && (!cloudEnvelope || fileEnvelope.updatedAtMs > cloudEnvelope.updatedAtMs)) {
    // File holds a write the cloud has not seen (failed save / first
    // sync) — push it up now so the next redeploy keeps it.
    const saved = await mirror.save(fileEnvelope, fileEnvelope.updatedAtMs).catch(() => false);
    cloudSynced = saved !== false;
    storage = cloudSynced ? 'firestore' : 'file';
  }
  const result: ReadResult = {
    cookies,
    meta: {
      updatedAtMs: chosen && !chosen.deleted ? chosen.updatedAtMs : null,
      storage,
      cloudSynced,
    },
    lastDeleteAtMs: chosen ? (chosen.lastDeleteAtMs ?? (chosen.deleted ? chosen.updatedAtMs : null)) : null,
  };
  readCache.set(scope, { atMs: Date.now(), result });
  return result;
}

async function writeProfile(scope: string, cookies: BrowserCookie[], lastDeleteAtMs: number | null = null): Promise<ProfileMeta> {
  assertScope(scope);
  const updatedAtMs = Date.now();
  let envelope: BrowserProfileEnvelope;
  if (cookies.length === 0) {
    envelope = { version: 1, updatedAtMs, deleted: true, ...(lastDeleteAtMs !== null ? { lastDeleteAtMs } : {}) };
  } else {
    const plain = JSON.stringify({ cookies });
    if (Buffer.byteLength(plain, 'utf8') > MAX_PROFILE_BYTES) {
      throw new BrowserProfileError('That profile is too large to store — delete a domain and try again.', 'PROFILE_TOO_LARGE');
    }
    const key = await scopeKey(scope);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(scopeHash(scope), 'utf8'));
    const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    envelope = {
      version: 1,
      updatedAtMs,
      ...(lastDeleteAtMs !== null ? { lastDeleteAtMs } : {}),
      iv: iv.toString('base64'),
      tag: cipher.getAuthTag().toString('base64'),
      data: data.toString('base64'),
    };
  }
  await writeFileEnvelope(scope, envelope);
  const mirror = await getMirror(scope);
  let cloudSynced: boolean | null = null;
  if (mirror) {
    const saved = await mirror.save(envelope, updatedAtMs).catch(() => false);
    cloudSynced = saved !== false;
    if (!cloudSynced) {
      console.error('[browser-profile] Cloud save failed — profile is file-only until the next successful sync; a redeploy before then loses it.');
    }
  }
  const meta: ProfileMeta = {
    updatedAtMs: cookies.length ? updatedAtMs : null,
    storage: mirror ? (cloudSynced ? 'firestore' : 'file') : 'file',
    cloudSynced,
  };
  readCache.set(scope, { atMs: Date.now(), result: { cookies, meta, lastDeleteAtMs } });
  return meta;
}

// ---------------------------------------------------------------------------
// Public API (values only ever leave via getCookiesForRestore, server-side)
// ---------------------------------------------------------------------------

export async function getBrowserProfileStatus(scope: string, nowMs = Date.now()): Promise<BrowserProfileStatus> {
  const { cookies, meta } = await readProfile(scope);
  return statusFromCookies(cookies, meta, nowMs);
}

export interface BrowserProfileCaptureResult {
  status: BrowserProfileStatus;
  imported: number;
  skippedExpired: number;
  skippedInvalid: number;
  prunedOverCap: number;
  /** Automatic capture skipped because the profile (or a domain in
   * it) was deleted after the capturing tab opened. */
  skippedDeleted: boolean;
}

/** Merge imported/captured cookies into the profile (same
 * domain+path+name replaces). Expired cookies — incoming and already
 * stored — are pruned on write; count/size caps prune oldest-existing
 * first so the fresh import survives. Automatic capture
 * (captureBrowserCookies) additionally refuses to re-import from a
 * tab that was already open when the user deleted the profile or a
 * domain in it — that close-time capture would resurrect the delete.
 * Explicit import/capture is the user's own action and always lands. */
async function mergeIntoProfile(
  scope: string,
  incoming: Array<Partial<BrowserCookie>>,
  nowMs: number,
  captureOpenedAtMs: number | null | undefined,
): Promise<BrowserProfileCaptureResult> {
  return withScopeLock(scope, async () => {
    const { cookies: existing, meta: existingMeta, lastDeleteAtMs } = await readProfile(scope, { forWrite: true });
    if (captureOpenedAtMs !== undefined && lastDeleteAtMs !== null
      && (captureOpenedAtMs === null || lastDeleteAtMs >= captureOpenedAtMs)) {
      return {
        status: statusFromCookies(existing, existingMeta, nowMs),
        imported: 0,
        skippedExpired: 0,
        skippedInvalid: 0,
        prunedOverCap: 0,
        skippedDeleted: true,
      };
    }
    const merged = new Map<string, BrowserCookie>();
    for (const c of existing) {
      if (!isExpired(c, nowMs)) merged.set(cookieKey(c), c);
    }
    let imported = 0;
    let skippedExpired = 0;
    let skippedInvalid = 0;
    for (const raw of incoming) {
      const c = normalizeCookie(raw);
      if (!c) { skippedInvalid++; continue; }
      if (isExpired(c, nowMs)) { skippedExpired++; continue; }
      merged.set(cookieKey(c), c);
      imported++;
    }
    let cookies = [...merged.values()];
    let prunedOverCap = 0;
    while (cookies.length > MAX_PROFILE_COOKIES
      || Buffer.byteLength(JSON.stringify({ cookies }), 'utf8') > MAX_PROFILE_BYTES) {
      cookies = cookies.slice(1);
      prunedOverCap++;
    }
    // Preserve the delete marker across writes: an unrelated explicit
    // import must not clear it and let a pre-delete tab resurrect the
    // deleted cookies on close.
    const meta = await writeProfile(scope, cookies, lastDeleteAtMs);
    return { status: statusFromCookies(cookies, meta, nowMs), imported, skippedExpired, skippedInvalid, prunedOverCap, skippedDeleted: false };
  });
}

export async function importBrowserCookies(
  scope: string,
  incoming: Array<Partial<BrowserCookie>>,
  nowMs = Date.now(),
): Promise<{ status: BrowserProfileStatus; imported: number; skippedExpired: number; skippedInvalid: number; prunedOverCap: number }> {
  return mergeIntoProfile(scope, incoming, nowMs, undefined);
}

/** Automatic capture-on-close: like importBrowserCookies, but skipped
 * (skippedDeleted) when the profile or a domain in it was deleted
 * at/after `sessionOpenedAtMs` — the tab still holds the deleted
 * cookies, and re-importing them would undo the user's delete. A tab
 * opened after the delete (a fresh login) captures normally. Unknown
 * open time (null, pre-tracking session) fails closed when a delete
 * marker exists. */
export async function captureBrowserCookies(
  scope: string,
  incoming: Array<Partial<BrowserCookie>>,
  sessionOpenedAtMs: number | null,
  nowMs = Date.now(),
): Promise<BrowserProfileCaptureResult> {
  return mergeIntoProfile(scope, incoming, nowMs, sessionOpenedAtMs);
}

export async function importBrowserCookieText(scope: string, text: string): Promise<BrowserProfileImportResult> {
  const { cookies, invalid, truncated } = parseCookieImport(text);
  if (cookies.length === 0) {
    throw new BrowserProfileError('No usable cookies found in that import.', 'BAD_IMPORT');
  }
  const result = await importBrowserCookies(scope, cookies);
  return {
    status: result.status,
    imported: result.imported,
    skippedExpired: result.skippedExpired,
    skippedInvalid: invalid + result.skippedInvalid,
    prunedOverCap: truncated + result.prunedOverCap,
  };
}

/** Delete the whole profile, or one domain (incl. its subdomains).
 * Whole-profile delete writes a tombstone without decrypting, so it
 * also works when the envelope is unreadable (the recovery path). */
export async function deleteBrowserProfile(scope: string, domain?: string): Promise<BrowserProfileStatus> {
  return withScopeLock(scope, async () => {
    if (!domain) {
      const meta = await writeProfile(scope, [], Date.now());
      return statusFromCookies([], meta, Date.now());
    }
    const normalized = normalizeCookieDomain(domain);
    if (!normalized) throw new BrowserProfileError('That domain is not valid.', 'BAD_DOMAIN');
    const { cookies } = await readProfile(scope, { forWrite: true });
    const kept = cookies.filter((c) => !cookieMatchesHost(normalized, c.domain.replace(/^\./, '')));
    const meta = await writeProfile(scope, kept, Date.now());
    return statusFromCookies(kept, meta, Date.now());
  });
}

/**
 * Merge one scope's profile into another (signed-out pairing profile ->
 * signed-in uid profile), then tombstone the source. Destination wins
 * on conflict (it is the account's newer profile). Returns false when
 * the source holds nothing. Callers must only merge scopes they have
 * server-side proof belong to the same person (see header).
 */
export async function mergeBrowserProfiles(fromScope: string, toScope: string, nowMs = Date.now()): Promise<boolean> {
  if (fromScope === toScope) return false;
  assertScope(fromScope);
  assertScope(toScope);
  const [first, second] = [fromScope, toScope].sort();
  return withScopeLock(first, () => withScopeLock(second, async () => {
    const from = await readProfile(fromScope, { forWrite: true });
    const live = from.cookies.filter((c) => !isExpired(c, nowMs));
    if (live.length === 0) return false;
    const to = await readProfile(toScope, { forWrite: true });
    const merged = new Map<string, BrowserCookie>();
    for (const c of live) merged.set(cookieKey(c), c);
    for (const c of to.cookies) {
      if (!isExpired(c, nowMs)) merged.set(cookieKey(c), c);
    }
    let cookies = [...merged.values()];
    while (cookies.length > MAX_PROFILE_COOKIES
      || Buffer.byteLength(JSON.stringify({ cookies }), 'utf8') > MAX_PROFILE_BYTES) {
      cookies = cookies.slice(1);
    }
    await writeProfile(toScope, cookies, to.lastDeleteAtMs);
    // Tombstone the source with a delete marker so a pre-merge tab's
    // capture-on-close cannot resurrect the pairing profile.
    await writeProfile(fromScope, [], Date.now());
    return true;
  }));
}

/**
 * Cookies to restore into a live session: unexpired only, optionally
 * narrowed to the opening URL's host (least disclosure to the worker
 * when the destination is known). SERVER-SIDE ONLY — never send to the
 * client, and only into a session owned by this same identity.
 */
export async function getCookiesForRestore(scope: string, url?: string, nowMs = Date.now()): Promise<BrowserCookie[]> {
  const { cookies } = await readProfile(scope);
  let host = '';
  if (url) {
    try { host = new URL(url).hostname; } catch { host = ''; }
  }
  return cookies.filter((c) => !isExpired(c, nowMs) && (!host || cookieMatchesHost(c.domain, host)));
}
