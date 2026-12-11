// Prompt/build response cache (STEP 13, P1).
//
// Audit finding (Q4 #3): repeat builds re-paid the full model cost — there
// was no response cache. This module stores a finished build (generated
// HTML + assistant reply) keyed by normalised prompt + requested model +
// task, in a server-side JSON file (same pattern as the router usage file
// in server/router/index.ts: data/<file>.json, lazy load, debounced save).
// Server-side file cache, not IndexedDB: the build flow is server-side
// (the agent loop runs in handleOrchestratedChat), so the cache must live
// where the loop runs — the client never sees the router at all on a hit.
//
// Bounds (so the cache cannot grow forever — R2 MEMORY F3 tightened
// these; the old 50 × 2 MiB bound held ~100 MB on a 512 MB instance):
//   BUILD_CACHE_MAX_ENTRIES   = 20 entries; oldest-by-last-served evicted first (LRU).
//   BUILD_CACHE_MAX_AGE_MS    = 7 days; entries older than this are dropped on load.
//   BUILD_CACHE_MAX_HTML_BYTES = 512 KiB per entry; larger builds are not stored.
//   BUILD_CACHE_MAX_REPLY_BYTES = 64 KiB per entry; longer replies are truncated.
//   BUILD_CACHE_MAX_TOTAL_BYTES = 8 MiB for the whole cache (html + reply).
// Read hits NEVER persist (persist only on set/evict) — the old code
// re-serialised the whole cache ~5 s after every hit.
// The file itself is runtime data under data/ (gitignored) and holds only
// generated HTML + reply text — never API keys.
import fs from 'fs/promises';
import path from 'path';
import { createHash } from 'crypto';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const CACHE_FILE = path.join(DATA_DIR, 'build-cache.json');
/** R2-P1-S14-L3: atomic-persist staging file (same directory, so the
 * rename onto the live file is atomic) and previous-generation backup. */
const CACHE_FILE_TMP = `${CACHE_FILE}.tmp`;
const CACHE_FILE_BAK = `${CACHE_FILE}.bak`;

export const BUILD_CACHE_MAX_ENTRIES = 20;
export const BUILD_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const BUILD_CACHE_MAX_HTML_BYTES = 512 * 1024; // 512 KiB
/** R2 MEMORY F3: the reply field used to have no size cap at all. */
export const BUILD_CACHE_MAX_REPLY_BYTES = 64 * 1024; // 64 KiB
/** R2 MEMORY F3: total byte budget for the whole cache (html + reply
 * across all entries). The old bound was 50 entries × 2 MiB ≈ 100 MB
 * retained on a process with ~174 MB of headroom. 20 × 512 KiB HTML
 * + 20 × 64 KiB reply ≈ 11.5 MB worst case; the 8 MiB total budget
 * binds first and evicts oldest-served entries to stay under it. */
export const BUILD_CACHE_MAX_TOTAL_BYTES = 8 * 1024 * 1024; // 8 MiB
/** R2-P2-S14-L7: 'auto' entries resolve through live-fetched fallback
 * chains, so the roster can move without a code change — give them a
 * 24 h TTL instead of 7 days so a previous default model's output
 * cannot keep serving for a week. Explicit-model entries keep 7 days. */
export const BUILD_CACHE_AUTO_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 h
/** R2-P2-S14-L3: metadata caps — the stored prompt is debug-only, so it
 * is truncated; model/task/builtByModel/fingerprint are short ids. */
export const BUILD_CACHE_MAX_PROMPT_BYTES = 4 * 1024; // 4 KiB
export const BUILD_CACHE_MAX_METADATA_CHARS = 256;
/** R2-P2-S14-L3: refuse to read/parse a cache file larger than this —
 * a legitimate file is bounded by the 8 MiB total budget plus JSON
 * escaping overhead; anything far beyond that is corrupt/hand-edited
 * and must not be materialised whole on a 512 MB instance. */
export const BUILD_CACHE_MAX_FILE_BYTES = 32 * 1024 * 1024; // 32 MiB

function maxAgeForModel(model: string): number {
  return model === 'auto' ? BUILD_CACHE_AUTO_MAX_AGE_MS : BUILD_CACHE_MAX_AGE_MS;
}

function truncateBytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf-8') <= maxBytes) return text;
  return Buffer.from(text, 'utf-8').subarray(0, maxBytes).toString('utf-8');
}

function capMetadata(text: string): string {
  return text.slice(0, BUILD_CACHE_MAX_METADATA_CHARS);
}

export interface BuildCacheEntry {
  key: string;
  /** Normalised prompt (lowercased, whitespace-collapsed) — for debugging. */
  prompt: string;
  /** Requested model key component: the selected model, or 'auto'. */
  model: string;
  /** Task kind the build ran under — always 'coding' for cached builds. */
  task: string;
  /** Model that actually produced the build (may differ from `model` on failover). */
  builtByModel?: string;
  /** R2-P1-S14-M1: fingerprint (sha256 hex, see
   * projectFingerprintForPreview) of the session's preview file as it
   * stood when this build was stored — the project state the prompt
   * was applied to. The serve gate compares it against the hitting
   * session's current fingerprint so an entry built onto one project
   * is never served onto a different one. Absent on entries stored
   * before this field existed (treated as a fresh-session origin). */
  projectFingerprint?: string;
  /** R2-P2-S14-M2: fingerprint of the project AFTER this build landed
   * (same multi-file shape as projectFingerprint). A repeat prompt in
   * the same session sees the post-build project, which matches
   * neither the origin fingerprint nor (for React projects) an
   * index.html-only check — the gate serves when the current project
   * matches either fingerprint. Absent on pre-M2 entries. */
  projectFingerprintAfter?: string;
  /** Assistant reply text served with the build. */
  reply: string;
  /** Generated site HTML (restored to the session preview on a hit). */
  html: string;
  createdAt: number;
  lastServedAt: number;
  hits: number;
}

const entries = new Map<string, BuildCacheEntry>();
let cacheLoaded = false;
// L4: shared load promise (jobs.ts pattern) — the old code set
// cacheLoaded = true BEFORE the async read finished, so a concurrent
// caller proceeded with an empty cache and a later write could clobber
// the just-loaded entries.
let cacheLoadPromise: Promise<void> | null = null;

async function loadCache(): Promise<void> {
  if (cacheLoaded) return;
  if (!cacheLoadPromise) cacheLoadPromise = doLoadCache();
  await cacheLoadPromise;
}

async function readCacheFileCapped(file: string): Promise<unknown> {
  // R2-P2-S14-L3: stat-check before reading so an oversized corrupt
  // file is never fully materialised/parsed.
  const st = await fs.stat(file);
  if (st.size > BUILD_CACHE_MAX_FILE_BYTES) throw new Error('build cache file too large');
  return JSON.parse(await fs.readFile(file, 'utf-8'));
}

async function doLoadCache(): Promise<void> {
  let parsed: unknown = null;
  let loadedFromBak = false;
  try {
    // JSON.parse can return null / a scalar for a corrupt cache file —
    // type it honestly and only walk it when it is actually an object.
    parsed = await readCacheFileCapped(CACHE_FILE);
  } catch {
    // R2-P1-S14-L3: the primary file may be torn (a crash mid-write
    // predates atomic persist, or a hand edit broke it) — fall back
    // to the previous generation instead of discarding the whole cache.
    try {
      parsed = await readCacheFileCapped(CACHE_FILE_BAK);
      loadedFromBak = true;
    } catch { /* no cache yet */ }
  }
  try {
    const now = Date.now();
    if (typeof parsed === 'object' && parsed !== null) {
      // R2-P2-S14-L3: bound rows considered (legit files hold <= 20).
      for (const [k, v] of Object.entries(parsed).slice(0, 100)) {
        if (k.length > BUILD_CACHE_MAX_METADATA_CHARS) continue;
        if (typeof v !== 'object' || v === null) continue;
        const entry = v as Partial<BuildCacheEntry>;
        if (typeof entry.html !== 'string' || typeof entry.reply !== 'string') continue;
        // S14 F2: a hand-edited / corrupt cache file can carry a
        // non-numeric createdAt — `now - '...'` is NaN, and
        // `NaN > BUILD_CACHE_MAX_AGE_MS` is false, so the entry would
        // never expire. Drop rows with no usable createdAt (best-effort
        // cache; the writer always stamps a numeric createdAt).
        if (typeof entry.createdAt !== 'number' || !Number.isFinite(entry.createdAt)) continue;
        // R2-P2-S14-L4: clamp a future createdAt (clock skew / hand
        // edit) to now — unclamped it would never expire. R2-P2-S14-L7:
        // 'auto' entries expire after 24 h, not 7 days.
        const createdAt = Math.min(entry.createdAt, now);
        const model = capMetadata(typeof entry.model === 'string' ? entry.model : '');
        if (now - createdAt > maxAgeForModel(model)) continue; // expired
        // R2-P1-S14-L4: enforce the same per-entry caps set() enforces
        // — a hand-edited cache file can otherwise load an entry set()
        // would have refused, and get() would serve a multi-MB blob.
        if (Buffer.byteLength(entry.html, 'utf-8') > BUILD_CACHE_MAX_HTML_BYTES) continue;
        if (Buffer.byteLength(entry.reply, 'utf-8') > BUILD_CACHE_MAX_REPLY_BYTES) continue;
        // R2-P1-S14-L4: coerce lastServedAt/hits to finite numbers — a
        // corrupt value silently distorts LRU order (NaN in the
        // eviction comparator; a huge lastServedAt pins a stale entry
        // while fresh ones are evicted).
        // R2-P2-S14-L4: clamp future lastServedAt too — a far-future
        // value would pin the entry last in every LRU eviction.
        const lastServedAt = typeof entry.lastServedAt === 'number' && Number.isFinite(entry.lastServedAt)
          ? Math.min(entry.lastServedAt, now)
          : createdAt;
        const hits = typeof entry.hits === 'number' && Number.isFinite(entry.hits) && entry.hits >= 0
          ? Math.floor(entry.hits)
          : 0;
        // S14 F2: the map is keyed by the JSON key `k`, but eviction
        // used to delete by the entry's own `key` field — repair it
        // here so a mismatched `key` in the file can never desync the
        // two and stall eviction. R2-P1-S14-L5: build the entry from
        // named fields only — a legacy `previewUrl` (or any other junk
        // field) in the file is dropped here and never re-persisted.
        entries.set(k, {
          key: k,
          // R2-P2-S14-L3: cap metadata lengths on load, same as set().
          prompt: truncateBytes(typeof entry.prompt === 'string' ? entry.prompt : '', BUILD_CACHE_MAX_PROMPT_BYTES),
          model,
          task: capMetadata(typeof entry.task === 'string' ? entry.task : ''),
          builtByModel: typeof entry.builtByModel === 'string' ? capMetadata(entry.builtByModel) : undefined,
          projectFingerprint: typeof entry.projectFingerprint === 'string' ? capMetadata(entry.projectFingerprint) : undefined,
          projectFingerprintAfter: typeof entry.projectFingerprintAfter === 'string' ? capMetadata(entry.projectFingerprintAfter) : undefined,
          reply: entry.reply,
          html: entry.html,
          createdAt,
          lastServedAt,
          hits,
        });
      }
    }
    // Enforce the entry bound on load (oldest-served first out).
    trimToMaxEntries();
  } catch { /* no cache yet */ }
  // R2-P1-S14-L3: the primary file was unusable and we fell back to
  // .bak — rewrite the primary from the loaded entries so the next
  // boot does not depend on the backup.
  if (loadedFromBak) saveCacheSoon();
  cacheLoaded = true;
}
const CACHE_STATS = { hits: 0, misses: 0, gatedOut: 0 };

/** Normalise a build prompt so trivial rephrasings hit the same entry. */
export function normalizeBuildPrompt(prompt: string): string {
  return (prompt || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[।!?.]+$/g, '')
    .trim();
}

export interface BuildCacheTurnConfig {
  mode?: string;
  developerPersona?: string;
  customSystemInstruction?: string;
  outputFormat?: string;
  multiAgent?: boolean;
  coderEngine?: string;
  preferredProvider?: string;
}

/** R2-P2-S14-M1: hash of the turn configuration that changes what a
 * build produces. Defaults are normalised so an omitted field and its
 * explicit default key identically; the raw persona/instruction text
 * never enters the stored entry, only this digest in the key. */
export function buildCacheConfigScope(config: BuildCacheTurnConfig): string {
  return createHash('sha256')
    .update(JSON.stringify([
      config.mode || 'general',
      config.developerPersona || '',
      config.customSystemInstruction || '',
      config.outputFormat || 'auto',
      config.multiAgent !== false,
      config.coderEngine || 'chat',
      config.preferredProvider || 'all',
    ]), 'utf-8')
    .digest('hex');
}

/** Cache key: sha256 over normalised prompt + model + task + owner
 * scope. R2-P1-S14-M1: `scope` is the acting owner (Firebase uid when
 * signed in, else the pairing/legacy owner key) — an entry stored by
 * one owner never serves another owner's session. R2-P1-S14-L7: the
 * version marker in the key orphans pre-bump entries; they expire
 * unserved within their TTL. 'auto' entries additionally expire
 * after 24 h (R2-P2-S14-L7) because the default roster is chosen
 * per agent call through fallback chains over a live-fetched
 * OpenRouter free list and can move without a code change. */
export function buildCacheKey(prompt: string, model: string, task: string, scope = '', configScope = ''): string {
  const normalized = normalizeBuildPrompt(prompt);
  // R2-P2-S14-M1: v3 adds the turn-config component (and the caller now
  // keys the actually-selected model for every provider, not only
  // Gemini) — v2 entries keyed without config are orphaned.
  return createHash('sha256')
    .update(`build-cache-v3\n${task}\n${model}\n${scope}\n${configScope}\n${normalized}`, 'utf-8')
    .digest('hex');
}

/** R2-P1-S14-M1: fingerprint of a session's current preview file — the
 * project state a follow-up build prompt would apply to. `null` (no
 * preview file yet) fingerprints as '' (fresh session, nothing to
 * clobber). The hex digest is what an entry stores as
 * `projectFingerprint`; the raw HTML never enters the cache key. */
export function projectFingerprintForPreview(html: string | null): string {
  if (html === null) return '';
  return createHash('sha256').update(html, 'utf-8').digest('hex');
}

/** R2-P2-S14-M2: fingerprint of a session's whole project shape, not
 * just index.html — React projects are multi-file (package.json,
 * src/App.tsx, src/main.tsx, ...), and two sessions can share a
 * byte-identical scaffold index.html while their src/ differs
 * completely. `content: null` marks an absent file; when every file
 * is absent the fingerprint is '' (fresh session, nothing to clobber).
 * Presence is part of the digest, so src/ files with no index.html
 * yet do NOT read as a fresh session. */
export function projectFingerprintForFiles(files: Array<{ path: string; content: string | null }>): string {
  if (files.every((f) => f.content === null)) return '';
  const hash = createHash('sha256');
  for (const f of files) {
    hash.update(f.path, 'utf-8');
    hash.update('\0', 'utf-8');
    if (f.content === null) {
      hash.update('absent\0', 'utf-8');
    } else {
      hash.update(`present:${String(Buffer.byteLength(f.content, 'utf-8'))}\0`, 'utf-8');
      hash.update(f.content, 'utf-8');
      hash.update('\0', 'utf-8');
    }
  }
  return hash.digest('hex');
}

/** R2-P1-S14-M1: may a cache hit be served to a session whose current
 * project state is (`currentFingerprint`, `currentHtml`)? Serve only
 * when nothing would be clobbered:
 *  - no preview file yet (fresh session), or
 *  - this session already holds exactly this build, or
 *  - the project is unchanged since the entry was stored (its
 *    fingerprint matches the entry's origin fingerprint).
 * Anything else means the entry was built onto a DIFFERENT project —
 * serving it would overwrite this session's preview with a foreign
 * site, so the turn must build for real. R2-P2-S14-M2: fingerprints
 * cover the multi-file project shape; the gate also accepts the
 * post-build fingerprint (repeat prompt in the building session) and,
 * for pre-M2 entries, an identical preview only when index.html is
 * the sole project file. */
export function isCacheHitSafeForProject(
  entry: BuildCacheEntry,
  currentFingerprint: string,
  currentHtml: string | null,
  opts: { onlyPreviewPresent?: boolean } = {},
): boolean {
  // R2-P2-S14-M2: fresh means NO project files at all (empty
  // fingerprint) — a missing index.html with src/ files present is an
  // existing project, not a fresh session.
  if (currentFingerprint === '') return true;
  // Project unchanged since the entry was stored (origin state), or
  // this session already holds exactly the post-build project state
  // (repeat prompt in the session that built it).
  if ((entry.projectFingerprint ?? '') === currentFingerprint) return true;
  if (entry.projectFingerprintAfter && entry.projectFingerprintAfter === currentFingerprint) return true;
  // Pre-M2 entries carry no post-build fingerprint: an identical
  // preview serves only when index.html is the ONLY project file, so
  // there is no unseen src/ state a foreign project could hide behind
  // a byte-identical scaffold index.html.
  if (currentHtml !== null && currentHtml === entry.html && opts.onlyPreviewPresent) return true;
  return false;
}

function entryBytes(entry: BuildCacheEntry): number {
  // R2-P2-S14-L3: count metadata too — a multi-MB stored prompt used
  // to be invisible to the total budget.
  let total = 0;
  for (const field of [entry.key, entry.prompt, entry.model, entry.task, entry.builtByModel, entry.projectFingerprint, entry.projectFingerprintAfter, entry.reply, entry.html]) {
    total += Buffer.byteLength(field || '', 'utf-8');
  }
  return total;
}

function cacheTotalBytes(): number {
  let total = 0;
  for (const entry of entries.values()) total += entryBytes(entry);
  return total;
}

/** R2 MEMORY F3: total-bytes budget, exposed for tests. */
export function buildCacheTotalBytes(): number {
  return cacheTotalBytes();
}

function trimToMaxEntries(): void {
  // Evict oldest-by-last-served first until both the entry count and
  // the total byte budget hold.
  while (
    entries.size > BUILD_CACHE_MAX_ENTRIES ||
    cacheTotalBytes() > BUILD_CACHE_MAX_TOTAL_BYTES
  ) {
    // S14 F2: sort/delete by MAP key — the old code deleted by
    // `victim.key`, which is a no-op when a stored entry's `key` field
    // doesn't match its map key, so the loop condition never changed
    // and the synchronous while loop spun forever, hanging the server.
    const sorted = [...entries.entries()].sort(([, a], [, b]) => (a.lastServedAt || a.createdAt || 0) - (b.lastServedAt || b.createdAt || 0));
    const victim = sorted.at(0);
    if (!victim) break;
    entries.delete(victim[0]);
  }
}

let saveTimer: NodeJS.Timeout | null = null;
/** A persist currently running (if any) — flushBuildCache awaits it so
 * shutdown never exits underneath a write already in flight. */
let saveInFlight: Promise<void> | null = null;
/** R2-P1-S14-L6: serialised persist queue — every persist chains onto
 * the previous one, so two overlapping writes can never land a stale
 * snapshot over newer data (the old code fired an unguarded writeFile
 * per persist and only tracked the latest in saveInFlight). */
let saveQueue: Promise<void> = Promise.resolve();

async function persistCache(): Promise<void> {
  const run = saveQueue.then(async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    // R2 MEMORY F3: compact JSON — the old pretty-print
    // (JSON.stringify(..., null, 2)) roughly doubled the transient
    // string on every persist of a ~100 MB cache.
    const payload = JSON.stringify(Object.fromEntries(entries));
    // R2-P1-S14-L3: atomic install — write to a staging file in the
    // same directory, then rename it over the live file (atomic on the
    // same filesystem), so a SIGKILL / heap-OOM kill mid-write can
    // never leave a truncated build-cache.json. The previous
    // generation is kept as .bak for the load fallback.
    await fs.writeFile(CACHE_FILE_TMP, payload, 'utf-8');
    await fs.rename(CACHE_FILE, CACHE_FILE_BAK).catch(() => { /* first persist — no live file yet */ });
    await fs.rename(CACHE_FILE_TMP, CACHE_FILE);
  });
  // Keep the chain alive past a failure so a later persist still runs.
  saveQueue = run.catch(() => undefined);
  saveInFlight = run;
  try {
    await run;
  } finally {
    if (saveInFlight === run) saveInFlight = null;
  }
}

function saveCacheSoon(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    persistCache()
      // LOW bug (silent write failure): the old `.catch(() => {})` dropped
      // cache data without a trace. Log it as an error.
      .catch((e: unknown) => { console.error('[build-cache] Failed to persist cache:', e); });
  }, 5000);
  saveTimer.unref();
}

let flushPromise: Promise<void> | null = null;

/** S14 F5: flush a pending debounced persist immediately. Called from
 * server.ts graceful shutdown (SIGTERM/SIGINT) so a build cached within
 * ~5 s of a redeploy is not silently lost; also awaits a persist
 * already in flight. No-op when nothing is pending. Throws on write
 * failure — callers that must not fail (shutdown) catch it. */

export function flushBuildCache(): Promise<void> {
  // R2-P2-S14-L5: concurrent callers share ONE flush — previously a
  // second caller (forced-exit timer racing the close callback) saw
  // no timer, awaited only the in-flight persist, and returned to
  // process.exit while the first caller had not yet persisted the
  // newest entry.
  if (!flushPromise) {
    flushPromise = (async () => {
      // A flush during the initial load must wait for it: a .bak
      // fallback load arms saveCacheSoon(), which shutdown must then
      // collect below instead of exiting underneath it.
      if (cacheLoadPromise) await cacheLoadPromise.catch(() => undefined);
      for (;;) {
        if (saveTimer) {
          clearTimeout(saveTimer);
          saveTimer = null;
          // persistCache chains onto the serialised queue, so it
          // writes the newest snapshot after any in-flight persist.
          await persistCache();
          continue;
        }
        if (saveInFlight) {
          await saveInFlight.catch(() => undefined);
          continue;
        }
        break;
      }
    })().finally(() => { flushPromise = null; });
  }
  return flushPromise;
}

/** Exact hit: returns the entry or null. By default this accounts the
 * hit (bumping hits / lastServedAt / stats) — pass
 * `{ account: false }` to peek without accounting (R2-P2-S14-L9: the
 * orchestrator peeks, runs the project gate and the preview write,
 * and only then calls recordBuildCacheHit, so gated-out or failed
 * hits never refresh LRU recency or inflate hit stats). A miss is
 * counted either way. */
export async function getBuildCacheEntry(key: string, opts: { account?: boolean } = {}): Promise<BuildCacheEntry | null> {
  await loadCache();
  const entry = entries.get(key);
  if (!entry) { CACHE_STATS.misses++; return null; }
  // S14 F2: coerce createdAt — a non-numeric value makes the subtraction
  // NaN and `NaN > MAX_AGE` false, so the entry would never expire.
  // (doLoadCache drops such rows, but a set() caller passes createdAt
  // straight through, so guard here too; 0 means "expired".)
  const now = Date.now();
  let createdAt = typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt) ? entry.createdAt : 0;
  // R2-P2-S14-L4: clamp a future createdAt to now (never-expires bug);
  // R2-P2-S14-L7: 'auto' entries expire after 24 h, not 7 days.
  if (createdAt > now) { createdAt = now; entry.createdAt = now; }
  if (typeof entry.lastServedAt === 'number' && entry.lastServedAt > now) entry.lastServedAt = now;
  if (now - createdAt > maxAgeForModel(entry.model || '')) {
    entries.delete(key);
    saveCacheSoon();
    CACHE_STATS.misses++;
    return null;
  }
  if (opts.account !== false) recordBuildCacheHit(key);
  // R2 MEMORY F3: a read hit does NOT persist. The old code called
  // saveCacheSoon() here, so every hit re-serialised the whole cache
  // (~100–200 MB transient string) ~5 s after an ordinary cache-hit
  // turn. hits/lastServedAt now live in memory only and are persisted
  // on the next set/evict — losing them on restart costs nothing.
  return entry;
}

/** R2-P2-S14-L9: account a hit that actually served (gate passed and
 * preview write succeeded). Returns the bumped entry, or null if it
 * vanished meanwhile. */
export function recordBuildCacheHit(key: string): BuildCacheEntry | null {
  const entry = entries.get(key);
  if (!entry) return null;
  entry.hits++;
  entry.lastServedAt = Date.now();
  CACHE_STATS.hits++;
  return entry;
}

/** R2-P2-S14-L9: count a lookup the project gate refused, separately
 * from served hits. */
export function noteBuildCacheGatedOut(): void {
  CACHE_STATS.gatedOut++;
}

/** Store (or refresh) a finished build. Oversized HTML is refused;
 * an oversized reply is truncated to the reply cap (the build itself
 * is still cached — only the stored reply text is cut). */
export async function setBuildCacheEntry(entry: BuildCacheEntry): Promise<boolean> {
  await loadCache();
  if (Buffer.byteLength(entry.html || '', 'utf-8') > BUILD_CACHE_MAX_HTML_BYTES) return false;
  if (!entry.html || !entry.reply) return false;
  if (!entry.key || entry.key.length > BUILD_CACHE_MAX_METADATA_CHARS) return false;
  const reply = truncateBytes(entry.reply, BUILD_CACHE_MAX_REPLY_BYTES);
  // R2-P2-S14-L3/L4: cap metadata and clamp timestamps at the store
  // boundary too, not only on load.
  const now = Date.now();
  const sanitized: BuildCacheEntry = {
    key: entry.key,
    prompt: truncateBytes(entry.prompt || '', BUILD_CACHE_MAX_PROMPT_BYTES),
    model: capMetadata(entry.model || ''),
    task: capMetadata(entry.task || ''),
    builtByModel: entry.builtByModel ? capMetadata(entry.builtByModel) : undefined,
    projectFingerprint: entry.projectFingerprint ? capMetadata(entry.projectFingerprint) : undefined,
    projectFingerprintAfter: entry.projectFingerprintAfter ? capMetadata(entry.projectFingerprintAfter) : undefined,
    reply,
    html: entry.html,
    createdAt: typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt)
      ? Math.min(entry.createdAt, now)
      : now,
    lastServedAt: now,
    hits: typeof entry.hits === 'number' && Number.isFinite(entry.hits) && entry.hits >= 0
      ? Math.floor(entry.hits)
      : 0,
  };
  trimToMaxEntries();
  if (!entries.has(sanitized.key) && entries.size >= BUILD_CACHE_MAX_ENTRIES) {
    // trimToMaxEntries only shrinks when over the bound; make room first.
    // S14 F2: delete by map key, same as trimToMaxEntries — deleting by
    // the entry's own `key` field is a no-op when the two disagree.
    const oldest = [...entries.entries()].sort(([, a], [, b]) => (a.lastServedAt || a.createdAt || 0) - (b.lastServedAt || b.createdAt || 0)).at(0);
    if (oldest) entries.delete(oldest[0]);
  }
  const prev = entries.get(sanitized.key);
  // Preserve the original createdAt/hits on refresh — unless the
  // previous entry is already past its TTL (e.g. a rebuild-anyway of
  // a >24 h 'auto' entry), where preserving it would store a build
  // that expires on the very next get.
  const prevExpired = !prev || now - Math.min(prev.createdAt, now) > maxAgeForModel(sanitized.model);
  entries.set(sanitized.key, {
    ...sanitized,
    createdAt: prevExpired ? sanitized.createdAt : Math.min(prev.createdAt, now),
    hits: prev?.hits ?? sanitized.hits,
    lastServedAt: now,
  });
  // Enforce the total byte budget after the insert (evicts oldest-served).
  trimToMaxEntries();
  saveCacheSoon();
  return true;
}

export function buildCacheStats(): { hits: number; misses: number; gatedOut: number; entries: number; maxEntries: number; maxAgeDays: number; maxHtmlBytes: number; maxReplyBytes: number; maxTotalBytes: number; totalBytes: number } {
  return {
    hits: CACHE_STATS.hits,
    misses: CACHE_STATS.misses,
    gatedOut: CACHE_STATS.gatedOut,
    entries: entries.size,
    maxEntries: BUILD_CACHE_MAX_ENTRIES,
    maxAgeDays: BUILD_CACHE_MAX_AGE_MS / (24 * 60 * 60 * 1000),
    maxHtmlBytes: BUILD_CACHE_MAX_HTML_BYTES,
    maxReplyBytes: BUILD_CACHE_MAX_REPLY_BYTES,
    maxTotalBytes: BUILD_CACHE_MAX_TOTAL_BYTES,
    totalBytes: cacheTotalBytes(),
  };
}
