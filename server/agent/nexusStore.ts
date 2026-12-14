// Persistent JSON store for the Nexus tools (goals, reminders, vector store,
// scheduled browse watches, Desh API cache). One file, data/nexus-store.json
// — survives restarts on disk, but on Render free the disk is ephemeral, so
// a redeploy may reset it; the tools always degrade gracefully to empty.
// No secrets are ever stored here (tokens live in githubAuth's encrypted store).
import fs from 'fs/promises';
import crypto from 'node:crypto';
import path from 'path';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const STORE_FILE = path.join(DATA_DIR, 'nexus-store.json');

// R2-P2-S19-M3: every entry carries its owner key (the pairing that
// created it; absent on pre-fix entries = the legacy owner slot). The
// store file stays one file, but tools only ever see/mutate their own
// owner's entries — see entryVisibleToOwner in nexusTools.ts.
export interface GoalEntry { title: string; progress: number; createdAt: string; updatedAt: string; ownerKey?: string }
export interface ReminderEntry { id: string; message: string; dueAt: string; fired: boolean; createdAt: string; ownerKey?: string }
export interface WatchEntry {
  id: string; url: string; kind: 'price' | 'offer'; selector: string;
  keyword?: string; targetPrice?: number; intervalMinutes: number;
  lastValue?: string; createdAt: string; ownerKey?: string;
  /** Runtime bookkeeping: last time this watch ran (ms epoch). Set on the
   * live object by the scheduler; persisted incidentally with the store. */
  _lastRun?: number;
  _lastAttempt?: number;
}
export interface VectorEntry { id: string; text: string; embedding: number[]; metadata: Record<string, string>; ownerKey?: string }
export interface DeshCacheEntry { value: unknown; expiresAt: number }

export interface NexusStoreShape {
  goals: GoalEntry[];
  reminders: ReminderEntry[];
  watches: WatchEntry[];
  vectorStore: VectorEntry[];
  deshCache: Record<string, DeshCacheEntry>;
}


let cache: NexusStoreShape | null = null;
let saveTimer: NodeJS.Timeout | null = null;

/** D13: the vector store is capped at 200 entries (LRU-evicted — oldest
 * dropped first). Enforced on load and on every save, so a runaway
 * ingest can never grow the file without bound. */
const MAX_VECTOR_ENTRIES = 200;

/** R2 MEMORY F7: enforce the 200-entry vector-store cap IN MEMORY, at
 * the point entries are added — the old code enforced it only on disk
 * load and on save, so repeated searches pushed stale `rag:*` entries
 * past the cap until the next save/restart. Callers push onto
 * store.vectorStore directly, so this is the single enforcement point
 * they call right after a push loop. Keeps the newest entries. */
/** R2-P3-S19-M2: caps are PER OWNER. The arrays are shared across
 * pairings (visibility is owner-scoped in nexusTools), so a global
 * slice let one pairing flooding entries evict every other pairing's
 * goals/reminders/watches/vectors. Bucket by the stamped owner key
 * (absent = the legacy owner slot; owner-slot adds are stamped
 * 'legacy' — R2-P3-S19-L2) and keep the newest `cap` entries of EACH
 * bucket, preserving overall order. */
function capPerOwner<T extends { ownerKey?: string }>(entries: T[], cap: number): T[] {
  const keptPerOwner = new Map<string, number>();
  const keep = new Array<boolean>(entries.length).fill(false);
  for (let i = entries.length - 1; i >= 0; i--) {
    const bucket = entries[i].ownerKey || 'legacy';
    const kept = keptPerOwner.get(bucket) ?? 0;
    if (kept < cap) {
      keep[i] = true;
      keptPerOwner.set(bucket, kept + 1);
    }
  }
  return entries.filter((_, i) => keep[i]);
}

export function enforceVectorStoreCap(store: NexusStoreShape): void {
  store.vectorStore = capPerOwner(store.vectorStore, MAX_VECTOR_ENTRIES);
}

/** R3 MEMORY L9: goals / reminders / watches had no caps — one array
 * entry per tool call, and the whole store is parsed at boot and
 * rewritten on every debounced save. Each entry is ~200 B, so growth
 * is slow, but it is unbounded in shape (unlike the vector store's
 * 200, enforced at both push sites). Caps match the finding's
 * suggestion; oldest first, so the newest goals/reminders/watches —
 * the ones the user still cares about — survive. */
export const NEXUS_MAX_GOALS = 500;
export const NEXUS_MAX_REMINDERS = 200;
export const NEXUS_MAX_WATCHES = 100;

/** Enforce the L9 caps on a store in memory (keeps the newest
 * entries). Callers push onto the arrays directly, so this is the
 * single enforcement point they call right after a push — same shape
 * as enforceVectorStoreCap. Also enforced on load and save. */
export function enforceNexusStoreCaps(store: NexusStoreShape): void {
  store.goals = capPerOwner(store.goals, NEXUS_MAX_GOALS).slice(-2000);
  store.reminders = capPerOwner(store.reminders, NEXUS_MAX_REMINDERS).slice(-1000);
  store.watches = capPerOwner(store.watches, NEXUS_MAX_WATCHES).slice(-500);
  store.vectorStore = capPerOwner(store.vectorStore, MAX_VECTOR_ENTRIES).slice(-1000);
}

/** D13: drop expired Desh API cache entries. Returns true when anything
 * was pruned. Runs on load and on the periodic sweep in
 * startNexusScheduler below. */
/** R2-P2-S19-L4: deshCache keys are user-controlled (branches:<code>:
 * <district>, unions:<slug>) with no entry cap — cap the cache and
 * evict earliest-expiring first. */
export const NEXUS_MAX_DESH_CACHE = 200;

/** R2-P3-S19-L4: total serialised-byte cap as well as the entry cap —
 * each value can be up to the 1 MB deshGet cap, so 200 entries could
 * bloat the store file toward ~200 MB, rewritten on every save. */
export const NEXUS_MAX_DESH_CACHE_BYTES = 4_000_000;

function deshEntryBytes(key: string, entry: DeshCacheEntry): number {
  try {
    const serialised = JSON.stringify(entry.value) as string | undefined;
    return serialised === undefined ? Number.POSITIVE_INFINITY : key.length + serialised.length;
  } catch {
    return Number.POSITIVE_INFINITY; // unserialisable: evict first
  }
}

function pruneDeshCache(store: NexusStoreShape): boolean {
  const now = Date.now();
  let changed = false;
  // Rebuild instead of `delete` (no-dynamic-delete): values come from disk
  // JSON, so validate each one as unknown before trusting its shape.
  const kept: Record<string, DeshCacheEntry> = {};
  for (const [k, v] of Object.entries(store.deshCache)) {
    const entry: unknown = v;
    // R2-P2-S19-L4: NaN/Infinity expiresAt used to be kept forever
    // (NaN <= now is false) — require a finite expiry.
    if (typeof entry !== 'object' || entry === null || typeof (entry as DeshCacheEntry).expiresAt !== 'number' || !Number.isFinite((entry as DeshCacheEntry).expiresAt) || (entry as DeshCacheEntry).expiresAt <= now) {
      changed = true;
      continue;
    }
    kept[k] = v;
  }
  // Entry cap (L4) + byte cap (R2-P3-S19-L4): keep the latest-expiring
  // entries until both caps hold; evict earliest-expiring first.
  const keys = Object.keys(kept).sort((a, b) => kept[b].expiresAt - kept[a].expiresAt);
  const capped: Record<string, DeshCacheEntry> = {};
  let totalBytes = 0;
  for (const k of keys) {
    if (Object.keys(capped).length >= NEXUS_MAX_DESH_CACHE) { changed = true; continue; }
    const bytes = deshEntryBytes(k, kept[k]);
    if (totalBytes + bytes > NEXUS_MAX_DESH_CACHE_BYTES) { changed = true; continue; }
    capped[k] = kept[k];
    totalBytes += bytes;
  }
  if (changed) store.deshCache = capped;
  return changed;
}

/** Enforce the deshCache caps (expiry + count + bytes) in memory —
 * called on load, on save, on insert (deshCached) and by the hourly
 * sweep, so the persisted store can never carry an over-cap cache. */
export function enforceDeshCacheCaps(store: NexusStoreShape): boolean {
  return pruneDeshCache(store);
}

// R2-P2-S19-M7: memoise the in-flight first load. Two concurrent
// first calls used to both read/parse and assign `cache`; the first
// caller then mutated its orphaned object while saveStore wrote the
// second — a lost update. All concurrent callers now share one load.
let loadPromise: Promise<NexusStoreShape> | null = null;

export function loadStore(): Promise<NexusStoreShape> {
  if (cache) return Promise.resolve(cache);
  if (!loadPromise) {
    loadPromise = loadStoreOnce().catch((err: unknown) => {
      loadPromise = null; // a failed load may be retried
      throw err;
    });
  }
  return loadPromise;
}

async function loadStoreOnce(): Promise<NexusStoreShape> {
  if (cache) return cache;
  let parsed: Partial<NexusStoreShape> | null = null;
  try {
    const raw = await fs.readFile(STORE_FILE, 'utf-8');
    try {
      const p: unknown = JSON.parse(raw);
      if (typeof p !== 'object' || p === null || Array.isArray(p)) throw new Error('nexus-store.json is not an object');
      parsed = p;
    } catch (parseErr) {
      // D6: a corrupt store used to be silently reset to EMPTY — goals,
      // reminders and watches vanished with no trace (same pattern as
      // jobs.ts). Preserve the corrupt file for inspection instead.
      const backup = `${STORE_FILE}.corrupt-${String(Date.now())}`;
      await fs.rename(STORE_FILE, backup).catch((e: unknown) => { console.error('[nexus-store] Could not preserve corrupt nexus-store.json as ' + backup + ':', e); });
      console.error(`[nexus-store] nexus-store.json is corrupt JSON — preserved as ${backup}, starting from empty:`, parseErr);
      parsed = null;
    }
  } catch {
    parsed = null; // no store file yet — start empty
  }
  cache = { goals: parsed?.goals ?? [], reminders: parsed?.reminders ?? [], watches: parsed?.watches ?? [], vectorStore: parsed?.vectorStore ?? [], deshCache: parsed?.deshCache ?? {} }; // unknown top-level dropped
  // S19 F7: the spread above accepted any parsed shape — a store file
  // that parses but has e.g. goals: "x" or vectorStore: 42 was kept,
  // and the first real operation then threw (store.goals.push is not a
  // function) on every call until the file was hand-edited. Validate
  // each field and fall back to EMPTY for any bad one, mirroring the
  // corrupt-JSON recovery above.
  const badFields: string[] = [];
  if (!Array.isArray(cache.goals)) { cache.goals = []; badFields.push('goals'); }
  if (!Array.isArray(cache.reminders)) { cache.reminders = []; badFields.push('reminders'); }
  if (!Array.isArray(cache.watches)) { cache.watches = []; badFields.push('watches'); }
  if (!Array.isArray(cache.vectorStore)) { cache.vectorStore = []; badFields.push('vectorStore'); }
  if (typeof cache.deshCache !== 'object' || cache.deshCache === null || Array.isArray(cache.deshCache)) { cache.deshCache = {}; badFields.push('deshCache'); }
  if (badFields.length) console.error(`[nexus-store] nexus-store.json has wrong-typed field(s) (${badFields.join(', ')}) — starting those fields empty.`);
  // R2-P1-S19-L3: F7 validated only the top-level arrays — a bad ENTRY
  // (e.g. goals: [{ "title": 42 }]) was kept, and the first real
  // operation then threw (g.title.toLowerCase is not a function) on
  // every call until the file was hand-edited. Validate each entry's
  // required fields/types and drop the bad ones, mirroring the
  // field-level fallback above. (Only the fields live code reads are
  // required: goals need title/progress, reminders id/message/dueAt/
  // fired, watches id/url/intervalMinutes, vector entries id/text/
  // embedding — scoreVectorEntries reads entry.embedding.length.)
  const dropped: Record<string, number> = {};
  const dropBad = <T>(arr: T[], ok: (e: unknown) => e is T, field: string): T[] => {
    const kept = arr.filter(ok);
    if (kept.length !== arr.length) dropped[field] = arr.length - kept.length;
    return kept;
  };
  // R2-P2-S19-L4: validate the fields live code actually reads, not
  // just the headline ones — vector metadata (search dereferences
  // metadata.source), embedding elements (NaN scores break the sort),
  // watch kind/keyword/targetPrice/_lastRun (a string _lastRun made
  // `now - _lastRun` NaN, so the watch ran every tick), reminder
  // dueAt parseability (unparseable = never fires), goal progress
  // range. Unrecoverable entries drop; recoverable fields normalise.
  const isGoalEntry = (e: unknown): e is GoalEntry =>
    typeof e === 'object' && e !== null &&
    typeof (e as GoalEntry).title === 'string' && (e as GoalEntry).title.length <= 1000 &&
    typeof (e as GoalEntry).progress === 'number' && Number.isFinite((e as GoalEntry).progress);
  const isReminderEntry = (e: unknown): e is ReminderEntry =>
    typeof e === 'object' && e !== null &&
    typeof (e as ReminderEntry).id === 'string' &&
    typeof (e as ReminderEntry).message === 'string' &&
    typeof (e as ReminderEntry).dueAt === 'string' &&
    Number.isFinite(Date.parse((e as ReminderEntry).dueAt)) &&
    typeof (e as ReminderEntry).fired === 'boolean';
  const isWatchEntry = (e: unknown): e is WatchEntry =>
    typeof e === 'object' && e !== null &&
    typeof (e as WatchEntry).id === 'string' &&
    typeof (e as WatchEntry).url === 'string' &&
    ((e as WatchEntry).kind === 'price' || (e as WatchEntry).kind === 'offer') &&
    typeof (e as WatchEntry).intervalMinutes === 'number' && Number.isFinite((e as WatchEntry).intervalMinutes) &&
    (e as WatchEntry).intervalMinutes > 0;
  const isVectorEntry = (e: unknown): e is VectorEntry =>
    typeof e === 'object' && e !== null &&
    typeof (e as VectorEntry).id === 'string' && (e as VectorEntry).id.length <= 1000 &&
    typeof (e as VectorEntry).text === 'string' &&
    Array.isArray((e as VectorEntry).embedding) && (e as VectorEntry).embedding.length <= 4096 &&
    (e as VectorEntry).embedding.every((n) => typeof n === 'number' && Number.isFinite(n));
  cache.goals = dropBad(cache.goals, isGoalEntry, 'goals');
  cache.reminders = dropBad(cache.reminders, isReminderEntry, 'reminders');
  cache.watches = dropBad(cache.watches, isWatchEntry, 'watches');
  cache.vectorStore = dropBad(cache.vectorStore, isVectorEntry, 'vectorStore');
  const droppedFields = Object.entries(dropped);
  if (droppedFields.length) console.error(`[nexus-store] nexus-store.json dropped bad entries (${droppedFields.map(([f, n]) => `${f}: ${String(n)}`).join(', ')}) — those entries are gone.`);
  // Normalise recoverable fields in place (L4 + M3 ownerKey typing).
  const cleanOwnerKey = (e: { ownerKey?: unknown }): void => {
    if (typeof e.ownerKey !== 'string' || !e.ownerKey) e.ownerKey = undefined;
  };
  for (const g of cache.goals) {
    g.progress = Math.min(100, Math.max(0, g.progress));
    if (typeof g.createdAt !== 'string') g.createdAt = '';
    if (typeof g.updatedAt !== 'string') g.updatedAt = '';
    cleanOwnerKey(g);
  }
  for (const r of cache.reminders) {
    if (typeof r.createdAt !== 'string') r.createdAt = '';
    cleanOwnerKey(r);
  }
  for (const w of cache.watches) {
    w.intervalMinutes = Math.min(10080, Math.max(15, w.intervalMinutes));
    if (typeof w.selector !== 'string') w.selector = 'body';
    if (typeof w.keyword !== 'string') w.keyword = undefined;
    if (typeof w.targetPrice !== 'number' || !Number.isFinite(w.targetPrice) || w.targetPrice < 0) w.targetPrice = undefined;
    if (typeof w._lastRun !== 'number' || !Number.isFinite(w._lastRun)) w._lastRun = undefined;
    if (typeof w.lastValue !== 'string') w.lastValue = undefined;
    if (typeof w.createdAt !== 'string') w.createdAt = '';
    cleanOwnerKey(w);
  }
  for (const v of cache.vectorStore) {
    if (v.text.length > 20000) v.text = v.text.slice(0, 20000);
    const meta: unknown = v.metadata;
    v.metadata = (typeof meta === 'object' && meta !== null && !Array.isArray(meta))
      ? Object.fromEntries(Object.entries(meta).filter(([, val]) => typeof val === 'string'))
      : {};
    cleanOwnerKey(v);
  }
  pruneDeshCache(cache);
  enforceNexusStoreCaps(cache);
  enforceVectorStoreCap(cache);
  return cache;
}

/** R4 MEMORY F-11: saves serialised through one in-process promise
 * chain (the saveSecretsQueue / keyState saveQueue pattern) with a
 * unique tmp name per save — the old code used one pid-only tmp name
 * with no chain, so a direct saveStore() could overlap the debounced
 * saveStoreSoon() write: A stringifies, B stringifies, B renames, A
 * renames → the file ends up with A's older snapshot (lost update;
 * the rename itself is atomic, so the file was never corrupt, only
 * stale). */
let saveQueue: Promise<void> = Promise.resolve();

export async function saveStore(): Promise<void> {
  const task = saveQueue.then(() => writeStoreNow());
  // The chain itself must never break on a failure — the caller still
  // sees the rejection via `task`, while the next save runs normally.
  saveQueue = task.catch(() => {});
  return task;
}

async function writeStoreNow(): Promise<void> {
  if (!cache) return;
  // D13: enforce the vector-store cap at write time too (callers push
  // directly onto the array, so the cap cannot live only in loadStore).
  // R3 MEMORY L9: same for goals/reminders/watches.
  enforceNexusStoreCaps(cache);
  enforceVectorStoreCap(cache);
  pruneDeshCache(cache); // R2-P3-S19-L4: byte cap holds in the file too
  await fs.mkdir(DATA_DIR, { recursive: true });
  // D6: atomic tmp+rename (jobs.ts saveJobs pattern) — a crash mid-write
  // used to corrupt the file, and the next load then discarded it.
  // R4 F-11: unique tmp name (pid + timestamp + random), like usage.ts.
  const tmp = `${STORE_FILE}.tmp-${String(process.pid)}-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`;
  await fs.writeFile(tmp, JSON.stringify(cache, null, 2), 'utf-8');
  await fs.rename(tmp, STORE_FILE);
}

/** Flush any debounced save immediately (used by the SIGTERM/SIGINT
 * shutdown handler so a pending save is not lost on exit). */
export async function flushStoreSave(): Promise<void> {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  await saveStore();
}

/** Debounced save — call after every mutation; writes at most once per 2 s. */
export function saveStoreSoon(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    // D6: a failed save must be logged, never swallowed (`.catch(()=>{})`
    // hid write failures while the caller believed the store was saved).
    saveStore().catch((e: unknown) => { console.error('[nexus-store] Failed to save nexus store:', e); });
  }, 2000);
}

export function newId(prefix: string): string {
  // C09-L6: unguessable ids (was timestamp + 5 base36 chars).
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;
}

// ---------------------------------------------------------------------------
// In-process scheduler (Render free sleeps when idle, so timed jobs only fire
// while the server is awake — documented in the README, never hidden).
// ---------------------------------------------------------------------------

export type ReminderHandler = (reminder: ReminderEntry) => void;
export type WatchHandler = (watch: WatchEntry, hit: string) => void | Promise<unknown>;

const reminderHandlers = new Set<ReminderHandler>();
const watchHandlers = new Set<WatchHandler>();
export function onReminder(handler: ReminderHandler): void { reminderHandlers.add(handler); }
export function onWatchHit(handler: WatchHandler): void { watchHandlers.add(handler); }

let schedulerStarted = false;
let schedulerTimers: NodeJS.Timeout[] = [];
const watchesInFlight = new Set<string>();
// C09-M2/M4: one watch pool at a time (ticks skip while a pool runs,
// instead of stacking pools of 3), and in-flight ticks are tracked so
// shutdown can await them before the final store flush.
let watchTickRunning = false;
const schedulerTicksInFlight = new Set<Promise<void>>();
function trackSchedulerTick(tick: Promise<void>): Promise<void> {
  schedulerTicksInFlight.add(tick);
  void tick.finally(() => { schedulerTicksInFlight.delete(tick); });
  return tick;
}
/** C09-M4: await in-flight reminder/watch/sweep ticks (bounded). */
export async function waitForNexusSchedulerTicks(timeoutMs = 3000): Promise<void> {
  if (!schedulerTicksInFlight.size) return;
  await Promise.race([
    Promise.allSettled([...schedulerTicksInFlight]),
    new Promise((r) => setTimeout(r, timeoutMs)),
  ]);
}
export const WATCH_CHECK_CONCURRENCY = 3;

/** B09-M5/L5: stop scheduler intervals (shutdown/tests). */
export function stopNexusScheduler(): void {
  for (const t of schedulerTimers) clearInterval(t);
  schedulerTimers = [];
  schedulerStarted = false;
}
/** B09-M5: flush pending store writes on shutdown. */
export async function flushNexusStore(): Promise<void> {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  await saveStore().catch(() => {});
}

export function startNexusScheduler(): void {
  if (schedulerStarted) return;
  schedulerStarted = true;
  const reminderTick = async (): Promise<void> => {
    try {
      const store = await loadStore();
      const now = new Date();
      const due = store.reminders.filter((r) => !r.fired && new Date(r.dueAt) <= now);
      if (due.length) {
        // C09-M7: deliver FIRST, persist fired only after handlers ran.
        // A save failure rolls fired back so the next tick retries
        // instead of losing the reminder for the whole boot; a handler
        // failure likewise leaves that reminder unfired for retry.
        const delivered: ReminderEntry[] = [];
        for (const r of due) {
          let ok = true;
          for (const h of reminderHandlers) {
            try { h(r); } catch (err) { ok = false; console.error('[nexus-reminder] handler failed, will retry:', err); }
          }
          if (ok) delivered.push(r);
        }
        if (delivered.length) {
          for (const r of delivered) r.fired = true;
          try {
            await saveStore();
          } catch (err) {
            for (const r of delivered) r.fired = false;
            console.error('[nexus-reminder] save failed after delivery — rolled back, next tick retries:', err);
          }
        }
      }
    } catch { /* scheduler must never crash the server */ }
  };
  const watchTick = async (): Promise<void> => {
    // C09-M2: global guard — a tick that finds the previous pool still
    // running skips; concurrency stays WATCH_CHECK_CONCURRENCY total.
    if (watchTickRunning) return;
    watchTickRunning = true;
    try {
      const store = await loadStore();
      const now = Date.now();
      const due = store.watches.filter((w) => {
        if (watchesInFlight.has(w.id)) return false;
        const lastRun = typeof w._lastRun === 'number' && Number.isFinite(w._lastRun) ? w._lastRun : 0;
        const lastAttempt = typeof w._lastAttempt === 'number' && Number.isFinite(w._lastAttempt) ? w._lastAttempt : 0;
        // B09-M4: success stamps _lastRun; a failed attempt retries at
        // the next 5-min tick instead of suppressing the full interval.
        return now - lastRun >= Math.max(15, w.intervalMinutes) * 60 * 1000
          && now - lastAttempt >= 5 * 60 * 1000;
      });
      // B09-M4: bounded worker pool — never 500 simultaneous fetches.
      let idx = 0;
      const worker = async (): Promise<void> => {
        while (idx < due.length) {
          const w = due[idx++];
          if (watchesInFlight.has(w.id)) continue;
          watchesInFlight.add(w.id);
          w._lastAttempt = Date.now();
          try {
            for (const h of watchHandlers) await h(w, '');
            w._lastRun = Date.now();
          } catch { /* failed check: _lastRun untouched, retry next tick */ }
          finally {
            watchesInFlight.delete(w.id);
            // C09-M2: persist attempt/run stamps per check, not per
            // pool — a restart mid-pool must not recheck everything.
            saveStoreSoon();
          }
        }
      };
      await Promise.all(Array.from(
        { length: Math.min(WATCH_CHECK_CONCURRENCY, due.length) },
        () => worker(),
      ));
      if (due.length) saveStoreSoon();
    } catch { /* ignore */ } finally { watchTickRunning = false; }
  };
  const sweepTick = async (): Promise<void> => {
    try {
      const store = await loadStore();
      if (pruneDeshCache(store)) saveStoreSoon();
    } catch { /* ignore */ }
  };
  // B09-L5: immediate first ticks (overdue reminders/watches fire at
  // boot, not up to 1/5 minutes later); intervals unref'd + stoppable.
  void trackSchedulerTick(reminderTick());
  void trackSchedulerTick(watchTick());
  schedulerTimers = [
    setInterval(() => { void trackSchedulerTick(reminderTick()); }, 60000),
    setInterval(() => { void trackSchedulerTick(watchTick()); }, 5 * 60 * 1000),
    setInterval(() => { void trackSchedulerTick(sweepTick()); }, 60 * 60 * 1000),
  ];
  for (const t of schedulerTimers) t.unref?.();
}
