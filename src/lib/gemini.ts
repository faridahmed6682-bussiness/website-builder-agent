import { ActionStep, KeyMetadata } from '../types/secrets';
import { getLocalKeys, getPreferOnlyCustomKeys, getLastSuccessfulKeyId, setLastSuccessfulKeyId } from './secretsManager';
import { getFreshGoogleIdToken, getFreshGoogleIdTokenWithUid } from './useGoogleAuth';
import { DEFAULT_SSE_INACTIVITY_TIMEOUT_MS } from './streamReattach';
import { parseActionSteps } from './db';
import {
  freeTierCapMessage,
  getPreferredFreeLane,
  getUseFreeLanes,
  isFreeTierCode,
  parseFreeTierErrorFields,
  type FreeTierCode,
} from './freeTier';
import { parseApiError } from './apiError';
import { allowedChatImageUrl } from './frontendCore';

export type { KeyMetadata };

/** A chat message sent to /api/gemini/chat — `role` is what this file reads;
 * callers pass their own richer message shapes; extra fields pass through
 * to the server unchanged. (Kept index-signature-free on purpose: interfaces
 * without an index signature are not assignable to one that has it.) */
export interface ChatMessage {
  role?: string;
  parts?: Array<{ text: string }>;
  text?: string;
  /** Display image for the bubble (uploaded data-URL or generated
   * path). Stripped from the send copy when it is a data-URL — see
   * trimMessagesToWindow. */
  imageUrl?: string;
  /** All generated images of the turn (B16-M2); imageUrl = latest. */
  imageUrls?: string[];
}

/** One clarifying question from the server's `ask_question` SSE event —
 * mirrors the server's AskQuestionItem (server/agent/geminiService.ts). */
export interface AskQuestionItem {
  question: string;
  options: string[];
  is_multi_select?: boolean;
}

export interface TurnStatusSnapshot {
  exists: boolean;
  turnId: string;
  sessionId: string;
  status: 'running' | 'done' | 'exhausted' | 'error' | 'cancelled';
  prompt?: string;
  mode?: string;
  startedAt: number;
  updatedAt: number;
  finishedAt?: number;
  actionSteps?: ActionStep[];
  activityLogs?: string[];
  actionLog?: string | null;
  modifiedFiles?: string[];
  committedText?: string;
  latestImageUrl?: string;
  imageUrls?: string[];
  previewUrl?: string;
  keyInfo?: KeyMetadata;
  teamStatuses?: Array<{ agent: string; status: string; detail?: string }>;
  pendingQuestion?: { questionId: string; questions: AskQuestionItem[] } | null;
  usage?: unknown;
  doneFiles?: string[];
  pendingFiles?: string[];
  failedFiles?: string[];
  finalError?: string;
  isAuthError?: boolean;
  isExhausted?: boolean;
  /** Free-tier refusal (slice S4): the settled turn was capped, not
      failed — App renders messageBn (or the local Bengali fallback)
      as a friendly assistant message instead of a red error. */
  freeTierCode?: FreeTierCode;
  messageBn?: string;
  detachedJob?: { turnId?: string; status?: string; queued?: boolean };
}

/** One parsed SSE event from /api/gemini/chat — untyped JSON, narrowed per case below. */
type SseEvent = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * STEP 3 (P0): cap the history sent to the server to the last N turns.
 * Must match the server default (HISTORY_WINDOW_TURNS, default 12) — the
 * server is authoritative and windows again + prepends the rolling summary,
 * so a drift here only changes payload size, never what the model sees.
 * Turn-aligned: a turn starts at each user message; model messages attach
 * to the preceding user turn. The full conversation stays in IndexedDB for
 * display — only the request payload is trimmed.
 */
export const CHAT_SEND_WINDOW_TURNS = 12;

/** RAM S12 (R10 §2): the send-copy stand-in for a stripped data-URL
 * image. The vision bytes travel ONCE per turn in the top-level
 * `imageBase64` field; the same bytes also rode in
 * `messages[].imageUrl` (and every prior turn's image was re-sent on
 * every turn until it left the window), doubling the upload body and
 * pinning a second copy in the parsed request for the whole turn.
 * The server only reads `imageUrl` when a message has no text, where
 * it becomes '[Attached Image: …]' — the short marker preserves that
 * meaning without the payload. Local state / IndexedDB keep the real
 * data-URL for display; only this send copy is stripped. Non-data
 * URLs (generated-image paths) are small and informative — kept. */
export const ATTACHED_IMAGE_SEND_MARKER = 'attached-image';

export function stripDataUrlImageForSend<T extends ChatMessage>(message: T): T {
  const imageUrl = message?.imageUrl;
  if (typeof imageUrl !== 'string' || !/^\s*data:/i.test(imageUrl)) return message;
  return { ...message, imageUrl: ATTACHED_IMAGE_SEND_MARKER };
}

/** A12-M8: project a message to the wire shape only — App's richer
 * ChatMessage (actionSteps with outputs, modifiedFiles, keyInfo,
 * runDuration) used to ride along on every turn. */
export function projectMessageForSend(message: ChatMessage): ChatMessage {
  const out: ChatMessage = { role: message?.role };
  if (Array.isArray(message?.parts)) {
    out.parts = message.parts
      .filter((part) => part && typeof part.text === 'string')
      .map((part) => ({ text: part.text }));
  }
  // Pass2 B12-L9: parts already carry the text — sending the legacy
  // duplicate `text` too doubled voice-message payloads.
  if (!out.parts?.length && typeof message?.text === 'string') out.text = message.text;
  if (typeof message?.imageUrl === 'string' && message.imageUrl) {
    if (/^\s*data:/i.test(message.imageUrl)) {
      out.imageUrl = ATTACHED_IMAGE_SEND_MARKER;
    } else if (message.imageUrl.length <= 2048
      && (/^https?:\/\//i.test(message.imageUrl) || message.imageUrl.startsWith('/'))) {
      out.imageUrl = message.imageUrl;
    }
    // Unbounded / non-http(s) image URLs are dropped, not forwarded.
  }
  return out;
}

export function trimMessagesToWindow(messages: ChatMessage[], windowTurns: number = CHAT_SEND_WINDOW_TURNS): ChatMessage[] {
  const list = Array.isArray(messages) ? messages : [];
  const starts: number[] = [];
  for (let i = 0; i < list.length; i++) {
    if (list[i]?.role === 'user') starts.push(i);
  }
  // A12-M8: no user message at all (legacy/model-only list) used to
  // send the ENTIRE list — cap it to the same window size.
  const windowed = starts.length === 0
    ? list.slice(-windowTurns * 2)
    : starts.length <= windowTurns
      ? list
      : list.slice(starts[starts.length - windowTurns]);
  // Send copy only: never mutate the caller's messages (display and
  // IndexedDB persistence keep the real data-URL).
  return windowed.map(projectMessageForSend);
}

export interface ChatAIOptions {
  selectedModel?: string;
  developerPersona?: string;
  customSystemInstruction?: string;
  outputFormat?: 'auto' | 'markdown' | 'json';
  multiAgent?: boolean;
  /** Coder engine for the parallel-build stage ('chat' default, or
   * 'antigravity' for the remote Antigravity agent). */
  coderEngine?: 'chat' | 'antigravity';
  /** Vision: base64 image (client-downscaled) + mime, sent to the server. */
  imageBase64?: string;
  imageMime?: string;
  /** STEP 13 (P1): "rebuild anyway" — bypass the build cache for this turn. */
  bypassCache?: boolean;
  /** BVF plan §5 step 7: delay before the single retry after a proxy 502
   * on POST /api/gemini/chat (default CHAT_502_RETRY_DELAY_MS). Tests pass
   * a small value so the retry is fast. */
  retry502DelayMs?: number;
  /** STEP 13 (P1): fired when the server served this turn from the build cache. */
  onCachedBuild?: (info: { model?: string; cacheHits?: number }) => void;
  /** Fired as soon as the server acknowledges and starts tracking the turn. */
  onTurnStarted?: (info: { turnId: string; sessionId?: string; status?: string }) => void;
  /** Per-turn usage (requests/tokens per model/step) for the usage display. */
  onUsage?: (usage: unknown) => void;
  /** Multi-agent team status (planner/coder/reviewer/tester). */
  onAgentStatus?: (status: { agent: string; status: string; detail?: string }) => void;
  /** AbortSignal for the Stop button / Browser-tab Take over — explicit Stop
   * cancels server-side via /api/gemini/cancel (disconnect/reload does not). */
  signal?: AbortSignal;
  /** Fired when an agent tool opens/uses a shared live browser session. */
  onLiveBrowser?: (info: { sessionId: string; url?: string; createdOnSecondary?: boolean }) => void;
  /** Live browser tabs open in the Browser tab (max 4) — sent with the
   * turn so the agent can drive tabs the user opened, not only its own. */
  liveTabs?: Array<{ id: string; url?: string }>;
  /** Explicit repo-work request (Part A, Keys tab "Connect repo"
   * button): structured { repo, issueNumber?, task } — the server
   * validates it and runs the repo-work flow instead of parsing the
   * message text. Only ever set by that button. */
  repoWork?: { repo: string; issueNumber?: number; task: string };
  /** Which of liveTabs is the active (visible) one in the Browser tab. */
  activeLiveTabId?: string;
  /** Maximum quiet interval (ms) waiting for any SSE chunk (including : ping)
   * before treating the connection as silently dropped and triggering stream
   * re-attach. Defaults to DEFAULT_SSE_INACTIVITY_TIMEOUT_MS (45s). */
  streamInactivityTimeoutMs?: number;
  /** Pass2 B12-M2: server cancelled verdict on the PRIMARY stream
   * (was only wired on the attach path, so primary cancels settled
   * as success). */
  onCancelled?: () => void;
  /** Pass2 B12-M2: stream_gap notice on the primary stream. */
  onStreamGap?: (reason: string) => void;
  /** Pass3 C12-M4: turn id acked for this stream (attach path) — the
   * snapshot resync may only adopt this turn, never any turn. */
  expectedTurnId?: string;
  /** Pass3 C12-M2: queued-wait ceiling override (tests). */
  queuedWaitMaxMs?: number;
}

export interface TurnStreamCallbacks {
  onUpdateText: (text: string, imageUrl?: string, imageUrls?: string[]) => void;
  onAction: (action: string) => void;
  onRotateKey: (keyId: string, cooldownSec: number) => void;
  onPreviewReady: (url: string, html?: string, sessionId?: string) => void;
  onKeyInfo?: (keyInfo: KeyMetadata) => void;
  onActionStep?: (step: ActionStep) => void;
  onFileModified?: (file: { filePath: string; action?: string }) => void;
  onAskQuestion?: (payload: { questionId: string; questions: AskQuestionItem[] }) => void;
  /** A12-M2: server said the turn was cancelled (done.cancelled). */
  onCancelled?: () => void;
  /** A12-M1: server dropped stream events (stream_gap). */
  onStreamGap?: (reason: string) => void;
}

/** A12-M7: fetch with a time-to-headers bound. The timer clears once
 * headers arrive, so a long SSE body is never cut by it; the caller's
 * signal (Stop) still aborts at any point. */
export async function fetchWithHeaderTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const callerSignal = init.signal ?? undefined;
  // Pass2 B12-M4: a header timeout aborts with a distinct
  // TimeoutError reason — it used to reject as AbortError, which App
  // reads as user Stop. Pass2 B12-M8: the caller signal stays linked
  // for the BODY's lifetime too (the listener is intentionally not
  // removed when headers arrive), so Stop aborts a stalled body read.
  let timedOut = false;
  const onCallerAbort = () => { controller.abort(callerSignal?.reason); };
  if (callerSignal?.aborted) controller.abort(callerSignal.reason);
  else callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException('The request timed out.', 'TimeoutError'));
  }, timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (timedOut && !callerSignal?.aborted) {
      throw new DOMException('The request timed out.', 'TimeoutError');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** Pass2 B12-M8: bounded JSON body read — a body that stalls after
 * headers must not hang the error/status/resync paths forever. */
async function readJsonBounded(response: Response, timeoutMs = 15_000): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      response.json() as Promise<unknown>,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          void response.body?.cancel().catch(() => undefined);
          reject(new DOMException('The request timed out.', 'TimeoutError'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function retryAfterSecondsFrom(value: unknown): number | undefined {
  if (!isRecord(value)) return undefined;
  for (const key of ['retryAfterSec', 'retryAfterSeconds', 'retry_after']) {
    const raw = value[key];
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.ceil(raw);
  }
  return undefined;
}

/** A turn error, tagged for App's display classification. A free-tier
    refusal (slice S4) carries `freeTierCode` and its message is the
    Bengali cap text — App must not treat it as a rate-limit/auth
    failure (no cooldown, no secrets modal, no red error bubble). */
type TurnError = Error & {
  isAuthError?: boolean;
  isExhausted?: boolean;
  freeTierCode?: FreeTierCode;
  /** Pass2 B12-M3: HTTP status, so App branches on the code instead
   * of a dead message regex. */
  httpStatus?: number;
  /** Pass2 B12-L1: server-provided cooldown, when present. */
  retryAfterSec?: number;
  /** Pass2 B12-M1: typed stream-break marker. */
  isStreamBreak?: boolean;
};

function buildSseError(event: SseEvent): TurnError {
  // Free-tier cap (S4): { code: 'FREE_TIER_*', messageBn } — the
  // Bengali message is the reply text, whatever `error` also says.
  const freeTier = parseFreeTierErrorFields(event);
  if (freeTier) {
    const capErr = new Error(freeTierCapMessage(freeTier.code, freeTier.messageBn)) as TurnError;
    capErr.freeTierCode = freeTier.code;
    if (freeTier.retryAfterSeconds) capErr.retryAfterSec = freeTier.retryAfterSeconds;
    return capErr;
  }
  const message = parseApiError(event, 'সার্ভারে সমস্যা হয়েছে — আবার চেষ্টা করুন।');
  const serverErr = new Error(message) as TurnError;
  serverErr.isAuthError = Boolean(event.isAuthError);
  serverErr.isExhausted = Boolean(event.isExhausted);
  const status = typeof event.httpStatus === 'number' ? event.httpStatus
    : typeof event.status === 'number' ? event.status : undefined;
  if (status) serverErr.httpStatus = status;
  const retry = retryAfterSecondsFrom(event);
  if (retry) serverErr.retryAfterSec = retry;
  return serverErr;
}

async function consumeTurnSseResponse(
  response: Response,
  callbacks: TurnStreamCallbacks,
  sessionId?: string,
  options?: ChatAIOptions,
  initialText = '',
  initialImageUrl?: string,
): Promise<void> {
  if (!response.ok) {
    let errorMsg = response.status === 429 ? 'এখন অনেক অনুরোধ আসছে — একটু পর আবার চেষ্টা করুন।' : 'সার্ভার এখন সাড়া দিচ্ছে না (ঘুম থেকে উঠতে পারে) — একটু পর আবার চেষ্টা করুন।';
    let isAuthError = false;
    let isExhausted = false;
    let freeTierCode: FreeTierCode | undefined;
    let retryAfterSec: number | undefined;
    try {
      const errJson: unknown = await readJsonBounded(response);
      // Free-tier cap (S4): HTTP 429 { code: 'FREE_TIER_*', messageBn }
      // must surface as the Bengali cap message, never as a raw
      // "Server error 429" (which App would also misread as a
      // provider rate limit and answer with a cooldown).
      const freeTier = parseFreeTierErrorFields(errJson);
      if (freeTier) {
        errorMsg = freeTierCapMessage(freeTier.code, freeTier.messageBn);
        freeTierCode = freeTier.code;
        retryAfterSec = freeTier.retryAfterSeconds;
      } else if (isRecord(errJson)) {
        errorMsg = parseApiError(errJson, errorMsg);
        isAuthError = Boolean(errJson.isAuthError);
        isExhausted = Boolean(errJson.isExhausted);
        retryAfterSec = retryAfterSecondsFrom(errJson);
      }
    } catch {
      // Non-JSON / stalled error body — keep the default message.
      void response.body?.cancel().catch(() => undefined);
    }
    if (!retryAfterSec) {
      const header = Number(response.headers.get('retry-after'));
      if (Number.isFinite(header) && header > 0) retryAfterSec = Math.ceil(header);
    }
    const err = new Error(errorMsg) as TurnError;
    err.isAuthError = isAuthError;
    err.isExhausted = isExhausted;
    err.httpStatus = response.status;
    if (retryAfterSec) err.retryAfterSec = retryAfterSec;
    if (freeTierCode) err.freeTierCode = freeTierCode;
    throw err;
  }

  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error('Streaming not supported or failed to obtain response stream reader.');
  }

  const inactivityMs = options?.streamInactivityTimeoutMs ?? DEFAULT_SSE_INACTIVITY_TIMEOUT_MS;
  const decoder = new TextDecoder();
  let buffer = '';
  let accumulatedText = initialText;
  // Pass5 M5: live image origins are allowlisted like persisted
  // ones (Pass4 M5) — a foreign imageUrl in an SSE/snapshot/seed
  // must not render as a tracking beacon or persist into state.
  const seedImageUrl = allowedChatImageUrl(initialImageUrl);
  let latestImageUrl: string | undefined = seedImageUrl;
  const imageUrls: string[] = seedImageUrl ? [seedImageUrl] : [];
  let sawDone = false;
  // A12-M1: stream_gap bookkeeping — dropped events are resynced from
  // the turn snapshot before this function returns.
  let streamGapDirty = false;
  let subscriberCapGap = false;
  // Pass2 B12-M7: this stream's own turn identity, for resync checks.
  let streamTurnId: string | null = null;

  const readChunkWithWatchdog = (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    // Pass2 B12-M8: abort-aware even with the watchdog disabled —
    // Stop during a body read must not wait for the next chunk.
    return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        options?.signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        void Promise.resolve(reader.cancel?.()).catch(() => {});
        reject(new DOMException('The operation was aborted.', 'AbortError'));
      };
      const timer = inactivityMs > 0 ? setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        void Promise.resolve(reader.cancel?.()).catch(() => {});
        // Pass2 B12-M1: typed marker — App must not have to match
        // this Bengali text to recognise a stream break.
        const watchdogErr = new Error(
          `উত্তর আসা থেমে গেছে (${String(Math.round(inactivityMs / 1000))} সেকেন্ড কোনো তথ্য আসেনি) — আবার যুক্ত হচ্ছি।`,
        ) as TurnError;
        watchdogErr.isStreamBreak = true;
        reject(watchdogErr);
      }, inactivityMs) : undefined;
      if (options?.signal?.aborted) {
        onAbort();
        return;
      }
      options?.signal?.addEventListener('abort', onAbort, { once: true });
      reader.read().then(
        (chunk) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(chunk);
        },
        (err: unknown) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
      );
    });
  };

  const processEvent = (event: SseEvent) => {
    switch (event.type) {
      case 'turn_started':
        if (typeof event.turnId === 'string' && event.turnId) streamTurnId = event.turnId;
        if (typeof event.turnId === 'string' && event.turnId && options?.onTurnStarted) {
          options.onTurnStarted({
            turnId: event.turnId,
            sessionId: typeof event.sessionId === 'string' ? event.sessionId : sessionId,
            status: typeof event.status === 'string' ? event.status : undefined,
          });
        }
        break;

      case 'text':
        if (typeof event.text === 'string') accumulatedText = event.text;
        callbacks.onUpdateText(accumulatedText, latestImageUrl, [...imageUrls]);
        break;

      case 'image': {
        const imageUrl = allowedChatImageUrl(event.imageUrl);
        if (imageUrl) {
          latestImageUrl = imageUrl;
          if (!imageUrls.includes(imageUrl)) { imageUrls.push(imageUrl); if (imageUrls.length > 12) imageUrls.splice(0, imageUrls.length - 12); }
        }
        callbacks.onUpdateText(accumulatedText, latestImageUrl, [...imageUrls]);
        break;
      }

      case 'action':
        if (typeof event.action === 'string' && event.action) {
          callbacks.onAction(event.action);
        }
        break;

      case 'action_step':
        if (isRecord(event.step) && callbacks.onActionStep) {
          // A12-L2: narrow like the snapshot path — a malformed live
          // step must not flow into state/persistence by cast.
          const raw = event.step;
          const parsed = parseActionSteps([{
            ...raw,
            details: typeof raw.details === 'string' ? raw.details
              : typeof raw.detail === 'string' ? raw.detail : undefined,
          }]);
          if (parsed[0]) callbacks.onActionStep(parsed[0]);
        }
        break;

      case 'file_modified':
        if (typeof event.filePath === 'string' && event.filePath && callbacks.onFileModified) {
          callbacks.onFileModified({
            filePath: event.filePath,
            action: typeof event.action === 'string' ? event.action : undefined,
          });
        }
        break;

      case 'ask_question':
        if (typeof event.questionId === 'string' && event.questionId && Array.isArray(event.questions) && callbacks.onAskQuestion) {
          // A12-L2: narrow each question (options must be strings) —
          // a malformed payload crashed AskQuestionModal's render.
          const questions: AskQuestionItem[] = [];
          for (const row of event.questions) {
            if (!isRecord(row) || typeof row.question !== 'string') continue;
            const opts = asStringArray(row.options);
            // Pass2 B12-L7: a question with no options renders a
            // modal with nothing to pick — drop the row.
            if (!opts || opts.length === 0) continue;
            questions.push({
              question: row.question,
              options: opts,
              ...(typeof row.is_multi_select === 'boolean' ? { is_multi_select: row.is_multi_select } : {}),
            });
          }
          if (questions.length > 0) {
            callbacks.onAskQuestion({ questionId: event.questionId, questions });
          }
        }
        break;

      case 'key_info':
        if (isRecord(event.keyInfo) && callbacks.onKeyInfo) {
          const k = event.keyInfo;
          // Pass2 B12-L7: an empty key object stamps a blank badge.
          if (![k.keyId, k.keyName, k.model, k.provider].some((v) => typeof v === 'string' && v)) break;
          callbacks.onKeyInfo({
            keyId: typeof k.keyId === 'string' ? k.keyId : undefined,
            keyName: typeof k.keyName === 'string' ? k.keyName : undefined,
            model: typeof k.model === 'string' ? k.model : undefined,
            provider: typeof k.provider === 'string' ? k.provider : undefined,
            isCustomKey: typeof k.isCustomKey === 'boolean' ? k.isCustomKey : undefined,
          });
        }
        break;

      case 'key_active':
        if (callbacks.onKeyInfo
          && [event.keyId, event.keyName, event.model, event.provider].some((v) => typeof v === 'string' && v)) {
          callbacks.onKeyInfo({
            keyId: typeof event.keyId === 'string' ? event.keyId : undefined,
            keyName: typeof event.keyName === 'string' ? event.keyName : undefined,
            model: typeof event.model === 'string' ? event.model : undefined,
            provider: typeof event.provider === 'string' ? event.provider : undefined,
            isCustomKey: typeof event.isCustomKey === 'boolean' ? event.isCustomKey : undefined,
          });
        }
        break;

      case 'preview_ready':
        if (typeof event.url === 'string' && event.url) {
          callbacks.onPreviewReady(
            event.url,
            typeof event.html === 'string' ? event.html : undefined,
            (typeof event.sessionId === 'string' && event.sessionId) || sessionId,
          );
        }
        break;

      case 'live_browser':
        if (typeof event.sessionId === 'string' && event.sessionId && options?.onLiveBrowser) {
          options.onLiveBrowser({
            sessionId: event.sessionId,
            url: typeof event.url === 'string' ? event.url : undefined,
            createdOnSecondary: event.createdOnSecondary === true ? true : undefined,
          });
        }
        break;

      case 'rotate_key':
      case 'key_cooldown':
        if (typeof event.keyId === 'string' && event.keyId) {
          const cooldownSec = typeof event.cooldownSec === 'number' ? event.cooldownSec : undefined;
          callbacks.onRotateKey(event.keyId, cooldownSec || 60);
        }
        break;

      case 'usage':
      case 'usage_summary':
        if (event.usage && options?.onUsage) {
          options.onUsage(event.usage);
        }
        break;

      case 'agent_status':
        if (typeof event.agent === 'string' && event.agent && options?.onAgentStatus) {
          options.onAgentStatus({
            agent: event.agent,
            status: typeof event.status === 'string' ? event.status : '',
            detail: typeof event.detail === 'string' ? event.detail : undefined,
          });
        }
        break;

      case 'continuation_available': {
        if (Array.isArray(event.remainingTasks) && event.remainingTasks.length > 0) {
          const tasks = event.remainingTasks.filter((t): t is string => typeof t === 'string');
          if (tasks.length > 0) {
            callbacks.onAction(`📋 Remaining tasks: ${tasks.slice(0, 6).join(', ')} — reply "Continue" to finish them.`);
          }
        }
        break;
      }

      case 'rate_limit_wait': {
        const waitSec = typeof event.waitSec === 'number' ? event.waitSec : undefined;
        callbacks.onAction(`Rate limit — waiting ${waitSec !== undefined ? `${String(waitSec)}s` : 'briefly'} before continuing…`);
        break;
      }

      case 'stream_gap': {
        // A12-M1: the server dropped non-terminal events for this
        // subscriber (backpressure) or refused the subscription
        // (subscriber_cap, stream ends with no done). Mark dirty;
        // the snapshot resync after the loop restores
        // preview/files/steps before finalizing.
        streamGapDirty = true;
        const reason = typeof event.reason === 'string' ? event.reason : 'backpressure';
        if (reason === 'subscriber_cap') subscriberCapGap = true;
        callbacks.onStreamGap?.(reason);
        break;
      }

      case 'error': {
        throw buildSseError(event);
      }

      case 'done': {
        sawDone = true;
        // A12-M2: done.fullText is the authoritative final text —
        // cancelled-at-entry and direct paths send it with NO
        // preceding text event, and it was discarded (cancelled
        // turns vanished / settled as success, stale text shown).
        // Pass3 C12-L6: '' is authoritative too (cleared/cancelled
        // turn) — ignoring it left stale partial text on screen.
        if (typeof event.fullText === 'string'
          && event.fullText !== accumulatedText) {
          accumulatedText = event.fullText;
          callbacks.onUpdateText(accumulatedText, latestImageUrl, [...imageUrls]);
        }
        if (event.cancelled === true) callbacks.onCancelled?.();
        const doneKeyId =
          (typeof event.activeKeyId === 'string' && event.activeKeyId) ||
          (typeof event.keyId === 'string' && event.keyId) ||
          undefined;
        if (doneKeyId) {
          setLastSuccessfulKeyId(doneKeyId);
        }
        if (event.cached && options?.onCachedBuild) {
          options.onCachedBuild({
            model: typeof event.model === 'string' ? event.model : undefined,
            cacheHits: typeof event.cacheHits === 'number' ? event.cacheHits : undefined,
          });
        }
        break;
      }
    }
  };

  try {
  for (;;) {
    const { done, value } = await readChunkWithWatchdog();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    // Pass3 C12-M5: cap the unparsed buffer — one malformed/huge
    // event must not grow memory unboundedly on the phone.
    if (buffer.length > 4_000_000) {
      const capErr = new Error('সার্ভারের উত্তর অনেক বড় হয়ে গেছে — আবার যুক্ত হচ্ছি।') as TurnError;
      capErr.isStreamBreak = true;
      throw capErr;
    }
    const parts = buffer.split('\n\n');
    buffer = parts.pop() || '';

    for (const part of parts) {
      // Pass3 C12-L6: multi-line data: events join every data: line
      // (SSE spec) instead of dropping continuations.
      const jsonStr = part.split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.replace(/^data:\s?/, ''))
        .join('\n')
        .trim();
      if (!jsonStr) continue;

      let event: SseEvent | null = null;
      try {
        const parsed: unknown = JSON.parse(jsonStr);
        if (isRecord(parsed)) event = parsed;
      } catch {
        // A12-L2: log only the size — the full payload can be a
        // megabyte text chunk (and key metadata) on a phone console.
        console.warn('Failed to parse SSE event data (payload withheld, bytes):', jsonStr.length);
        continue;
      }
      if (!event) continue;
      processEvent(event);
      // Pass2 B12-L7: events after `done` in the same chunk are not
      // this turn's — stop processing them.
      if (sawDone) break;
    }
    if (sawDone) {
      void Promise.resolve(reader.cancel?.()).catch(() => {});
      break;
    }
  }
  } catch (err) {
    // Pass2 B12-L7: an `error` event (or watchdog/abort) must cancel
    // the reader, not leave the stream dangling.
    void Promise.resolve(reader.cancel?.()).catch(() => {});
    throw err;
  }

  buffer += decoder.decode();
  const tail = buffer.trim();
  if (!sawDone && tail.startsWith('data:')) {
    try {
      const parsed: unknown = JSON.parse(tail.split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.replace(/^data:\s?/, ''))
        .join('\n'));
      if (isRecord(parsed)) {
        processEvent(parsed);
      }
    } catch { /* unparseable tail — still a truncated stream */ }
  }
  // A12-M1: resync dropped state from the turn snapshot. Best-effort:
  // a failed snapshot fetch never fails a turn that already settled.
  const resyncFromSnapshot = async (): Promise<boolean> => {
    if (!sessionId) return false;
    try {
      // Pass2 B12-M8: Stop reaches the resync fetch too.
      const { snapshot } = await fetchTurnStatusDetailed(sessionId, options?.signal);
      if (!snapshot) return false;
      // Pass2 B12-M7 + Pass3 C12-M4: only THIS turn's snapshot may
      // resync this bubble. With no captured/acked turnId the
      // snapshot's identity is unproven — adopt nothing (another
      // tab's newer settled turn used to be adopted wholesale).
      const knownTurnId = streamTurnId ?? options?.expectedTurnId ?? null;
      if (!knownTurnId || snapshot.turnId !== knownTurnId) return false;
      const settled = snapshot.status !== 'running';
      // Adopt final text/preview only from a settled snapshot; a
      // still-running (stale) snapshot must not regress the text.
      // C16-L2: merge snapshot images whenever settled (not only when
      // text changed), capped at the same 12 as the server.
      let imagesChanged = false;
      if (settled) {
        for (const u of snapshot.imageUrls ?? []) {
          if (!imageUrls.includes(u)) { imageUrls.push(u); imagesChanged = true; }
        }
        if (imageUrls.length > 12) imageUrls.splice(0, imageUrls.length - 12);
      }
      if (settled && snapshot.committedText && snapshot.committedText !== accumulatedText) {
        accumulatedText = snapshot.committedText;
        callbacks.onUpdateText(accumulatedText, snapshot.latestImageUrl ?? latestImageUrl, [...imageUrls]);
      } else if (settled && ((snapshot.latestImageUrl && snapshot.latestImageUrl !== latestImageUrl) || imagesChanged)) {
        latestImageUrl = snapshot.latestImageUrl ?? latestImageUrl;
        callbacks.onUpdateText(accumulatedText, latestImageUrl, [...imageUrls]);
      }
      // Pass3 C12-M4: steps/files/key are settled-gated like
      // text/preview — a still-running snapshot must not replay them.
      if (settled) {
        for (const step of snapshot.actionSteps ?? []) callbacks.onActionStep?.(step);
        for (const filePath of snapshot.modifiedFiles ?? []) {
          callbacks.onFileModified?.({ filePath });
        }
        if (snapshot.keyInfo) callbacks.onKeyInfo?.(snapshot.keyInfo);
      }
      if (settled && snapshot.previewUrl) {
        callbacks.onPreviewReady(snapshot.previewUrl, undefined, sessionId);
      }
      if (snapshot.status === 'cancelled') callbacks.onCancelled?.();
      return settled;
    } catch {
      return false;
    }
  };
  if (sawDone && streamGapDirty) {
    await resyncFromSnapshot();
  }
  if (!sawDone) {
    // A12-M1: subscriber-cap refusal ends the stream with no done —
    // if the turn already settled, hydrate from the snapshot and
    // finish cleanly instead of burning the re-attach budget against
    // a full subscriber set. Still running: surface as a stream
    // break so App's re-attach/poll chain owns it.
    if (subscriberCapGap && await resyncFromSnapshot()) return;
    const breakErr = new Error('The reply stream ended before the server finished (no done event) — the reply may be incomplete. Please send the message again.') as TurnError;
    breakErr.isStreamBreak = true;
    throw breakErr;
  }
}

export async function fetchTurnStatus(sessionId: string, signal?: AbortSignal): Promise<TurnStatusSnapshot | null> {
  return (await fetchTurnStatusDetailed(sessionId, signal)).snapshot;
}

/**
 * Status fetch that distinguishes "server reachable, no record" from
 * "server unreachable" (2026-12-10, slice C). `fetchTurnStatus` folds
 * both into `null`, which is fine for one-shot reads — but the silent
 * status poll must tell them apart: an unreachable server (offline,
 * Render waking from sleep) never ends the poll, while a reachable
 * server with no record of an acknowledged turn means the record is
 * gone and the turn can never complete.
 */
export interface TurnStatusFetchResult {
  /** The snapshot, or null when the server has no record for the session. */
  snapshot: TurnStatusSnapshot | null;
  /** False when the request itself failed (offline, proxy down, 5xx).
   * A12-M6: a definitive 401/403/404 is REACHABLE with no snapshot —
   * the silent poll then counts it toward its give-up streak instead
   * of polling a permanent refusal forever. */
  reachable: boolean;
  httpStatus?: number;
}

const TURN_STATUSES = new Set(['running', 'done', 'exhausted', 'error', 'cancelled']);

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((entry): entry is string => typeof entry === 'string');
}

/** R2-P3-S27-L4: narrow a turn-status snapshot field by field
 * instead of casting the whole payload after exists/turnId.
 * Required identity/status/timestamp fields must be well-typed or
 * the snapshot is null; optional fields survive only with the
 * right type (callers dereference teamStatuses/pendingQuestion/
 * actionSteps/file lists directly). */
export function parseTurnStatusSnapshot(value: unknown): TurnStatusSnapshot | null {
  if (!isRecord(value) || value.exists !== true) return null;
  if (typeof value.turnId !== 'string' || !value.turnId) return null;
  if (typeof value.sessionId !== 'string') return null;
  if (typeof value.status !== 'string' || !TURN_STATUSES.has(value.status)) return null;
  if (typeof value.startedAt !== 'number' || !Number.isFinite(value.startedAt)) return null;
  if (typeof value.updatedAt !== 'number' || !Number.isFinite(value.updatedAt)) return null;
  const snapshot: TurnStatusSnapshot = {
    exists: true,
    turnId: value.turnId,
    sessionId: value.sessionId,
    status: value.status as TurnStatusSnapshot['status'],
    startedAt: value.startedAt,
    updatedAt: value.updatedAt,
  };
  if (typeof value.prompt === 'string') snapshot.prompt = value.prompt;
  if (typeof value.mode === 'string') snapshot.mode = value.mode;
  if (typeof value.finishedAt === 'number' && Number.isFinite(value.finishedAt)) snapshot.finishedAt = value.finishedAt;
  if (Array.isArray(value.actionSteps)) snapshot.actionSteps = parseActionSteps(value.actionSteps);
  const activityLogs = asStringArray(value.activityLogs);
  if (activityLogs) snapshot.activityLogs = activityLogs;
  if (typeof value.actionLog === 'string' || value.actionLog === null) snapshot.actionLog = value.actionLog;
  const modifiedFiles = asStringArray(value.modifiedFiles);
  if (modifiedFiles) snapshot.modifiedFiles = modifiedFiles;
  if (typeof value.committedText === 'string') snapshot.committedText = value.committedText;
  // Pass5 M5: snapshot images are live-server input — allowlist
  // both fields (resync/App render them directly).
  const latestImageUrl = allowedChatImageUrl(value.latestImageUrl);
  if (latestImageUrl) snapshot.latestImageUrl = latestImageUrl;
  if (Array.isArray(value.imageUrls)) {
    const urls = value.imageUrls
      .map((u) => allowedChatImageUrl(u))
      .filter((u): u is string => Boolean(u))
      .slice(-12);
    if (urls.length) snapshot.imageUrls = urls;
  }
  if (typeof value.previewUrl === 'string') snapshot.previewUrl = value.previewUrl;
  if (isRecord(value.keyInfo)) {
    const keyInfo: KeyMetadata = {};
    if (typeof value.keyInfo.keyId === 'string') keyInfo.keyId = value.keyInfo.keyId;
    if (typeof value.keyInfo.keyName === 'string') keyInfo.keyName = value.keyInfo.keyName;
    if (typeof value.keyInfo.model === 'string') keyInfo.model = value.keyInfo.model;
    if (typeof value.keyInfo.provider === 'string') keyInfo.provider = value.keyInfo.provider;
    if (typeof value.keyInfo.isCustomKey === 'boolean') keyInfo.isCustomKey = value.keyInfo.isCustomKey;
    // Pass3 C12-L1: an empty key object stamps a blank badge (live
    // arm already drops it — mirror here).
    if ([keyInfo.keyId, keyInfo.keyName, keyInfo.model, keyInfo.provider]
      .some((v) => typeof v === 'string' && v)) snapshot.keyInfo = keyInfo;
  }
  if (Array.isArray(value.teamStatuses)) {
    snapshot.teamStatuses = value.teamStatuses
      .filter(isRecord)
      .filter((row) => typeof row.agent === 'string' && typeof row.status === 'string')
      .map((row) => ({
        agent: row.agent as string,
        status: row.status as string,
        ...(typeof row.detail === 'string' ? { detail: row.detail } : {}),
      }));
  }
  if (value.pendingQuestion === null) {
    snapshot.pendingQuestion = null;
  } else if (isRecord(value.pendingQuestion) && typeof value.pendingQuestion.questionId === 'string'
    && Array.isArray(value.pendingQuestion.questions)) {
    const questions: AskQuestionItem[] = [];
    for (const row of value.pendingQuestion.questions) {
      if (!isRecord(row) || typeof row.question !== 'string') continue;
      const options = asStringArray(row.options);
      if (!options || options.length === 0) continue;
      questions.push({
        question: row.question,
        options,
        ...(typeof row.is_multi_select === 'boolean' ? { is_multi_select: row.is_multi_select } : {}),
      });
    }
    // Pass3 C12-L1: no surviving questions = no modal with nothing
    // to pick.
    if (questions.length > 0) {
      snapshot.pendingQuestion = { questionId: value.pendingQuestion.questionId, questions };
    }
  }
  if ('usage' in value) snapshot.usage = value.usage;
  const doneFiles = asStringArray(value.doneFiles);
  if (doneFiles) snapshot.doneFiles = doneFiles;
  const pendingFiles = asStringArray(value.pendingFiles);
  if (pendingFiles) snapshot.pendingFiles = pendingFiles;
  const failedFiles = asStringArray(value.failedFiles);
  if (failedFiles) snapshot.failedFiles = failedFiles;
  if (typeof value.finalError === 'string') snapshot.finalError = value.finalError;
  if (typeof value.isAuthError === 'boolean') snapshot.isAuthError = value.isAuthError;
  if (typeof value.isExhausted === 'boolean') snapshot.isExhausted = value.isExhausted;
  // Free-tier cap on a settled turn (S4): accept the code under either
  // `freeTierCode` or the refusal body's `code`, plus its messageBn.
  if (isFreeTierCode(value.freeTierCode)) snapshot.freeTierCode = value.freeTierCode;
  else if (isFreeTierCode(value.code)) snapshot.freeTierCode = value.code;
  if (typeof value.messageBn === 'string' && value.messageBn.trim()) snapshot.messageBn = value.messageBn;
  if (isRecord(value.detachedJob)) {
    snapshot.detachedJob = {
      ...(typeof value.detachedJob.turnId === 'string' ? { turnId: value.detachedJob.turnId } : {}),
      ...(typeof value.detachedJob.status === 'string' ? { status: value.detachedJob.status } : {}),
      ...(typeof value.detachedJob.queued === 'boolean' ? { queued: value.detachedJob.queued } : {}),
    };
  }
  return snapshot;
}

export async function fetchTurnStatusDetailed(sessionId: string, signal?: AbortSignal): Promise<TurnStatusFetchResult> {
  if (!sessionId) return { snapshot: null, reachable: false };
  try {
    // Uid recovery (2026-12-14): carry the signed-in token so the
    // server can adopt the owner's chat back when this browser's
    // pairing changed, instead of 403ing the status poll.
    const idToken = await getFreshGoogleIdToken();
    // A12-M7: bounded — a hung status fetch stalled the silent poll
    // inside its await indefinitely.
    const res = await fetchWithHeaderTimeout(`/api/gemini/turns/${encodeURIComponent(sessionId)}`, {
      ...(signal ? { signal } : {}),
      ...(idToken ? { headers: { Authorization: `Bearer ${idToken}` } } : {}),
    }, 20_000);
    if (!res.ok) {
      void res.body?.cancel().catch(() => undefined);
      const definitive = res.status === 401 || res.status === 403 || res.status === 404;
      return { snapshot: null, reachable: definitive, httpStatus: res.status };
    }
    // A 2xx with an empty / non-JSON body (e.g. a proxy wake-up page)
    // is a REACHABLE server with no record — it must count toward the
    // silent poll's missing-record give-up valve, not reset it as
    // "unreachable" (R2-P1-S27-L1). The shape check below maps the
    // unparseable body to { snapshot: null, reachable: true }.
    // Pass2 B12-M8: bounded body read (stalled body hung the poll).
    const data: unknown = await readJsonBounded(res).catch(() => null);
    const snapshot = parseTurnStatusSnapshot(data);
    if (!snapshot) return { snapshot: null, reachable: true };
    return { snapshot, reachable: true };
  } catch {
    return { snapshot: null, reachable: false };
  }
}

export async function attachToRunningTurn(
  sessionId: string,
  callbacks: TurnStreamCallbacks,
  options?: ChatAIOptions,
  initialText = '',
  initialImageUrl?: string,
): Promise<void> {
  // B04-H3: a queued turn answers 202 — poll status until it registers
  // or settles (the server queue deadline settles it eventually), then
  // attach to the stream for replay/live events.
  // Pass3 C12-M2: hard client ceiling (15 min) + hidden-tab backoff —
  // a stuck queue used to poll every 2s forever, keeping Render awake
  // from a forgotten tab and never settling isLoading.
  const queuedDeadline = Date.now() + (options?.queuedWaitMaxMs ?? 15 * 60_000);
  const queuedWaitExpired = (): boolean => Date.now() > queuedDeadline;
  const throwQueuedTimeout = (): never => {
    const err = new Error('কাজটি অনেকক্ষণ সারিতে আটকে আছে — আবার চেষ্টা করুন।') as TurnError;
    err.isStreamBreak = true;
    throw err;
  };
  for (;;) {
    if (queuedWaitExpired()) throwQueuedTimeout();
    const idToken = await getFreshGoogleIdToken();
    // A12-M7: bound time-to-headers (the body watchdog only covers
    // reads once headers arrive).
    const response = await fetchWithHeaderTimeout(`/api/gemini/turns/${encodeURIComponent(sessionId)}/stream`, {
      method: 'GET',
      signal: options?.signal,
      ...(idToken ? { headers: { Authorization: `Bearer ${idToken}` } } : {}),
    }, 60_000);
    if (response.status !== 202) {
      await consumeTurnSseResponse(response, callbacks, sessionId, options, initialText, initialImageUrl);
      return;
    }
    await response.body?.cancel().catch(() => undefined);
    callbacks.onAction('queued — waiting for a free slot…');
    // Poll until no longer queued (registered or settled), then loop
    // to attach. AbortSignal breaks the sleep promptly on Stop.
    for (;;) {
      if (queuedWaitExpired()) throwQueuedTimeout();
      const hidden = typeof document !== 'undefined' && document.hidden;
      await sleepWithSignal(hidden ? 30_000 : 2000, options?.signal);
      // Pass3 C12-M2: Stop reaches the status fetch too (was a 20s wait).
      const snap = await fetchTurnStatus(sessionId, options?.signal).catch(() => null);
      const detached = snap?.detachedJob;
      if (!snap || snap.status !== 'running' || !detached?.queued) break;
    }
  }
}

/** BVF plan §5 step 7 (2026-12-06): delay before the single retry after
 * a proxy 502 on POST /api/gemini/chat. A Render proxy 502 means the
 * upstream instance is unreachable (restarting / crashed) — the app
 * itself never returns 502 on this route (its own catch returns 500
 * JSON), so a short wait + exactly one retry is safe. Override via
 * `options.retry502DelayMs` (tests pass a few ms). */
export const CHAT_502_RETRY_DELAY_MS = 2000;

/** A snapshot is plausibly the turn our just-502'd POST started only if
 * it began moments ago and is still running — an older or settled
 * snapshot belongs to a previous turn and must not swallow this prompt. */
const CHAT_502_SURVIVOR_MAX_AGE_MS = 120_000;

/** Sleep that rejects promptly on abort (Stop / Take over), so the 502
 * retry delay never holds a cancelled turn open. */
function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('The operation was aborted.', 'AbortError'));
    };
    if (signal?.aborted) {
      clearTimeout(timer);
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function chatWithAI(
  messages: ChatMessage[],
  onUpdateText: (text: string, imageUrl?: string) => void,
  onAction: (action: string) => void,
  mode: string = 'coding',
  onRotateKey: (keyId: string, cooldownSec: number) => void,
  onPreviewReady: (url: string, html?: string, sessionId?: string) => void,
  sessionId?: string,
  onKeyInfo?: (keyInfo: KeyMetadata) => void,
  onActionStep?: (step: ActionStep) => void,
  options?: ChatAIOptions,
  onFileModified?: (file: { filePath: string; action?: string }) => void,
  onAskQuestion?: (payload: { questionId: string; questions: AskQuestionItem[] }) => void
): Promise<void> {
  const localKeys = getLocalKeys().filter(k => k.isActive);
  const preferOnlyCustomKeys = getPreferOnlyCustomKeys();
  const stickyKeyId = getLastSuccessfulKeyId();

  // Token-based turn identity (2026-12-06): the chat POST carries the
  // signed-in user's fresh Firebase ID token as Bearer auth, so the
  // server resolves the turn's uid from the verified token instead of
  // relying solely on the pairing-cookie slot. getFreshGoogleIdToken
  // never throws — on any failure (signed out, refresh failed) no
  // header is sent and the server falls back to the pairing-slot
  // identity. The token is never logged and never put in the body.
  const tokenWithUid = await getFreshGoogleIdTokenWithUid();

  const streamCallbacks: TurnStreamCallbacks = {
    onUpdateText,
    onAction,
    onRotateKey,
    onPreviewReady,
    onKeyInfo,
    onActionStep,
    onFileModified,
    onAskQuestion,
    // Pass2 B12-M2: primary-stream cancel/gap verdicts.
    onCancelled: options?.onCancelled,
    onStreamGap: options?.onStreamGap,
  };

  // Pass3 C27-M5 note: each attempt (incl. the 502 retry) re-reads
  // a uid-bound token — never re-present one captured before a
  // possible sign-out/account switch.
  let chatAttempt = 0;
  const postChatTurn = async (): Promise<Response> => {
    chatAttempt += 1;
    const attemptToken = chatAttempt === 1
      ? tokenWithUid
      : await getFreshGoogleIdTokenWithUid();
    const attemptIdToken = attemptToken && (!tokenWithUid || attemptToken.uid === tokenWithUid.uid)
      ? attemptToken.token
      : undefined;
    return fetchWithHeaderTimeout('/api/gemini/chat', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(attemptIdToken ? { Authorization: `Bearer ${attemptIdToken}` } : {}),
    },
    signal: options?.signal,
    body: JSON.stringify({
      // STEP 3 (P0): send only the last N turns — the whole conversation
      // used to go over the wire (and into the model) every turn.
      messages: trimMessagesToWindow(messages),
      mode,
      sessionId,
      // Page origin (e.g. https://website-builder-agent-1vp3.onrender.com) —
      // the server uses it to resolve a bare "open the site" request to the
      // current project's preview URL for the live browser.
      origin: typeof window !== 'undefined' ? window.location.origin : undefined,
      // A12-M8: the pool rides once (server: userKeys || keys).
      userKeys: localKeys,
      preferOnlyCustomKeys,
      // Free-lane opt-in toggle (per user+browser, default off):
      // server re-validates; owner/admin never enter free tier.
      // A27-H1: only read the toggle when a token will actually be
      // sent — a signed-out-intent browser must not act as that uid.
      useFreeLanes: attemptIdToken ? getUseFreeLanes(attemptToken?.uid) : false,
      // Preferred free lane pin (Dashboard click = explicit
      // consent); server validates + steers the free walk.
      preferredFreeLane: attemptIdToken ? getPreferredFreeLane(attemptToken?.uid) : null,
      stickyKeyId,
      selectedModel: options?.selectedModel,
      developerPersona: options?.developerPersona,
      customSystemInstruction: options?.customSystemInstruction,
      outputFormat: options?.outputFormat,
      multiAgent: options?.multiAgent,
      coderEngine: options?.coderEngine,
      imageBase64: options?.imageBase64,
      imageMime: options?.imageMime,
      bypassCache: options?.bypassCache,
      // Live browser tabs (max 4): seed the turn so the agent can drive
      // tabs the user opened in the Browser tab.
      liveTabs: options?.liveTabs,
      activeLiveTabId: options?.activeLiveTabId,
      // Part A: explicit repo-work request from the "Connect repo"
      // button — structured params, never free-text parsing.
      repoWork: options?.repoWork,
    }),
  }, 90_000);
  };

  let response = await postChatTurn();
  if (response.status === 502) {
    // BVF plan §5 step 7: treat a proxy 502 as transient. The POST
    // never reached healthy app code (or the response was lost while
    // the instance restarted), so tell the user a retry is in flight,
    // wait briefly, then check whether the first POST started a turn
    // before the proxy cut it — if so, re-attach to that surviving
    // turn (same refresh-resilient path as a stream break) instead of
    // starting a duplicate; otherwise retry the POST exactly once.
    // A second 502 falls through to consumeTurnSseResponse below,
    // which surfaces the unchanged `Server error 502: …` message —
    // no infinite retry. The `Server error …` format itself is
    // untouched (see consumeTurnSseResponse).
    onAction('server restarting, retrying…');
    // Pass2 B12-L2: cancel the first 502 body before retrying.
    void response.body?.cancel().catch(() => undefined);
    await sleepWithSignal(options?.retry502DelayMs ?? CHAT_502_RETRY_DELAY_MS, options?.signal);
    const sid = sessionId;
    // A12-L3 + Pass2 B12-L2: the survivor must be THIS prompt's turn
    // in BOTH arms — a still-running detached turn for an older
    // prompt must not swallow the new one.
    const lastUserText = [...messages].reverse()
      .find((m) => m.role === 'user')?.parts?.map((part) => part.text).join(' ').trim();
    const isSurvivor = (snap: TurnStatusSnapshot | null): boolean => Boolean(snap
      && snap.status === 'running'
      && (!snap.prompt || !lastUserText || snap.prompt.trim() === lastUserText)
      && Date.now() - snap.startedAt < CHAT_502_SURVIVOR_MAX_AGE_MS);
    const snap = sid ? await fetchTurnStatus(sid) : null;
    if (isSurvivor(snap) && sid) {
      // A27-L5: attach through the shared path so the Authorization
      // header (uid recovery) and header timeout apply here too.
      await attachToRunningTurn(sid, streamCallbacks, options);
      return;
    }
    response = await postChatTurn();
    // A09-M4: retry conflicted with a surviving turn — reattach, don't error.
    if (sid && (response.status === 409 || response.status === 500)) {
      const snap2 = await fetchTurnStatus(sid).catch(() => null);
      if (isSurvivor(snap2)) {
        await response.body?.cancel().catch(() => undefined);
        // Pass2 B12-L2: shared attach path (header timeout + auth),
        // not a raw unbounded fetch.
        await attachToRunningTurn(sid, streamCallbacks, options);
        return;
      }
    }
  }

  if (response.status === 202 && sessionId) {
    // B04-H3: queued behind admission — poll + attach instead of
    // holding the POST open.
    await response.body?.cancel().catch(() => undefined);
    onAction('queued — waiting for a free slot…');
    await attachToRunningTurn(sessionId, streamCallbacks, options);
    return;
  }
  await consumeTurnSseResponse(
    response,
    streamCallbacks,
    sessionId,
    options,
  );
}
