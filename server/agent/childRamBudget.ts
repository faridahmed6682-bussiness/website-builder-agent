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
  // C14-M1: admission is no longer admission-only for already-running
  // children — wait (bounded) for excess daemons/scans to drain to
  // the heavy-mode caps before the heavy child spawns. New daemon/
  // scan spawns are already capped by heavy mode, so this converges;
  // a long-lived daemon delays admission at most the bound.
  const drainDeadline = Date.now() + 10_000;
  while ((daemonActive > 1 || scanActive > 1) && Date.now() < drainDeadline) {
    await new Promise((resolve) => { setTimeout(resolve, 250).unref?.(); });
  }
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
    new Promise((resolve) => { setTimeout(resolve, 12_000).unref?.(); }), // C06-L1 aligned with parallel close bound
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

/** C14-L3: shared scan-child slot (ast-grep etc.) under the same
 * budget as grep/find scans. Bounded queue + wait timeout + abort. */
const scanWaiters: Array<() => void> = [];
export async function withScanBudgetSlot<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (scanActive >= scanChildCapForBudget() || scanWaiters.length > 0) {
    if (scanWaiters.length >= 16) throw new Error('Too many file scans are already queued — retry in a moment.');
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) { reject(new Error('File scan cancelled.')); return; }
      const waiter = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve(); };
      const onAbort = (): void => {
        const at = scanWaiters.indexOf(waiter);
        if (at >= 0) scanWaiters.splice(at, 1);
        clearTimeout(timer);
        reject(new Error('File scan cancelled.'));
      };
      const timer = setTimeout(() => {
        const at = scanWaiters.indexOf(waiter);
        if (at >= 0) scanWaiters.splice(at, 1);
        reject(new Error('Timed out waiting for a file-scan slot — retry in a moment.'));
      }, 30_000);
      timer.unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
      scanWaiters.push(waiter);
    });
  } else {
    scanActive += 1;
  }
  try { return await fn(); } finally {
    const next = scanWaiters.shift();
    if (next && scanActive <= scanChildCapForBudget()) next();
    else { scanActive = Math.max(0, scanActive - 1); if (next) scanWaiters.unshift(next); }
  }
}
export function noteScanChildStarted(): void { scanActive += 1; }
export function noteScanChildFinished(): void { scanActive = Math.max(0, scanActive - 1); }

/** Daemon cap under the joint budget: the caller's normal cap, halved
 * (min 2) while a heavy child runs — daemons already running are
 * never killed, only new spawns are refused past the reduced cap. */
export function daemonCapForBudget(normalCap: number): number {
  return isHeavyChildModeActive() ? 1 : normalCap; // C14-M1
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
