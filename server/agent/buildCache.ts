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
/** R2-P3-S14-M1/L2: bounds for fingerprinting a session project
 * directory (whole-directory walk, not a fixed file list). A project
 * beyond any bound is `unreadable` for cache purposes — lookup and
 * store are skipped that turn rather than materialising/hashing an
 * unbounded tree on a 512 MB instance. */
export const BUILD_CACHE_PROJECT_MAX_FILES = 512;
export const BUILD_CACHE_PROJECT_MAX_FILE_BYTES = 1024 * 1024; // 1 MiB per file
export const BUILD_CACHE_PROJECT_MAX_TOTAL_BYTES = 8 * 1024 * 1024; // 8 MiB hashed
export const BUILD_CACHE_PROJECT_MAX_DEPTH = 10;
/** R2-P3-S14-M2: cap on the serialised context (history + memory +
 * lessons + persona + recall) folded into the cache key. Beyond it
 * the turn is simply not cacheable — truncating the digest input
 * would let two different contexts collide. */
export const BUILD_CACHE_CONTEXT_MAX_BYTES = 1024 * 1024; // 1 MiB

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
  /** R2-P3-S14-M1: true only when the post-build project consisted
   * solely of index.html (plus agent bookkeeping PLAN.md/tasks.md),
   * so the stored HTML is the ENTIRE project state a hit restores.
   * Multi-file (React) builds are never stored: their index.html is
   * a scaffold shell referencing src/ the entry cannot restore, and
   * serving it into a fresh session produced a blank site announced
   * as success. Absent/false (incl. every pre-fix entry) never serves. */
  soleFileBuild?: boolean;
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
        // R2-P3-S14-M1: only sole-file builds are serveable (see
        // soleFileBuild) — drop pre-fix / multi-file rows on load so
        // a stored React shell can never serve into a fresh session.
        if (entry.soleFileBuild !== true) continue;
        if (!buildCacheHtmlIsSelfContained(entry.html)) continue;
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
          soleFileBuild: true,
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

/** R2-P3-S14-L1: the cache model component derives from the
 * ADMISSIBLE selection only. An inadmissible selection (expired
 * time-limited free id, excluded paid/media id) must key as 'auto' —
 * deriving it from the raw selection collapsed e.g. an expired
 * non-Gemini id onto 'gemini-3.8-flash', colliding with (and
 * polluting, at the 7-day explicit TTL) a genuine explicit
 * Gemini 3.8 Flash selection's entries. */
export function buildCacheModelKey(
  safeSelectedModel: string | null,
  explicitGeminiModel: string | null,
): string {
  return safeSelectedModel ? (explicitGeminiModel ?? safeSelectedModel) : 'auto';
}

/** R2-P3-S14-M2: digest of everything besides prompt/model/config
 * that shapes a build turn — conversation history (recent window +
 * dropped turns the rolling summary covers), owner memory, lessons,
 * persona, per-chat recall, persisted plan, workspace notes, disk
 * build stack, first-build flag. Each part is serialised separately
 * with a length prefix; returns null (turn not cacheable) when the
 * serialised total exceeds the cap or a part cannot serialise —
 * never a truncated digest two different contexts could share. The
 * raw text never enters the stored entry, only this digest in the key. */
export function buildCacheContextScope(parts: unknown[]): string | null {
  const hash = createHash('sha256');
  let total = 0;
  for (const part of parts) {
    let text: string;
    if (typeof part === 'string') {
      text = part;
    } else {
      try {
        text = JSON.stringify(part ?? null) ?? 'null';
      } catch {
        return null;
      }
    }
    total += Buffer.byteLength(text, 'utf-8');
    if (total > BUILD_CACHE_CONTEXT_MAX_BYTES) return null;
    hash.update(`${String(Buffer.byteLength(text, 'utf-8'))}:`, 'utf-8');
    hash.update(text, 'utf-8');
    hash.update('\0', 'utf-8');
  }
  return hash.digest('hex');
}

/** R2-P3-S14-M1: is this HTML a complete site on its own, with no
 * local script/stylesheet it depends on? A React scaffold shell
 * (`<script type="module" src="/src/main.tsx">`) is not — restored
 * without its src/ it renders blank. Remote (scheme://, //host),
 * data:/blob: and fragment references are fine; any other script
 * src / stylesheet href names a file a sole-file entry cannot
 * restore, so the build must not be cached or served. */
export function buildCacheHtmlIsSelfContained(html: string): boolean {
  const isLocalRef = (ref: string): boolean => {
    const r = ref.trim();
    if (!r || r.startsWith('#') || r.startsWith('//')) return false;
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(r)) return false; // http:, data:, blob:, …
    return true;
  };
  const attr = (tag: string, name: string): string | null => {
    const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
    return m ? (m[1] ?? m[2] ?? m[3] ?? '') : null;
  };
  for (const m of html.matchAll(/<script\b[^>]*>/gi)) {
    const src = attr(m[0], 'src');
    if (src !== null && isLocalRef(src)) return false;
  }
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    const href = attr(m[0], 'href');
    if (href === null || !isLocalRef(href)) continue;
    const rel = (attr(m[0], 'rel') || '').toLowerCase();
    if (rel.includes('stylesheet') || /\.css(?:[?#]|$)/i.test(href.trim())) return false;
  }
  return true;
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
  // R2-P3-S14-M1/M2: v4 — the config-scope component now also carries
  // the history/memory context digest, and only sole-file builds are
  // stored; v3 entries (keyed without context, possibly React
  // shells) are orphaned and expire unserved.
  return createHash('sha256')
    .update(`build-cache-v4\n${task}\n${model}\n${scope}\n${configScope}\n${normalized}`, 'utf-8')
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
 * when nothing would be clobbered and the restored HTML is the whole
 * site:
 *  - the entry is a sole-file, self-contained build (R2-P3-S14-M1 —
 *    a multi-file/React entry's index.html shell without its src/
 *    must never serve, fresh session included), and
 *  - no project files at all (fresh session), or
 *  - this session already holds exactly the post-build project
 *    state (whole-directory fingerprint match), or
 *  - the project is unchanged since the entry was stored (origin
 *    fingerprint match) AND index.html is its sole project file —
 *    an origin match with other files present would leave foreign
 *    components beside the restored HTML (hybrid project), or
 *  - an identical preview that is the sole project file.
 * Anything else means the entry was built onto a DIFFERENT project —
 * serving it would overwrite this session's preview with a foreign
 * site, so the turn must build for real. */
export function isCacheHitSafeForProject(
  entry: BuildCacheEntry,
  currentFingerprint: string,
  currentHtml: string | null,
  opts: { onlyPreviewPresent?: boolean } = {},
): boolean {
  // R2-P3-S14-M1: only sole-file self-contained builds ever serve.
  if (entry.soleFileBuild !== true) return false;
  if (!buildCacheHtmlIsSelfContained(entry.html)) return false;
  // R2-P2-S14-M2: fresh means NO project files at all (empty
  // fingerprint) — a missing index.html with src/ files present is an
  // existing project, not a fresh session. R2-P3-S14-M1: the
  // fingerprint now covers the whole project directory, so a
  // session holding only src/components/*.tsx is not fresh either.
  if (currentFingerprint === '') return true;
  // This session already holds exactly the post-build project state
  // (repeat prompt in the session that built it).
  if (entry.projectFingerprintAfter && entry.projectFingerprintAfter === currentFingerprint) return true;
  // Project unchanged since the entry was stored (origin state) —
  // only when index.html is the sole project file, so no unseen
  // files survive beside the restored HTML.
  if ((entry.projectFingerprint ?? '') === currentFingerprint && opts.onlyPreviewPresent) return true;
  // Identical preview serves only when index.html is the ONLY
  // project file, so there is no unseen src/ state a foreign
  // project could hide behind a byte-identical scaffold index.html.
  if (currentHtml !== null && currentHtml === entry.html && opts.onlyPreviewPresent) return true;
  return false;
}

export interface BuildCacheProjectState {
  /** Current index.html content (bounded by the per-file cap), or null when absent. */
  preview: string | null;
  /** Whole-directory fingerprint; '' when the project holds no files at all. */
  fingerprint: string;
  /** index.html present and no project files beyond it (agent
   * bookkeeping PLAN.md/tasks.md at the root does not count — it is
   * not site runtime state a hit would need to restore). */
  onlyPreviewPresent: boolean;
  /** State could not be established safely (read error, symlink
   * preview/root, special file, or a walk bound exceeded) — the
   * caller must skip both lookup and store this turn. */
  unreadable: boolean;
  fileCount: number;
}

/** Generated/dependency dirs excluded from the fingerprint — their
 * contents are not project source a hit could hybridise with. */
const BUILD_CACHE_SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.next', 'coverage', '.versions']);
/** Agent bookkeeping at the project root (planFile.ts) — included in
 * the fingerprint (it shapes builds), excluded from the sole-file
 * determination (a hit need not restore it for the site to work). */
const BUILD_CACHE_BOOKKEEPING_FILES = new Set(['PLAN.md', 'tasks.md']);

/** R2-P3-S14-M1/L2/L3: fingerprint a session project DIRECTORY by a
 * bounded walk (skipping node_modules/.git/dist/…), not a fixed
 * 9-file list — src/components/*.tsx and every other project file
 * now enter the fingerprint, so two sessions differing only there
 * no longer collide. Files are stat-capped before reading and
 * hashed in 64 KiB chunks (only index.html, itself capped, is
 * retained); a file/project beyond the bounds, a read error, a
 * special file, or a symlinked root/index.html (R2-P3-S14-L3: the
 * hit write must never follow it outside the session) makes the
 * state `unreadable`. Other symlinks are recorded by link target
 * and never followed. A missing directory is a fresh session. */
export async function readBuildCacheProjectState(sessionDirAbs: string): Promise<BuildCacheProjectState> {
  const fresh: BuildCacheProjectState = { preview: null, fingerprint: '', onlyPreviewPresent: false, unreadable: false, fileCount: 0 };
  let rootStat;
  try {
    rootStat = await fs.lstat(sessionDirAbs);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return fresh;
    return { ...fresh, unreadable: true };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return { ...fresh, unreadable: true };

  const records: Array<{ rel: string; kind: string; size: number; digest: string }> = [];
  let preview: string | null = null;
  let totalBytes = 0;
  let unreadable = false;

  const walk = async (relDir: string, depth: number): Promise<void> => {
    if (unreadable) return;
    if (depth > BUILD_CACHE_PROJECT_MAX_DEPTH) { unreadable = true; return; }
    let dirents;
    try {
      dirents = await fs.readdir(path.join(sessionDirAbs, relDir), { withFileTypes: true });
    } catch {
      unreadable = true;
      return;
    }
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const dirent of dirents) {
      if (unreadable) return;
      const rel = relDir ? `${relDir}/${dirent.name}` : dirent.name;
      const abs = path.join(sessionDirAbs, rel);
      if (dirent.isSymbolicLink()) {
        // Never follow. A symlinked index.html is unreadable: the
        // hit write would create/write its target outside the
        // session (L3). Other links fingerprint by target text.
        if (rel === 'index.html') { unreadable = true; return; }
        let target: string;
        try {
          target = await fs.readlink(abs);
        } catch {
          unreadable = true;
          return;
        }
        records.push({ rel, kind: 'symlink', size: Buffer.byteLength(target, 'utf-8'), digest: createHash('sha256').update(target, 'utf-8').digest('hex') });
      } else if (dirent.isDirectory()) {
        if (BUILD_CACHE_SKIP_DIRS.has(dirent.name)) continue;
        await walk(rel, depth + 1);
        continue;
      } else if (dirent.isFile()) {
        let size: number;
        try {
          size = (await fs.stat(abs)).size;
        } catch {
          unreadable = true;
          return;
        }
        // L2: stat-cap before reading — an over-cap file is never
        // materialised; the turn simply skips the cache.
        if (size > BUILD_CACHE_PROJECT_MAX_FILE_BYTES) { unreadable = true; return; }
        totalBytes += size;
        if (totalBytes > BUILD_CACHE_PROJECT_MAX_TOTAL_BYTES) { unreadable = true; return; }
        const fileHash = createHash('sha256');
        const previewChunks: Buffer[] = [];
        let readBytes = 0;
        let handle;
        try {
          handle = await fs.open(abs, 'r');
          const buf = Buffer.alloc(64 * 1024);
          for (;;) {
            const { bytesRead } = await handle.read(buf, 0, buf.length, null);
            if (bytesRead === 0) break;
            readBytes += bytesRead;
            if (readBytes > BUILD_CACHE_PROJECT_MAX_FILE_BYTES) { unreadable = true; break; }
            const chunk = buf.subarray(0, bytesRead);
            fileHash.update(chunk);
            if (rel === 'index.html') previewChunks.push(Buffer.from(chunk));
          }
        } catch {
          unreadable = true;
        } finally {
          await handle?.close().catch(() => undefined);
        }
        if (unreadable) return;
        // Changed under us mid-walk: the fingerprint would not
        // describe any real state — skip the cache this turn.
        if (readBytes !== size) { unreadable = true; return; }
        if (rel === 'index.html') preview = Buffer.concat(previewChunks).toString('utf-8');
        records.push({ rel, kind: 'file', size, digest: fileHash.digest('hex') });
      } else {
        // FIFO/socket/device: reading could block forever.
        unreadable = true;
        return;
      }
      if (records.length > BUILD_CACHE_PROJECT_MAX_FILES) { unreadable = true; return; }
    }
  };
  await walk('', 0);
  if (unreadable) return { preview: null, fingerprint: '', onlyPreviewPresent: false, unreadable: true, fileCount: records.length };
  if (records.length === 0) return fresh;
  const hash = createHash('sha256');
  for (const r of records) {
    hash.update(`${r.rel}\0${r.kind}:${String(r.size)}:${r.digest}\0`, 'utf-8');
  }
  const onlyPreviewPresent = preview !== null
    && records.every((r) => r.rel === 'index.html' || BUILD_CACHE_BOOKKEEPING_FILES.has(r.rel));
  return { preview, fingerprint: hash.digest('hex'), onlyPreviewPresent, unreadable: false, fileCount: records.length };
}

/** R2-P3-S14-L3: may the hit path write `absPreview`? Refuses when
 * the session dir or the preview file itself is a symlink (the
 * write would follow it and create/write the target outside the
 * session) or exists as something other than a directory/regular
 * file. Absent dir/file is fine (the caller creates them, then
 * re-checks). Checked again immediately before the write, not only
 * during the earlier project-state read. */
export async function isSafeBuildCachePreviewTarget(absPreview: string): Promise<boolean> {
  try {
    const dirStat = await fs.lstat(path.dirname(absPreview));
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return false;
  }
  try {
    const fileStat = await fs.lstat(absPreview);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) return false;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return false;
  }
  return true;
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
  // R2-P3-S14-M1: store boundary enforces the serve gate's rule —
  // only sole-file, self-contained builds enter the cache at all.
  if (entry.soleFileBuild !== true) return false;
  if (!buildCacheHtmlIsSelfContained(entry.html)) return false;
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
    soleFileBuild: true,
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
