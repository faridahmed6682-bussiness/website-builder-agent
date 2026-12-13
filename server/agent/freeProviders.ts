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
  FREE_TIER_UNAVAILABLE_MESSAGE_BN,
  freeAiBaseUrl,
  isFreeAiConfigured,
  isFreeAiKeyId,
} from './freeAi.ts';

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
    reset: 'daily' | 'hourly' | 'rolling-5h' | 'monthly' | 'none' | 'unknown';
    note?: string;
  };
  /** Promo/beta end (ISO date); past = lane auto-disabled. */
  expiresAt?: string;
  terms: { serveVisitors: FreeServeVisitors; trainOnPrompts?: boolean; note: string };
  /** Lower = tried first in the coding loop. */
  priority: number;
  /** Casual-chat order when it differs (Kilo trains on prompts,
   * so chat prefers the keyless fallback lanes ahead of it). */
  chatPriority?: number;
  /** Payload params this upstream rejects; stripped before send. */
  stripParams?: readonly string[];
  /** GET {baseUrl}/models at runtime (rotating free lineups). */
  discoverModels?: boolean;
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
      { id: 'glm-4.7-flash', task: 'coding', toolCalling: 'native' },
      { id: 'glm-4.5-flash', task: 'cheap', toolCalling: 'native' },
    ],
    freeKind: 'recurring',
    limits: { concurrency: 2, reset: 'none', note: 'GLM Flash models permanent $0; unpublished concurrency throttling (429 under load)' },
    terms: { serveVisitors: 'allowed', note: 'Terms cover end-user/API services; competing-model ban only' },
    priority: 10,
    stripParams: ['reasoning_effort'],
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
      ...FREEAI_CODING_CHAIN.map((id): FreeModel => ({ id, task: 'coding', toolCalling: 'native', maxTokensFloor: 8000 })),
      ...FREEAI_CHEAP_CHAIN.map((id): FreeModel => ({ id, task: 'cheap', toolCalling: 'native', maxTokensFloor: 8000 })),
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
      { id: 'agnes-2.5-flash', task: 'coding', toolCalling: 'native', contextTokens: 256_000 },
      { id: 'agnes-2.0-flash', task: 'cheap', toolCalling: 'native', contextTokens: 256_000 },
    ],
    freeKind: 'promo-model',
    limits: { rpm: 10, reset: 'none', note: 'Flash models zero-priced (promotional, end subject to announcement); ~10-20 effective RPM' },
    terms: { serveVisitors: 'caution', trainOnPrompts: true, note: 'Inputs may improve models unless account training opt-out is set — operator must opt out; no production ban found' },
    priority: 30,
    stripParams: ['reasoning_effort'],
    rpmLimit: 10,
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
    // Native-tool models only in the coding loop (tool support is
    // model-dependent on Workers AI; argument shape varies by
    // family, so this lane sits behind the proven lanes).
    models: [
      { id: '@cf/qwen/qwen2.5-coder-32b-instruct', task: 'coding', toolCalling: 'native' },
      { id: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', task: 'cheap', toolCalling: 'native' },
    ],
    freeKind: 'recurring',
    limits: { rpm: 20, reset: 'daily', note: '10,000 Neurons/day shared across models, reset 00:00 UTC, hard stop on Free (no surprise bill)' },
    terms: { serveVisitors: 'allowed', note: 'Normal developer platform; inputs/outputs not used to train per summaries' },
    priority: 50,
    stripParams: ['reasoning_effort', 'stream_options'],
    rpmLimit: 20,
  },
  {
    id: 'kilo',
    label: 'Kilo Gateway',
    baseUrl: 'https://ai-gateway.kilo.ai/api/v1',
    envKeyName: null,
    auth: 'any-string',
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
    priority: 60,
    chatPriority: 85, // chat: behind UncloseAI/Pollinations, ahead of the Horde queue
    stripParams: ['reasoning_effort'],
    discoverModels: true,
    rpmLimit: 3,
  },
  {
    id: 'uncloseai',
    label: 'UncloseAI',
    baseUrl: 'https://hermes.ai.unturf.com/v1',
    envKeyName: null,
    auth: 'any-string',
    // One volunteered GPU, rotating model: discover, never hardcode.
    models: [],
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
]);

export const FREE_PROVIDER_IDS: readonly string[] = FREE_PROVIDERS.map((p) => p.id);

/** Fallback/chat-only lanes: fenced from the coding loop. */
export const FREE_FALLBACK_PROVIDER_IDS: ReadonlySet<string> = new Set([
  'uncloseai', 'pollinations', 'aihorde',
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
  for (const p of providers) {
    if (!/^[a-z][a-z0-9]*$/.test(p.id)) problems.push(`${p.id}: id must be lowercase alphanumeric`);
    if (ids.has(p.id)) problems.push(`${p.id}: duplicate id`);
    ids.add(p.id);
    if (priorities.has(p.priority)) problems.push(`${p.id}: duplicate priority ${String(p.priority)}`);
    priorities.add(p.priority);
    if (!(p.priority > 0)) problems.push(`${p.id}: priority must be positive`);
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
  return (env[name] || '').trim().replace(/^["']|["']$/g, '');
}

function flagOff(raw: string | undefined): boolean {
  const v = (raw || '').trim().toLowerCase();
  return v === '0' || v === 'false' || v === 'off' || v === 'no';
}

function flagOn(raw: string | undefined): boolean {
  const v = (raw || '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on' || v === 'yes';
}

/** Per-lane kill switch: FREE_PROVIDER_<ID>_ENABLED=false parks
 * one lane without touching the rest. Absent = registry default. */
export function isFreeProviderLaneEnabled(p: FreeProvider, env: EnvLike = process.env): boolean {
  const raw = env[`FREE_PROVIDER_${p.id.toUpperCase()}_ENABLED`];
  if (flagOff(raw)) return false;
  if (flagOn(raw)) return true;
  return true;
}

/** Configured = enabled, unexpired, terms not blocked, and every
 * required env value present. Keyless lanes need no env — they
 * are on unless killed (FREE_TIER_ENABLED / per-lane switch). */
export function isFreeProviderLaneConfigured(
  p: FreeProvider,
  env: EnvLike = process.env,
  nowMs: number = Date.now(),
): boolean {
  if (!isFreeProviderLaneEnabled(p, env)) return false;
  if (p.terms.serveVisitors === 'blocked') return false;
  if (p.expiresAt !== undefined && Date.parse(p.expiresAt) <= nowMs) return false;
  if (p.id === 'freeai') return isFreeAiConfigured(env);
  if (p.envKeyName !== null && envValue(env, p.envKeyName).length === 0) return false;
  for (const extra of p.extraEnvNames ?? []) {
    const value = envValue(env, extra);
    if (!value) return false;
    // Account-id-shaped values land in a URL path: charset-gate
    // them so a malformed env value can never reshape the host.
    if (!/^[A-Za-z0-9_-]{4,128}$/.test(value)) return false;
  }
  return true;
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
  /** Hash of the env value that was rejected 401/403. The lane
   * stays off until the operator changes that value. Never the
   * value itself. */
  disabledFingerprint?: string;
}

const laneBreakers = new Map<string, LaneBreaker>();

function fingerprint(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 16);
}

export function isFreeProviderCircuitOpen(
  p: FreeProvider,
  env: EnvLike = process.env,
  nowMs: number = Date.now(),
): boolean {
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
  input: { status?: number; retryAfterSeconds?: number },
  env: EnvLike = process.env,
  nowMs: number = Date.now(),
): void {
  const p = freeProviderById(providerId);
  if (!p) return;
  const status = input.status;
  if (status === 401 || status === 403) {
    const value = p.envKeyName ? envValue(env, p.envKeyName) : '';
    if (value) {
      laneBreakers.set(p.id, { untilMs: 0, disabledFingerprint: fingerprint(value) });
    } else {
      // Keyless lane closed/refusing (e.g. UncloseAI beta closed):
      // park it, other lanes carry the tier.
      laneBreakers.set(p.id, { untilMs: nowMs + 15 * 60_000 });
    }
    return;
  }
  if (status === 429) {
    const retrySec = input.retryAfterSeconds && input.retryAfterSeconds > 0
      ? input.retryAfterSeconds
      : 300;
    const parkSec = Math.min(Math.max(retrySec, 300), 3600); // 5m floor (R04 breaker shape)
    const existing = laneBreakers.get(p.id);
    laneBreakers.set(p.id, { untilMs: Math.max(existing?.untilMs ?? 0, nowMs + parkSec * 1000) });
    return;
  }
  if (status === 402) {
    // Paid wall / daily free allowance spent: park an hour, never
    // retry within the turn (batch6 design).
    laneBreakers.set(p.id, { untilMs: nowMs + 60 * 60_000 });
    return;
  }
  // 5xx / network: brief park so a dead lane is not re-probed by
  // every visitor turn, without hiding a recovering lane for long.
  const existing = laneBreakers.get(p.id);
  if (!existing?.disabledFingerprint) {
    laneBreakers.set(p.id, { untilMs: Math.max(existing?.untilMs ?? 0, nowMs + 30_000) });
  }
}

export function noteFreeProviderSuccess(providerId: string): void {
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
    if (task === 'chat') return p.models.length > 0 || p.discoverModels === true;
    if (FREE_FALLBACK_PROVIDER_IDS.has(p.id)) return false;
    return p.models.some((m) => m.task === 'coding' && m.toolCalling === 'native')
      || p.discoverModels === true;
  });
}

export interface FreeProviderLaneStatus {
  id: string;
  label: string;
  configured: boolean;
  available: boolean;
  trainOnPrompts: boolean;
  freeKind: FreeKind;
}

/** Secret-free lane status for logs / the public status route. */
export function freeProviderLaneStatus(
  env: EnvLike = process.env,
  nowMs: number = Date.now(),
): FreeProviderLaneStatus[] {
  const tierOff = flagOff(env.FREE_TIER_ENABLED);
  return FREE_PROVIDERS.map((p) => {
    const configured = !tierOff && isFreeProviderLaneConfigured(p, env, nowMs);
    return {
      id: p.id,
      label: p.label,
      configured,
      available: configured && !isFreeProviderCircuitOpen(p, env, nowMs),
      trainOnPrompts: p.terms.trainOnPrompts === true,
      freeKind: p.freeKind,
    };
  });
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
const DISCOVERY_TTL_MS = 60 * 60_000;
const DISCOVERY_FAILURE_TTL_MS = 5 * 60_000;
const DISCOVERY_TIMEOUT_MS = 8_000;
const DISCOVERY_MODEL_CAP = 4;

type FetchFn = typeof fetch;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function priceIsZero(value: unknown): boolean {
  if (typeof value === 'number') return value === 0;
  if (typeof value === 'string' && value.trim() !== '') return Number(value) === 0;
  return false;
}

/** Parse a /models payload into lane models, applying each lane's
 * free-only filter. Exported for tests. */
export function parseDiscoveredModels(p: FreeProvider, payload: unknown): FreeModel[] {
  const data = isRecord(payload) && Array.isArray(payload.data) ? payload.data : [];
  const out: FreeModel[] = [];
  for (const entry of data) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || !entry.id.trim()) continue;
    const id = entry.id.trim();
    const supported = Array.isArray(entry.supported_parameters)
      ? entry.supported_parameters.filter((x): x is string => typeof x === 'string')
      : null;
    const toolsKnown = supported !== null;
    const toolsSupported = supported?.includes('tools') === true;
    if (p.id === 'kilo') {
      // Keyless only for :free models (plus the documented auto
      // routes, already static). A paid id here must never be
      // called keyless or with a placeholder key.
      if (!id.endsWith(':free')) continue;
      if (toolsKnown && !toolsSupported) continue;
      out.push({ id, task: 'coding', toolCalling: 'native' });
    } else if (p.id === 'requesty') {
      // $0-proven only: pricing prompt+completion both zero, or a
      // :free id. Unknown pricing is treated as paid (never call).
      const pricing = isRecord(entry.pricing) ? entry.pricing : null;
      const zeroPriced = pricing !== null
        && priceIsZero(pricing.prompt ?? pricing.input)
        && priceIsZero(pricing.completion ?? pricing.output);
      if (!zeroPriced && !id.endsWith(':free')) continue;
      // Exclude training-permitted routes for visitor code.
      const trainFlag = entry.trainingPermitted ?? entry.training_permitted
        ?? entry.mayTrainOnYourPrompts ?? entry.may_train_on_prompts;
      if (trainFlag === true) continue;
      if (toolsKnown && !toolsSupported) continue;
      out.push({ id, task: 'coding', toolCalling: 'native' });
    } else if (p.id === 'uncloseai') {
      out.push({ id, task: 'chat', toolCalling: 'emulated', maxTokensFloor: 8000 });
    } else if (p.id === 'aihorde') {
      out.push({ id, task: 'chat', toolCalling: 'none', maxTokensCap: 1024 });
    } else {
      continue;
    }
    if (out.length >= DISCOVERY_MODEL_CAP) break;
  }
  return out;
}

export async function discoverFreeProviderModels(
  p: FreeProvider,
  opts: { env?: EnvLike; fetchFn?: FetchFn; nowMs?: number } = {},
): Promise<FreeModel[]> {
  if (!p.discoverModels) return [];
  const env = opts.env ?? process.env;
  const nowMs = opts.nowMs ?? Date.now();
  const cached = discoveryCache.get(p.id);
  if (cached) {
    const ttl = cached.failed ? DISCOVERY_FAILURE_TTL_MS : DISCOVERY_TTL_MS;
    if (nowMs - cached.atMs < ttl) return cached.models;
  }
  const fetchFn = opts.fetchFn ?? fetch;
  try {
    const res = await fetchFn(`${freeProviderBaseUrl(p, env)}/models`, {
      method: 'GET',
      headers: laneHeaders(p, env),
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.text().catch(() => '');
      discoveryCache.set(p.id, { atMs: nowMs, models: [], failed: true });
      return [];
    }
    const payload: unknown = await res.json().catch(() => null);
    const models = parseDiscoveredModels(p, payload);
    discoveryCache.set(p.id, { atMs: nowMs, models, failed: models.length === 0 });
    return models;
  } catch {
    discoveryCache.set(p.id, { atMs: nowMs, models: [], failed: true });
    return [];
  }
}

/** Static + discovered models for a lane (discovery only when the
 * lane declares it; static entries keep their order first). */
export async function resolveFreeProviderModels(
  p: FreeProvider,
  opts: { env?: EnvLike; fetchFn?: FetchFn; nowMs?: number } = {},
): Promise<FreeModel[]> {
  const discovered = p.discoverModels ? await discoverFreeProviderModels(p, opts) : [];
  const seen = new Set<string>();
  const out: FreeModel[] = [];
  for (const m of [...p.models, ...discovered]) {
    const key = `${m.task}:${m.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(m);
  }
  return out;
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
}

export const FREE_PROVIDER_KEY_ID_PREFIX = 'env-free-';

export function freeProviderKeyId(providerId: string, modelIndex: number): string {
  // FreeAI keeps its original ids (existing stats/tests/breaker).
  if (providerId === 'freeai') return `env-freeai-${String(modelIndex + 1)}`;
  return `${FREE_PROVIDER_KEY_ID_PREFIX}${providerId}-${String(modelIndex + 1)}`;
}

/** Any synthetic free-tier entry (FreeAI or registry lane). */
export function isFreeTierKeyId(id: string | null | undefined): boolean {
  return isFreeAiKeyId(id)
    || (typeof id === 'string' && /^env-free-[a-z][a-z0-9]*-\d+$/.test(id));
}

export function freeProviderIdForKeyId(id: string | null | undefined): string | null {
  if (isFreeAiKeyId(id)) return 'freeai';
  if (typeof id !== 'string') return null;
  const match = /^env-free-([a-z][a-z0-9]*)-\d+$/.exec(id);
  return match && freeProviderById(match[1]) ? match[1] : null;
}

export function freeProviderForKeyId(id: string | null | undefined): FreeProvider | undefined {
  const providerId = freeProviderIdForKeyId(id);
  return providerId ? freeProviderById(providerId) : undefined;
}

function modelIndexForKeyId(id: string): number {
  const match = /-(\d+)$/.exec(id);
  return match ? Math.max(0, Number(match[1]) - 1) : 0;
}

/** Sort key for selectBestKey: lane priority, then model order. */
export function freeProviderKeyPriority(id: string | null | undefined): number {
  const p = freeProviderForKeyId(id);
  if (!p || typeof id !== 'string') return Number.MAX_SAFE_INTEGER;
  return p.priority * 100 + modelIndexForKeyId(id);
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

export function freeProviderStripParamsForKeyId(id: string | null | undefined): readonly string[] {
  return freeProviderForKeyId(id)?.stripParams ?? [];
}

/** Is this model callable on this synthetic entry's lane? Static
 * rows, the discovery cache, and Kilo's :free shape. Anything
 * else (a slug-switch suggestion, a visitor-picked id) is refused
 * so a free turn can never be steered onto a paid/foreign model. */
export function isFreeLaneModel(keyId: string | null | undefined, model: string): boolean {
  const p = freeProviderForKeyId(keyId);
  if (!p || !model) return false;
  if (p.models.some((m) => m.id === model)) return true;
  const cached = discoveryCache.get(p.id);
  if (cached?.models.some((m) => m.id === model)) return true;
  if (p.id === 'kilo' && model.endsWith(':free')) return true;
  return false;
}

const CODING_ENTRY_CAP = 8;

/** Synthetic entries for the coding tool loop: native-tool coding
 * models only, lanes in priority order, round-robin (first model
 * of every lane before any lane's second model) so attempt
 * rotation is lane failover first. Breaker-open and unconfigured
 * lanes are excluded; fallback lanes can never appear here. */
export async function buildFreeProviderKeyConfigs(
  opts: { env?: EnvLike; fetchFn?: FetchFn; nowMs?: number } = {},
): Promise<FreeProviderKeyConfig[]> {
  const env = opts.env ?? process.env;
  const nowMs = opts.nowMs ?? Date.now();
  const lanes = configuredFreeProviders(env, nowMs)
    .filter((p) => !FREE_FALLBACK_PROVIDER_IDS.has(p.id))
    .filter((p) => !isFreeProviderCircuitOpen(p, env, nowMs));
  const perLane: Array<{ p: FreeProvider; entries: FreeProviderKeyConfig[] }> = [];
  for (const p of lanes) {
    const models = (await resolveFreeProviderModels(p, { env, fetchFn: opts.fetchFn, nowMs }))
      .filter((m) => m.task === 'coding' && m.toolCalling === 'native');
    if (models.length === 0) continue;
    perLane.push({
      p,
      entries: models.map((m, i) => ({
        id: freeProviderKeyId(p.id, i),
        provider: 'custom' as const,
        name: p.terms.trainOnPrompts
          ? `${p.label} free tier (may train on prompts)`
          : `${p.label} free tier`,
        apiKey: laneApiKey(p, env),
        model: m.id,
        baseUrl: freeProviderBaseUrl(p, env),
        isActive: true,
        rpmLimit: p.rpmLimit,
        status: 'healthy' as const,
      })),
    });
  }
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

function chatLaneOrder(env: EnvLike, nowMs: number): FreeProvider[] {
  return configuredFreeProviders(env, nowMs)
    .filter((p) => !isFreeProviderCircuitOpen(p, env, nowMs))
    .sort((a, b) => (a.chatPriority ?? a.priority) - (b.chatPriority ?? b.priority));
}

/** One casual free-tier answer, walking lanes in chat priority
 * order (native cheap lanes, then keyless fallback lanes, Kilo
 * behind them). No tools are sent, so emulated/none lanes are
 * safe here. Every failure notes the lane breaker and moves on;
 * exhaustion throws the graceful Bengali message — never an
 * owner-key fallback (this function cannot see owner keys). */
export async function freeProviderChatOnce(opts: {
  system?: string;
  user: string;
  maxTokens?: number;
  timeoutMs?: number;
  env?: EnvLike;
  fetchFn?: FetchFn;
  nowMs?: number;
}): Promise<FreeProviderChatResult> {
  const env = opts.env ?? process.env;
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? 60_000, 1), 120_000);
  const deadlineMs = Date.now() + Math.max(timeoutMs, 90_000);
  const messages = [
    ...(opts.system ? [{ role: 'system', content: opts.system }] : []),
    { role: 'user', content: opts.user },
  ];
  let lastStatus: number | null = null;
  let attempts = 0;
  for (const p of chatLaneOrder(env, opts.nowMs ?? Date.now())) {
    if (Date.now() >= deadlineMs || attempts >= 12) break;
    const models = (await resolveFreeProviderModels(p, { env, fetchFn, nowMs: opts.nowMs }))
      .filter((m) => m.task === 'cheap' || m.task === 'chat' || m.task === 'coding')
      .sort((a, b) => {
        const rank = (m: FreeModel): number => (m.task === 'cheap' ? 0 : m.task === 'chat' ? 1 : 2);
        return rank(a) - rank(b);
      })
      .slice(0, 3);
    for (const model of models) {
      if (Date.now() >= deadlineMs || attempts >= 12) break;
      const floor = model.maxTokensFloor ?? 0;
      const cap = model.maxTokensCap ?? Number.MAX_SAFE_INTEGER;
      const baseMaxTokens = Math.min(cap, Math.max(floor, Math.floor(opts.maxTokens ?? 800), 1));
      for (const maxTokens of [baseMaxTokens, Math.min(cap, 16_000)]) {
        if (maxTokens < baseMaxTokens) break;
        attempts += 1;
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
            headers: laneHeaders(p, env),
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(Math.max(1, Math.min(timeoutMs, deadlineMs - Date.now()))),
          });
        } catch {
          lastStatus = null;
          noteFreeProviderFailure(p.id, {}, env);
          break; // next model/lane; no detail leaks
        }
        if (!res.ok) {
          lastStatus = res.status;
          const retryAfter = Number(res.headers.get('retry-after'));
          await res.text().catch(() => ''); // drain; body never logged/returned
          noteFreeProviderFailure(p.id, {
            status: res.status,
            retryAfterSeconds: Number.isFinite(retryAfter) && retryAfter > 0 ? Math.ceil(retryAfter) : undefined,
          }, env);
          break; // breaker noted; next model/lane
        }
        const data: unknown = await res.json().catch(() => null);
        const choice = (data as { choices?: Array<{ message?: { content?: unknown }; finish_reason?: unknown }> } | null)
          ?.choices?.[0];
        const text = contentToText(choice?.message?.content);
        if (!text.trim()) {
          if (choice?.finish_reason === 'length' && maxTokens < Math.min(cap, 16_000)) continue;
          break;
        }
        noteFreeProviderSuccess(p.id);
        const usageRaw = (data as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; total_tokens?: unknown } } | null)?.usage;
        const usage = usageRaw && typeof usageRaw.prompt_tokens === 'number'
          ? {
              prompt_tokens: usageRaw.prompt_tokens,
              completion_tokens: typeof usageRaw.completion_tokens === 'number' ? usageRaw.completion_tokens : 0,
              total_tokens: typeof usageRaw.total_tokens === 'number'
                ? usageRaw.total_tokens
                : usageRaw.prompt_tokens + (typeof usageRaw.completion_tokens === 'number' ? usageRaw.completion_tokens : 0),
            }
          : undefined;
        return {
          text,
          model: model.id,
          providerId: p.id,
          providerLabel: p.label,
          ...(usage ? { usage } : {}),
        };
      }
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

/** Test-only: drop breaker + discovery state. */
export function resetFreeProvidersForTests(): void {
  laneBreakers.clear();
  discoveryCache.clear();
}
