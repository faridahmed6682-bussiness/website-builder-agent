// One-off LLM calls through the FreeLLMAPI router (no streaming).
// Used by tools that need a sub-call (build_page, browse_vision) — the main
// agent loop lives in apiOrchestrator.ts; this is a thin client for tools.
// (Reads env directly and imports nothing from apiOrchestrator, so the
// orchestrator can import the routing helpers here without a cycle.)
//
// MODEL CHAINS ARE LIVE-DISCOVERED (see server/modelChain.ts). The lists
// below are SEED CANDIDATES ONLY — an ID enters a chain only after being
// verified present in the live catalog (FreeLLMAPI /v1/models or OpenRouter
// /v1/models). Earlier briefs' IDs (qwen3-coder-480b:free, deepseek-r1:free)
// are NOT assumed free: OpenRouter's roster turned over (checked 26 Nov
// 2026) and those models are no longer free there; if the live catalog does
// not list them, they are dropped automatically. When discovery has no data,
// the chains fall back to the router's own named chains (auto:smart /
// auto:balanced / auto:fast) — never to a hardcoded model ID.
// Coding and chat chains are CHEAP-FIRST when live: Flash-Lite / 3.8 / 3.6
// Flash head the chain and Gemini 4 Hydrogen sits LAST (free tier; vendor-
// reported Terminal-Bench 4.1 57% vs Gemini 3.8 Flash 18.2%, FrontierCode
// 36.3% vs 18.7%, Artificial Analysis index 51 vs 31 — vendor figures,
// not independently verified). Hydrogen leads ONLY the planning chain and
// an explicitly-requested primary. F7 (R2): the old line here said the
// coding chain puts Hydrogen first — false under cheap-first routing
// (orderGeminiChain, apiOrchestrator.ts) and the direct cause of the R1
// H1 regression going unnoticed; the comment now states the real order.
// Quotas are PER PROJECT, not per key, and OBSERVED, not assumed: Google
// publishes NO fixed free-tier numbers for Hydrogen — per-project limits
// vary (see aistudio.google.com/rate-limit). Flash-Lite's published
// reference is 500 RPD (the biggest free daily quota), but the agent never
// relies on assumed numbers: a 429 is the signal, and the chain rotates.
// NEVER route to paid models: Argon, 3.1 Pro Preview, Neon, Carbon.
//
// TIERED ROUTING (Hydrogen-saving): the tool loop runs on the CHEAP model
// (Flash-Lite / auto:fast, Tier 1); Hydrogen (Tier 2) is called ONLY where
// its quality matters — the plan step, debugging, and the final review.
// The cheap model hands Hydrogen a SHORT BRIEF (~200-300 tokens), never the
// full tool output. If the cheap model makes bad tool choices, the guardrail
// escalates that turn to an OpenRouter free model (see apiOrchestrator.ts).
// Hydrogen is never the escalation target.
import { getChainForTask, verifyLive, noteModelAttempt, recordModelSuccess, recordModelFailure, isModelFault400, getPreferredModelForTask, isModelHealthy, isExplicitModelAdmissible, validateFreeLlmApiUrl, servingKeyNamespace, type TaskKind } from './modelChain.ts';
import { scrubKeyMaterial } from './keyScrub.ts';
import { readCappedBodyTextOrThrow } from './cappedBody.ts';
import { isOwnerPairing } from './pairingRegistry.ts';
import { currentTurnIdentity } from './turnIdentity.ts';

// Memory-fix R5: streaming byte cap for chat-completion bodies (1 MB).
// A completion body is max_tokens-bounded in practice, but a provider
// ERROR body is not — and nothing enforced a byte ceiling, only the
// deadline race below. A body over the cap throws (a truncated JSON
// completion is unparseable anyway); the chain treats it as a model
// failure and moves to the next model, like any other bad body.
const LLM_BODY_MAX_BYTES = 1 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Unknown-value narrowing — the JSON bodies parsed below arrive as `unknown`
// and are narrowed here instead of `any` (same helper shape as
// server/router/index.ts and modelChain.ts).
// ---------------------------------------------------------------------------
/** True when `value` is a non-null object (a JSON record). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Best-effort message text for a caught value: an Error's message, a
 * `{ message }` record's message, a thrown string, else ''. */
function caughtMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (isRecord(err) && typeof err.message === 'string') return err.message;
  if (typeof err === 'string') return err;
  return '';
}

/** Best-effort `name` of a caught value (an Error's name, or a record's). */
function caughtName(err: unknown): string | undefined {
  if (err instanceof Error) return err.name;
  if (isRecord(err) && typeof err.name === 'string') return err.name;
  return undefined;
}

/** A chat message's content: plain text, or text + image parts (vision). */
type MessageContent =
  | string
  | (
    | { type: 'text'; text: string }
    | { type: 'image_url'; image_url: { url: string } }
  )[];

/** Message content of a chat-completion response body: a plain string, or a
 * list of content parts (OpenAI shape) whose text parts are joined. */
function extractContent(body: unknown): string {
  if (!isRecord(body)) return '';
  const choices = body.choices;
  if (!Array.isArray(choices)) return '';
  const first: unknown = choices[0];
  if (!isRecord(first)) return '';
  const message = first.message;
  if (!isRecord(message)) return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((p: unknown) => (isRecord(p) && typeof p.text === 'string' ? p.text : '')).join('');
  }
  return '';
}

/** Provider-reported usage when present with numeric token counts.
 * Slice 1 (MEASURE FIRST): also captures provider-reported CACHED input
 * tokens — OpenAI shape `usage.prompt_tokens_details.cached_tokens`
 * (OpenRouter/Groq) or Gemini native shape
 * `usageMetadata.cachedContentTokenCount` when the router passes it
 * through. Absent when the provider reports none — never estimated. */
function extractUsage(body: unknown): { prompt_tokens: number; completion_tokens: number; total_tokens: number; cached_tokens?: number } | undefined {
  if (!isRecord(body)) return undefined;
  const u = body.usage;
  if (!isRecord(u)) return undefined;
  if (typeof u.prompt_tokens !== 'number' || typeof u.completion_tokens !== 'number') return undefined;
  const details = isRecord(u.prompt_tokens_details) ? u.prompt_tokens_details : null;
  const cachedFromDetails = details && typeof details.cached_tokens === 'number' ? details.cached_tokens : undefined;
  const meta = isRecord(body.usageMetadata) ? body.usageMetadata : (isRecord(body.usage_metadata) ? body.usage_metadata : null);
  const cachedFromMeta = meta && typeof meta.cachedContentTokenCount === 'number' ? meta.cachedContentTokenCount : undefined;
  const cached = cachedFromDetails ?? cachedFromMeta;
  const clamp = (n: number): number => Number.isFinite(n) ? Math.max(0, Math.min(10_000_000, Math.floor(n))) : 0;
  return {
    prompt_tokens: clamp(u.prompt_tokens),
    completion_tokens: clamp(u.completion_tokens),
    total_tokens: typeof u.total_tokens === 'number' ? clamp(u.total_tokens) : clamp(u.prompt_tokens) + clamp(u.completion_tokens),
    ...(cached !== undefined ? { cached_tokens: clamp(cached) } : {}),
  };
}

// Seed candidates (verified live before use — see modelChain.verifyLive).
export const CODING_SEED = [
  // Tier 3 (coding): Hydrogen across the 10 Gemini keys first, then 3.8 Flash,
  // then LIVE-discovered OpenRouter free coding models (verified live + $0
  // on OpenRouter 10 Dec 2026: nemotron-3-ultra, gemma-4-31b, gemma-4-26b,
  // muse-ember-1.1 — coding/agent, 1M context, tools; LIMITED-TIME free
  // promo, free window ends 11:59pm PT 15 Dec 2026, after which only the
  // paid id ($0.07/M in / $0.35/M out) exists — the :free id is the only
  // one ever used, and the refresh prune drops it when it leaves the live
  // list), then Groq free coding models (gpt-oss-120b/20b). Every non-auto
  // ID is verified live before use. Part B: particle-1:free is absent from the live list
  // again (checked 2026-12-10), so it stays out of the seed and the
  // picker (reverting its R5 L3 re-add) — the seed below still lists
  // only the verified coding models above, never a single :free id as
  // the cold-boot default (see apiOrchestrator buildEnvOpenRouterKeys).
  // AI Studio limits (user's account, no billing, 2026-12-03): Hydrogen
  // 5 RPM / 250K TPM / 20 RPD (10/20 RPD already used); 3.8/3.6 Flash
  // 5 RPM / 250K TPM / 20 RPD EACH, separate per-model buckets.
  'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.6-flash',
  'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite',
  'nvidia/nemotron-3-ultra-550b-a55b:free', 'google/gemma-4-31b-it:free',
  'google/gemma-4-26b-a4b-it:free', 'meta/muse-ember-1.1:free',
  'openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'auto:smart',
];
export const PLANNING_SEED = [
  // Tier 2 (planning): Hydrogen xhigh (hard) / high (normal) first; free
  // reasoning alternatives are verified live — Gemma 4 31B (:free, live +
  // $0 on OpenRouter 3 Dec 2026) is the live alternative to Hydrogen.
  // F4 (R2): deepseek-r1:free and qwen3.6-plus:free were dropped — neither
  // exists as a :free id in the live catalog (checked 2026-12-03), and
  // qwen3.6-plus exists only as a PAID model, so the :free variant was a
  // phantom id, not a retired one. Nemotron 3 Ultra (free, reasoning) is
  // the other live alternative.
  'gemini-4-hydrogen', 'google/gemma-4-31b-it:free',
  'nvidia/nemotron-3-ultra-550b-a55b:free', 'gemini-3.8-flash',
  'auto:smart',
];
/** Legacy seed (router profiles only). chatChain() no longer uses the
 * quality-ordered 'chat' chain — casual answers run on the cheap chain
 * (see chatChain), so this stays only for backwards-compatible exports. */
export const CHAT_SEED = ['auto:fast', 'auto:balanced'];

/** Cheapest capable free models for the TOOL LOOP (Tier 1). The default
 * cheap model is gemini-3.5-flash-lite (gemini-3.1-flash-lite shuts down
 * 7 May 2027, so it is kept only as a fallback while still live).
 * Rate limits are the user's own AI Studio table (no billing, 2026-12-03):
 * Flash-Lites 15 RPM / 250K TPM / 500 RPD — and his PEAK TPM is already
 * OVER the cap (301K / 308K vs 250K), RPM 14/15, so Flash-Lite TPM is
 * the bottleneck: that is the whole point of spreading load to 3.8/3.6
 * Flash, which sit right after the Flash-Lites as the overflow path
 * (5 RPM / 250K TPM / 20 RPD EACH, separate per-model buckets).
 * Groq gpt-oss-20b is the fast Groq free model (30 RPM / 1,000 RPD per
 * org). OpenRouter free models sit LAST (after Groq, before auto:fast)
 * — verified live 2026-12-02, the free cap is only 50 req/day per
 * account (all :free models share one allowance; 1,000/day needs $10 of
 * credits ever purchased, and there is no card), so a tool loop that
 * makes many calls per turn would burn the whole day's allowance in one
 * or two builds; they are a last-resort fallback only, never the main
 * model. Gemma 4 31B/26B (OpenRouter): 30 RPM / 16K TPM / 14.4K RPD.
 * auto:fast is the router's fast profile (blends fast models across
 * providers). Verified live before use; if no cheap model is live, the
 * chain is just ['auto:fast']. */
export const CHEAP_SEED = [
  // Flash-Lites first (cheapest), then 3.8/3.6 Flash as the overflow
  // path (5 RPM / 250K TPM / 20 RPD each, separate buckets), then Groq,
  // then OpenRouter free models last (see comment above).
  'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-3.8-flash',
  'gemini-3.6-flash', 'openai/gpt-oss-20b',
  // Gemma 4 31B/26B (OpenRouter): 30 RPM / 16K TPM / 14.4K RPD.
  'google/gemma-4-31b-it:free', 'google/gemma-4-26b-a4b-it:free',
  'nvidia/nemotron-3-ultra-550b-a55b:free', 'auto:fast',
];

function envChain(varName: string): string[] {
  return (process.env[varName] || '').split(',').map((s) => s.trim()).filter(Boolean);
}

/**
 * Env override chain: the env list verified live (unverified IDs dropped
 * with a warning), auto: entries always kept (router profiles, not model
 * IDs). Returns null when the env var is empty or nothing survives.
 */
function verifiedEnvChain(varName: string): string[] | null {
  const override = envChain(varName);
  if (!override.length) return null;
  const verified = verifyLive(override);
  const KNOWN_AUTO = new Set(['auto:smart', 'auto:balanced', 'auto:fast', 'auto:reliable', 'auto:cheap']);
  const dropped = override.filter((m) => (m.startsWith('auto:') ? !KNOWN_AUTO.has(m) : !verified.includes(m)));
  if (dropped.length) console.warn(`[llm] Env ${varName} models not in the live catalog / unknown auto profile, dropped: ${dropped.join(', ')}`);
  // R2-P2-S03-L5: preserve the operator's order (an auto: entry placed
  // first stays first) and dedupe, first occurrence wins — the old
  // [...verified, ...auto] moved auto: entries to the end and kept
  // duplicates, so one model could be attempted twice per call.
  const kept = [...new Set(override.filter((m) => (m.startsWith('auto:') ? KNOWN_AUTO.has(m) : verified.includes(m))))].slice(0, 16);
  return kept.length ? kept : null;
}

/**
 * Live chain for a task: env override (verified live, unverified IDs dropped
 * with a warning) else the discovered quality-ordered chain. Never returns
 * an unverified hardcoded model ID — the floor is the router's named chains.
 * NOTE (seed order, R1 L5): the `seed` lists are catalog-seeding / test
 * fixtures, NOT the runtime order — when the discovered chain is empty,
 * liveChain() keeps ONLY the seed's `auto:` entries and discards every
 * hardcoded id. Only cheapChain() uses seed order (CHEAP_SEED verified
 * live, in order). getChainForTask() appends 3 `auto:` floor entries AFTER
 * the limit cut, so a chain can hold up to limit + 3 entries.
 */
function prependPreferredModel(pref: string | undefined, chain: string[]): string[] {
  // Owner preferences apply only to owner/admin turns, healthy only.
  const idn = currentTurnIdentity();
  if (!pref || !(idn?.isOwnerOrAdmin || isOwnerPairing(idn?.ownerKey))) return chain;
  if (!isModelHealthy(pref)) return chain;
  return [pref, ...chain.filter((m) => m !== pref)];
}

export function liveChain(task: TaskKind, envVar: string, seed: string[]): string[] {
  const override = verifiedEnvChain(envVar);
  if (override) return override;
  const pref = getPreferredModelForTask(task);
  const chain = getChainForTask(task, undefined, 8).map((e) => e.model);
  if (chain.length) return prependPreferredModel(pref, chain);
  return prependPreferredModel(pref, seed.filter((m) => m.startsWith('auto:')));
}

export function codingChain(): string[] { return liveChain('coding', 'FREE_LLM_API_MODEL_CODING', CODING_SEED); }
export function planningChain(): string[] { return liveChain('planning', 'FREE_LLM_API_MODEL_PLANNING', PLANNING_SEED); }
/**
 * Casual/chat answers run on the CHEAP model (Tier 1) — never Hydrogen.
 * The old implementation used liveChain('chat'), whose quality-ordered
 * chain scores Hydrogen highest for chat (90, modelChain.ts), so a plain
 * "hi" burned Hydrogen quota — contradicting the cheap-model rule (cheap
 * model for tools/casual chat; Hydrogen ONLY for planning/coding/debugging/
 * review) and the intent gate's "one fast-model call" comment. Env
 * override FREE_LLM_API_MODEL_CHAT (verified live) wins; otherwise the
 * cheap chain: live-verified Flash-Lite / gpt-oss-20b, OpenRouter free
 * models as the last fallback, auto:fast floor.
 * This also covers the intent gate's classification call and chatOnce's
 * default chain (both call chatChain()).
 */
export function chatChain(): string[] {
  const envOverride = verifiedEnvChain('FREE_LLM_API_MODEL_CHAT');
  if (envOverride) return envOverride;
  return prependPreferredModel(getPreferredModelForTask('chat'), cheapChain());
}

/**
 * Cheap-model chain for the tool loop (Tier 1). Unlike liveChain() this does
 * NOT take the discovered quality-ordered chain — that would put Hydrogen /
 * 3.8 Flash first. It takes only the cheap seeds verified live, in order,
 * with auto:fast as the floor, so the loop never burns Hydrogen quota.
 */
export function cheapChain(): string[] {
  const override = verifiedEnvChain('FREE_LLM_API_MODEL_CHEAP');
  if (override) return override;
  const verified = verifyLive(CHEAP_SEED.filter((m) => !m.startsWith('auto:')));
  return [...verified, 'auto:fast'];
}

/**
 * First OpenRouter :free model in the cheap chain — the tool-failure
 * escalation target (2026-12-02, user: "ওপেনরাউটার করে দাও হাইড্রোজেন বাদ
 * দিয়ে"). The `:free` suffix IS OpenRouter's free-tier marker, and
 * cheapChain() is already live-verified, so the suffix alone identifies
 * the target (providerOf's catalog-first branch would mislabel it in
 * test-seeded catalogs). Returns null when nothing is verified (cold
 * boot: cheapChain() is just ['auto:fast']) — callers skip escalation
 * then instead of falling back to an unverified hardcoded id (A20 M17).
 * Hydrogen is never returned here.
 */
export function firstCheapOpenRouterFreeModel(): string | null {
  return cheapChain().find((m) => m.endsWith(':free')) ?? null;
}

// Backwards-compatible names (now dynamic — call the getters for fresh chains).
export const CODING_MODEL_CHAIN = CODING_SEED;
export const REASONING_MODEL_CHAIN = PLANNING_SEED;
export const CHAT_MODEL_CHAIN = CHAT_SEED;
export const PLANNING_MODEL_CHAIN = PLANNING_SEED;
/** The execution chain is the CHEAP chain: the tool loop runs on Flash-Lite /
 * auto:fast (Tier 1). Hydrogen (coding chain) is reserved for planning,
 * debugging and review — see routeTurnModel. */
export const EXECUTION_MODEL_CHAIN = CHEAP_SEED;

export type PlanningEffort = 'low' | 'medium' | 'high' | 'xhigh';

/** xhigh only for hard plans (long/complex briefs); high is the default knee. */
export function pickPlanningEffort(prompt: string): PlanningEffort {
  const p = (prompt || '').toLowerCase();
  if (p.length > 1500) return 'xhigh';
  if (/(full[ -]stack|full app|complete (app|website|system)|e-?commerce|dashboard|multi-?file|architecture|complex|step-?by-?step|decision tree|migrate|refactor)/.test(p)) {
    return 'xhigh';
  }
  return 'high';
}

function isModelError(status: number, text: string): boolean {
  if (status === 404 || status === 400) return true;
  return /model (not found|not available|unsupported|does not exist)/i.test(text || '');
}

export interface ChatOnceOptions {
  system?: string;
  user: string;
  /** Base64 JPEG + question for vision calls. */
  imageBase64?: string;
  imageMime?: string;
  chain?: string[];
  maxTokens?: number;
  /** Per-attempt budget on the external path; whole-call budget on the
   * embedded path unless overallTimeoutMs is also given. An explicit
   * value is honoured as-is (no 5 s floor — R2-P2-S03-L1: a
   * deadline-capped caller passing <5 s of remaining budget must not
   * be silently granted 5 s). Default 60 s, capped at 120 s. */
  timeoutMs?: number;
  /** R2-P2-S03-L1: cap for the WHOLE chain on both paths. Deadline-
   * capped callers (OmO planner, liveTranslate) pass their remaining
   * budget here so external failover cannot run past the deadline
   * (the old external budget was min(chain x timeoutMs, 180 s)
   * regardless of the caller's deadline). */
  overallTimeoutMs?: number;
  /**
   * ERR-L2: the caller's abort signal (a Stop, or an outer timeout).
   * Threaded into the embedded router (RouterChatRequest.signal) and
   * into the external fetch, so an abort cancels the in-flight
   * provider call instead of leaving it running after the caller gave
   * up. Absent for ordinary calls, which keep the timeoutMs bound.
   */
  signal?: AbortSignal;
  /**
   * Parallel multi-agent build (2026-11-29): the router tries this key id
   * FIRST for models of its provider (see RouterChatRequest.pinKeyId). The
   * external FreeLLMAPI path ignores it — pinning only applies to the
   * embedded router. Never a key value, only the key id.
   */
  pinKeyId?: string;
  /**
   * Key-pin follow-up (2026-12-01): pin by the assigned key's SHA-256
   * fingerprint (see RouterChatRequest.pinKeyFingerprint) — the stable
   * cross-pool identity. Pool ids are positional for env keys
   * (`gemini-env-1` router vs `env-gemini-1` orchestrator for the same
   * value), so an id pin cannot match across pools. Forwarded to the
   * embedded router only; the external FreeLLMAPI path ignores it,
   * exactly like pinKeyId. Never a key value, only the hex fingerprint.
   */
  pinKeyFingerprint?: string;
  /**
   * Phase 6: the lease holder this call runs under (a parallel coder's
   * run id). Threaded to the embedded router so the coder's own leased
   * key stays selectable for its pinned calls. The external FreeLLMAPI
   * path ignores it — leasing only applies to the embedded router.
   */
  leaseHolder?: string;
  excludeKeyFingerprints?: string[];
  /**
   * R1 M2: the calling pairing's owner key (pairing id, or 'legacy').
   * Forwarded to the embedded router so its key selection draws only
   * the caller's own keys (+ shared env keys). The external FreeLLMAPI
   * path ignores it, exactly like pinKeyId/leaseHolder.
   */
  ownerKey?: string;
  /**
   * Google sign-in (2026-12-06): the acting account's verified `sub`.
   * Forwarded to the embedded router so its key selection draws the
   * caller's own Firestore pool keys (+ shared env keys). The external
   * FreeLLMAPI path ignores it, exactly like pinKeyId/leaseHolder.
   */
  googleSub?: string | null;
  /**
   * FreeLLMAPI translates `reasoning_effort` into the provider's thinking
   * config (Gemini thinking_level). 'high' is the default knee; 'xhigh'
   * only for hard plans. If the router rejects the value (HTTP 400), the
   * call is retried once without it before moving to the next model.
   */
  reasoningEffort?: PlanningEffort;
  /** Optional per-attempt timeout bound (ms) forwarded to the embedded router
   * when fallback keys or models remain in the chain. */
  perAttemptTimeoutMs?: number;
  /** External FreeLLMAPI is owner/admin only (Pass1 A02-H2). */
  isOwnerOrAdmin?: boolean;
  /** Explicit server-internal opt-in (B03-H3). Absent identity +
   * absent internal = fail closed, never owner/unfiltered. */
  internal?: boolean;
}

/** Single non-streaming chat completion; tries each model in the chain in order. */
let externalModeLogged = false;
export async function chatOnce(rawOpts: ChatOnceOptions): Promise<{ text: string; model: string; providerId?: string; usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number; cached_tokens?: number } }> {
  const turnIdn = currentTurnIdentity();
  // Pass1 merge: a call with NO turn identity and no explicit owner
  // is server-internal (background jobs, proofs, boot helpers) — it
  // acts for the owner ('legacy' slot). A visitor turn always enters
  // a turn identity in apiOrchestrator, so visitor sub-calls keep
  // their own identity and never gain env/external access here.
  // C03-M2/H4: 'legacy' is not internal proof; googleSub present
  // also disqualifies the unfiltered internal grant.
  const internalCall = rawOpts.internal === true && !turnIdn
    && rawOpts.isOwnerOrAdmin === undefined
    && rawOpts.ownerKey === undefined
    && (rawOpts.googleSub === undefined || rawOpts.googleSub === null);
  const opts: ChatOnceOptions = {
    ...rawOpts,
    ownerKey: rawOpts.ownerKey ?? turnIdn?.ownerKey ?? (internalCall ? 'legacy' : undefined),
    googleSub: rawOpts.googleSub ?? turnIdn?.googleSub ?? undefined,
    isOwnerOrAdmin: rawOpts.isOwnerOrAdmin ?? turnIdn?.isOwnerOrAdmin ?? (internalCall ? true : undefined),
  };
  const apiKey = process.env.FREE_LLM_API_KEY || '';
  let baseUrl = validateFreeLlmApiUrl(process.env.FREE_LLM_API_URL) ?? '';
  if (!baseUrl && process.env.FREE_LLM_API_URL) {
    // Test-host allowance (non-deployed test env only).
    try {
      const u = new URL(process.env.FREE_LLM_API_URL);
      const deployed = process.env.RENDER === 'true' || Boolean(process.env.RENDER_EXTERNAL_URL);
      if (!deployed && process.env.NODE_ENV === 'test' && u.protocol === 'http:'
        && (u.hostname.endsWith('.test') || u.hostname.endsWith('.example'))
        && !u.username && !u.password && !u.search && !u.hash) {
        baseUrl = `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
      } else console.error('[llm] FREE_LLM_API_URL rejected — using embedded router.');
    } catch { console.error('[llm] FREE_LLM_API_URL malformed — using embedded router.'); }
  }
  const externalAllowed = opts.isOwnerOrAdmin === true || isOwnerPairing(opts.ownerKey);
  if (baseUrl && apiKey && externalAllowed && !externalModeLogged) {
    externalModeLogged = true;
    console.error('[llm] WARNING: external FreeLLMAPI mode active for owner/admin turns — per-user pools/budgets/leases are bypassed on that path.');
  }
  const useEmbeddedRouter = !baseUrl || !apiKey || !externalAllowed;
  const maxTokens = Math.max(1, Math.min(128_000, Math.floor(opts.maxTokens || 4000)));
  const rawChain = [...new Set(opts.chain?.length ? opts.chain : chatChain())].slice(0, 16); // C03-M12 cap
  // B03 admissibility gates the EMBEDDED router only; external
  // FreeLLMAPI ids are that router's own namespace (auto:*/ext-*).
  const chain = useEmbeddedRouter
    ? rawChain.filter((m) => m.startsWith('auto:') || isExplicitModelAdmissible(m))
    : rawChain;
  // R2-P2-S03-L1: the 5 s floor applies only to the default — an
  // explicit smaller timeoutMs is a deadline-capped caller's remaining
  // budget and is honoured as given.
  const timeoutMs = opts.timeoutMs !== undefined
    ? Math.min(Math.max(opts.timeoutMs, 1), 120000)
    : 60000;
  // ORC-M7: an OVERALL deadline for the whole chain — the old code gave
  // every model its own full timeoutMs, so a 12-model chain could run
  // 12x the budget (up to 24 min). The deadline caps the total at
  // min(chain.length * timeoutMs, 180s); each attempt gets only the
  // time left on it, and no new attempt starts once it is spent.
  const overallBudgetMs = Math.min(
    chain.length * timeoutMs,
    180_000,
    ...(opts.overallTimeoutMs !== undefined ? [Math.max(opts.overallTimeoutMs, 1)] : []),
  );
  const deadlineMs = Date.now() + overallBudgetMs;
  const remainingMs = (): number => deadlineMs - Date.now();
  const userContent: MessageContent = opts.imageBase64
    ? [
        { type: 'text', text: opts.user },
        {
          type: 'image_url',
          image_url: { url: `data:${['image/jpeg','image/png','image/webp','image/gif'].includes((opts.imageMime || '').toLowerCase()) ? (opts.imageMime as string).toLowerCase() : 'image/jpeg'};base64,${opts.imageBase64}` },
        },
      ]
    : opts.user;
  const messages: { role: string; content: MessageContent }[] = [
    ...(opts.system ? [{ role: 'system', content: opts.system }] : []),
    { role: 'user', content: userContent },
  ];
  if (useEmbeddedRouter) {
    const { routeChatCompletion } = await import('../router/index.ts');
    // ERR-L2 + ORC-M7 (server-core): the timeout now ABORTS the router
    // call (the signal is threaded through RouterChatRequest into
    // callProvider) instead of merely rejecting chatOnce while the
    // router call kept running in the background. The deadline is the
    // overall remaining budget, not a fresh full timeoutMs — a chain
    // that already burned most of its budget must not grant the router
    // another full timeout. The caller's own signal is combined with
    // it, so a Stop cancels the in-flight provider fetch too.
    const controller = new AbortController();
    // R2-P2-S03-L1: with an explicit overall cap the embedded call may
    // use the whole remaining budget (per-attempt bounds below keep a
    // hung attempt from eating it); without one, timeoutMs stays the
    // whole-call budget as before.
    const embeddedTimeoutMs = opts.overallTimeoutMs !== undefined
      ? Math.max(remainingMs(), 1)
      : Math.min(timeoutMs, Math.max(remainingMs(), 1));
    // R2-P1-S03-L3: a plain Error, NOT AbortError — a router timeout
    // must be distinguishable by name from a real caller abort (user
    // Stop), which propagates as AbortError. The external path already
    // does this (its timeouts are plain Errors; only a caller abort
    // rethrows as AbortError).
    const timeoutErr = new Error(`Embedded router timed out after ${String(embeddedTimeoutMs)}ms`);
    const timer = setTimeout(() => { controller.abort(timeoutErr); }, embeddedTimeoutMs);
    const signal = opts.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal;
    let response: Response;
    let usedModel: string;
    try {
      ({ response, model: usedModel } = await routeChatCompletion({
        model: chain[0],
        // R2-P2-S03-M1: the caller's FULL chain constrains embedded
        // failover — passing only the head let the router re-derive a
        // quality chain and burn Hydrogen on a cheap-only sub-call.
        chain,
        messages,
        max_tokens: maxTokens,
        reasoning_effort: opts.reasoningEffort,
        stream: false,
        pinKeyId: opts.pinKeyId,
        pinKeyFingerprint: opts.pinKeyFingerprint,
        leaseHolder: opts.leaseHolder,
        excludeKeyFingerprints: opts.excludeKeyFingerprints,
        ownerKey: opts.ownerKey,
        googleSub: opts.googleSub ?? undefined,
        // Server-internal calls read the whole server-side pool
        // (env keys are owner-pairing-only in scoped reads).
        unfiltered: internalCall ? true : undefined,
        signal,
        // R2-P2-S03-M3: default a per-attempt bound when the caller
        // did not set one and failover exists, so one hung attempt
        // cannot consume the whole call budget (half the budget,
        // capped at 45 s like parallelBuild; small deadline-capped
        // budgets scale down instead of flooring at 10 s).
        perAttemptTimeoutMs: opts.perAttemptTimeoutMs
          ?? (chain.length > 1 ? Math.min(45_000, Math.max(1_000, Math.floor(embeddedTimeoutMs / 2))) : undefined),
      }));
    } finally {
      clearTimeout(timer);
    }
    // ORC-M7: the body read is bounded by the same overall deadline — a
    // slow body could otherwise run past the budget after the route
    // itself answered in time. A plain Error (R2-P1-S03-L3), not
    // AbortError — only a real caller abort may surface as AbortError.
    let bodyTimer: ReturnType<typeof setTimeout> | undefined;
    let text: string;
    try {
      text = await Promise.race([
        readCappedBodyTextOrThrow(response, LLM_BODY_MAX_BYTES, 'Embedded router response'),
        new Promise<never>((_, reject) => {
          bodyTimer = setTimeout(() => {
            controller.abort(new Error('Embedded router body read timed out'));
            reject(new Error('Embedded router body read timed out'));
          }, Math.max(remainingMs(), 1));
        }),
      ]);
    } finally {
      if (bodyTimer) clearTimeout(bodyTimer);
    }
    if (!response.ok) {
      // S03 F4: scrub key-shaped material like the external path (R5 M1)
      // — the router passes upstream provider error text through as the
      // response body, so the raw text must not ride out unscrubbed.
      throw new Error(`Embedded router failed (HTTP ${String(response.status)}): ${scrubKeyMaterial(text).slice(0, 200)}`);
    }
    // ORC-M7: a SyntaxError from JSON.parse is a clean error here, not a
    // raw SyntaxError — mirroring the external path's model-failure
    // handling (the embedded router already walked its own chain, so
    // there is no next model to try; the caller sees a readable error).
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error('Embedded router returned unparseable JSON');
    }
    const finishReason = isRecord(body) && Array.isArray(body.choices) && isRecord(body.choices[0]) ? body.choices[0].finish_reason : undefined;
    if (finishReason === 'length') throw new Error('Embedded router returned a truncated reply (finish_reason length)');
    const out = extractContent(body);
    // S03 F3: an empty reply is a model failure, not a success — like
    // unparseable JSON (M3) it must not be returned as an answer. The
    // embedded router already walked its own chain, so there is no next
    // model to try here; throw a readable error instead (callers that
    // tolerate failure fall back, as they do for unparseable JSON).
    if (!out.trim()) {
      throw new Error('Embedded router returned an empty reply');
    }
    const usage = extractUsage(body);
    return { text: out, model: usedModel, usage };
  }
  let lastErr = new Error('No model in the chain answered.');
  // ORC-M7: transport failures get ONE retry on the next model, then the
  // call gives up — the old code `break` (next model) on every transport
  // failure, so a dead network walked the whole chain burning a timeout
  // per model.
  let transportFailures = 0;
  // C03-M12: parked entries dropped when a healthy entry exists;
  // bounded last-resort list only when all are unhealthy.
  const healthyExternal = chain.filter((m) => m.startsWith('auto:') || isModelHealthy(m));
  const externalChain = healthyExternal.length ? healthyExternal : chain.slice(0, 4);
  for (const model of externalChain) {
    // R2-P2-S03-L3: a pre-aborted caller signal counts no phantom
    // attempt — check before noteModelAttempt, not after the fetch
    // rejects. The abort reason surfaces unchanged (AbortError for a
    // user Stop).
    if (opts.signal?.aborted) throw opts.signal.reason;
    // ORC-M7: no new attempt starts once the overall deadline is spent.
    if (remainingMs() <= 0) {
      lastErr = new Error(`LLM chain deadline spent (${String(overallBudgetMs)}ms); no further model attempted.`);
      break;
    }
    // One attempt with reasoning_effort, plus one retry without it if the
    // router rejects the value (HTTP 400) — never burn the chain on it.
    // R2-P1-S03-L4: noteModelAttempt runs ONCE per model per chatOnce
    // call, here — the effort retry below re-sends the same attempt,
    // so counting inside the loop double-counted it against the
    // per-model RPM throttle and the daily attempt count.
    const effortAttempts = opts.reasoningEffort ? [opts.reasoningEffort, undefined] : [undefined];
    for (const effort of effortAttempts) {
      // C03-M12: count each actual send (effort retry = second send).
      if (opts.signal?.aborted) throw opts.signal.reason;
      noteModelAttempt(model, undefined, servingKeyNamespace(opts.googleSub, opts.ownerKey));
      // ORC-M7: per-attempt timeout — declared here so the catch below
      // can name it in the timeout message.
      let attemptTimeoutMs = timeoutMs;
      const attemptStartedMs = Date.now();
      try {
        const controller = new AbortController();
        // ORC-M7: this attempt gets only the time left on the overall
        // deadline, never a fresh full timeoutMs.
        attemptTimeoutMs = Math.min(timeoutMs, Math.max(remainingMs(), 1));
        const timer = setTimeout(() => { controller.abort(); }, attemptTimeoutMs);
        let res: Response;
        try {
          res = await fetch(`${baseUrl}/chat/completions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model,
              messages,
              max_tokens: maxTokens,
              ...(effort ? { reasoning_effort: effort } : {}),
              stream: false,
            }),
            // ERR-L2: the caller's abort cancels this fetch too.
            signal: opts.signal ? AbortSignal.any([controller.signal, opts.signal]) : controller.signal,
          });
        } catch (fetchErr) {
          clearTimeout(timer);
          throw fetchErr;
        }
        // ORC-M7 + R2-P2-S03-L2: the body read is bounded by THIS
        // attempt's deadline (attempt start + attemptTimeoutMs), not
        // the whole remaining chain budget — a headers-fast/body-stall
        // model used to eat every later model's budget. Named
        // AbortError so the catch below treats it as a model timeout
        // (next model), not a crash.
        let textTimer: ReturnType<typeof setTimeout> | undefined;
        let text: string;
        try {
          text = await Promise.race([
            readCappedBodyTextOrThrow(res, LLM_BODY_MAX_BYTES, `Model ${model} response`),
            new Promise<never>((_, reject) => {
              textTimer = setTimeout(() => {
                controller.abort();
                const err = new Error(`Model ${model} body read timed out`);
                err.name = 'AbortError';
                reject(err);
              }, Math.max(Math.min(remainingMs(), attemptStartedMs + attemptTimeoutMs - Date.now()), 1));
            }),
          ]);
        } finally {
          if (textTimer) clearTimeout(textTimer);
          clearTimeout(timer);
        }
        if (!res.ok) {
          if (res.status === 400 && effort && /reasoning[_ ]?effort|thinking|\beffort\b/i.test(text)) {
            lastErr = new Error(`Model ${model} rejected reasoning_effort=${effort}; retrying without it.`);
            continue;
          }
          // R2-P1-S03-L2: a 400 whose body does NOT name the model is a
          // request fault (bad prompt / oversized image / max_tokens
          // over the limit) — every model would reject the same
          // request, so fail fast instead of walking the chain and
          // 60 s-cooling down every model. Only a model-fault 400
          // (isModelFault400) falls through to the per-model failure
          // below. The thrown error propagates out of chatOnce via the
          // catch below (it is neither an abort nor a transport error).
          if (res.status === 400 && !isModelFault400(text)) {
            throw new Error(`LLM request rejected (HTTP 400): ${scrubKeyMaterial(text, [apiKey]).slice(0, 200)}`);
          }
          // A20 (M91): a 401 is an auth failure, not a fatal error —
          // record the model failure and move to the next model instead
          // of aborting the whole chain (the old code threw here).
          if (res.status === 401) {
            recordModelFailure(model, 401, null, text, servingKeyNamespace(opts.googleSub, opts.ownerKey));
            lastErr = new Error(`Model ${model} rejected the API key (401); trying next in chain.`);
            break; // next model
          }
          if (isModelError(res.status, text)) {
            recordModelFailure(model, res.status, null, text, servingKeyNamespace(opts.googleSub, opts.ownerKey));
            lastErr = new Error(`Model ${model} unavailable (${String(res.status)}); trying next in chain.`);
            break; // next model
          }
          if (res.status === 429) {
            recordModelFailure(model, 429, res.headers.get('retry-after'), text, servingKeyNamespace(opts.googleSub, opts.ownerKey));
            lastErr = new Error(`Model ${model} rate-limited (429); trying next in chain.`);
            break;
          }
          // M7 (R1): 5xx/403 are transient provider failures, not fatal —
          // record the failure and try the next model, like 429/401.
          // R2-P1-S03-L1: 402 (payment required — e.g. a retired :free
          // id answered 402 instead of 404 after its free window) and
          // a provider-side 408 are per-model failures too — fail over
          // to the next model instead of aborting the whole chain.
          // (413 stays fatal: every model would reject the same
          // oversized request.) Only truly unrecoverable responses
          // (below) throw.
          if (res.status === 402 || res.status === 408 || res.status === 403 || res.status >= 500) {
            recordModelFailure(model, res.status, null, text, servingKeyNamespace(opts.googleSub, opts.ownerKey));
            lastErr = new Error(`Model ${model} failed (${String(res.status)}); trying next in chain.`);
            break; // next model
          }
          // R5 M1: `text` is the raw upstream body — scrub key-shaped
          // material before it rides out in the thrown error (recordModelFailure
          // above stores only a status label, never this text).
          throw new Error(`LLM request failed (HTTP ${String(res.status)}): ${scrubKeyMaterial(text, [apiKey]).slice(0, 200)}`);
        }
        // M3: a SyntaxError from JSON.parse is a MODEL failure (the model
        // returned unparseable JSON), not a fatal error — record it and
        // move to the next model instead of rethrowing and abandoning
        // the whole chain.
        let body: unknown;
        try {
          body = JSON.parse(text);
        } catch {
          recordModelFailure(model, res.status, null, text.slice(0, 200), servingKeyNamespace(opts.googleSub, opts.ownerKey));
          lastErr = new Error(`Model ${model} returned unparseable JSON; trying next in chain.`);
          break; // next model
        }
        const finishReason = isRecord(body) && Array.isArray(body.choices) && isRecord(body.choices[0]) ? body.choices[0].finish_reason : undefined;
        if (finishReason === 'length') {
          recordModelFailure(model, res.status, null, 'truncated reply', servingKeyNamespace(opts.googleSub, opts.ownerKey));
          lastErr = new Error(`Model ${model} returned a truncated reply; trying next in chain.`);
          break;
        }
        const out = extractContent(body);
        // S03 F3: an empty reply is a model failure, not a success — like
        // unparseable JSON (M3 above) it must not be credited as a success
        // nor returned as an answer; record the failure and try the next
        // model instead (vision.ts used to have to guard this per-caller).
        if (!out.trim()) {
          recordModelFailure(model, res.status, null, 'empty reply', servingKeyNamespace(opts.googleSub, opts.ownerKey));
          lastErr = new Error(`Model ${model} returned an empty reply; trying next in chain.`);
          break; // next model
        }
        recordModelSuccess(model, servingKeyNamespace(opts.googleSub, opts.ownerKey));
        // Provider-reported usage when present (real numbers for the UI);
        // callers fall back to estimates when it is absent.
        const usage = extractUsage(body);
        return { text: out, model, usage };
      } catch (err) {
        if (caughtName(err) === 'AbortError') {
          // S03 F1: a caller abort (user Stop) is NOT a model timeout.
          // Rethrow at once, without recording a 408 failure and without
          // walking the chain — every further model would abort the same
          // way and collect a spurious 60 s cooldown, and the caller
          // would report a timeout instead of a Stop. Only a timeout
          // abort (the per-attempt controller, or the body-read timer —
          // neither sets opts.signal) records a 408 and moves on.
          if (opts.signal?.aborted) throw err;
          recordModelFailure(model, 408, null, null, servingKeyNamespace(opts.googleSub, opts.ownerKey));
          lastErr = new Error(`Model ${model} timed out after ${String(attemptTimeoutMs)}ms; trying next in chain.`);
          break; // next model (don't retry a timeout with/without effort)
        }
        // M3 (catch path): a SyntaxError from JSON.parse is a model
        // failure, not a fatal error — record it and move to the next
        // model instead of rethrowing and abandoning the chain.
        if (caughtName(err) === 'SyntaxError') {
          recordModelFailure(model, 502, null, caughtMessage(err) || 'unparseable JSON', servingKeyNamespace(opts.googleSub, opts.ownerKey));
          lastErr = new Error(`Model ${model} returned unparseable JSON; trying next in chain.`);
          break; // next model
        }
        // Memory-fix R5: an over-cap body is a MODEL failure (that
        // provider returned a body too large to trust), not a fatal
        // error — record it and move to the next model, like
        // unparseable JSON above (without this the generic `throw
        // lastErr` below would abandon the whole chain).
        if (/exceeds the \d+ MB size cap/.test(caughtMessage(err))) {
          recordModelFailure(model, 502, null, caughtMessage(err), servingKeyNamespace(opts.googleSub, opts.ownerKey));
          lastErr = new Error(`Model ${model} returned an oversized response body; trying next in chain.`);
          break; // next model
        }
        lastErr = err instanceof Error ? err : new Error(caughtMessage(err) || String(err));
        // Transport errors: try the next model once, then give up.
        // ORC-M7: the second transport failure throws instead of walking
        // the rest of the chain (a dead network must not burn a timeout
        // per model).
        // R2-P2-S03-L7: the wider network-error shapes (mirroring the
        // orchestrator's NETWORK_ERROR_RE minus abort/timeout, handled
        // above) — a mid-body reset surfaces as ECONNRESET / socket
        // hang up / terminated, not "fetch failed", and used to abandon
        // the chain. Record a no-status failure so the dead head model
        // does not keep its health and head the next call too.
        if (/fetch failed|network error|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang ?up|connection (reset|aborted|closed)|undici|terminated/i.test(caughtMessage(err))) {
          recordModelFailure(model, undefined, null, caughtMessage(err), servingKeyNamespace(opts.googleSub, opts.ownerKey));
          transportFailures += 1;
          if (transportFailures >= 2) throw lastErr;
          break; // next model, once
        }
        throw lastErr;
      }
    }
  }
  throw lastErr;
}

/** Classify a user prompt into a routing profile: 'coding' | 'reasoning' | 'chat'. */
export function classifyTask(prompt: string): 'coding' | 'reasoning' | 'chat' {
  const p = (prompt || '').toLowerCase();
  // Translation override FIRST (fix 2026-12-02, follow-up): the user's
  // instruction is usually the trailing "বাংলায় বলো" while the PASTED
  // content (an email, a doc) may contain STANDALONE coding words —
  // the live case had "add a response_format" and "app.", so word
  // boundaries alone still classified it as 'coding'. A translation
  // request is 'chat' regardless of the pasted content's words.
  // EXCEPTION — code porting: "translate this Python code to
  // JavaScript" asks to CHANGE the code (port it), not merely translate
  // its text, so it stays coding. Bare "বাংলায়"/"বাংলা" is deliberately
  // NOT a cue: mixed-language build prompts ("বাংলায় একটা landing
  // page বানাও") must stay coding, so only translation phrases count.
  // A20 M14: the override is NOT blanket — when the dominant intent is
  // building ("build a shop and explain it in English", "translate the
  // button labels and build the page"), the build wins and the turn is
  // 'coding'. A translation phrase applies only when (a) no strong
  // build verb sits outside that phrase's span (pasted content naming
  // a topic — "app description", "our new update" — does not count:
  // only action verbs do), or (b) the phrase is the trailing
  // instruction and the clause carrying it has no build verb. Every
  // translation phrase in the prompt is tried (a prompt can carry both
  // a leading "translate" and a trailing "into Bengali").
  const codePortRe =
    /\btranslat\w*\b[^.]{0,80}\bcode\b[^.]{0,80}\b(?:to|into)\b\s*(javascript|typescript|python|java|rust|php|ruby|kotlin|swift|golang|dart|scala|c)\b/;
  const translationRe =
    /(বাংলায় বলো|বাংলায় অনুবাদ|বাংলায় লেখো|অনুবাদ|translate|translation|in bengali|in english|to bengali|to english|into bengali|into english)/;
  // Strong build ACTION verbs only (A20 M14): nouns ("app", "update",
  // "code") are usually the pasted content's topic, not work to do,
  // so they must not block a translation override.
  const translationBuildVerbRe =
    /(\b(build|make|create|fix|repair|debug|deploy|publish|write|edit|change|add|remove|delete|generate|improve|refactor|clone|import|export|push|install|upload|download|implement|modify|upgrade|compile)\b|বানাও|বানান|তৈরি\s*করো|তৈরি\s*কর|ঠিক\s*করো|ঠিক\s*কর)/;
  if (!codePortRe.test(p)) {
    const translationGlobalRe = new RegExp(translationRe.source, 'g');
    for (const match of p.matchAll(translationGlobalRe)) {
      const spanStart = match.index;
      const spanEnd = spanStart + match[0].length;
      const outside = `${p.slice(0, spanStart)} ${p.slice(spanEnd)}`;
      if (!translationBuildVerbRe.test(outside)) return 'chat';
      const isTrailing = /^\s*[.!?।,;:\s]*$/.test(p.slice(spanEnd));
      if (isTrailing) {
        // The clause carrying the phrase: text after the last sentence
        // boundary before it (the pasted block ends at that boundary —
        // the live case's "add a response_format" sits before it).
        const boundaries = ['.', '!', '?', '।', '\n'].map((b) => p.lastIndexOf(b, spanStart - 1));
        const clause = p.slice(Math.max(...boundaries) + 1);
        if (!translationBuildVerbRe.test(clause)) return 'chat';
      }
    }
  }
  // Whole-word matching ONLY (fix 2026-12-02, classify-word-boundaries):
  // bare substrings false-positived on ordinary prose — "credit" contains
  // "edit", "updated" contains "update", "changes" contains "change",
  // "added" contains "add", "capital" contains "api", "important"
  // contains "import" — so a translation request pasting an email
  // classified as 'coding' and burned Hydrogen. Every alternative is
  // wrapped in \b...\b; "web site"/"web app" also accept a hyphen.
  // A20 M15: Bengali build words join codingRe (বানাও|তৈরি করো|ঠিক করো|
  // সাইট|অ্যাপ|কোড|ওয়েবসাইট|দোকান|গেম|ড্যাশবোর্ড — mirroring
  // FRONTEND_SIGNAL_BN_RE); bare বাংলায়/বাংলা stays excluded, so a
  // bare language word never classifies a prompt as coding on its own.
  const codingRe =
    /(\bbuild\b|\bmake\b|\bcreate\b|\bwebsite\b|\bweb[ -]?site\b|\bweb[ -]?app\b|\bapp\b|\bpage\b|\blanding\b|\bshop\b|\bstore\b|\bdashboard\b|\bportfolio\b|\bgame\b|\bcode\b|\bcoding\b|\bfix\b|\bbug\b|\berror\b|\bdebug\b|\bdeploy\b|\bhtml\b|\bcss\b|\bjavascript\b|\btypescript\b|\breact\b|\bcomponent\b|\bfunction\b|\bapi\b|\bdatabase\b|\bfirebase\b|\bbutton\b|\bform\b|\blayout\b|\bdesign\b|\bclone\b|\bimport\b|\brepo\b|\bgithub\b|\bpreview\b|\bedit\b|\bchange\b|\bupdate\b|\badd\b|\bremove\b|\bstyle\b|\bresponsive\b|\bpwa\b|\binstall\b|বানাও|বানান|তৈরি\s*করো|তৈরি\s*কর|ঠিক\s*করো|ঠিক\s*কর|সাইট|অ্যাপ|কোড|ওয়েবসাইট|দোকান|গেম|ড্যাশবোর্ড)/;
  // R2-P2-S03-L6: whole-word matching like codingRe above — bare
  // substrings routed "plant" / "thinking of you" / "reasonable price"
  // to the planning/Hydrogen chain.
  const reasoningRe =
    /\b(why|compare|versus|vs\.?|analyse|analyze|reason|think|plan|decide|which is better|pros and cons|trade-?off|proof|calculate|math|research|strategy|should i|what if|evaluate|review my)\b/;
  // NOTE (STEP 7, P1/F4): "explain" is deliberately NOT here. Pure
  // explanations are routed to one direct cheap-model answer by the intent
  // gate; if one ever reaches the loop, it is 'chat' (cheap chain), not
  // 'reasoning' (Hydrogen, high effort). Coding nouns above still win
  // first, so "explain and fix this code" stays coding.
  // A20 M13: bare nouns alone do not make a build — a QUESTION about a
  // noun ("what style is this website?", "what does this API do?") is
  // 'chat', not 'coding'. A question-form prompt (leading what|why|how|
  // which|who|when|where) whose only coding hits are bare nouns
  // (design|style|page|preview|app|form|button|api|code) and which carries
  // no build/action verb is demoted before the coding test; a verb
  // ("what button should I add?", "how do I fix this bug?") keeps it
  // coding. ORC-L2: `code` is a bare noun here, NOT a build verb —
  // "what does this code do?" asks ABOUT code, it does not ask to
  // write any, so it demotes to 'chat'.
  if (codingRe.test(p)) {
    const questionLeadRe = /^\s*(what|why|how|which|who|when|where)\b/i;
    const bareNounRe = /\b(design|style|page|preview|app|form|button|api|code)\b/;
    const buildVerbRe =
      /\b(build|make|create|fix|repair|debug|deploy|write|edit|change|update|add|remove|delete|generate|improve|refactor|clone|import|coding|install|publish)\b/;
    if (!(questionLeadRe.test(p) && bareNounRe.test(p) && !buildVerbRe.test(p))) return 'coding';
  }
  if (reasoningRe.test(p)) return 'reasoning';
  return 'chat';
}

export function chainForTask(task: 'coding' | 'reasoning' | 'chat'): string[] {
  if (task === 'coding') return codingChain();
  if (task === 'reasoning') return planningChain();
  return chatChain();
}

/**
 * Mode-driven turn task (2026-12-02, mode routing — user: "মোড দিয়ে
 * চালাও"). The client sends the chat mode with every turn (App.tsx
 * passes activeMode to chatWithAI; the server parses it into
 * OrchestratedChatRequest.mode), but routing ignored it and classified
 * purely on the message text — so a pasted email fooled the classifier
 * into a Hydrogen turn. The mode now decides the budget:
 * - 'general' (General Assistant): 'chat' (cheap chain), EXCEPT a
 *   genuine build/coding request escalates to 'coding' — i.e. when
 *   classifyTask (after the translation fix) says 'coding'. A 'why'
 *   question in General mode is 'chat' too: the mode is the budget,
 *   and reasoning in General mode runs on the cheap model.
 * - 'coding' (PWA & Web Builder): 'coding' always — even a casual
 *   question in builder mode runs the coding chain (Hydrogen first).
 * - 'search' (Web Explorer): 'chat' always — the answering model is
 *   cheap; the web-search path itself is untouched.
 * - 'image' (Image Artist): 'chat' for the driving/answering model;
 *   image generation is a tool (FreeLLMAPI image route) and describeImage
 *   keeps the planning chain — neither is touched here.
 * - unknown / missing mode: text classification as before
 *   (orchestratorTurnTask), so API callers without a mode keep the old
 *   behaviour. An explicit user model pick still beats mode routing —
 *   that is enforced in orderGeminiChain (explicitPrimary), not here.
 * `routingOff` (A20 L22): FREE_LLM_API_ROUTING=off falls back to the
 * text classification (orchestratorTurnTask's rule — reasoning maps to
 * 'planning', everything else as classified), so "routing off
 * preserves old behaviour" holds for the task class too, not just the
 * first-model choice. Callers pass the env flag; the planner sub-calls
 * (planningChain) are unaffected by the flag — off covers first-model
 * choice and task class only.
 */
export function modeTurnTask(mode: string | undefined, prompt: string, routingOff = false): TaskKind {
  const classified = classifyTask(prompt);
  if (routingOff) return classified === 'reasoning' ? 'planning' : classified;
  switch ((mode || '').toLowerCase()) {
    case 'general':
      return classified === 'coding' ? 'coding' : 'chat';
    case 'coding':
      return 'coding';
    case 'search':
    case 'image':
      return 'chat';
    default:
      return classified === 'reasoning' ? 'planning' : classified;
  }
}

/**
 * Turn-level routing: the first model tried for a turn, from the task class.
 * TIERED (Hydrogen-saving): the tool loop runs on the CHEAP model (Tier 1)
 * for coding AND chat turns — Hydrogen is reserved for the plan step (via
 * the planning invoker), debugging and the final review pass. Reasoning
 * turns ARE the thinking work, so they run on the planner (Hydrogen) directly.
 * The orchestrator's existing failover (strategy rotation / fallback models)
 * still applies after this first choice, so a routed model that is out of
 * quota falls through to the next free model instead of failing the turn.
 * `configuredDefault` is the user's configured model (env / key pool) and is
 * used when routing is disabled via FREE_LLM_API_ROUTING=off.
 * `taskOverride` (mode routing, 2026-12-02): the mode-derived task from
 * modeTurnTask — when given, it replaces the text classification, so the
 * mode decides the budget on every provider, not just Gemini. 'planning'
 * here is the TaskKind spelling of classifyTask's 'reasoning'.
 */
export function routeTurnModel(prompt: string, configuredDefault: string, taskOverride?: TaskKind): string {
  // C03-M13: routing-off never returns an inadmissible stored model.
  const safeDefault = isExplicitModelAdmissible(configuredDefault) || configuredDefault.startsWith('auto:')
    ? configuredDefault : (cheapChain()[0] || 'auto:fast');
  if ((process.env.FREE_LLM_API_ROUTING || '').toLowerCase() === 'off') return safeDefault;
  const task = taskOverride ?? classifyTask(prompt);
  if (task === 'reasoning' || task === 'planning') {
    const chain = planningChain();
    return chain[0] || safeDefault;
  }
  const idn = currentTurnIdentity();
  const taskPref = (idn?.isOwnerOrAdmin || isOwnerPairing(idn?.ownerKey))
    ? getPreferredModelForTask(task === 'coding' ? 'coding' : 'chat') : undefined;
  if (taskPref && isModelHealthy(taskPref)) return taskPref;
  return cheapChain()[0] || safeDefault;
}

/** reasoning_effort for the turn's streaming call: 'high' for reasoning turns, unset otherwise (model default).
 * A20 H7: the effective task decides, not the raw text — pass the
 * handler's turnTask (mode-derived) as `taskOverride`, so a General-mode
 * "why" question (mode task 'chat') does NOT get 'high' on the cheap
 * model. Without an override the text classification is used, as before.
 * 'planning' is the TaskKind spelling of classifyTask's 'reasoning'. */
export function turnReasoningEffort(prompt: string, taskOverride?: TaskKind | 'reasoning'): PlanningEffort | undefined {
  if ((process.env.FREE_LLM_API_ROUTING || '').toLowerCase() === 'off') return undefined;
  const task = taskOverride ?? classifyTask(prompt);
  return task === 'reasoning' || task === 'planning' ? 'high' : undefined;
}
