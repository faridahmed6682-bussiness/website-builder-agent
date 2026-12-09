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
  /** Assistant reply text served with the build. */
  reply: string;
  /** Generated site HTML (restored to the session preview on a hit). */
  html: string;
  previewUrl: string;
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

async function doLoadCache(): Promise<void> {
  try {
    const raw = await fs.readFile(CACHE_FILE, 'utf-8');
    // JSON.parse can return null / a scalar for a corrupt cache file —
    // type it honestly and only walk it when it is actually an object.
    const parsed: unknown = JSON.parse(raw);
    const now = Date.now();
    if (typeof parsed === 'object' && parsed !== null) {
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v !== 'object' || v === null) continue;
        const entry = v as Partial<BuildCacheEntry>;
        if (typeof entry.html !== 'string' || typeof entry.reply !== 'string') continue;
        // S14 F2: a hand-edited / corrupt cache file can carry a
        // non-numeric createdAt — `now - '...'` is NaN, and
        // `NaN > BUILD_CACHE_MAX_AGE_MS` is false, so the entry would
        // never expire. Drop rows with no usable createdAt (best-effort
        // cache; the writer always stamps a numeric createdAt).
        if (typeof entry.createdAt !== 'number' || !Number.isFinite(entry.createdAt)) continue;
        if (now - entry.createdAt > BUILD_CACHE_MAX_AGE_MS) continue; // expired
        // S14 F2: the map is keyed by the JSON key `k`, but eviction
        // used to delete by the entry's own `key` field — repair it
        // here so a mismatched `key` in the file can never desync the
        // two and stall eviction.
        entries.set(k, { ...entry, key: k } as BuildCacheEntry);
      }
    }
    // Enforce the entry bound on load (oldest-served first out).
    trimToMaxEntries();
  } catch { /* no cache yet */ }
  cacheLoaded = true;
}
const CACHE_STATS = { hits: 0, misses: 0 };

/** Normalise a build prompt so trivial rephrasings hit the same entry. */
export function normalizeBuildPrompt(prompt: string): string {
  return (prompt || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[।!?.]+$/g, '')
    .trim();
}

/** Cache key: sha256 over normalised prompt + model + task. */
export function buildCacheKey(prompt: string, model: string, task: string): string {
  const normalized = normalizeBuildPrompt(prompt);
  return createHash('sha256')
    .update(`build-cache-v1\n${task}\n${model}\n${normalized}`, 'utf-8')
    .digest('hex');
}

function entryBytes(entry: BuildCacheEntry): number {
  return Buffer.byteLength(entry.html || '', 'utf-8') + Buffer.byteLength(entry.reply || '', 'utf-8');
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

async function persistCache(): Promise<void> {
  const p = (async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    // R2 MEMORY F3: compact JSON — the old pretty-print
    // (JSON.stringify(..., null, 2)) roughly doubled the transient
    // string on every persist of a ~100 MB cache.
    await fs.writeFile(CACHE_FILE, JSON.stringify(Object.fromEntries(entries)), 'utf-8');
  })();
  saveInFlight = p;
  try {
    await p;
  } finally {
    if (saveInFlight === p) saveInFlight = null;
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

/** S14 F5: flush a pending debounced persist immediately. Called from
 * server.ts graceful shutdown (SIGTERM/SIGINT) so a build cached within
 * ~5 s of a redeploy is not silently lost; also awaits a persist
 * already in flight. No-op when nothing is pending. Throws on write
 * failure — callers that must not fail (shutdown) catch it. */
export async function flushBuildCache(): Promise<void> {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
    await persistCache();
    return;
  }
  if (saveInFlight) await saveInFlight;
}

/** Exact hit: returns the entry (bumping hits / lastServedAt) or null. */
export async function getBuildCacheEntry(key: string): Promise<BuildCacheEntry | null> {
  await loadCache();
  const entry = entries.get(key);
  if (!entry) { CACHE_STATS.misses++; return null; }
  // S14 F2: coerce createdAt — a non-numeric value makes the subtraction
  // NaN and `NaN > MAX_AGE` false, so the entry would never expire.
  // (doLoadCache drops such rows, but a set() caller passes createdAt
  // straight through, so guard here too; 0 means "expired".)
  const createdAt = typeof entry.createdAt === 'number' && Number.isFinite(entry.createdAt) ? entry.createdAt : 0;
  if (Date.now() - createdAt > BUILD_CACHE_MAX_AGE_MS) {
    entries.delete(key);
    saveCacheSoon();
    CACHE_STATS.misses++;
    return null;
  }
  entry.hits++;
  entry.lastServedAt = Date.now();
  CACHE_STATS.hits++;
  // R2 MEMORY F3: a read hit does NOT persist. The old code called
  // saveCacheSoon() here, so every hit re-serialised the whole cache
  // (~100–200 MB transient string) ~5 s after an ordinary cache-hit
  // turn. hits/lastServedAt now live in memory only and are persisted
  // on the next set/evict — losing them on restart costs nothing.
  return entry;
}

/** Store (or refresh) a finished build. Oversized HTML is refused;
 * an oversized reply is truncated to the reply cap (the build itself
 * is still cached — only the stored reply text is cut). */
export async function setBuildCacheEntry(entry: BuildCacheEntry): Promise<boolean> {
  await loadCache();
  if (Buffer.byteLength(entry.html || '', 'utf-8') > BUILD_CACHE_MAX_HTML_BYTES) return false;
  if (!entry.html || !entry.reply) return false;
  let reply = entry.reply;
  if (Buffer.byteLength(reply, 'utf-8') > BUILD_CACHE_MAX_REPLY_BYTES) {
    reply = Buffer.from(reply, 'utf-8').subarray(0, BUILD_CACHE_MAX_REPLY_BYTES).toString('utf-8');
  }
  trimToMaxEntries();
  if (!entries.has(entry.key) && entries.size >= BUILD_CACHE_MAX_ENTRIES) {
    // trimToMaxEntries only shrinks when over the bound; make room first.
    // S14 F2: delete by map key, same as trimToMaxEntries — deleting by
    // the entry's own `key` field is a no-op when the two disagree.
    const oldest = [...entries.entries()].sort(([, a], [, b]) => (a.lastServedAt || a.createdAt || 0) - (b.lastServedAt || b.createdAt || 0)).at(0);
    if (oldest) entries.delete(oldest[0]);
  }
  const prev = entries.get(entry.key);
  entries.set(entry.key, {
    ...entry,
    reply,
    createdAt: prev?.createdAt ?? entry.createdAt,
    hits: prev?.hits ?? 0,
    lastServedAt: Date.now(),
  });
  // Enforce the total byte budget after the insert (evicts oldest-served).
  trimToMaxEntries();
  saveCacheSoon();
  return true;
}

export function buildCacheStats(): { hits: number; misses: number; entries: number; maxEntries: number; maxAgeDays: number; maxHtmlBytes: number; maxReplyBytes: number; maxTotalBytes: number; totalBytes: number } {
  return {
    hits: CACHE_STATS.hits,
    misses: CACHE_STATS.misses,
    entries: entries.size,
    maxEntries: BUILD_CACHE_MAX_ENTRIES,
    maxAgeDays: BUILD_CACHE_MAX_AGE_MS / (24 * 60 * 60 * 1000),
    maxHtmlBytes: BUILD_CACHE_MAX_HTML_BYTES,
    maxReplyBytes: BUILD_CACHE_MAX_REPLY_BYTES,
    maxTotalBytes: BUILD_CACHE_MAX_TOTAL_BYTES,
    totalBytes: cacheTotalBytes(),
  };
}
