// Generic free-provider registry + lanes (2026-12-13).
//
// Research: wba-artifacts-scope/free-provider-63-research.md (63
// providers reconciled; 7 addable now) + wba-freeai-findings
// providers/batch6.md §11 (generic adapter design) + R02 (seams).
// This module generalises the FreeAI-only keyless tier (freeAi.ts)
// to N OpenAI-compatible free lanes WITHOUT touching owner
// semantics:
//
// - Static, code-reviewed registry. Free model ids NEVER enter
//   modelChain.ts's catalog/chains/seeds and these providers are
//   NEVER RouterProvider union members (catalog/pool pollution,
//   R02 trap 5). Synthetic per-model KeyConfigs (provider 'custom'
//   + baseUrl, the existing generic slot) feed the tool loop;
//   the casual-chat path walks lanes directly (freeProviderChatOnce).
// - Lanes serve ONLY keyless visitors: eligibility (non-owner,
//   non-admin, truly-empty caller pool, non-legacy pairing) is
//   decided by freeAi.ts evaluateFreeTierEligibility + admission
//   caps (freeTierCaps.ts) before any lane is consulted. There is
//   no fallback to owner/env pool keys on any lane failure, ever.
// - Visitor-lane keys are server env only (API service, sync:false
//   in render.yaml, never the worker). They are read ONLY here and
//   in freeAi.ts, never enter GEMINI/GROQ/OPENROUTER env lists,
//   key stores, or client payloads, and are never logged.
// - Fencing: only toolCalling:'native' coding models enter the
//   website-building tool loop. Pollinations / AI Horde /
//   UncloseAI are fallback/chat-only by construction (their
//   registry rows carry no native coding model, pinned by
//   validateFreeProviderRegistry + tests). Kilo Gateway free
//   models MAY TRAIN ON PROMPTS: the lane is last among coding
//   lanes, labelled in its key name / logs / UI note, and — like
//   every lane — unreachable from owner/admin/own-key turns, so
//   owner/private code never rides it.
// - Per-lane circuit breaker: 429/402 parks the lane, 401/403
//   disables a keyed lane until its env value changes. One lane
//   failing never closes the tier while another lane is up;
//   exhausted lanes produce the graceful Bengali message.
//
// This module imports only freeAi.ts (no orchestrator/caps cycle).
import crypto from 'node:crypto';
import {
  FREEAI_CHEAP_CHAIN,
  FREEAI_CODING_CHAIN,
  FREEAI_DEFAULT_BASE_URL,
  FREEAI_MODEL_EXPIRY,
  FREE_TIER_UNAVAILABLE_MESSAGE_BN,
  freeAiBaseUrl,
  isFreeAiConfigured,
  isFreeAiKeyId,
} from './freeAi.ts';
import { cancelResponseBody, readCappedJson } from './cappedBody.ts';
import { scrubDeep } from './keyScrub.ts';

export type FreeToolCalling = 'native' | 'emulated' | 'none';
export type FreeServeVisitors = 'allowed' | 'caution' | 'blocked' | 'unknown';
export type FreeKind = 'keyless' | 'recurring' | 'beta-recurring' | 'starter' | 'promo-model';
export type FreeTask = 'coding' | 'planning' | 'chat' | 'cheap';
export type FreeAuth = 'bearer' | 'none' | 'any-string';

export interface FreeModel {
  id: string;
  task: FreeTask;
  toolCalling: FreeToolCalling;
  contextTokens?: number;
  vision?: boolean;
  /** Reasoning models return empty content below this (R01). */
  maxTokensFloor?: number;
  /** Hard upstream reply cap (e.g. Pollinations Classic 1500). */
  maxTokensCap?: number;
  expiresAt?: string;
}

export interface FreeProvider {
  id: string;
  label: string;
  /** Canonical OpenAI-compatible base. Cloudflare carries the
   * `{CLOUDFLARE_ACCOUNT_ID}` placeholder, resolved from env. */
  baseUrl: string;
  /** Server env var NAME holding the lane key, or null = keyless. */
  envKeyName: string | null;
  /** Extra env vars that must also be set for the lane to run
   * (Cloudflare account id). Names only, never values in code. */
  extraEnvNames?: readonly string[];
  auth: FreeAuth;
  extraHeaders?: Record<string, string>;
  /** Path appended to baseUrl for chat completions when the
   * default `/chat/completions` (or `/v1/chat/completions`) is
   * wrong for this upstream (Z.ai /v4 base, Pollinations). */
  chatCompletionsPath?: string;
  models: readonly FreeModel[];
  freeKind: FreeKind;
  limits: {
    rpm?: number;
    rpd?: number;
    requestsPerHour?: number;
    tokensPerDay?: number;
    concurrency?: number;
    reset: 'daily' | 'hourly' | 'rolling-5h' | 'rolling-7d' | 'monthly' | 'none' | 'unknown';
    note?: string;
  };
  /** Promo/beta end (ISO date); past = lane auto-disabled. */
  expiresAt?: string;
  terms: { serveVisitors: FreeServeVisitors; trainOnPrompts?: boolean; note: string };
  /** Redistribution/data-sharing caution lane (xKiro/Nara/
   * TokenHarbor): labelled in the synthetic key name + turn note,
   * lowest priority, visitor turns only — never owner/private code
   * (eligibility already fences every lane from owner turns). */
  cautionLabel?: boolean;
  /** Kill-switch env name when it differs from the derived
   * FREE_PROVIDER_<ID>_ENABLED (inference.net). */
  enabledEnvName?: string;
  /** Lower = tried first in the coding loop. */
  priority: number;
  /** Casual-chat order when it differs (Kilo trains on prompts,
   * so chat prefers the keyless fallback lanes ahead of it). */
  chatPriority?: number;
  /** Payload params this upstream rejects; stripped before send. */
  stripParams?: readonly string[];
  /** GET {baseUrl}/models at runtime (rotating free lineups). */
  discoverModels?: boolean;
  /** Task discovered models enter as. 'coding' only where native
   * tool calling is verified; unverified lanes discover as chat
   * and stay fenced from the tool loop. */
  discoverTask?: 'coding' | 'chat';
  /** Discovery accepts only provably-free ids (:free suffix, $0
   * pricing, or an explicit free flag). Starter-credit lanes set
   * this false: spending the credit is the point, bounded by the
   * caps + 402 breaker. */
  discoverFreeOnly?: boolean;
  /** Pacing for synthetic entries (paceAndTrackKeyRound). */
  rpmLimit: number;
}

type EnvLike = Record<string, string | undefined>;

/** Lane order (coding): clean-terms recurring native lanes first,
 * FreeAI among them, Cloudflare's small daily pool next, Kilo
 * LAST (may train on prompts). Fallback/chat-only lanes after. */
export const FREE_PROVIDERS: readonly FreeProvider[] = Object.freeze([
  {
    id: 'zai',
    label: 'Z.ai GLM',
    baseUrl: 'https://api.z.ai/api/paas/v4',
    envKeyName: 'ZAI_API_KEY',
    auth: 'bearer',
    chatCompletionsPath: '/chat/completions',
    models: [
      // GLM Flash reasons before answering: below 8000 max_tokens
      // it can return empty content (same floor as FreeAI, R01).
      { id: 'glm-4.7-flash', task: 'coding', toolCalling: 'native', maxTokensFloor: 8000 },
      { id: 'glm-4.5-flash', task: 'cheap', toolCalling: 'native', maxTokensFloor: 8000 },
    ],
    freeKind: 'recurring',
    limits: { concurrency: 1, rpm: 10, reset: 'none', note: 'GLM Flash models permanent $0; concurrency throttling under load — 1 in flight + 10 RPM local pacing' },
    terms: { serveVisitors: 'allowed', note: 'Terms cover end-user/API services; competing-model ban only' },
    priority: 10,
    // Z.ai rejects stream_options (and reasoning_effort) outright;
    // strip both rather than burn an attempt on a 400.
    stripParams: ['reasoning_effort', 'stream_options'],
    rpmLimit: 10,
  },
  {
    id: 'freeai',
    label: 'FreeAI',
    baseUrl: FREEAI_DEFAULT_BASE_URL,
    envKeyName: 'FREEAI_API_TOKEN',
    auth: 'bearer',
    // Static chains live in freeAi.ts (single source); mirrored
    // here as registry rows and pinned in sync by tests.
    models: [
      // B11-H1: carry per-model expiry into the mirror (single
      // source FREEAI_MODEL_EXPIRY) so an expired free model is
      // parked everywhere, never silently billed after its window.
      ...FREEAI_CODING_CHAIN.map((id): FreeModel => ({ id, task: 'coding', toolCalling: 'native', maxTokensFloor: 8000, ...(FREEAI_MODEL_EXPIRY[id] ? { expiresAt: FREEAI_MODEL_EXPIRY[id] } : {}) })),
      ...FREEAI_CHEAP_CHAIN.map((id): FreeModel => ({ id, task: 'cheap', toolCalling: 'native', maxTokensFloor: 8000, ...(FREEAI_MODEL_EXPIRY[id] ? { expiresAt: FREEAI_MODEL_EXPIRY[id] } : {}) })),
    ],
    freeKind: 'recurring',
    limits: { reset: 'unknown', note: 'Caps unpublished; muse-ember-1.1 free window ends 2026-12-15 on Meta side — recheck chain after' },
    terms: { serveVisitors: 'caution', note: 'No public ToS found; visitor permission unconfirmed — opt-in + kill-switch' },
    priority: 20,
    rpmLimit: 30,
  },
  {
    id: 'agnes',
    label: 'Agnes AI',
    baseUrl: 'https://apihub.agnes-ai.com/v1',
    envKeyName: 'AGNES_API_KEY',
    auth: 'bearer',
    models: [
      { id: 'agnes-3.0-flash', task: 'coding', toolCalling: 'native', contextTokens: 256_000 },
      { id: 'agnes-2.5-flash', task: 'coding', toolCalling: 'native', contextTokens: 256_000 },
    ],
    freeKind: 'promo-model',
    limits: { rpm: 10, reset: 'none', note: 'Flash models zero-priced (promotional, end subject to announcement); ~10-20 effective RPM' },
    terms: { serveVisitors: 'caution', trainOnPrompts: true, note: 'Inputs may improve models unless account training opt-out is set — operator must opt out; no production ban found' },
    cautionLabel: true,
    expiresAt: '2027-06-30',
    priority: 66,
    chatPriority: 106, // may train: casual chat only after clean + keyless lanes
    stripParams: ['reasoning_effort'],
    rpmLimit: 10,
  },
  {
    id: 'sensenova',
    label: 'SenseNova',
    baseUrl: 'https://token.sensenova.ai/v1',
    envKeyName: 'SENSENOVA_API_KEY',
    auth: 'bearer',
    // Global beta pool (6.8 Flash-Lite class, native tools per
    // research); exact free ids rotate, so discover provably-free
    // models only — no invented static id.
    models: [{ id: 'sensenova-6.8-flash', task: 'coding', toolCalling: 'native' }],
    freeKind: 'beta-recurring',
    limits: { reset: 'rolling-5h', note: 'Beta: ~1,500 req/model/5h reported (global pool); limits changeable anytime, paid tiers coming' },
    terms: { serveVisitors: 'caution', note: 'Beta caution; no explicit visitor permission; HK/CN jurisdiction — no sensitive prompts' },
    expiresAt: '2027-06-30',
    priority: 35,
    stripParams: ['reasoning_effort'],
    discoverModels: true,
    discoverTask: 'coding',
    discoverFreeOnly: true,
    rpmLimit: 20,
  },
  {
    id: 'requesty',
    label: 'Requesty',
    baseUrl: 'https://router.requesty.ai/v1',
    envKeyName: 'REQUESTY_API_KEY',
    auth: 'bearer',
    // Free list rotates (~4 models Dec 2026): discover $0 models
    // dynamically, never hardcode. No static fallback — a failed
    // discovery takes the lane out for this turn rather than
    // risking a paid model id.
    models: [],
    freeKind: 'recurring',
    limits: { rpm: 20, rpd: 200, reset: 'daily', note: '200 req/day + 20 RPM across free models, daily reset' },
    terms: { serveVisitors: 'caution', note: 'Commercial free use not stated; logging up to 30 days; training-permitted routes are excluded at discovery' },
    priority: 40,
    stripParams: ['reasoning_effort'],
    discoverModels: true,
    rpmLimit: 20,
  },
  {
    id: 'cloudflare',
    label: 'Cloudflare Workers AI',
    baseUrl: 'https://api.cloudflare.com/client/v4/accounts/{CLOUDFLARE_ACCOUNT_ID}/ai/v1',
    envKeyName: 'CLOUDFLARE_WORKERS_AI_TOKEN',
    extraEnvNames: ['CLOUDFLARE_ACCOUNT_ID'],
    auth: 'bearer',
    extraHeaders: { 'cf-aig-gateway-id': 'default' } as Record<string, string>,
    // Native-tool models only in the coding loop (tool support is
    // model-dependent on Workers AI; argument shape varies by
    // family, so this lane sits behind the proven lanes).
    models: [
      { id: '@cf/zai-org/glm-4.7-flash', task: 'coding', toolCalling: 'native' },
      { id: '@cf/qwen/qwen2.5-coder-32b-instruct', task: 'coding', toolCalling: 'native' },
      { id: '@cf/openai/gpt-oss-120b', task: 'coding', toolCalling: 'native' },
      { id: '@cf/openai/gpt-oss-20b', task: 'cheap', toolCalling: 'native' },
      { id: '@cf/google/gemma-4-26b-a4b-it', task: 'coding', toolCalling: 'native' },
      { id: '@cf/qwen/qwen3.8-27b', task: 'coding', toolCalling: 'native' },
      { id: '@cf/qwen/qwen3-30b-a3b-fp8', task: 'cheap', toolCalling: 'native' },
      { id: '@cf/ibm-granite/granite-4.0-h-micro', task: 'cheap', toolCalling: 'native' },
      { id: '@cf/moonshotai/kimi-k2.5', task: 'coding', toolCalling: 'native' },
      { id: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', task: 'cheap', toolCalling: 'native' },
      { id: '@cf/meta/llama-4-scout-17b-16e-instruct', task: 'cheap', toolCalling: 'native' },
      { id: '@cf/mistralai/mistral-small-3.1-24b-instruct', task: 'cheap', toolCalling: 'native' },
      { id: '@cf/meta/llama-3.1-8b-instruct-fp8-fast', task: 'cheap', toolCalling: 'native' },
      { id: '@cf/meta/llama-3.2-3b-instruct', task: 'chat', toolCalling: 'none' },
      { id: '@cf/meta/llama-3.2-1b-instruct', task: 'chat', toolCalling: 'none' },
    ],
    freeKind: 'recurring',
    limits: { rpm: 20, reset: 'daily', note: '10,000 Neurons/day shared across models, reset 00:00 UTC, hard stop on Free (no surprise bill)' },
    terms: { serveVisitors: 'allowed', note: 'Normal developer platform; inputs/outputs not used to train per summaries' },
    priority: 50,
    stripParams: ['reasoning_effort', 'stream_options'],
    rpmLimit: 20,
  },
  {
    id: 'sambanova',
    label: 'SambaNova',
    baseUrl: 'https://api.sambanova.ai/v1',
    envKeyName: 'SAMBANOVA_API_KEY',
    auth: 'bearer',
    models: [
      { id: 'gpt-oss-120b', task: 'coding', toolCalling: 'native' },
      { id: 'MiniMax-M3.1-Flash', task: 'coding', toolCalling: 'native' },
      { id: 'GLM-5.3', task: 'coding', toolCalling: 'native' },
      { id: 'gemma-4-31B-it', task: 'cheap', toolCalling: 'native' },
    ],
    freeKind: 'recurring',
    limits: { rpm: 20, rpd: 20, tokensPerDay: 200_000, reset: 'daily', note: '20 RPM / 20 req/day / 200K tok/day PER MODEL, daily reset; never link a payment method (moves account to paid tier)' },
    terms: { serveVisitors: 'caution', note: 'All models Preview — evaluation/experimentation, not production; removable at short notice' },
    priority: 45,
    stripParams: ['reasoning_effort'],
    discoverModels: true,
    discoverTask: 'coding',
    discoverFreeOnly: false,
    rpmLimit: 10,
  },
  {
    id: 'routeway',
    label: 'Routeway',
    baseUrl: 'https://api.routeway.ai/v1',
    envKeyName: 'ROUTEWAY_API_KEY',
    auth: 'bearer',
    // Free set rotates as :free ids with per-model tool support.
    models: [],
    freeKind: 'recurring',
    limits: { rpm: 5, rpd: 200, concurrency: 1, reset: 'daily', note: '200 req/day reset 00:00 UTC, 1 concurrent, shared low-priority queue' },
    terms: { serveVisitors: 'caution', note: 'Free lane stated for dev/testing, not production; anti-proxy clause — overflow only, kill-switch ready' },
    priority: 46,
    stripParams: ['reasoning_effort'],
    discoverModels: true,
    discoverTask: 'coding',
    discoverFreeOnly: true,
    rpmLimit: 5,
  },
  {
    id: 'bazaarlink',
    label: 'BazaarLink',
    baseUrl: 'https://api.bazaarlink.ai/v1',
    envKeyName: 'BAZAARLINK_API_KEY',
    auth: 'bearer',
    // ~6 free models, ids rotate; gateway tool flow verified,
    // per-model support checked at discovery when advertised.
    // Static floor: the documented auto route keeps the lane
    // usable (chat) when discovery yields nothing.
    models: [
      { id: 'auto:free', task: 'chat', toolCalling: 'none', maxTokensFloor: 4096 },
    ],
    freeKind: 'recurring',
    limits: { rpm: 10, concurrency: 2, reset: 'daily', note: '10 RPM + 60 weighted units/day shared across free models, reset 00:00 UTC; paid fallback must stay OFF' },
    terms: { serveVisitors: 'caution', note: 'Taiwan-based; global availability not established; data handling varies by upstream route' },
    priority: 47,
    stripParams: ['reasoning_effort'],
    discoverModels: true,
    discoverTask: 'coding',
    discoverFreeOnly: true,
    rpmLimit: 10,
  },
  {
    id: 'novita',
    label: 'Novita AI',
    baseUrl: 'https://api.novita.ai/v3/openai',
    chatCompletionsPath: '/chat/completions',
    envKeyName: 'NOVITA_API_KEY',
    auth: 'bearer',
    // No static model: the former apodex promo id is gone from
    // the catalog; discovery (price_per_m_decimal + features)
    // is the only source, bounded by the starter ceiling.
    models: [],
    freeKind: 'starter',
    limits: { rpm: 30, reset: 'none', note: 'Starter voucher spent via discovery under the price ceiling (402 parks the lane); no recurring tier' },
    terms: { serveVisitors: 'allowed', note: 'No training by default, end-user use allowed; promo model can graduate to paid' },
    priority: 48,
    stripParams: ['reasoning_effort'],
    discoverModels: true,
    discoverTask: 'coding',
    discoverFreeOnly: false,
    rpmLimit: 10,
  },
  {
    id: 'inferencenet',
    label: 'Inference.net',
    baseUrl: 'https://api.inference.net/v1',
    envKeyName: 'INFERENCE_NET_API_KEY',
    enabledEnvName: 'FREE_PROVIDER_INFERENCE_NET_ENABLED',
    auth: 'bearer',
    // Starter credit lane: discovery spends the credit on the
    // catalog as listed (tools supported); 402 = credit spent.
    models: [],
    freeKind: 'starter',
    limits: { reset: 'none', note: 'One-time $5 phone-verified credit, no expiry, no reset; $0 balance = 402' },
    terms: { serveVisitors: 'allowed', note: 'Commercial API; ZDR by default on hosted routes' },
    priority: 52,
    stripParams: ['reasoning_effort'],
    discoverModels: true,
    discoverTask: 'coding',
    discoverFreeOnly: false,
    rpmLimit: 10,
  },
  {
    id: 'kilo',
    label: 'Kilo Gateway',
    baseUrl: 'https://ai-gateway.kilo.ai/api/v1',
    envKeyName: null,
    // Auth NONE: a placeholder Bearer makes Kilo reject/route as
    // an unknown account; free models are served keyless only
    // when no Authorization header is sent at all.
    auth: 'none',
    // Keyless for :free models; lineup rotates, discovered live.
    // Static entries are the documented auto routes.
    models: [
      { id: 'kilo-auto/free', task: 'coding', toolCalling: 'native' },
      { id: 'openrouter/free', task: 'coding', toolCalling: 'native' },
    ],
    freeKind: 'keyless',
    limits: { requestsPerHour: 200, reset: 'hourly', note: '200 req/hour per IP — shared by the whole site (server egress IP)' },
    terms: {
      serveVisitors: 'caution',
      trainOnPrompts: true,
      note: 'MAY TRAIN ON PROMPTS: every free model flagged mayTrainOnYourPrompts. Visitor turns only, labelled, last coding lane; never owner/private code',
    },
    priority: 63,
    chatPriority: 85, // chat: behind UncloseAI/Pollinations, ahead of the Horde queue
    stripParams: ['reasoning_effort'],
    discoverModels: true,
    rpmLimit: 3,
  },
  {
    id: 'tokenharbor',
    label: 'TokenHarbor',
    baseUrl: 'https://tokenharbor.ai/v1',
    envKeyName: 'TOKENHARBOR_API_KEY',
    auth: 'bearer',
    // :free routes must be enabled in the dashboard first (else
    // 403 free_models_disabled parks the lane until env rotates).
    models: [
      { id: 'deepseek-v4.1-flash:free', task: 'coding', toolCalling: 'native' },
      { id: 'mimo-v2.6-flash:free', task: 'cheap', toolCalling: 'native' },
    ],
    freeKind: 'recurring',
    limits: { rpm: 60, reset: 'rolling-7d', note: 'Weekly value allowance (amount unpublished), rolling 7-day window; 60 RPM' },
    terms: {
      serveVisitors: 'caution',
      trainOnPrompts: true,
      note: 'CAUTION: free routes require data-sharing consent; upstream may train on prompts. Visitor turns only, labelled, lowest priority; never owner/private code',
    },
    cautionLabel: true,
    priority: 64,
    chatPriority: 104,
    stripParams: ['reasoning_effort'],
    discoverModels: true,
    discoverTask: 'coding',
    discoverFreeOnly: true,
    rpmLimit: 10,
  },
  {
    id: 'xkiro',
    label: 'xKiro',
    baseUrl: 'https://api.xkiro.com/v1',
    envKeyName: 'XKIRO_API_KEY',
    auth: 'bearer',
    // Tool calling across the free set per research; ids churn,
    // so discover provably-free models only.
    models: [],
    freeKind: 'recurring',
    limits: { tokensPerDay: 500_000, reset: 'daily', note: 'Daily allowance shrank 5M -> 500K tok/day (2026-11); verify live, model ids churn' },
    terms: {
      serveVisitors: 'caution',
      note: 'CAUTION: reselling/redistributing banned without written permission. Visitor turns only, labelled, lowest priority; never owner/private code',
    },
    cautionLabel: true,
    priority: 65,
    chatPriority: 105,
    stripParams: ['reasoning_effort'],
    discoverModels: true,
    discoverTask: 'coding',
    discoverFreeOnly: true,
    rpmLimit: 10,
  },
  {
    id: 'uncloseai',
    label: 'UncloseAI',
    baseUrl: 'https://hermes.ai.unturf.com/v1',
    envKeyName: null,
    auth: 'any-string',
    // One volunteered GPU, rotating model: discover first; the
    // hermes2 static fallback keeps the lane usable when the
    // /models probe times out (chat/emulated only, floored).
    models: [
      { id: 'hermes2', task: 'chat', toolCalling: 'emulated', maxTokensFloor: 8000 },
    ],
    freeKind: 'keyless',
    limits: { rpm: 6, concurrency: 1, reset: 'none', note: 'No published quota/SLA; self-limit hard, best-effort availability' },
    terms: { serveVisitors: 'allowed', note: 'Public domain, build-on-it encouraged' },
    priority: 70,
    stripParams: ['reasoning_effort', 'stream_options'],
    discoverModels: true,
    rpmLimit: 6,
  },
  {
    id: 'pollinations',
    label: 'Pollinations',
    baseUrl: 'https://text.pollinations.ai',
    envKeyName: null,
    auth: 'none',
    chatCompletionsPath: '/openai',
    models: [
      { id: 'openai-fast', task: 'chat', toolCalling: 'none', maxTokensCap: 1500 },
    ],
    freeKind: 'keyless',
    limits: { rpm: 1, rpd: 100, concurrency: 1, reset: 'daily', note: 'Classic keyless: 1 req/45s per IP, 100 replies/day reset 00:00 UTC, legacy best-effort' },
    terms: { serveVisitors: 'caution', note: 'Per-model licence; legacy endpoint, no SLA' },
    priority: 80,
    stripParams: ['reasoning_effort', 'stream_options'],
    rpmLimit: 1,
  },
  {
    id: 'aihorde',
    label: 'AI Horde',
    baseUrl: 'https://oai.aihorde.net/v1',
    envKeyName: null,
    auth: 'any-string',
    // Volunteer queue, models churn: discover. Tool support is
    // worker-dependent, so this lane is fenced to chat/fallback
    // even where a worker claims tools.
    models: [],
    freeKind: 'keyless',
    limits: { concurrency: 1, reset: 'none', note: 'No quota; anonymous = lowest queue priority, seconds-to-minutes latency' },
    terms: { serveVisitors: 'caution', note: 'Paid services must give back at least as much as they take; per-model licences — free site only, no paid tier on it' },
    priority: 90,
    stripParams: ['reasoning_effort', 'stream_options'],
    discoverModels: true,
    rpmLimit: 6,
  },
  {
    id: 'nara',
    label: 'NaraRouter',
    baseUrl: 'https://router.bynara.id/v1',
    envKeyName: 'NARA_API_KEY',
    auth: 'bearer',
    // Tool calling UNVERIFIED — chat/fallback fenced until a probe
    // proves native tool_calls. Free ids churn; free-only discovery.
    models: [],
    freeKind: 'recurring',
    limits: { rpm: 10, tokensPerDay: 5_000_000, reset: 'daily', note: 'Daily tokens conflict in sources (5M vs 7M/day), reset 00:00 UTC; relay, fair-use' },
    terms: {
      serveVisitors: 'caution',
      note: 'CAUTION: relay; sharing/reselling access banned, upstream terms apply. Visitor turns only, labelled, lowest priority; never owner/private code',
    },
    cautionLabel: true,
    priority: 96,
    chatPriority: 103,
    stripParams: ['reasoning_effort', 'stream_options'],
    discoverModels: true,
    discoverTask: 'chat',
    discoverFreeOnly: true,
    rpmLimit: 10,
  },
  {
    id: 'sealion',
    label: 'SEA-LION',
    baseUrl: 'https://api.sea-lion.ai/v1',
    envKeyName: 'SEALION_API_KEY',
    auth: 'bearer',
    // Hosted-API tool calling unverified — chat fenced.
    models: [
      { id: 'aisingapore/Qwen-SEA-LION-v4.5-27B-IT', task: 'chat', toolCalling: 'none', contextTokens: 262_000, maxTokensFloor: 4096 },
      { id: 'aisingapore/Llama-SEA-LION-v3.5-70B-R', task: 'chat', toolCalling: 'none', contextTokens: 131_000, maxTokensFloor: 4096 },
    ],
    freeKind: 'recurring',
    limits: { rpm: 10, reset: 'none', note: '10 req/min per user; no published daily cap' },
    terms: { serveVisitors: 'caution', note: 'Free API POC-only, not production workloads' },
    priority: 97,
    stripParams: ['reasoning_effort', 'stream_options'],
    discoverModels: true,
    discoverTask: 'chat',
    discoverFreeOnly: false,
    rpmLimit: 10,
  },
  {
    id: 'longcat',
    label: 'LongCat',
    baseUrl: 'https://api.longcat.chat/openai',
    envKeyName: 'LONGCAT_API_KEY',
    auth: 'bearer',
    chatCompletionsPath: '/v1/chat/completions',
    // Tool calling expected but unverified — chat fenced until a
    // live probe. Starter tokens spend via discovery.
    models: [],
    freeKind: 'starter',
    limits: { reset: 'none', note: 'One-time ~10M signup tokens, then paid; daily-free beta ended' },
    terms: { serveVisitors: 'caution', note: 'Promo terms not fully published; China-hosted — disclose routing' },
    priority: 98,
    stripParams: ['reasoning_effort', 'stream_options'],
    discoverModels: true,
    discoverTask: 'chat',
    discoverFreeOnly: false,
    rpmLimit: 10,
  },
  {
    id: 'nscale',
    label: 'Nscale',
    baseUrl: 'https://inference.api.nscale.com/v1',
    envKeyName: 'NSCALE_API_KEY',
    auth: 'bearer',
    // Gateway tool pass-through unverified — chat fenced.
    models: [],
    freeKind: 'starter',
    limits: { reset: 'none', note: 'One-time $5 credit, no recurring tier; model list churns with short retirement notice' },
    terms: { serveVisitors: 'caution', note: 'Free-credit commercial use not stated; no log/train stated' },
    priority: 99,
    stripParams: ['reasoning_effort', 'stream_options'],
    discoverModels: true,
    discoverTask: 'chat',
    discoverFreeOnly: false,
    rpmLimit: 10,
  },
  {
    id: 'publicai',
    label: 'PublicAI',
    baseUrl: 'https://api.publicai.co/v1',
    envKeyName: 'PUBLICAI_API_KEY',
    auth: 'bearer',
    extraHeaders: { 'User-Agent': 'website-builder-agent free-tier' },
    // Tool support mixed per model — chat fenced.
    models: [],
    freeKind: 'starter',
    limits: { rpm: 100, reset: 'none', note: 'One-time $2 starter credit, 100 req/min/key, no reset' },
    terms: { serveVisitors: 'caution', note: 'Nonprofit research service; visitor/commercial use not clearly granted; prompts may reach inference partners' },
    priority: 100,
    stripParams: ['reasoning_effort', 'stream_options'],
    discoverModels: true,
    discoverTask: 'chat',
    discoverFreeOnly: false,
    rpmLimit: 10,
  },
  {
    id: 'bytez',
    label: 'Bytez',
    baseUrl: 'https://api.bytez.com/models/v2/openai/v1',
    envKeyName: 'BYTEZ_API_KEY',
    auth: 'bearer',
    // <=7B open models, tool reliability poor — utility chat only.
    models: [
      { id: 'Qwen/Qwen3-4B', task: 'chat', toolCalling: 'none', maxTokensFloor: 4096 },
      { id: 'Qwen/Qwen3-1.7B', task: 'chat', toolCalling: 'none', maxTokensFloor: 4096 },
    ],
    freeKind: 'starter',
    limits: { concurrency: 1, reset: 'monthly', note: '$1 credit refreshed every 4 weeks (grant expires), open models <=7B, 1 concurrent' },
    terms: { serveVisitors: 'caution', note: 'Commercial terms not stated; tiny utility budget' },
    priority: 101,
    stripParams: ['reasoning_effort', 'stream_options'],
    discoverModels: true,
    discoverTask: 'chat',
    discoverFreeOnly: false,
    rpmLimit: 5,
  },
  {
    id: 'morph',
    label: 'Morph',
    baseUrl: 'https://api.morphllm.com/v1',
    envKeyName: 'MORPH_API_KEY',
    auth: 'bearer',
    // Specialist only (Fast Apply/WarpGrep/Compact), no general
    // free chat; billing may be locked — every failure must park
    // gracefully (402/403 breaker) and never block other lanes.
    models: [],
    freeKind: 'starter',
    limits: { reset: 'monthly', note: '200 req/month + 250K credits/month specialist free tier, monthly reset, no rollover' },
    terms: { serveVisitors: 'caution', note: 'Commercial use not stated; specialist models only' },
    priority: 102,
    stripParams: ['reasoning_effort', 'stream_options'],
    discoverModels: true,
    discoverTask: 'chat',
    discoverFreeOnly: false,
    rpmLimit: 5,
  },
]);

export const FREE_PROVIDER_IDS: readonly string[] = FREE_PROVIDERS.map((p) => p.id);

/** Fallback/chat-only lanes: fenced from the coding loop. */
export const FREE_FALLBACK_PROVIDER_IDS: ReadonlySet<string> = new Set([
  'uncloseai', 'pollinations', 'aihorde',
  // Tool calling unverified/mixed/specialist — chat fenced.
  'nara', 'sealion', 'longcat', 'nscale', 'publicai', 'bytez', 'morph',
]);

/** Redistribution/data-sharing caution lanes: labelled, lowest
 * priority (behind Kilo in coding, behind every fallback in
 * chat), visitor-only. Pinned by validateFreeProviderRegistry. */
export const FREE_CAUTION_PROVIDER_IDS: ReadonlySet<string> = new Set([
  'xkiro', 'nara', 'tokenharbor', 'agnes',
]);

const FORBIDDEN_ENV_NAMES = new Set([
  'GEMINI_API_KEYS', 'GEMINI_API_KEY', 'GROQ_API_KEYS', 'GROQ_API_KEY',
  'OPENROUTER_API_KEYS', 'OPENROUTER_API_KEY',
]);

export function freeProviderById(id: string): FreeProvider | undefined {
  return FREE_PROVIDERS.find((p) => p.id === id);
}

/** Registry self-validation (tests + boot-time sanity). Returns
 * human-readable problems; [] = valid. */
export function validateFreeProviderRegistry(
  providers: readonly FreeProvider[] = FREE_PROVIDERS,
  nowMs: number = Date.now(),
): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  const priorities = new Set<number>();
  const envNames = new Set<string>();
  const chatPriorities = new Set<number>();
  for (const p of providers) {
    if (!/^[a-z][a-z0-9]*$/.test(p.id)) problems.push(`${p.id}: id must be lowercase alphanumeric`);
    if (ids.has(p.id)) problems.push(`${p.id}: duplicate id`);
    ids.add(p.id);
    if (priorities.has(p.priority)) problems.push(`${p.id}: duplicate priority ${String(p.priority)}`);
    priorities.add(p.priority);
    if (!(p.priority > 0)) problems.push(`${p.id}: priority must be positive`);
    if (p.envKeyName) {
      if (envNames.has(p.envKeyName)) problems.push(`${p.id}: duplicate envKeyName ${p.envKeyName}`);
      envNames.add(p.envKeyName);
    }
    if (p.chatPriority !== undefined) {
      if (chatPriorities.has(p.chatPriority)) problems.push(`${p.id}: duplicate chatPriority ${String(p.chatPriority)}`);
      chatPriorities.add(p.chatPriority);
    }
    if (!(p.rpmLimit > 0)) problems.push(`${p.id}: rpmLimit must be positive`);
    if (p.terms.trainOnPrompts && !p.cautionLabel && p.id !== 'kilo') problems.push(`${p.id}: train-on-prompts lane missing cautionLabel`);
    // C11-H1: EVERY train lane fenced behind clean lanes (Kilo=60 anchor).
    if (p.terms.trainOnPrompts && p.priority < 63) problems.push(`${p.id}: train-on-prompts lane must sit at priority >= 63 behind clean lanes`);
    if (p.freeKind === 'promo-model' && !p.expiresAt && !p.models.some((m) => m.expiresAt)) problems.push(`${p.id}: promo lane missing expiresAt`);
    const baseForUrl = p.baseUrl.replace(/\{[A-Z0-9_]+\}/g, 'placeholder');
    try {
      const url = new URL(baseForUrl);
      if (url.protocol !== 'https:') problems.push(`${p.id}: baseUrl must be https`);
    } catch {
      problems.push(`${p.id}: baseUrl is not a URL`);
    }
    if (p.envKeyName !== null) {
      if (!/^[A-Z][A-Z0-9_]*$/.test(p.envKeyName)) problems.push(`${p.id}: envKeyName shape`);
      if (FORBIDDEN_ENV_NAMES.has(p.envKeyName)) problems.push(`${p.id}: envKeyName must never be a pool env list`);
      if (p.auth !== 'bearer') problems.push(`${p.id}: keyed lane must use bearer auth`);
    } else if (p.auth === 'bearer') {
      problems.push(`${p.id}: keyless lane cannot require bearer auth`);
    }
    for (const extra of p.extraEnvNames ?? []) {
      if (FORBIDDEN_ENV_NAMES.has(extra)) problems.push(`${p.id}: extra env ${extra} is a pool env list`);
    }
    if (p.models.length === 0 && !p.discoverModels) {
      problems.push(`${p.id}: no models and no discovery — lane can never run`);
    }
    const modelKeys = new Set<string>();
    for (const m of p.models) {
      const key = `${m.task}:${m.id}`;
      if (modelKeys.has(key)) problems.push(`${p.id}: duplicate model ${key}`);
      modelKeys.add(key);
      if (!m.id.trim()) problems.push(`${p.id}: empty model id`);
      // Fencing: fallback lanes must never carry a native coding
      // model, whatever a future edit adds.
      if (FREE_FALLBACK_PROVIDER_IDS.has(p.id) && m.toolCalling === 'native' && m.task === 'coding') {
        problems.push(`${p.id}: fallback lane carries native coding model ${m.id} (fencing breach)`);
      }
    }
    if (p.terms.serveVisitors === 'blocked') problems.push(`${p.id}: terms-blocked lane must not be registered`);
    if (p.id === 'kilo' && p.terms.trainOnPrompts !== true) {
      problems.push('kilo: trainOnPrompts fence label missing');
    }
    // Caution fencing: labelled + behind Kilo (priority 60) in the
    // coding order; a caution lane can never be promoted silently.
    if (FREE_CAUTION_PROVIDER_IDS.has(p.id)) {
      if (p.cautionLabel !== true) problems.push(`${p.id}: caution lane missing cautionLabel`);
      if (p.priority < 63) problems.push(`${p.id}: caution lane must sit at priority >= 63 (lowest priority)`);
      if (p.terms.serveVisitors !== 'caution') problems.push(`${p.id}: caution lane terms must be caution`);
    }
    // Fallback fencing for discovery: a chat-fenced lane must
    // never discover coding models into the tool loop.
    if (FREE_FALLBACK_PROVIDER_IDS.has(p.id) && p.discoverTask === 'coding') {
      problems.push(`${p.id}: fallback lane discovers coding models (fencing breach)`);
    }
    if (p.expiresAt !== undefined && Number.isNaN(Date.parse(p.expiresAt))) {
      problems.push(`${p.id}: expiresAt is not a date`);
    }
    void nowMs;
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Lane configuration / availability
// ---------------------------------------------------------------------------

function envValue(env: EnvLike, name: string): string {
  const v = (env[name] || '').trim();
  // Strip only a matched pair of surrounding quotes (B03-L7).
  return v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))
    ? v.slice(1, -1) : v;
}

/** Expiry instant: a date-only expiresAt means end of that UTC day
 * everywhere (B11-L3), matching freeAiChain. */
export function freeExpiryEndMs(expiresAt: string): number {
  return /^\d{4}-\d{2}-\d{2}$/.test(expiresAt)
    ? Date.parse(`${expiresAt}T23:59:59.999Z`) : Date.parse(expiresAt);
}
export function isFreeModelExpired(m: FreeModel, nowMs: number = Date.now()): boolean {
  return m.expiresAt !== undefined && freeExpiryEndMs(m.expiresAt) < nowMs;
}

function flagOff(raw: string | undefined): boolean {
  const v = (raw || '').trim().toLowerCase();
  if (!v) return false;
  if (v === '1' || v === 'true' || v === 'on' || v === 'yes') return false;
  // Pass1: kill switches fail closed — any unrecognised non-empty
  // value (typo like 'offf'/'disabled') turns the lane OFF.
  return true;
}

function flagOn(raw: string | undefined): boolean {
  const v = (raw || '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on' || v === 'yes';
}

/** Per-lane kill switch: FREE_PROVIDER_<ID>_ENABLED=false parks
 * one lane without touching the rest. Absent = registry default. */
export function isFreeProviderLaneEnabled(p: FreeProvider, env: EnvLike = process.env): boolean {
  const raw = env[p.enabledEnvName ?? `FREE_PROVIDER_${p.id.toUpperCase()}_ENABLED`];
  if (flagOff(raw)) return false;
  if (flagOn(raw)) return true;
  return true;
}

/** Configured = enabled, unexpired, terms not blocked, and every
 * required env value present. Keyless lanes need no env — they
 * are on unless killed (FREE_TIER_ENABLED / per-lane switch). */
const registryDisabledLanes = new Set<string>();
/** Why a lane is (not) configured — category only, never an env
 * name or value. Splits the old blanket 'not-configured' so the
 * owner can tell a missing key (LongCat) from a kill switch, an
 * expired promo or a malformed extra env value. */
export type FreeLaneConfiguredReason =
  | 'configured' | 'missing-key' | 'missing-extra-env'
  | 'invalid-extra-env' | 'lane-disabled' | 'tier-disabled'
  | 'expired' | 'terms-blocked' | 'registry-disabled';

export function freeLaneConfiguredReason(
  p: FreeProvider,
  env: EnvLike = process.env,
  nowMs: number = Date.now(),
): FreeLaneConfiguredReason {
  if (registryDisabledLanes.has(p.id)) return 'registry-disabled';
  if (!isFreeProviderLaneEnabled(p, env)) return 'lane-disabled';
  if (p.terms.serveVisitors === 'blocked') return 'terms-blocked';
  if (p.expiresAt !== undefined && freeExpiryEndMs(p.expiresAt) < nowMs) return 'expired';
  if (p.id === 'freeai') return isFreeAiConfigured(env) ? 'configured' : 'missing-key';
  if (p.envKeyName !== null && envValue(env, p.envKeyName).length === 0) return 'missing-key';
  for (const extra of p.extraEnvNames ?? []) {
    const value = envValue(env, extra);
    if (!value) return 'missing-extra-env';
    // Account-id-shaped values land in a URL path: charset-gate
    // them so a malformed env value can never reshape the host.
    if (!/^[A-Za-z0-9_-]{4,128}$/.test(value)) return 'invalid-extra-env';
  }
  return 'configured';
}

export function isFreeProviderLaneConfigured(
  p: FreeProvider,
  env: EnvLike = process.env,
  nowMs: number = Date.now(),
): boolean {
  return freeLaneConfiguredReason(p, env, nowMs) === 'configured';
}

/** Any lane at all (kill switch honoured). This — not a single
 * token — is what "free tier configured" means now. */
export function isFreeTierConfigured(env: EnvLike = process.env, nowMs: number = Date.now()): boolean {
  if (flagOff(env.FREE_TIER_ENABLED)) return false;
  return FREE_PROVIDERS.some((p) => isFreeProviderLaneConfigured(p, env, nowMs));
}

export function configuredFreeProviders(
  env: EnvLike = process.env,
  nowMs: number = Date.now(),
): FreeProvider[] {
  if (flagOff(env.FREE_TIER_ENABLED)) return [];
  return FREE_PROVIDERS
    .filter((p) => isFreeProviderLaneConfigured(p, env, nowMs))
    .sort((a, b) => a.priority - b.priority);
}

// ---------------------------------------------------------------------------
// Per-lane circuit breaker (in-memory; a restart re-probes lanes)
// ---------------------------------------------------------------------------

interface LaneBreaker {
  untilMs: number;
  updatedAtMs?: number;
  /** Hash of the env value that was rejected 401/403. The lane
   * stays off until the operator changes that value. Never the
   * value itself. */
  disabledFingerprint?: string;
}

const laneBreakers = new Map<string, LaneBreaker>();
// A28-M7: local lane pacing (rpm from lane metadata) + consecutive
// failure counts so one visitor cannot park a lane for everyone
// with a single transient failure.
const laneAttemptTimes = new Map<string, number[]>();
const laneFailureCounts = new Map<string, number>();
const laneInFlight = new Map<string, number>();
/** C03-M10: shared lane concurrency accounting for walker + coders. */
export function freeLaneSlotAvailable(providerId: string): boolean {
  const p = freeProviderById(providerId);
  if (!p) return false;
  return (laneInFlight.get(providerId) ?? 0) < (p.limits.concurrency ?? 2);
}
/** Pass4 M3: thrown when a coding-path acquire finds the lane at
 * its concurrency cap. Distinct code (and NO http status) so the
 * orchestrator rotates to the next lane WITHOUT noting a breaker
 * failure — a busy lane is healthy, just full. Message avoids
 * quota/429/unavailable wording for the same reason. */
const FREE_LANE_SLOT_BUSY_CODE = 'free_lane_slot_busy';
export function isFreeLaneSlotBusyError(err: unknown): boolean {
  return !!err && typeof err === 'object'
    && (err as { code?: unknown }).code === FREE_LANE_SLOT_BUSY_CODE;
}
/** Atomic slot acquire (Pass4 M3): the cap check and the increment
 * run in one synchronous step, so concurrent coding turns/coders
 * cannot both pass a stale freeLaneSlotAvailable() check and exceed
 * the lane cap. Non-free keys hold no slot (null, proceed); a free
 * lane at cap FAILS the acquire instead of silently over-admitting. */
export function acquireFreeLaneSlot(keyId: string | null | undefined): string | null {
  const p = freeProviderForKeyId(keyId);
  if (!p) return null;
  const cap = p.limits.concurrency ?? 2;
  const inFlight = laneInFlight.get(p.id) ?? 0;
  if (inFlight >= cap) {
    const err = new Error(
      `Free lane ${p.id} is at its concurrency cap (${String(cap)} in flight) — failing over to the next lane.`,
    ) as Error & { code: string };
    err.code = FREE_LANE_SLOT_BUSY_CODE;
    throw err;
  }
  laneInFlight.set(p.id, inFlight + 1);
  return p.id;
}
export function releaseFreeLaneSlot(providerId: string | null): void {
  if (!providerId) return;
  laneInFlight.set(providerId, Math.max(0, (laneInFlight.get(providerId) ?? 1) - 1));
}
// B11-M7: per-model breaker for model-shaped faults.
const modelBreakers = new Map<string, { failures: number; untilMs: number; lastFailureMs?: number }>();
const laneReprobeCounts = new Map<string, number>();
export function isFreeModelParked(providerId: string, modelId: string, nowMs: number = Date.now()): boolean {
  const b = modelBreakers.get(`${providerId}:${modelId}`);
  return !!b && b.untilMs > nowMs;
}

export function noteFreeProviderAttempt(providerId: string, nowMs: number = Date.now()): void {
  const arr = (laneAttemptTimes.get(providerId) ?? []).filter((t) => nowMs - t < 3_600_000);
  arr.push(nowMs);
  laneAttemptTimes.set(providerId, arr.slice(-1000));
}

export function isFreeLanePacingExhausted(p: FreeProvider, nowMs: number = Date.now()): boolean {
  const arr = laneAttemptTimes.get(p.id) ?? [];
  // C11-L8: hourly cap (Kilo 200/hr/IP) enforced locally too.
  if (p.limits.requestsPerHour && arr.filter((t) => nowMs - t < 3_600_000).length >= p.limits.requestsPerHour) return true;
  const rpm = p.limits.rpm;
  if (!rpm || rpm <= 0) return false;
  return arr.filter((t) => nowMs - t < 60_000).length >= rpm;
}

function fingerprint(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 16);
}

export function isFreeProviderCircuitOpen(
  p: FreeProvider,
  env: EnvLike = process.env,
  nowMs: number = Date.now(),
): boolean {
  if (isFreeLanePacingExhausted(p, nowMs)) return true;
  const breaker = laneBreakers.get(p.id);
  if (!breaker) return false;
  if (breaker.disabledFingerprint) {
    const current = p.envKeyName ? envValue(env, p.envKeyName) : '';
    if (current && fingerprint(current) === breaker.disabledFingerprint) return true;
    if (!current) return true;
    laneBreakers.delete(p.id); // value rotated — lane may retry
    return false;
  }
  return breaker.untilMs > nowMs;
}

export function noteFreeProviderFailure(
  providerId: string,
  input: { status?: number; retryAfterSeconds?: number; model?: string; countAttempt?: boolean },
  env: EnvLike = process.env,
  nowMs: number = Date.now(),
): void {
  const p = freeProviderById(providerId);
  if (!p) return;
  if (input.countAttempt !== false) noteFreeProviderAttempt(providerId, nowMs);
  const status = input.status;
  // B03-M11: model-shaped faults must not inflate lane failure counts.
  const failures = (status === 400 || status === 404 || status === 422)
    ? (laneFailureCounts.get(p.id) ?? 0)
    : (laneFailureCounts.get(p.id) ?? 0) + 1;
  if (failures > 0) laneFailureCounts.set(p.id, failures);
  const existing = laneBreakers.get(p.id);
  const preserveDisabled = existing?.disabledFingerprint;
  if (status === 400 || status === 404 || status === 422) {
    // Model-shaped fault: never park the whole lane, but park the
    // MODEL after repeats so a dead id is not retried first forever.
    if (input.model) {
      const k = `${p.id}:${input.model}`;
      const prev = modelBreakers.get(k);
      // Pass3 merge: decay after 1 h quiet (C03-M10; C11-L3 same fix).
      const decayed = prev && prev.lastFailureMs !== undefined && nowMs - prev.lastFailureMs > 60 * 60_000;
      const n = (decayed ? 0 : (prev?.failures ?? 0)) + 1;
      modelBreakers.set(k, { failures: n, lastFailureMs: nowMs, untilMs: n >= 2 ? nowMs + Math.min(30 * 60_000, 5 * 60_000 * 2 ** (n - 2)) : 0 });
      if (modelBreakers.size > 500) modelBreakers.delete(modelBreakers.keys().next().value as string);
    }
    return;
  }
  if (status === 401) {
    const value = p.envKeyName ? envValue(env, p.envKeyName) : '';
    if (value) {
      laneBreakers.set(p.id, { untilMs: 0, disabledFingerprint: fingerprint(value), updatedAtMs: nowMs });
    } else {
      laneBreakers.set(p.id, { untilMs: nowMs + 15 * 60_000, updatedAtMs: nowMs });
    }
    return;
  }
  if (status === 403) {
    const reprobes = (laneReprobeCounts.get(p.id) ?? 0) + 1;
    laneReprobeCounts.set(p.id, reprobes);
    // Pass3 merge (C11-L5 + C03-M10): bounded re-probes park at most
    // 2 h each; after >5 reprobes the lane is treated as dead (30 d).
    const parkMs = reprobes > 5 ? 24 * 60 * 60_000 : Math.min(15 * 60_000 * 2 ** Math.min(failures - 1, 2), 60 * 60_000);
    if (!preserveDisabled) laneBreakers.set(p.id, { untilMs: Math.max(existing?.untilMs ?? 0, nowMs + parkMs), updatedAtMs: nowMs });
    return;
  }
  if (status === 429) {
    // Provider Retry-After wins; without one, escalate from 60s
    // on repeated failures instead of a flat 5m park per hit.
    const retrySec = input.retryAfterSeconds && input.retryAfterSeconds > 0
      ? input.retryAfterSeconds
      : Math.min(30 * 2 ** (failures - 1), 900);
    const parkSec = Math.min(Math.max(retrySec, input.retryAfterSeconds ? 1 : 30), 900); // Retry-After wins, even when short; softened cap 15m
    laneBreakers.set(p.id, {
      untilMs: Math.max(existing?.untilMs ?? 0, nowMs + parkSec * 1000),
      ...(preserveDisabled ? { disabledFingerprint: preserveDisabled } : {}),
      updatedAtMs: nowMs,
    });
    return;
  }
  if (status === 402) {
    const reprobes = (laneReprobeCounts.get(p.id) ?? 0) + 1;
    laneReprobeCounts.set(p.id, reprobes);
    const parkMs = reprobes > 5
      ? (p.freeKind === 'starter' ? 7 * 24 * 60 * 60_000 : 24 * 60 * 60_000)
      : (p.freeKind === 'starter' ? 24 * 60 * 60_000 : 60 * 60_000);
    laneBreakers.set(p.id, {
      untilMs: Math.max(existing?.untilMs ?? 0, nowMs + parkMs),
      ...(preserveDisabled ? { disabledFingerprint: preserveDisabled } : {}),
      updatedAtMs: nowMs,
    });
    return;
  }
  // 5xx / network: brief park first, longer on repeats — one
  // transient failure must not hide a lane for long.
  if (!preserveDisabled) {
    const parkMs = failures < 2 ? 5_000 : 30_000;
    laneBreakers.set(p.id, { untilMs: Math.max(existing?.untilMs ?? 0, nowMs + parkMs), updatedAtMs: nowMs });
  }
}

export function noteFreeProviderSuccess(providerId: string, attemptStartedAtMs?: number, model?: string, opts?: { countAttempt?: boolean }): void {
  if (opts?.countAttempt !== false) noteFreeProviderAttempt(providerId);
  laneReprobeCounts.delete(providerId);
  if (model) modelBreakers.delete(`${providerId}:${model}`);
  laneFailureCounts.delete(providerId);
  const breaker = laneBreakers.get(providerId);
  if (!breaker) return;
  if (breaker.disabledFingerprint) return; // only env rotation clears
  // A success that was in flight before the park was noted must not
  // clear that newer park.
  if (attemptStartedAtMs !== undefined && (breaker.updatedAtMs ?? 0) > attemptStartedAtMs) return;
  laneBreakers.delete(providerId);
}

/** Seconds until the soonest parked lane reopens (for honest
 * Retry-After on exhaustion), or undefined when none is parked. */
export function freeProviderRetryAfterSeconds(nowMs: number = Date.now()): number | undefined {
  let soonest: number | undefined;
  for (const breaker of laneBreakers.values()) {
    if (breaker.untilMs > nowMs) {
      const sec = Math.ceil((breaker.untilMs - nowMs) / 1000);
      soonest = soonest === undefined ? sec : Math.min(soonest, sec);
    }
  }
  return soonest;
}

/** Is at least one lane usable right now (configured + breaker
 * closed)? Optionally for a task class: 'coding' needs a native
 * coding model (or discovery on a tool lane); 'chat' any lane. */
export function hasAvailableFreeLane(
  env: EnvLike = process.env,
  task: 'coding' | 'chat' = 'chat',
  nowMs: number = Date.now(),
): boolean {
  return configuredFreeProviders(env, nowMs).some((p) => {
    if (isFreeProviderCircuitOpen(p, env, nowMs)) return false;
    const cached = discoveryCache.get(discoveryCacheKey(p, env));
    // Discovery can still yield models only when there is no fresh
    // cache; a fresh cache (empty or all-expired) is authoritative.
    const cacheFresh = !!cached && nowMs - cached.atMs < (cached.failed ? DISCOVERY_FAILURE_TTL_MS : DISCOVERY_TTL_MS);
    // C11-M4/M5: unknown discovery is NOT available for admission;
    // a discovery lane counts only after it has actually yielded,
    // or with fresh cached models. Park-filter discovered too.
    const discoveryUsable = p.discoverModels === true && !cacheFresh && discoveryYielded.has(p.id);
    const liveStatic = p.models.filter((m) => !isFreeModelExpired(m, nowMs) && !isFreeModelParked(p.id, m.id, nowMs));
    const liveDiscovered = (cached?.models ?? []).filter((m) => !isFreeModelExpired(m, nowMs) && !isFreeModelParked(p.id, m.id, nowMs) && !isExpiredPromoModel(m.id, nowMs));
    if (task === 'chat') return p.id !== 'morph' && (liveStatic.length > 0 || liveDiscovered.length > 0 || discoveryUsable);
    if (FREE_FALLBACK_PROVIDER_IDS.has(p.id)) return false;
    return liveStatic.some((m) => m.task === 'coding' && m.toolCalling === 'native')
      || liveDiscovered.some((m) => m.task === 'coding' && m.toolCalling === 'native')
      || discoveryUsable;
  });
}

export interface FreeProviderLaneStatus {
  id: string;
  label: string;
  configured: boolean;
  /** Category split of the configured state (missing-key /
   * lane-disabled / tier-disabled / expired / ...). */
  configuredReason: FreeLaneConfiguredReason;
  available: boolean;
  trainOnPrompts: boolean;
  /** Redistribution/data-sharing caution lane (labelled, fenced
   * behind clean lanes unless explicitly pinned by the owner). */
  caution: boolean;
  freeKind: FreeKind;
  /** Chat/fallback only — never in the coding tool loop. */
  chatOnly: boolean;
  /** Specialist lane with no general chat (Morph). */
  specialist: boolean;
  /** Circuit breaker / pacing park is open right now. */
  parked: boolean;
  /** Live model count: unexpired static rows + fresh discovery
   * cache when present (never triggers a discovery fetch). */
  modelCount: number;
  /** Short operator note for special lanes (Morph billing lock,
   * starter-credit parking). Secret-free, no env names. */
  note?: string;
}

/** Secret-free lane status. The full list is owner/admin-only at
 * the route (server.ts); visitors get train labels only. No env
 * names, keys or upstream model ids ever appear here. */
export function freeProviderLaneStatus(
  env: EnvLike = process.env,
  nowMs: number = Date.now(),
): FreeProviderLaneStatus[] {
  const tierOff = flagOff(env.FREE_TIER_ENABLED);
  return FREE_PROVIDERS.map((p) => {
    const configured = !tierOff && isFreeProviderLaneConfigured(p, env, nowMs);
    const parked = configured && isFreeProviderCircuitOpen(p, env, nowMs);
    const ids = new Set<string>();
    for (const m of p.models) {
      if (!isFreeModelExpired(m, nowMs) && !isExpiredPromoModel(m.id, nowMs)) ids.add(m.id);
    }
    const cached = discoveryCache.get(discoveryCacheKey(p, env));
    if (cached && nowMs - cached.atMs < (cached.failed ? DISCOVERY_FAILURE_TTL_MS : DISCOVERY_TTL_MS)) {
      for (const m of cached.models) {
        if (!isFreeModelExpired(m, nowMs) && !isExpiredPromoModel(m.id, nowMs)) ids.add(m.id);
      }
    }
    return {
      id: p.id,
      label: p.label,
      configured,
      configuredReason: tierOff
        ? 'tier-disabled'
        : freeLaneConfiguredReason(p, env, nowMs),
      available: configured && p.id !== 'morph' && !parked,
      trainOnPrompts: p.terms.trainOnPrompts === true,
      caution: p.cautionLabel === true,
      freeKind: p.freeKind,
      chatOnly: FREE_FALLBACK_PROVIDER_IDS.has(p.id),
      specialist: p.id === 'morph',
      parked,
      modelCount: ids.size,
      ...(p.id === 'morph'
        ? { note: 'Specialist only (Fast Apply/WarpGrep/Compact) — no general chat; billing may be locked, failures park gracefully.' }
        : p.freeKind === 'starter'
          ? { note: 'Starter credit — lane parks when the credit ends.' }
          : {}),
    };
  });
}

/** Validate a client-sent preferred free lane id. Only a
 * registered, general-chat lane counts; Morph (specialist) and
 * anything unknown read as no preference. */
export function normalizePreferredFreeLaneId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  if (!id || id === 'morph') return null;
  return freeProviderById(id) ? id : null;
}

/** Train/caution fencing for a preferred lane. Clean preference
 * (or an explicit owner pin — consent) goes first; a visitor
 * train/caution preference only leads the train/caution tail
 * behind every clean lane. Auto order is untouched. */
function orderFreeLanesPreferred(
  lanes: FreeProvider[],
  preferredLaneId: string | null | undefined,
  opts: { explicitConsent?: boolean } = {},
): FreeProvider[] {
  const preferred = normalizePreferredFreeLaneId(preferredLaneId);
  if (!preferred) return lanes;
  const head = lanes.filter((p) => p.id === preferred);
  if (head.length === 0) return lanes;
  const rest = lanes.filter((p) => p.id !== preferred);
  if (opts.explicitConsent || !isFreeTrainOrCautionLane(head[0] as FreeProvider)) {
    return [...head, ...rest];
  }
  const clean = rest.filter((p) => !isFreeTrainOrCautionLane(p));
  const tail = rest.filter((p) => isFreeTrainOrCautionLane(p));
  return [...clean, ...head, ...tail];
}

// ---------------------------------------------------------------------------
// URL / auth resolution
// ---------------------------------------------------------------------------

export function freeProviderBaseUrl(p: FreeProvider, env: EnvLike = process.env): string {
  if (p.id === 'freeai') return freeAiBaseUrl(env);
  let base = p.baseUrl;
  for (const extra of p.extraEnvNames ?? []) {
    base = base.replace(`{${extra}}`, envValue(env, extra));
  }
  return base.replace(/\/+$/, '');
}

export function freeProviderChatCompletionsUrl(p: FreeProvider, env: EnvLike = process.env): string {
  const base = freeProviderBaseUrl(p, env);
  if (p.chatCompletionsPath) return `${base}${p.chatCompletionsPath}`;
  if (/\/v\d+$/.test(base)) return `${base}/chat/completions`;
  return `${base}/v1/chat/completions`;
}

function laneApiKey(p: FreeProvider, env: EnvLike): string {
  if (p.envKeyName) return envValue(env, p.envKeyName);
  if (p.id === 'aihorde') return '0000000000'; // documented anonymous key
  return 'keyless';
}

function laneHeaders(p: FreeProvider, env: EnvLike): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(p.extraHeaders ?? {}) };
  if (p.auth !== 'none') headers.Authorization = `Bearer ${laneApiKey(p, env)}`;
  return headers;
}

// ---------------------------------------------------------------------------
// Model discovery (rotating free lineups), cached, fail-soft
// ---------------------------------------------------------------------------

interface DiscoveryCacheEntry {
  atMs: number;
  models: FreeModel[];
  failed: boolean;
}

const discoveryCache = new Map<string, DiscoveryCacheEntry>();
const discoveryYielded = new Set<string>();
/** C03-L10: bounded cache; rotation evicts other fingerprints. */
function setDiscoveryCache(cacheKey: string, entry: DiscoveryCacheEntry): void {
  const lanePrefix = `${cacheKey.split(':')[0]}:`;
  for (const [k, v] of discoveryCache) {
    const ttl = v.failed ? DISCOVERY_FAILURE_TTL_MS : DISCOVERY_TTL_MS;
    if (k !== cacheKey && (k.startsWith(lanePrefix) || Date.now() - v.atMs >= ttl)) discoveryCache.delete(k);
  }
  discoveryCache.set(cacheKey, entry);
  while (discoveryCache.size > 128) discoveryCache.delete(discoveryCache.keys().next().value as string);
}
const discoveryInFlight = new Map<string, Promise<FreeModel[]>>();
const DISCOVERY_TTL_MS = 60 * 60_000;
const DISCOVERY_FAILURE_TTL_MS = 5 * 60_000;
const DISCOVERY_TIMEOUT_MS = 8_000;
const DISCOVERY_MODEL_CAP = 128; // all free models, not a sample
/** Catalog payloads (Bytez/Novita) exceed the 1 MiB default JSON
 * cap; discovery reads up to 8 MiB, still streaming-capped. */
const DISCOVERY_BODY_CAP_BYTES = 8 * 1024 * 1024;

type FetchFn = typeof fetch;

/** Cache identity includes base URL + key fingerprint so rotation
 * never serves the old account's models (B11-M8/B03-M10). */
function discoveryCacheKey(p: FreeProvider, env: EnvLike): string {
  const key = p.envKeyName ? envValue(env, p.envKeyName) : '';
  return `${p.id}:${fingerprint(`${freeProviderBaseUrl(p, env)}|${key}`)}`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function priceValue(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return null;
}
/** Pricing shapes must never mask each other (audit NO-GO): every
 * present spelling — pricingPerMillion (top-level and nested under
 * pricing), pricing prompt/input + completion/output (scalar or
 * nested per-million/price record), and direct input_price/
 * output_price — is validated independently. A malformed or
 * negative spelling, or a present-but-partial shape, excludes the
 * model outright; entryPrice is the MAX total across complete
 * shapes (never the first/cheapest), and any single nonzero
 * component anywhere vetoes free-only admission. Null/undefined
 * counts as absent (it cannot mask anything once every other
 * spelling is checked on its own). */
interface PriceSide { value: number | null; malformed: boolean; nonzero: boolean }
interface PriceAnalysis { malformed: boolean; nonzero: boolean; total: number | null }
const PER_MILLION_KEYS = [
  'price_per_million_t', 'per_million', 'price_per_m_decimal',
  'price_per_million_decimal', 'price_per_million', 'per_million_tokens',
] as const;
function pricePresent(o: Record<string, unknown>, key: string): boolean {
  return key in o && o[key] !== undefined && o[key] !== null;
}
/** One price spelling normalised to per-token. scalarDivisor is
 * the shape's own unit (1e6 for pricingPerMillion holders, the
 * pricing unit divisor, else 1); nested per-million keys always
 * divide by 1e6 (never double-divided by a unit declaration),
 * a nested plain `price` uses scalarDivisor. A record with no
 * recognised spelling (e.g. {amount: 5}) is malformed. */
function priceSpelling(value: unknown, scalarDivisor: number): PriceSide {
  if (isRecord(value)) {
    let best: number | null = null;
    let malformed = false;
    let nonzero = false;
    let recognised = false;
    const take = (raw: unknown, divisor: number): void => {
      recognised = true;
      const n = priceValue(raw);
      if (n === null) { malformed = true; return; }
      if (n > 0) nonzero = true;
      const perToken = n / divisor;
      best = best === null ? perToken : Math.max(best, perToken);
    };
    for (const key of PER_MILLION_KEYS) {
      if (pricePresent(value, key)) take(value[key], 1_000_000);
    }
    if (pricePresent(value, 'price')) take(value.price, scalarDivisor);
    if (!recognised) malformed = true;
    return { value: best, malformed, nonzero };
  }
  const n = priceValue(value);
  if (n === null) return { value: null, malformed: true, nonzero: false };
  return { value: n / scalarDivisor, malformed: false, nonzero: n > 0 };
}
/** One side (prompt or completion) across all its alias
 * spellings: each present alias validated, side = max. */
function priceSide(
  holder: Record<string, unknown>, aliases: readonly string[], scalarDivisor: number,
): PriceSide {
  let best: number | null = null;
  let malformed = false;
  let nonzero = false;
  for (const alias of aliases) {
    if (!pricePresent(holder, alias)) continue;
    const side = priceSpelling(holder[alias], scalarDivisor);
    malformed = malformed || side.malformed;
    nonzero = nonzero || side.nonzero;
    if (side.value !== null) best = best === null ? side.value : Math.max(best, side.value);
  }
  return { value: best, malformed, nonzero };
}
function analyzeEntryPricing(entry: Record<string, unknown>): PriceAnalysis {
  let malformed = false;
  let nonzero = false;
  const totals: number[] = [];
  // A present shape must be complete: both sides present and
  // valid, or the whole entry is refused.
  const addShape = (a: PriceSide, b: PriceSide): void => {
    malformed = malformed || a.malformed || b.malformed;
    nonzero = nonzero || a.nonzero || b.nonzero;
    if (a.value === null || b.value === null) { malformed = true; return; }
    const total = a.value + b.value;
    if (!Number.isFinite(total)) { malformed = true; return; }
    totals.push(total);
  };
  const addHolder = (holder: unknown): void => {
    if (!isRecord(holder)) { malformed = true; return; }
    addShape(
      priceSide(holder, ['input', 'prompt', 'input_price'], 1_000_000),
      priceSide(holder, ['output', 'completion', 'output_price'], 1_000_000),
    );
  };
  if (pricePresent(entry, 'pricingPerMillion')) addHolder(entry.pricingPerMillion);
  if (pricePresent(entry, 'pricing')) {
    if (!isRecord(entry.pricing)) {
      malformed = true;
    } else {
      const pricing = entry.pricing;
      const hasNestedHolder = pricePresent(pricing, 'pricingPerMillion');
      if (hasNestedHolder) addHolder(pricing.pricingPerMillion);
      const sideAliases = ['prompt', 'input', 'input_price', 'completion', 'output', 'output_price'];
      const hasSides = sideAliases.some((k) => pricePresent(pricing, k));
      if (hasSides) {
        // Declared per-1M unit normalises scalar/plain prices;
        // conflicting unit spellings take the larger price.
        const units = ['unit', 'units']
          .filter((k) => pricePresent(pricing, k))
          .map((k) => String(pricing[k]).toLowerCase());
        const divisor = units.length > 0
          && units.every((u) => /1m|million|per_million/.test(u)) ? 1_000_000 : 1;
        addShape(
          priceSide(pricing, ['prompt', 'input', 'input_price'], divisor),
          priceSide(pricing, ['completion', 'output', 'output_price'], divisor),
        );
      } else if (!hasNestedHolder) {
        // A pricing object stating no recognised price at all
        // (empty, unit-only, unknown keys) is malformed, not free.
        malformed = true;
      }
    }
  }
  if (pricePresent(entry, 'input_price') || pricePresent(entry, 'output_price')) {
    addShape(
      priceSide(entry, ['input_price'], 1),
      priceSide(entry, ['output_price'], 1),
    );
  }
  return {
    malformed,
    nonzero,
    total: malformed || totals.length === 0 ? null : Math.max(...totals),
  };
}
function entryPrice(entry: Record<string, unknown>): number | null {
  return analyzeEntryPricing(entry).total;
}
function pricingMalformed(entry: Record<string, unknown>): boolean {
  // C11-M8: any present pricing spelling must parse fully,
  // non-negative, with no shape masking another.
  return analyzeEntryPricing(entry).malformed;
}
/** C11-M9: expired promo models (bare + :free variants). */
export function isExpiredPromoModel(id: string, nowMs: number = Date.now()): boolean {
  const bare = id.replace(/:free$/, '').split('/').pop() ?? id;
  const exp = FREEAI_MODEL_EXPIRY[bare] ?? FREEAI_MODEL_EXPIRY[id];
  return exp !== undefined && freeExpiryEndMs(exp) < nowMs;
}
/** C03-M10: any single nonzero price component vetoes free-only. */
function hasNonzeroPriceComponent(entry: Record<string, unknown>): boolean {
  return analyzeEntryPricing(entry).nonzero;
}
function truthyFlag(v: unknown): boolean {
  return v === true || v === 1 || (typeof v === 'string' && ['true','yes','1'].includes(v.trim().toLowerCase()));
}
function trainFlagOf(entry: Record<string, unknown>): boolean {
  const nested = [entry.data_policy, entry.dataPolicy, entry.privacy, entry.terms]
    .filter(isRecord).flatMap((o) => [o.trainingPermitted, o.training_permitted, o.mayTrainOnYourPrompts, o.may_train_on_prompts, o.train_on_prompts, o.trains_on_prompts, o.data_used_for_training, o.dataUsedForTraining]);
  return [entry.trainingPermitted, entry.training_permitted, entry.mayTrainOnYourPrompts,
    entry.may_train_on_prompts, entry.train_on_prompts, entry.trains_on_prompts,
    entry.data_used_for_training, entry.dataUsedForTraining, ...nested].some(truthyFlag);
}
/** Reject advertised non-chat modalities (embedding/TTS/image/...). */
function isNonChatEntry(entry: Record<string, unknown>, id: string): boolean {
  const arch = isRecord(entry.architecture) ? entry.architecture : null;
  const modality = String(arch?.modality ?? entry.modality ?? entry.type ?? entry.category ?? '').toLowerCase();
  if (modality && /(embed|tts|speech|audio|image|video|rerank|moderation|transcri)/.test(modality)
      && !modality.includes('text->text') && !modality.includes('text+image->text')) return true;
  const outMods = arch?.output_modalities ?? entry.output_modalities;
  if (Array.isArray(outMods) && outMods.length > 0 && !outMods.some((m) => String(m).toLowerCase() === 'text')) return true;
  return /(^|[-_/])(embed|embedding|tts|whisper|rerank|moderation)([-_/]|$)/i.test(id);
}
// Starter-credit ceiling: prompt+completion <= $5 per 1M tokens
// (per-token pricing convention). Unpriced = refused (B11-H3).
const STARTER_PRICE_CEILING_PER_TOKEN = 5e-6;

/** Parse a /models payload into lane models, applying each lane's
 * free-only filter. Exported for tests. */
export function parseDiscoveredModels(
  p: FreeProvider, payload: unknown, nowMs: number = Date.now(), laneKey = '',
): FreeModel[] {
  const rawData = isRecord(payload) && Array.isArray(payload.data) ? payload.data : [];
  const priceOf = (e: unknown): number => {
    if (!isRecord(e)) return Number.POSITIVE_INFINITY;
    return entryPrice(e) ?? Number.POSITIVE_INFINITY;
  };
  const workerCount = (e: unknown): number => {
    if (!isRecord(e)) return 0;
    const n = Number(e.workers ?? e.worker_count ?? e.workerCount ?? e.count ?? 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  // Starter-credit lanes: cheapest first, never arbitrary catalog
  // order. AI Horde: most workers first (queue latency), so the
  // diagnose/chat head model is the one most likely to answer.
  const data = p.id === 'aihorde'
    ? [...rawData].sort((a, b) => workerCount(b) - workerCount(a))
    : p.freeKind === 'starter' && !p.discoverFreeOnly
      ? [...rawData].sort((a, b) => priceOf(a) - priceOf(b))
      : rawData;
  const out: FreeModel[] = [];
  for (const entry of data) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || !entry.id.trim() || entry.id.trim().length > 200) continue;
    const id = entry.id.trim();
    // A discovered id carrying the lane key (raw or encoded
    // spelling) is never admitted: model ids leave the server
    // (X-Free-Model, body/chunk model, key-config model), so
    // scrubbing them after the fact is not enough on its own.
    if (laneKey && scrubLaneKeyLiteral(id, laneKey) !== id) continue;
    const supported = Array.isArray(entry.supported_parameters)
      ? entry.supported_parameters.filter((x): x is string => typeof x === 'string')
      : null;
    const caps = isRecord(entry.capabilities) ? entry.capabilities : null;
    const featureList = [entry.features, entry.supported_features]
      .flatMap((f) => (Array.isArray(f)
        ? f.filter((x): x is string => typeof x === 'string').map((x) => x.toLowerCase())
        : []));
    const featureRecord = isRecord(entry.features) ? entry.features : null;
    const toolsSupported = supported?.includes('tools') === true
      || truthyFlag(entry.supports_tool_calling) || truthyFlag(entry.supports_tools)
      || truthyFlag(caps?.tools) || truthyFlag(caps?.function_call) || truthyFlag(caps?.tool_calling)
      // Novita advertises tool support via features[], not caps.
      || featureList.some((f) => f === 'tools' || f === 'tool_calling' || f === 'function_calling' || f === 'function_call')
      || truthyFlag(featureRecord?.tools) || truthyFlag(featureRecord?.tool_calling)
      || truthyFlag(featureRecord?.function_calling);
    if (isNonChatEntry(entry, id)) continue;
    if (isExpiredPromoModel(id, nowMs)) continue; // C11-M9
    if (pricingMalformed(entry)) continue; // C11-M8
    const price = entryPrice(entry);
    const nonzeroPriced = hasNonzeroPriceComponent(entry);
    if (p.id === 'kilo') {
      if (nonzeroPriced) continue; // B11-M4: pricing vetoes :free
      // Keyless only for :free models (plus the documented auto
      // routes, already static). A paid id here must never be
      // called keyless or with a placeholder key.
      if (!id.endsWith(':free')) continue;
      if (!toolsSupported) continue;
      out.push({ id, task: 'coding', toolCalling: 'native' });
    } else if (p.id === 'requesty') {
      // $0-proven only: pricing prompt+completion both zero, or a
      // :free id. Unknown pricing is treated as paid (never call).
      const zeroPriced = price === 0;
      if (nonzeroPriced) continue;
      if (!zeroPriced && !id.endsWith(':free')) continue;
      if (trainFlagOf(entry)) continue;
      if (!toolsSupported) continue;
      out.push({ id, task: 'coding', toolCalling: 'native' });
    } else if (p.id === 'bytez') {
      // Bytez catalog is unpriced: the starter price gate would
      // refuse every model. Chat-only, open-weight namespaces
      // only — closed/proprietary prefixes are never called on
      // the tiny credit, and a nonzero price above the starter
      // ceiling still vetoes. Reasoning floor: Qwen3-class
      // models think before answering.
      if (/^(openai|anthropic|google|xai|cohere|ai21|amazon|azure|bedrock)\//i.test(id)) continue;
      if (price !== null && price > STARTER_PRICE_CEILING_PER_TOKEN) continue;
      if (trainFlagOf(entry)) continue;
      out.push({ id, task: 'chat', toolCalling: 'none', maxTokensFloor: 4096 });
    } else if (p.id === 'uncloseai') {
      out.push({ id, task: 'chat', toolCalling: 'emulated', maxTokensFloor: 8000 });
    } else if (p.id === 'aihorde') {
      out.push({ id, task: 'chat', toolCalling: 'none', maxTokensCap: 1024 });
    } else if (p.discoverModels && p.discoverTask) {
      // Generic lanes (2026-12-14 keyed candidates). Free-only
      // lanes accept provably-free ids only (:free, $0 pricing,
      // explicit free flag) — unknown pricing is treated as paid
      // and never called. Starter lanes spend their credit on
      // the catalog as listed, bounded by caps + the 402 breaker.
      const zeroPriced = price === 0;
      const freeFlag = [entry.free, entry.is_free, entry.isFree, entry.free_tier].some(truthyFlag) || entry.access_tier === 'free' || id.endsWith('-free');
      // xKiro: a non-free access_tier vetoes even a :free-looking
      // id — the tier field is the billing truth on that catalog.
      if (p.id === 'xkiro' && typeof entry.access_tier === 'string'
        && entry.access_tier.trim().toLowerCase() !== 'free') continue;
      if (p.discoverFreeOnly) {
        if (nonzeroPriced) continue; // pricing vetoes :free/free-flag
        if (!id.endsWith(':free') && !zeroPriced && !freeFlag) continue;
      } else if (p.freeKind === 'starter') {
        // Starter credit: require known pricing under the ceiling;
        // unpriced is treated as paid-and-refused (B11-H3).
        if (price === null || price > STARTER_PRICE_CEILING_PER_TOKEN) continue;
      }
      // else: recurring free-tier lane whose whole catalog is
      // free-quota covered (SambaNova/Nara/SEA-LION) — accept all,
      // unless the catalog itself prices the model nonzero.
      else if (nonzeroPriced) continue;
      if (trainFlagOf(entry) && !p.cautionLabel) continue;
      if (p.discoverTask === 'coding') {
        // Unverified tool support never enters the coding loop —
        // except bazaarlink, whose catalog omits the field entirely
        // (gateway tool flow verified; a model that rejects tools
        // fails over to the next model/lane).
        if (!toolsSupported) {
          // BazaarLink catalog omits tool fields: chat-only until
          // a probe proves native tool_calls (never coding loop).
          if (p.id === 'bazaarlink' && supported === null && !caps) out.push({ id, task: 'chat', toolCalling: 'none' });
          continue;
        }
        out.push({ id, task: 'coding', toolCalling: 'native' });
      } else {
        out.push({
          id, task: 'chat', toolCalling: 'none',
          ...(p.id === 'sealion' ? { maxTokensFloor: 4096 } : {}),
        });
      }
    } else {
      continue;
    }
    if (out.length >= DISCOVERY_MODEL_CAP) break;
  }
  // Reasoning floor: discovered reasoning/thinking models return
  // empty content on a small max_tokens budget. Floor them in
  // the parser so every walker/diagnose inherits it (a hard cap
  // below the floor still wins at send time).
  const reasoningIds = new Set<string>();
  for (const entry of data) {
    if (!isRecord(entry) || typeof entry.id !== 'string') continue;
    const id = entry.id.trim();
    if (truthyFlag(entry.reasoning) || truthyFlag(entry.thinking)
      || truthyFlag(entry.supports_reasoning) || truthyFlag(entry.is_reasoning)
      || /(reason|thinking|qwq|deepseek-r\d|[-_/]r1\b|glm-4\.[57])/i.test(id)) {
      reasoningIds.add(id);
    }
  }
  return out.map((m) => (reasoningIds.has(m.id) && !m.maxTokensFloor
    && (m.maxTokensCap === undefined || m.maxTokensCap >= 4096)
    ? { ...m, maxTokensFloor: 4096 }
    : m));
}

export async function discoverFreeProviderModels(
  p: FreeProvider,
  opts: { env?: EnvLike; fetchFn?: FetchFn; nowMs?: number; deadlineMs?: number; signal?: AbortSignal } = {},
): Promise<FreeModel[]> {
  if (!p.discoverModels) return [];
  const env = opts.env ?? process.env;
  const nowMs = Date.now(); // real clock stamps TTLs (B11-M8)
  const cacheKey = discoveryCacheKey(p, env);
  const cached = discoveryCache.get(cacheKey);
  if (cached) {
    const ttl = cached.failed ? DISCOVERY_FAILURE_TTL_MS : DISCOVERY_TTL_MS;
    if (nowMs - cached.atMs < ttl) return cached.models;
  }
  const inFlight = discoveryInFlight.get(cacheKey);
  // Pass3 merge (C11-L4 + C03-M10): non-signal callers join the
  // in-flight discovery directly; signal callers join but retry on
  // their own if the first caller's abort emptied the result.
  if (inFlight && !opts.signal) return inFlight;
  if (inFlight) {
    const joined = await inFlight;
    if (joined.length || opts.signal?.aborted || discoveryCache.has(cacheKey)) return joined;
    return discoverFreeProviderModels(p, opts);
  }
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.deadlineMs !== undefined
    ? Math.max(1, Math.min(DISCOVERY_TIMEOUT_MS, opts.deadlineMs - Date.now()))
    : DISCOVERY_TIMEOUT_MS;
  const run = (async (): Promise<FreeModel[]> => {
    // (cache bound enforced on set below)
    try {
      const signals = [AbortSignal.timeout(timeoutMs), ...(opts.signal ? [opts.signal] : [])];
      const res = await fetchFn(`${freeProviderBaseUrl(p, env)}/models`, {
        method: 'GET',
        redirect: 'error', // Audit5: lane Bearer credential must never ride a redirect
        headers: laneHeaders(p, env),
        signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
      });
      if (!res.ok) {
        await cancelResponseBody(res);
        console.error(`[freeProviders] discovery lane=${p.id} outcome=http-${String(res.status)} models=0`);
        setDiscoveryCache(cacheKey, { atMs: nowMs, models: [], failed: true });
        return [];
      }
      const payload: unknown = await readCappedJson(res, DISCOVERY_BODY_CAP_BYTES);
      const rawCount = isRecord(payload) && Array.isArray(payload.data) ? payload.data.length : 0;
      const models = parseDiscoveredModels(p, payload, opts.nowMs ?? nowMs, laneKeyToScrub(p, env));
      if (models.length > 0) discoveryYielded.add(p.id);
      // Outcome logging: lane + counts only — never bodies/keys.
      console.error(
        `[freeProviders] discovery lane=${p.id} outcome=${models.length > 0 ? 'ok' : 'empty'}`
        + ` raw=${String(rawCount)} usable=${String(models.length)}`,
      );
      setDiscoveryCache(cacheKey, { atMs: nowMs, models, failed: models.length === 0 });
      return models;
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
      console.error(
        `[freeProviders] discovery lane=${p.id} outcome=${opts.signal?.aborted ? 'aborted' : timedOut ? 'timeout' : 'network'} models=0`,
      );
      // Caller-abort failures are not cached for everyone.
      if (!opts.signal?.aborted) setDiscoveryCache(cacheKey, { atMs: nowMs, models: [], failed: true });
      return [];
    } finally {
      discoveryInFlight.delete(cacheKey);
    }
  })();
  discoveryInFlight.set(cacheKey, run);
  return run;
}

/** Static + discovered models for a lane (discovery only when the
 * lane declares it; static entries keep their order first). */
export async function resolveFreeProviderModels(
  p: FreeProvider,
  opts: { env?: EnvLike; fetchFn?: FetchFn; nowMs?: number; deadlineMs?: number; signal?: AbortSignal } = {},
): Promise<FreeModel[]> {
  const discovered = p.discoverModels ? await discoverFreeProviderModels(p, opts) : [];
  const laneKey = laneKeyToScrub(p, opts.env ?? process.env);
  const seen = new Set<string>();
  const out: FreeModel[] = [];
  for (const m of [...p.models, ...discovered]) {
    if (laneKey && scrubLaneKeyLiteral(m.id, laneKey) !== m.id) continue;
    if (isFreeModelExpired(m, opts.nowMs ?? Date.now())) continue;
    if (isExpiredPromoModel(m.id, opts.nowMs ?? Date.now())) continue;
    if (isFreeModelParked(p.id, m.id, opts.nowMs ?? Date.now())) continue;
    const key = `${m.task}:${m.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(m);
  }
  return out;
}

/** Boot warm-up (re-created dc19c50 essential): discover every
 * configured lane once at startup (bounded concurrency) so the
 * first visitor turn does not pay discovery latency and lane
 * admission knows which discovery lanes actually yield. Fire
 * and forget at boot; never throws, never probes chat. */
export async function warmUpFreeLanesDiscovery(
  opts: { env?: EnvLike; fetchFn?: FetchFn } = {},
): Promise<{ lanes: number; yielded: number }> {
  const env = opts.env ?? process.env;
  if (flagOff(env.FREE_TIER_ENABLED)) return { lanes: 0, yielded: 0 };
  const lanes = configuredFreeProviders(env).filter((p) => p.discoverModels);
  let yielded = 0;
  let cursor = 0;
  const workers = Array.from({ length: Math.min(3, lanes.length) }, async () => {
    while (cursor < lanes.length) {
      const lane = lanes[cursor] as FreeProvider;
      cursor += 1;
      const models = await discoverFreeProviderModels(lane, { env, fetchFn: opts.fetchFn })
        .catch(() => []);
      if (models.length > 0) yielded += 1;
    }
  });
  await Promise.all(workers);
  console.error(
    `[freeProviders] discovery warm-up lanes=${String(lanes.length)} yielded=${String(yielded)}`,
  );
  return { lanes: lanes.length, yielded };
}

// ---------------------------------------------------------------------------
// Synthetic key configs for the tool loop
// ---------------------------------------------------------------------------

/** Structural twin of the orchestrator's KeyConfig. */
export interface FreeProviderKeyConfig {
  id: string;
  provider: 'custom';
  name: string;
  apiKey: string;
  model: string;
  baseUrl: string;
  isActive: boolean;
  rpmLimit: number;
  status: 'healthy';
  maxTokensCap?: number;
  maxTokensFloor?: number;
}

export const FREE_PROVIDER_KEY_ID_PREFIX = 'env-free-';

export function freeProviderKeyId(providerId: string, modelIndex: number, modelId?: string): string {
  if (providerId === 'freeai') return `env-freeai-${String(modelIndex + 1)}`;
  if (modelId) {
    const h = crypto.createHash('sha256').update(`${providerId}:${modelId}`).digest('hex').slice(0, 8);
    return `${FREE_PROVIDER_KEY_ID_PREFIX}${providerId}-${h}`;
  }
  return `${FREE_PROVIDER_KEY_ID_PREFIX}${providerId}-${String(modelIndex + 1)}`;
}

/** Any synthetic free-tier entry (FreeAI or registry lane). */
export function isFreeTierKeyId(id: string | null | undefined): boolean {
  return isFreeAiKeyId(id)
    || (typeof id === 'string' && /^env-free-[a-z][a-z0-9]*-(?:\d+|[0-9a-f]{8})$/.test(id));
}

export function freeProviderIdForKeyId(id: string | null | undefined): string | null {
  if (isFreeAiKeyId(id)) return 'freeai';
  if (typeof id !== 'string') return null;
  const match = /^env-free-([a-z][a-z0-9]*)-(?:\d+|[0-9a-f]{8})$/.exec(id);
  return match && freeProviderById(match[1]) ? match[1] : null;
}

export function freeProviderForKeyId(id: string | null | undefined): FreeProvider | undefined {
  const providerId = freeProviderIdForKeyId(id);
  return providerId ? freeProviderById(providerId) : undefined;
}

function modelIndexForKeyId(id: string, p?: FreeProvider): number {
  // Hashed ids (env-free-<lane>-<8hex>): recover index by matching
  // the hash against static models; all-digit hashes are NOT an
  // index (B11-L12/B03-L7). Discovered models keep pool order (0).
  const hash = /-([0-9a-f]{8})$/.exec(id)?.[1];
  if (hash && p) {
    const idx = p.models.findIndex((m) => crypto.createHash('sha256').update(`${p.id}:${m.id}`).digest('hex').slice(0, 8) === hash);
    return idx >= 0 ? idx : 0;
  }
  const match = /-(\d+)$/.exec(id);
  return match ? Math.min(99, Math.max(0, Number(match[1]) - 1)) : 0;
}

/** Sort key for selectBestKey: lane priority, then model order. */
export function freeProviderKeyPriority(id: string | null | undefined): number {
  const p = freeProviderForKeyId(id);
  if (!p || typeof id !== 'string') return Number.MAX_SAFE_INTEGER;
  return p.priority * 100 + modelIndexForKeyId(id, p);
}

export function freeProviderEndpointForKeyId(
  id: string | null | undefined,
  env: EnvLike = process.env,
): string | null {
  const p = freeProviderForKeyId(id);
  return p ? freeProviderChatCompletionsUrl(p, env) : null;
}

export function freeProviderHeadersForKeyId(id: string | null | undefined): Record<string, string> {
  return { ...(freeProviderForKeyId(id)?.extraHeaders ?? {}) };
}

/** True when the synthetic entry's lane must be called with NO
 * Authorization header at all (Kilo/Pollinations auth:'none').
 * The coding loop checks this instead of sending the placeholder
 * synthetic key as a Bearer credential. */
export function freeProviderAuthOmittedForKeyId(id: string | null | undefined): boolean {
  return freeProviderForKeyId(id)?.auth === 'none';
}

export function freeProviderStripParamsForKeyId(id: string | null | undefined): readonly string[] {
  return freeProviderForKeyId(id)?.stripParams ?? [];
}

/** Is this model callable on this synthetic entry's lane? Static
 * rows, the discovery cache, and Kilo's :free shape. Anything
 * else (a slug-switch suggestion, a visitor-picked id) is refused
 * so a free turn can never be steered onto a paid/foreign model. */
export function isFreeLaneModel(keyId: string | null | undefined, model: string, nowMs: number = Date.now(), task?: 'coding' | 'chat', env: EnvLike = process.env): boolean {
  const p = freeProviderForKeyId(keyId);
  if (!p || !model) return false;
  if (isFreeModelParked(p.id, model, nowMs)) return false;
  if (isExpiredPromoModel(model, nowMs)) return false;
  const taskOk = (m: FreeModel): boolean => !task || (task === 'coding'
    ? m.task === 'coding' && m.toolCalling === 'native'
    : m.task === 'cheap' || m.task === 'chat' || m.task === 'coding');
  if (p.models.some((m) => m.id === model && taskOk(m) && !isFreeModelExpired(m, nowMs))) return true;
  // C11-L7: only the CURRENT env fingerprint's fresh cache.
  const cached = discoveryCache.get(discoveryCacheKey(p, env));
  if (cached && nowMs - cached.atMs < (cached.failed ? DISCOVERY_FAILURE_TTL_MS : DISCOVERY_TTL_MS)
    && cached.models.some((m) => m.id === model && taskOk(m) && !isFreeModelExpired(m, nowMs))) return true;
  // Only static/discovered (vetted) models — an upstream suggestion
  // can never steer a free turn to an unvetted :free id.
  return false;
}

const CODING_ENTRY_CAP = 64; // M1 audit: 8 made last-resort lanes unreachable when many lanes configured

/** Synthetic entries for the coding tool loop: native-tool coding
 * models only, lanes in priority order, round-robin (first model
 * of every lane before any lane's second model) so attempt
 * rotation is lane failover first. Breaker-open and unconfigured
 * lanes are excluded; fallback lanes can never appear here. */
export async function buildFreeProviderKeyConfigs(
  opts: {
    env?: EnvLike; fetchFn?: FetchFn; nowMs?: number;
    /** Preferred lane first (fallback = rest in priority order).
     * explicitConsent = owner pin: a train/caution lane may lead. */
    preferredLaneId?: string | null;
    explicitConsent?: boolean;
  } = {},
): Promise<FreeProviderKeyConfig[]> {
  const env = opts.env ?? process.env;
  const nowMs = opts.nowMs ?? Date.now();
  const lanes = orderFreeLanesPreferred(
    configuredFreeProviders(env, nowMs)
      .filter((p) => !FREE_FALLBACK_PROVIDER_IDS.has(p.id))
      .filter((p) => !isFreeProviderCircuitOpen(p, env, nowMs)),
    opts.preferredLaneId,
    { explicitConsent: opts.explicitConsent },
  );
  const discoveryDeadline = Date.now() + 12_000;
  const perLaneAll = await Promise.all(lanes.map(async (p) => {
    const models = (await resolveFreeProviderModels(p, { env, fetchFn: opts.fetchFn, nowMs, deadlineMs: discoveryDeadline }))
      .filter((m) => m.task === 'coding' && m.toolCalling === 'native');
    if (models.length === 0) return null;
    return {
      p,
      entries: models.map((m, i) => ({
        id: freeProviderKeyId(p.id, i, m.id),
        provider: 'custom' as const,
        name: p.cautionLabel
          ? `${p.label} free tier (caution lane${p.terms.trainOnPrompts ? ', may train on prompts' : ''})`
          : p.terms.trainOnPrompts
            ? `${p.label} free tier (may train on prompts)`
            : `${p.label} free tier`,
        apiKey: laneApiKey(p, env),
        model: m.id,
        baseUrl: freeProviderBaseUrl(p, env),
        isActive: true,
        rpmLimit: p.rpmLimit,
        status: 'healthy' as const,
        ...(m.maxTokensCap ? { maxTokensCap: m.maxTokensCap } : p.freeKind === 'starter' ? { maxTokensCap: 4096 } : {}),
        ...(m.maxTokensFloor ? { maxTokensFloor: m.maxTokensFloor } : {}),
      })),
    };
  }));
  const perLane = perLaneAll.filter((x): x is NonNullable<typeof x> => x !== null);
  const out: FreeProviderKeyConfig[] = [];
  for (let round = 0; out.length < CODING_ENTRY_CAP; round += 1) {
    let added = false;
    for (const lane of perLane) {
      const entry = lane.entries[round];
      if (!entry) continue;
      out.push(entry);
      added = true;
      if (out.length >= CODING_ENTRY_CAP) break;
    }
    if (!added) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Casual-chat walker (generalised free-tier router fallback)
// ---------------------------------------------------------------------------

export const FREE_TIER_UNAVAILABLE_CODE = 'FREE_TIER_UNAVAILABLE';
/** Privileged (owner/admin) auto walk found ONLY train/caution
 * lanes configured: they are never auto-served to a privileged
 * caller — an explicit free:<lane> pin is the consent path. */
export const FREE_TRAIN_ONLY_PRIVILEGED_CODE = 'FREE_TRAIN_ONLY_PRIVILEGED';

export interface FreeProviderChatResult {
  text: string;
  model: string;
  providerId: string;
  providerLabel: string;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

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

function chatLaneOrder(
  env: EnvLike,
  nowMs: number,
  preferredLaneId?: string | null,
  explicitConsent?: boolean,
): FreeProvider[] {
  return orderFreeLanesPreferred(
    configuredFreeProviders(env, nowMs)
      .filter((p) => p.id !== 'morph' && !isFreeProviderCircuitOpen(p, env, nowMs))
      // B11-H2: chatPriority alone decides — clean keyed lanes first,
      // keyless fallback next, train/caution lanes last as labelled.
      .sort((a, b) => (a.chatPriority ?? a.priority) - (b.chatPriority ?? b.priority)),
    preferredLaneId,
    { explicitConsent },
  );
}
export function parseRetryAfterSeconds(header: string | null, nowMs: number = Date.now()): number | undefined {
  if (!header) return undefined;
  const n = Number(header);
  if (Number.isFinite(n) && n > 0) return Math.ceil(n);
  const t = Date.parse(header);
  if (!Number.isNaN(t)) return Math.max(1, Math.ceil((t - nowMs) / 1000));
  return undefined;
}

/** One casual free-tier answer, walking lanes in chat priority
 * order (native cheap lanes, then keyless fallback lanes, Kilo
 * behind them). No tools are sent, so emulated/none lanes are
 * safe here. Every failure notes the lane breaker and moves on;
 * exhaustion throws the graceful Bengali message — never an
 * owner-key fallback (this function cannot see owner keys). */
/** Labels of train/caution lanes in casual order (pre-send disclosure, C11-M10). */
export function freeChatDisclosureLanes(env: EnvLike = process.env, nowMs: number = Date.now()): string[] {
  return chatLaneOrder(env, nowMs)
    .filter((p) => p.terms.trainOnPrompts || p.cautionLabel)
    .map((p) => p.label);
}
export async function freeProviderChatOnce(opts: {
  system?: string;
  user: string;
  maxTokens?: number;
  timeoutMs?: number;
  env?: EnvLike;
  fetchFn?: FetchFn;
  nowMs?: number;
  signal?: AbortSignal;
  preferredLaneId?: string | null;
  explicitConsent?: boolean;
}): Promise<FreeProviderChatResult> {
  const env = opts.env ?? process.env;
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? 90_000, 1), 120_000);
  const deadlineMs = Date.now() + timeoutMs;
  const messages = [
    ...(opts.system ? [{ role: 'system', content: opts.system }] : []),
    { role: 'user', content: opts.user },
  ];
  let lastStatus: number | null = null;
  let attempts = 0;
  for (const p of chatLaneOrder(env, opts.nowMs ?? Date.now(), opts.preferredLaneId, opts.explicitConsent)) {
    const laneConcurrency = p.limits.concurrency ?? 2;
    if ((laneInFlight.get(p.id) ?? 0) >= laneConcurrency) continue;
    if (Date.now() >= deadlineMs || attempts >= 48) break;
    // Reserve synchronously before any await (B03-M11/B11-M9).
    laneInFlight.set(p.id, (laneInFlight.get(p.id) ?? 0) + 1);
    try {
    const models = (await resolveFreeProviderModels(p, { env, fetchFn, nowMs: opts.nowMs, deadlineMs, signal: opts.signal }))
      .filter((m) => m.task === 'cheap' || m.task === 'chat' || m.task === 'coding')
      .sort((a, b) => {
        const rank = (m: FreeModel): number => (m.task === 'cheap' ? 0 : m.task === 'chat' ? 1 : 2);
        return rank(a) - rank(b);
      })
      .slice(0, 8);
    for (const model of models) {
      if (Date.now() >= deadlineMs || attempts >= 48 || opts.signal?.aborted) break;
      if (isFreeProviderCircuitOpen(p, env)) break;
      const floor = model.maxTokensFloor ?? 0;
      const cap = model.maxTokensCap ?? Number.MAX_SAFE_INTEGER;
      const baseMaxTokens = Math.min(cap, Math.max(floor, Math.floor(opts.maxTokens ?? 800), 1));
      for (const maxTokens of [baseMaxTokens, Math.min(cap, 16_000)]) {
        if (maxTokens < baseMaxTokens) break;
        // Empty-retry re-checks pacing/breaker (B11-M9).
        if (attempts > 0 && isFreeProviderCircuitOpen(p, env)) break;
        attempts += 1;
        const attemptStartedAtMs = Date.now();
        let res: Response;
        try {
          const payload: Record<string, unknown> = {
            model: model.id,
            messages,
            stream: false,
            max_tokens: maxTokens,
          };
          if (!p.stripParams?.includes('reasoning_effort')) payload.reasoning_effort = 'low';
          res = await fetchFn(freeProviderChatCompletionsUrl(p, env), {
            method: 'POST',
            redirect: 'error', // Audit5: lane Bearer credential must never ride a redirect
            headers: laneHeaders(p, env),
            body: JSON.stringify(payload),
            signal: opts.signal
              ? AbortSignal.any([opts.signal, AbortSignal.timeout(Math.max(1, deadlineMs - Date.now()))])
              : AbortSignal.timeout(Math.max(1, deadlineMs - Date.now())),
          });
        } catch {
          lastStatus = null;
          noteFreeProviderFailure(p.id, { model: model.id }, env);
          break; // next model/lane; no detail leaks
        }
        if (!res.ok) {
          lastStatus = res.status;
          const retryAfterSeconds = parseRetryAfterSeconds(res.headers.get('retry-after'));
          await cancelResponseBody(res); // cancel, never drain (A14-H1)
          noteFreeProviderFailure(p.id, { status: res.status, retryAfterSeconds, model: model.id }, env);
          break;
        }
        const data: unknown = await readCappedJson(res);
        const choice = (data as { choices?: Array<{ message?: { content?: unknown }; finish_reason?: unknown }> } | null)
          ?.choices?.[0];
        const text = contentToText(choice?.message?.content);
        if (!text.trim()) {
          if (choice?.finish_reason === 'length' && maxTokens < Math.min(cap, 16_000)) continue;
          noteFreeProviderFailure(p.id, { status: 502, model: model.id }, env);
          break;
        }
        noteFreeProviderSuccess(p.id, attemptStartedAtMs, model.id);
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
        return {
          text,
          model: scrubbedModelId(model.id, p, env),
          providerId: p.id,
          providerLabel: p.label,
          ...(usage ? { usage } : {}),
        };
      }
    }
    } finally {
      laneInFlight.set(p.id, Math.max(0, (laneInFlight.get(p.id) ?? 1) - 1));
    }
  }
  const err = new Error(FREE_TIER_UNAVAILABLE_MESSAGE_BN) as Error & {
    code: string; status?: number; retryAfterSeconds?: number;
  };
  err.code = FREE_TIER_UNAVAILABLE_CODE;
  if (lastStatus !== null) err.status = lastStatus;
  const retryAfterSeconds = freeProviderRetryAfterSeconds();
  if (retryAfterSeconds !== undefined) err.retryAfterSeconds = retryAfterSeconds;
  throw err;
}

// ---------------------------------------------------------------------------
// Owner/admin per-lane live diagnose (POST /api/free/lanes/diagnose)
// ---------------------------------------------------------------------------
//
// One tiny server-side probe per configured lane so the owner can
// see which Render env keys actually work, without any key value,
// env name or credentialed URL ever leaving the server. The route
// (server.ts) is privileged-only; this function additionally
// returns ONLY category fields: configured/available/parked, a
// status word, an error category, the HTTP status, latency and
// the served model id. Upstream bodies are never read into the
// result. Quota guard: at most one small chat request per lane
// (plus the lane's normal /models discovery when it has no static
// model), bounded concurrency, per-lane + total time caps, a
// 5-minute result cache, and parked lanes are reported without a
// probe unless force is set (pacing parks are never forced).
// ALL runs serialize through one in-flight slot: a request joins
// the running probe set when that set satisfies it (force joins
// force, plain joins either — same state fingerprint only), and
// otherwise queues behind it instead of probing in parallel.
// Force bypasses the cache and breaker parks, never the dedupe;
// a completed force run also cools down briefly (below) so a
// double-tap cannot re-burn every lane's quota.

type FreeLaneDiagnoseStatus = 'ok' | 'fail' | 'parked' | 'not-configured' | 'skipped';

interface FreeLaneDiagnoseResult {
  id: string;
  label: string;
  configured: boolean;
  available: boolean;
  parked: boolean;
  status: FreeLaneDiagnoseStatus;
  /** Category only: not-configured | specialist | cooldown |
   * auth-rejected | pacing | busy | no-models | timeout-budget |
   * auth | billing | rate-limited | model-not-found |
   * bad-request | upstream | network | timeout | empty-response |
   * invalid-response. Never upstream text. */
  reason?: string;
  errorCode?: string;
  /** Allowlisted upstream error code only (scrubbed, shape-gated);
   * never upstream message text. */
  upstreamCode?: string;
  httpStatus?: number;
  latencyMs?: number;
  /** Served (or attempted) model id, lane-key scrubbed. */
  model?: string;
  retryAfterSeconds?: number;
}

export interface FreeLanesDiagnoseReport {
  lanes: FreeLaneDiagnoseResult[];
  checkedAt: number;
  cached: boolean;
  tierEnabled: boolean;
}

const DIAGNOSE_CACHE_TTL_MS = 5 * 60_000;
/** After a complete force run, an identical force request inside
 * this window serves that run's report (cached: true) instead of
 * re-probing every lane. Any env/tier/parked-state change moves
 * the fingerprint and bypasses the cooldown immediately. */
const DIAGNOSE_FORCE_COOLDOWN_MS = 30_000;
const DIAGNOSE_CONCURRENCY = 3;
const DIAGNOSE_LANE_TIMEOUT_MS = 10_000;
/** Volunteer-queue lanes (AI Horde queue, UncloseAI single GPU)
 * legitimately take longer than the standard probe budget. */
const DIAGNOSE_SLOW_LANE_TIMEOUT_MS = 30_000;
const DIAGNOSE_SLOW_LANES = new Set(['aihorde', 'uncloseai']);
const DIAGNOSE_TOTAL_TIMEOUT_MS = 60_000;
let diagnoseCache: {
  atMs: number; fingerprint: string; report: FreeLanesDiagnoseReport; fromForce: boolean;
} | null = null;
let diagnoseInFlight: {
  force: boolean; fingerprint: string; promise: Promise<FreeLanesDiagnoseReport>;
} | null = null;

/** Effective breaker park for one lane (pacing excluded): an
 * auth-disable counts only while the current env value is still
 * the rejected one (or absent) — a rotated value reads open,
 * matching isFreeProviderCircuitOpen without its side effect. */
function diagnoseBreakerParked(
  p: FreeProvider, env: EnvLike, nowMs: number,
): { parked: boolean; reason?: string; retryAfterSeconds?: number } {
  const breaker = laneBreakers.get(p.id);
  if (!breaker) return { parked: false };
  if (breaker.disabledFingerprint) {
    const current = p.envKeyName ? envValue(env, p.envKeyName) : '';
    if (!current || fingerprint(current) === breaker.disabledFingerprint) {
      return { parked: true, reason: 'auth-rejected' };
    }
    return { parked: false };
  }
  if (breaker.untilMs > nowMs) {
    return {
      parked: true, reason: 'cooldown',
      retryAfterSeconds: Math.ceil((breaker.untilMs - nowMs) / 1000),
    };
  }
  return { parked: false };
}

/** Cache/join identity: FREE_TIER_ENABLED, every lane's
 * configured state + key/base fingerprint, AND the parked state
 * (pacing, auth-disable, cooldown deadline, parked models), so
 * an env rotation, a tier toggle or a park opening/closing
 * never serves the old verdict. Hashes only — values never
 * stored or returned. The cache stores the POST-run fingerprint
 * (probes themselves note breaker state), so an unchanged
 * follow-up call still hits while any later state change
 * misses and re-checks. */
function diagnoseStateFingerprint(env: EnvLike, tierEnabled: boolean, nowMs: number): string {
  const parts = FREE_PROVIDERS.map((p) => {
    const key = p.envKeyName ? envValue(env, p.envKeyName) : '';
    const extras = (p.extraEnvNames ?? []).map((n) => envValue(env, n)).join('|');
    const breaker = laneBreakers.get(p.id);
    const parkedParts: string[] = [];
    if (isFreeLanePacingExhausted(p, nowMs)) parkedParts.push('pacing');
    if (diagnoseBreakerParked(p, env, nowMs).parked) {
      parkedParts.push(breaker?.disabledFingerprint
        ? `auth:${breaker.disabledFingerprint}`
        : `cool:${String(breaker?.untilMs ?? 0)}`);
    }
    const parked = parkedParts.length ? parkedParts.join('+') : 'open';
    const parkedModels = [...modelBreakers.entries()]
      .filter(([k, b]) => k.startsWith(`${p.id}:`) && b.untilMs > nowMs)
      .map(([k, b]) => `${k}@${String(b.untilMs)}`)
      .sort()
      .join(',');
    return `${p.id}:${isFreeProviderLaneConfigured(p, env) ? '1' : '0'}:${fingerprint(`${key}|${extras}|${freeProviderBaseUrl(p, env)}`)}:${parked}:${fingerprint(parkedModels)}`;
  });
  return fingerprint(`tier:${tierEnabled ? '1' : '0'};${parts.join(';')}`);
}

/** A report is complete when every configured lane got a verdict;
 * busy / timeout-budget skips are missing verdicts (partial),
 * while the specialist skip is by design. A partial report must
 * never overwrite a complete cached report, whatever the state
 * fingerprint (see the cache store in diagnoseFreeLanes). */
function diagnoseReportComplete(report: FreeLanesDiagnoseReport): boolean {
  return report.lanes.every((l) => !l.configured
    || l.status !== 'skipped' || l.reason === 'specialist');
}

/** A report may only be cached under the post-run fingerprint
 * when its verdicts still agree with the parked state at the
 * end of the run. State that moved DURING the run for reasons
 * the probes did not cause (a park expiring, concurrent traffic
 * parking a lane that probed ok) would otherwise be frozen
 * into the cache keyed to the new state. Pacing counts here
 * too, for ok/fail verdicts as well as parked ones: the probe
 * attempt itself is noted, so a lane near its rpm limit can
 * probe ok and be pacing-parked by the end of the run — that
 * ok/available verdict must not be cached under the post-run
 * (pacing) fingerprint and served while the lane is parked.
 * Skipped lanes carry no verdict and are judged by the
 * partial rule instead. */
function diagnoseReportCacheable(
  report: FreeLanesDiagnoseReport, env: EnvLike, nowMs: number,
): boolean {
  return report.lanes.every((l) => {
    if (!l.configured || l.status === 'skipped' || l.status === 'not-configured') return true;
    const p = freeProviderById(l.id);
    if (!p) return false;
    const pacing = isFreeLanePacingExhausted(p, nowMs);
    if (l.status === 'parked' && l.reason === 'pacing') return pacing;
    const parked = diagnoseBreakerParked(p, env, nowMs);
    if (l.status === 'parked') {
      // Pacing outranks breaker parks in diagnoseParkedReason,
      // so a cooldown/auth verdict no longer agrees once the
      // lane is also pacing-exhausted.
      return parked.parked && parked.reason === l.reason && !pacing;
    }
    return (parked.parked || pacing) === l.parked;
  });
}

/** Serve a cached report with retry countdowns refreshed from
 * the live breaker deadlines (the fingerprint already proved
 * the parked state itself is unchanged). */
function diagnoseCachedReport(nowMs: number): FreeLanesDiagnoseReport {
  const cache = diagnoseCache as NonNullable<typeof diagnoseCache>;
  return {
    ...cache.report,
    cached: true,
    lanes: cache.report.lanes.map((l) => {
      if (l.retryAfterSeconds === undefined) return l;
      const breaker = laneBreakers.get(l.id);
      if (!breaker || breaker.untilMs <= nowMs) return l;
      return { ...l, retryAfterSeconds: Math.ceil((breaker.untilMs - nowMs) / 1000) };
    }),
  };
}

function diagnoseParkedReason(
  p: FreeProvider, env: EnvLike, nowMs: number,
): { reason: string; retryAfterSeconds?: number } {
  if (isFreeLanePacingExhausted(p, nowMs)) return { reason: 'pacing' };
  const parked = diagnoseBreakerParked(p, env, nowMs);
  if (parked.parked && parked.reason) {
    return {
      reason: parked.reason,
      ...(parked.retryAfterSeconds ? { retryAfterSeconds: parked.retryAfterSeconds } : {}),
    };
  }
  return { reason: 'cooldown' };
}

function diagnoseErrorCategory(status: number): string {
  if (status === 401 || status === 403) return 'auth';
  if (status === 402) return 'billing';
  if (status === 404) return 'model-not-found';
  if (status === 400 || status === 422) return 'bad-request';
  if (status === 429) return 'rate-limited';
  return 'upstream';
}

/** Capture ONLY an allowlisted upstream error code: short,
 * lowercase machine-code shape, lane-key scrubbed. Message text
 * is never read into a result or log. */
async function readUpstreamErrorCode(
  res: Response, p: FreeProvider, env: EnvLike,
): Promise<string | undefined> {
  const data: unknown = await readCappedJson(res, 16 * 1024).catch(() => null);
  if (!isRecord(data)) return undefined;
  const errObj = isRecord(data.error) ? data.error : null;
  const raw = errObj?.code ?? data.code ?? errObj?.type;
  if (typeof raw !== 'string' && typeof raw !== 'number') return undefined;
  const code = scrubLaneKeyLiteral(String(raw).trim(), laneKeyToScrub(p, env));
  return /^[a-z0-9][a-z0-9_.\-]{0,63}$/i.test(code) ? code : undefined;
}

async function diagnoseOneLane(
  p: FreeProvider,
  base: FreeLaneDiagnoseResult,
  env: EnvLike,
  fetchFn: FetchFn,
  deadlineMs: number,
): Promise<FreeLaneDiagnoseResult> {
  const startedAt = Date.now();
  const laneDeadline = Math.min(
    deadlineMs,
    startedAt + (DIAGNOSE_SLOW_LANES.has(p.id)
      ? DIAGNOSE_SLOW_LANE_TIMEOUT_MS : DIAGNOSE_LANE_TIMEOUT_MS),
  );
  const done = (patch: Partial<FreeLaneDiagnoseResult>): FreeLaneDiagnoseResult => ({
    ...base, latencyMs: Math.max(0, Date.now() - startedAt), ...patch,
  });
  // Fail verdicts report the POST-note breaker state, so parked/
  // available here always agree with freeProviderLaneStatus: a
  // 401/429 probe that parks the lane reads parked, a model-shaped
  // 400 that parks only the model does not.
  const fail = (patch: Partial<FreeLaneDiagnoseResult>): FreeLaneDiagnoseResult => {
    const parked = diagnoseBreakerParked(p, env, Date.now());
    const retryAfterSeconds = Math.max(patch.retryAfterSeconds ?? 0, parked.retryAfterSeconds ?? 0);
    return done({
      available: false, parked: parked.parked, ...patch,
      ...(retryAfterSeconds > 0 ? { retryAfterSeconds } : {}),
    });
  };
  if (Date.now() >= deadlineMs) {
    return { ...base, status: 'skipped', reason: 'timeout-budget', errorCode: 'timeout-budget' };
  }
  // Respect the lane's live concurrency cap: a lane busy serving
  // visitors is reported, not loaded further.
  const cap = p.limits.concurrency ?? 2;
  if ((laneInFlight.get(p.id) ?? 0) >= cap) {
    return { ...base, status: 'skipped', reason: 'busy', errorCode: 'busy' };
  }
  laneInFlight.set(p.id, (laneInFlight.get(p.id) ?? 0) + 1);
  try {
    const models = (await resolveFreeProviderModels(p, { env, fetchFn, deadlineMs: laneDeadline }))
      .filter((m) => m.task === 'cheap' || m.task === 'chat' || m.task === 'coding')
      .sort((a, b) => {
        const rank = (m: FreeModel): number => (m.task === 'cheap' ? 0 : m.task === 'chat' ? 1 : 2);
        return rank(a) - rank(b);
      });
    if (models.length === 0) {
      // No usable model (discovery empty/failed, every model
      // expired or model-parked) is a lane failure: note it so
      // the brief breaker park makes lane status agree with
      // this fail verdict instead of still advertising the
      // lane available.
      noteFreeProviderFailure(p.id, { status: 502 }, env);
      return fail({ status: 'fail', reason: 'no-models', errorCode: 'no-models' });
    }
    // Probe up to 3 models: a 404/5xx on one model (dead id,
    // Agnes-style rotating flash) tries the next model instead
    // of condemning the lane; auth/billing/rate verdicts are
    // lane-shaped and stop immediately.
    let lastFail: FreeLaneDiagnoseResult | null = null;
    for (const model of models.slice(0, 3)) {
      const modelId = scrubbedModelId(model.id, p, env).slice(0, 200);
      const floor = model.maxTokensFloor ?? 0;
      const maxCap = model.maxTokensCap ?? Number.MAX_SAFE_INTEGER;
      // Reasoning models burn a tiny probe budget thinking and
      // return empty: probe at >=1024 (or the model floor), and
      // retry once at 4x on an empty/length response.
      let probeTokens = Math.min(maxCap, Math.max(floor, 1024));
      for (let emptyRetry = 0; emptyRetry < 2; emptyRetry += 1) {
        const remainingMs = laneDeadline - Date.now();
        if (remainingMs <= 0) {
          return lastFail ?? fail({ status: 'fail', reason: 'timeout', errorCode: 'timeout', model: modelId });
        }
        const payload: Record<string, unknown> = {
          model: model.id,
          messages: [{ role: 'user', content: 'ping' }],
          stream: false,
          max_tokens: probeTokens,
        };
        if (!p.stripParams?.includes('reasoning_effort')) payload.reasoning_effort = 'low';
        const attemptStartedAtMs = Date.now();
        let res: Response;
        try {
          res = await fetchFn(freeProviderChatCompletionsUrl(p, env), {
            method: 'POST',
            redirect: 'error', // Audit5: lane Bearer credential must never ride a redirect
            headers: laneHeaders(p, env),
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(remainingMs),
          });
        } catch (err) {
          const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
          noteFreeProviderFailure(p.id, { model: model.id }, env);
          const reason = timedOut ? 'timeout' : 'network';
          return fail({ status: 'fail', reason, errorCode: reason, model: modelId });
        }
        if (!res.ok) {
          const retryAfterSeconds = parseRetryAfterSeconds(res.headers.get('retry-after'));
          const upstreamCode = await readUpstreamErrorCode(res, p, env);
          noteFreeProviderFailure(p.id, { status: res.status, retryAfterSeconds, model: model.id }, env);
          const reason = diagnoseErrorCategory(res.status);
          lastFail = fail({
            status: 'fail', reason, errorCode: reason, httpStatus: res.status,
            model: modelId,
            ...(upstreamCode ? { upstreamCode } : {}),
            ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
          });
          break; // next model only for 404/5xx (checked below)
        }
        const data: unknown = await readCappedJson(res).catch(() => null);
        const choice = (data as { choices?: Array<{ message?: { content?: unknown }; finish_reason?: unknown }> } | null)?.choices?.[0];
        const text = contentToText(choice?.message?.content);
        if (!text.trim()) {
          const bigger = Math.min(maxCap, Math.max(probeTokens * 4, 4096));
          if (emptyRetry === 0 && bigger > probeTokens) {
            probeTokens = bigger;
            continue;
          }
          noteFreeProviderFailure(p.id, { status: 502, model: model.id }, env);
          const reason = data === null ? 'invalid-response' : 'empty-response';
          lastFail = fail({ status: 'fail', reason, errorCode: reason, httpStatus: res.status, model: modelId });
          break;
        }
        // Auth-disable clearing, diagnose-only (see git history):
        // a force probe succeeding with the EXACT rejected env
        // value clears the stale disable; any other case keeps
        // the park and reports parked below, never ok.
        const breaker = laneBreakers.get(p.id);
        if (breaker?.disabledFingerprint && (breaker.updatedAtMs ?? 0) <= attemptStartedAtMs) {
          const current = p.envKeyName ? envValue(env, p.envKeyName) : '';
          if (current && fingerprint(current) === breaker.disabledFingerprint) {
            laneBreakers.delete(p.id);
          }
        }
        noteFreeProviderSuccess(p.id, attemptStartedAtMs, model.id);
        const servedRaw = (data as { model?: unknown } | null)?.model;
        const served = typeof servedRaw === 'string' && servedRaw.trim()
          ? scrubbedModelId(servedRaw.trim(), p, env).slice(0, 200)
          : modelId;
        const stillParked = diagnoseBreakerParked(p, env, Date.now());
        if (stillParked.parked) {
          return done({
            status: 'parked', reason: stillParked.reason, errorCode: stillParked.reason,
            httpStatus: res.status, model: served, available: false, parked: true,
            ...(stillParked.retryAfterSeconds
              ? { retryAfterSeconds: stillParked.retryAfterSeconds } : {}),
          });
        }
        return done({ status: 'ok', httpStatus: res.status, model: served, available: true, parked: false });
      }
      const status = lastFail?.httpStatus ?? 0;
      if (!(status === 404 || status >= 500)) break;
    }
    return lastFail ?? fail({ status: 'fail', reason: 'no-models', errorCode: 'no-models' });
  } finally {
    laneInFlight.set(p.id, Math.max(0, (laneInFlight.get(p.id) ?? 1) - 1));
  }
}

export async function diagnoseFreeLanes(opts: {
  env?: EnvLike;
  fetchFn?: FetchFn;
  /** Probe parked lanes too and bypass the 5-minute cache
   * (never the in-flight dedupe or the force cooldown). */
  force?: boolean;
  nowMs?: number;
} = {}): Promise<FreeLanesDiagnoseReport> {
  const env = opts.env ?? process.env;
  const fetchFn = opts.fetchFn ?? fetch;
  const nowMs = opts.nowMs ?? Date.now();
  const force = opts.force === true;
  const tierEnabled = !flagOff(env.FREE_TIER_ENABLED);
  // Diagnose answers "does this env key work", so lane configured
  // state is read ignoring the global tier kill switch (per-lane
  // switches still count); tierEnabled is reported alongside and
  // folded into the state fingerprint, so toggling the tier
  // never serves a cached report stamped with the old value.
  const statusEnv: EnvLike = { ...env };
  delete statusEnv.FREE_TIER_ENABLED;
  const fingerprintNow = diagnoseStateFingerprint(statusEnv, tierEnabled, nowMs);
  if (diagnoseCache && diagnoseCache.fingerprint === fingerprintNow) {
    const ageMs = nowMs - diagnoseCache.atMs;
    if (!force && ageMs < DIAGNOSE_CACHE_TTL_MS) return diagnoseCachedReport(nowMs);
    // Force cooldown: a complete force report for this exact
    // state is served instead of re-burning every lane. Partial
    // force reports never cool down — retrying the busy lane is
    // the point of pressing force again.
    if (force && diagnoseCache.fromForce && ageMs < DIAGNOSE_FORCE_COOLDOWN_MS
      && diagnoseReportComplete(diagnoseCache.report)) {
      return diagnoseCachedReport(nowMs);
    }
  }
  if (diagnoseInFlight) {
    // Join only a run that satisfies this request: same state
    // fingerprint, and a plain request may join a force run
    // (superset) while a force request must never settle for a
    // plain run that left parked lanes unprobed. Anything else
    // serializes behind the running set, then re-checks cache,
    // cooldown and join from the top.
    if (diagnoseInFlight.fingerprint === fingerprintNow
      && (diagnoseInFlight.force || !force)) {
      return diagnoseInFlight.promise;
    }
    await diagnoseInFlight.promise.catch(() => undefined);
    return diagnoseFreeLanes(opts);
  }
  const execute = async (): Promise<FreeLanesDiagnoseReport> => {
    const statuses = freeProviderLaneStatus(statusEnv, nowMs);
    const results: FreeLaneDiagnoseResult[] = statuses.map((s) => ({
      id: s.id, label: s.label, configured: s.configured,
      available: s.available, parked: s.parked,
      status: 'skipped' as const,
    }));
    const probeQueue: Array<{ p: FreeProvider; index: number }> = [];
    statuses.forEach((s, index) => {
      const p = FREE_PROVIDERS[index] as FreeProvider;
      const base = results[index] as FreeLaneDiagnoseResult;
      if (!s.configured) {
        base.status = 'not-configured';
        // Split cause (missing-key vs lane-disabled vs expired
        // ...): LongCat missing its key must not read the same
        // as a kill-switched lane. Category only.
        base.reason = s.configuredReason === 'configured'
          ? 'not-configured' : s.configuredReason;
        base.errorCode = base.reason;
        return;
      }
      if (p.id === 'morph') {
        base.status = 'skipped';
        base.reason = 'specialist';
        base.errorCode = 'specialist';
        return;
      }
      if (s.parked) {
        const parked = diagnoseParkedReason(p, statusEnv, nowMs);
        // Pacing parks are a quota guard and are never forced;
        // breaker parks probe only on an explicit force.
        if (!force || parked.reason === 'pacing') {
          base.status = 'parked';
          base.reason = parked.reason;
          base.errorCode = parked.reason;
          if (parked.retryAfterSeconds) base.retryAfterSeconds = parked.retryAfterSeconds;
          return;
        }
      }
      probeQueue.push({ p, index });
    });
    const deadlineMs = Date.now() + DIAGNOSE_TOTAL_TIMEOUT_MS;
    let cursor = 0;
    const workers = Array.from({ length: Math.min(DIAGNOSE_CONCURRENCY, probeQueue.length) }, async () => {
      while (cursor < probeQueue.length) {
        const item = probeQueue[cursor] as { p: FreeProvider; index: number };
        cursor += 1;
        results[item.index] = await diagnoseOneLane(
          item.p, results[item.index] as FreeLaneDiagnoseResult, statusEnv, fetchFn, deadlineMs,
        );
      }
    });
    await Promise.all(workers);
    const report: FreeLanesDiagnoseReport = {
      lanes: results, checkedAt: Date.now(), cached: false, tierEnabled,
    };
    // Cache under the POST-run state fingerprint: probes note
    // breaker/pacing state, so the pre-run fingerprint would
    // miss on the very next unchanged call. A partial report
    // (busy / timeout-budget skips) never overwrites a complete
    // cached report — under ANY fingerprint: state can move
    // during the partial run (another lane's probe 429s and
    // parks), and busy is not in the fingerprint, so caching
    // the partial under the post-run fingerprint would serve
    // its busy skip long after the slots free. Keeping the
    // good report instead means the next plain call misses on
    // the moved state and re-probes (and still hits the good
    // set if the state reverts). The caller still gets the
    // partial verdicts either way.
    const fingerprintAfter = diagnoseStateFingerprint(statusEnv, tierEnabled, report.checkedAt);
    const keepGoodCache = !diagnoseReportComplete(report)
      && diagnoseCache !== null
      && diagnoseReportComplete(diagnoseCache.report);
    if (!keepGoodCache && diagnoseReportCacheable(report, statusEnv, report.checkedAt)) {
      diagnoseCache = {
        atMs: report.checkedAt, fingerprint: fingerprintAfter, report, fromForce: force,
      };
    }
    return report;
  };
  // Claim the single in-flight slot BEFORE any probe runs, so a
  // concurrent (or re-entrant) call always sees it and joins or
  // queues — force included.
  let settle!: {
    resolve: (report: FreeLanesDiagnoseReport) => void;
    reject: (err: unknown) => void;
  };
  const run = new Promise<FreeLanesDiagnoseReport>((resolve, reject) => {
    settle = { resolve, reject };
  });
  diagnoseInFlight = { force, fingerprint: fingerprintNow, promise: run };
  void (async (): Promise<void> => {
    try {
      settle.resolve(await execute());
    } catch (err) {
      settle.reject(err);
    } finally {
      if (diagnoseInFlight?.promise === run) diagnoseInFlight = null;
    }
  })();
  return run;
}

// ---------------------------------------------------------------------------
// OpenAI-compatible free chat completions (POST /api/free/chat/completions)
// ---------------------------------------------------------------------------
//
// The app-facing twin of freeProviderChatOnce: full messages/tools
// forwarding instead of one casual prompt. Lane order: tool calls
// walk coding priority, plain chat walks chatPriority (clean lanes
// first, train/caution lanes last — casual-walker parity); model
// 'free:auto' walks that order, 'free:<laneId>' tries a clean lane
// first, but a preferred train/caution lane is NEVER steered ahead
// of clean lanes without consent — it only leads the train/caution
// tail after every clean lane. Owner/admin (privileged) callers
// walk clean lanes only. Kill switches (FREE_TIER_ENABLED / per-lane),
// circuit breakers, pacing and lane concurrency all reuse the
// machinery above — a parked/full/killed lane is skipped, never
// waited on, and there is no owner/env-pool fallback: lane keys
// come only from server env (laneHeaders); returned bodies/SSE
// are scrubbed for the exact key in its raw and common encoded
// spellings, delta-split included (scope at scrubLaneKeyLiteral
// — arbitrary transforms are not claimed). Morph is excluded
// (specialist lane, no general chat — same fence as the casual
// walker). When tools are
// forwarded only native-tool models are eligible, so chat-fenced
// lanes can never receive a tool payload they cannot honour.

export interface FreeChatCompletionInput {
  /** 'free:auto' (default) or 'free:<laneId>'. */
  requestedModel?: string;
  messages: unknown[];
  tools?: unknown[];
  toolChoice?: unknown;
  parallelToolCalls?: boolean;
  stream?: boolean;
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  reasoningEffort?: string;
  streamOptions?: { include_usage?: boolean };
  /** Owner/admin caller: Auto walks clean lanes only; an explicit
   * free:<lane> pin is consent for that lane and it leads. */
  privileged?: boolean;
}

type FreeChatStreamOutcome = 'success' | 'failure' | 'cancelled';

export type FreeChatCompletionResult =
  | {
    kind: 'json';
    body: Record<string, unknown>;
    providerId: string;
    providerLabel: string;
    model: string;
    usageTokens?: number;
    /** Served lane may train on prompts (route discloses it). */
    trainOnPrompts: boolean;
    /** Served lane is a redistribution/data-sharing caution lane. */
    cautionLane: boolean;
  }
  | {
    kind: 'stream';
    response: Response;
    providerId: string;
    providerLabel: string;
    model: string;
    trainOnPrompts: boolean;
    cautionLane: boolean;
    /** Exactly-once settle: releases the lane slot and notes the
     * breaker outcome. The route MUST call it on every path. */
    settle: (outcome: FreeChatStreamOutcome) => void;
  };

export class FreeChatCompletionError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryAfterSeconds?: number;
  constructor(message: string, code: string, status: number, retryAfterSeconds?: number) {
    super(message);
    this.name = 'FreeChatCompletionError';
    this.code = code;
    this.status = status;
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** Preferred lane id from a requested model, or null for auto.
 * Throws FreeChatCompletionError(400) on any other model shape —
 * a caller can never steer this endpoint onto a paid/foreign
 * model id; only the registry lanes exist here. */
function freeChatPreferredLaneId(requestedModel: string | undefined): string | null {
  const model = (requestedModel ?? 'free:auto').trim();
  if (model === 'free:auto' || model === 'auto') return null;
  const match = /^free:([a-z][a-z0-9]*)$/.exec(model);
  if (match && freeProviderById(match[1])) return match[1];
  throw new FreeChatCompletionError(
    'Model must be "free:auto" or "free:<laneId>" for a registered free lane.',
    'invalid_model', 400,
  );
}

/** Train-on-prompts or redistribution/data-sharing caution lane
 * (kilo/tokenharbor/xkiro/agnes/nara today): labelled, fenced
 * behind clean lanes; privileged callers only via explicit pin. */
export function isFreeTrainOrCautionLane(p: FreeProvider): boolean {
  return p.terms.trainOnPrompts === true || p.cautionLabel === true;
}

/** Lane walk order for a completion. Tool calls sort by coding
 * priority; plain chat sorts by chatPriority (chatPriority ??
 * priority, casual-walker parity) so train/caution lanes stay
 * behind clean + keyless lanes. A preferred CLEAN lane goes
 * first; a preferred train/caution lane is not steered first
 * without consent — every clean lane walks before it and it only
 * leads the train/caution tail. Privileged (owner/admin) callers
 * get clean lanes on Auto (explicit pin = consent for that lane).
 * Morph is fenced out. Breaker/pacing
 * state is checked per attempt in the walker. */
export function freeChatCompletionLaneOrder(
  requestedModel: string | undefined,
  env: EnvLike = process.env,
  nowMs: number = Date.now(),
  opts: { withTools?: boolean; privileged?: boolean } = {},
): FreeProvider[] {
  const preferred = freeChatPreferredLaneId(requestedModel);
  const rank = (p: FreeProvider): number => (opts.withTools
    ? p.priority
    : (p.chatPriority ?? p.priority));
  // Privileged Auto stays clean-only. An explicit privileged
  // free:<lane> pin is consent for THAT lane only: it leads the
  // walk (disclosed by the route headers), clean lanes fall back,
  // other train/caution lanes stay excluded.
  const lanes = configuredFreeProviders(env, nowMs)
    .filter((p) => p.id !== 'morph')
    .filter((p) => !opts.privileged || !isFreeTrainOrCautionLane(p) || p.id === preferred)
    .sort((a, b) => rank(a) - rank(b) || a.priority - b.priority
      || a.id.localeCompare(b.id));
  return orderFreeLanesPreferred(lanes, preferred, {
    explicitConsent: opts.privileged === true && preferred !== null,
  });
}

export interface FreeChatModelEntry {
  id: string;
  object: 'model';
  created: number;
  owned_by: string;
  label: string;
  trainOnPrompts: boolean;
  cautionLane: boolean;
}

/** Secret-free model list for GET /api/free/models: 'free:auto'
 * plus one 'free:<laneId>' per configured lane (morph fenced
 * out, matching the completion walk; privileged callers see
 * clean lanes only). Lane keys/env names never appear.
 * Zero walkable lanes (tier killed, morph-only, or train-only
 * for a privileged caller) returns [] — never a lone
 * 'free:auto' promising a walk that cannot serve. */
export function listFreeChatModels(
  env: EnvLike = process.env,
  nowMs: number = Date.now(),
  opts: { privileged?: boolean } = {},
): FreeChatModelEntry[] {
  const created = Math.floor(nowMs / 1000);
  const lanes = configuredFreeProviders(env, nowMs)
    .filter((p) => p.id !== 'morph')
    .filter((p) => !opts.privileged || !isFreeTrainOrCautionLane(p))
    .sort((a, b) => (a.chatPriority ?? a.priority) - (b.chatPriority ?? b.priority)
      || a.priority - b.priority || a.id.localeCompare(b.id));
  if (lanes.length === 0) return [];
  return [
    {
      id: 'free:auto', object: 'model', created, owned_by: 'free-lanes',
      label: 'Free lanes (auto)',
      // Honest flags: a visitor auto walk can reach a train/caution
      // lane after clean lanes; privileged lists are clean-only, so
      // both flags compute false there.
      trainOnPrompts: lanes.some((p) => p.terms.trainOnPrompts === true),
      cautionLane: lanes.some((p) => p.cautionLabel === true),
    },
    ...lanes.map((p): FreeChatModelEntry => ({
      id: `free:${p.id}`,
      object: 'model',
      created,
      owned_by: 'free-lanes',
      label: p.label,
      trainOnPrompts: p.terms.trainOnPrompts === true,
      cautionLane: p.cautionLabel === true,
    })),
  ];
}

const FREE_CHAT_MAX_ATTEMPTS = 64;
const FREE_CHAT_MODELS_PER_LANE = 8;
const FREE_CHAT_ATTEMPT_TIMEOUT_MS = 90_000;
const FREE_CHAT_RESPONSE_CAP_BYTES = 4 * 1024 * 1024;

function freeChatModelRank(m: FreeModel, withTools: boolean): number {
  if (withTools) return m.task === 'coding' ? 0 : m.task === 'cheap' ? 1 : m.task === 'planning' ? 2 : 3;
  return m.task === 'cheap' ? 0 : m.task === 'chat' ? 1 : m.task === 'coding' ? 2 : 3;
}

/** Exact lane-key scrub forms. Scope (honest claim): the raw key
 * and its JSON-escaped / \uXXXX / \xXX / percent-encoded /
 * HTML-entity / canonical hex / canonical base64 spellings,
 * including mixed per-character encodings and — in SSE — a
 * spelling split across delta events (see
 * scrubFreeChatSseStream). Arbitrary transforms (reversed,
 * rot13, whitespace-wrapped base64, base64 of a larger plaintext
 * containing the key) are NOT claimed. Callers pass '' for
 * keyless lanes: their placeholder credential ('keyless') is
 * not a secret and scrubbing it would mangle legitimate
 * content. */
interface LaneKeyEncodingOption { text: string; ci: boolean }
interface LaneKeyScrubForms {
  chars: string[];
  options: LaneKeyEncodingOption[][];
  variants: string[];
  firstChars: Set<string>;
  maxEncodedLength: number;
}
let laneKeyFormsCache: { key: string; forms: LaneKeyScrubForms } | null = null;

function laneKeyCharEncodings(ch: string): LaneKeyEncodingOption[] {
  const opts: LaneKeyEncodingOption[] = [{ text: ch, ci: false }];
  const cp = ch.codePointAt(0) ?? 0;
  const jsonEscapes: Record<string, string> = {
    '"': '\\"', '\\': '\\\\', '/': '\\/',
    '\b': '\\b', '\f': '\\f', '\n': '\\n', '\r': '\\r', '\t': '\\t',
  };
  const jsonEscape = jsonEscapes[ch];
  if (jsonEscape) opts.push({ text: jsonEscape, ci: false });
  const unicodeEscape = cp <= 0xffff
    ? `\\u${cp.toString(16).padStart(4, '0')}`
    : Array.from(ch).map((unit) => `\\u${(unit.charCodeAt(0)).toString(16).padStart(4, '0')}`).join('');
  opts.push({ text: unicodeEscape, ci: true });
  if (cp <= 0xff) opts.push({ text: `\\x${cp.toString(16).padStart(2, '0')}`, ci: true });
  const bytes = Buffer.from(ch, 'utf8');
  opts.push({
    text: [...bytes].map((b) => `%${b.toString(16).padStart(2, '0')}`).join(''),
    ci: true,
  });
  opts.push({ text: `&#${String(cp)};`, ci: true });
  opts.push({ text: `&#x${cp.toString(16)};`, ci: true });
  opts.push({ text: bytes.toString('hex'), ci: true });
  const seen = new Set<string>();
  return opts.filter((opt) => {
    const id = `${opt.ci ? 'i' : 's'}:${opt.text}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

function laneKeyScrubForms(laneKey: string): LaneKeyScrubForms {
  if (laneKeyFormsCache && laneKeyFormsCache.key === laneKey) return laneKeyFormsCache.forms;
  const chars = Array.from(laneKey);
  const options = chars.map(laneKeyCharEncodings);
  const bytes = Buffer.from(laneKey, 'utf8');
  const base64 = bytes.toString('base64');
  const base64Url = base64.replace(/\+/g, '-').replace(/\//g, '_');
  const percent = [...bytes]
    .map((b) => `%${b.toString(16).padStart(2, '0')}`).join('');
  let uriComponent = '';
  try { uriComponent = encodeURIComponent(laneKey); } catch { uriComponent = ''; }
  const variants = [...new Set([
    laneKey,
    JSON.stringify(laneKey).slice(1, -1),
    percent, percent.toUpperCase(), uriComponent,
    base64, base64.replace(/=+$/, ''),
    base64Url, base64Url.replace(/=+$/, ''),
    bytes.toString('hex'), bytes.toString('hex').toUpperCase(),
    chars.map((ch) => {
      const cp = ch.codePointAt(0) ?? 0;
      return cp <= 0xffff
        ? `\\u${cp.toString(16).padStart(4, '0')}`
        : Array.from(ch).map((unit) => `\\u${(unit.charCodeAt(0)).toString(16).padStart(4, '0')}`).join('');
    }).join(''),
    chars.map((ch) => `&#${String(ch.codePointAt(0) ?? 0)};`).join(''),
    chars.map((ch) => `&#x${(ch.codePointAt(0) ?? 0).toString(16)};`).join(''),
  ].filter((v) => v.length >= 4))].sort((a, b) => b.length - a.length);
  const firstChars = new Set<string>();
  for (const opt of options[0] ?? []) {
    const first = opt.text.charAt(0);
    firstChars.add(first);
    if (opt.ci) {
      firstChars.add(first.toLowerCase());
      firstChars.add(first.toUpperCase());
    }
  }
  for (const variant of variants) firstChars.add(variant.charAt(0));
  const forms: LaneKeyScrubForms = {
    chars,
    options,
    variants,
    firstChars,
    maxEncodedLength: Math.max(
      options.reduce((sum, opts) => sum + Math.max(...opts.map((o) => o.text.length)), 0),
      ...variants.map((v) => v.length),
    ),
  };
  laneKeyFormsCache = { key: laneKey, forms };
  return forms;
}

function laneKeyEncodingMatchesAt(
  text: string, pos: number, opt: LaneKeyEncodingOption,
): boolean {
  if (pos + opt.text.length > text.length) return false;
  const slice = text.slice(pos, pos + opt.text.length);
  return opt.ci ? slice.toLowerCase() === opt.text.toLowerCase() : slice === opt.text;
}

/** End index (exclusive) of a full encoded spelling of the key
 * starting at `start`, or 0. Per-character encodings may mix
 * (raw + %XX + \uXXXX …). Longest parse wins. */
function parseEncodedLaneKeyAt(
  text: string, start: number, forms: LaneKeyScrubForms,
): number {
  const memo = new Map<string, number>();
  const best = (pos: number, idx: number): number => {
    if (idx >= forms.chars.length) return pos;
    const memoKey = `${String(pos)}:${String(idx)}`;
    const hit = memo.get(memoKey);
    if (hit !== undefined) return hit;
    let result = 0;
    for (const opt of forms.options[idx] ?? []) {
      if (!laneKeyEncodingMatchesAt(text, pos, opt)) continue;
      const end = best(pos + opt.text.length, idx + 1);
      if (end > result) result = end;
    }
    memo.set(memoKey, result);
    return result;
  };
  return best(start, 0);
}

/** True when `text` is a proper prefix of some encoded spelling
 * of the key (possibly ending mid-escape, e.g. "%6" or "&#x7"),
 * so a later delta could complete it. */
function isEncodedLaneKeyPrefix(text: string, forms: LaneKeyScrubForms): boolean {
  if (!text) return false;
  const memo = new Map<string, boolean>();
  const can = (pos: number, idx: number): boolean => {
    if (pos >= text.length) return idx < forms.chars.length;
    if (idx >= forms.chars.length) return false;
    const memoKey = `${String(pos)}:${String(idx)}`;
    const hit = memo.get(memoKey);
    if (hit !== undefined) return hit;
    let result = false;
    const remaining = text.slice(pos);
    for (const opt of forms.options[idx] ?? []) {
      if (laneKeyEncodingMatchesAt(text, pos, opt)
        && can(pos + opt.text.length, idx + 1)) {
        result = true;
        break;
      }
      if (remaining.length < opt.text.length
        && (opt.ci
          ? opt.text.toLowerCase().startsWith(remaining.toLowerCase())
          : opt.text.startsWith(remaining))) {
        result = true;
        break;
      }
    }
    memo.set(memoKey, result);
    return result;
  };
  return can(0, 0);
}

/** Length of the longest suffix of `text` that could be the
 * start of an encoded key spelling completed by a later delta. */
function laneKeyHoldSuffixLength(text: string, forms: LaneKeyScrubForms): number {
  const maxHold = Math.min(text.length, forms.maxEncodedLength - 1);
  for (let start = text.length - maxHold; start < text.length; start += 1) {
    if (!forms.firstChars.has(text.charAt(start))) continue;
    const suffix = text.slice(start);
    if (isEncodedLaneKeyPrefix(suffix, forms)) return suffix.length;
    if (forms.variants.some((v) => v.length > suffix.length && v.startsWith(suffix))) {
      return suffix.length;
    }
  }
  return 0;
}

function scrubLaneKeyLiteral(text: string, laneKey: string): string {
  if (!laneKey || laneKey.length < 4 || !text) return text;
  const forms = laneKeyScrubForms(laneKey);
  let out = text;
  for (const variant of forms.variants) {
    if (out.includes(variant)) out = out.split(variant).join('[key-redacted]');
  }
  // Mixed per-character encodings the whole-spelling variants miss.
  let built = '';
  let copied = 0;
  for (let i = 0; i < out.length; i += 1) {
    if (!forms.firstChars.has(out.charAt(i))) continue;
    const end = parseEncodedLaneKeyAt(out, i, forms);
    if (end > i) {
      built += `${out.slice(copied, i)}[key-redacted]`;
      i = end - 1;
      copied = end;
    }
  }
  return copied === 0 ? out : built + out.slice(copied);
}

function laneKeyToScrub(p: FreeProvider, env: EnvLike): string {
  return p.envKeyName ? laneApiKey(p, env) : '';
}

/** Model id safe to leave the server (result.model ->
 * X-Free-Model, body.model / chunk model fallbacks): exact
 * lane-key scrub, not just generic key-material shape. */
function scrubbedModelId(modelId: string, p: FreeProvider, env: EnvLike): string {
  return scrubLaneKeyLiteral(modelId, laneKeyToScrub(p, env));
}

/** Deep exact/encoded lane-key scrub of every string (and key)
 * in a parsed JSON value. Fail-closed past the node/depth
 * budget, mirroring scrubDeep. */
function scrubLaneKeyDeep(
  value: unknown,
  laneKey: string,
  budget: { nodes: number } = { nodes: 200_000 },
  depth = 0,
  changed?: { value: boolean },
): unknown {
  if (budget.nodes-- <= 0 || depth > 32) {
    // Truncation IS a change: without this the SSE caller sees
    // changed=false and emits the original line verbatim,
    // leaking whatever the truncated subtree carried.
    if (changed) changed.value = true;
    return '[truncated]';
  }
  if (typeof value === 'string') {
    const scrubbed = scrubLaneKeyLiteral(value, laneKey);
    if (changed && scrubbed !== value) changed.value = true;
    return scrubbed;
  }
  if (Array.isArray(value)) {
    return value.map((v) => scrubLaneKeyDeep(v, laneKey, budget, depth + 1, changed));
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const key = scrubLaneKeyLiteral(k, laneKey);
      if (changed && key !== k) changed.value = true;
      out[key] = scrubLaneKeyDeep(v, laneKey, budget, depth + 1, changed);
    }
    return out;
  }
  return value;
}

/** Scrub a parsed upstream body before it leaves the server: the
 * exact lane key (raw + encoded spellings, per string — never a
 * text-level pass whose re-parse could fail open), then the
 * shared deep scrubber. */
function scrubFreeChatBody(body: Record<string, unknown>, laneKey: string): Record<string, unknown> {
  const laneScrubbed = laneKey && laneKey.length >= 4
    ? scrubLaneKeyDeep(body, laneKey)
    : body;
  const scrubbed = scrubDeep(laneScrubbed, 0, { nodes: 200_000 });
  return isRecord(scrubbed) ? scrubbed : {};
}

const FREE_CHAT_SSE_LINE_CAP = 1024 * 1024;

type FreeChatSseChannelKind = 'content' | 'reasoning' | 'toolArgs' | 'functionArgs' | 'text'
  | 'toolName' | 'functionName' | 'reasoningDetail' | 'audioTranscript'
  | 'reasoningSummary' | 'reasoningObjectSummary' | 'reasoningDetailData'
  | 'audioData' | 'logprobToken';
interface FreeChatSseChannel {
  id: string;
  choiceIndex: number;
  /** Position of the choice in its event's choices array, and
   * whether choiceIndex came from an explicit numeric `index`
   * (F2g): identity matching for held/flush uses index only
   * when both sides are explicit, otherwise position — see
   * heldChoiceMatches. */
  choicePosition?: number;
  choiceExplicit?: boolean;
  kind: FreeChatSseChannelKind;
  toolIndex: number;
  /** Entry index inside an array-shaped summary (a plain-string
   * summary is entry 0 unwrapped, so string/entry spellings of
   * one summary share a channel). */
  subIndex?: number;
  /** Shape of the LAST fragment seen on this channel, used only
   * to reconstruct that shape on flush. The channel id is the
   * logical stream and deliberately excludes shape/spelling:
   * summary string vs summary_text entry, reasoning.summary vs
   * reasoning_summary, content-part vs delta audio, and
   * choice/delta/message logprobs (legacy tokens[] included)
   * all combine across spellings, then flush in the shape the
   * provider last used. For audio content parts the variant
   * also encodes the part's original `type` (empty when the
   * part was typeless) so flush reconstructs that exact type
   * instead of inventing 'audio'/'output_audio'.
   *
   * Accepted isolation (F2e, deliberate — do not "unify"):
   * reasoning_details[].summary (detail) vs the object/flat/part
   * summary, audio transcript vs audio data, and answer content
   * vs audio transcript are SEPARATE channels. Those are
   * distinct surfaces a client collects separately (per-detail
   * summary vs top-level summary; text rendition vs encoded
   * audio; answer text vs audio rendition), so a key split
   * across two of them does not reassemble in any one collected
   * string, while unifying them would flush held text onto the
   * wrong surface. A whole key on any one surface is still
   * caught by the per-event deep scrub. */
  variant?: string;
}
interface FreeChatSseHeld {
  text: string;
  channel: FreeChatSseChannel;
  template: Record<string, unknown>;
}

/** Append held text to container[field] without ever replacing
 * an existing value of an unknown shape (F2e): a string field
 * absorbs the text in place, an array field gains it as a new
 * entry, a record field absorbs it into its string `text`
 * (other record fields preserved), and any other existing
 * value (number/boolean/null/record without a text string) is
 * preserved verbatim as the first element of a wrapping array
 * with the held text after it. Only an absent field is created
 * as a plain string. */
function appendHeldStringField(
  container: Record<string, unknown>, field: string, text: string,
): void {
  const existing = container[field];
  if (existing === undefined || typeof existing === 'string') {
    container[field] = `${typeof existing === 'string' ? existing : ''}${text}`;
  } else if (Array.isArray(existing)) {
    existing.push(text);
  } else if (isRecord(existing) && typeof existing.text === 'string') {
    existing.text = `${existing.text}${text}`;
  } else {
    container[field] = [existing, text];
  }
}

/** Return container[field] as a record for held-text
 * scaffolding, creating it when absent and preserving a
 * non-record existing value instead of replacing it: a string
 * or array value is kept under `preserveField` (e.g. a string
 * delta becomes { content: <string> }), any other unknown
 * value is kept verbatim as preserveField's sole array entry. */
function ensureHeldRecord(
  container: Record<string, unknown>, field: string, preserveField: string,
): Record<string, unknown> {
  const existing = container[field];
  if (isRecord(existing)) return existing;
  const record: Record<string, unknown> = {};
  if (typeof existing === 'string' || Array.isArray(existing)) {
    record[preserveField] = existing;
  } else if (existing !== undefined) {
    record[preserveField] = [existing];
  }
  container[field] = record;
  return record;
}

/** Return container[field] as an array for held-text
 * scaffolding, preserving a non-array existing value verbatim
 * as the first entry instead of replacing it. */
function ensureHeldArray(
  container: Record<string, unknown>, field: string,
): unknown[] {
  const existing = container[field];
  if (Array.isArray(existing)) return existing;
  const entries: unknown[] = existing === undefined ? [] : [existing];
  container[field] = entries;
  return entries;
}

/** Append held summary text to container[field], reconstructing
 * the shape the held fragment arrived in (plain string, bare
 * entry, summary_text entry with a `text` or `summary_text`
 * field, or a record { text } / { summary_text }) when the
 * field is absent. When the finishing event already carries
 * the field in another shape, that value is never destroyed
 * or replaced — including unknown shapes: a string field
 * absorbs entry-0 text in place, an entries field absorbs
 * text into its entry, a record field absorbs text into its
 * text/summary_text string (other fields preserved), a held
 * entry past index 0 converts a string/record/unknown field
 * into entries with the existing value preserved as entry 0,
 * and an unknown entry value is preserved verbatim beside the
 * reconstructed held entry. F2f: a non-string text/summary_text
 * value is likewise never overwritten — it is wrapped verbatim
 * beside the held text. */
function appendHeldSummary(
  container: Record<string, unknown>, field: string, held: FreeChatSseHeld,
): void {
  const shape = (held.channel.variant ?? '').split(':')[1] ?? 'string';
  const subIndex = held.channel.subIndex ?? 0;
  const existing = container[field];
  const makeEntry = (text: string): unknown => {
    if (shape === 'bare') return text;
    if (shape === 'entry-summary-text') return { summary_text: text };
    return { type: 'summary_text', text };
  };
  const makeShape = (text: string): unknown => {
    if (shape === 'string') return text;
    if (shape === 'record') return { text };
    if (shape === 'record-summary-text') return { summary_text: text };
    const entries: unknown[] = [];
    while (entries.length < subIndex) entries.push(makeEntry(''));
    entries.push(makeEntry(text));
    return entries;
  };
  if (existing === undefined) {
    container[field] = makeShape(held.text);
    return;
  }
  // F2f: a record whose text/summary_text is present but not a
  // string (number, array, nested record, ...) must never have
  // that value overwritten by the held text. Append to whichever
  // spelling already holds a string; otherwise route through
  // appendHeldStringField on the preferred spelling, which wraps
  // a non-string value verbatim beside the held text (and merely
  // creates the field when it is absent, preserving the other
  // spelling's non-string value untouched).
  const appendToRecord = (record: Record<string, unknown>): void => {
    const preferred = shape.includes('summary-text') ? 'summary_text' : 'text';
    const other = preferred === 'text' ? 'summary_text' : 'text';
    const preferredValue = record[preferred];
    const otherValue = record[other];
    if (typeof preferredValue === 'string') {
      record[preferred] = `${preferredValue}${held.text}`;
    } else if (typeof otherValue === 'string') {
      record[other] = `${otherValue}${held.text}`;
    } else {
      appendHeldStringField(record, preferred, held.text);
    }
  };
  if (Array.isArray(existing)) {
    while (existing.length <= subIndex) existing.push(makeEntry(''));
    const entry: unknown = existing[subIndex];
    if (typeof entry === 'string') existing[subIndex] = `${entry}${held.text}`;
    else if (isRecord(entry)) appendToRecord(entry);
    else {
      existing[subIndex] = [entry, makeEntry(held.text)];
    }
    return;
  }
  if (subIndex === 0 && typeof existing === 'string') {
    container[field] = `${existing}${held.text}`;
    return;
  }
  if (subIndex === 0 && isRecord(existing)) {
    appendToRecord(existing);
    return;
  }
  // Held entry past index 0 (or an unknown existing shape):
  // convert to entries with the existing value preserved as
  // entry 0 verbatim, never replaced.
  const entries: unknown[] = [
    typeof existing === 'string' ? makeEntry(existing) : existing,
  ];
  while (entries.length <= subIndex) entries.push(makeEntry(''));
  if (subIndex === 0) entries.push(makeEntry(held.text));
  else entries[subIndex] = makeEntry(held.text);
  container[field] = entries;
}

/** Append held summary text at a reasoning path (F2g):
 * `segments` locate the record holding `summaryField` under
 * delta, each segment a reasoning-spelling field name or an
 * array-entry index — reasoning:[{summary}],
 * thinking:[{summary_text}], reasoning:{reasoning:{summary}},
 * and the one-nested-field combinations. Existing values of
 * the expected shape are navigated into (other fields
 * preserved; appendHeldSummary merges into or wraps the
 * summary value itself, so a non-string summary is never
 * overwritten); a value of any other shape on the path is
 * preserved verbatim beside the reconstructed remainder
 * instead of being replaced. */
function appendHeldReasoningSummaryPath(
  delta: Record<string, unknown>, segments: string[],
  summaryField: string, held: FreeChatSseHeld,
): void {
  const buildFrom = (at: number): unknown => {
    if (at >= segments.length) {
      const record: Record<string, unknown> = {};
      appendHeldSummary(record, summaryField, held);
      return record;
    }
    const segment = segments[at] ?? '';
    if (/^\d+$/.test(segment)) {
      const entries: unknown[] = [];
      while (entries.length < Number(segment)) entries.push({});
      entries.push(buildFrom(at + 1));
      return entries;
    }
    return { [segment]: buildFrom(at + 1) };
  };
  let container: Record<string, unknown> | unknown[] = delta;
  for (let at = 0; at < segments.length; at += 1) {
    const segment = segments[at] ?? '';
    if (/^\d+$/.test(segment)) {
      if (!Array.isArray(container)) return; // unreachable: parent ensured an array
      const index = Number(segment);
      while (container.length < index) container.push({});
      if (container.length === index) {
        container.push(buildFrom(at + 1));
        return;
      }
      const entry: unknown = container[index];
      if (isRecord(entry)) {
        container = entry;
      } else {
        container[index] = [entry, buildFrom(at + 1)];
        return;
      }
    } else {
      if (Array.isArray(container)) return; // unreachable: entries are records
      const existing: unknown = container[segment];
      const wantArray = at + 1 < segments.length
        && /^\d+$/.test(segments[at + 1] ?? '');
      if (existing === undefined) {
        container[segment] = buildFrom(at + 1);
        return;
      }
      if (wantArray && Array.isArray(existing)) {
        container = existing;
      } else if (!wantArray && isRecord(existing)) {
        container = existing;
      } else {
        container[segment] = [existing, buildFrom(at + 1)];
        return;
      }
    }
  }
  if (!Array.isArray(container)) appendHeldSummary(container, summaryField, held);
}

/** Whether a held channel belongs to a choice identified by
 * (index, position, explicit) (F2g): two explicit indices
 * match by index wherever they sit; if either side omitted
 * `index`, identity is position only — an index-less choice
 * at position 1 is not thereby choice index 1 (its siblings
 * may carry explicit indices 7, 8, ...), so its held text
 * must not flush into, or combine with, an explicit index-1
 * choice sitting at a different position, and vice versa.
 *
 * F2h: matching is two-pass wherever several candidates could
 * match. An EXACT identity match (explicit-explicit by index,
 * index-less-index-less by position; heldChoiceExact) always
 * wins; the positional fallback (mixed explicitness at the
 * same position — a spelling change of one choice) applies
 * only when no exact match exists. Without the two passes an
 * explicit index-1 fragment at position 1 could combine with
 * an index-less positional held fragment at position 1
 * instead of its own explicit held fragment from position 0
 * (combine ambiguous), and explicit held text could flush
 * into an index-less choice at its old position instead of
 * the explicit choice that moved (flush ambiguous). */
function heldChoiceExact(
  channel: FreeChatSseChannel, index: number, position: number, explicit: boolean,
): boolean {
  const channelExplicit = channel.choiceExplicit ?? true;
  if (channelExplicit && explicit) return channel.choiceIndex === index;
  if (!channelExplicit && !explicit) {
    return (channel.choicePosition ?? channel.choiceIndex) === position;
  }
  return false;
}

function heldChoiceMatches(
  channel: FreeChatSseChannel, index: number, position: number, explicit: boolean,
): boolean {
  if ((channel.choiceExplicit ?? true) && explicit) {
    return channel.choiceIndex === index;
  }
  return (channel.choicePosition ?? channel.choiceIndex) === position;
}

/** Append a reconstructed content part to delta.content without
 * destroying an existing content value of any shape: an array
 * gains the part, a string (even empty) is preserved as a text
 * part, and a record or unknown value is preserved verbatim as
 * the first entry. Only absent content becomes [part]. */
function appendHeldContentPart(
  delta: Record<string, unknown>, part: Record<string, unknown>,
): void {
  const existing = delta.content;
  if (existing === undefined) {
    delta.content = [part];
  } else if (Array.isArray(existing)) {
    existing.push(part);
  } else if (typeof existing === 'string') {
    delta.content = [{ type: 'text', text: existing }, part];
  } else {
    delta.content = [existing, part];
  }
}

/** Reconstruct an audio transcript/data field value from its
 * inner shape (F2f): the field itself arrived as an array of
 * strings / entry records, or as a record, instead of a plain
 * string. `inner` is array | array-entry[-text|-content] |
 * record[-text|-content]. */
function reconstructHeldAudioField(
  inner: string, field: string, text: string,
): unknown {
  if (inner === 'array') return [text];
  if (inner.startsWith('array-entry')) {
    const entryField = inner === 'array-entry-text'
      ? 'text' : inner === 'array-entry-content' ? 'content' : field;
    return [{ [entryField]: text }];
  }
  const recordField = inner === 'record-text'
    ? 'text' : inner === 'record-content' ? 'content' : field;
  return { [recordField]: text };
}

/** Reconstruct a whole audio holder/part-field value from the
 * shape token recorded on the channel: string, array-string,
 * array (entry records), record, or record/array whose
 * transcript/data field itself used an inner array/record
 * shape (record-field-*, array-field-*; F2f). */
function reconstructHeldAudioShape(
  shape: string, field: string, text: string,
): unknown {
  if (shape === 'string') return text;
  if (shape === 'array-string') return [text];
  if (shape === 'array') return [{ [field]: text }];
  if (shape.startsWith('record-field-')) {
    return {
      [field]: reconstructHeldAudioField(
        shape.slice('record-field-'.length), field, text,
      ),
    };
  }
  if (shape.startsWith('array-field-')) {
    return [{
      [field]: reconstructHeldAudioField(
        shape.slice('array-field-'.length), field, text,
      ),
    }];
  }
  return { [field]: text };
}

/** Append held delta text to an event's channel field, creating
 * the choice/delta/tool-call scaffolding when absent. F2e:
 * scaffolding and target fields already present in an unknown
 * shape on the finishing event are preserved verbatim (wrapped
 * or kept under a content/arguments field), never replaced. */
function appendHeldToSseEvent(
  event: Record<string, unknown>, held: FreeChatSseHeld,
  synthesisedTarget = false,
): void {
  const choices = ensureHeldArray(event, 'choices');
  // F2f/F2g: flush matches the finishing choice by identity
  // (heldChoiceMatches) — explicit indices match by index, an
  // index-less choice matches only at the same position, so a
  // finishing event whose choice omits `index` gains no
  // duplicate synthesised choice, and held text from an
  // index-less positional choice never lands in an explicit
  // choice at a different position. F2h: the target search is
  // two-pass — an exact identity match anywhere in the event
  // wins over an earlier positional-fallback candidate, which
  // is used only when no exact match exists. A synthesised
  // flush event (flushHeldLines) carries exactly the target
  // choice.
  let choice: Record<string, unknown> | undefined;
  if (synthesisedTarget && isRecord(choices[0])) {
    choice = choices[0];
  } else {
    let fallbackChoice: Record<string, unknown> | undefined;
    choices.forEach((candidate, position) => {
      if (choice || !isRecord(candidate)) return;
      const explicit = typeof candidate.index === 'number';
      const index = explicit ? candidate.index as number : position;
      if (heldChoiceExact(held.channel, index, position, explicit)) {
        choice = candidate;
      } else if (!fallbackChoice
        && heldChoiceMatches(held.channel, index, position, explicit)) {
        fallbackChoice = candidate;
      }
    });
    choice ??= fallbackChoice;
  }
  if (!choice) {
    choice = { index: held.channel.choiceIndex, delta: {}, finish_reason: null };
    choices.push(choice);
  }
  if (held.channel.kind === 'text') {
    appendHeldStringField(choice, 'text', held.text);
    return;
  }
  if (held.channel.kind === 'logprobToken') {
    // Variant is `<holder>:<shape>`: holder choice/delta/message;
    // shape content/refusal token objects (or -bare strings,
    // -text objects, -string field), legacy tokens[] (bare
    // strings, token or text objects), a bare logprobs array
    // (array/array-bare/array-text), a plain logprobs string,
    // or a direct { token } / { text } logprobs object. Flush
    // back into the same holder/shape the fragment used,
    // preserving any different/unknown shape already present.
    const [holderName, shapeRaw] = (held.channel.variant ?? 'choice:content').split(':');
    const shape = shapeRaw || 'content';
    let container: Record<string, unknown> = choice;
    if (holderName === 'delta') {
      container = ensureHeldRecord(choice, 'delta', 'content');
    } else if (holderName === 'message') {
      container = ensureHeldRecord(choice, 'message', 'content');
    }
    const bare = shape === 'tokens' || shape === 'array-bare'
      || shape === 'string' || shape.endsWith('-bare')
      || shape.endsWith('-string');
    const textEntry = shape === 'direct-text' || shape.endsWith('-text');
    const entry: unknown = bare
      ? held.text
      : textEntry
        ? { text: held.text }
        : { token: held.text, logprob: null, bytes: null };
    const existing = container.logprobs;
    if (shape === 'string') {
      if (existing === undefined || typeof existing === 'string') {
        container.logprobs = `${typeof existing === 'string' ? existing : ''}${held.text}`;
      } else if (Array.isArray(existing)) {
        existing.push(held.text);
      } else if (isRecord(existing)
        && (Array.isArray(existing.content) || Array.isArray(existing.tokens))) {
        const list = (Array.isArray(existing.content)
          ? existing.content : existing.tokens) as unknown[];
        list.push(held.text);
      } else {
        container.logprobs = [existing, held.text];
      }
      return;
    }
    if (shape === 'direct-token' || shape === 'direct-text') {
      const field = shape === 'direct-text' ? 'text' : 'token';
      if (existing === undefined) {
        container.logprobs = { [field]: held.text };
      } else if (typeof existing === 'string') {
        container.logprobs = { [field]: `${existing}${held.text}` };
      } else if (Array.isArray(existing)) {
        existing.push(entry);
      } else if (isRecord(existing)) {
        appendHeldStringField(existing, field, held.text);
      } else {
        container.logprobs = [existing, { [field]: held.text }];
      }
      return;
    }
    if (shape === 'array' || shape === 'array-bare' || shape === 'array-text') {
      if (existing === undefined) {
        container.logprobs = [entry];
      } else if (Array.isArray(existing)) {
        existing.push(entry);
      } else if (isRecord(existing)
        && (Array.isArray(existing.content) || Array.isArray(existing.tokens))) {
        const list = (Array.isArray(existing.content)
          ? existing.content : existing.tokens) as unknown[];
        list.push(entry);
      } else {
        container.logprobs = [existing, entry];
      }
      return;
    }
    // Field shapes: content/refusal/tokens (+ -bare/-text/
    // -string, and F2f record-form fields -record/-record-text/
    // -record-field, where the field itself is a record
    // { token } / { text } / { <field> } instead of an array).
    const field = shape.startsWith('tokens')
      ? 'tokens'
      : shape.replace(/-(record-text|record-field|record|bare|text|string)$/, '');
    const recordForm = /-record(-text|-field)?$/.test(shape);
    const recordField = shape.endsWith('-record-text')
      ? 'text' : shape.endsWith('-record-field') ? field : 'token';
    const fieldValueReconstruct = (): unknown => {
      if (shape.endsWith('-string')) return held.text;
      if (recordForm) return { [recordField]: held.text };
      return [entry];
    };
    const reconstruct = (): Record<string, unknown> => (
      { [field]: fieldValueReconstruct() }
    );
    if (existing === undefined) {
      container.logprobs = reconstruct();
    } else if (Array.isArray(existing)) {
      existing.push(recordForm ? { [recordField]: held.text } : entry);
    } else if (typeof existing === 'string') {
      if (bare) container.logprobs = `${existing}${held.text}`;
      else if (recordForm) {
        container.logprobs = { [field]: [existing, fieldValueReconstruct()] };
      } else container.logprobs = { [field]: [existing, entry] };
    } else if (isRecord(existing)) {
      const fieldValue = existing[field];
      if (fieldValue === undefined) {
        existing[field] = fieldValueReconstruct();
      } else if (Array.isArray(fieldValue)) {
        fieldValue.push(recordForm ? { [recordField]: held.text } : entry);
      } else if (typeof fieldValue === 'string' && bare) {
        existing[field] = `${fieldValue}${held.text}`;
      } else if (isRecord(fieldValue) && recordForm) {
        // Preserve a non-string token/text/<field> value inside
        // the record-form field verbatim (wrap, never replace).
        appendHeldStringField(fieldValue, recordField, held.text);
      } else {
        existing[field] = [fieldValue, fieldValueReconstruct()];
      }
    } else {
      container.logprobs = [existing, reconstruct()];
    }
    return;
  }
  const delta = ensureHeldRecord(choice, 'delta', 'content');
  if (held.channel.kind === 'content' || held.channel.kind === 'reasoning') {
    const field = held.channel.kind === 'content' ? 'content' : 'reasoning_content';
    const existing = delta[field];
    if (held.channel.kind === 'content' && Array.isArray(existing)) {
      existing.push({ type: 'text', text: held.text });
    } else if (held.channel.kind === 'content' && existing !== undefined
      && typeof existing !== 'string'
      && !(isRecord(existing) && typeof existing.text === 'string')) {
      delta[field] = [existing, { type: 'text', text: held.text }];
    } else {
      appendHeldStringField(delta, field, held.text);
    }
    return;
  }
  if (held.channel.kind === 'functionArgs' || held.channel.kind === 'functionName') {
    const fn = ensureHeldRecord(delta, 'function_call', 'arguments');
    const field = held.channel.kind === 'functionArgs' ? 'arguments' : 'name';
    appendHeldStringField(fn, field, held.text);
    return;
  }
  if (held.channel.kind === 'reasoningDetail'
    || held.channel.kind === 'reasoningSummary'
    || held.channel.kind === 'reasoningDetailData') {
    const details = ensureHeldArray(delta, 'reasoning_details');
    let detail = details.find(
      (d) => isRecord(d) && d.index === held.channel.toolIndex,
    ) as Record<string, unknown> | undefined;
    if (!detail) {
      detail = {
        type: held.channel.kind === 'reasoningSummary'
          ? 'reasoning.summary'
          : held.channel.kind === 'reasoningDetailData'
            ? 'reasoning.encrypted' : 'reasoning.text',
        index: held.channel.toolIndex,
      };
      details.push(detail);
    }
    if (held.channel.kind === 'reasoningDetail') {
      appendHeldStringField(detail, 'text', held.text);
    } else if (held.channel.kind === 'reasoningDetailData') {
      appendHeldStringField(detail, 'data', held.text);
    } else {
      // Spelling detail -> summary, detail-text -> summary_text.
      const spelling = (held.channel.variant ?? '').split(':')[0];
      appendHeldSummary(
        detail, spelling === 'detail-text' ? 'summary_text' : 'summary', held,
      );
    }
    return;
  }
  if (held.channel.kind === 'reasoningObjectSummary') {
    // Variant spelling is the last one seen: flat -> the
    // reasoning_summary field, flat-text -> summary_text,
    // summary -> the summary field, reasoning/reasoning-text ->
    // reasoning.summary / reasoning.summary_text,
    // part[@<type>]/part-text[@<type>] -> a content part, and
    // rsum@<path> -> that reasoning path (F2g). The other
    // spellings already on the event are left untouched.
    const spelling = (held.channel.variant ?? '').split(':')[0] ?? 'flat';
    const [spellingBase, encodedType] = spelling.split('@');
    if (spellingBase === 'rsum') {
      // F2g reasoning-path summary: spelling is
      // rsum@<segment>@...@<summary field>, segments locating
      // the record that held the summary (field names and
      // array-entry indices); flush reconstructs that path.
      const segments = spelling.split('@').slice(1);
      const summaryField = segments.pop() ?? 'summary';
      appendHeldReasoningSummaryPath(delta, segments, summaryField, held);
    } else if (spellingBase === 'part' || spellingBase === 'part-text'
      || spellingBase === 'part-entry') {
      const part: Record<string, unknown> = {};
      if (encodedType) {
        try { part.type = decodeURIComponent(encodedType); } catch { part.type = encodedType; }
      }
      if (spellingBase === 'part-entry') {
        appendHeldStringField(part, 'text', held.text);
      } else {
        appendHeldSummary(
          part, spellingBase === 'part-text' ? 'summary_text' : 'summary', held,
        );
      }
      appendHeldContentPart(delta, part);
    } else if (spellingBase === 'reasoning' || spellingBase === 'reasoning-text') {
      if (!isRecord(delta.reasoning)) {
        const existingReasoning = delta.reasoning;
        if (existingReasoning !== undefined) {
          // Preserve a string/array/unknown reasoning value
          // under reasoning_content instead of replacing it.
          if (typeof existingReasoning === 'string'
            && typeof delta.reasoning_content === 'string') {
            delta.reasoning_content = `${delta.reasoning_content}${existingReasoning}`;
          } else if (delta.reasoning_content === undefined) {
            delta.reasoning_content = existingReasoning;
          } else {
            delta.reasoning_content = [delta.reasoning_content, existingReasoning];
          }
        }
        delta.reasoning = {};
      }
      appendHeldSummary(
        delta.reasoning as Record<string, unknown>,
        spellingBase === 'reasoning-text' ? 'summary_text' : 'summary',
        held,
      );
    } else {
      const field = spellingBase === 'flat-text'
        ? 'summary_text'
        : spellingBase === 'summary' ? 'summary' : 'reasoning_summary';
      appendHeldSummary(delta, field, held);
    }
    return;
  }
  if (held.channel.kind === 'audioTranscript' || held.channel.kind === 'audioData') {
    const field = held.channel.kind === 'audioTranscript' ? 'transcript' : 'data';
    const variant = held.channel.variant ?? '';
    if (variant.startsWith('part:')) {
      // Variant part:<encoded original type>:<shape>; shape is
      // direct (F2f: direct-field-* when the part's own
      // transcript/data was an array/record), or a nested
      // audio/output_audio/input_audio field in any holder
      // shape (record/string/array, incl. F2f inner
      // transcript/data array/record shapes).
      const [, encodedType, shapeRaw] = variant.split(':');
      const shape = shapeRaw || 'direct';
      const part: Record<string, unknown> = {};
      if (encodedType) {
        try { part.type = decodeURIComponent(encodedType); } catch { part.type = encodedType; }
      }
      if (shape === 'direct') {
        part[field] = held.text;
      } else if (shape.startsWith('direct-field-')) {
        part[field] = reconstructHeldAudioField(
          shape.slice('direct-field-'.length), field, held.text,
        );
      } else {
        const nestedField = ['output_audio', 'input_audio', 'audio'].find(
          (f) => shape === f || shape.startsWith(`${f}-`),
        ) ?? 'audio';
        const innerShape = shape === nestedField
          ? 'record' : shape.slice(nestedField.length + 1);
        part[nestedField] = reconstructHeldAudioShape(innerShape, field, held.text);
      }
      appendHeldContentPart(delta, part);
      return;
    }
    // Holder variant holder:<holder>:<field>:<shape>; flush to
    // delta.<field> in the shape the fragment arrived in
    // (record/string/array, incl. F2f inner transcript/data
    // array/record shapes), preserving a different or unknown
    // shape already present on the finishing event.
    const [, , holderFieldRaw, shapeRaw] = variant.split(':');
    const holderField = holderFieldRaw || 'audio';
    const shape = shapeRaw || 'record';
    const existing = delta[holderField];
    const reconstruct = (): unknown => (
      reconstructHeldAudioShape(shape, field, held.text)
    );
    if (existing === undefined) {
      delta[holderField] = reconstruct();
    } else if (typeof existing === 'string') {
      // A string holder is audio data; a held transcript is a
      // separate surface (accepted isolation), so keep the
      // string as data beside it instead of merging into it.
      if (field === 'data') delta[holderField] = `${existing}${held.text}`;
      else delta[holderField] = { data: existing, transcript: held.text };
    } else if (Array.isArray(existing)) {
      existing.push(shape === 'array-string' || shape === 'string'
        ? held.text
        : { [field]: held.text });
    } else if (isRecord(existing)) {
      if (existing[field] === undefined && shape.startsWith('record-field-')) {
        existing[field] = reconstructHeldAudioField(
          shape.slice('record-field-'.length), field, held.text,
        );
      } else {
        appendHeldStringField(existing, field, held.text);
      }
    } else {
      delta[holderField] = [existing, reconstruct()];
    }
    return;
  }
  const toolCalls = ensureHeldArray(delta, 'tool_calls');
  let toolCall = toolCalls.find(
    (t) => isRecord(t) && t.index === held.channel.toolIndex,
  ) as Record<string, unknown> | undefined;
  if (!toolCall) {
    toolCall = {
      index: held.channel.toolIndex,
      type: 'function',
      function: { name: '', arguments: '' },
    };
    toolCalls.push(toolCall);
  }
  const fn = ensureHeldRecord(toolCall, 'function', 'arguments');
  const field = held.channel.kind === 'toolName' ? 'name' : 'arguments';
  appendHeldStringField(fn, field, held.text);
}

/** SSE scrub transform. Line-buffered (a key split across
 * upstream chunks is caught once its line completes), JSON-aware
 * (data payloads are parsed, so \uXXXX spellings decode before
 * the exact/encoded scrub), and delta-aware: streamed text
 * fields (delta content/reasoning, tool-call name/arguments,
 * reasoning_details text/summary/encrypted data, reasoning
 * summary string or summary_text entries, audio transcript/data,
 * logprobs tokens) hold back any suffix that is a proper prefix
 * of an encoded key spelling until the next delta on that
 * channel proves it innocent or completes it (then it is
 * redacted whole). Held text flushes into the finishing event,
 * or in a synthesised chunk before [DONE] / stream end, so
 * legitimate content is preserved in order. The route relay
 * adds the generic key-material scrub as a second layer. An
 * over-cap line errors the stream instead of buffering
 * unboundedly.
 *
 * F2c audit of the remaining delta/message text fields:
 * annotations (url_citation url/title), citations,
 * search_results, content-part image_url.url, ids / role /
 * type / format, logprobs top_logprobs alternatives, and
 * error.message are delivered as whole objects/strings with
 * replacement or collect semantics — no client concatenates
 * fragments of them across events, so a key split across
 * entries does not reassemble, and the per-event deep scrub
 * above catches a whole key in any one entry. Registering
 * them as held delta channels would instead corrupt innocent
 * replacement-semantics values that end in a key-prefix
 * suffix, so they are deliberately not held.
 *
 * F2d: channel identity is the logical stream, not the wire
 * shape. Summary string/entry/bare shapes unify per detail (and
 * reasoning.summary with reasoning_summary), audio content-part
 * and holder fragments unify, and logprobs unify across
 * choice/delta/message holders including legacy tokens[]; the
 * last-seen shape is kept on the channel so flush reconstructs
 * it (content part, summary entries, flat spelling, legacy
 * tokens) without destroying a different shape already present
 * on the finishing event.
 *
 * F2e: the remaining wire shapes of those streams register on
 * the same channels — holder output_audio/input_audio and
 * holder audio as a string/array, typeless part data,
 * input_audio parts, string/array audio/output_audio part
 * fields (the audio variant encodes the part's original type,
 * empty when typeless), summary as a record { text }, entries
 * with a summary_text field, a direct summary_text field, and
 * summary content parts, and logprobs as a plain string, a
 * direct { token } / { text } object, { text } entries, or a
 * string content/refusal/tokens field. Flush (appendHeld*)
 * never replaces an existing finishing-event value of an
 * unknown shape; it is preserved verbatim beside the held
 * text. Accepted isolation: detail summary vs object/flat/part
 * summary, audio transcript vs audio data, and answer content
 * vs audio transcript remain separate channels (see the
 * channel variant note for why).
 *
 * F2f: appendHeldSummary never overwrites a non-string
 * text/summary_text value (it is wrapped verbatim beside the
 * held text); choice-level content/refusal/tool_calls/
 * function_call register on the same channels as their
 * delta/message spellings; held flush matches a finishing
 * choice by position when it carries no numeric index (no
 * duplicate synthesised choice); an audio record's
 * transcript/data fields and a part's direct transcript/data
 * register in array/record shapes, logprobs
 * content/refusal/tokens register in record form, and
 * refusal/reasoning register in array/record shapes — all on
 * the existing channels, flushing back in the last-seen shape
 * where the variant encodes one.
 *
 * F2g: summary keys (summary / summary_text /
 * reasoning_summary) inside reasoning-spelling values register
 * on the object summary channel — a reasoning record
 * (thinking:{summary}), reasoning array entries
 * (reasoning:[{summary}], reasoning:[{summary_text:[{text}]}],
 * thinking:[{summary}]), one nested reasoning-spelling field
 * inside such a record/entry, itself a record or an array of
 * entries (reasoning:{reasoning:{summary}},
 * reasoning:[{reasoning:[{summary}]}]) — flushing back along
 * the same path, non-string values on the path preserved.
 * Choice identity for held/flush is explicit-index vs
 * position (heldChoiceMatches): held text from an index-less
 * positional choice no longer flushes into, or combines with,
 * an explicit-index choice at a different position.
 *
 * F2h: held matching is two-pass everywhere it can be
 * ambiguous (prior-held combine, appendHeldToSseEvent target
 * search, finishing flush gate): exact identity
 * (explicit-explicit by index, index-less-index-less by
 * position) wins, and the positional fallback (mixed
 * explicitness at the same position) applies only when no
 * exact match exists — including reserving a held fragment
 * for an exact entry later in the same event, and not
 * flushing a fallback held fragment into a finishing choice
 * exact-claimed on the same logical channel.
 *
 * Depth bound / out of scope (deliberate, explicit):
 * inner-shape registration goes ONE level inside the shapes
 * above for audio, logprobs, summary, content, and tool
 * fields; deeper nestings are NOT held channels, plainly:
 * audio transcript:{text:[..]}, transcript:[[..]],
 * transcript:[{transcript:[..]}] (and the data spellings);
 * logprobs content:{token:[..]}, content:[{token:[..]}],
 * content:{content:{token:..}} (and refusal/tokens likewise);
 * summary {text:[..]}, summary:[{text:[..]}],
 * summary:[[{text:..}]]; content {text:[..]},
 * content:[{text:[..]}], content:[[{text:..}]];
 * tool_calls as a record, function_call as an array, a tool
 * `function` as an array or nested record, and
 * function.arguments / function.name as an array or record;
 * a reasoning summary deeper than the F2g bound
 * (reasoning:{reasoning:{reasoning:{summary}}},
 * reasoning:[[{summary}]]); and the earlier structural
 * shapes — `choices` as a record instead of an array,
 * `delta`/`message` as a plain string, the `log_probs`
 * spelling, and `signature` fields. (Reasoning/refusal text
 * leaves are the exception: that walk recurses through arrays
 * and its record fields; only the summary keys on it are
 * bounded as above.) No standard client concatenates
 * fragments across those deeper shapes. The whole-key deep
 * scrub still applies to every event (scrubLaneKeyDeep in
 * processLine, before registration), so a complete key
 * appearing in any one of those shapes in a single event is
 * still redacted; only a key split across events inside
 * those shapes is not reassembled/held. */
function scrubFreeChatSseStream(
  source: ReadableStream<Uint8Array>,
  laneKey: string,
): ReadableStream<Uint8Array> {
  if (!laneKey || laneKey.length < 4) return source;
  const forms = laneKeyScrubForms(laneKey);
  const reader = source.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const held = new Map<string, FreeChatSseHeld>();
  let pending = '';
  let sourceDone = false;
  let endFlushed = false;
  const outQueue: string[] = [];

  const flushHeldLines = (): string[] => {
    const lines: string[] = [];
    for (const entry of held.values()) {
      if (!entry.text) continue;
      const event = JSON.parse(JSON.stringify(entry.template)) as Record<string, unknown>;
      event.choices = [{
        index: entry.channel.choiceIndex, delta: {}, finish_reason: null,
      }];
      appendHeldToSseEvent(event, entry, true);
      lines.push(`data: ${JSON.stringify(event)}`);
    }
    held.clear();
    return lines;
  };

  const processLine = (line: string): string[] => {
    if (!line.startsWith('data:')) return [scrubLaneKeyLiteral(line, laneKey)];
    const payload = line.slice('data:'.length).replace(/^ /, '');
    if (payload.trim() === '[DONE]') return [...flushHeldLines(), line];
    let parsed: unknown;
    try { parsed = JSON.parse(payload) as unknown; } catch {
      return [scrubLaneKeyLiteral(line, laneKey)];
    }
    if (!isRecord(parsed)) return [scrubLaneKeyLiteral(line, laneKey)];
    const changed = { value: false };
    const event = scrubLaneKeyDeep(
      parsed, laneKey, { nodes: 200_000 }, 0, changed,
    ) as Record<string, unknown>;
    const choices = Array.isArray(event.choices) ? event.choices : [];
    // F2g: finishing choices keep (index, position, explicit)
    // so flush matching follows heldChoiceMatches instead of
    // conflating a positional index with an explicit one.
    // F2h: every choice identity is kept (not just finishing
    // ones) so the held-flush gate can tell an exact match
    // that is present but not finishing from a positional
    // fallback that is finishing — the fallback must not
    // flush while the exact choice is still open.
    const finishing: Array<{ index: number; position: number; explicit: boolean }> = [];
    const choiceIdentities: Array<{
      index: number; position: number; explicit: boolean; finishing: boolean;
    }> = [];
    interface ChannelEntry {
      channel: FreeChatSseChannel;
      get: () => string;
      set: (v: string) => void;
    }
    const entries: ChannelEntry[] = [];
    choices.forEach((choiceRaw, position) => {
      if (!isRecord(choiceRaw)) return;
      const choice = choiceRaw;
      const choiceExplicit = typeof choice.index === 'number';
      const choiceIndex = choiceExplicit ? choice.index as number : position;
      const isFinishing = choice.finish_reason !== null
        && choice.finish_reason !== undefined;
      choiceIdentities.push({
        index: choiceIndex, position, explicit: choiceExplicit,
        finishing: isFinishing,
      });
      if (isFinishing) {
        finishing.push({ index: choiceIndex, position, explicit: choiceExplicit });
      }
      const addStringField = (
        holder: Record<string, unknown>,
        field: string,
        kind: FreeChatSseChannelKind,
        toolIndex = 0,
        subIndex?: number,
        variant?: string,
        idSuffix?: string,
      ): void => {
        if (typeof holder[field] !== 'string') return;
        entries.push({
          channel: {
            id: `${String(choiceIndex)}:${kind}:${String(toolIndex)}:`
              + (idSuffix ?? `${subIndex === undefined ? '' : String(subIndex)}:${variant ?? ''}`),
            choiceIndex, choicePosition: position, choiceExplicit,
            kind, toolIndex, subIndex, variant,
          },
          get: () => holder[field] as string,
          set: (v: string) => { holder[field] = v; },
        });
      };
      // F2f: refusal/reasoning text may arrive as an array
      // (bare strings or entry records) or a record
      // ({ text } / { content } / { <field> }) instead of a
      // plain string. Every string leaf under those shapes
      // rides the same channel as the plain-string spelling,
      // so a key split array->string or record->array still
      // combines. `recordFields` bounds which record keys are
      // text surfaces (a reasoning record's summary keys are
      // deliberately not among them — summary is its own
      // channel, registered separately).
      const addTextValue = (
        holder: Record<string, unknown>,
        field: string,
        kind: FreeChatSseChannelKind,
        recordFields: string[],
        toolIndex = 0,
      ): void => {
        const walk = (container: Record<string, unknown>, key: string): void => {
          const value = container[key];
          if (typeof value === 'string') {
            addStringField(container, key, kind, toolIndex);
          } else if (Array.isArray(value)) {
            value.forEach((_entry, entryIndex) => {
              walk(value as unknown as Record<string, unknown>, String(entryIndex));
            });
          } else if (isRecord(value)) {
            for (const recordField of recordFields) {
              if (recordField in value) walk(value, recordField);
            }
          }
        };
        walk(holder, field);
      };
      const REFUSAL_RECORD_FIELDS = ['refusal', 'text', 'content'];
      const REASONING_RECORD_FIELDS = [
        'reasoning_content', 'reasoning', 'thinking', 'thinking_content',
        'text', 'content',
      ];
      // A summary may be a plain string, a record { text } /
      // { summary_text }, or an array of entries (bare strings,
      // { text }, or { summary_text }). One channel per
      // detail/entry index across all shapes and spellings: the
      // string/record shapes are entry 0, so a key split
      // string->entry, record->summary_text field, or
      // reasoning.summary->reasoning_summary still combines;
      // `spelling` only records the last shape for flush
      // reconstruction. Detail summaries stay isolated from
      // object/flat/part summaries (accepted isolation, see the
      // channel variant note).
      const addSummaryField = (
        holder: Record<string, unknown>,
        field: string,
        kind: FreeChatSseChannelKind,
        toolIndex = 0,
        spelling = 'detail',
      ): void => {
        const value = holder[field];
        if (typeof value === 'string') {
          addStringField(
            holder, field, kind, toolIndex, 0, `${spelling}:string`, 'summary:0',
          );
          return;
        }
        if (isRecord(value)) {
          addStringField(
            value, 'text', kind, toolIndex, 0, `${spelling}:record`, 'summary:0',
          );
          addStringField(
            value, 'summary_text', kind, toolIndex, 0,
            `${spelling}:record-summary-text`, 'summary:0',
          );
          return;
        }
        if (!Array.isArray(value)) return;
        value.forEach((entry, entryIndex) => {
          if (isRecord(entry)) {
            addStringField(
              entry, 'text', kind, toolIndex, entryIndex,
              `${spelling}:entry`, `summary:${String(entryIndex)}`,
            );
            addStringField(
              entry, 'summary_text', kind, toolIndex, entryIndex,
              `${spelling}:entry-summary-text`, `summary:${String(entryIndex)}`,
            );
          } else if (typeof entry === 'string') {
            addStringField(
              value as unknown as Record<string, unknown>,
              String(entryIndex), kind, toolIndex, entryIndex,
              `${spelling}:bare`, `summary:${String(entryIndex)}`,
            );
          }
        });
      };
      // F2f: an audio record's transcript/data field may itself
      // be an array (bare strings or entry records) or a record
      // ({ transcript } / { data } / { text } / { content })
      // instead of a plain string. `variantForSuffix` maps the
      // inner shape suffix ('' for a plain string,
      // field-array[-entry[-text|-content]] /
      // field-record[-text|-content] otherwise) to the channel
      // variant, so flush reconstructs that inner shape.
      const addAudioFieldValue = (
        holder: Record<string, unknown>,
        field: string,
        kind: FreeChatSseChannelKind,
        variantForSuffix: (suffix: string) => string,
      ): void => {
        const value = holder[field];
        const aliasSuffix = (alias: string): string => (
          alias === field ? '' : `-${alias}`
        );
        if (typeof value === 'string') {
          addStringField(
            holder, field, kind, 0, undefined, variantForSuffix(''), 'audio',
          );
        } else if (Array.isArray(value)) {
          value.forEach((entry, entryIndex) => {
            if (typeof entry === 'string') {
              addStringField(
                value as unknown as Record<string, unknown>, String(entryIndex),
                kind, 0, undefined, variantForSuffix('field-array'), 'audio',
              );
            } else if (isRecord(entry)) {
              for (const alias of [field, 'text', 'content']) {
                addStringField(
                  entry, alias, kind, 0, undefined,
                  variantForSuffix(`field-array-entry${aliasSuffix(alias)}`),
                  'audio',
                );
              }
            }
          });
        } else if (isRecord(value)) {
          for (const alias of [field, 'text', 'content']) {
            addStringField(
              value, alias, kind, 0, undefined,
              variantForSuffix(`field-record${aliasSuffix(alias)}`), 'audio',
            );
          }
        }
      };
      // Audio fragments in any nested shape: a record
      // { transcript, data }, a plain string (data), or an
      // array of string/record entries — with the record's
      // transcript/data fields themselves in string, array, or
      // record shape (F2f, via addAudioFieldValue).
      // `variantFor` maps the shape token to the channel
      // variant; transcript and data stay separate channels
      // (accepted isolation).
      const addAudioValue = (
        holder: Record<string, unknown>,
        field: string,
        variantFor: (shape: string) => string,
      ): void => {
        const value = holder[field];
        if (typeof value === 'string') {
          addStringField(
            holder, field, 'audioData', 0, undefined, variantFor('string'), 'audio',
          );
        } else if (isRecord(value)) {
          addAudioFieldValue(value, 'transcript', 'audioTranscript', (suffix) => (
            variantFor(suffix ? `record-${suffix}` : 'record')
          ));
          addAudioFieldValue(value, 'data', 'audioData', (suffix) => (
            variantFor(suffix ? `record-${suffix}` : 'record')
          ));
        } else if (Array.isArray(value)) {
          value.forEach((entry, entryIndex) => {
            if (typeof entry === 'string') {
              addStringField(
                value as unknown as Record<string, unknown>, String(entryIndex),
                'audioData', 0, undefined, variantFor('array-string'), 'audio',
              );
            } else if (isRecord(entry)) {
              addAudioFieldValue(entry, 'transcript', 'audioTranscript', (suffix) => (
                variantFor(suffix ? `array-${suffix}` : 'array')
              ));
              addAudioFieldValue(entry, 'data', 'audioData', (suffix) => (
                variantFor(suffix ? `array-${suffix}` : 'array')
              ));
            }
          });
        }
      };
      // Content may arrive as text parts instead of a string;
      // each part's text rides the same channel, in order.
      const addContentField = (holder: Record<string, unknown>): void => {
        addStringField(holder, 'content', 'content');
        if (isRecord(holder.content)) {
          addStringField(holder.content, 'text', 'content');
          return;
        }
        if (!Array.isArray(holder.content)) return;
        holder.content.forEach((partRaw, partIndex) => {
          if (typeof partRaw === 'string') {
            addStringField(
              holder.content as Record<string, unknown>,
              String(partIndex), 'content',
            );
            return;
          }
          if (!isRecord(partRaw)) return;
          const part = partRaw;
          const partType = typeof part.type === 'string' ? part.type : '';
          const encodedType = encodeURIComponent(partType);
          // A summary part: summary/summary_text fields in any
          // summary shape, or a summary-typed part's own
          // text/summary_text, ride the object summary channel;
          // the variant encodes the original part type.
          addSummaryField(
            part, 'summary', 'reasoningObjectSummary', 0, `part@${encodedType}`,
          );
          addSummaryField(
            part, 'summary_text', 'reasoningObjectSummary', 0,
            `part-text@${encodedType}`,
          );
          if (partType.includes('summary')) {
            addStringField(
              part, 'text', 'reasoningObjectSummary', 0, 0,
              `part-entry@${encodedType}:entry`, 'summary:0',
            );
            // summary_text already registered above as a field;
            // do not also ride it as content.
          } else {
            addStringField(part, 'text', 'content');
          }
          // Part refusal in string, array, or record shape (F2f).
          addTextValue(part, 'refusal', 'content', REFUSAL_RECORD_FIELDS);
          // Audio content parts carry transcript/data fragments
          // on the same logical channel as holder audio (a split
          // part->delta still combines); the variant encodes the
          // part's original type (empty when typeless) and shape
          // for flush reconstruction. Direct transcript/data
          // register in string, array, or record shape (F2f
          // part-direct array/record); direct data registers for
          // audio-typed and typeless parts; nested
          // audio/output_audio/input_audio register as a record,
          // a plain string, or an array, whatever the part type.
          const partVariant = (shape: string): string => (
            `part:${encodedType}:${shape}`
          );
          addAudioFieldValue(part, 'transcript', 'audioTranscript', (suffix) => (
            partVariant(suffix ? `direct-${suffix}` : 'direct')
          ));
          if (partType === '' || partType.includes('audio')) {
            addAudioFieldValue(part, 'data', 'audioData', (suffix) => (
              partVariant(suffix ? `direct-${suffix}` : 'direct')
            ));
          }
          for (const nestedField of ['audio', 'output_audio', 'input_audio']) {
            addAudioValue(part, nestedField, (shape) => partVariant(
              shape === 'record' ? nestedField : `${nestedField}-${shape}`,
            ));
          }
        });
      };
      // Every delta-split text channel, not just content/args:
      // a key split across tool-call NAME fragments,
      // reasoning_details text/summary/data, reasoning summary
      // entries, audio transcript/data, or logprobs tokens
      // reassembles client-side exactly like split content.
      const addToolCalls = (holder: Record<string, unknown>): void => {
        if (!Array.isArray(holder.tool_calls)) return;
        holder.tool_calls.forEach((toolCallRaw, toolPosition) => {
          if (!isRecord(toolCallRaw) || !isRecord(toolCallRaw.function)) return;
          const toolIndex = typeof toolCallRaw.index === 'number'
            ? toolCallRaw.index : toolPosition;
          addStringField(toolCallRaw.function, 'name', 'toolName', toolIndex);
          addStringField(toolCallRaw.function, 'arguments', 'toolArgs', toolIndex);
        });
      };
      const addFunctionCall = (holder: Record<string, unknown>): void => {
        if (!isRecord(holder.function_call)) return;
        addStringField(holder.function_call, 'name', 'functionName');
        addStringField(holder.function_call, 'arguments', 'functionArgs');
      };
      const addReasoningDetails = (holder: Record<string, unknown>): void => {
        if (!Array.isArray(holder.reasoning_details)) return;
        holder.reasoning_details.forEach((detailRaw, detailPosition) => {
          if (!isRecord(detailRaw)) return;
          const detailIndex = typeof detailRaw.index === 'number'
            ? detailRaw.index : detailPosition;
          // Detail text in string, array, or record shape (F2f).
          addTextValue(
            detailRaw, 'text', 'reasoningDetail',
            ['text', 'content', 'reasoning'], detailIndex,
          );
          // reasoning.summary details stream summary fragments
          // (string, record, or summary_text entries, under
          // summary or summary_text) per detail index;
          // reasoning.encrypted details stream data fragments
          // the client concatenates to pass back.
          addSummaryField(detailRaw, 'summary', 'reasoningSummary', detailIndex);
          addSummaryField(
            detailRaw, 'summary_text', 'reasoningSummary', detailIndex, 'detail-text',
          );
          addStringField(detailRaw, 'data', 'reasoningDetailData', detailIndex);
        });
      };
      // Summary keys inside reasoning-spelling values (F2g):
      // a reasoning record { summary/summary_text/
      // reasoning_summary: string | record | entries }, array
      // entries (reasoning:[{summary}],
      // reasoning:[{summary_text:[{text}]}], thinking:[{summary}]),
      // and one nested reasoning-spelling field inside such a
      // record/entry, itself a record or an array of entries
      // (reasoning:{reasoning:{summary}},
      // reasoning:[{reasoning:[{summary}]}]) — bounded there;
      // deeper summary nestings are out of scope (see the scrub
      // comment). The text/content spellings ride the reasoning
      // channel via addReasoningStrings' record walk, which
      // deliberately does not walk summary keys. The variant
      // spelling encodes the path (rsum@<segment>@...@<field>)
      // for shape-preserving flush; the direct reasoning record
      // keeps its reasoning/reasoning-text spellings. Plus the
      // flat reasoning_summary / summary_text / summary
      // spellings on the holder itself. All are one logical
      // summary channel (see addSummaryField).
      const addReasoningObject = (holder: Record<string, unknown>): void => {
        const REASONING_FIELDS = [
          'reasoning_content', 'reasoning', 'thinking', 'thinking_content',
        ];
        const addSummaryKeysAt = (
          record: Record<string, unknown>, path: string[],
        ): void => {
          for (const summaryField of ['summary', 'summary_text', 'reasoning_summary']) {
            const spelling = path.length === 1 && path[0] === 'reasoning'
              && summaryField !== 'reasoning_summary'
              ? (summaryField === 'summary_text' ? 'reasoning-text' : 'reasoning')
              : `rsum@${[...path, summaryField].join('@')}`;
            addSummaryField(
              record, summaryField, 'reasoningObjectSummary', 0, spelling,
            );
          }
        };
        function walkReasoningRecord(
          record: Record<string, unknown>, path: string[], nestedUsed: boolean,
        ): void {
          addSummaryKeysAt(record, path);
          if (nestedUsed) return;
          for (const field of REASONING_FIELDS) {
            if (field in record) {
              walkReasoningValue(record[field], [...path, field], true);
            }
          }
        }
        function walkReasoningValue(
          value: unknown, path: string[], nestedUsed: boolean,
        ): void {
          if (Array.isArray(value)) {
            value.forEach((entry, entryIndex) => {
              if (isRecord(entry)) {
                walkReasoningRecord(
                  entry, [...path, String(entryIndex)], nestedUsed,
                );
              }
            });
          } else if (isRecord(value)) {
            walkReasoningRecord(value, path, nestedUsed);
          }
        }
        for (const field of REASONING_FIELDS) {
          if (field in holder) walkReasoningValue(holder[field], [field], false);
        }
        addSummaryField(
          holder, 'reasoning_summary', 'reasoningObjectSummary', 0, 'flat',
        );
        addSummaryField(
          holder, 'summary_text', 'reasoningObjectSummary', 0, 'flat-text',
        );
        addSummaryField(
          holder, 'summary', 'reasoningObjectSummary', 0, 'summary',
        );
      };
      // Holder audio: audio/output_audio/input_audio on the
      // choice/delta/message, each a record { transcript, data },
      // a plain string (data), or an array of entries — the
      // same logical channels as audio content parts.
      const addAudioHolder = (
        holder: Record<string, unknown>, holderName: string,
      ): void => {
        for (const field of ['audio', 'output_audio', 'input_audio']) {
          addAudioValue(holder, field, (shape) => (
            `holder:${holderName}:${field}:${shape}`
          ));
        }
      };
      // Logprobs tokens concatenate into the generated text.
      // Modern content/refusal token objects, legacy tokens[]
      // bare strings (the content channel in legacy spelling),
      // a bare logprobs array, a plain logprobs string, a
      // direct { token } / { text } logprobs object, { text }
      // entries, string content/refusal/tokens fields, and
      // record-form content/refusal/tokens fields ({ token } /
      // { text } / { <field> }; F2f) are
      // one channel per class across choice/delta/message
      // holders; the variant keeps holder+shape for flush.
      // Content and refusal stay isolated. top_logprobs
      // alternatives are per-event replacements, not held
      // (audit note above).
      const addLogprobs = (
        holder: Record<string, unknown>, holderName: string,
      ): void => {
        const register = (
          tokenHolder: Record<string, unknown>, field: string, shape: string,
        ): void => {
          addStringField(
            tokenHolder, field, 'logprobToken', 0, undefined,
            `${holderName}:${shape}`,
            `logprobs:${shape.startsWith('refusal') ? 'refusal' : 'content'}`,
          );
        };
        const registerTokens = (tokens: unknown, shape: string): void => {
          if (typeof tokens === 'string') {
            register(holder.logprobs as Record<string, unknown>, shape, `${shape}-string`);
            return;
          }
          if (isRecord(tokens)) {
            // Record-form field (F2f): content/refusal/tokens as
            // a single record instead of an array/string.
            register(tokens, 'token', `${shape}-record`);
            register(tokens, 'text', `${shape}-record-text`);
            register(tokens, shape, `${shape}-record-field`);
            if (Array.isArray(tokens[shape])) {
              registerTokens(tokens[shape], shape);
            }
            return;
          }
          if (!Array.isArray(tokens)) return;
          tokens.forEach((tokenRaw, tokenIndex) => {
            if (isRecord(tokenRaw)) {
              register(
                tokenRaw, 'token',
                shape === 'tokens' ? 'tokens-object' : shape,
              );
              register(tokenRaw, 'text', `${shape}-text`);
            } else if (typeof tokenRaw === 'string') {
              register(
                tokens as unknown as Record<string, unknown>, String(tokenIndex),
                shape === 'array' ? 'array-bare'
                  : shape === 'tokens' ? 'tokens' : `${shape}-bare`,
              );
            }
          });
        };
        if (typeof holder.logprobs === 'string') {
          register(holder, 'logprobs', 'string');
        } else if (Array.isArray(holder.logprobs)) {
          registerTokens(holder.logprobs, 'array');
        } else if (isRecord(holder.logprobs)) {
          register(holder.logprobs, 'token', 'direct-token');
          register(holder.logprobs, 'text', 'direct-text');
          registerTokens(holder.logprobs.content, 'content');
          registerTokens(holder.logprobs.refusal, 'refusal');
          registerTokens(holder.logprobs.tokens, 'tokens');
        }
      };
      // Reasoning text in string, array, or record shape (F2f)
      // under every spelling; a reasoning record's summary
      // keys are not walked here (see REASONING_RECORD_FIELDS).
      const addReasoningStrings = (holder: Record<string, unknown>): void => {
        addTextValue(holder, 'reasoning_content', 'reasoning', REASONING_RECORD_FIELDS);
        addTextValue(holder, 'reasoning', 'reasoning', REASONING_RECORD_FIELDS);
        addTextValue(holder, 'thinking', 'reasoning', REASONING_RECORD_FIELDS);
        addTextValue(holder, 'thinking_content', 'reasoning', REASONING_RECORD_FIELDS);
      };
      const addRefusal = (holder: Record<string, unknown>): void => {
        addTextValue(holder, 'refusal', 'content', REFUSAL_RECORD_FIELDS);
      };
      if (isRecord(choice.delta)) {
        const delta = choice.delta;
        addContentField(delta);
        addRefusal(delta);
        addReasoningStrings(delta);
        addReasoningObject(delta);
        addToolCalls(delta);
        addFunctionCall(delta);
        addReasoningDetails(delta);
        addAudioHolder(delta, 'delta');
        addLogprobs(delta, 'delta');
      }
      if (isRecord(choice.message)) {
        addContentField(choice.message);
        addRefusal(choice.message);
        addReasoningStrings(choice.message);
        addReasoningObject(choice.message);
        addToolCalls(choice.message);
        addFunctionCall(choice.message);
        addReasoningDetails(choice.message);
        addAudioHolder(choice.message, 'message');
        addLogprobs(choice.message, 'message');
      }
      // F2f: choice-level content/refusal/tool_calls/
      // function_call register on the same channels as their
      // delta/message spellings (flush lands on the canonical
      // delta surface, as message content already did).
      addContentField(choice);
      addRefusal(choice);
      addToolCalls(choice);
      addFunctionCall(choice);
      addReasoningStrings(choice);
      addReasoningObject(choice);
      addReasoningDetails(choice);
      addAudioHolder(choice, 'choice');
      addLogprobs(choice, 'choice');
      addStringField(choice, 'text', 'text');
    });
    // A finishing event may carry several parts on ONE channel
    // (content parts, repeated detail/tool entries): forcing
    // holdLen 0 per entry emits each part verbatim and a key
    // split across the parts reassembles client-side. Only the
    // LAST same-channel entry in the event flushes; earlier
    // parts hold their key-prefix suffix into the next part, so
    // the parts are combined and scrubbed across the boundary.
    // F2g: channel identity includes choice identity — the
    // logical channel (id past the choice index) plus explicit
    // index or position — so an index-less positional choice
    // and an explicit choice at a different position are
    // distinct channels even when the numbers coincide, while
    // explicit/index-less spellings at the same position, and
    // explicit indices that move position, still combine
    // (prior lookup matches by heldChoiceMatches and reuses
    // the prior held key when the spelling changes).
    const logicalChannel = (channel: FreeChatSseChannel): string => (
      channel.id.slice(channel.id.indexOf(':') + 1)
    );
    const channelKey = (channel: FreeChatSseChannel): string => {
      const identity = channel.choiceExplicit
        ? `idx:${String(channel.choiceIndex)}`
        : `pos:${String(channel.choicePosition ?? channel.choiceIndex)}`;
      return `${identity}:${logicalChannel(channel)}`;
    };
    const lastEntryForChannel = new Map<string, number>();
    entries.forEach((entry, entryIndex) => {
      lastEntryForChannel.set(channelKey(entry.channel), entryIndex);
    });
    entries.forEach((entry, entryIndex) => {
      // F2h two-pass prior lookup: an exact-identity held
      // fragment on this logical channel combines first; a
      // positional-fallback held fragment combines only when
      // no exact held fragment exists AND no other entry in
      // this event exact-matches that fallback fragment (the
      // fragment is reserved for its exact entry, even when
      // the fallback entry is processed first).
      const entryPosition = entry.channel.choicePosition
        ?? entry.channel.choiceIndex;
      const entryExplicit = entry.channel.choiceExplicit ?? true;
      const sameLogicalHeld = [...held].filter(([, candidate]) => (
        logicalChannel(candidate.channel) === logicalChannel(entry.channel)
      ));
      let priorEntry = sameLogicalHeld.find(([, candidate]) => (
        heldChoiceExact(
          candidate.channel, entry.channel.choiceIndex,
          entryPosition, entryExplicit,
        )
      ));
      if (!priorEntry) {
        const fallbackEntry = sameLogicalHeld.find(([, candidate]) => (
          heldChoiceMatches(
            candidate.channel, entry.channel.choiceIndex,
            entryPosition, entryExplicit,
          )
        ));
        const reservedForExactEntry = fallbackEntry !== undefined
          && entries.some((other, otherIndex) => (
            otherIndex !== entryIndex
            && logicalChannel(other.channel) === logicalChannel(entry.channel)
            && heldChoiceExact(
              fallbackEntry[1].channel, other.channel.choiceIndex,
              other.channel.choicePosition ?? other.channel.choiceIndex,
              other.channel.choiceExplicit ?? true,
            )
          ));
        if (fallbackEntry && !reservedForExactEntry) priorEntry = fallbackEntry;
      }
      const priorKey = priorEntry?.[0];
      const prior = priorEntry?.[1];
      const combined = `${prior?.text ?? ''}${entry.get()}`;
      const scrubbed = scrubLaneKeyLiteral(combined, laneKey);
      // F2h: exact finishing identity first, positional
      // fallback only when no exact finishing choice exists.
      const flushHere = (finishing.some((choice) => heldChoiceExact(
        entry.channel, choice.index, choice.position, choice.explicit,
      )) || finishing.some((choice) => heldChoiceMatches(
        entry.channel, choice.index, choice.position, choice.explicit,
      ))) && lastEntryForChannel.get(channelKey(entry.channel)) === entryIndex;
      const holdLen = flushHere
        ? 0
        : laneKeyHoldSuffixLength(scrubbed, forms);
      const emit = scrubbed.slice(0, scrubbed.length - holdLen);
      if (emit !== entry.get()) changed.value = true;
      entry.set(emit);
      if (holdLen > 0) {
        held.set(priorKey ?? channelKey(entry.channel), {
          text: scrubbed.slice(scrubbed.length - holdLen),
          channel: entry.channel,
          template: event,
        });
      } else if (priorKey !== undefined) {
        held.delete(priorKey);
      }
    });
    // A finishing choice flushes held text from channels this
    // event did not carry (e.g. content held, finish delta
    // empty) — only into a choice matching its identity (F2g);
    // otherwise the held text stays for its own finishing
    // event or the synthesised flush before [DONE].
    // F2h two-pass gate, aligned with appendHeldToSseEvent's
    // target search: the target is the exact-identity choice
    // when one is present in the event, else the positional
    // fallback; held text flushes only when THAT target is
    // finishing (a finishing fallback must not flush held
    // text while its exact choice is present but still open,
    // nor prematurely into the open exact choice). A fallback
    // target exact-claimed on the same logical channel by
    // another held fragment or by an entry in this event is a
    // different choice from the fallback held fragment, so
    // that fragment stays held for its own flush instead of
    // also appending to the exact choice.
    const heldSnapshot = [...held];
    for (const [id, entry] of heldSnapshot) {
      const exactTarget = choiceIdentities.find((choice) => heldChoiceExact(
        entry.channel, choice.index, choice.position, choice.explicit,
      ));
      const target = exactTarget ?? choiceIdentities.find((choice) => (
        heldChoiceMatches(
          entry.channel, choice.index, choice.position, choice.explicit,
        )
      ));
      if (!target?.finishing) continue;
      if (!exactTarget) {
        const claimedExactly = heldSnapshot.some(([otherId, other]) => (
          otherId !== id
          && logicalChannel(other.channel) === logicalChannel(entry.channel)
          && heldChoiceExact(
            other.channel, target.index, target.position, target.explicit,
          )
        )) || entries.some((other) => (
          logicalChannel(other.channel) === logicalChannel(entry.channel)
          && heldChoiceExact(
            other.channel, target.index, target.position, target.explicit,
          )
        ));
        if (claimedExactly) continue;
      }
      appendHeldToSseEvent(event, entry);
      held.delete(id);
      changed.value = true;
    }
    return [changed.value ? `data: ${JSON.stringify(event)}` : line];
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        const queued = outQueue.shift();
        if (queued !== undefined) {
          controller.enqueue(encoder.encode(`${queued}\n`));
          return;
        }
        const newline = pending.indexOf('\n');
        if (newline !== -1) {
          const line = pending.slice(0, newline).replace(/\r$/, '');
          pending = pending.slice(newline + 1);
          outQueue.push(...processLine(line));
          continue;
        }
        if (pending.length > FREE_CHAT_SSE_LINE_CAP) {
          await reader.cancel().catch(() => {});
          controller.error(new Error('upstream SSE line too large'));
          return;
        }
        if (sourceDone) {
          if (pending) {
            const line = pending.replace(/\r$/, '');
            pending = '';
            outQueue.push(...processLine(line));
            continue;
          }
          if (!endFlushed) {
            endFlushed = true;
            outQueue.push(...flushHeldLines());
            continue;
          }
          controller.close();
          return;
        }
        const next = await reader.read();
        if (next.done) {
          sourceDone = true;
          pending += decoder.decode();
        } else {
          pending += decoder.decode(next.value, { stream: true });
        }
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => {});
    },
  });
}
function freeChatChoice(body: unknown): Record<string, unknown> | null {
  if (!isRecord(body) || !Array.isArray(body.choices) || body.choices.length === 0) return null;
  const choice: unknown = body.choices[0];
  return isRecord(choice) ? choice : null;
}

function freeChatChoiceHasOutput(choice: Record<string, unknown>): boolean {
  const message = isRecord(choice.message) ? choice.message : null;
  if (!message) return false;
  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) return true;
  return contentToText(message.content).trim().length > 0;
}

function freeChatUsageTokens(body: Record<string, unknown>): number | undefined {
  const usage = isRecord(body.usage) ? body.usage : null;
  const total = usage?.total_tokens;
  return typeof total === 'number' && Number.isFinite(total) && total > 0
    ? Math.min(20_000_000, Math.floor(total)) : undefined;
}

/** One OpenAI-compatible completion over the free lanes, with
 * native tool forwarding and SSE passthrough. Throws
 * FreeChatCompletionError on exhaustion (429 when every attempt
 * was rate-limited, 400 when every lane rejected the payload
 * shape, 503 when the tier is closed/parked, else 502). */
export async function freeProviderChatCompletion(
  input: FreeChatCompletionInput,
  opts: {
    env?: EnvLike;
    fetchFn?: FetchFn;
    nowMs?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<FreeChatCompletionResult> {
  const env = opts.env ?? process.env;
  const fetchFn = opts.fetchFn ?? fetch;
  const stream = input.stream === true;
  const withTools = Array.isArray(input.tools) && input.tools.length > 0 && input.toolChoice !== 'none';
  const timeoutMs = Math.min(
    Math.max(opts.timeoutMs ?? (stream ? 600_000 : 180_000), 1), 600_000,
  );
  const deadlineMs = Date.now() + timeoutMs;
  // Throws 400 on an unregistered model shape before any lane work.
  const lanes = freeChatCompletionLaneOrder(input.requestedModel, env, opts.nowMs ?? Date.now(), {
    withTools,
    privileged: input.privileged === true,
  });
  const attemptStatuses: number[] = [];
  let attempts = 0;
  let lastRetryAfterSeconds: number | undefined;

  const abortedError = (): FreeChatCompletionError => new FreeChatCompletionError(
    'Client disconnected.', 'client_aborted', 499,
  );

  for (const p of lanes) {
    if (opts.signal?.aborted) throw abortedError();
    if (Date.now() >= deadlineMs || attempts >= FREE_CHAT_MAX_ATTEMPTS) break;
    if (isFreeProviderCircuitOpen(p, env)) continue;
    const laneConcurrency = p.limits.concurrency ?? 2;
    if ((laneInFlight.get(p.id) ?? 0) >= laneConcurrency) continue;
    // Reserve synchronously before any await (walker parity).
    laneInFlight.set(p.id, (laneInFlight.get(p.id) ?? 0) + 1);
    let slotTransferred = false;
    try {
      const models = (await resolveFreeProviderModels(p, {
        env, fetchFn, nowMs: opts.nowMs, deadlineMs, signal: opts.signal,
      }))
        .filter((m) => !withTools || m.toolCalling === 'native')
        .sort((a, b) => freeChatModelRank(a, withTools) - freeChatModelRank(b, withTools))
        .slice(0, FREE_CHAT_MODELS_PER_LANE);
      for (const model of models) {
        if (opts.signal?.aborted) throw abortedError();
        if (Date.now() >= deadlineMs || attempts >= FREE_CHAT_MAX_ATTEMPTS) break;
        if (isFreeProviderCircuitOpen(p, env)) break;
        const floor = model.maxTokensFloor ?? 0;
        const cap = model.maxTokensCap
          ?? (p.freeKind === 'starter' ? 4096 : 32_768);
        let maxTokens = Math.min(cap, Math.max(floor, Math.floor(input.maxTokens ?? 4096), 1));
        for (let emptyRetry = 0; emptyRetry < 2; emptyRetry += 1) {
          if (opts.signal?.aborted) throw abortedError();
          if (Date.now() >= deadlineMs || attempts >= FREE_CHAT_MAX_ATTEMPTS) break;
          if (attempts > 0 && isFreeProviderCircuitOpen(p, env)) break;
          attempts += 1;
          const attemptStartedAtMs = Date.now();
          const payload: Record<string, unknown> = {
            model: model.id,
            messages: input.messages,
            stream,
            max_tokens: maxTokens,
          };
          if (withTools) {
            payload.tools = input.tools;
            if (input.toolChoice !== undefined) payload.tool_choice = input.toolChoice;
            if (input.parallelToolCalls !== undefined) payload.parallel_tool_calls = input.parallelToolCalls;
          }
          if (input.temperature !== undefined) payload.temperature = input.temperature;
          if (input.topP !== undefined) payload.top_p = input.topP;
          if (input.reasoningEffort !== undefined) payload.reasoning_effort = input.reasoningEffort;
          if (stream && input.streamOptions !== undefined) payload.stream_options = input.streamOptions;
          for (const param of p.stripParams ?? []) delete payload[param];

          // Per-attempt deadline linked to the caller + overall
          // deadline; cleared once stream headers arrive so a
          // long stream is bounded only by the overall deadline.
          const attemptAbort = new AbortController();
          const onCallerAbort = (): void => { attemptAbort.abort(); };
          if (opts.signal) {
            if (opts.signal.aborted) attemptAbort.abort();
            else opts.signal.addEventListener('abort', onCallerAbort, { once: true });
          }
          const attemptTimer = setTimeout(
            () => { attemptAbort.abort(); },
            Math.max(1, Math.min(FREE_CHAT_ATTEMPT_TIMEOUT_MS, deadlineMs - Date.now())),
          );
          attemptTimer.unref();
          let res: Response;
          try {
            res = await fetchFn(freeProviderChatCompletionsUrl(p, env), {
              method: 'POST',
              redirect: 'error', // Audit5: lane Bearer credential must never ride a redirect
              headers: laneHeaders(p, env),
              body: JSON.stringify(payload),
              signal: attemptAbort.signal,
            });
          } catch {
            clearTimeout(attemptTimer);
            opts.signal?.removeEventListener('abort', onCallerAbort);
            if (opts.signal?.aborted) throw abortedError();
            attemptStatuses.push(0);
            noteFreeProviderFailure(p.id, { model: model.id }, env);
            break; // next model/lane; no detail leaks
          }
          if (!res.ok) {
            clearTimeout(attemptTimer);
            opts.signal?.removeEventListener('abort', onCallerAbort);
            attemptStatuses.push(res.status);
            const retryAfterSeconds = parseRetryAfterSeconds(res.headers.get('retry-after'));
            if (retryAfterSeconds !== undefined) lastRetryAfterSeconds = retryAfterSeconds;
            await cancelResponseBody(res); // cancel, never drain
            noteFreeProviderFailure(p.id, { status: res.status, retryAfterSeconds, model: model.id }, env);
            break;
          }
          if (stream) {
            const contentType = (res.headers.get('content-type') || '').toLowerCase();
            if (contentType.includes('application/json')) {
              // Upstream ignored stream:true and answered JSON —
              // synthesise one SSE chunk so the client contract
              // holds instead of failing over a good answer.
              const data: unknown = await readCappedJson(res, FREE_CHAT_RESPONSE_CAP_BYTES)
                .catch(() => null);
              clearTimeout(attemptTimer);
              opts.signal?.removeEventListener('abort', onCallerAbort);
              const choice = freeChatChoice(data);
              if (!choice || !freeChatChoiceHasOutput(choice) || !isRecord(data)) {
                attemptStatuses.push(502);
                noteFreeProviderFailure(p.id, { status: 502, model: model.id }, env);
                break;
              }
              noteFreeProviderSuccess(p.id, attemptStartedAtMs, model.id);
              const body = scrubFreeChatBody(data, laneKeyToScrub(p, env));
              const safeChoice = freeChatChoice(body) ?? choice;
              const message = isRecord(safeChoice.message) ? safeChoice.message : {};
              const chunk = {
                id: typeof body.id === 'string' ? body.id : `chatcmpl-free-${p.id}`,
                object: 'chat.completion.chunk',
                created: typeof body.created === 'number' ? body.created : Math.floor(Date.now() / 1000),
                model: scrubbedModelId(typeof body.model === 'string' ? body.model : model.id, p, env),
                choices: [{
                  index: 0,
                  delta: {
                    role: 'assistant',
                    ...(typeof message.content === 'string' ? { content: message.content } : {}),
                    ...(Array.isArray(message.tool_calls) ? { tool_calls: message.tool_calls } : {}),
                  },
                  finish_reason: typeof safeChoice.finish_reason === 'string' ? safeChoice.finish_reason : 'stop',
                }],
                ...(isRecord(body.usage) ? { usage: body.usage } : {}),
              };
              const sse = `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`;
              return {
                kind: 'stream',
                response: new Response(sse, {
                  status: 200,
                  headers: { 'Content-Type': 'text/event-stream' },
                }),
                providerId: p.id,
                providerLabel: p.label,
                model: scrubbedModelId(model.id, p, env),
                trainOnPrompts: p.terms.trainOnPrompts === true,
                cautionLane: p.cautionLabel === true,
                settle: () => { /* already settled; no slot held */ },
              };
            }
            // SSE passthrough: peek the first chunk so an empty
            // stream fails over instead of committing the client
            // to a dead lane. The per-attempt timer stays armed
            // during the peek (headers alone are not progress);
            // after the first chunk only the overall deadline +
            // caller abort bound the body.
            const reader = res.body?.getReader();
            if (!reader) {
              clearTimeout(attemptTimer);
              opts.signal?.removeEventListener('abort', onCallerAbort);
              attemptStatuses.push(502);
              noteFreeProviderFailure(p.id, { status: 502, model: model.id }, env);
              break;
            }
            // Peek until the first full line (bounded) so an
            // empty stream, an SSE error event, or a non-SSE
            // error page fails over instead of committing the
            // client to a dead lane.
            const peekChunks: Uint8Array[] = [];
            let peekText = '';
            let peekDone = false;
            try {
              const decoder = new TextDecoder();
              while (!peekText.includes('\n') && peekText.length < 8192) {
                const part = await reader.read();
                if (part.done) { peekDone = true; break; }
                if (part.value && part.value.byteLength > 0) {
                  peekChunks.push(part.value);
                  peekText += decoder.decode(part.value, { stream: true });
                }
              }
            } catch {
              clearTimeout(attemptTimer);
              opts.signal?.removeEventListener('abort', onCallerAbort);
              if (opts.signal?.aborted) throw abortedError();
              attemptStatuses.push(0);
              noteFreeProviderFailure(p.id, { model: model.id }, env);
              break;
            }
            const peekHead = peekText.trimStart();
            const peekIsSse = peekHead.startsWith('data:') || peekHead.startsWith(':')
              || peekHead.startsWith('event:') || peekHead.startsWith('id:')
              || peekHead.startsWith('retry:');
            const peekIsError = /"error"\s*:/.test(peekText) && !peekText.includes('"choices"');
            if (peekChunks.length === 0 || (peekDone && !peekText.trim())
              || !peekIsSse || peekIsError) {
              clearTimeout(attemptTimer);
              opts.signal?.removeEventListener('abort', onCallerAbort);
              await reader.cancel().catch(() => {});
              attemptStatuses.push(502);
              noteFreeProviderFailure(p.id, { status: 502, model: model.id }, env);
              break;
            }
            clearTimeout(attemptTimer);
            const deadlineTimer = setTimeout(
              () => { attemptAbort.abort(); },
              Math.max(1, deadlineMs - Date.now()),
            );
            deadlineTimer.unref();
            let peekIndex = 0;
            const bodyStream = new ReadableStream<Uint8Array>({
              async pull(controller) {
                if (peekIndex < peekChunks.length) {
                  controller.enqueue(peekChunks[peekIndex]);
                  peekIndex += 1;
                  return;
                }
                const next = await reader.read();
                if (next.done) controller.close();
                else controller.enqueue(next.value);
              },
              async cancel(reason) {
                await reader.cancel(reason).catch(() => {});
              },
            });
            slotTransferred = true;
            let settled = false;
            return {
              kind: 'stream',
              response: new Response(
                scrubFreeChatSseStream(bodyStream, laneKeyToScrub(p, env)),
                {
                  status: 200,
                  headers: { 'Content-Type': 'text/event-stream' },
                },
              ),
              providerId: p.id,
              providerLabel: p.label,
              model: scrubbedModelId(model.id, p, env),
              trainOnPrompts: p.terms.trainOnPrompts === true,
              cautionLane: p.cautionLabel === true,
              settle: (outcome) => {
                if (settled) return;
                settled = true;
                clearTimeout(deadlineTimer);
                opts.signal?.removeEventListener('abort', onCallerAbort);
                laneInFlight.set(p.id, Math.max(0, (laneInFlight.get(p.id) ?? 1) - 1));
                if (outcome === 'success') {
                  noteFreeProviderSuccess(p.id, attemptStartedAtMs, model.id);
                } else if (outcome === 'failure') {
                  noteFreeProviderFailure(p.id, { status: 502, model: model.id }, env);
                } else {
                  // Client cancelled: count pacing, never park
                  // a healthy lane for a disconnect.
                  noteFreeProviderAttempt(p.id);
                }
              },
            };
          }
          // Non-stream: body read stays under the attempt timer.
          const data: unknown = await readCappedJson(res, FREE_CHAT_RESPONSE_CAP_BYTES)
            .catch(() => null);
          clearTimeout(attemptTimer);
          opts.signal?.removeEventListener('abort', onCallerAbort);
          if (opts.signal?.aborted) throw abortedError();
          const choice = freeChatChoice(data);
          if (!choice || !isRecord(data)) {
            attemptStatuses.push(502);
            noteFreeProviderFailure(p.id, { status: 502, model: model.id }, env);
            break;
          }
          if (!freeChatChoiceHasOutput(choice)) {
            // Reasoning models can burn the whole budget thinking
            // (finish_reason=length, empty content): one retry at
            // a bigger budget on the same model, walker parity.
            const bigger = Math.min(cap, Math.max(maxTokens * 2, 16_000));
            if (choice.finish_reason === 'length' && bigger > maxTokens && emptyRetry === 0) {
              maxTokens = bigger;
              continue;
            }
            attemptStatuses.push(502);
            noteFreeProviderFailure(p.id, { status: 502, model: model.id }, env);
            break;
          }
          noteFreeProviderSuccess(p.id, attemptStartedAtMs, model.id);
          const body = scrubFreeChatBody(data, laneKeyToScrub(p, env));
          if (typeof body.id !== 'string' || !body.id) body.id = `chatcmpl-free-${p.id}-${String(Date.now())}`;
          if (typeof body.object !== 'string' || !body.object) body.object = 'chat.completion';
          if (typeof body.created !== 'number') body.created = Math.floor(Date.now() / 1000);
          body.model = scrubbedModelId(
            typeof body.model === 'string' && body.model ? body.model : model.id, p, env,
          );
          const usageTokens = freeChatUsageTokens(body);
          return {
            kind: 'json',
            body,
            providerId: p.id,
            providerLabel: p.label,
            model: scrubbedModelId(model.id, p, env),
            trainOnPrompts: p.terms.trainOnPrompts === true,
            cautionLane: p.cautionLabel === true,
            ...(usageTokens !== undefined ? { usageTokens } : {}),
          };
        }
      }
    } finally {
      if (!slotTransferred) {
        laneInFlight.set(p.id, Math.max(0, (laneInFlight.get(p.id) ?? 1) - 1));
      }
    }
  }

  if (opts.signal?.aborted) throw abortedError();
  const retryAfterSeconds = freeProviderRetryAfterSeconds() ?? lastRetryAfterSeconds;
  if (attemptStatuses.length > 0 && attemptStatuses.every((s) => s === 429)) {
    throw new FreeChatCompletionError(
      'Free lanes are rate-limited right now — please retry shortly.',
      'rate_limit_exceeded', 429, retryAfterSeconds ?? 60,
    );
  }
  if (attemptStatuses.length > 0
    && attemptStatuses.every((s) => s === 400 || s === 404 || s === 422)) {
    throw new FreeChatCompletionError(
      'Every free lane rejected this request shape — check messages/tools/tool_choice.',
      'upstream_bad_request', 400,
    );
  }
  if (lanes.length === 0 || attemptStatuses.length === 0) {
    // Privileged auto with only train/caution lanes configured:
    // distinct code so the caller can ask for an explicit pin
    // instead of reading a generic outage.
    if (input.privileged === true && lanes.length === 0
      && !freeChatPreferredLaneId(input.requestedModel)
      && configuredFreeProviders(env, opts.nowMs ?? Date.now())
        .some((p) => p.id !== 'morph' && isFreeTrainOrCautionLane(p))) {
      throw new FreeChatCompletionError(
        'Only train/caution free lanes are configured; pin one explicitly (free:<laneId>) to use it.',
        FREE_TRAIN_ONLY_PRIVILEGED_CODE, 503, retryAfterSeconds ?? 120,
      );
    }
    // Kill switch / nothing configured / every lane parked or full.
    throw new FreeChatCompletionError(
      FREE_TIER_UNAVAILABLE_MESSAGE_BN,
      FREE_TIER_UNAVAILABLE_CODE, 503, retryAfterSeconds ?? 120,
    );
  }
  throw new FreeChatCompletionError(
    'Free lanes could not complete this request right now — please retry shortly.',
    'upstream_error', 502, retryAfterSeconds,
  );
}

/** Boot-time registry validation (B11-L2): log problems once;
 * offending lanes are disabled via kill-switch semantics by caller
 * checking the returned list. Returns problems. */
let registryValidated = false;
export function validateFreeProviderRegistryAtBoot(): string[] {
  if (registryValidated) return [];
  registryValidated = true;
  const problems = validateFreeProviderRegistry();
  for (const problem of problems) {
    console.error(`[freeProviders] registry problem: ${problem}`);
    // C11-L2: offending lanes are disabled, not just logged.
    const laneId = problem.split(':')[0];
    if (freeProviderById(laneId)) registryDisabledLanes.add(laneId);
  }
  return problems;
}

/** Test-only: drop breaker + discovery state. */
export function resetFreeProvidersForTests(): void {
  laneBreakers.clear();
  laneAttemptTimes.clear();
  laneFailureCounts.clear();
  laneInFlight.clear();
  discoveryCache.clear();
  discoveryInFlight.clear();
  modelBreakers.clear();
  laneReprobeCounts.clear();
  discoveryYielded.clear();
  diagnoseCache = null;
  diagnoseInFlight = null;
  registryDisabledLanes.clear();
  registryValidated = false;
}
