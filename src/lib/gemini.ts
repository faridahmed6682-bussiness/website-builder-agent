import { ActionStep, KeyMetadata } from '../types/secrets';
import { getLocalKeys, getPreferOnlyCustomKeys, getLastSuccessfulKeyId, setLastSuccessfulKeyId } from './secretsManager';
import { getFreshGoogleIdToken } from './useGoogleAuth';
import { DEFAULT_SSE_INACTIVITY_TIMEOUT_MS } from './streamReattach';
import { parseActionSteps } from './db';
import {
  freeTierCapMessage,
  getUseFreeLanes,
  isFreeTierCode,
  parseFreeTierErrorFields,
  type FreeTierCode,
} from './freeTier';
import { getFirebaseAuth } from './firebaseClient';

export type { KeyMetadata };

/** A chat message sent to /api/gemini/chat — `role` is what this file reads;
 * callers pass their own richer message shapes; extra fields pass through
 * to the server unchanged. (Kept index-signature-free on purpose: interfaces
 * without an index signature are not assignable to one that has it.) */
export interface ChatMessage {
  role?: string;
  /** Display image for the bubble (uploaded data-URL or generated
   * path). Stripped from the send copy when it is a data-URL — see
   * trimMessagesToWindow. */
  imageUrl?: string;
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

export function trimMessagesToWindow(messages: ChatMessage[], windowTurns: number = CHAT_SEND_WINDOW_TURNS): ChatMessage[] {
  const list = Array.isArray(messages) ? messages : [];
  const starts: number[] = [];
  for (let i = 0; i < list.length; i++) {
    if (list[i]?.role === 'user') starts.push(i);
  }
  const windowed = starts.length <= windowTurns
    ? list
    : list.slice(starts[starts.length - windowTurns]);
  // Send copy only: never mutate the caller's messages (display and
  // IndexedDB persistence keep the real data-URL).
  return windowed.map(stripDataUrlImageForSend);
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
}

export interface TurnStreamCallbacks {
  onUpdateText: (text: string, imageUrl?: string) => void;
  onAction: (action: string) => void;
  onRotateKey: (keyId: string, cooldownSec: number) => void;
  onPreviewReady: (url: string, html?: string, sessionId?: string) => void;
  onKeyInfo?: (keyInfo: KeyMetadata) => void;
  onActionStep?: (step: ActionStep) => void;
  onFileModified?: (file: { filePath: string; action?: string }) => void;
  onAskQuestion?: (payload: { questionId: string; questions: AskQuestionItem[] }) => void;
}

/** A turn error, tagged for App's display classification. A free-tier
    refusal (slice S4) carries `freeTierCode` and its message is the
    Bengali cap text — App must not treat it as a rate-limit/auth
    failure (no cooldown, no secrets modal, no red error bubble). */
export type TurnError = Error & {
  isAuthError?: boolean;
  isExhausted?: boolean;
  freeTierCode?: FreeTierCode;
};

function buildSseError(event: SseEvent): TurnError {
  // Free-tier cap (S4): { code: 'FREE_TIER_*', messageBn } — the
  // Bengali message is the reply text, whatever `error` also says.
  const freeTier = parseFreeTierErrorFields(event);
  if (freeTier) {
    const capErr = new Error(freeTierCapMessage(freeTier.code, freeTier.messageBn)) as TurnError;
    capErr.freeTierCode = freeTier.code;
    return capErr;
  }
  const message = typeof event.error === 'string' && event.error ? event.error : 'Server processing error';
  const serverErr = new Error(message) as TurnError;
  serverErr.isAuthError = Boolean(event.isAuthError);
  serverErr.isExhausted = Boolean(event.isExhausted);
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
    let errorMsg = `Server error ${String(response.status)}: ${response.statusText}`;
    let isAuthError = false;
    let isExhausted = false;
    let freeTierCode: FreeTierCode | undefined;
    try {
      const errJson: unknown = await response.json();
      // Free-tier cap (S4): HTTP 429 { code: 'FREE_TIER_*', messageBn }
      // must surface as the Bengali cap message, never as a raw
      // "Server error 429" (which App would also misread as a
      // provider rate limit and answer with a cooldown).
      const freeTier = parseFreeTierErrorFields(errJson);
      if (freeTier) {
        errorMsg = freeTierCapMessage(freeTier.code, freeTier.messageBn);
        freeTierCode = freeTier.code;
      } else if (isRecord(errJson) && typeof errJson.error === 'string' && errJson.error) {
        errorMsg = errJson.error;
        isAuthError = Boolean(errJson.isAuthError);
        isExhausted = Boolean(errJson.isExhausted);
      }
    } catch {
      // Non-JSON error body — keep the default server-error message.
    }
    const err = new Error(errorMsg) as TurnError;
    err.isAuthError = isAuthError;
    err.isExhausted = isExhausted;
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
  let latestImageUrl: string | undefined = initialImageUrl;
  let sawDone = false;

  const readChunkWithWatchdog = (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    if (inactivityMs <= 0) {
      return reader.read();
    }
    return new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        options?.signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new DOMException('The operation was aborted.', 'AbortError'));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        void reader.cancel().catch(() => {});
        reject(
          new Error(
            `The reply stream stalled after ${String(Math.round(inactivityMs / 1000))}s with no data (reply stream ended) — re-attaching.`,
          ),
        );
      }, inactivityMs);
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
        callbacks.onUpdateText(accumulatedText, latestImageUrl);
        break;

      case 'image':
        if (typeof event.imageUrl === 'string') latestImageUrl = event.imageUrl;
        callbacks.onUpdateText(accumulatedText, latestImageUrl);
        break;

      case 'action':
        if (typeof event.action === 'string' && event.action) {
          callbacks.onAction(event.action);
        }
        break;

      case 'action_step':
        if (event.step && callbacks.onActionStep) {
          const step = event.step as ActionStep & { detail?: string };
          callbacks.onActionStep({
            ...step,
            details: step.details || step.detail,
            output: typeof step.output === 'string' ? step.output : undefined,
          });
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
          callbacks.onAskQuestion({
            questionId: event.questionId,
            questions: event.questions as AskQuestionItem[],
          });
        }
        break;

      case 'key_info':
        if (event.keyInfo && callbacks.onKeyInfo) {
          callbacks.onKeyInfo(event.keyInfo as KeyMetadata);
        }
        break;

      case 'key_active':
        if (callbacks.onKeyInfo) {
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
          callbacks.onAction(`📋 Remaining tasks: ${event.remainingTasks.slice(0, 6).map(String).join(', ')} — reply "Continue" to finish them.`);
        }
        break;
      }

      case 'rate_limit_wait': {
        const waitSec = typeof event.waitSec === 'number' ? event.waitSec : undefined;
        callbacks.onAction(`Rate limit — waiting ${waitSec !== undefined ? `${String(waitSec)}s` : 'briefly'} before continuing…`);
        break;
      }

      case 'error': {
        throw buildSseError(event);
      }

      case 'done': {
        sawDone = true;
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

  for (;;) {
    const { done, value } = await readChunkWithWatchdog();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split('\n\n');
    buffer = parts.pop() || '';

    for (const part of parts) {
      const line = part.trim();
      if (!line.startsWith('data:')) continue;
      const jsonStr = line.replace(/^data:\s*/, '');
      if (!jsonStr) continue;

      let event: SseEvent | null = null;
      try {
        const parsed: unknown = JSON.parse(jsonStr);
        if (isRecord(parsed)) event = parsed;
      } catch (parseErr) {
        console.warn('Failed to parse SSE event data:', jsonStr, parseErr);
        continue;
      }
      if (!event) continue;
      processEvent(event);
    }
  }

  buffer += decoder.decode();
  const tail = buffer.trim();
  if (tail.startsWith('data:')) {
    try {
      const parsed: unknown = JSON.parse(tail.replace(/^data:\s*/, ''));
      if (isRecord(parsed)) {
        processEvent(parsed);
      }
    } catch { /* unparseable tail — still a truncated stream */ }
  }
  if (!sawDone) {
    throw new Error('The reply stream ended before the server finished (no done event) — the reply may be incomplete. Please send the message again.');
  }
}

export async function fetchTurnStatus(sessionId: string): Promise<TurnStatusSnapshot | null> {
  return (await fetchTurnStatusDetailed(sessionId)).snapshot;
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
  /** False when the request itself failed (offline, proxy down, non-2xx). */
  reachable: boolean;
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
  if (typeof value.latestImageUrl === 'string') snapshot.latestImageUrl = value.latestImageUrl;
  if (typeof value.previewUrl === 'string') snapshot.previewUrl = value.previewUrl;
  if (isRecord(value.keyInfo)) {
    const keyInfo: KeyMetadata = {};
    if (typeof value.keyInfo.keyId === 'string') keyInfo.keyId = value.keyInfo.keyId;
    if (typeof value.keyInfo.keyName === 'string') keyInfo.keyName = value.keyInfo.keyName;
    if (typeof value.keyInfo.model === 'string') keyInfo.model = value.keyInfo.model;
    if (typeof value.keyInfo.provider === 'string') keyInfo.provider = value.keyInfo.provider;
    if (typeof value.keyInfo.isCustomKey === 'boolean') keyInfo.isCustomKey = value.keyInfo.isCustomKey;
    snapshot.keyInfo = keyInfo;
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
      if (!options) continue;
      questions.push({
        question: row.question,
        options,
        ...(typeof row.is_multi_select === 'boolean' ? { is_multi_select: row.is_multi_select } : {}),
      });
    }
    snapshot.pendingQuestion = { questionId: value.pendingQuestion.questionId, questions };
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
  return snapshot;
}

export async function fetchTurnStatusDetailed(sessionId: string): Promise<TurnStatusFetchResult> {
  if (!sessionId) return { snapshot: null, reachable: false };
  try {
    // Uid recovery (2026-12-14): carry the signed-in token so the
    // server can adopt the owner's chat back when this browser's
    // pairing changed, instead of 403ing the status poll.
    const idToken = await getFreshGoogleIdToken();
    const res = await fetch(`/api/gemini/turns/${encodeURIComponent(sessionId)}`, {
      signal: AbortSignal.timeout(30_000),
      ...(idToken ? { headers: { Authorization: `Bearer ${idToken}` } } : {}),
    });
    // A09-M3: 404/403 JSON = reachable, no record (counts to give-up);
    // 5xx/network = unreachable.
    if (res.status === 404 || res.status === 403) return { snapshot: null, reachable: true };
    if (!res.ok) return { snapshot: null, reachable: false };
    // A 2xx with an empty / non-JSON body (e.g. a proxy wake-up page)
    // is a REACHABLE server with no record — it must count toward the
    // silent poll's missing-record give-up valve, not reset it as
    // "unreachable" (R2-P1-S27-L1). The shape check below maps the
    // unparseable body to { snapshot: null, reachable: true }.
    const data: unknown = await res.json().catch(() => null);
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
  const idToken = await getFreshGoogleIdToken();
  const response = await fetch(`/api/gemini/turns/${encodeURIComponent(sessionId)}/stream`, {
    method: 'GET',
    signal: options?.signal,
    ...(idToken ? { headers: { Authorization: `Bearer ${idToken}` } } : {}),
  });
  await consumeTurnSseResponse(response, callbacks, sessionId, options, initialText, initialImageUrl);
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
  const idToken = await getFreshGoogleIdToken();

  const streamCallbacks: TurnStreamCallbacks = {
    onUpdateText,
    onAction,
    onRotateKey,
    onPreviewReady,
    onKeyInfo,
    onActionStep,
    onFileModified,
    onAskQuestion,
  };

  const postChatTurn = (): Promise<Response> => fetch('/api/gemini/chat', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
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
      userKeys: localKeys,
      keys: localKeys,
      preferOnlyCustomKeys,
      // Free-lane opt-in toggle (per user+browser, default off):
      // server re-validates; owner/admin never enter free tier.
      useFreeLanes: getUseFreeLanes(getFirebaseAuth()?.currentUser?.uid),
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
  });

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
    await sleepWithSignal(options?.retry502DelayMs ?? CHAT_502_RETRY_DELAY_MS, options?.signal);
    const sid = sessionId;
    const snap = sid ? await fetchTurnStatus(sid) : null;
    const survivor = snap
      && snap.status === 'running'
      && Date.now() - snap.startedAt < CHAT_502_SURVIVOR_MAX_AGE_MS;
    if (survivor && sid) {
      const streamRes = await fetch(`/api/gemini/turns/${encodeURIComponent(sid)}/stream`, {
        method: 'GET',
        signal: options?.signal,
        ...(idToken ? { headers: { Authorization: `Bearer ${idToken}` } } : {}),
      });
      await consumeTurnSseResponse(streamRes, streamCallbacks, sid, options);
      return;
    }
    response = await postChatTurn();
    // A09-M4: retry conflicted with a surviving turn — reattach, don't error.
    if (sid && (response.status === 409 || response.status === 500)) {
      const snap2 = await fetchTurnStatus(sid).catch(() => null);
      if (snap2 && snap2.status === 'running') {
        await response.body?.cancel().catch(() => undefined);
        const streamRes = await fetch(`/api/gemini/turns/${encodeURIComponent(sid)}/stream`, {
          method: 'GET',
          signal: options?.signal,
          ...(idToken ? { headers: { Authorization: `Bearer ${idToken}` } } : {}),
        });
        await consumeTurnSseResponse(streamRes, streamCallbacks, sid, options);
        return;
      }
    }
  }

  await consumeTurnSseResponse(
    response,
    streamCallbacks,
    sessionId,
    options,
  );
}
