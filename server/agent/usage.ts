// Token discipline + transparency — the user asked whether tool calling
// costs API usage. Yes, it does, and the UI must say so honestly.
//
// Tool calling costs LLM API usage in three ways:
//   (a) Tool DEFINITIONS (all tool schemas) are sent as input tokens on
//       EVERY model call. The full tool list is large — its estimated token
//       cost per call is shown in the usage summary.
//   (b) Each tool ROUND-TRIP is an extra request against RPM/RPD: the model
//       calls a tool, the result comes back, the model is called again.
//   (c) Tool RESULTS come back as input tokens on the next call.
// The tool's own execution (file read, grep, deploy trigger) costs NO LLM
// tokens — only the model conversation does.
//
// Mitigations (kept): truncate tool outputs, short-brief discipline,
// plan-first (fewer wasted calls), intent gate (casual chat uses no tools),
// Tier 0 direct routing (zero model calls), Tier 1 cheap loop model.
//
// Usage shown per task, live: requests used, input/output tokens, which
// model served each step (and which cost tier), plus per-key headroom where
// known — from OBSERVED 429s only, never from assumed numbers. Token counts
// are REAL when the provider returns usage; otherwise they are estimates
// (~1 token per 4 characters) and are labelled as estimates.

import fs from 'fs/promises';
import path from 'path';
import { getSessionOwner, ownerMatches } from './sessionOwnership.ts';
import { currentTurnIdentity } from './turnIdentity.ts';
import { logBuildTokenBreakdown } from './buildTokenBreakdown.ts';

export type CostTier = 0 | 1 | 2;

const CHEAP_MODEL_RE =
  /flash-lite|auto:fast|gpt-oss-20b|lfm-3|ernie.*flash|nemotron-3\.5-lightning|gemma-4-26b/i;
// R3 L2: the `ling-3\.2-flash` alternative was dropped — no chain, seed,
// catalog, config, or curated list anywhere in the repo produces that
// id, and the live OpenRouter catalog has no such id (closest are the
// paid inclusionai/ling-3.2-air and ling-3.1-flash).

/** Cost tier of a model: 0 = no model (direct / Tier 0), 1 = cheap loop
 * model (Tier 1), 2 = quality model — Hydrogen / planning / coding (Tier 2/3). */
export function costTierOfModel(model: string): CostTier {
  if (!model) return 0;
  if (CHEAP_MODEL_RE.test(model)) return 1;
  return 2;
}

/** Rough token estimate: ~1 token per 4 characters. Labelled as estimate. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

/** Which agent spent the tokens. 'main' = the main chat-loop agent itself
 * (casual answers + its own rounds are tagged 'coder' when it is coding);
 * 'tester' makes ZERO model calls by construction (verifyBuiltSite is pure
 * code) and is shown as 0, never faked. */
export type AgentName = 'planner' | 'coder' | 'reviewer' | 'tester' | 'parallel-coder' | 'main' | 'vision';
export const AGENT_NAMES: AgentName[] = ['planner', 'coder', 'reviewer', 'tester', 'parallel-coder', 'main', 'vision'];

/** R3 L2: step `agent` values from disk JSON are arbitrary strings, and
 * `in` consults the prototype chain — `'__proto__' in byAgent` is true
 * and `byAgent['__proto__']` is Object.prototype, so the `+=` wrote
 * .requests/.tokens onto Object.prototype for the life of the process.
 * An allow-list test never touches the prototype; unknown names fall
 * back to 'main' exactly as the old `in` fallback intended. Exported
 * for buildTokenBreakdown.ts (S14 F3), which had the same `in` bug in
 * its own fallback branch. */
export function knownAgent(agent: string): AgentName {
  return (AGENT_NAMES as string[]).includes(agent) ? (agent as AgentName) : 'main';
}

/** R4 M1: disk rows are untrusted — a hand-edited or corrupt
 * `data/agent-usage.json` row can carry string numerics (`"3"`) or
 * non-finite values, which silently corrupt totals (`totalRequests`
 * becomes `"03"` by string concatenation). Coerce numeric strings to
 * numbers and map anything non-finite to 0, so every total stays a
 * number. Exported for buildTokenBreakdown.ts (S14 F3/F4), which reads
 * the same untrusted shapes. */
export function finiteNum(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** R5 L2: counts and token totals must never go negative — a negative
 * persisted count sums straight into the totals (a legacy total of −4
 * was observed from one −5 row). Clamp to 0 after the finite coercion. */
function nonNegNum(v: unknown): number {
  return Math.max(0, finiteNum(v));
}

function zeroByAgent(): Record<AgentName, { requests: number; tokens: number }> {
  const out = {} as Record<AgentName, { requests: number; tokens: number }>;
  for (const a of AGENT_NAMES) out[a] = { requests: 0, tokens: 0 };
  return out;
}

function zeroByAgentPc(): Record<AgentName, { promptTokens: number; completionTokens: number }> {
  const out = {} as Record<AgentName, { promptTokens: number; completionTokens: number }>;
  for (const a of AGENT_NAMES) out[a] = { promptTokens: 0, completionTokens: 0 };
  return out;
}

function zeroByAgentCached(): Record<AgentName, number> {
  const out = {} as Record<AgentName, number>;
  for (const a of AGENT_NAMES) out[a] = 0;
  return out;
}

/** R4 M1: repair one persisted row in place (or return null to drop
 * it). A row is dropped only when it has no usable `steps` array —
 * the pre-existing rule. Everything else is repaired: missing agents
 * in `byAgent`/`byAgentPc`/`byAgentCached` are zero-filled, partial
 * entries are completed, and string / non-finite numerics are coerced
 * via `finiteNum`. A present-but-empty `byAgent: {}` therefore reads
 * as all-zero aggregates (the step fallback does NOT run for it —
 * that matches the writer, which always writes full aggregates), and
 * a non-object aggregate is dropped so the step fallback runs instead.
 * R5 L2: the identity fields are repaired too — a non-string or empty
 * `owner` matches NO caller key (ownerMatches only matches exact
 * equality or the 'legacy' rule), so the row is invisible to every
 * owner while still occupying a cap slot; a numeric `sessionId`
 * survives to the API and crashes the Dashboard render
 * (`(t.sessionId ?? '').slice(0, 20)`). Non-string / empty owners
 * become 'legacy' (rows written before stamping have no owner and
 * count as legacy-owned), non-string session ids are stringified, and
 * negative counts/tokens are clamped to 0 via `nonNegNum`. */
function normalisePersistedRow(raw: unknown): PersistedTurnUsage | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const t = raw as PersistedTurnUsage;
  if (!Array.isArray(t.steps)) return null;
  // R5 L2: validate the identity fields (see the doc comment above).
  const rawOwner: unknown = (raw as Record<string, unknown>).owner;
  t.owner = typeof rawOwner === 'string' && rawOwner.trim() !== '' ? rawOwner : 'legacy';
  const rawSub: unknown = (raw as Record<string, unknown>).googleSub;
  if (typeof rawSub === 'string' && rawSub.trim() !== '') t.googleSub = rawSub; else delete t.googleSub;
  const rawSessionId: unknown = (raw as Record<string, unknown>).sessionId;
  t.sessionId = typeof rawSessionId === 'string'
    ? rawSessionId
    : typeof rawSessionId === 'number' || typeof rawSessionId === 'boolean'
      ? String(rawSessionId)
      : '';
  t.requests = nonNegNum(t.requests);
  t.promptTokens = nonNegNum(t.promptTokens);
  t.completionTokens = nonNegNum(t.completionTokens);
  // A missing / non-numeric total is recomputed from the (repaired)
  // prompt+completion split instead of defaulting to 0.
  const origTotal = (raw as Record<string, unknown>).totalTokens;
  t.totalTokens = origTotal !== null && origTotal !== undefined && Number.isFinite(Number(origTotal))
    ? nonNegNum(origTotal)
    : t.promptTokens + t.completionTokens;
  t.cachedTokens = nonNegNum(t.cachedTokens);
  t.toolCalls = nonNegNum(t.toolCalls);
  // R2-P2-S17-L3: timestamps + booleans were unvalidated — an object
  // startedAt reached the Usage tab as Invalid Date / a React-child
  // crash, and a string `estimated` rendered as truthy. Repair to
  // renderable types like every other field.
  t.startedAt = nonNegNum(t.startedAt);
  t.endedAt = nonNegNum(t.endedAt) || t.startedAt;
  t.estimated = t.estimated === true;
  t.directServed = t.directServed === true;
  if (t.stepsDropped !== undefined) t.stepsDropped = nonNegNum(t.stepsDropped);
  const steps: unknown[] = [];
  for (const s of t.steps as unknown[]) {
    if (typeof s !== 'object' || s === null) continue;
    const step = s as PersistedTurnUsage['steps'][number];
    step.agent = knownAgent(typeof step.agent === 'string' ? step.agent : '');
    // R2-P2-S17-L3: step kind/model/provider/keyName/note/estimated
    // were kept verbatim — a crafted row could put objects into the
    // Usage tab render. Allow-list the kind, keep strings only.
    const KINDS = ['llm', 'tool', 'plan', 'review', 'vision', 'direct'];
    step.kind = (KINDS.includes(step.kind as string) ? step.kind : 'llm') as typeof step.kind;
    for (const k of ['model', 'provider', 'keyName', 'note'] as const) {
      if (typeof step[k] !== 'string') delete step[k];
    }
    step.estimated = step.estimated === true;
    step.requests = nonNegNum(step.requests);
    step.promptTokens = nonNegNum(step.promptTokens);
    step.completionTokens = nonNegNum(step.completionTokens);
    step.cachedTokens = nonNegNum(step.cachedTokens);
    steps.push(step);
  }
  t.steps = steps as PersistedTurnUsage['steps'];
  if (t.byAgent !== undefined) {
    // Read through unknown: the declared type says every value is an
    // object, but the row came from disk and may hold anything.
    const byAgentRaw: unknown = t.byAgent;
    if (typeof byAgentRaw !== 'object' || byAgentRaw === null || Array.isArray(byAgentRaw)) {
      t.byAgent = undefined;
    } else {
      const repaired = zeroByAgent();
      for (const a of AGENT_NAMES) {
        const entry = (t.byAgent as Record<string, unknown>)[a];
        if (typeof entry === 'object' && entry !== null) {
          repaired[a] = {
            requests: nonNegNum((entry as Record<string, unknown>).requests),
            tokens: nonNegNum((entry as Record<string, unknown>).tokens),
          };
        }
      }
      t.byAgent = repaired;
    }
  }
  if (t.byAgentPc !== undefined) {
    const byAgentPcRaw: unknown = t.byAgentPc;
    if (typeof byAgentPcRaw !== 'object' || byAgentPcRaw === null || Array.isArray(byAgentPcRaw)) {
      t.byAgentPc = undefined;
    } else {
      const repaired = zeroByAgentPc();
      for (const a of AGENT_NAMES) {
        const entry = (t.byAgentPc as Record<string, unknown>)[a];
        if (typeof entry === 'object' && entry !== null) {
          repaired[a] = {
            promptTokens: nonNegNum((entry as Record<string, unknown>).promptTokens),
            completionTokens: nonNegNum((entry as Record<string, unknown>).completionTokens),
          };
        }
      }
      t.byAgentPc = repaired;
    }
  }
  if (t.byAgentCached !== undefined) {
    const byAgentCachedRaw: unknown = t.byAgentCached;
    if (typeof byAgentCachedRaw !== 'object' || byAgentCachedRaw === null || Array.isArray(byAgentCachedRaw)) {
      t.byAgentCached = undefined;
    } else {
      const repaired = zeroByAgentCached();
      for (const a of AGENT_NAMES) {
        repaired[a] = nonNegNum((t.byAgentCached as Record<string, unknown>)[a]);
      }
      t.byAgentCached = repaired;
    }
  }
  return t;
}

export interface UsageStep {
  kind: 'llm' | 'tool' | 'plan' | 'review' | 'vision' | 'direct';
  agent: AgentName;
  model?: string;
  provider?: string;
  keyName?: string;
  /** Optional Gmail/account group label (name only, never a key value). */
  groupName?: string;
  tier: CostTier;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  /** Input tokens the provider served from its implicit prompt cache
   * (Gemini usageMetadata.cachedContentTokenCount / OpenAI
   * prompt_tokens_details.cached_tokens). Provider-reported only — never
   * estimated; absent / 0 when the provider reported none. Slice 1
   * (MEASURE FIRST): the per-build breakdown's cached column. */
  cachedTokens?: number;
  /** True when the token numbers are estimates, not provider-reported usage. */
  estimated: boolean;
  note?: string;
}

export interface TurnUsage {
  sessionId: string;
  startedAt: number;
  steps: UsageStep[];
  toolCalls: number;
  toolCacheHits: number;
  directServed: boolean;
}

export function newTurnUsage(sessionId: string): TurnUsage {
  return { sessionId, startedAt: Date.now(), steps: [], toolCalls: 0, toolCacheHits: 0, directServed: false };
}

export function addLlmStep(
  u: TurnUsage,
  step: Omit<UsageStep, 'requests' | 'agent'> & { requests?: number; agent?: AgentName },
): void {
  // R2-P2-S17-L5: clamp provider numerics at this one choke point —
  // provider usage extraction checks only typeof === 'number', so a
  // JSON 1e999 (Infinity) or a negative count used to poison turn /
  // session / job totals (Infinity serialises to null on disk). Disk
  // rows were already clamped at load; the live path was not.
  u.steps.push({
    ...step,
    requests: step.requests === undefined ? 1 : nonNegNum(step.requests),
    agent: knownAgent(step.agent ?? 'main'),
    tier: step.tier === 0 || step.tier === 1 || step.tier === 2 ? step.tier : 2,
    promptTokens: nonNegNum(step.promptTokens),
    completionTokens: nonNegNum(step.completionTokens),
    ...(step.cachedTokens === undefined ? {} : { cachedTokens: nonNegNum(step.cachedTokens) }),
  });
}

export function addToolCall(u: TurnUsage, cached: boolean): void {
  u.toolCalls++;
  if (cached) u.toolCacheHits++;
}

export interface UsageTotals {
  requests: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Input tokens served from the provider's implicit prompt cache, summed
   * over the turn's steps (provider-reported only, never estimated). */
  cachedTokens: number;
  estimated: boolean;
  toolCalls: number;
  toolCacheHits: number;
  directServed: boolean;
  byTier: Record<CostTier, { requests: number; tokens: number }>;
  /** Tokens/requests per agent — every agent listed, zero-filled (tester
   * stays 0: it makes no model calls, by construction). */
  byAgent: Record<AgentName, { requests: number; tokens: number }>;
  /** R3 MEMORY M4: per-agent prompt/completion split, computed from the
   * FULL step list at totals time. Retained steps are trimmed (see
   * USAGE_MAX_RETAINED_STEPS), so a later reader cannot recompute this
   * split from `steps` — it reads this field instead (byAgentPrompt-
   * Completion prefers it). Optional: totals built before this field
   * existed (older tests, disk rows) fall back to summing steps. */
  byAgentPc?: Record<AgentName, { promptTokens: number; completionTokens: number }>;
  /** Slice 1: cached tokens per agent, same provenance as byAgentPc
   * (computed from the full step list at totals time). Optional: totals
   * built before this field existed fall back to summing steps. */
  byAgentCached?: Record<AgentName, number>;
  steps: UsageStep[];
  /** R3 MEMORY M4: how many middle steps were dropped by the retention
   * trim (0 / absent when nothing was dropped). The aggregates above
   * still cover the dropped steps exactly. */
  stepsDropped?: number;
}

export function usageTotals(u: TurnUsage): UsageTotals {
  const byTier: Record<CostTier, { requests: number; tokens: number }> = {
    0: { requests: 0, tokens: 0 },
    1: { requests: 0, tokens: 0 },
    2: { requests: 0, tokens: 0 },
  };
  const byAgent: Record<AgentName, { requests: number; tokens: number }> = {
    planner: { requests: 0, tokens: 0 },
    coder: { requests: 0, tokens: 0 },
    reviewer: { requests: 0, tokens: 0 },
    tester: { requests: 0, tokens: 0 },
    'parallel-coder': { requests: 0, tokens: 0 },
    main: { requests: 0, tokens: 0 },
    vision: { requests: 0, tokens: 0 },
  };
  let requests = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let cachedTokens = 0;
  let estimated = false;
  const byAgentPc: Record<AgentName, { promptTokens: number; completionTokens: number }> = {
    planner: { promptTokens: 0, completionTokens: 0 },
    coder: { promptTokens: 0, completionTokens: 0 },
    reviewer: { promptTokens: 0, completionTokens: 0 },
    tester: { promptTokens: 0, completionTokens: 0 },
    'parallel-coder': { promptTokens: 0, completionTokens: 0 },
    main: { promptTokens: 0, completionTokens: 0 },
    vision: { promptTokens: 0, completionTokens: 0 },
  };
  const byAgentCached: Record<AgentName, number> = {
    planner: 0,
    coder: 0,
    reviewer: 0,
    tester: 0,
    'parallel-coder': 0,
    main: 0,
    vision: 0,
  };
  for (const s of u.steps) {
    // R2-P2-S17-L5: clamp again here — steps can reach the ledger
    // without addLlmStep (hand-built / disk-shaped totals), and one
    // Infinity/negative must never poison the sums.
    const sRequests = nonNegNum(s.requests);
    const sPrompt = nonNegNum(s.promptTokens);
    const sCompletion = nonNegNum(s.completionTokens);
    const sCached = nonNegNum(s.cachedTokens ?? 0);
    const sTier: CostTier = s.tier === 0 || s.tier === 1 || s.tier === 2 ? s.tier : 2;
    requests += sRequests;
    promptTokens += sPrompt;
    completionTokens += sCompletion;
    cachedTokens += sCached;
    if (s.estimated) estimated = true;
    byTier[sTier].requests += sRequests;
    byTier[sTier].tokens += sPrompt + sCompletion;
    // Steps loaded from disk JSON may carry an agent name this version does
    // not know — fall back to 'main' instead of crashing on undefined.
    const a = byAgent[knownAgent(s.agent)];
    a.requests += sRequests;
    a.tokens += sPrompt + sCompletion;
    // R3 MEMORY M4: keep the prompt/completion split alongside the
    // aggregates — retained steps are trimmed, so this cannot be
    // recomputed from `steps` later.
    const pc = byAgentPc[knownAgent(s.agent)];
    pc.promptTokens += sPrompt;
    pc.completionTokens += sCompletion;
    // Slice 1: cached tokens per agent, same provenance as byAgentPc.
    const ca = knownAgent(s.agent);
    byAgentCached[ca] += sCached;
  }
  return {
    requests,
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    cachedTokens,
    estimated,
    toolCalls: u.toolCalls,
    toolCacheHits: u.toolCacheHits,
    directServed: u.directServed,
    byTier,
    byAgent,
    byAgentPc,
    byAgentCached,
    steps: u.steps,
  };
}

/** R3 MEMORY M4: bound on the steps retained per turn in the long-lived
 * ledgers. A 16-round coding turn carries ~30 steps; the counts were
 * capped (200 sessions × 20 turns) but each retained totals kept its
 * whole step array — worst case 200 × 20 × 30 steps × ~300 B ≈ 36 MB
 * retained, twice over (in-memory list + persisted rows). Keep the first
 * 2 steps (plan / first call) and the last 8 (the most recent work) and
 * drop the middle, recording how many were dropped. Aggregates (byTier /
 * byAgent / byAgentPc) are computed from the full list before trimming,
 * so no number is lost — only per-step detail. Worst case after the trim:
 * 200 sessions × (1 live turn × 10 steps) + persisted 200 × 10 steps,
 * ≈ 1.2 MB. */
export const USAGE_MAX_RETAINED_STEPS = 10;

/** Return a copy of `totals` with `steps` trimmed to the retention
 * bound (first 2 + last 8) and `stepsDropped` set. The caller's object
 * is never mutated — its full step list stays intact for the caller. */
export function trimStepsForRetention(totals: UsageTotals): UsageTotals {
  if (totals.steps.length <= USAGE_MAX_RETAINED_STEPS) return totals;
  const dropped = totals.steps.length - USAGE_MAX_RETAINED_STEPS;
  return {
    ...totals,
    steps: [...totals.steps.slice(0, 2), ...totals.steps.slice(-(USAGE_MAX_RETAINED_STEPS - 2))],
    stepsDropped: dropped,
  };
}

/** Estimated input-token cost of sending the tool definitions on one call. */
export function toolsSchemaTokensEstimate(toolsPayloadChars: number): number {
  return estimateTokens(' '.repeat(toolsPayloadChars));
}

// ---------------------------------------------------------------------------
// Per-session usage history (for "show usage" — direct, no model call).
// In-memory only, last 20 turns per session. Survives while the server runs.
// ---------------------------------------------------------------------------
const sessionTurns = new Map<string, UsageTotals[]>();

// Last-turn startedAt per session, alongside sessionTurns — lets a caller
// (the background-job runner, Feature 2) tell the just-finished turn
// apart from a stale record left by an earlier turn in the same session.
const lastTurnStartedAt = new Map<string, number>();

/** R2 MEMORY F6: the per-session lists were capped at 20 turns, but
 * the NUMBER of sessions was never capped — a session id that never
 * returns keeps its entry forever. Bound the maps: at most 200
 * sessions; when a new session arrives over the cap, the session
 * whose last turn started longest ago is evicted (with its
 * lastTurnStartedAt entry, so the two maps never drift apart). */
export const USAGE_MAX_SESSIONS = 200;

/** Session count, for tests / the Usage tab. */
export function usageSessionCount(): number {
  return sessionTurns.size;
}

/** Test-only: total steps retained across the in-memory session lists
 * and the persisted rows — the deterministic measure of M4's bound
 * (heap sampling would need --expose-gc and is noisy). */
export function usageRetainedStepCountForTests(): number {
  let n = 0;
  for (const list of sessionTurns.values()) {
    for (const t of list) n += t.steps.length;
  }
  for (const t of persistedTurns) n += t.steps.length;
  return n;
}

export function recordTurnUsage(sessionId: string, totals: UsageTotals, startedAt?: number, opts?: { googleSub?: string | null; owner?: string }): void {
  if (!sessionId) return;
  // Slice 1 (MEASURE FIRST): one observable per-build token breakdown
  // line per finished turn (planner/coder/reviewer/tester/verify,
  // input vs output vs cached) — the log line is the breakdown's
  // primary surface; the stored record below is the second.
  logBuildTokenBreakdown(sessionId, totals);
  if (!sessionTurns.has(sessionId) && sessionTurns.size >= USAGE_MAX_SESSIONS) {
    let oldestId: string | null = null;
    let oldestAt = Infinity;
    for (const [id, at] of lastTurnStartedAt) {
      if (at < oldestAt) { oldestAt = at; oldestId = id; }
    }
    const victim = oldestId ?? sessionTurns.keys().next().value;
    if (victim) {
      sessionTurns.delete(victim);
      lastTurnStartedAt.delete(victim);
    }
  }
  const list = sessionTurns.get(sessionId) || [];
  // R3 MEMORY M4: only the newest turn in a session keeps step detail —
  // older turns keep their aggregates (byTier/byAgent/byAgentPc) and drop
  // their steps. A session's 20 retained turns used to hold 20 × ~30
  // steps; now they hold 1 × 10.
  for (const older of list) {
    if (older.steps.length > 0) {
      older.stepsDropped = (older.stepsDropped ?? 0) + older.steps.length;
      older.steps = [];
    }
  }
  // R3 MEMORY M4: trim the incoming turn's steps to the retention bound
  // (aggregates already cover the dropped steps exactly).
  const retained = trimStepsForRetention(totals);
  list.push(retained);
  if (list.length > 20) list.splice(0, list.length - 20);
  sessionTurns.set(sessionId, list);
  lastTurnStartedAt.set(sessionId, startedAt || Date.now());
  // Persist to disk for the Dashboard Usage tab (per-agent history).
  // Fire-and-forget: a save failure is logged, never fails the turn.
  persistTurnUsage(sessionId, retained, startedAt, opts).catch((e: unknown) => { console.error('[agent-usage] Failed to persist turn usage:', e); });
}

/** Pass3 C08-M3: one estimated usage row for a voice surface call
 * (TTS / transcribe / intent classification) — these spent provider
 * quota with no Usage-tab row at all. Estimates are labelled. */
export function recordVoiceUsageRow(input: {
  sessionId: string;
  ownerKey: string;
  googleSub?: string | null;
  model: string;
  provider: string;
  note: string;
  promptTokens: number;
  completionTokens: number;
}): void {
  try {
    const turn = newTurnUsage(input.sessionId);
    addLlmStep(turn, {
      kind: 'llm',
      model: input.model,
      provider: input.provider,
      tier: 2,
      promptTokens: input.promptTokens,
      completionTokens: input.completionTokens,
      estimated: true,
      note: input.note,
    });
    recordTurnUsage(input.sessionId, usageTotals(turn), turn.startedAt, {
      googleSub: input.googleSub ?? null,
      owner: input.ownerKey,
    });
  } catch { /* accounting must never fail the voice call */ }
}

/** The most recent finished turn for a session, with its start time —
// the background-job runner reads the job turn's usage back out here
// (recordTurnUsage runs before res.end(), so it is recorded by the time
// the runner's fake Response ends). Null when the session has no turn
// yet; the caller must check startedAt against the job's start, so a
// stale turn from an earlier chat in the same session is never shown as
// this job's usage. */
export function lastTurnUsage(sessionId: string): { totals: UsageTotals; startedAt: number } | null {
  const list = sessionTurns.get(sessionId);
  if (!list || !list.length) return null;
  return { totals: list[list.length - 1], startedAt: lastTurnStartedAt.get(sessionId) ?? 0 };
}

/** Per-agent in/out split for one turn's totals (from its steps) — the
 * shape stored on a finished Job. Zero-filled for every agent, so the
 * tester (zero model calls by construction) shows 0, never a fake number. */
export function byAgentPromptCompletion(totals: UsageTotals): Record<AgentName, { promptTokens: number; completionTokens: number }> {
  // R3 MEMORY M4: retained totals have trimmed steps, so the split is
  // read from byAgentPc (computed from the full step list at totals
  // time). Totals built before that field existed fall back to summing
  // whatever steps survive. A copy is returned — the caller must never
  // mutate the stored totals.
  if (totals.byAgentPc) {
    const out = {} as Record<AgentName, { promptTokens: number; completionTokens: number }>;
    // R4 M1: a persisted / hand-built totals object can carry a
    // partial byAgentPc — never dereference a missing agent bucket.
    for (const a of AGENT_NAMES) {
      // The bucket type says every agent is present, but the row came
      // from disk — read through a possibly-undefined bucket so a
      // missing agent reads as 0 via finiteNum.
      const bucket = totals.byAgentPc[a] as { promptTokens?: unknown; completionTokens?: unknown } | undefined;
      out[a] = {
        promptTokens: nonNegNum(bucket?.promptTokens),
        completionTokens: nonNegNum(bucket?.completionTokens),
      };
    }
    return out;
  }
  const byAgent: Record<AgentName, { promptTokens: number; completionTokens: number }> = {
    planner: { promptTokens: 0, completionTokens: 0 },
    coder: { promptTokens: 0, completionTokens: 0 },
    reviewer: { promptTokens: 0, completionTokens: 0 },
    tester: { promptTokens: 0, completionTokens: 0 },
    'parallel-coder': { promptTokens: 0, completionTokens: 0 },
    main: { promptTokens: 0, completionTokens: 0 },
    vision: { promptTokens: 0, completionTokens: 0 },
  };
  for (const s of totals.steps) {
    const a = byAgent[knownAgent(s.agent)];
    a.promptTokens += nonNegNum(s.promptTokens);
    a.completionTokens += nonNegNum(s.completionTokens);
  }
  return byAgent;
}

export function sessionUsageSummary(sessionId: string): {
  turns: number;
  requests: number;
  totalTokens: number;
  toolCalls: number;
  toolCacheHits: number;
  directTurns: number;
  byTier: Record<CostTier, { requests: number; tokens: number }>;
} | null {
  const list = sessionTurns.get(sessionId);
  if (!list || !list.length) return null;
  const byTier: Record<CostTier, { requests: number; tokens: number }> = {
    0: { requests: 0, tokens: 0 },
    1: { requests: 0, tokens: 0 },
    2: { requests: 0, tokens: 0 },
  };
  let requests = 0;
  let totalTokens = 0;
  let toolCalls = 0;
  let toolCacheHits = 0;
  let directTurns = 0;
  for (const t of list) {
    // R2-P2-S17-L5: clamp — a hand-built/legacy totals object must
    // not poison the session summary with Infinity/negatives.
    requests += nonNegNum(t.requests);
    totalTokens += nonNegNum(t.totalTokens);
    toolCalls += nonNegNum(t.toolCalls);
    toolCacheHits += nonNegNum(t.toolCacheHits);
    if (t.directServed) directTurns++;
    (Object.keys(byTier) as unknown as CostTier[]).forEach((k) => {
      byTier[k].requests += nonNegNum(t.byTier?.[k]?.requests);
      byTier[k].tokens += nonNegNum(t.byTier?.[k]?.tokens);
    });
  }
  return { turns: list.length, requests, totalTokens, toolCalls, toolCacheHits, directTurns, byTier };
}

// ---------------------------------------------------------------------------
// Per-turn usage persisted to disk (data/agent-usage.json) so the Dashboard
// Usage tab can show per-agent tokens across restarts. Same shape as the
// in-memory ledger, plus session id + timestamps — a later feature can
// aggregate tokens by agent from these records. Atomic tmp+rename save
// (same pattern as jobs.ts); capped at ~200 turns (oldest dropped).
// data/ is wiped on every Render redeploy — accepted, same as jobs.json.
// Cost is never stored: free tiers only, cost is always $0.00.
// ---------------------------------------------------------------------------
const DATA_DIR = path.resolve(process.cwd(), 'data');
const AGENT_USAGE_FILE = path.join(DATA_DIR, 'agent-usage.json');
export const AGENT_USAGE_MAX_TURNS = 200;

export interface PersistedTurnUsage {
  sessionId: string;
  /** Owner key stamped at persist time (S04 F-06 / S01 M-2, R1): the
   * pairing that owned the session when the turn ran. Rows written
   * before stamping have no owner and count as legacy-owned. */
  owner?: string;
  /** B13-M8: Firebase uid stamped at persist time (from the turn
   * identity context) so an account switch on the same pairing does
   * not show the previous account's turn history. Absent on rows
   * written before stamping / signed-out turns. */
  googleSub?: string;
  startedAt: number;
  endedAt: number;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Slice 1: cached input tokens for the turn (provider-reported only). */
  cachedTokens?: number;
  estimated: boolean;
  toolCalls: number;
  directServed: boolean;
  /** R3 MEMORY M4: per-agent request/token aggregates, computed from the
   * full step list before the retention trim. agentUsageSummary reads
   * this instead of re-summing `steps`, so trimming steps loses no
   * numbers. Rows written before this field fall back to summing steps. */
  byAgent?: Record<AgentName, { requests: number; tokens: number }>;
  /** Slice 1: cached tokens per agent, same provenance as byAgent. */
  byAgentCached?: Record<AgentName, number>;
  /** A20 (H42): per-agent prompt/completion SPLIT, computed from the
   * full step list before the trim (same reason as byAgent — the
   * retained steps are trimmed to 10, so the split cannot be recomputed
   * from `steps` later). The Dashboard reads this for per-turn rows
   * and marks the split "detail trimmed" when a legacy row lacks it. */
  byAgentPc?: Record<AgentName, { promptTokens: number; completionTokens: number }>;
  /** R3 MEMORY M4: steps dropped by the retention trim (see usageTotals). */
  stepsDropped?: number;
  steps: Array<{
    agent: AgentName;
    kind: UsageStep['kind'];
    model?: string;
    provider?: string;
    /** A20 (L107): which key served the step (name as recorded on the
     * step, never a key value) — per-key attribution for agent-loop
     * turns, which the persisted shape used to drop. */
    keyName?: string;
    requests: number;
    promptTokens: number;
    completionTokens: number;
    /** Slice 1: cached input tokens for this step (provider-reported). */
    cachedTokens?: number;
    estimated: boolean;
    note?: string;
  }>;
}

let persistedTurns: PersistedTurnUsage[] = [];
let persistedLoaded = false;
let persistedLoadPromise: Promise<void> | null = null;

async function loadPersistedTurns(): Promise<void> {
  if (persistedLoaded) return;
  if (!persistedLoadPromise) persistedLoadPromise = doLoadPersistedTurns();
  await persistedLoadPromise;
}

/** R5 L1: preserve a malformed `agent-usage.json` before starting
 * empty — the corrupt-JSON and non-array paths share this, so a
 * hand-edited file is never silently destroyed by the next persist
 * (the non-array branch used to only log and start empty, and the
 * next `persistTurnUsage` overwrote the whole history with no backup).
 * Returns the backup path. Best effort: a failed rename still logs,
 * and the load starts empty either way. */
async function preserveCorruptUsageFile(): Promise<string> {
  const backup = `${AGENT_USAGE_FILE}.corrupt-${String(Date.now())}`;
  await fs.rename(AGENT_USAGE_FILE, backup).catch((e: unknown) => { console.error('[agent-usage] Could not preserve corrupt agent-usage.json as ' + backup + ':', e); });
  return backup;
}

async function doLoadPersistedTurns(): Promise<void> {
  try {
    const raw = await fs.readFile(AGENT_USAGE_FILE, 'utf-8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (parseErr) {
      const backup = await preserveCorruptUsageFile();
      console.error(`[agent-usage] agent-usage.json is corrupt JSON — preserved as ${backup}, starting empty:`, parseErr);
      persistedTurns = [];
      persistedLoaded = true;
      return;
    }
    if (!Array.isArray(parsed)) {
      const backup = await preserveCorruptUsageFile();
      console.error(`[agent-usage] agent-usage.json is not an array — preserved as ${backup}, starting empty.`);
      persistedTurns = [];
    } else {
      // Disk data is untrusted: validate each row's shape instead of
      // asserting the in-memory type over it. R4 M1: rows are also
      // normalised here — missing agents in the per-agent aggregates
      // are zero-filled and string / non-finite numerics are coerced,
      // so a malformed row can never crash the summary or corrupt a
      // total (a row with no usable `steps` array is dropped).
      persistedTurns = (parsed as unknown[])
        .map(normalisePersistedRow)
        .filter((t): t is PersistedTurnUsage => t !== null)
        .slice(-AGENT_USAGE_MAX_TURNS);
    }
  } catch (err: unknown) {
    // Slice 17 L3: only ENOENT means "no file yet" (first boot). Any
    // other read error (EACCES, EMFILE, EISDIR, ...) used to start
    // empty with no backup, and the next persist then overwrote the
    // existing history with the empty-then-appended list — up to 200
    // turns destroyed by one transient read failure. Preserve the
    // unreadable file first (same pattern as the corrupt-JSON branch
    // above) and log loudly, so the history survives.
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      const backup = `${AGENT_USAGE_FILE}.unreadable-${String(Date.now())}`;
      await fs.rename(AGENT_USAGE_FILE, backup).catch((e: unknown) => { console.error('[agent-usage] Could not preserve unreadable agent-usage.json as ' + backup + ':', e); });
      console.error(`[agent-usage] agent-usage.json could not be read — preserved as ${backup}, starting empty:`, err);
    }
    persistedTurns = [];
  }
  persistedLoaded = true;
}

// R3 MEMORY H3: saves are serialised through ONE promise chain (the
// saveSecretsQueue / directTools cacheSaveChain pattern) AND each save
// gets a unique tmp filename. The old code fired every save
// fire-and-forget with one pid-named tmp file: two concurrent saves
// shared the tmp file, so save A could rename it away while save B was
// still writing — B's rename threw ENOENT and B's turn never reached
// disk (reproduced twice in the R2 suite's own run). The chain makes
// write+rename atomic with respect to other saves, and a unique tmp
// name makes clobbering impossible even if two saves ever overlapped.
let saveQueue: Promise<void> = Promise.resolve();

/** Test-only awaiter: resolves when every persist enqueued so far has
 * been written to disk. It awaits the load first: a persist enqueues
 * its save only after the load resolves, so awaiting the queue alone
 * could resolve before a just-started persist has chained its save.
 * (Load continuations run in registration order, so every persist that
 * started before this flush has chained its save by the time the load
 * await returns.) Lets a test assert on the file's contents without
 * racing the fire-and-forget saves from recordTurnUsage. */
export async function flushPersistedUsage(): Promise<void> {
  await loadPersistedTurns();
  await saveQueue;
}

/** Test-only: drop the loaded persisted ledger so the next summary
 * call re-reads `data/agent-usage.json` from disk (lets one suite
 * load two different crafted files in sequence). Production never
 * calls this — callers must flush first so no enqueued save is still
 * running when the state is dropped. */
export function resetPersistedUsageForTests(): void {
  persistedTurns = [];
  persistedLoaded = false;
  persistedLoadPromise = null;
}

async function savePersistedTurns(): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const tmp = `${AGENT_USAGE_FILE}.tmp-${String(process.pid)}-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`;
  await fs.writeFile(tmp, JSON.stringify(persistedTurns, null, 2), 'utf-8');
  await fs.rename(tmp, AGENT_USAGE_FILE);
}

/** Append one finished turn to the on-disk history (fire-and-forget from
 * recordTurnUsage — a save failure is logged, never fails the turn). */
export async function persistTurnUsage(sessionId: string, totals: UsageTotals, startedAt?: number, opts?: { googleSub?: string | null; owner?: string }): Promise<void> {
  await loadPersistedTurns();
  // R3 MEMORY M4: trim defensively (recordTurnUsage already trims, but
  // direct callers may pass a full step list) and persist the aggregates
  // so the summary stays exact after the trim.
  const retained = trimStepsForRetention(totals);
  const now = Date.now();
  // Pass3 C08-L8: explicit identity wins over the ambient turn
  // identity — voice rows are recorded outside any chat turn, so
  // they used to persist with no googleSub (invisible to the
  // account-scoped Usage view).
  const turnGoogleSub = opts?.googleSub ?? currentTurnIdentity()?.googleSub ?? undefined;
  persistedTurns.push({
    sessionId,
    owner: opts?.owner ?? getSessionOwner(sessionId) ?? 'legacy',
    ...(turnGoogleSub ? { googleSub: turnGoogleSub } : {}),
    startedAt: startedAt || now,
    endedAt: now,
    requests: retained.requests,
    promptTokens: retained.promptTokens,
    completionTokens: retained.completionTokens,
    totalTokens: retained.totalTokens,
    cachedTokens: retained.cachedTokens,
    estimated: retained.estimated,
    toolCalls: retained.toolCalls,
    directServed: retained.directServed,
    byAgent: retained.byAgent,
    byAgentCached: retained.byAgentCached,
    byAgentPc: retained.byAgentPc,
    stepsDropped: retained.stepsDropped,
    steps: retained.steps.map((s) => ({
      agent: s.agent,
      kind: s.kind,
      model: s.model,
      provider: s.provider,
      keyName: s.keyName,
      requests: s.requests,
      promptTokens: s.promptTokens,
      completionTokens: s.completionTokens,
      cachedTokens: s.cachedTokens,
      estimated: s.estimated,
      note: s.note,
    })),
  });
  if (persistedTurns.length > AGENT_USAGE_MAX_TURNS) {
    persistedTurns.splice(0, persistedTurns.length - AGENT_USAGE_MAX_TURNS);
  }
  // Serialised save: the returned task rejects on failure (the caller
  // logs it), but the chain itself never breaks — the next save runs
  // normally even after a failed one.
  const task = saveQueue.then(() => savePersistedTurns());
  saveQueue = task.catch(() => {});
  return task;
}

/** Everything the Dashboard Usage tab needs: per-agent totals over all
 * stored turns + the per-turn rows (newest first).
 * S04 F-06 (R1): when an owner key is given, only that pairing's turns
 * are returned — the old call returned every session's predictable
 * session_<timestamp> ids to any paired browser. Rows without a stamp
 * predate stamping and belong to the legacy owner.
 * R2 M1: the filter is ownerMatches, not strict equality — a legacy
 * turn belongs to a re-paired owner pairing too (same rule R1 H3/L2
 * applied to facts and status counts), so the owner's second browser
 * sees the same usage history instead of 0. */
export async function agentUsageSummary(ownerKey?: string, googleSub?: string | null): Promise<{
  turns: PersistedTurnUsage[];
  turnCount: number;
  totalRequests: number;
  totalTokens: number;
  /** Slice 1: cached input tokens summed over the visible turns. */
  totalCachedTokens: number;
  byAgent: Record<AgentName, { requests: number; tokens: number }>;
  /** A20 (H42): summary-level per-agent in/out split, aggregated from
   * the turns' persisted byAgentPc (legacy rows fall back to summing
   * their steps). The Dashboard renders THIS for the totals section —
   * never a re-sum of the trimmed steps. */
  byAgentPc: Record<AgentName, { promptTokens: number; completionTokens: number }>;
  costUsd: 0;
}> {
  await loadPersistedTurns();
  const visible = (ownerKey === undefined
    ? persistedTurns
    : persistedTurns.filter((t) => ownerMatches(t.owner ?? 'legacy', ownerKey)))
    // B13-M8: signed in, only this account's stamped turns — an
    // account switch on the same pairing must not inherit the
    // previous account's history/session ids. Unstamped rows
    // predate stamping and stay visible only signed-out/legacy.
    .filter((t) => !googleSub || t.googleSub === googleSub);
  const byAgent: Record<AgentName, { requests: number; tokens: number }> = {
    planner: { requests: 0, tokens: 0 },
    coder: { requests: 0, tokens: 0 },
    reviewer: { requests: 0, tokens: 0 },
    tester: { requests: 0, tokens: 0 },
    'parallel-coder': { requests: 0, tokens: 0 },
    main: { requests: 0, tokens: 0 },
    vision: { requests: 0, tokens: 0 },
  };
  const byAgentPc: Record<AgentName, { promptTokens: number; completionTokens: number }> = {
    planner: { promptTokens: 0, completionTokens: 0 },
    coder: { promptTokens: 0, completionTokens: 0 },
    reviewer: { promptTokens: 0, completionTokens: 0 },
    tester: { promptTokens: 0, completionTokens: 0 },
    'parallel-coder': { promptTokens: 0, completionTokens: 0 },
    main: { promptTokens: 0, completionTokens: 0 },
    vision: { promptTokens: 0, completionTokens: 0 },
  };
  let totalRequests = 0;
  let totalTokens = 0;
  let totalCachedTokens = 0;
  for (const t of visible) {
    // R4 M1: totals are summed through finiteNum and the per-agent
    // buckets through `?.` — a malformed row that slipped past the
    // load-time normalisation can never throw here or turn a total
    // into a string ("03") via concatenation.
    totalRequests += finiteNum(t.requests);
    totalTokens += finiteNum(t.totalTokens);
    totalCachedTokens += finiteNum(t.cachedTokens);
    // R3 MEMORY M4: rows written after the retention trim carry their
    // per-agent aggregates — read those (the trimmed steps no longer
    // sum to the same totals). Rows written before carry no byAgent and
    // fall back to summing their full step lists.
    if (t.byAgent) {
      for (const a of AGENT_NAMES) {
        // Buckets are zero-filled at load, but a hand-built row can
        // omit one — read through a possibly-undefined bucket.
        const bucket = t.byAgent[a] as { requests?: unknown; tokens?: unknown } | undefined;
        byAgent[a].requests += finiteNum(bucket?.requests);
        byAgent[a].tokens += finiteNum(bucket?.tokens);
      }
      if (t.byAgentPc) {
        for (const a of AGENT_NAMES) {
          const bucket = t.byAgentPc[a] as { promptTokens?: unknown; completionTokens?: unknown } | undefined;
          byAgentPc[a].promptTokens += finiteNum(bucket?.promptTokens);
          byAgentPc[a].completionTokens += finiteNum(bucket?.completionTokens);
        }
      } else {
        for (const s of t.steps) {
          const a = byAgentPc[knownAgent(s.agent)];
          a.promptTokens += nonNegNum(s.promptTokens);
          a.completionTokens += nonNegNum(s.completionTokens);
        }
      }
      continue;
    }
    for (const s of t.steps) {
      const a = byAgent[knownAgent(s.agent)];
      a.requests += finiteNum(s.requests);
      a.tokens += finiteNum(s.promptTokens) + finiteNum(s.completionTokens);
      const pc = byAgentPc[knownAgent(s.agent)];
      pc.promptTokens += finiteNum(s.promptTokens);
      pc.completionTokens += finiteNum(s.completionTokens);
    }
  }
  return {
    turns: [...visible].reverse(),
    turnCount: visible.length,
    totalRequests,
    totalTokens,
    totalCachedTokens,
    byAgent,
    byAgentPc,
    costUsd: 0, // free tiers only — cost is always $0
  };
}
