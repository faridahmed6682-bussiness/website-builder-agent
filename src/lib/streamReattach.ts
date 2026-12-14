// Stream-break re-attach policy (2026-12-06, BUILD-VERIFY-FAILURES-PLAN §5
// steps 1–2) — pure helpers, no DOM / React, so the server test suite can
// drive them directly (server/agent/__tests__/test-stream-break-reattach.ts).
//
// Background: the 7acc9b4 re-attach worked once, but its one-shot guard
// (streamBreakReattachTriedRef) turned a second, equally recoverable
// transport break into a user-visible "send the message again" failure.
// The policy below is bounded, not one-shot: up to
// MAX_ATTEMPTS_PER_EPOCH re-attaches per send, with backoff, and the
// budget re-arms when the re-attached stream delivers a genuinely NEW
// event (progress proves the stream is healthy). A per-send total cap
// bounds even the re-arming path, so a stream that breaks right after
// every replay can never loop forever.

/** Re-attach attempts allowed before the budget must be re-armed by progress. */
export const STREAM_BREAK_REATTACH_MAX_ATTEMPTS = 3;

/** Hard cap on re-attach attempts per send, never re-armed by progress. */
export const STREAM_BREAK_REATTACH_MAX_TOTAL_PER_SEND = 9;

/** Backoff before re-attach attempt N (1-based): 500 ms, 1 s, 2 s, then 2 s. */
export function streamBreakReattachDelayMs(attempt: number): number {
  if (attempt <= 1) return 500;
  if (attempt === 2) return 1000;
  return 2000;
}

/** Default client SSE inactivity timeout (3x the 15s server heartbeat). */
export const DEFAULT_SSE_INACTIVITY_TIMEOUT_MS = 45_000;

/** Pass2 B12-M1/M4: typed stream-break classification. The watchdog
 * message is Bengali, so message-text matching silently died when the
 * copy was translated; errors now carry `isStreamBreak` / a
 * TimeoutError name and classification reads those first. The text
 * regex stays only as a fallback for legacy plain Errors. */
export function isStreamBreakError(err: unknown): boolean {
  if (typeof err === 'object' && err !== null) {
    const tagged = err as { isStreamBreak?: unknown; name?: unknown; message?: unknown };
    if (tagged.isStreamBreak === true) return true;
    if (tagged.name === 'TimeoutError') return true;
    return typeof tagged.message === 'string'
      && /no done event|reply stream ended|stream stalled/i.test(tagged.message);
  }
  return typeof err === 'string'
    && /no done event|reply stream ended|stream stalled/i.test(err);
}

/** Pass3 C12-H1: coalesced chunk text may only be applied to (and
 * chunk-saved from) the session that is still current. A switch/New
 * Chat mid-stream detaches the turn; flushing its buffered text into
 * the now-visible chat overwrote the old session's stored history
 * with the new chat's messages. Pure — regression-tested. */
export function shouldApplyPendingText(
  pendingSessionId: string | null | undefined,
  currentSessionId: string | null | undefined,
): boolean {
  return Boolean(pendingSessionId) && pendingSessionId === currentSessionId;
}

/** True for a header/body timeout (distinct from user Stop). */
export function isTimeoutError(err: unknown): boolean {
  return typeof err === 'object' && err !== null
    && (err as { name?: unknown }).name === 'TimeoutError';
}

/** True when the turn has settled — the UI can render it from a snapshot. */
export function isSettledTurnStatus(status: string): boolean {
  return status !== 'running';
}

/**
 * Terminal outcome of a turn, as the client settles its steps from it
 * (2026-12-10, slice C — finalize-before-reattach fix). The point of the
 * type is that "server still running" is a DIFFERENT outcome from
 * "server settled failed": a running server job must never be stamped
 * `error` with the generic "Turn ended or timed out" text (the 11:06:39
 * compile_applet stamp). `running` means "do not settle the steps at
 * all"; `cancelled` means the user stopped the turn — the step neither
 * succeeded nor failed, so it is left exactly as it was.
 */
export type SettledTurnOutcome =
  | { kind: 'success' }
  | { kind: 'failed'; failureText?: string }
  | { kind: 'cancelled' }
  | { kind: 'running' };

/** Map a turn-status snapshot value to the step-settling outcome. */
export function outcomeForSnapshotStatus(
  status: string,
  finalError?: string,
): SettledTurnOutcome {
  if (status === 'done') return { kind: 'success' };
  if (status === 'cancelled') return { kind: 'cancelled' };
  if (status === 'running') return { kind: 'running' };
  return { kind: 'failed', failureText: finalError };
}

/** A step shape the settler reads — structural so ActionStep satisfies it. */
export interface SettleableActionStep {
  status?: 'running' | 'done' | 'error';
  output?: string;
  details?: string;
  isError?: boolean;
}

/**
 * Settle still-`running` steps from a known terminal outcome. Pure — the
 * App.tsx wrapper used to inline this with a bare `succeeded` boolean,
 * which could not tell "server still running" from "server settled
 * failed" and stamped every running step `error` on any local settle.
 *
 * - `success`: running → `done`.
 * - `failed`: running → `error`; an output-less, detail-less step gets
 *   the server's `failureText` (its `finalError`) when one is known, and
 *   only falls back to the generic text when the server gave none.
 * - `cancelled` / `running`: steps are returned untouched — a stopped
 *   step is not a failed step, and a still-running step is not settled.
 * Steps that already settled (`done` / `error`) are never re-stamped, so
 * a resume continues past done steps instead of replaying them.
 */
export function normalizeSettledSteps<T extends SettleableActionStep>(
  steps: readonly T[] | undefined,
  outcome: SettledTurnOutcome,
): T[] {
  if (outcome.kind === 'running' || outcome.kind === 'cancelled') {
    return [...(steps ?? [])];
  }
  const succeeded = outcome.kind === 'success';
  return (steps ?? []).map((s) => {
    if (s.status !== 'running') return s;
    const settled: T = {
      ...s,
      status: (succeeded ? 'done' : 'error') as T['status'],
      isError: !succeeded,
      ...(!succeeded && !s.output && !s.details
        ? {
            output:
              outcome.kind === 'failed' && outcome.failureText
                ? outcome.failureText
                : 'Turn ended or timed out before this step completed.',
          }
        : {}),
    };
    return settled;
  });
}

/**
 * Silent status-poll backoff (2026-12-10, slice C). After the live-stream
 * re-attach budget is spent, the client polls GET /api/gemini/turns/:id
 * until the snapshot reports a terminal status — the 9-attempt cap
 * applies ONLY to live-stream re-attach attempts, never to this poll.
 * Delay for poll attempt N (1-based): 2s, 4s, 8s, 16s, then 30s.
 */
export const TURN_STATUS_POLL_INITIAL_DELAY_MS = 2000;

/** Hard cap on one status-poll wait, so a long job is checked ≤30s apart. */
export const TURN_STATUS_POLL_MAX_DELAY_MS = 30_000;

export function turnStatusPollDelayMs(attempt: number): number {
  if (attempt <= 1) return TURN_STATUS_POLL_INITIAL_DELAY_MS;
  return Math.min(
    TURN_STATUS_POLL_MAX_DELAY_MS,
    TURN_STATUS_POLL_INITIAL_DELAY_MS * 2 ** (attempt - 1),
  );
}

/**
 * Give-up valve for the silent poll: consecutive polls where the server
 * IS reachable but has no record of the acknowledged turn. A turn the
 * server acknowledged is recorded (in-memory turn or checkpoint), so a
 * missing record means the record is gone — e.g. a restart/redeploy
 * wiped the checkpoint — and the turn can never complete. Only this
 * provably-gone case ends the poll with an error; an unreachable server
 * (offline, waking from sleep) NEVER gives up.
 */
export const TURN_STATUS_POLL_MISSING_GIVE_UP = 5;

/**
 * Text shown when the poll gives up on a provably-gone turn record.
 * Must stay identical to the server's INTERRUPTED_TURN_ERROR
 * (server/agent/turnState.ts) — that is the server's own wording for
 * "the turn died with the process", and the client reuses it rather
 * than inventing new copy. test-stream-break-reattach.ts asserts the
 * equality so a drift fails loudly.
 */
export const TURN_RECORD_GONE_ERROR = 'Server restarted while the turn was running';

/**
 * Per-send re-attach budget. One instance lives in a ref in App.tsx and
 * is reset at the start of every send.
 */
export class StreamReattachBudget {
  private attempts = 0;
  private total = 0;

  /** Attempts used in the current epoch (since the last progress event). */
  get attemptsUsed(): number {
    return this.attempts;
  }

  /** Total attempts used by this send (never re-armed). */
  get totalUsed(): number {
    return this.total;
  }

  canRetry(): boolean {
    return (
      this.attempts < STREAM_BREAK_REATTACH_MAX_ATTEMPTS &&
      this.total < STREAM_BREAK_REATTACH_MAX_TOTAL_PER_SEND
    );
  }

  /**
   * Record that a re-attach is being scheduled. Returns the backoff delay
   * in ms for this attempt. Call only after canRetry() returned true.
   */
  noteRetryScheduled(): number {
    this.attempts += 1;
    this.total += 1;
    return streamBreakReattachDelayMs(this.attempts);
  }

  /** A genuinely new event arrived on the re-attached stream: re-arm. */
  noteProgress(): void {
    this.attempts = 0;
  }

  reset(): void {
    this.attempts = 0;
    this.total = 0;
  }
}

/**
 * The slice of a turn-status snapshot a re-attached stream is compared
 * against. Structural so both TurnStatusSnapshot (client) and the test
 * fixtures satisfy it without importing React-side types.
 */
export interface TurnProgressSnapshot {
  committedText?: string;
  actionSteps?: Array<{ label: string; status?: string }>;
  activityLogs?: string[];
  modifiedFiles?: string[];
  pendingQuestion?: { questionId: string } | null;
  teamStatuses?: Array<{ agent: string; status?: string }>;
}

/** One SSE event, reduced to what decides "new progress vs replay". */
export type TurnProgressEvent =
  | { kind: 'text'; text: string }
  | { kind: 'action'; action: string }
  | { kind: 'action_step'; label: string; status?: string }
  | { kind: 'file_modified'; filePath: string }
  | { kind: 'ask_question'; questionId: string }
  | { kind: 'agent_status'; agent: string; status?: string };

/**
 * True when `event` carries progress BEYOND what `snapshot` already
 * records. A re-attached stream replays the whole snapshot first
 * (turn_started + text/action_step/file_modified/…), so replayed events
 * must NOT re-arm the budget — only events the snapshot does not already
 * contain prove the stream is live and the turn is moving.
 */
export function isNewProgressEvent(
  snapshot: TurnProgressSnapshot,
  event: TurnProgressEvent,
): boolean {
  switch (event.kind) {
    case 'text':
      return event.text.length > (snapshot.committedText ?? '').length;
    case 'action':
      return !(snapshot.activityLogs ?? []).includes(event.action);
    case 'action_step':
      return !(snapshot.actionSteps ?? []).some(
        (s) => s.label === event.label && s.status === event.status,
      );
    case 'file_modified':
      return !(snapshot.modifiedFiles ?? []).includes(event.filePath);
    case 'ask_question':
      return snapshot.pendingQuestion?.questionId !== event.questionId;
    case 'agent_status':
      return !(snapshot.teamStatuses ?? []).some(
        (t) => t.agent === event.agent && t.status === event.status,
      );
    default:
      return false;
  }
}
