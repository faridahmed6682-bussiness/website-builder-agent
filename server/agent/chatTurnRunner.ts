// Run one orchestrated chat turn WITHOUT an HTTP client — the same
// execution path a typed message takes (POST /api/gemini/chat ->
// handleOrchestratedChat), driven by a fake SSE Response that buffers
// the streamed events.
//
// The fake Response is the proven shape from runJobTurn in server.ts
// (background jobs run the same orchestrated chat the same way): the
// orchestrator registers res.on('finish') / res.on('close'), writes
// `data: {...}` SSE lines, and ends with res.end(). A caller that needs
// progress (a live voice call forwarding `live_browser` / `preview_ready`
// / `action` events to the browser) passes onEvent and gets every parsed
// SSE event as it arrives.
//
// Voice use (server/agent/voiceTaskBridge.ts): a spoken instruction runs
// this runner, so a spoken "build me a website" or "open the browser
// and do X" executes exactly like the same typed message — same intent
// gate, same agent loop, same tools, same chat-history save.
import {
  handleOrchestratedChat,
  type OrchestratedChatRequest,
  type OrchestratedChatResponse,
} from './apiOrchestrator.ts';

export interface ChatTurnEvent {
  type: string;
  [key: string]: unknown;
}

export interface ChatTurnResult {
  /** Final assistant text: the `done` event's fullText when present,
   * otherwise the latest cumulative `text` event (each `text` event
   * already carries the FULL accumulated text, not a delta). Empty when
   * the turn errored. */
  text: string;
  /** Preview URL from a `preview_ready` event, when the turn built one. */
  previewUrl?: string;
  /** The turn's `error` event text, when the turn failed. */
  error?: string;
  /** R2-P2-S18-M7: present only on a timeout result — the
   * underlying orchestrated turn is STILL running (the timeout
   * resolves the caller, it cannot cancel the turn). Resolves when
   * the turn actually settles (response end or throw). Callers
   * that serialise turns (the voice queue) must wait on this
   * before starting the next turn in the same conversation.
   * Events arriving after the timeout are dropped, never forwarded. */
  stillRunning?: Promise<void>;
}

export interface RunChatTurnOptions {
  /** Every parsed SSE event, forwarded as it arrives (progress,
   * live_browser, preview_ready, ...). */
  onEvent?: (event: ChatTurnEvent) => void;
  /** Safety net for a turn that never ends the response (slice-01
   * L4): the promise resolves with a timeout error instead of hanging
   * the caller forever. Defaults to 30 minutes — a coding turn can
   * legitimately run long; this only bounds a turn that never
   * finalises. Pass 0 or a negative number to disable. Note the
   * timeout resolves the caller's promise; it does not cancel the
   * turn itself (no cancel handle exists on this path) — the
   * result's stillRunning promise settles when the turn does, and
   * post-timeout events are dropped (R2-P2-S18-M7). */
  timeoutMs?: number;
  /** Test seam: orchestrator implementation (defaults to
   * handleOrchestratedChat). */
  handleTurn?: typeof handleOrchestratedChat;
}

/** Default safety-net timeout for runChatTurnAsText (see above). */
export const DEFAULT_CHAT_TURN_TIMEOUT_MS = 30 * 60 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Run one turn of the orchestrated chat and return its final text.
 * Never throws for a turn-level failure (an `error` SSE event or a
 * throw inside the loop): the failure is reported in the returned
 * `error` field so the caller can speak it instead of going silent.
 */
export async function runChatTurnAsText(
  req: OrchestratedChatRequest,
  options: RunChatTurnOptions = {},
): Promise<ChatTurnResult> {
  return new Promise((resolve) => {
    // R2-P1-S01-M3: each `text` event carries the FULL accumulated
    // preview text (apiOrchestrator emits cumulative snapshots, not
    // deltas), so APPENDING every event duplicated it ("HelloHello
    // worldHello world, this is…"). Keep only the latest event's
    // value, capped — it is already the whole text so far. The old
    // S5 comment claimed the append was byte-identical to
    // chunks.join('').slice(0, 8000); that identity holds only for
    // deltas, not for these cumulative snapshots.
    const TEXT_MAX_CHARS = 8000;
    let textPrefix = '';
    let doneText: string | undefined;
    let previewUrl: string | undefined;
    let lastError: string | undefined;
    let finished = false;
    // R2-P2-S18-M7: settles when the underlying turn actually ends
    // (response end or throw), even after a timeout resolved the
    // caller — handed out as result.stillRunning on timeout.
    let settleStillRunning: () => void = () => undefined;
    const stillRunning = new Promise<void>((resolveSettled) => {
      settleStillRunning = resolveSettled;
    });
    let finishHandlersRan = false;

    // Slice-01 L4: the promise used to resolve only via fakeRes.end()
    // or a handleOrchestratedChat rejection, so a turn that never ended
    // the response hung the caller (the voice bridge awaits this with
    // no timeout of its own) forever. The timer is cleared on every
    // normal resolve path below.
    const timeoutMs = options.timeoutMs ?? DEFAULT_CHAT_TURN_TIMEOUT_MS;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    const clearTurnTimeout = () => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
    };
    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        if (finished) return;
        finished = true;
        timeoutTimer = undefined;
        resolve({
          text: (doneText ?? textPrefix).slice(0, 8000),
          ...(previewUrl ? { previewUrl } : {}),
          error: `Turn timed out after ${Math.round(timeoutMs / 1000)}s without finishing${lastError ? ` (last error: ${lastError})` : ''}`, // A04-L5
          stillRunning,
        });
      }, timeoutMs);
      timeoutTimer.unref?.();
    }

    type Listener = () => void;
    const handlers: Record<string, Listener[]> = {};
    // R2-P3-S18-L5: ONE completion path for both ways a turn can
    // finish — fakeRes.end() and the orchestrator handle resolving.
    // The fulfilment branch used to only settle stillRunning, so an
    // end-less return left the caller hanging until the safety
    // timeout (forever with timeoutMs: 0) and discarded the text
    // already received in favour of a false timeout error.
    const completeTurn = (): void => {
      // R2-P2-S18-M7: even after a timeout, the real end settles
      // stillRunning and runs the finish handlers the orchestrator
      // registered — only the caller resolve is once-only.
      settleStillRunning();
      if (!finishHandlersRan) {
        finishHandlersRan = true;
        for (const fn of (handlers.finish as Listener[] | undefined) ?? []) {
          try {
            fn();
          } catch {
            /* ignore */
          }
        }
      }
      if (finished) return;
      finished = true;
      clearTurnTimeout();
      resolve({
        text: (doneText ?? textPrefix).slice(0, 8000),
        ...(previewUrl ? { previewUrl } : {}),
        ...(lastError ? { error: lastError } : {}),
      });
    };
    const fakeRes: OrchestratedChatResponse & { _handlers: Record<string, Listener[]> } = {
      _handlers: handlers,
      setHeader() {},
      on(event: string, fn: Listener) {
        const existing = handlers[event] as Listener[] | undefined;
        if (existing) existing.push(fn);
        else handlers[event] = [fn];
        return this;
      },
      once(event: string, fn: Listener) {
        const existing = handlers[event] as Listener[] | undefined;
        if (existing) existing.push(fn);
        else handlers[event] = [fn];
        return this;
      },
      write(chunk: string) {
        // R2-P2-S18-M7: after the timeout resolved the caller, the
        // still-running turn's events must not reach onEvent (its
        // live_browser/preview_ready would pop UI during the NEXT
        // turn) — drop them wholesale.
        if (finished) return;
        for (const line of chunk.split('\n')) {
          if (!line.startsWith('data: ')) continue;
          let ev: unknown;
          try {
            ev = JSON.parse(line.slice(6)) as unknown;
          } catch {
            continue; // malformed SSE line — ignore, like runJobTurn
          }
          if (!isRecord(ev)) continue;
          const event = ev as ChatTurnEvent;
          try {
            options.onEvent?.(event);
          } catch {
            /* a progress listener must never kill the turn */
          }
          if (event.type === 'text' && typeof event.text === 'string' && event.text) {
            // Cumulative snapshot: replace, do not append (R2-P1-S01-M3).
            textPrefix = event.text.slice(0, TEXT_MAX_CHARS);
          }
          if (event.type === 'done' && typeof event.fullText === 'string' && event.fullText) {
            doneText = event.fullText.slice(0, TEXT_MAX_CHARS); // A04-L5: cap at store time
          }
          if (event.type === 'error' && event.error !== undefined) {
            lastError = errText(event.error).slice(0, 500);
          }
          if (event.type === 'preview_ready' && typeof event.url === 'string' && event.url) {
            previewUrl = event.url;
          }
        }
      },
      end() {
        completeTurn();
      },
    };

    const handleTurn = options.handleTurn ?? handleOrchestratedChat;
    void handleTurn(req, fakeRes).then(
      () => {
        // R2-P3-S18-L5: a handle that resolves without end() is a
        // finished turn — complete it exactly like end() (a no-op
        // beyond stillRunning/finish-handlers when end() already ran
        // or the timeout already resolved the caller).
        completeTurn();
      },
      (err: unknown) => {
        // R2-P2-S18-M7: a throw after the timeout still settles
        // stillRunning so a serialised caller is never blocked forever.
        settleStillRunning();
        if (finished) return;
        finished = true;
        clearTurnTimeout();
        resolve({ text: '', error: errText(err).slice(0, 500) });
      },
    );
  });
}
