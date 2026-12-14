// FreeAI keyless free tier (S1, 2026-12-13) — server-held token, static
// model chain, synthetic key configs for the existing OpenAI-compatible
// agent loop. Research: wba-freeai-findings R01–R04.
//
// Invariants (R04, non-negotiable):
// - The token lives ONLY in the FREEAI_API_TOKEN env var on the API
//   service. It is never logged, never returned to a client, never
//   written to a key store / key-state file, and never appears in an
//   error message (errors below carry status codes only, never bodies).
// - Free-tier models are a STATIC allowlist here. They must never enter
//   modelChain.ts's catalog / chains / seeds: catalog entries are
//   assumed keyed by someone's pool keys, and a FreeAI id there would
//   be attempted with Gemini/Groq/OpenRouter keys and could head the
//   owner's chains (R02 §4).
// - A free turn runs ONLY on these synthetic entries. There is no
//   fallback to owner/env keys on any FreeAI error — the orchestrator
//   guards its studio fallback and escalation paths for free turns,
//   and the pool these entries join is empty by construction
//   (eligibility requires a truly empty caller-visible pool).
// - Eligibility is decided server-side once per turn (see
//   evaluateFreeTierEligibility + the orchestrator seam). A client can
//   never set or influence it from the request body.
//
// This module imports nothing from the orchestrator (no cycles); the
// synthetic key shape is structural and assignable to KeyConfig.

import { cancelResponseBody, readCappedJson } from './cappedBody.ts';

/** Default FreeAI OpenAI-compatible base (R01). The loop's endpoint
 * normalisation appends /chat/completions to a /v1 base. */
export const FREEAI_DEFAULT_BASE_URL = 'https://www.freeai.com/api/v1';

/** Static FreeAI chains (R01 routing list, cheap allowlist per R04 §5).
 * `auto/*:free` first — FreeAI's own Auto routing moves on when a model
 * is busy and never falls back to a paid model. Bare ids after it are
 * failover entries (one synthetic key per model, so the attempt loop's
 * key rotation IS model failover).
 * Deliberately excluded: beam-contributor (contributor tier may train
 * on prompts — visitor code privacy), glyph-cluster (TTFT ~4.3 s),
 * subq-savant-1.4 (4M context, unknown cost profile).
 * NOTE: muse-ember-1.1's free window on Meta/OpenRouter ends
 * 15 Dec 2026; on FreeAI it is listed $0 — recheck this list after
 * that date (R01). The catalog is explicitly changeable. */
export const FREEAI_CODING_CHAIN: readonly string[] = Object.freeze([
  'auto/coding:free',
  'muse-ember-1.1',
  'nemotron-3.5-lightning-free',
  'flint-v1.1',
]);

export const FREEAI_CHEAP_CHAIN: readonly string[] = Object.freeze([
  'auto/chat:free',
  'nemotron-3.5-lightning-free',
  'flint-v1.1',
]);

/** Every model a free turn may ever call. Anything else is refused by
 * construction — no "best available" escalation (R04 §5). */
export const FREEAI_MODEL_ALLOWLIST: ReadonlySet<string> = new Set([
  ...FREEAI_CODING_CHAIN,
  ...FREEAI_CHEAP_CHAIN,
]);

export type FreeAiTask = 'coding' | 'cheap' | 'chat' | 'planning';

export const FREEAI_MODEL_EXPIRY: Readonly<Record<string, string>> = Object.freeze({
  'muse-ember-1.1': '2026-12-15',
});
/** C03-L9: exact expiry instants, aligned with modelChain
 * (muse-ember free window ends 11:59pm PT 15 Dec 2026 =
 * 2026-12-16T08:00:00Z). Bare ids carry a re-verify deadline:
 * fail closed after it until the $0 listing is rechecked. */
export const FREEAI_MODEL_EXPIRY_MS: Readonly<Record<string, number>> = Object.freeze({
  'muse-ember-1.1': Date.UTC(2026, 11, 16, 8, 0, 0),
  'nemotron-3.5-lightning-free': Date.UTC(2027, 0, 14, 0, 0, 0),
  'flint-v1.1': Date.UTC(2027, 0, 14, 0, 0, 0),
});
export function freeAiChain(task: FreeAiTask, nowMs: number = Date.now()): string[] {
  const chain = task === 'cheap' || task === 'chat' ? [...FREEAI_CHEAP_CHAIN] : [...FREEAI_CODING_CHAIN];
  return chain.filter((m) => {
    const exp = FREEAI_MODEL_EXPIRY_MS[m];
    return exp === undefined || exp > nowMs;
  });
}

export function isFreeAiModel(model: string | null | undefined, nowMs: number = Date.now()): boolean {
  if (typeof model !== 'string' || !FREEAI_MODEL_ALLOWLIST.has(model)) return false;
  const exp = FREEAI_MODEL_EXPIRY_MS[model];
  return exp === undefined || exp > nowMs;
}

/** Synthetic-key id prefix. The attempt loop, accounting helpers and
 * tool filter all recognise free entries by this prefix — a real user
 * key can never carry it into a turn pool (loadSecrets drops env-*
 * ids from the persisted list, and client-sent keys make the caller
 * ineligible for the free tier in the first place). */
export const FREEAI_KEY_ID_PREFIX = 'env-freeai-';

export function isFreeAiKeyId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.startsWith(FREEAI_KEY_ID_PREFIX);
}

/** Structural twin of the orchestrator's KeyConfig (provider 'custom'
 * + baseUrl is the existing generic OpenAI-compatible slot — the same
 * shape buildEnvFreeLLMAPIKey uses, so the whole streaming tool loop
 * runs unchanged). */
export interface FreeAiKeyConfig {
  id: string;
  provider: 'custom';
  name: string;
  apiKey: string;
  model: string;
  baseUrl: string;
  isActive: boolean;
  rpmLimit: number;
  status: 'healthy';
}

type EnvLike = Record<string, string | undefined>;

/** The server token, or ''. NOT exported: callers get configured-ness
 * and built key configs, never the raw value to pass around/log. */
function freeAiToken(env: EnvLike): string {
  const v = (env.FREEAI_API_TOKEN || '').trim();
  return v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) ? v.slice(1, -1) : v;
}

/** Kill switch: FREE_TIER_ENABLED=0/false/off/no disables instantly.
 * Default ON only when a token is set — no token, no free tier, and
 * the owner path is byte-for-byte the old behaviour. */
export function isFreeAiConfigured(env: EnvLike = process.env): boolean {
  const flag = (env.FREE_TIER_ENABLED || '').trim().toLowerCase();
  if (flag && !['1', 'true', 'on', 'yes'].includes(flag)) return false; // fail closed on typos
  return freeAiToken(env).length > 0;
}

/** Base URL: FREEAI_API_BASE_URL override (operator-set only) must be
 * https, or http on loopback (local probe) — anything else falls back
 * to the default rather than sending the token somewhere unexpected. */
export function freeAiBaseUrl(env: EnvLike = process.env): string {
  const raw = (env.FREEAI_API_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!raw) return FREEAI_DEFAULT_BASE_URL;
  try {
    const url = new URL(raw);
    const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '::1';
    if ((url.protocol === 'https:' || (url.protocol === 'http:' && loopback))
      && !url.search && !url.hash && !url.username && !url.password) {
      return `${url.origin}${url.pathname.replace(/\/+$/, '').replace(/\/chat\/completions$/, '')}`;
    }
  } catch { /* malformed override — default below */ }
  return FREEAI_DEFAULT_BASE_URL;
}

export function freeAiChatCompletionsUrl(env: EnvLike = process.env): string {
  const base = freeAiBaseUrl(env);
  return base.endsWith('/v1') ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
}

/** One synthetic entry per chain model (attempt rotation = model
 * failover). Empty when not configured — the caller then takes the
 * exact old no-keys path. Entries carry no googleSub/addedBy stamp:
 * they are never persisted, never listed in the Keys tab, and their
 * in-memory stats are shared (one token = one cooldown/breaker). */
export function buildFreeAiKeyConfigs(
  task: FreeAiTask = 'coding',
  env: EnvLike = process.env,
): FreeAiKeyConfig[] {
  if (!isFreeAiConfigured(env)) return [];
  const token = freeAiToken(env);
  const baseUrl = freeAiBaseUrl(env);
  return freeAiChain(task).map((model, i) => ({
    id: `${FREEAI_KEY_ID_PREFIX}${String(i + 1)}`,
    provider: 'custom' as const,
    name: 'FreeAI free tier',
    apiKey: token,
    model,
    baseUrl,
    isActive: true,
    // Pacing only (paceAndTrackKeyRound): one shared token, keep the
    // per-entry round rate gentle. Daily budgeting is the caps module,
    // not keyState ('custom' has no daily budget by design).
    rpmLimit: 30,
    status: 'healthy' as const,
  }));
}

// ---------------------------------------------------------------------------
// Eligibility (pure — the orchestrator gathers the inputs server-side)
// ---------------------------------------------------------------------------

export type FreeTierDenyReason =
  | 'disabled'          // no token / kill switch / caps module off
  | 'legacy'            // cookie-less legacy slot — NEVER free (R03 §1.3)
  | 'owner'             // owner pairing — owner path unchanged
  | 'admin'             // admin account — owner path unchanged
  | 'has-keys'          // caller-visible pool is not truly empty
  | 'pool-read-failed'  // pool read failure is honest error, not free tier
  | 'job';              // background jobs are not a free-tier surface (R04 §5)

export interface FreeTierEligibilityInput {
  /** isFreeAiConfigured() && caps freeTierEnabled() */
  configured: boolean;
  pairingId: string | null | undefined;
  ownerKey: string;
  isOwner: boolean;
  isAdmin: boolean;
  /** Any caller-visible configured key, or a client-sent key, or
   * the env studio key. Configured-but-unusable no longer denies by
   * itself (owner order 2026-12-14: signed-in users with no usable
   * own keys get free lanes like keyless visitors). */
  hasConfiguredKeys: boolean;
  /** At least one own key is actually selectable right now.
   * Defaults to hasConfiguredKeys when omitted (conservative). */
  hasUsableOwnKeys?: boolean;
  /** Signed-in key holder explicitly opted into free lanes instead
   * of own keys (UI toggle, default off). Never overrides
   * owner/admin/job/legacy/pool-read-failed denial, and free-turn
   * tool fencing applies whenever a free lane serves the turn. */
  useFreeLanesOptIn?: boolean;
  poolReadFailed: boolean;
  isJob: boolean;
}

export function evaluateFreeTierEligibility(
  input: FreeTierEligibilityInput,
): { eligible: boolean; reason: FreeTierDenyReason | 'ok' } {
  if (!input.configured) return { eligible: false, reason: 'disabled' };
  // Non-legacy identity is mandatory: a cookie-less caller shares the
  // owner's legacy data slot, so free turns there would mix visitor
  // work into owner data (R03 §1.3). Visitor pairing mint/admission
  // is a sibling slice; until a pairing exists, not eligible.
  if (!input.pairingId || input.ownerKey === 'legacy') {
    return { eligible: false, reason: 'legacy' };
  }
  if (input.isOwner) return { eligible: false, reason: 'owner' };
  if (input.isAdmin) return { eligible: false, reason: 'admin' };
  if (input.isJob) return { eligible: false, reason: 'job' };
  if (input.poolReadFailed) return { eligible: false, reason: 'pool-read-failed' };
  if (input.useFreeLanesOptIn) return { eligible: true, reason: 'ok' };
  const hasUsableOwnKeys = input.hasUsableOwnKeys ?? input.hasConfiguredKeys;
  if (hasUsableOwnKeys) return { eligible: false, reason: 'has-keys' };
  return { eligible: true, reason: 'ok' };
}

// ---------------------------------------------------------------------------
// Tool restrictions (R04 §5): file read/write in the visitor's own
// session project + chat. No MCP, GitHub, deploy, exec/shell, browser,
// voice, jobs, install, compile/verify (worker wake), web fetch/search,
// image generation, or parallel coders. Allowlist, not denylist — a
// new tool added elsewhere is denied for free turns by default.
// ---------------------------------------------------------------------------

export const FREE_TIER_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  'read_skill',
  'view_file',
  'list_dir',
  'read_multiple_files',
  'grep_search',
  'find_by_name',
  'file_grep',
  'analyze_project',
  'ast_grep_search',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'compute_file_diff',
  'move',
  'move_file',
  'rename_symbol',
  'delete_file',
  'delete_dir',
  'plan',
  'manage_task',
  'ask_question',
  // Capability unification (owner order 2026-12-14): truly-free
  // image lane (Pollinations, labelled free in its tool name) and
  // the existing web_search tool (labelled search, NOT Gemini
  // grounding). Gemini image/grounding stay own-key; video has no
  // genuine free route and stays unavailable — no fake lane.
  'generate_image_pollinations',
  'web_search',
]);

export function isFreeTierToolAllowed(name: string): boolean {
  return FREE_TIER_ALLOWED_TOOLS.has(name);
}

/** Turn-scoped free-tier mark on the tool execution context. A WeakSet
 * (not a field on ToolExecutionContext, which lives in geminiService)
 * so the flag threads through the orchestrator without widening that
 * interface, and dies with the context object. */
const freeTierExecCtxs = new WeakSet<object>();

export function markFreeTierExecCtx(ctx: object): void {
  freeTierExecCtxs.add(ctx);
}

export function isFreeTierExecCtx(ctx: object | null | undefined): boolean {
  return typeof ctx === 'object' && ctx !== null && freeTierExecCtxs.has(ctx);
}

// ---------------------------------------------------------------------------
// Visitor-facing messages (Bengali-first, R04 §9). Never mention the
// token, upstream name in errors, status codes, or abuse.
// ---------------------------------------------------------------------------

export const FREE_TIER_UNAVAILABLE_MESSAGE_BN =
  '⚠️ ফ্রি সার্ভিস এখন বন্ধ আছে — কখন আবার চালু হবে তা নিশ্চিত নয়। পরে আবার দেখুন, অথবা Keys ট্যাবে নিজের API key যোগ করে চালিয়ে যান (সেই key-এর নিজের ফ্রি সীমা থাকে)।';

export const FREE_TIER_VERIFY_SKIPPED_NOTE_BN =
  '\n\n[ফ্রি সার্ভিসে শেষ যাচাইটা (verify) বাদ দেওয়া হয়েছে, তাই এই কাজটা যাচাই করা হয়নি — সফল হয়েছে কিনা নিজে খুলে দেখুন। নিজের API key থাকলে সাধারণত যাচাইসহ তৈরি হয়, তবে সময় শেষ হলে বা থামালে সেখানেও যাচাই বাদ যেতে পারে।]';

/** Appended to the free turn's prompt so the model does not plan
 * around tools it does not have (the system prompt names compile /
 * deploy / browser tools that are withheld from free turns). */
export const FREE_TIER_TURN_NOTE =
  '\n\n[FREE-TIER TURN: You are running on the free tier with a reduced tool set — file read/write tools inside this session project only. There is NO compile/verify, deploy, GitHub, browser, shell, install, web fetch, Gemini image generation, video generation, or parallel-coder tool in this turn, and no background jobs. Free image via generate_image_pollinations and web_search ARE available; web_search results are plain search, not Google Search grounding — say so when it matters. Video generation is unavailable on the free tier; say so honestly instead of pretending. Build with plain files (single-file HTML/CSS/JS or the existing project files), write complete working code directly with write_to_file / replace_file_content, and finish with a summary. Do not claim the build was verified.]';

// ---------------------------------------------------------------------------
// Direct chat completion (casual free turns; the task loop goes
// through the synthetic keys + streamOpenAICompatible instead).
// Non-streaming, walks the static chain. R01 recipe: these are
// reasoning models — max_tokens >= 8000 and reasoning_effort 'low',
// else the budget is spent thinking and content comes back empty
// with finish_reason 'length' (retry once at 16000 then).
// ---------------------------------------------------------------------------

export const FREEAI_UNAVAILABLE_CODE = 'FREEAI_UNAVAILABLE';

export interface FreeAiChatResult {
  text: string;
  model: string;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

type FetchFn = typeof fetch;

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
          return (part as { text: string }).text;
        }
        return '';
      })
      .join('');
  }
  return '';
}

// C03-L9: own breaker/pacing for the direct chat path.
let freeAiFailures = 0;
let freeAiParkedUntilMs = 0;
let freeAiInFlight = 0;
let freeAiLastSendMs = 0;
export function resetFreeAiBreakerForTests(): void {
  freeAiFailures = 0; freeAiParkedUntilMs = 0; freeAiInFlight = 0; freeAiLastSendMs = 0;
}
function noteFreeAiFailure(nowMs: number): void {
  freeAiFailures += 1;
  if (freeAiFailures >= 3) {
    freeAiParkedUntilMs = nowMs + Math.min(60 * 60_000, 5 * 60_000 * 2 ** (freeAiFailures - 3));
  }
}

export async function freeAiChatOnce(opts: {
  system?: string;
  user: string;
  task?: FreeAiTask;
  maxTokens?: number;
  timeoutMs?: number;
  env?: EnvLike;
  fetchFn?: FetchFn;
  signal?: AbortSignal;
}): Promise<FreeAiChatResult> {
  const env = opts.env ?? process.env;
  if (!isFreeAiConfigured(env)) {
    const err = new Error(FREE_TIER_UNAVAILABLE_MESSAGE_BN) as Error & { code: string };
    err.code = FREEAI_UNAVAILABLE_CODE;
    throw err;
  }
  if (Date.now() < freeAiParkedUntilMs || freeAiInFlight >= 2) {
    const err = new Error(FREE_TIER_UNAVAILABLE_MESSAGE_BN) as Error & { code: string; retryAfterSeconds?: number };
    err.code = FREEAI_UNAVAILABLE_CODE;
    err.retryAfterSeconds = Math.max(1, Math.ceil((freeAiParkedUntilMs - Date.now()) / 1000));
    throw err;
  }
  const fetchFn = opts.fetchFn ?? fetch;
  const url = freeAiChatCompletionsUrl(env);
  const token = freeAiToken(env);
  const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? 90_000, 1), 120_000);
  const baseMaxTokens = Math.max(8000, Math.min(16000, Math.floor(opts.maxTokens ?? 8000))); // reasoning floor
  const messages = [
    ...(opts.system ? [{ role: 'system', content: opts.system }] : []),
    { role: 'user', content: opts.user },
  ];

  let lastStatus: number | null = null;
  let lastRetryAfterSeconds: number | undefined;
  // Overall deadline across the chain walk: a casual answer must not
  // stack per-model timeouts into minutes (R04 awake-time budget).
  const deadlineMs = Date.now() + timeoutMs;
  for (const model of freeAiChain(opts.task ?? 'cheap')) {
    if (Date.now() >= deadlineMs) break;
    if (!isFreeAiModel(model)) continue; // allowlist is the boundary
    for (const maxTokens of [baseMaxTokens, 16_000]) {
      let res: Response;
      // Pacing: >=250 ms between sends on the shared token.
      const paceWait = freeAiLastSendMs + 250 - Date.now();
      if (paceWait > 0) await new Promise((r) => setTimeout(r, paceWait));
      freeAiLastSendMs = Date.now();
      freeAiInFlight += 1;
      try {
        res = await fetchFn(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model,
            messages,
            stream: false,
            max_tokens: maxTokens,
            reasoning_effort: 'low',
          }),
          signal: opts.signal
            ? AbortSignal.any([opts.signal, AbortSignal.timeout(Math.max(1, deadlineMs - Date.now()))])
            : AbortSignal.timeout(Math.max(1, deadlineMs - Date.now())),
        });
      } catch {
        freeAiInFlight -= 1;
        noteFreeAiFailure(Date.now());
        lastStatus = null; // network/timeout — try next model, no detail leaks
        break;
      }
      freeAiInFlight -= 1;
      if (!res.ok) {
        lastStatus = res.status;
        const raRaw = res.headers.get('retry-after');
        const raNum = Number(raRaw);
        if (Number.isFinite(raNum) && raNum > 0) lastRetryAfterSeconds = Math.ceil(raNum);
        else if (raRaw && !Number.isNaN(Date.parse(raRaw))) {
          lastRetryAfterSeconds = Math.max(1, Math.ceil((Date.parse(raRaw) - Date.now()) / 1000));
        }
        // Drain without reading into any log/error (body may echo
        // request material). 401/403 = token problem: every model
        // will fail the same way, so stop walking the chain.
        await cancelResponseBody(res);
        if (res.status === 429 || res.status >= 500) noteFreeAiFailure(Date.now());
        if (res.status === 401 || res.status === 403) {
          const err = new Error(FREE_TIER_UNAVAILABLE_MESSAGE_BN) as Error & { code: string; status: number };
          err.code = FREEAI_UNAVAILABLE_CODE;
          err.status = res.status;
          throw err;
        }
        break; // next model
      }
      const data: unknown = await readCappedJson(res);
      const choice = (data as { choices?: Array<{ message?: { content?: unknown }; finish_reason?: unknown }> } | null)
        ?.choices?.[0];
      const text = contentToText(choice?.message?.content);
      if (!text.trim()) {
        // Reasoning budget ate the reply (R01): one retry at 16000,
        // then move to the next model.
        if (choice?.finish_reason === 'length' && maxTokens < 16_000) continue;
        break;
      }
      const usageRaw = (data as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; total_tokens?: unknown } } | null)?.usage;
      const usage = usageRaw && typeof usageRaw.prompt_tokens === 'number'
        ? {
            prompt_tokens: Math.max(0, Math.min(10_000_000, Math.floor(usageRaw.prompt_tokens) || 0)),
            completion_tokens: typeof usageRaw.completion_tokens === 'number' ? Math.max(0, Math.min(10_000_000, Math.floor(usageRaw.completion_tokens) || 0)) : 0,
            total_tokens: typeof usageRaw.total_tokens === 'number'
              ? Math.max(0, Math.min(20_000_000, Math.floor(usageRaw.total_tokens) || 0))
              : Math.max(0, Math.floor(usageRaw.prompt_tokens) || 0),
          }
        : undefined;
      freeAiFailures = 0; freeAiParkedUntilMs = 0;
      return { text, model, ...(usage ? { usage } : {}) };
    }
  }
  const err = new Error(FREE_TIER_UNAVAILABLE_MESSAGE_BN) as Error & { code: string; status?: number; retryAfterSeconds?: number };
  err.code = FREEAI_UNAVAILABLE_CODE;
  if (lastStatus !== null) err.status = lastStatus;
  if (lastRetryAfterSeconds !== undefined) err.retryAfterSeconds = lastRetryAfterSeconds;
  throw err;
}
