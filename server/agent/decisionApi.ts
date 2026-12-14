// Gemini Decisions API — gemini-decision-1 (NOT a text-generation model).
//
// A separate endpoint from generateContent: POST
// https://generativelanguage.googleapis.com/v1beta/decisions, authenticated
// with an x-goog-api-key header. One request carries a shared input + up to
// 1,000 typed questions (noul / choice / score); the response returns a
// probability + confidence per question and 0 output tokens (the model
// scores a fixed set of options in one forward pass instead of decoding
// text). Free tier (user's own AI Studio rate-limits table, his account,
// no billing, 2026-12-03): 200 RPM / 50,000 TPM / 10,000 RPD — and
// completely unused on his account, which confirms using it for the
// classifier/routing fast path (Google launch blog, 11 Nov 2026, lists
// the same numbers).
//
// Decision 1 must NEVER go into any text/coding/chat chain — it has no
// generateContent method and answers no open question. It is used only
// through decideWithGemini() below, for closed-set decisions (currently
// one: the intent gate's chat-vs-build classification in intentGate.ts).
// Any HTTP error / timeout / malformed response throws a DecisionError;
// a key-pool read failure throws a DecisionError too, carrying
// code KEY_POOL_READ_FAILED (R2P1 L2) — so a caller catching only
// DecisionError can still tell "Decision 1 unavailable, fall back"
// from "your key pool could not be read, surface it honestly".
// Callers that have a fallback (the intent gate) treat that as "Decision 1
// unavailable" and run the old path unchanged.
//
// Request shape (REST, verified against Google's docs via the launch
// coverage, 2026-12-03):
//   { "model": "gemini-decision-1", "input": "<shared text>",
//     "questions": { "<key>": { "type": "noul"|"choice"|"score",
//       "instructions": "<full question — keys are never seen by the model>",
//       "criteria": { "<option>": "<description>", ... }   // choice: 2-255
//                  | [ "<level lowest first>", ... ]      // score: 2-255
//                  | { "true_description", "false_description" } } }  // noul, optional
// Response shape:
//   { "answers": { "<key>": { "type", "noul"?, "choice"?,
//       "probabilities"?, "score"?, "legend"?, "confidence" } },
//     "usage": { "total_input_tokens", "total_output_tokens": 0, ... } }
//
// Keys come from the SAME pool as the chat chain — readGeminiKeysFromStores
// (env lists, dashboard pool, synced secrets pool) — no new key store.
// At most 2 keys per call: a key-specific failure (401/403/429/5xx/
// timeout/network) rotates to the second key; a 404 or malformed
// response throws at once. A 429 rotates ONCE because Gemini quotas
// are per-project — the second key may sit in a different project
// with its own budget (R2P2 S04 L5: header aligned with the code).
// Failures are recorded via recordModelFailure, and decideWithGemini
// honours that record: while the model is parked/cooling down it
// throws immediately so the caller falls back, instead of paying
// for doomed attempts against a wall already hit.
import { readGeminiKeyDescriptorsFromStores, recordModelFailure, recordModelSuccess, isModelParkedOrCoolingDown, servingKeyNamespace, type ProviderKeyDescriptor } from './modelChain.ts';
import { getKeyState, getKeyLease, isProjectOverDailyBudget, reserveDailyUse, refundDailyUse, recordKeySuccess, recordKeyFailure } from './keyState.ts';
import { readCappedBodyTextOrThrow } from './cappedBody.ts';
import { isKeyPoolReadFailed, KEY_POOL_READ_FAILED_CODE } from './userKeyPools.ts';
import { currentTurnIdentity } from './turnIdentity.ts';

export const DECISION_MODEL_ID = 'gemini-decision-1';
export const DECISIONS_ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/decisions';
export const DECISION_MAX_QUESTIONS = 1000;
/** Decision 1 answers in ~150-250 ms; 3 s is a generous ceiling — past
 * it the caller falls back instead of stalling the turn. */
export const DECISION_DEFAULT_TIMEOUT_MS = 3000;

export type DecisionQuestionType = 'noul' | 'choice' | 'score';

/** One typed question. `criteria` shape depends on `type`:
 *  - choice: map of option id -> description (2-255 options, required).
 *  - score: ordered levels, lowest first (2-255, required).
 *  - noul: optional { true_description, false_description }. */
export interface DecisionQuestion {
  type: DecisionQuestionType;
  instructions: string;
  criteria?: Record<string, string> | string[] | { true_description?: string; false_description?: string };
}

/** One answer. `confidence` is the estimated chance the top answer is
 * right (top outcome's probability; max(noul, 1 - noul) for noul). */
export interface DecisionAnswer {
  type: DecisionQuestionType;
  noul?: number;
  choice?: string;
  score?: number;
  probabilities?: Record<string, number>;
  legend?: Record<string, string>;
  confidence: number;
}

export interface DecisionResult {
  answers: Record<string, DecisionAnswer>;
  totalInputTokens?: number;
}

/** Typed failure from the Decisions API: no key, HTTP error, timeout, or
 * malformed response. `status` is the HTTP status when one was received.
 * `code` carries KEY_POOL_READ_FAILED when the Gemini key pool itself
 * could not be read (R2P1 L2) — distinct from "Decision 1 unavailable". */
export class DecisionError extends Error {
  readonly status?: number;
  readonly code?: string;
  constructor(message: string, status?: number, code?: string) {
    super(message);
    this.name = 'DecisionError';
    this.status = status;
    this.code = code;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

/** Client-side validation of the questions map: a malformed request
 * fails here, before any network call. */
function validateQuestions(questions: Record<string, DecisionQuestion>): void {
  const keys = Object.keys(questions);
  if (!keys.length) throw new DecisionError('decideWithGemini: at least one question is required');
  if (keys.length > DECISION_MAX_QUESTIONS) {
    throw new DecisionError(`decideWithGemini: at most ${String(DECISION_MAX_QUESTIONS)} questions per request`);
  }
  for (const key of keys) {
    const q = questions[key];
    if (typeof q.instructions !== 'string' || !q.instructions.trim()) {
      throw new DecisionError(`decideWithGemini: question "${key}" needs non-empty instructions`);
    }
    if (q.type !== 'noul' && q.type !== 'choice' && q.type !== 'score') {
      throw new DecisionError(`decideWithGemini: question "${key}" has unknown type "${String(q.type)}"`);
    }
    if (q.type === 'choice') {
      const c = q.criteria;
      const n = isRecord(c) && !Array.isArray(c) ? Object.keys(c).length : 0;
      if (n < 2 || n > 255) {
        throw new DecisionError(`decideWithGemini: choice question "${key}" needs 2-255 criteria options`);
      }
      // S04 L4: option VALUES must be non-empty strings too — a count
      // check alone let e.g. { a: '', b: 0 } reach the network, come
      // back 400, and (per the no-rotation rule) throw on the first key.
      for (const [opt, desc] of Object.entries(c as Record<string, unknown>)) {
        if (typeof desc !== 'string' || !desc.trim()) {
          throw new DecisionError(`decideWithGemini: choice question "${key}" option "${opt}" needs a non-empty description`);
        }
      }
    }
    if (q.type === 'score') {
      const n = Array.isArray(q.criteria) ? q.criteria.length : 0;
      if (n < 2 || n > 255) {
        throw new DecisionError(`decideWithGemini: score question "${key}" needs 2-255 criteria levels`);
      }
      // S04 L4: every score level must be a non-empty string.
      for (const level of q.criteria as unknown[]) {
        if (typeof level !== 'string' || !level.trim()) {
          throw new DecisionError(`decideWithGemini: score question "${key}" needs non-empty string levels`);
        }
      }
    }
    if (q.type === 'noul' && q.criteria !== undefined) {
      // S04 L4: noul criteria is { true_description?, false_description? }
      // — never an array, and any description present must be a
      // non-empty string. (Omitted entirely is fine: it is optional.)
      const c = q.criteria;
      if (!isRecord(c) || Array.isArray(c)) {
        throw new DecisionError(`decideWithGemini: noul question "${key}" criteria must be { true_description, false_description }`);
      }
      for (const field of ['true_description', 'false_description'] as const) {
        const v = (c as Record<string, unknown>)[field];
        if (v !== undefined && (typeof v !== 'string' || !v.trim())) {
          throw new DecisionError(`decideWithGemini: noul question "${key}" ${field} must be a non-empty string`);
        }
      }
    }
  }
}

/**
 * One Decisions API call: shared `input` + typed `questions`, answered by
 * gemini-decision-1 with a probability + confidence per question and zero
 * output tokens. L1 (R1): at most 2 keys (the first two from the Gemini
 * pool) — a key-specific failure (401/403/429/5xx/timeout/network)
 * rotates to the next key and is recorded via recordModelFailure; a 404
 * or a malformed response is NOT key-specific and throws immediately.
 * `apiKey` is a test override only; production always reads the pool.
 * Never logs or returns any key value.
 * R1 M2: `ownerKey` scopes the pool to the caller's own keys (+ shared
 * env keys); without it the pool is env-only (R3 L1 — fail-closed).
 */
export async function decideWithGemini(opts: {
  input: string;
  questions: Record<string, DecisionQuestion>;
  timeoutMs?: number;
  apiKey?: string;
  ownerKey?: string;
  googleSub?: string | null;
}): Promise<DecisionResult> {
  if (typeof opts.input !== 'string' || !opts.input.trim()) {
    throw new DecisionError('decideWithGemini: non-empty input is required');
  }
  validateQuestions(opts.questions);
  // R2P2 S04 L5: honour the recorded park/cooldown — when Decision 1
  // is quota-walled (429 cooldown / RPD park / 404), every
  // unclear-intent turn used to pay up to two doomed calls before
  // the cheap-model fallback. Short-circuit to that fallback instead.
  if (isModelParkedOrCoolingDown(DECISION_MODEL_ID)) {
    throw new DecisionError('decideWithGemini: gemini-decision-1 is parked/cooling down after a recent failure — falling back');
  }
  // R2P1 L2: the key-pool read runs before the attempt loop, so its
  // coded failure used to escape as a raw KEY_POOL_READ_FAILED error,
  // not a DecisionError — any direct caller catching only
  // DecisionError (the documented contract) missed a pool outage
  // entirely. Wrap it: the pool-failure code/message ride on the
  // DecisionError, so the caller can still tell "pool unreadable"
  // from "Decision 1 unavailable". Any other (unexpected) key-read
  // error is rethrown unchanged.
  let descriptors: ProviderKeyDescriptor[];
  try {
    descriptors = opts.apiKey
      ? [{ value: opts.apiKey, source: 'env' }]
      : await readGeminiKeyDescriptorsFromStores(opts.ownerKey ?? currentTurnIdentity()?.ownerKey, { googleSub: opts.googleSub ?? currentTurnIdentity()?.googleSub });
  } catch (err) {
    if (isKeyPoolReadFailed(err)) {
      throw new DecisionError(
        'decideWithGemini: key pool read failed (KEY_POOL_READ_FAILED) — the Gemini key pool could not be read; try again.',
        undefined,
        KEY_POOL_READ_FAILED_CODE,
      );
    }
    throw err;
  }
  if (!descriptors.length) throw new DecisionError('decideWithGemini: no Gemini API key configured');
  // Health/budget/lease filter + least-used rotation (Pass1 A02-M3).
  const scored: Array<{ d: ProviderKeyDescriptor; uses: number }> = [];
  for (const d of descriptors) {
    if (opts.apiKey) { scored.push({ d, uses: 0 }); continue; }
    const [state, lease, over] = await Promise.all([
      getKeyState('gemini', d.value, d.ownerUid).catch(() => null),
      getKeyLease('gemini', d.value, d.ownerUid).catch(() => null),
      isProjectOverDailyBudget('gemini', d.value, d.ownerUid).catch(() => false),
    ]);
    if (state?.status === 'disabled' || (state && state.cooldownUntil > Date.now()) || lease || over) continue;
    scored.push({ d, uses: state?.usesToday ?? 0 });
  }
  scored.sort((a, b) => a.uses - b.uses);
  if (!scored.length) throw new DecisionError('decideWithGemini: no usable Gemini API key (disabled/cooling/over budget/leased)');
  // S04 L4: clamp timeoutMs — 0 / negative / NaN used to become
  // setTimeout(…, 0) and abort immediately, and an unbounded value
  // could stall the turn for minutes. The existing test passes 50 ms
  // and expects a timeout, so the floor only rejects non-positive /
  // non-finite values (falling back to the default) instead of raising
  // the minimum; the ceiling keeps any caller from stalling the turn
  // past a minute. Production passes 10000 ms.
  const rawTimeoutMs = opts.timeoutMs ?? DECISION_DEFAULT_TIMEOUT_MS;
  const timeoutMs = Number.isFinite(rawTimeoutMs) && rawTimeoutMs > 0
    ? Math.min(rawTimeoutMs, 60000)
    : DECISION_DEFAULT_TIMEOUT_MS;
  const attempts = scored.slice(0, 2).map((x) => x.d);
  let lastError: DecisionError | null = null;
  for (let i = 0; i < attempts.length; i++) {
    const descriptor = attempts[i];
    const key = descriptor.value;
    let reserved = false;
    if (!opts.apiKey) {
      reserved = await reserveDailyUse('gemini', key, descriptor.ownerUid).catch(() => false);
      if (!reserved) { lastError = new DecisionError('decideWithGemini: daily budget reached for key'); continue; }
    }
    const refund = async (): Promise<void> => { if (reserved) { reserved = false; await refundDailyUse('gemini', key, descriptor.ownerUid).catch(() => {}); } };
    const controller = new AbortController();
    const timer = setTimeout(() => { controller.abort(); }, timeoutMs);
    let res: Response;
    try {
      res = await fetch(DECISIONS_ENDPOINT, {
        method: 'POST',
        redirect: 'error', // Pass3 C17-L4
        headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: DECISION_MODEL_ID, input: opts.input, questions: opts.questions }),
        signal: controller.signal,
      });
    } catch (e) {
      clearTimeout(timer);
      const timedOut = e instanceof Error && e.name === 'AbortError';
      recordModelFailure(DECISION_MODEL_ID, timedOut ? 408 : undefined, null, null, servingKeyNamespace(descriptor.ownerUid));
      // timeout/network is not a key fault — do not park the key
      await refund();
      lastError = timedOut
        ? new DecisionError(`decideWithGemini: timed out after ${String(timeoutMs)}ms`)
        : new DecisionError(`decideWithGemini: request failed: ${e instanceof Error ? e.message : String(e)}`);
      if (i + 1 < attempts.length) continue;
      throw lastError;
    }
    // S04 M4: the timeout covers the BODY too — the old code cleared
    // the timer as soon as headers arrived, so a stalled/trickling
    // body hung past the advertised ceiling (the intent gate simply
    // awaits decideWithGemini, with no outer timeout of its own).
    // A body-read failure is a DecisionError, not a raw TypeError:
    // an abort mid-body is a timeout (408, rotates to the next key
    // like a fetch timeout); any other read failure is a network
    // failure (rotates like a fetch failure).
    let text: string;
    try {
      text = await readCappedBodyTextOrThrow(res, 256 * 1024, 'decision response');
    } catch (e) {
      clearTimeout(timer);
      const timedOut = e instanceof Error && e.name === 'AbortError';
      recordModelFailure(DECISION_MODEL_ID, timedOut ? 408 : undefined, null, null, servingKeyNamespace(descriptor.ownerUid));
      await refund();
      lastError = timedOut
        ? new DecisionError(`decideWithGemini: timed out after ${String(timeoutMs)}ms`)
        : new DecisionError(`decideWithGemini: response body read failed: ${e instanceof Error ? e.message : String(e)}`);
      if (i + 1 < attempts.length) continue;
      throw lastError;
    }
    clearTimeout(timer);
    if (!res.ok) {
      recordModelFailure(DECISION_MODEL_ID, res.status, res.headers.get('retry-after'), text.slice(0, 200), servingKeyNamespace(descriptor.ownerUid));
      if (!opts.apiKey && (res.status === 401 || res.status === 403 || res.status === 429)) await recordKeyFailure('gemini', key, { status: res.status, retryAfter: res.headers.get('retry-after'), message: text.slice(0, 200) }, descriptor.ownerUid).catch(() => {});
      await refund();
      lastError = new DecisionError(`decideWithGemini: HTTP ${String(res.status)}`, res.status);
      // 404 is not key-specific — the endpoint/model is wrong, not the
      // key — so it never rotates. Other key-specific statuses do.
      if (res.status === 404) throw lastError;
      if (i + 1 < attempts.length && (res.status === 401 || res.status === 403 || res.status === 429 || res.status >= 500)) continue;
      throw lastError;
    }
    let body: unknown;
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      await refund();
      throw new DecisionError('decideWithGemini: invalid JSON response');
    }
    if (!isRecord(body) || !isRecord(body.answers)) {
      await refund();
      throw new DecisionError('decideWithGemini: response has no answers object');
    }
    const answers: Record<string, DecisionAnswer> = {};
    for (const key of Object.keys(opts.questions)) {
      const a: unknown = body.answers[key];
      if (!isRecord(a) || typeof a.confidence !== 'number' || typeof a.type !== 'string') {
        throw new DecisionError(`decideWithGemini: missing or malformed answer for question "${key}"`);
      }
      const answer: DecisionAnswer = { type: a.type as DecisionQuestionType, confidence: a.confidence };
      if (typeof a.noul === 'number') answer.noul = a.noul;
      if (typeof a.choice === 'string') answer.choice = a.choice;
      if (typeof a.score === 'number') answer.score = a.score;
      if (isRecord(a.probabilities)) {
        const probs: Record<string, number> = {};
        for (const [k, v] of Object.entries(a.probabilities)) {
          if (typeof v === 'number') probs[k] = v;
        }
        answer.probabilities = probs;
      }
      if (isRecord(a.legend)) {
        const legend: Record<string, string> = {};
        for (const [k, v] of Object.entries(a.legend)) {
          if (typeof v === 'string') legend[k] = v;
        }
        answer.legend = legend;
      }
      answers[key] = answer;
    }
    recordModelSuccess(DECISION_MODEL_ID, servingKeyNamespace(descriptor.ownerUid));
    if (!opts.apiKey) await recordKeySuccess('gemini', key, { alreadyReserved: reserved }, descriptor.ownerUid).catch(() => {});
    const result: DecisionResult = { answers };
    if (isRecord(body.usage) && typeof body.usage.total_input_tokens === 'number') {
      result.totalInputTokens = body.usage.total_input_tokens;
    }
    return result;
  }
  throw lastError ?? new DecisionError('decideWithGemini: no Gemini API key configured');
}

/** Top-probability option of a choice answer. The `probabilities` map
 * wins over the `choice` field (the API's `choice` is already the argmax,
 * so they agree on a well-formed response — but a malformed `choice`
 * must never beat the numbers). Returns null when neither is usable. */
export function topChoice(answer: DecisionAnswer): string | null {
  if (answer.probabilities) {
    let best: string | null = null;
    let bestP = -Infinity;
    for (const [k, v] of Object.entries(answer.probabilities)) {
      if (typeof v === 'number' && v > bestP) { bestP = v; best = k; }
    }
    if (best !== null) return best;
  }
  return typeof answer.choice === 'string' ? answer.choice : null;
}
