// B14-H1: one process-wide child-process RAM admission budget.
//
// Before this, each subsystem cap was sane alone but none coordinated
// on the API service: server heap 256 MB + one heavy child (192 MB
// old-space) + up to 4 local MCP children + 8 daemons + 2 scan
// children could sum past the 512 MB cgroup — exactly when the worker
// is asleep/down and MCP/verify fall back to local execution. The
// worker already had a joint budget (verifyRamMode); the API service
// now mirrors it:
//
// - Heavy-child slot acquisition (geminiService.withHeavyChildSlot)
//   enters "heavy mode": registered MCP managers cap to 1 live child
//   and evict idle children BEFORE the heavy child spawns.
// - An MCP manager constructed while heavy mode is active starts in
//   verifyRamMode (cap 1) — B06-H1's construction-time hole, API side.
// - Scan children and daemons are counted against the same budget:
//   while heavy mode is active, scan concurrency drops to 1 and new
//   daemon spawns past a reduced cap are refused by the caller via
//   daemonCapForBudget().
//
// Standalone module (no imports) so geminiService, mcp/client and the
// worker executor can all use it without import cycles. The worker's
// verify path drives the same counter through mcpExecutor, so a
// manager created mid-verify on either service inherits cap 1.

let heavyRefCount = 0;
let scanActive = 0;
let daemonActive = 0;

type HeavyListener = (active: boolean) => void | Promise<void>;
const heavyListeners = new Set<HeavyListener>();

export function isHeavyChildModeActive(): boolean {
  return heavyRefCount > 0;
}

/** Register a listener fired on heavy-mode transitions (0->1, 1->0).
 * Returns an unregister function. Listeners must never throw. */
export function onHeavyChildModeChange(listener: HeavyListener): () => void {
  heavyListeners.add(listener);
  return () => { heavyListeners.delete(listener); };
}

function fireHeavyListeners(active: boolean): void {
  for (const listener of [...heavyListeners]) {
    try {
      const r = listener(active);
      if (r && typeof (r as Promise<void>).catch === 'function') {
        (r as Promise<void>).catch(() => undefined);
      }
    } catch { /* listener isolation */ }
  }
}

/** Enter heavy mode. On the 0->1 transition, listeners (MCP managers)
 * are awaited so idle children are evicted BEFORE the caller spawns
 * the heavy child. Pair every call with exitHeavyChildMode(). */
export async function enterHeavyChildMode(): Promise<void> {
  heavyRefCount += 1;
  if (heavyRefCount !== 1) return;
  const pending: Array<Promise<void>> = [];
  for (const listener of [...heavyListeners]) {
    try {
      const r = listener(true);
      if (r && typeof (r as Promise<void>).then === 'function') {
        pending.push((r as Promise<void>).catch(() => undefined));
      }
    } catch { /* listener isolation */ }
  }
  // Bounded: a hung MCP close must not stall verify admission
  // (closeRuntime is itself time-bounded; this is the outer guard).
  await Promise.race([
    Promise.allSettled(pending),
    new Promise((resolve) => { setTimeout(resolve, 6_000).unref?.(); }),
  ]);
}

export function exitHeavyChildMode(): void {
  heavyRefCount = Math.max(0, heavyRefCount - 1);
  if (heavyRefCount === 0) fireHeavyListeners(false);
}

/** Scan-child concurrency under the joint budget: 2 normally, 1
 * while a heavy child runs (grep/find trees beside tsc/vite). */
export function scanChildCapForBudget(): number {
  return isHeavyChildModeActive() ? 1 : 2;
}

export function noteScanChildStarted(): void { scanActive += 1; }
export function noteScanChildFinished(): void { scanActive = Math.max(0, scanActive - 1); }

/** Daemon cap under the joint budget: the caller's normal cap, halved
 * (min 2) while a heavy child runs — daemons already running are
 * never killed, only new spawns are refused past the reduced cap. */
export function daemonCapForBudget(normalCap: number): number {
  return isHeavyChildModeActive() ? Math.max(2, Math.floor(normalCap / 2)) : normalCap;
}

export function noteDaemonStarted(): void { daemonActive += 1; }
export function noteDaemonFinished(): void { daemonActive = Math.max(0, daemonActive - 1); }

/** Snapshot for logs/tests. */
export function childRamBudgetSnapshot(): { heavyRefCount: number; scanActive: number; daemonActive: number } {
  return { heavyRefCount, scanActive, daemonActive };
}

/** Test-only reset. Production never calls this. */
export function resetChildRamBudgetForTests(): void {
  heavyRefCount = 0;
  scanActive = 0;
  daemonActive = 0;
  heavyListeners.clear();
}
