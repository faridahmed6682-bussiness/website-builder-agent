// Firebase one-click connect — Google AI Studio-style.
//
// HONEST SETUP (documented in the README): the agent cannot create a
// Firebase project inside the user's Google account by itself. First time,
// the user connects once — either by pasting the Firebase web config (from
// the Firebase console: Project settings → Your apps → Web app) or a
// google-services.json — or via Google authorize. After that single connect,
// every project gets Firebase in one click. Free Spark plan, no card needed.
//
// Storage: the config is stored ENCRYPTED server-side (AES-256-GCM, same
// pattern as server/githubAuth.ts) in data/firebase-config.enc.json. The
// encryption key comes from env FIREBASE_CONFIG_ENCRYPTION_KEY or a
// machine-local key file (data/firebase-enc-key, 0600). The API key is NEVER
// printed, logged, or returned by any endpoint — only projectId/authDomain
// are ever shown. (Note: a Firebase WEB apiKey is a public client identifier
// — Google's own docs say it is not a secret — but this project still treats
// it as sensitive: encrypted at rest, never in code/logs/chat.)
//
// Validation (the Nexus pattern): format-check the config, then test the
// connection live with an Identity Toolkit probe (accounts:signUp with no
// credentials — it fails with MISSING_EMAIL when the key is valid, and with
// "API key not valid" when it is not; nothing is created).
//
// Project wiring (addFirebaseToProject): writes the Firebase SDK + Auth +
// Firestore code into the BUILT project (projects/<session>/), plus
// firebase.json + .firebaserc + firestore.rules, so the project is
// deploy-ready. Plain-HTML projects get a CDN-module firebase.js; Vite/React
// projects also get src/lib/firebase.ts and firebase added to dependencies.
// The agent's OWN source tree is never written to — the old upstream pattern
// (plaintext firebase-config.json + src/lib/firebase.ts in the repo root) is
// deliberately NOT used here.
import fs from 'fs/promises';
import { atomicWriteFile } from './atomicFile.ts';
import { projectDirStem } from './sessionOwnership.ts';
import path from 'path';
import crypto from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { canonicalizePath } from './pathSafety.ts';

/** Pass1 A05-M7: the session project dir for Firebase wiring —
 * session required (the old no-session path wrote into projects/
 * itself), canonicalized inside projects/ (a symlinked session dir
 * escaping projects/ is refused). Ownership is checked by the
 * executor before delegating. */
function firebaseProjectDir(sessionId?: string): { dir: string; dirName: string } | { error: string } {
  if (!sessionId || !/^[A-Za-z0-9_-]+$/.test(sessionId)) {
    return { error: 'Firebase setup needs a chat session project — open a chat and ask there so files land in your own project.' };
  }
  const dirName = `projects/${projectDirStem(sessionId)}`;
  const dir = canonicalizePath(path.resolve(process.cwd(), dirName));
  const projectsRoot = canonicalizePath(path.resolve(process.cwd(), 'projects'));
  if (!dir.startsWith(projectsRoot + path.sep)) {
    return { error: 'Access denied — the session project resolves outside projects/.' };
  }
  return { dir, dirName };
}

const execFileAsync = promisify(execFile);

const DATA_DIR = path.resolve(process.cwd(), 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'firebase-config.enc.json');
const KEY_FILE = path.join(DATA_DIR, 'firebase-enc-key');

export interface FirebaseWebConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket?: string;
  messagingSenderId?: string;
  appId?: string;
  /** R2-P2-S06-L4: user-facing notice from parsing (e.g. a
   * multi-client google-services.json) — surfaced in the connect
   * result warning, not just the server log. */
  notice?: string;
}

// ---------------------------------------------------------------------------
// Unknown-value narrowing — the JSON bodies parsed below arrive as `unknown`
// and are narrowed here instead of `any` (same helper shape as
// server/agent/llmClient.ts).
// ---------------------------------------------------------------------------
/** True when `value` is a non-null object (a JSON record). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Best-effort message text for a caught value: an Error's message, a
 * `{ message }` record's message, a thrown string, else ''. */
function caughtMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (isRecord(err) && typeof err.message === 'string') return err.message;
  if (typeof err === 'string') return err;
  return '';
}

/** Coerce an unknown JSON value to a string, exactly like `String(value)`
 * (numbers stringify, objects become '[object Object]'). The pasted configs
 * this file parses are untyped user input, so coercion — not rejection — is
 * the intended behaviour. Kept as a helper so the `||` chains below are not
 * passed directly to `String(...)`, which `no-base-to-string` flags. */
function coerceToString(value: unknown): string {
  return String(value);
}

/** Loose shape of a pasted Firebase web config object. */
interface FirebaseWebConfigInput {
  apiKey?: unknown;
  api_key?: unknown;
  projectId?: unknown;
  project_id?: unknown;
  authDomain?: unknown;
  storageBucket?: unknown;
  messagingSenderId?: unknown;
  appId?: unknown;
}

/** Loose shape of a google-services.json document. */
interface GoogleServicesJson {
  project_info?: {
    project_id?: unknown;
    storage_bucket?: unknown;
    project_number?: unknown;
  };
  client?: Array<{
    api_key?: Array<{ current_key?: unknown }>;
    client_info?: { mobilesdk_app_id?: unknown };
  }>;
}

/** Loose shape of a built project's package.json (only what this file touches). */
interface BuiltProjectPackageJson {
  dependencies?: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Encryption (AES-256-GCM; key from env or a machine-local key file)
// ---------------------------------------------------------------------------
/** Parse an env encryption key value (64-hex or base64 decoding to
 * 32 bytes). Null when unset or unparseable. */
function parseKeyValue(envKey: string): Buffer | null {
  if (!envKey) return null;
  const b = /^[0-9a-fA-F]{64}$/.test(envKey)
    ? Buffer.from(envKey, 'hex')
    : Buffer.from(envKey, 'base64');
  return b.length === 32 ? b : null;
}

/** Parse the env encryption key, if set and valid. Null when unset
 * — or when set but unparseable (the caller warns loudly about
 * that; never silently ignore a set env key). */
function parseEnvEncryptionKey(): Buffer | null {
  return parseKeyValue(process.env.FIREBASE_CONFIG_ENCRYPTION_KEY || '');
}

/** Read the machine-local key file when it exists and parses to 32
 * bytes. Null when absent or corrupt — never generates one (decrypt
 * candidates only; generation lives in getOrCreateEncryptionKey). */
async function readExistingFileKey(): Promise<Buffer | null> {
  try {
    const raw = await fs.readFile(KEY_FILE, 'utf-8');
    const b = Buffer.from(raw.trim(), 'base64');
    return b.length === 32 ? b : null;
  } catch {
    return null;
  }
}

/** All candidate keys for DECRYPTING, in priority order,
 * deduplicated — mirror githubAuth.ts getDecryptionKeys(): a config
 * encrypted under the file key, or under the previous env key
 * (FIREBASE_CONFIG_ENCRYPTION_KEY_PREVIOUS during rotation), stays
 * readable. Never generates a file key — only reads one that already exists. */
async function getDecryptionKeys(): Promise<Buffer[]> {
  const out: Buffer[] = [];
  const push = (b: Buffer | null): void => {
    if (b && !out.some((x) => x.equals(b))) out.push(b);
  };
  push(parseEnvEncryptionKey());
  // R2-P2-S06-L5: rotating the env key used to orphan a config
  // encrypted under the OLD env key — it was retained nowhere. The
  // previous key can be supplied during rotation; a config that
  // decrypts under it is re-encrypted under the current key on
  // read (readFirebaseConfigWithError), after which the previous
  // key can be removed.
  const previousRaw = process.env.FIREBASE_CONFIG_ENCRYPTION_KEY_PREVIOUS || '';
  const previous = parseKeyValue(previousRaw);
  if (previousRaw && !previous) {
    console.error('[firebase] FIREBASE_CONFIG_ENCRYPTION_KEY_PREVIOUS is set but is not a 32-byte hex/base64 value; ignoring it.');
  }
  push(previous);
  push(await readExistingFileKey());
  return out;
}

/** R2-P2-S06-L6: in-flight key generation shared by concurrent
 * first stores (two unserialised generations could orphan a
 * just-stored config). Cleared when the attempt settles, so env
 * changes between calls are still honoured. */
let encryptionKeyPromise: Promise<Buffer> | null = null;
function getOrCreateEncryptionKey(): Promise<Buffer> {
  if (!encryptionKeyPromise) {
    encryptionKeyPromise = createEncryptionKey().finally(() => { encryptionKeyPromise = null; });
  }
  return encryptionKeyPromise;
}

async function createEncryptionKey(): Promise<Buffer> {
  const envKey = parseEnvEncryptionKey();
  if (envKey) return envKey;
  if (process.env.FIREBASE_CONFIG_ENCRYPTION_KEY) {
    // R2-P1-S06-L7: an env key that is neither 64-hex nor base64 to
    // 32 bytes used to fall through to the machine-local file key
    // with no log at all — configs were then silently encrypted under
    // the file key, and fixing the env key later orphaned every
    // stored config. Warn loudly (mirror githubAuth.ts) and keep
    // using the file key.
    console.error('[firebase] FIREBASE_CONFIG_ENCRYPTION_KEY is set but is not a 32-byte hex/base64 value; ignoring it and using the machine-local key file. Fix the env var — configs encrypted while it is ignored will be orphaned if the env key is later corrected.');
  }
  await fs.mkdir(DATA_DIR, { recursive: true });
  let existingFile = false;
  try {
    const raw = await fs.readFile(KEY_FILE, 'utf-8');
    const b = Buffer.from(raw.trim(), 'base64');
    if (b.length === 32) return b;
    // The file exists but does not decode to 32 bytes — it is corrupt,
    // not absent. Fall through to generation below, which preserves it
    // first (M3).
    existingFile = true;
  } catch (err: unknown) {
    // ENOENT (no key file yet) means generate one below. Any other
    // read error is also treated as "no usable key" — but the file
    // exists, so preserve it before overwriting, as with corruption.
    const code = isRecord(err) && typeof err.code === 'string' ? err.code : '';
    if (code !== 'ENOENT') existingFile = true;
  }
  if (existingFile) {
    // M3: the old code silently overwrote a corrupt/unparseable key
    // file — the old key was lost, so the stored config in
    // data/firebase-config.enc.json could never be decrypted again.
    // Mirror githubAuth.ts (D15): preserve the corrupt file as
    // *.corrupt-<ts> and log loudly before generating a new key.
    const backup = `${KEY_FILE}.corrupt-${String(Date.now())}`;
    await fs.rename(KEY_FILE, backup).catch((e: unknown) => { console.error('[firebase] Could not preserve corrupt encryption key as ' + backup + ':', e); });
    console.error(`[firebase] Firebase encryption key file is corrupt (unparseable) — preserved as ${backup}; generating a new key. Any stored Firebase config encrypted with the old key can no longer be decrypted and must be re-pasted.`);
  }
  const key = crypto.randomBytes(32);
  // R2-P2-S06-L6: a key-persistence failure used to be swallowed —
  // storeFirebaseConfig then reported success with an ephemeral key
  // and the config was undecryptable after restart. Propagate it as
  // a save failure (contrast githubAuth.ts, where the write throws).
  await fs.writeFile(KEY_FILE, key.toString('base64'), { mode: 0o600 });
  return key;
}

async function encryptConfig(config: FirebaseWebConfig): Promise<string> {
  const key = await getOrCreateEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(JSON.stringify(config), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

async function decryptConfig(blob: string): Promise<{ config: FirebaseWebConfig; keyIndex: number }> {
  // R2-P1-S06-L7 + R2-P2-S06-L5: try every candidate key — current
  // env, previous env (rotation), file. The index tells the reader
  // whether the config needs re-encrypting under the primary key.
  const keys = await getDecryptionKeys();
  const buf = Buffer.from(blob, 'base64');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const enc = buf.subarray(28);
  let lastErr: unknown = null;
  for (let i = 0; i < keys.length; i++) {
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', keys[i], iv);
      decipher.setAuthTag(tag);
      const out = Buffer.concat([decipher.update(enc), decipher.final()]);
      return { config: JSON.parse(out.toString('utf-8')) as FirebaseWebConfig, keyIndex: i };
    } catch (err) {
      lastErr = err;
    }
  }
  if (lastErr) throw lastErr;
  throw new Error('No Firebase encryption key is available to decrypt the stored config.');
}

// ---------------------------------------------------------------------------
// Parsing: Firebase web config object OR google-services.json
// ---------------------------------------------------------------------------
export function parseFirebaseWebConfig(input: unknown): FirebaseWebConfig | null {
  const obj: unknown = typeof input === 'string' ? safeJsonParse(input) : input;
  if (!isRecord(obj)) return null;
  const o = obj as FirebaseWebConfigInput;
  const apiKey = coerceToString(o.apiKey || o.api_key || '').trim();
  const projectId = coerceToString(o.projectId || o.project_id || '').trim();
  if (!apiKey || !projectId) return null;
  return {
    apiKey,
    authDomain: coerceToString(o.authDomain || `${projectId}.firebaseapp.com`),
    projectId,
    storageBucket: coerceToString(o.storageBucket || `${projectId}.appspot.com`),
    messagingSenderId: coerceToString(o.messagingSenderId || ''),
    appId: coerceToString(o.appId || ''),
  };
}

export function parseGoogleServicesJson(text: string): FirebaseWebConfig | null {
  const obj: unknown = safeJsonParse(text);
  if (!isRecord(obj)) return null;
  const o = obj as GoogleServicesJson;
  const projectId = coerceToString(o.project_info?.project_id || '').trim();
  const clients = Array.isArray(o.client) ? o.client : [];
  // R2-P1-S06-L6: a multi-app file used to silently connect with
  // whichever client happened to be first — an Android-restricted key
  // could then fail the Identity Toolkit probe in a confusing way.
  // Prefer the first client that actually carries an API key, and say
  // loudly which client was used when there is more than one.
  const client = clients.find((c) => coerceToString(c?.api_key?.[0]?.current_key || '').trim()) ?? clients[0] ?? null;
  // R2-P2-S06-L4: the multi-client warning used to reach only the
  // server log — carry it on the config so the connect result can
  // surface which client was chosen to the user.
  let notice: string | undefined;
  if (clients.length > 1 && client) {
    notice = `google-services.json has ${String(clients.length)} clients — using client ${String(clients.indexOf(client) + 1)} (app ${coerceToString(client?.client_info?.mobilesdk_app_id || 'unknown')}); the other clients' keys are ignored. If that is not the app you meant, paste that app's web config instead.`;
    console.warn(`[firebase] ${notice}`);
  }
  const apiKey = coerceToString(client?.api_key?.[0]?.current_key || '').trim();
  const appId = coerceToString(client?.client_info?.mobilesdk_app_id || '').trim();
  if (!apiKey || !projectId) return null;
  return {
    apiKey,
    authDomain: `${projectId}.firebaseapp.com`,
    projectId,
    storageBucket: coerceToString(o.project_info?.storage_bucket || `${projectId}.appspot.com`),
    messagingSenderId: coerceToString(o.project_info?.project_number || ''),
    appId,
    ...(notice ? { notice } : {}),
  };
}

function safeJsonParse(text: string): unknown {
  try {
    // Tolerate a pasted JS object literal (const firebaseConfig = {...};)
    const cleaned = text.trim().replace(/^(const|let|var)\s+\w+\s*=\s*/, '').replace(/;$/, '');
    const parsed: unknown = JSON.parse(cleaned);
    return parsed;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Live connection test — Identity Toolkit probe (creates nothing)
// ---------------------------------------------------------------------------
export async function testFirebaseConfig(config: FirebaseWebConfig): Promise<{ ok: boolean; error?: string }> {
  try {
    const res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${encodeURIComponent(config.apiKey)}`,
      { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}), signal: AbortSignal.timeout(15000) }, // Audit5: api key in query
    );
    const body: unknown = await res.json().catch(() => null);
    // R-MED-5: never default to valid. A null/non-JSON body means the
    // probe could not be interpreted, and an unrecognised error means the
    // key was NOT proven good — both are {ok:false}. Only the documented
    // probe signals (MISSING_EMAIL etc. — the key was accepted and the
    // project exists, nothing was created) count as valid.
    if (!isRecord(body)) {
      return { ok: false, error: 'Firebase did not return a recognisable response — the key could not be verified. Check the network and try again.' };
    }
    const errorRecord = isRecord(body.error) ? body.error : undefined;
    const msg = coerceToString(errorRecord?.message || '');
    if (/API key not valid|API_KEY_INVALID/i.test(msg)) {
      return { ok: false, error: 'The Firebase API key is not valid. Copy the web config again from Firebase console → Project settings → Your apps.' };
    }
    if (/PROJECT_NOT_FOUND|PERMISSION_DENIED|has been deleted/i.test(msg)) {
      return { ok: false, error: `Firebase project "${config.projectId}" was not accepted: ${msg.slice(0, 160)}` };
    }
    if (!res.ok) {
      // MISSING_EMAIL / INVALID_EMAIL / WEAK_PASSWORD etc. all mean the key was
      // accepted and the project exists — the probe creates nothing.
      if (/MISSING_EMAIL|INVALID_EMAIL|WEAK_PASSWORD|MISSING_PASSWORD|INVALID_PASSWORD|EMAIL_EXISTS|OPERATION_NOT_ALLOWED/i.test(msg)) {
        return { ok: true };
      }
      return { ok: false, error: `Firebase returned an unrecognised error (HTTP ${String(res.status)}): ${msg.slice(0, 160) || 'unknown error'} — the key could not be verified.` };
    }
    return { ok: true };
  } catch (err: unknown) {
    return { ok: false, error: `Could not reach Google to test the key (${caughtMessage(err) || 'network error'}). Check the network and try again.` };
  }
}

// ---------------------------------------------------------------------------
// Store / status / disconnect
// ---------------------------------------------------------------------------
let lastConfigReadError: string | null = null;
export function getFirebaseConfigReadError(): string | null {
  return lastConfigReadError;
}

/** R2-P2-S06-L7: binding warnings for a config whose fields do not
 * belong to the same project. The Identity Toolkit probe proves
 * only that the API key is accepted — never that it belongs to
 * config.projectId — so a valid key for project A stored with
 * projectId B used to return verified with no caveat, and the
 * mismatched authDomain/storageBucket were baked into generated
 * project code. Custom auth domains exist, so these warn rather
 * than reject. */
function configBindingWarnings(config: FirebaseWebConfig): string[] {
  const warnings: string[] = [];
  if (config.authDomain && config.authDomain !== `${config.projectId}.firebaseapp.com`) {
    warnings.push(`authDomain "${config.authDomain}" does not match projectId "${config.projectId}" (expected ${config.projectId}.firebaseapp.com) — check the config all belongs to one Firebase project.`);
  }
  if (config.storageBucket && config.storageBucket !== `${config.projectId}.appspot.com` && config.storageBucket !== `${config.projectId}.firebasestorage.app`) {
    warnings.push(`storageBucket "${config.storageBucket}" does not match projectId "${config.projectId}" — check the config all belongs to one Firebase project.`);
  }
  const sender = (config.messagingSenderId || '').trim();
  const appId = (config.appId || '').trim();
  if (sender && appId && !appId.startsWith(`1:${sender}:`)) {
    warnings.push(`appId "${appId}" does not belong to messagingSenderId "${sender}" — check the config all belongs to one Firebase project.`);
  }
  return warnings;
}

/** R2-P3-S06-M2: every config mutation (connect store, disconnect
 * delete, re-encrypt-on-read) serialises through this one queue.
 * The re-encrypt write used to race a concurrent disconnect/connect:
 * it snapshotted the config at read time and rewrote it after the
 * decrypt awaits, resurrecting a disconnected config or overwriting
 * a newer one — triggerable by any unauthenticated status read
 * during a key-rotation window. */
let configWriteQueue: Promise<void> = Promise.resolve();
function enqueueConfigWrite<T>(fn: () => Promise<T>): Promise<T> {
  const run = configWriteQueue.then(fn);
  configWriteQueue = run.then(() => undefined, () => undefined);
  return run;
}

/** Atomically write the encrypted config (0600, tmp + rename).
 * Callers must go through enqueueConfigWrite (R2-P3-S06-M2). */
async function writeEncryptedConfig(config: FirebaseWebConfig): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await atomicWriteFile(CONFIG_FILE, JSON.stringify({ encrypted: await encryptConfig(config) }, null, 2), { mode: 0o600 }); // C20-M12
}

export async function storeFirebaseConfig(config: FirebaseWebConfig): Promise<{ projectId: string; verified: boolean; warning?: string }> {
  if (!/^AIza[0-9A-Za-z_-]{35}$/.test(config.apiKey)) {
    throw new Error('The API key does not look like a Firebase web API key (it should start with "AIza" and be 39 characters).');
  }
  if (!/^[a-z0-9][a-z0-9-]{4,29}$/.test(config.projectId)) {
    throw new Error(`"${config.projectId}" does not look like a Firebase project ID (lowercase letters, digits, dashes).`);
  }
  // R2-P2-S06-L7: authDomain/storageBucket are baked into generated
  // project code — reject anything that is not a plain hostname.
  for (const [field, value] of [['authDomain', config.authDomain], ['storageBucket', config.storageBucket]] as const) {
    if (value && !/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/i.test(value.trim())) {
      throw new Error(`"${value}" does not look like a valid ${field} hostname. Copy the web config again from Firebase console → Project settings → Your apps.`);
    }
  }
  const test = await testFirebaseConfig(config);
  if (!test.ok && !/Could not reach Google/.test(test.error || '')) {
    throw new Error(test.error || 'Firebase connection test failed.');
  }
  // R2-P1-S06-L8: a failure to persist the config is a server-side
  // failure, not bad client input — mark it so the connect/setup
  // routes can answer 500 (not 400) for it.
  try {
    await enqueueConfigWrite(() => writeEncryptedConfig(config));
  } catch (err) {
    throw new Error(`Could not save the Firebase config (${caughtMessage(err) || 'storage failure'}). Try again.`);
  }
  lastConfigReadError = null;
  const warnings = [
    ...(config.notice ? [config.notice] : []),
    ...configBindingWarnings(config),
    // R2-P3-S06-L4: ALWAYS attach the binding caveat — a key for
    // project A pasted with a self-consistent project B config
    // produces no intra-config warning, and the Identity Toolkit
    // probe proves only that the key is accepted, never that it
    // belongs to config.projectId.
    `Note: the live test ${test.ok ? 'only proves the API key is accepted' : 'could not prove the API key is accepted'}, not that it belongs to project "${config.projectId}" — make sure the apiKey and projectId were copied from the same Firebase project.`,
    ...(test.ok ? [] : ['Saved, but the live test could not reach Google — the key is unverified.']),
  ];
  return {
    projectId: config.projectId,
    verified: test.ok,
    warning: warnings.length > 0 ? warnings.join(' ') : undefined,
  };
}

/** Read the stored Firebase config, carrying any read failure
 * alongside the result (L9 — same class as githubAuth M1): the
 * module-level `lastConfigReadError` could be reset by a concurrent
 * successful read between this read's await and the caller's check,
 * so a decrypt failure reported as plain "not connected". Callers
 * use THIS read's `error`; the module variable survives solely as
 * the backwards-compatible getFirebaseConfigReadError() getter. */
export async function readFirebaseConfigWithError(): Promise<{ config: FirebaseWebConfig | null; error: string | null }> {
  let raw: string;
  try {
    raw = await fs.readFile(CONFIG_FILE, 'utf-8');
  } catch (err: unknown) {
    const code = isRecord(err) && typeof err.code === 'string' ? err.code : '';
    if (code === 'ENOENT') {
      return { config: null, error: null };
    }
    console.error('[firebase] Stored Firebase config file could not be read:', err);
    return { config: null, error: 'Stored Firebase config file could not be read. Reconnect Firebase.' };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || typeof parsed.encrypted !== 'string' || !parsed.encrypted) {
      throw new Error('Malformed encrypted config file');
    }
    const { config, keyIndex } = await decryptConfig(parsed.encrypted);
    if (keyIndex > 0) {
      // R2-P2-S06-L5: decrypted under a non-primary candidate
      // (previous env key / file key) — re-encrypt under the
      // primary key so rotation can complete. Best-effort: a
      // failed rewrite keeps the readable config and is logged.
      // R2-P3-S06-M2: the rewrite is compare-and-swap inside the
      // shared write queue — if the file changed since this read
      // snapshotted it (disconnect deleted it, or a newer config
      // was connected), the stale rewrite is dropped instead of
      // resurrecting/overwriting the newer state.
      try {
        await enqueueConfigWrite(async () => {
          const current = await fs.readFile(CONFIG_FILE, 'utf-8').catch(() => null);
          if (current !== raw) return;
          await writeEncryptedConfig(config);
        });
      } catch (err) {
        console.error('[firebase] Could not re-encrypt the stored config under the current key:', err);
      }
    }
    return { config, error: null };
  } catch (err: unknown) {
    console.error('[firebase] Stored Firebase config is unreadable — decryption failed:', err);
    return { config: null, error: 'Stored Firebase config could not be decrypted (key changed or file corrupt). Reconnect Firebase.' };
  }
}

export async function readFirebaseConfig(): Promise<FirebaseWebConfig | null> {
  const read = await readFirebaseConfigWithError();
  // Back-compat only: no production caller consults the module
  // variable anymore (L9) — they use the returned `error`.
  lastConfigReadError = read.error;
  return read.config;
}

/** Connected status — projectId/authDomain ONLY, never the API key. */
export async function getFirebaseStatus(): Promise<{ connected: boolean; projectId?: string; authDomain?: string; storageBucket?: string; error?: string }> {
  const { config, error } = await readFirebaseConfigWithError();
  if (!config) {
    return error
      ? { connected: false, error }
      : { connected: false };
  }
  return { connected: true, projectId: config.projectId, authDomain: config.authDomain, storageBucket: config.storageBucket };
}

/** Delete the stored Firebase config. A failed `rm` propagates
 * (R2-P1-S06-L5) — the disconnect route maps it to a 500 instead of
 * reporting success while the config remains stored. With
 * `force: true` a missing file is still a silent success. */
export async function deleteFirebaseConfig(): Promise<void> {
  lastConfigReadError = null;
  // R2-P3-S06-M2: serialised with store/re-encrypt (see
  // enqueueConfigWrite) — enqueued synchronously at call time so a
  // disconnect issued while a status read is mid-decrypt still
  // lands before that read's re-encrypt, whose CAS then drops it.
  await enqueueConfigWrite(() => fs.rm(CONFIG_FILE, { force: true }));
}

// ---------------------------------------------------------------------------
// Add Firebase to a built project (one click per project)
// ---------------------------------------------------------------------------
function firebaseJsModule(config: FirebaseWebConfig): string {
  return `// Firebase — wired by the agent (project: ${config.projectId}).
// BACKEND RULE: this app talks DIRECTLY from the browser to Firebase
// (Auth + Firestore + Storage). No Express server is needed for login, data
// or files — see the README "Backend architecture" section. Express is only
// added when custom server logic is required (hidden secrets, webhooks,
// scheduled jobs), and then Cloud Functions come first.
import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.3.0/firebase-app.js';
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged } from 'https://www.gstatic.com/firebasejs/13.3.0/firebase-auth.js';
import { getFirestore, collection, addDoc, getDocs, query, orderBy, limit } from 'https://www.gstatic.com/firebasejs/13.3.0/firebase-firestore.js';
import { getStorage } from 'https://www.gstatic.com/firebasejs/13.3.0/firebase-storage.js';

export const firebaseConfig = ${JSON.stringify({ apiKey: config.apiKey, authDomain: config.authDomain, projectId: config.projectId, storageBucket: config.storageBucket, messagingSenderId: config.messagingSenderId, appId: config.appId }, null, 2)};
export const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app);
export const storage = getStorage(app);
export const googleProvider = new GoogleAuthProvider();
export const signInWithGoogle = () => signInWithPopup(auth, googleProvider);
export const signOutUser = () => signOut(auth);
export { onAuthStateChanged, collection, addDoc, getDocs, query, orderBy, limit };
`;
}

function firebaseTsModule(config: FirebaseWebConfig): string {
  return `// Firebase — wired by the agent (project: ${config.projectId}).
// BACKEND RULE: this app talks DIRECTLY from the browser to Firebase
// (Auth + Firestore + Storage). No Express server is needed for login, data
// or files. Express is only added when custom server logic is required.
import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged } from 'firebase/auth';
import { getFirestore, collection, addDoc, getDocs, query, orderBy, limit } from 'firebase/firestore';
import { getStorage } from 'firebase/storage';

export const firebaseConfig = ${JSON.stringify({ apiKey: config.apiKey, authDomain: config.authDomain, projectId: config.projectId, storageBucket: config.storageBucket, messagingSenderId: config.messagingSenderId, appId: config.appId }, null, 2)};
export const app = getApps().length === 0 ? initializeApp(firebaseConfig) : getApp();
export const db = getFirestore(app);
export const auth = getAuth(app);
export const storage = getStorage(app);
export const googleProvider = new GoogleAuthProvider();
export const signInWithGoogle = () => signInWithPopup(auth, googleProvider);
export const signOutUser = () => signOut(auth);
export { onAuthStateChanged, collection, addDoc, getDocs, query, orderBy, limit };
`;
}

const DEFAULT_FIRESTORE_RULES = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    // User profile documents — owner read/write only
    match /users/{userId} {
      allow read, write: if request.auth != null && request.auth.uid == userId;
    }
    // Default: authenticated access only
    match /{document=**} {
      allow read, write: if request.auth != null;
    }
  }
}
`;

export async function addFirebaseToProject(sessionId?: string): Promise<{
  success: boolean;
  projectId: string;
  filesWritten: string[];
  needsInstall: boolean;
  error?: string;
}> {
  const { config, error: readError } = await readFirebaseConfigWithError();
  if (!config) {
    return {
      success: false,
      projectId: '',
      filesWritten: [],
      needsInstall: false,
      error: readError || 'Firebase is not connected yet. Click "Connect Firebase" once and paste the Firebase web config (or google-services.json), then try again.',
    };
  }
  const resolvedDir = firebaseProjectDir(sessionId);
  if ('error' in resolvedDir) {
    return { success: false, projectId: config.projectId, filesWritten: [], needsInstall: false, error: resolvedDir.error };
  }
  const { dir, dirName } = resolvedDir;
  try {
    await fs.stat(path.join(dir, 'index.html'));
  } catch {
    return { success: false, projectId: config.projectId, filesWritten: [], needsInstall: false, error: `No built project found at ${dirName}/index.html yet. Build the site first, then add Firebase.` };
  }
  const filesWritten: string[] = [];
  // 1. Plain-HTML module (works in any built site) + inject into index.html.
  await fs.writeFile(path.join(dir, 'firebase.js'), firebaseJsModule(config), 'utf-8');
  filesWritten.push('firebase.js');
  const indexPath = path.join(dir, 'index.html');
  let html = await fs.readFile(indexPath, 'utf-8');
  if (!html.includes('firebase.js')) {
    const tag = '\n  <script type="module" src="./firebase.js"></script>\n';
    html = html.includes('</body>') ? html.replace('</body>', `${tag}</body>`) : html + tag;
    await fs.writeFile(indexPath, html, 'utf-8');
    filesWritten.push('index.html (Firebase module injected)');
  }
  // 2. Vite/React projects also get src/lib/firebase.ts + firebase in deps.
  let needsInstall = false;
  const pkgPath = path.join(dir, 'package.json');
  // L3: the old try covered the package.json READ (where a missing file
  // legitimately means "not a Vite project") AND the mkdir/writeFile
  // calls below — so a genuine write failure was swallowed by the
  // catch and the function still reported success with
  // src/lib/firebase.ts missing. Only the read/parse is caught here;
  // a write failure below returns an honest error result instead.
  let pkg: BuiltProjectPackageJson | null = null;
  try {
    const pkgJson: unknown = JSON.parse(await fs.readFile(pkgPath, 'utf-8'));
    if (!isRecord(pkgJson)) throw new Error('package.json is not a JSON object');
    pkg = pkgJson as BuiltProjectPackageJson;
  } catch { /* not a Vite project — the CDN module covers it */ }
  if (pkg) {
    try {
      const libDir = path.join(dir, 'src', 'lib');
      await fs.mkdir(libDir, { recursive: true });
      await fs.writeFile(path.join(libDir, 'firebase.ts'), firebaseTsModule(config), 'utf-8');
      filesWritten.push('src/lib/firebase.ts');
      if (!pkg.dependencies?.firebase) {
        pkg.dependencies = { ...(pkg.dependencies || {}), firebase: '^13.3.0' };
        await fs.writeFile(pkgPath, JSON.stringify(pkg, null, 2), 'utf-8');
        filesWritten.push('package.json (firebase dependency added)');
        needsInstall = true;
      }
    } catch (err: unknown) {
      return { success: false, projectId: config.projectId, filesWritten, needsInstall: false, error: `Could not write the Firebase files into ${dirName}/ (${caughtMessage(err) || 'write failed'}) — the CDN module (firebase.js) was still written.` };
    }
  }
  // 3. Hosting + rules files (deploy-ready).
  await fs.writeFile(path.join(dir, 'firebase.json'), JSON.stringify({ hosting: { public: '.', ignore: ['firebase.json', '**/.*', '**/node_modules/**'] } }, null, 2), 'utf-8');
  filesWritten.push('firebase.json');
  await fs.writeFile(path.join(dir, '.firebaserc'), JSON.stringify({ projects: { default: config.projectId } }, null, 2), 'utf-8');
  filesWritten.push('.firebaserc');
  try {
    await fs.access(path.join(dir, 'firestore.rules'));
  } catch {
    await fs.writeFile(path.join(dir, 'firestore.rules'), DEFAULT_FIRESTORE_RULES, 'utf-8');
    filesWritten.push('firestore.rules');
  }
  return { success: true, projectId: config.projectId, filesWritten, needsInstall };
}

// ---------------------------------------------------------------------------
// Deploy to Firebase Hosting (real deploy — only with FIREBASE_TOKEN)
// ---------------------------------------------------------------------------

/** Audit pass3 HIGH: validate the project-authored firebase.json before
 * firebase-tools runs with FIREBASE_TOKEN in its env. A planted
 * `predeploy`/`postdeploy` hook (hosting or any other target) is
 * arbitrary shell executed by firebase-tools with the token in env —
 * refuse the deploy outright. A hosting `public` dir resolving outside
 * the session project would upload foreign files to Hosting — refuse
 * that too. Pure + exported for tests; returns a refusal or null. */
export function firebaseDeployConfigRefusal(parsed: unknown, projectDir: string): string | null {
  if (!isRecord(parsed)) return 'firebase.json is not a JSON object — refusing to deploy.';
  const stack: unknown[] = [parsed];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (Array.isArray(cur)) { stack.push(...cur); continue; }
    if (!isRecord(cur)) continue;
    for (const [key, value] of Object.entries(cur)) {
      if (key === 'predeploy' || key === 'postdeploy') {
        return `firebase.json declares a ${key} hook — refusing to deploy: hooks run as shell commands with the deploy token in env. Remove the hook and deploy again.`;
      }
      stack.push(value);
    }
  }
  const hosting = parsed.hosting;
  const targets = Array.isArray(hosting) ? hosting : hosting === undefined ? [] : [hosting];
  for (const target of targets) {
    if (!isRecord(target)) continue;
    const pub = typeof target.public === 'string' && target.public ? target.public : '.';
    const resolved = canonicalizePath(path.resolve(projectDir, pub));
    const root = canonicalizePath(path.resolve(projectDir));
    if (resolved !== root && !resolved.startsWith(root + path.sep)) {
      return 'firebase.json hosting.public resolves outside the session project — refusing to deploy foreign files.';
    }
  }
  return null;
}

export async function deployFirebaseHosting(sessionId?: string): Promise<
  | { status: 'live'; url: string; projectId: string; output: string }
  | { status: 'setup-needed'; projectId: string; steps: string[] }
  | { status: 'error'; projectId: string; error: string }
> {
  const { config, error: readError } = await readFirebaseConfigWithError();
  if (!config) {
    return { status: 'error', projectId: '', error: readError || 'Firebase is not connected yet. Click "Connect Firebase" first.' };
  }
  const token = process.env.FIREBASE_TOKEN || '';
  if (!token) {
    return {
      status: 'setup-needed',
      projectId: config.projectId,
      steps: [
        'One-time setup (2 minutes, free): on your own machine/Termux, run: npx firebase-tools login:ci — sign in with the Google account that owns the Firebase project and copy the token it prints.',
        'Set the FIREBASE_TOKEN env var on this service (Render dashboard → Environment, or export FIREBASE_TOKEN=… in Termux) and restart the service once.',
        'Then click Deploy to Firebase Hosting again — the built site deploys to https://' + config.projectId + '.web.app.',
        'Alternative: the main Deploy button pushes the same project to GitHub + Render hosting in one click (no Firebase login needed).',
      ],
    };
  }
  const resolvedDir = firebaseProjectDir(sessionId);
  if ('error' in resolvedDir) {
    return { status: 'error', projectId: config.projectId, error: resolvedDir.error };
  }
  const { dir } = resolvedDir;
  // Audit pass3 HIGH: firebase.json is project-authored — validate it
  // (no deploy hooks, hosting.public inside the project) BEFORE any
  // child runs with the token in env.
  try {
    const rawConfig = await fs.readFile(path.join(dir, 'firebase.json'), 'utf-8');
    let parsedConfig: unknown;
    try { parsedConfig = JSON.parse(rawConfig); } catch {
      return { status: 'error', projectId: config.projectId, error: 'firebase.json is not valid JSON — refusing to deploy. Run set_up_firebase to rewrite it.' };
    }
    const refusal = firebaseDeployConfigRefusal(parsedConfig, dir);
    if (refusal) return { status: 'error', projectId: config.projectId, error: refusal };
  } catch {
    return { status: 'error', projectId: config.projectId, error: 'No firebase.json in the session project — run set_up_firebase first, then deploy.' };
  }
  try {
    // R-LOW-1: argv array via execFile — the token used to be interpolated
    // into a shell string (only quotes stripped), so a crafted token could
    // execute arbitrary shell. As an argv value it can never become code.
    // Pass1 A05-M1: scrubbed env; the token rides in the env
    // (firebase-tools reads FIREBASE_TOKEN itself), never in argv
    // where /proc/<pid>/cmdline exposes it. A14-M2: heavy-child
    // slot + capped heap env (dynamic import avoids a static cycle
    // with geminiService).
    const { withHeavyChildSlot, projectScriptChildEnv } = await import('./geminiService.ts');
    // Audit pass3 HIGH: the child used to be `npx -y firebase-tools`
    // with cwd INSIDE the session project and FIREBASE_TOKEN in env —
    // npx resolves a planted project-local node_modules/.bin first and
    // reads the project's .npmrc, so project-authored code ran with
    // the owner's deploy token. Now: cwd is the repo root (project
    // bins/.npmrc never consulted), the package is named explicitly
    // via --package, the registry is pinned, install scripts are
    // ignored, npm user/global config is /dev/null, and the project
    // is aimed with explicit --config/--project (a planted
    // .firebaserc cannot redirect the deploy).
    const { stdout, stderr } = await withHeavyChildSlot('firebase deploy', () => execFileAsync(
      'npm',
      ['exec', '--yes', '--package=firebase-tools@latest', '--',
        'firebase', 'deploy', '--only', 'hosting', '--non-interactive',
        '--config', path.join(dir, 'firebase.json'),
        '--project', config.projectId],
      {
        cwd: process.cwd(), timeout: 300000, maxBuffer: 1024 * 1024,
        env: {
          ...projectScriptChildEnv(),
          FIREBASE_TOKEN: token,
          npm_config_registry: 'https://registry.npmjs.org/',
          npm_config_ignore_scripts: 'true',
          npm_config_userconfig: '/dev/null',
          npm_config_globalconfig: '/dev/null.npmrc',
        },
      },
    ));
    // The token must never ride back out in tool output.
    const out = `${stdout}\n${stderr}`.split(token).join('[token hidden]').slice(-3000);
    const urlMatch = out.match(/https:\/\/[a-z0-9-]+\.web\.app/g);
    const url = urlMatch?.[0] || `https://${config.projectId}.web.app`;
    return { status: 'live', url, projectId: config.projectId, output: out };
  } catch (err: unknown) {
    const errRecord = isRecord(err) ? err : undefined;
    const out = (coerceToString(errRecord?.stdout || '') + coerceToString(errRecord?.stderr || '') + coerceToString(errRecord?.message || ''))
      .split(token).join('[token hidden]');
    return { status: 'error', projectId: config.projectId, error: `Firebase Hosting deploy failed: ${out.slice(-800)}` };
  }
}
