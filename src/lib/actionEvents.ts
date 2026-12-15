// Action-event dedupe + no-progress helpers (Audit5 frontend lows).
//
// Reattach/replay re-delivers the same action events: the activity log
// appended identical lines back-to-back and the action history showed
// identical steps (fresh ids, same content) as separate rows, so a
// stalled turn looked busy and a replayed turn looked twice as long.
// These pure helpers collapse CONSECUTIVE identical events only — a
// genuinely repeated tool call later in the turn (same label, after
// other steps) is a real second event and stays.
import type { ActionStep } from '../types/secrets';

/** Identity of an action step ignoring its id. Timestamp counts only
 * when present: replayed events carry the original timestamp, while a
 * live repeat at a different time is a different event. */
export function actionStepSignature(step: ActionStep): string {
  return JSON.stringify([
    step.kind, step.label, step.status ?? '', step.toolName ?? '',
    step.filePath ?? '', step.details ?? '', step.output ?? '',
    step.isError ? 1 : 0,
    typeof step.timestamp === 'number' ? step.timestamp : '',
  ]);
}

/** True when two steps are the same event re-delivered (id aside). */
export function isIdenticalActionStep(a: ActionStep, b: ActionStep): boolean {
  return actionStepSignature(a) === actionStepSignature(b);
}

/** Collapse consecutive identical steps, keeping the first of each run. */
export function dedupeActionSteps(steps: ActionStep[]): ActionStep[] {
  const out: ActionStep[] = [];
  for (const step of steps) {
    if (out.length > 0 && isIdenticalActionStep(out[out.length - 1], step)) continue;
    out.push(step);
  }
  return out;
}

/** Append an activity-log line unless it repeats the last line
 * (replay). Returns the SAME array reference when nothing changed so
 * callers can skip a re-render. Capped like the live log (120). */
export function appendActivityLog(logs: string[], line: string): string[] {
  if (logs.length > 0 && logs[logs.length - 1] === line) return logs;
  return [...logs.slice(-119), line];
}

/** Seconds since the last visible progress, or null when progress is
 * recent enough that no banner is warranted. The banner is honest
 * information ("still waiting"), never an error: a long tool call is
 * legitimate, but silence must not look like activity. */
const NO_PROGRESS_BANNER_AFTER_SEC = 45;

export function noProgressSeconds(
  lastProgressAtMs: number,
  nowMs: number,
  afterSec: number = NO_PROGRESS_BANNER_AFTER_SEC,
): number | null {
  if (!Number.isFinite(lastProgressAtMs) || !Number.isFinite(nowMs)) return null;
  const elapsedSec = Math.floor((nowMs - lastProgressAtMs) / 1000);
  return elapsedSec >= afterSec ? elapsedSec : null;
}
