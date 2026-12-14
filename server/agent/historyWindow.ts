// History window + rolling summary (Step 3, P0 audit fix).
//
// AUDIT FINDING: no history trimming or rolling summary anywhere. The client
// sent the entire conversation every turn and the server prepended the full
// stored session, so input tokens grew LINEARLY with session length on
// every round. Stored history was capped only at 500 messages (a file-size
// cap, not a token cap).
//
// FIX: the model sees at most the last N turns (HISTORY_WINDOW_TURNS,
// default 12) plus a short rolling summary (~200-300 tokens) of the older
// turns that fell out of the window. The summary is written by the CHEAP
// model (cheapChain — never Hydrogen, never a hardcoded model ID) and stored
// per session in data/chats/<session>.json, refreshed incrementally: each
// turn only the newly-dropped turns + the previous summary are fed to the
// summarizer, so the summary call itself stays small.
//
// WHERE IT APPLIES (server is authoritative — every model feed goes through
// handleOrchestratedChat):
//   - Gemini loop: windowed in the handler, hard-capped again inside
//     prepareGeminiHistoryAndLastMessage (websiteDeployer.ts).
//   - OpenAI-compatible loop (OpenRouter / Groq): windowed in the handler,
//     hard-capped again inside convertToOpenAIMessages (apiOrchestrator.ts).
//   - Client send path: src/lib/gemini.ts sends only the last N turns.
// A "turn" is one user message plus the model messages that follow it, so
// the window is always turn-aligned (never cuts a user message off from its
// reply). The stored history on disk is NOT trimmed — reopening a chat still
// shows the full conversation; only what the model sees is capped.
//
// L96 — TWO SUMMARIES, ONE CANONICAL: this module's StoredChat.summary is
// the canonical prompt-visible rolling summary (fed to the model as the
// summary turn — see ensureRollingSummary + summaryTurn, used by
// handleOrchestratedChat). perChatMemory's PerChatMemory.summary is the
// per-chat memory block's summary line; it REUSES this summary whenever
// it already covers the same turns (perChatMemory.refreshSummary) instead
// of rewriting the same turns into a second text. The two must never be
// maintained as independent rewrites of the same turns — that is how they
// drifted and duplicated context.
import { chatOnce, cheapChain } from './llmClient.ts';
import { loadChat, updateChatSummary } from './memory.ts';
import { addLlmStep, costTierOfModel, estimateTokens, type TurnUsage } from './usage.ts';

/**
 * Turns of history sent to the model per turn. Env-overridable
 * (HISTORY_WINDOW_TURNS), following the TOOL_RESULT_MAX_CHARS pattern.
 * Default 12 turns (~24 messages). Clamped to 1..50.
 */
export function historyWindowTurns(): number {
  const n = Number(process.env.HISTORY_WINDOW_TURNS || 12);
  if (!Number.isFinite(n)) return 12;
  return Math.min(Math.max(Math.floor(n), 1), 50);
}

export type HistoryRole = 'user' | 'model';

/** A history message in any of the shapes this module accepts
 * ({parts:[{text}]}, {content}, or {text}); fields are `unknown` and
 * narrowed at each use (same pattern as GeminiHistoryMessageInput). */
export interface HistoryMessageInput {
  role?: unknown;
  parts?: unknown;
  content?: unknown;
  text?: unknown;
}

/** A history item is usable when it is a non-null object. */
function isHistoryMessage(value: unknown): value is HistoryMessageInput {
  return typeof value === 'object' && value !== null;
}

export function historyRoleOf(m: unknown): HistoryRole {
  const msg: HistoryMessageInput = isHistoryMessage(m) ? m : {};
  return msg.role === 'model' || msg.role === 'assistant' ? 'model' : 'user';
}

/** Extract the text of one history message, whatever shape it is in
 * ({parts:[{text}]}, {content}, or {text}). */
export function historyTextOf(m: unknown): string {
  if (!isHistoryMessage(m)) return '';
  if (Array.isArray(m.parts)) {
    // Array.isArray narrows `unknown` to `any[]`; re-bind as `unknown[]`
    // so every element below is `unknown` and must be narrowed before use.
    const parts: unknown[] = m.parts;
    return parts
      .map((p: unknown): string => {
        if (typeof p === 'string') return p;
        if (isHistoryMessage(p) && typeof p.text === 'string') return p.text;
        return '';
      })
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  if (typeof m.content === 'string') return m.content.trim();
  if (typeof m.text === 'string') return m.text.trim();
  return '';
}

/**
 * Split a message list into the last N turns (recent) and everything older
 * (dropped). Turn-aligned: a turn starts at each user message; model
 * messages attach to the preceding user turn. Pure + synchronous, so the
 * sanitizers can use it as a hard cap without a model call.
 */
export function splitHistoryWindow<T>(
  messages: T[],
  roleOf: (m: T) => HistoryRole = historyRoleOf
): { recent: T[]; dropped: T[] } {
  const list = Array.isArray(messages) ? messages : [];
  const windowTurns = historyWindowTurns();
  const starts: number[] = [];
  for (let i = 0; i < list.length; i++) {
    if (roleOf(list[i]) === 'user') starts.push(i);
  }
  if (starts.length <= windowTurns) return { recent: list, dropped: [] };
  const cut = starts[starts.length - windowTurns];
  return { recent: list.slice(cut), dropped: list.slice(0, cut) };
}

/** The text block prepended (as a user turn) when a summary exists. */
export function formatSummaryBlock(summary: string): string {
  // R2-P3-S17-L7 defence in depth: a corrupt non-string summary must
  // never throw here (see ensureRollingSummary's type guards).
  const text = typeof summary === 'string' ? summary : '';
  return `[CONVERSATION SUMMARY — condensed from earlier turns no longer shown in full. Use it for context (what was built, decisions made, pending items); do not repeat it back verbatim.\n${text.trim()}]`;
}

/** A summary as a single user turn, in the shape both loops accept. */
export function summaryTurn(summary: string): { role: 'user'; parts: { text: string }[] } {
  return { role: 'user', parts: [{ text: formatSummaryBlock(summary) }] };
}

const SUMMARY_SYSTEM =
  'You condense a long website-building chat into a short rolling summary, about 200-300 tokens. ' +
  'Keep only what the agent needs to continue: what was built (files, features), key decisions and ' +
  'user preferences, and pending/open items. Drop greetings, small talk and repeated detail. ' +
  'Plain text, short bullet lines, no preamble.';

/** Bound the summarizer's input: keep the head + tail of very long dropped text. */
function capDroppedText(text: string): string {
  const MAX = 12000;
  if (text.length <= MAX) return text;
  const half = MAX / 2;
  return (
    text.slice(0, half) +
    '\n\n[... middle of older turns omitted for length ...]\n\n' +
    text.slice(-half)
  );
}

/** R2-P2-S17-L4: a summarizer may report the model + provider usage
 * it spent, so the call is recorded in the turn's usage ledger like
 * every other model call (planner/reviewer/coder/vision). A plain
 * string return (tests, custom summarizers) is recorded as a
 * labelled estimate instead. */
export interface SummarizerResult {
  text: string;
  model?: string;
  usage?: { promptTokens: number; completionTokens: number; cachedTokens?: number };
}

export type Summarizer = (opts: {
  system: string;
  user: string;
  maxTokens: number;
  ownerKey?: string;
  googleSub?: string | null;
}) => Promise<string | SummarizerResult>;

/** Default summarizer: one cheap-model call (cheapChain — never Hydrogen). */
async function defaultSummarizer(opts: {
  system: string;
  user: string;
  maxTokens: number;
  ownerKey?: string;
  googleSub?: string | null;
}): Promise<SummarizerResult> {
  const { text, model, usage } = await chatOnce({
    // C03-H4: scoped to the turn owner (ALS fills gaps); never internal.
    ownerKey: opts.ownerKey,
    googleSub: opts.googleSub ?? undefined,
    system: opts.system,
    user: opts.user,
    chain: cheapChain(),
    maxTokens: opts.maxTokens,
    timeoutMs: 60000,
  });
  return {
    text,
    model,
    ...(usage
      ? { usage: { promptTokens: usage.prompt_tokens, completionTokens: usage.completion_tokens, cachedTokens: usage.cached_tokens } }
      : {}),
  };
}

/**
 * Fold dropped turns into the rolling summary. Fail-soft: on any error
 * (e.g. no keys / cheap model unavailable) returns '' and the caller just
 * proceeds with the window alone — a missing summary never blocks a turn.
 */
export async function buildRollingSummary(
  previousSummary: string,
  droppedTurns: HistoryMessageInput[],
  summarizer: Summarizer = defaultSummarizer,
  // R2-P2-S17-L4: receives the summarizer step (provider usage or a
  // labelled estimate, including a failed attempt's prompt estimate)
  // so the caller can record it in the turn ledger.
  onStep?: (step: { model?: string; promptTokens: number; completionTokens: number; cachedTokens?: number; estimated: boolean; failed?: boolean }) => void,
  identity?: { ownerKey?: string; googleSub?: string | null }
): Promise<string> {
  const droppedText = droppedTurns
    .map((m) => `${historyRoleOf(m) === 'model' ? 'Assistant' : 'User'}: ${historyTextOf(m)}`)
    .join('\n')
    .trim();
  if (!droppedText && !previousSummary) return '';
  const user = [
    previousSummary
      ? `PREVIOUS SUMMARY (already condensed — keep its key points):\n${previousSummary}`
      : '',
    droppedText ? `OLDER TURNS TO FOLD IN (oldest first):\n${capDroppedText(droppedText)}` : '',
    'Write the updated rolling summary (about 200-300 tokens).',
  ]
    .filter(Boolean)
    .join('\n\n');
  try {
    const result = await summarizer({ system: SUMMARY_SYSTEM, user, maxTokens: 400, ownerKey: identity?.ownerKey, googleSub: identity?.googleSub });
    const out = (typeof result === 'string' ? result : result.text).trim();
    if (onStep) {
      const reported = typeof result === 'string' ? undefined : result.usage;
      onStep({
        model: typeof result === 'string' ? undefined : result.model,
        promptTokens: reported?.promptTokens ?? estimateTokens(SUMMARY_SYSTEM + user),
        completionTokens: reported?.completionTokens ?? estimateTokens(out),
        cachedTokens: reported?.cachedTokens,
        estimated: !reported,
      });
    }
    return out.slice(0, 2000); // hard cap ~500 tokens
  } catch (err: unknown) {
    // A failed attempt may still have burned quota — record its
    // estimated prompt cost, labelled, instead of hiding it.
    onStep?.({
      promptTokens: estimateTokens(SUMMARY_SYSTEM + user),
      completionTokens: 0,
      estimated: true,
      failed: true,
    });
    console.warn(
      '[history] Rolling summary failed (cheap model unavailable) — continuing with the window only:',
      err instanceof Error ? err.message || err : err
    );
    return '';
  }
}

export interface RollingSummaryState {
  /** Current rolling summary text ('' when no turns have dropped yet). */
  summary: string;
  /** Stored messages covered by the summary (count from the start of the stored array). */
  summaryUpTo: number;
  /** True when the stored session has turns beyond the current window. */
  coversBeyondWindow: boolean;
  /** True when this call wrote a refreshed summary. */
  refreshed: boolean;
}

/**
 * Refresh the session's rolling summary from the SERVER-stored history
 * (the canonical full history — saveChatTurn persists every turn) and
 * return it. Only newly-dropped turns are summarized each time, so the
 * summary call stays small. `summaryUpTo` is counted against the stored
 * array; the 500-message cap and the byte-budget trim both shift it
 * down by their drop counts (R2-P2-S17-M1), so newly-dropped turns
 * always exceed it and keep being folded in.
 */
/** R2-P2-S17-L4: failure backoff — a persistently failing/hanging
 * cheap chain used to be retried (blocking, up to its 60 s timeout)
 * inside every turn's pre-loop batch. Remember the last failure per
 * session and skip the retry for a few minutes; the window alone
 * serves meanwhile (fail-soft as before). */
const SUMMARY_FAILURE_BACKOFF_MS = 5 * 60 * 1000;
const summaryFailures = new Map<string, { upTo: number; failedAt: number }>();

export async function ensureRollingSummary(
  sessionId: string | undefined,
  summarizer?: Summarizer,
  // R2-P2-S17-L4: the turn's usage ledger — the summary model call
  // is recorded there instead of being invisible in usage accounting.
  usageLedger?: TurnUsage,
  identity?: { ownerKey?: string; googleSub?: string | null }
): Promise<RollingSummaryState> {
  const empty: RollingSummaryState = {
    summary: '',
    summaryUpTo: 0,
    coversBeyondWindow: false,
    refreshed: false,
  };
  if (!sessionId) return empty;
  let stored = null;
  try {
    stored = await loadChat(sessionId);
  } catch {
    return empty;
  }
  // R2-P3-S17-L7: loadChat returns unvalidated disk JSON — type-guard
  // every field this function trusts. A non-string summary used to be
  // handed to summaryTurn (summary.trim() throws inside the turn), a
  // string/object summaryUpTo froze refresh forever, and a non-array
  // messages slipped past the length check. Corrupt values degrade to
  // window-only / fresh-summary, per the fail-soft contract.
  if (!stored || !Array.isArray(stored.messages) || stored.messages.length === 0) return empty;
  const { dropped } = splitHistoryWindow(stored.messages);
  const prevSummary = typeof stored.summary === 'string' ? stored.summary : '';
  const prevUpTo = typeof stored.summaryUpTo === 'number'
    && Number.isFinite(stored.summaryUpTo) && stored.summaryUpTo > 0
    ? Math.floor(stored.summaryUpTo)
    : 0;
  let summary = prevSummary;
  let summaryUpTo = prevUpTo;
  let refreshed = false;
  if (dropped.length > prevUpTo) {
    const lastFailure = summaryFailures.get(sessionId);
    const inBackoff = lastFailure !== undefined
      && Date.now() - lastFailure.failedAt < SUMMARY_FAILURE_BACKOFF_MS;
    if (!inBackoff) {
      const newlyDropped = dropped.slice(prevUpTo);
      const next = await buildRollingSummary(prevSummary, newlyDropped, summarizer, (step) => {
        if (!usageLedger) return;
        addLlmStep(usageLedger, {
          kind: 'llm',
          agent: 'main',
          model: step.model,
          tier: costTierOfModel(step.model ?? ''),
          promptTokens: step.promptTokens,
          completionTokens: step.completionTokens,
          cachedTokens: step.cachedTokens,
          estimated: step.estimated,
          note: step.failed ? 'rolling summary (failed attempt)' : 'rolling summary',
        });
      }, identity);
      if (next) {
        summaryFailures.delete(sessionId);
        summary = next;
        summaryUpTo = dropped.length;
        refreshed = true;
        await updateChatSummary(sessionId, summary, summaryUpTo).catch((e: unknown) => { console.error('[history] Failed to persist rolling summary:', e); });
      } else {
        if (summaryFailures.size >= 500 && !summaryFailures.has(sessionId)) {
          const oldest = summaryFailures.keys().next().value;
          if (oldest !== undefined) summaryFailures.delete(oldest);
        }
        summaryFailures.set(sessionId, { upTo: prevUpTo, failedAt: Date.now() });
      }
    }
  }
  return { summary, summaryUpTo, coversBeyondWindow: dropped.length > 0, refreshed };
}
