// Background-tab keep-alive registry (browser-parity Phase 2).
//
// Phase 1 keeps the ACTIVE tab alive: the screencast proxy fetches one
// frame every 5 min while its WebSocket is open. Inactive tabs fetch no
// frames, so nothing touched them — they idle-died after 10 min while
// the user watched another tab. This registry covers every tab the
// Browser tab still has open (active + background): the panel reports
// its tab list, and one frame touch per session per interval keeps each
// session alive on the worker AND keeps the Render instance awake.
//
// Bounded, never 24/7:
//   - A session is touched only while the client keeps reporting it
//     (the panel reports on every tab change + a 5-min heartbeat while
//     mounted). Stop reporting and the entry expires after 10 min.
//   - The per-session touch itself stops after 3 consecutive failures
//     (startLiveKeepAlive: the session is gone).
//   - The worker still caps every session at 60 min max life.
// Cost: ~12 tiny JPEG frame fetches per open tab per hour (one per
// 5 min). The Render instance is already awake while any tab streams,
// so background tabs add no extra instance-hours — only the screenshot
// CPU of one frame per tab per 5 min.

import { startLiveKeepAlive } from './browserWorker.ts';
import { ownerMatches } from './sessionOwnership.ts';

export interface LiveKeepAliveOptions {
  /** Touch starter (default startLiveKeepAlive) — injectable for
   * tests. R2-P2-S18-L4: the starter reports a self-stop (3
   * consecutive failures) via onDeath so re-reporting can revive it. */
  touch?: (sessionId: string, intervalMs?: number, onDeath?: () => void) => () => void;
  /** R2-P2-S08-L4: owning pairing key — the cap is per owner (plus a
   * global bound), so one pairing's entries cannot starve another's. */
  ownerKey?: string;
  /** Touch interval (default 5 min — well under the 10-min idle cap). */
  intervalMs?: number;
  /** Entries the client has not reported for this long are stopped
   * (default 10 min — the panel heartbeats every 5 min while mounted). */
  staleAfterMs?: number;
  /** Sweep cadence for stale entries (default 60 s). */
  sweepIntervalMs?: number;
}

interface KeepAliveEntry {
  stop: () => void;
  firstSeenMs: number;
  lastSeenMs: number;
  ownerKey: string;
  /** R2-P2-S18-L4: the touch self-stopped after repeated failures —
   * the next re-report restarts it instead of only refreshing
   * lastSeenMs on a dead entry. */
  dead: boolean;
}

const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_STALE_AFTER_MS = 10 * 60 * 1000;
const DEFAULT_SWEEP_MS = 60 * 1000;

/** R4 MEMORY F-03: the registry is count-bounded as well as TTL-bounded.
 * One 5-min frame-fetch interval runs per reported session id, and the
 * worker pool holds only 4 contexts — 10 live tabs is already generous
 * (a browser tab reports the handful of tabs it actually has open).
 * Past the cap, extra ids are ignored (oldest-first would evict a tab
 * the user is still watching; ignoring the newcomer keeps the live set
 * stable) and the drop is logged once per call so a flood is visible. */
export const LIVE_KEEP_ALIVE_MAX_ENTRIES = 10;
/** R2-P2-S08-L4: global bound across owners (the per-owner cap above
 * is what each pairing gets; this stops many pairings multiplying
 * frame-fetch intervals without limit). */
export const LIVE_KEEP_ALIVE_MAX_TOTAL_ENTRIES = 40;
/** A28-H3: hard keep-alive budget per tab (tab-minutes bound). */
export const LIVE_KEEP_ALIVE_MAX_LIFETIME_MS = 2 * 60 * 60 * 1000;

const entries = new Map<string, KeepAliveEntry>();
let sweepTimer: ReturnType<typeof setInterval> | null = null;
/** R2-P2-S18-L4: the options the running sweep was armed with — a
 * later call with different options re-arms it instead of being
 * silently ignored forever. */
let sweepArmedWith: { sweepIntervalMs: number; staleAfterMs: number } | null = null;

function sweep(nowMs: number, staleAfterMs: number): void {
  for (const [id, entry] of [...entries]) {
    if (nowMs - entry.lastSeenMs > staleAfterMs || nowMs - entry.firstSeenMs > LIVE_KEEP_ALIVE_MAX_LIFETIME_MS) {
      try {
        entry.stop();
      } catch {
        /* already stopped */
      }
      entries.delete(id);
    }
  }
  if (entries.size === 0 && sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
    sweepArmedWith = null;
  }
}

function ensureSweep(sweepIntervalMs: number, staleAfterMs: number): void {
  if (
    sweepTimer &&
    sweepArmedWith &&
    sweepArmedWith.sweepIntervalMs === sweepIntervalMs &&
    sweepArmedWith.staleAfterMs === staleAfterMs
  ) {
    return;
  }
  if (sweepTimer) clearInterval(sweepTimer);
  sweepArmedWith = { sweepIntervalMs, staleAfterMs };
  sweepTimer = setInterval(() => {
    sweep(Date.now(), staleAfterMs);
  }, sweepIntervalMs);
  sweepTimer.unref();
}

/**
 * Register the session ids the Browser tab still has open. Starts one
 * frame touch per new id; re-reporting an id only refreshes its
 * last-seen time. Returns how many of THE CALLER'S ids are kept
 * alive (accepted — already-registered plus newly started), NOT the
 * global registry size: R2-P2-S08-L4, the route used to report the
 * caller's full id count even when the cap silently dropped some,
 * so tabs idle-died despite a success response. The cap is per
 * owner (opts.ownerKey) with a global bound, so one pairing's stale
 * entries cannot starve another pairing's tabs. Ids that stop being
 * reported expire (staleAfterMs) and are stopped.
 */
export function registerLiveTabs(
  sessionIds: string[],
  opts: LiveKeepAliveOptions = {},
): number {
  const touch = opts.touch ?? startLiveKeepAlive;
  const intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
  const staleAfterMs = opts.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  const sweepIntervalMs = opts.sweepIntervalMs ?? DEFAULT_SWEEP_MS;
  const ownerKey = opts.ownerKey || 'legacy';
  const now = Date.now();
  const valid = [...new Set(sessionIds.filter((id) => typeof id === 'string' && id.length > 0))];
  ensureSweep(sweepIntervalMs, staleAfterMs);
  let dropped = 0;
  let accepted = 0;
  let ownerCount = 0;
  for (const entry of entries.values()) {
    if (entry.ownerKey === ownerKey) ownerCount++;
  }  const startTouch = (id: string, entry: KeepAliveEntry): boolean => {
    try {
      entry.stop = touch(id, intervalMs, () => {
        // Only the CURRENT entry for this id may be marked dead — a
        // stale touch's death must not kill its replacement.
        if (entries.get(id) === entry) entry.dead = true;
      });
      entry.dead = false;
      return true;
    } catch {
      // Pass2 B07-L5: a throwing starter must not wedge a registered
      // entry with no touch running while reports count it accepted.
      entry.dead = true;
      return false;
    }
  };
  for (const id of valid) {
    const existing = entries.get(id);
    if (existing) {
      if (now - existing.firstSeenMs > LIVE_KEEP_ALIVE_MAX_LIFETIME_MS) { dropped++; continue; }
      // Pass1 A07-L8: re-check entry ownership — a foreign caller the
      // route let through must not refresh/revive another pairing's
      // keep-alive (indefinitely holding its signed-in session).
      if (!ownerMatches(existing.ownerKey, ownerKey)) continue;
      existing.lastSeenMs = now;
      // R2-P2-S18-L4: a touch that self-stopped (transient worker
      // outage) is revived by the panel's continued reporting —
      // previously the entry stayed registered and fresh forever
      // with no touch running.
      if (existing.dead) {
        try {
          existing.stop();
        } catch {
          /* already stopped */
        }
        if (!startTouch(id, existing)) { dropped++; continue; }
      }
      accepted++;
      continue;
    }
    // R4 F-03 count cap + R2-P2-S08-L4 per-owner accounting — ignore
    // ids past the cap instead of starting another frame-fetch
    // interval per reported session id.
    if (ownerCount >= LIVE_KEEP_ALIVE_MAX_ENTRIES || entries.size >= LIVE_KEEP_ALIVE_MAX_TOTAL_ENTRIES) {
      dropped++;
      continue;
    }
    const entry: KeepAliveEntry = { stop: () => undefined, firstSeenMs: now, lastSeenMs: now, ownerKey, dead: true };
    entries.set(id, entry);
    if (!startTouch(id, entry)) {
      entries.delete(id);
      dropped++;
      continue;
    }
    ownerCount++;
    accepted++;
  }
  if (dropped > 0) {
    console.warn(`[live-keep-alive] Ignored ${String(dropped)} session(s): keep-alive cap ${String(LIVE_KEEP_ALIVE_MAX_ENTRIES)} reached.`);
  }
  return accepted;
}

/** Pass1 A07-L8: stop one session's keep-alive at close, instead of
 * frame touches against a dead id until the stale sweep. */
/** Pass3 C07-M2: stop every keep-alive owned by a pairing (revoke /
 * unpair) — entries used to keep touching a revoked pairing's
 * signed-in tabs until the stale sweep. Returns how many stopped. */
export function unregisterLiveTabsForOwner(ownerKey: string): number {
  let stopped = 0;
  for (const [id, entry] of [...entries]) {
    if (entry.ownerKey !== ownerKey) continue;
    entries.delete(id);
    try { entry.stop(); } catch { /* already stopped */ }
    stopped++;
  }
  return stopped;
}

export function unregisterLiveTab(sessionId: string): void {
  const entry = entries.get(sessionId);
  if (!entry) return;
  entries.delete(sessionId);
  try { entry.stop(); } catch { /* already stopped */ }
}

/** Sessions currently kept alive (for tests / status). */
export function liveKeepAliveCount(): number {
  return entries.size;
}

/** Stop every keep-alive (tests / shutdown). */
export function stopAllLiveKeepAlive(): void {
  for (const entry of [...entries.values()]) {
    try {
      entry.stop();
    } catch {
      /* already stopped */
    }
  }
  entries.clear();
  if (sweepTimer) {
    clearInterval(sweepTimer);
    sweepTimer = null;
    sweepArmedWith = null;
  }
}
