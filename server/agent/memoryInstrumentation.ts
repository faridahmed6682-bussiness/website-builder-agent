// Memory instrumentation (BVF plan §5 step 5, 2026-12-06).
//
// The 2026-12-06 Swapnopur turn died twice mid-stream and the follow-up
// POST got a Render proxy 502 — with no memory evidence either way, so
// the OOM hypothesis for that window is unproven (see the plan). These
// helpers make the NEXT occurrence diagnosable from the log alone:
// turn start/finish RSS+heap, per parallel-coder spawn, and a periodic
// 60 s sample, plus memory snapshots on SIGTERM / crash logging in
// server.ts. Deliberately dependency-free so tests can import this
// module without pulling in the orchestrator or the HTTP server.
//
// Log format is stable on purpose — `[memory] <tag> rss=.. heapUsed=..
// heapTotal=.. external=..` — so log greps and the test below can match
// it. Keep the tag first so `grep '[memory] turn .* started'` works.
import v8 from 'node:v8';

/** Bytes in one megabyte. */
export const MB_BYTES = 1048576;

/**
 * Measured overstatement of `heap_size_limit` vs the heapUsed the
 * process actually survives (audit F1, Node v24.22.1): ~192 MB with
 * AND without `--max-old-space-size` (2240 vs ~2047 MB with no flag;
 * 448 vs ~256 MB with the flag). Subtracted in the fallback path
 * only; the parsed-flag path returns the flag value unchanged.
 */
export const HEAP_SIZE_LIMIT_FALLBACK_MARGIN_MB = 192;

/** Floor for the fallback ceiling, so a small default heap limit can
 * never produce a nonsensical (zero or negative) ceiling. */
export const OLD_SPACE_CEILING_MIN_MB = 256;

/**
 * The V8 heap ceiling the process actually dies at, in MB (2026-12-10
 * memory-fix round, R4 §3.2 — measured, Node v24.22.1).
 *
 * `--max-old-space-size=256` yields `heap_size_limit` ≈ 448 MB, but the
 * process fatally GCs when heapUsed approaches ~256 MB, so headroom
 * MUST NOT be computed as `heap_size_limit - heapUsed` — that reads
 * ~190 MB of headroom that does not exist. The survivable ceiling is
 * the old-space size itself, parsed from `--max-old-space-size=N` in
 * `process.execArgv` first, then `process.env.NODE_OPTIONS` (Render
 * sets it there: `render.yaml`, `NODE_OPTIONS=--max-old-space-size=256`).
 *
 * Fallback when NO old-space flag is set anywhere: `heap_size_limit`
 * minus the ~192 MB margin above, floored at 256 MB. `heap_size_limit`
 * overstates the survivable heapUsed by ~190 MB in BOTH regimes —
 * measured 2026-12-10 (audit F1, Node v24.22.1): with no flag,
 * heap_size_limit = 2240 MB but the process died at heapUsed
 * ≈2046–2047 MB (exit 134), the same ~193 MB gap as with the flag
 * (448 vs ~256). So without the flag, `heap_size_limit` is still the
 * best available estimate of the ceiling, but it is NOT the effective
 * ceiling. The margin makes the math honest; it cannot change any cap
 * decision at multi-GB ceilings (the clamp to PARALLEL_CODERS_MAX
 * dominates — the R4 control check still runs 4 coders) — and
 * production always sets the flag, so production always takes the
 * parsed 256 MB path above.
 */
export function oldSpaceCeilingMB(): number {
  const fromArgv = (args: string[]): number | null => {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i] ?? '';
      const eq = /^--max-old-space-size=(\d+)$/.exec(arg);
      if (eq) return Number.parseInt(eq[1]!, 10);
      if (arg === '--max-old-space-size' && i + 1 < args.length) {
        const n = Number.parseInt(args[i + 1]!, 10);
        if (Number.isFinite(n) && n > 0) return n;
      }
    }
    return null;
  };
  const fromExecArgv = fromArgv(process.execArgv);
  if (fromExecArgv !== null) return fromExecArgv;
  const nodeOptions = process.env.NODE_OPTIONS ?? '';
  if (nodeOptions) {
    const fromEnv = fromArgv(nodeOptions.split(/\s+/).filter(Boolean));
    if (fromEnv !== null) return fromEnv;
  }
  // Fallback (no flag anywhere): heap_size_limit minus the measured
  // ~192 MB overstatement, floored so the ceiling stays sane. The
  // parsed-flag path above is untouched.
  const heapSizeLimitMB = Math.round(v8.getHeapStatistics().heap_size_limit / MB_BYTES);
  return Math.max(OLD_SPACE_CEILING_MIN_MB, heapSizeLimitMB - HEAP_SIZE_LIMIT_FALLBACK_MARGIN_MB);
}

/** One-line heap-limit summary, e.g. `heapLimit=256MB heapUsed=34%` —
 * heapUsed as a percentage of the OLD-SPACE ceiling (see
 * oldSpaceCeilingMB), never of heap_size_limit. */
export function heapLimitSummary(): string {
  const ceiling = oldSpaceCeilingMB();
  const usedMB = process.memoryUsage().heapUsed / MB_BYTES;
  const pct = ceiling > 0 ? Math.round((usedMB / ceiling) * 100) : 0;
  return `heapLimit=${String(ceiling)}MB heapUsed=${String(pct)}%`;
}

/** One-line V8 heap limits for the boot log, e.g.
 * `heap_size_limit=448MB oldSpaceCeiling=256MB` — both numbers, so a
 * reader can see the ~190 MB gap instead of assuming heap_size_limit
 * is the survivable ceiling (R4 §3.2). */
export function heapLimitsSummary(): string {
  const heapSizeLimitMB = Math.round(v8.getHeapStatistics().heap_size_limit / MB_BYTES);
  return `heap_size_limit=${String(heapSizeLimitMB)}MB oldSpaceCeiling=${String(oldSpaceCeilingMB())}MB`;
}

/** One-line RSS/heap snapshot, e.g. `rss=210 MB heapUsed=88 MB heapTotal=120 MB external=12 MB`. */
export function formatMemoryUsage(): string {
  const m = process.memoryUsage();
  const mb = (n: number): string => `${String(Math.round(n / 1048576))} MB`;
  return `rss=${mb(m.rss)} heapUsed=${mb(m.heapUsed)} heapTotal=${mb(m.heapTotal)} external=${mb(m.external)}`;
}

/** Full log line for a tag, e.g. `[memory] turn <id> started … rss=…`. */
export function memoryUsageLine(tag: string): string {
  return `[memory] ${tag} ${formatMemoryUsage()}`;
}

/** Emit one `[memory]` log line. Never throws — instrumentation must not
 * break the turn it observes. */
export function logMemoryUsage(tag: string): void {
  try {
    console.log(memoryUsageLine(tag));
  } catch {
    // ignore — logging must never fail a turn
  }
}

/** Turn start/finish lines, so a turn's memory delta is visible in the
 * log: `[memory] turn <turnId> started session=<…> mode=<…> …` /
 * `[memory] turn <turnId> finished status=<…> session=<…> …`. */
export function logTurnMemory(
  phase: 'started' | 'finished',
  turnId: string,
  sessionId: string,
  extra?: string,
): void {
  const suffix = extra ? ` ${extra}` : '';
  logMemoryUsage(`turn ${turnId} ${phase} session=${sessionId}${suffix}`);
}

/** Periodic sampler interval (plan §5 step 5): one `[memory] periodic`
 * sample every 60 s. */
export const MEMORY_SAMPLER_INTERVAL_MS = 60_000;

/** Start the periodic memory sampler. The timer is unref'd so it never
 * keeps the process alive on its own. Returns a stop function; callers
 * that never stop it (server.ts startup) keep sampling for the life of
 * the process, which is the point.
 *
 * Memory-fix round (2026-12-10, R2 §3.7): when heapUsed crosses
 * 200 MB the sample is promoted to a HIGH line carrying heapTotal vs
 * heapUsed plus the running turn ids (via `getRunningTurnIds`, injected
 * so this module stays dependency-free — server.ts passes
 * listRunningTurnIds from turnState.ts), so the next OOM is
 * diagnosable from the log alone instead of ending at the last
 * pre-crash sample. Below 200 MB the line stays the plain `periodic`
 * sample as before. */
export function startMemorySampler(
  intervalMs: number = MEMORY_SAMPLER_INTERVAL_MS,
  getRunningTurnIds?: () => string[],
): () => void {
  const timer = setInterval(() => {
    const heapUsedMB = process.memoryUsage().heapUsed / MB_BYTES;
    if (heapUsedMB >= 200) {
      let turns = 'none';
      try {
        const ids = getRunningTurnIds?.() ?? [];
        if (ids.length > 0) turns = ids.join(',');
      } catch {
        turns = 'unknown';
      }
      logMemoryUsage(`periodic HIGH turns=${turns}`);
      return;
    }
    logMemoryUsage('periodic');
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
