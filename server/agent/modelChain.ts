// Quality-ordered multi-provider failover chains with LIVE discovery.
//
// The problem this solves: free-model rosters turn over constantly. OpenRouter's
// free list checked 26 Nov 2026 no longer contains DeepSeek R1, Qwen3 Coder
// 480B or Llama 3.3 70B; today's free leaders are NVIDIA Nemotron 3, Gemma 4
// and new agentic coding models. Any model ID from an earlier brief is a
// CANDIDATE ONLY — it enters a chain only after being verified present in a
// live catalog. Nothing here hardcodes the working model list.
//
// Discovery (primary authority: FreeLLMAPI's self-updating catalog via
// GET {FREE_LLM_API_URL}/models; second: OpenRouter GET /v1/models, :free
// filter, public, no key). Refreshed at boot and daily; persisted to
// data/model-catalog.json so a cold boot still has yesterday's list.
//
// Chain rules:
//  - Quality-ordered, not provider-ordered: candidates are ranked by
//    capability for the current task (coding / planning / chat) across ALL
//    providers (Gemini, OpenRouter, Groq, FreeLLMAPI's 87 providers).
//  - On 429 / quota-exhausted / 5xx / timeout -> next entry, same task,
//    same quality tier when possible. Never a weak model first, never stops.
//  - SAME MODEL, NEXT KEY FIRST: for Gemini the primary failover is key
//    rotation, not model switching. Quotas are PER PROJECT, not per key:
//    several keys from one project share one cap, but keys from DIFFERENT
//    projects (the user has 10, each from its own account) each carry their
//    own quota. One key's limit ends -> the next key, SAME model
//    (gemini-4-hydrogen), zero quality loss. Only when EVERY key is out does
//    the chain drop to the next model (3.8 Flash, also key-rotated), then
//    live-discovered OpenRouter/Groq free models. The orchestrator's key
//    pool does the rotation; this file ranks the models.
//  - OBSERVED limits, never assumed: Google publishes NO fixed free-tier
//    numbers for Hydrogen — per-project limits vary and are shown only at
//    aistudio.google.com/rate-limit. So NO Gemini model has an assumed
//    daily/RPM cap in this file (dailyCap/rpmCap return Infinity for
//    gemini-*). Limits are learned from 429 responses: RPM/TPM hits are
//    short (~65s cooldown, rolling per-minute budget) and trigger immediate
//    key rotation; RPD hits park the model until midnight Pacific.
//    OpenRouter free (50 RPD total, 20 RPM) and Groq free (~30 RPM /
//    1,000 RPD per chat model, per organization) keep their published
//    soft budgets.
//  - Cooldowns: on 429 honour Retry-After, mark the model unhealthy ~65s.
//  - Context handoff: when the model switches mid-task, a compact note is
//    added so the new model does not start cold (the full message history
//    already travels with the request; the note says what changed).
//  - Honest degradation: the tier of the model that answers is compared with
//    the tier the turn started at; a drop is surfaced to the UI, never hidden.
import fs from 'fs/promises';
import { mkdirSync } from 'node:fs';
import path from 'path';
import crypto from 'crypto';
import { isOwnerPairing } from './pairingRegistry.ts';
import { envProviderKeys } from './envKeys.ts';
import { isPoolStoreAvailable, isKeyPoolReadFailed, isKeyPoolDocInvalid, readPoolKeysForCall } from './userKeyPools.ts';
import { readCappedBodyTextOrThrow } from './cappedBody.ts';
import { atomicWriteFile, atomicWriteFileSync, preserveCorruptFile, readFileSyncCapped } from './atomicFile.ts';
import { currentTurnIdentity } from './turnIdentity.ts';
import { isPrivateOrReservedIp } from './ssrfFetch.ts';
import net from 'node:net';

export type TaskKind = 'coding' | 'planning' | 'chat';
export type ModelTier = 1 | 2 | 3;

export interface ChainEntry {
  model: string;
  provider: string;
  tier: ModelTier;
  score: number;
}

export interface DiscoveredModel {
  id: string;
  providers: string[];
  contextLength?: number;
  source: string;
  /** C03-M5: seeded only because the pool store exists (no key seen
   * anywhere) — visible for pool holders, unselectable without a key. */
  seededUnkeyed?: boolean;
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const CATALOG_FILE = path.join(DATA_DIR, 'model-catalog.json');

// ---------------------------------------------------------------------------
// Capability scoring — family patterns only (the live catalog is authoritative
// for WHICH models exist; this table only ranks known families).
// Scores are 0-100 per task. Unknown models score 50 (mid-low, never top tier).
// ---------------------------------------------------------------------------
interface FamilyScore { pattern: RegExp; coding: number; planning: number; chat: number }
const FAMILY_SCORES: FamilyScore[] = [
  // Gemini 4 Hydrogen — free tier, everyday coding + planning (AA Index 51 at
  // high, 54 at xhigh — vendor figures; Terminal-Bench 4.1 57% vs 3.8 Flash
  // 18.2%; FrontierCode 36.3% vs 18.7% — vendor-reported, not verified here).
  { pattern: /gemini-4-hydrogen/i, coding: 95, planning: 95, chat: 90 },
  { pattern: /gemini-3\.8-flash/i, coding: 80, planning: 75, chat: 85 },
  { pattern: /gemini-3\.6-flash/i, coding: 75, planning: 70, chat: 80 },
  { pattern: /gemini-3\.5-flash-lite|gemini-3\.1-flash-lite|gemini-2\.5-flash-lite/i, coding: 60, planning: 55, chat: 70 },
  { pattern: /gemini-2\.5-flash(?!-lite)/i, coding: 72, planning: 68, chat: 78 },
  // Today's OpenRouter free leaders (checked 10 Dec 2026, live /v1/models):
  // Nemotron 3 family, Gemma 4, Muse Ember 1.1 (coding/agent, 1M context,
  // tools — LIMITED-TIME free promo, free window ends 11:59pm PT 15 Dec
  // 2026; only the :free id is ever used, and the refresh prune drops it
  // when it leaves the live list), Flint 1.1 (coding agents), LFM-3.
  // No R1, no Qwen3-Coder-480B, no Llama 3.3. Ernie 5.5 Flash is listed by OpenRouter but EXCLUDED
  // (see EXCLUDED_MODEL_PATTERNS) — Baidu is not in the user's provider
  // list. Particle-1 stays as a scoring hint only (absent from the live
  // list since 10 Dec 2026); Scaledown Toolcall never generates text,
  // so it has no score and is EXCLUDED at ingestion (R2P1 M1 — see
  // EXCLUDED_MODEL_PATTERNS), not merely left out of the picker lists.
  { pattern: /nemotron-3-ultra/i, coding: 76, planning: 78, chat: 72 },
  { pattern: /nemotron/i, coding: 72, planning: 74, chat: 72 },
  { pattern: /muse-ember/i, coding: 82, planning: 78, chat: 72 },
  { pattern: /flint/i, coding: 78, planning: 74, chat: 70 },
  { pattern: /particle-1/i, coding: 82, planning: 76, chat: 70 },
  { pattern: /gemma-4/i, coding: 70, planning: 68, chat: 74 },
  { pattern: /gemma-3-27b/i, coding: 78, planning: 72, chat: 80 },
  { pattern: /gemma-3/i, coding: 68, planning: 62, chat: 72 },
  // Groq free chat models (checked 27 Nov 2026): gpt-oss-120b/20b +
  // qwen3.8-27b, 30 RPM / 1,000 RPD / 8,000 TPM each, PER ORGANIZATION.
  // Llama 3.1-8B / 3.3-70B free access ended 16 Aug 2026.
  { pattern: /gpt-oss-120b/i, coding: 80, planning: 80, chat: 80 },
  { pattern: /gpt-oss-20b/i, coding: 74, planning: 70, chat: 76 },
  { pattern: /qwen3\.8-27b/i, coding: 76, planning: 72, chat: 74 },
  // Earlier free leaders — kept as scoring hints ONLY; they enter a chain
  // only if the live catalog still lists them (they did not, on 26 Nov 2026).
  { pattern: /deepseek-r1|deepseek\/deepseek-r1/i, coding: 82, planning: 92, chat: 70 },
  { pattern: /qwen3-coder|qwen\/qwen3-coder/i, coding: 88, planning: 80, chat: 70 },
  { pattern: /qwen3\.6|qwen3-.*coder/i, coding: 86, planning: 80, chat: 72 },
  { pattern: /llama-3\.3-70b/i, coding: 70, planning: 65, chat: 72 },
  { pattern: /mistral-small/i, coding: 65, planning: 60, chat: 68 },
  { pattern: /devstral/i, coding: 80, planning: 72, chat: 65 },
  { pattern: /llama-3/i, coding: 62, planning: 58, chat: 68 },
  { pattern: /qwen/i, coding: 72, planning: 68, chat: 70 },
  { pattern: /kimi|moonshot/i, coding: 78, planning: 75, chat: 70 },
];

function scoreModel(id: string, task: TaskKind): number {
  for (const f of FAMILY_SCORES) {
    if (f.pattern.test(id)) return f[task];
  }
  return 50;
}

function tierFor(score: number): ModelTier {
  if (score >= 85) return 1;
  if (score >= 70) return 2;
  return 3;
}

// ---------------------------------------------------------------------------
// EXCLUDED models — NEVER in any chain. Only FREE-tier models work (no card,
// no billing), so paid-only and retired models are dropped at discovery time,
// before any chain is built. A call to a paid model would fail without
// billing, so the chain must never contain one.
//
// INCLUDED (free, verified live): gemini-4-hydrogen, gemini-3.8-flash,
// gemini-3.6-flash, gemini-3.5-flash-lite, gemini-3.1-flash-lite,
// gemini-2.5-flash-lite (where still served), gemma models, plus the
// live-discovered OpenRouter :free and Groq free models.
// EXCLUDED (paid-only): gemini-4-argon, gemini-4-neon, gemini-4-carbon,
// gemini-3.1-pro-preview (any *-pro-preview), gemini-3.1-pro (no such
// callable id — the only Pro id is gemini-3.1-pro-preview, paid-only
// with no free tier; verified 2026-12-02), Nano Banana image models,
// Veo video, Omni Flash, Lyria, Imagen.
// EXCLUDED (retired): gemini-3.7-flash, gemini-3.5-flash (deprecated
// 8 Oct 2026 — the API routes it to 3.6/3.8 Flash; the -lite stays free),
// gemini-2.5-pro and gemini-2.5-flash (deprecated 2 Nov 2026; from
// 1 Dec 2026 the API routes 2.5-pro to gemini-3.8-flash and 2.5-flash
// to gemini-3.5-flash-lite — Google Gemini API changelog, verified
// 2026-12-02; gemini-2.5-flash-lite is NOT deprecated and stays served
// until further notice, so it is NOT excluded).
// EXCLUDED (rolling aliases, R4 L2): any id starting with `~` —
// OpenRouter `~`-aliases retarget to the newest family version, so
// they are unpinned by construction; the pinned target stays offered.
// EXCLUDED (image-only, A20 L23): any *-image model (e.g.
// gemini-3.1-flash-lite-image) — generateContent on it returns an
// image, not text, so it must never enter a text chain. No legitimate
// text model id contains '-image'.
// EXCLUDED (Live-API-only): gemini-*-live* / *-native-audio* — the Live
// API's realtime models (gemini-4-live, gemini-3.8-live,
// gemini-3.8-live-extended-thinking, gemini-3.1-flash-live-preview,
// gemini-4-live-translate, gemini-3.5-live-translate-preview,
// gemini-3.5-transcribe-live, gemini-2.5-flash-native-audio). They are
// NOT generateContent models: a text-chain call on one fails. The voice
// Live proxy uses gemini-3.8-live* directly through the Live API
// (voiceLive.ts VOICE_LIVE_MODELS), never via the catalog, so excluding
// them here cannot break voice. Pattern check (2026-12-03): no
// legitimate free text id contains '-live' or 'native-audio' (hydrogen /
// *-flash / *-flash-lite / gemma / groq / OpenRouter :free ids).
// Live discovery decides — this list only removes what is known-paid or
// known-retired; everything else still needs a live catalog entry.
// ---------------------------------------------------------------------------
// EXCLUDED (rolling aliases, R4 L2): any id starting with `~`
// (~recursive/flint-latest:free, ~google/gemini-hydrogen-latest,
// ~moonshotai/kimi-pro-latest, …). OpenRouter's Models API docs:
// aliases prefixed with `~` "point dynamically to the latest
// approved stable version of a model family" and pinned version slugs
// must be used "when reproducibility is critical". The alias IS
// routable and callable, but the model under it moves with releases —
// and the live list sorts ~recursive/flint-latest:free FIRST, so it
// would become the env-key cold-boot default via
// firstOpenRouterFreeModel if admitted. The pinned target
// (recursive/flint-v1.1:free) stays offered. No legitimate model id
// starts with `~` (OpenRouter vendor ids are `vendor/slug`, Gemini
// ids are `gemini-…`, Groq ids are `provider/model`).
const EXCLUDED_MODEL_PATTERNS: RegExp[] = [
  /^~/,
  /gemini-4-argon/i,
  /gemini-4-neon/i,
  /gemini-4-carbon/i,
  /pro-preview/i,
  /gemini-3\.1-pro/i,
  /gemini-2\.5-pro/i,
  /gemini-2\.5-flash(?!-lite)/i,
  /nano-banana/i,
  /(^|[-/])veo([-/.]|$)/i,
  /omni-flash/i,
  /(^|[-/])lyria([-/.]|$)/i,
  /(^|[-/])genie([-/.]|$)/i,
  /(^|[-/])imagen([-/.]|$)/i,
  /flash-image/i,
  /-image($|-)/i,
  /-live($|-)/i,
  /-tts($|-)/i,
  /native-audio/i,
  /gemini-3\.7-flash/i,
  /gemini-3\.5-flash(?!-lite)/i,
  // Baidu / Ernie: NOT in the user's provider list (Gemini + Groq +
  // OpenRouter only). Never in any chain, never attempted as a fallback —
  // live QA 2026-11-27 caught the chain offering baidu/ernie-5.5-flash
  // to a keyless server and failing with a misleading error.
  /baidu\//i,
  /(^|[-/])ernie([-/.]|$)/i,
  // Scaledown Toolcall (R2P1 M1): live + $0 on OpenRouter, but it NEVER
  // generates text (constrained-decoding only) and no chain uses it as a
  // tool-calling backend — offering it as a chat/coding model was a dead
  // end. Part B removed it from the two static picker lists, but it
  // stayed routable through the live catalog, where it burned the first
  // attempt of a turn (stored preference) or a failover slot (degraded
  // chain) on an empty reply. Ernie got the same treatment done
  // correctly (excluded at ingestion); toolcall gets it now.
  /scaledown\/toolcall/i,
];

/** True when a model id is paid-only, media-only, or retired — never chain it. */
export function isModelExcluded(id: string): boolean {
  return EXCLUDED_MODEL_PATTERNS.some((re) => re.test(id));
}
/** Pass1 A03-M8: free-only allowlist shape for Gemini/FreeLLMAPI
 * ingestion (denylist is only the second layer). */
export function isFreeAllowlistedModel(id: string): boolean {
  if (isModelExcluded(id)) return false;
  if (id.endsWith(':free') || id === 'openrouter/free') return true;
  if (id === 'auto:smart' || id === 'auto:balanced' || id === 'auto:fast') return true;
  if (/^auto\/[a-z0-9-]+:free$/i.test(id)) return true;
  // Anchored known-free shapes (B03-M4): no -pro/-ultra/-paid tails.
  // C03-L1: known generations only — a future gemini-9-flash-preview
  // is not admitted sight-unseen; decision shape is anchored.
  if (/^gemini-(?:2\.5|3(?:\.\d+)?|4(?:\.\d+)?)-(flash|hydrogen)(-(lite|preview|exp|latest|\d+(\.\d+)?))*$/i.test(id)) return true;
  if (/^gemini-(flash|hydrogen)(-(lite|preview|exp|latest))*$/i.test(id)) return true;
  if (/^gemma-\d+(\.\d+)?(-\d+b)?(-it)?$/i.test(id)) return true;
  if (/^gemini-embedding(-\d+)?$/i.test(id)) return true;
  if (/^gemini-decision-\d+(\.\d+)?$/i.test(id)) return true;
  if (id === 'openai/gpt-oss-120b' || id === 'openai/gpt-oss-20b' || id === 'qwen/qwen3.8-27b') return true;
  return false;
}
/** Shared FREE_LLM_API_URL validator (B03-M3): https or loopback
 * http, no userinfo/query/hash. Returns normalized base or null. */
export function validateFreeLlmApiUrl(raw: string | undefined | null): string | null {
  const v = (raw || '').trim().replace(/\/+$/, '');
  if (!v) return null;
  try {
    const url = new URL(v);
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    const loopback = host === 'localhost' || host === '127.0.0.1' || host === '::1';
    // C03-L2: https to private/link-local/metadata hosts is refused
    // (SSRF guard parity); only http loopback (embedded/local) stays.
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    const privateIpv4 = ipv4 !== null && (() => {
      const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
      return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31)
        || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127) || a === 0;
    })();
    const privateHost = privateIpv4 || host === '::1' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')
      || host.endsWith('.local') || host === 'metadata.google.internal' || host === 'localhost';
    if (url.protocol === 'https:' && privateHost) return null;
    // Pass3 C17-L3: private/reserved IP literals refused (https to
    // 10.x/192.168.x/[fd00::1] was accepted as an operator URL).
    if (net.isIP(host) && !loopback && isPrivateOrReservedIp(host)) return null;
    if (!((url.protocol === 'https:') || (url.protocol === 'http:' && loopback))) return null;
    if (url.username || url.password || url.search || url.hash) return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch { return null; }
}

// ---------------------------------------------------------------------------
// NON-GENERATIVE models — in the catalog, NEVER in a text chain.
// Embedding models (gemini-embedding-001 / gemini-embedding-2) are FREE on
// the API (embedding-2 released 22 Apr 2026; embedding-001 retires no
// sooner than 20 May 2028) and are registered in CONFIGURED_FREE_MODELS
// so the registry can list them — but they are NOT generateContent models:
// a text/coding/chat call to one fails. They are therefore NOT in
// EXCLUDED_MODEL_PATTERNS (that list drops ids from the catalog entirely
// at ingestion); instead getChainForTask() and verifyLive() skip them, so
// they can be catalogued but never routed into a text chain. A future
// semantic-search feature would call the embedContent endpoint directly,
// never through a chain.
// ---------------------------------------------------------------------------
const NON_GENERATIVE_MODEL_PATTERNS: RegExp[] = [/embedding/i, /decision/i];

/** True when a model id is a registered non-generative model (embedding)
 * — catalogued, but never in a text/coding/chat chain. */
export function isNonGenerativeModel(id: string): boolean {
  return NON_GENERATIVE_MODEL_PATTERNS.some((re) => re.test(id));
}

// ---------------------------------------------------------------------------
// EXPIRING free models — free only while listed, never past the deadline.
// R2P1 L1: meta/muse-ember-1.1:free is a LIMITED-TIME promo — the free
// window ends 11:59pm PT 15 Dec 2026 (00:00 PT 16 Dec 2026 = 08:00 UTC),
// after which only the paid id ($0.07/M in / $0.35/M out) exists. Only
// the :free id is ever routed, so no paid call is ever made — but the
// live-refresh prune is the only guard, and it runs only on a
// *successful* fetch: with refreshes failing, the persisted catalog
// and both static picker lists would keep offering the retired id,
// and every turn would waste one attempt on a 404 until a refresh
// finally succeeded. The deadline below is therefore enforced at
// every gate (ingestion, persisted-load, chain, verifyLive,
// isModelLive, firstOpenRouterFreeModel, live picker, static lists),
// regardless of refresh success. Add future dated promos here — one
// entry per id, deadline = first instant the :free id is no longer free.
// ---------------------------------------------------------------------------
/** First instant a listed :free id is no longer free (ms epoch). */
const EXPIRING_FREE_MODEL_DEADLINES: Readonly<Record<string, number>> = {
  // 11:59pm PT 15 Dec 2026; PT is PST (UTC-8) in December.
  'meta/muse-ember-1.1:free': Date.UTC(2026, 11, 16, 8, 0, 0),
};

/** True when a time-limited free id is past its free window. `nowMs` is
 * a test seam (R5 H1 pattern) — production passes Date.now(). */
export function isExpiredFreeModel(id: string, nowMs: number = Date.now()): boolean {
  const deadline = EXPIRING_FREE_MODEL_DEADLINES[id];
  return deadline !== undefined && nowMs >= deadline;
}

/** R2P2 S04 M1: the ONE admissibility gate for an explicit model id
 * (user-selected, stored on a key, or a stored preference) — not
 * paid/retired/media, not non-generative, and not past a time-limited
 * free window. The picker/chain gates already checked all three; the
 * explicit paths checked only the first two, so an expired
 * meta/muse-ember-1.1:free selection was still attempted first on
 * every turn after 15 Dec 2026. Router + orchestrator share this. */
export function isExplicitModelAdmissible(id: string): boolean {
  return isFreeAllowlistedModel(id) && !isNonGenerativeModel(id) && !isExpiredFreeModel(id);
}

// R1 F-07 (S20-H1): the provider is derived from the live catalog
// entry's stored providers[] — the registry/key metadata the router
// already has — never guessed from the model-id string alone. String
// parsing misclassified real ids (google/gemma-4-31b-it:free is
// OpenRouter, not Gemini; openai/gpt-oss-120b and qwen/qwen3.8-27b are
// Groq, not OpenAI/Qwen; bare gemma-3-27b-it is Gemini, not
// FreeLLMAPI), which gave them wrong daily/RPM caps and emptied
// provider-filtered chains (no catalog id ever starts with
// 'openrouter/'). Fallbacks, in order: catalog providers[0]; a
// ':free' suffix (OpenRouter free); the bare 'openrouter/free'
// auto-router id (R5 L1); the known Groq-served slash ids;
// bare gemini-/gemma- ids (Gemini); a 'groq' marker in the id; then
// 'freellmapi' for anything unrecognised.
// R2 F-12: the old last fallback returned the vendor prefix before
// '/' (moonshot/kimi-k2 -> 'moonshot', google/gemma-4-31b-it ->
// 'google') — phantom providers that match no real provider, so the
// id got the default budget under a mislabelled name in
// modelChainStatus. An uncatalogued slash id is a model that should
// not be in a chain at all; it gets the honest 'freellmapi' default.
/** C03-H2: the provider an id SHAPE provably belongs to, or null.
 * Stored catalog labels are never trusted over shape: an allowlisted
 * Groq id labelled 'openrouter' would otherwise be sent to
 * openrouter.ai where it is the PAID variant. */
export function expectedProviderForModelId(id: string): string | null {
  if (id === 'auto:smart' || id === 'auto:balanced' || id === 'auto:fast' || id === 'auto:reliable' || id === 'auto:cheap') return 'freellmapi';
  if (/^auto\/[a-z0-9-]+:free$/i.test(id)) return 'freellmapi';
  if (id === 'openai/gpt-oss-120b' || id === 'openai/gpt-oss-20b' || id === 'qwen/qwen3.8-27b') return 'groq';
  if (id.endsWith(':free') || id === 'openrouter/free') return 'openrouter';
  if (/^gemini-/i.test(id)) return 'gemini';
  return null;
}
export function isProviderConsistentWithModelId(id: string, provider: string): boolean {
  const expected = expectedProviderForModelId(id);
  return expected === null || expected === provider;
}
export function providerOf(id: string): string {
  const expected = expectedProviderForModelId(id);
  const entry = catalog.get(id);
  // C03-L1: bare gemma-* is Gemini only when the catalog says so —
  // never guessed from the bare shape alone.
  if (/^gemma-/i.test(id) && !id.endsWith(':free')) {
    return entry?.providers.includes('gemini') ? 'gemini' : 'freellmapi';
  }
  if (expected) return expected;
  if (entry && entry.providers.length > 0) return entry.providers[0];
  if (/groq/i.test(id)) return 'groq';
  return 'freellmapi';
}

// ---------------------------------------------------------------------------
// Quota caps (soft budgets). OBSERVED limits only: Google publishes NO fixed
// free-tier numbers for Hydrogen and per-project quotas vary, so Gemini
// models have NO assumed cap here (Infinity) — a 429 is the signal, and
// recordModelFailure() learns from it (RPM/TPM = short cooldown, RPD = park
// until midnight Pacific). OpenRouter free: 50 RPD TOTAL across free models
// (20 RPM, published). Groq free: ~30 RPM / 1,000 RPD per chat model,
// per organization (published, checked 27 Nov 2026).
// Unknown models: 50/day default.
// ---------------------------------------------------------------------------
export type RateLimitKind = 'rpm' | 'tpm' | 'rpd' | 'unknown';

/**
 * Classify a 429 / quota error by which budget it hit, from the provider's
 * error text. Google's errors name the quota metric, e.g.
 * `generate_requests_per_minute_per_project` (RPM),
 * `generate_tokens_per_minute_per_project` (TPM),
 * `generate_requests_per_day_per_project` (RPD).
 * RPM/TPM reset every minute (rolling) — a seconds-long problem. RPD lasts
 * until midnight Pacific — a daily wall. Unknown 429s are treated as RPM
 * (short-lived) so the chain rotates immediately instead of parking a model.
 */
export function classifyRateLimit(status: number | undefined, message?: string | null): RateLimitKind {
  if (status !== 429 && status !== undefined) return 'unknown';
  const m = (message || '').toLowerCase();
  if (/per_day|per-day|_per_day_|daily|free-models-per-day|requests per day|quota.*(day|tomorrow|midnight)|resets? (tomorrow|at midnight|next day)|exceeded.*tomorrow/i.test(m)) return 'rpd';
  if (/tokens_per_minute|tokens per minute|\btpm\b|token.*per minute/i.test(m)) return 'tpm';
  if (/per_minute|per-minute|requests per minute|\brpm\b|rate limit|quota|resource_exhausted|429/i.test(m)) return 'rpm';
  return 'unknown';
}

/** Next midnight in America/Los_Angeles (when Gemini daily quotas reset). */
export function nextMidnightPacificMs(nowMs = Date.now()): number {
  const dtf = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', year: 'numeric', month: 'numeric', day: 'numeric' });
  const p = dtf.formatToParts(new Date(nowMs));
  const partNum = (type: string) => Number(p.find((x) => x.type === type)?.value ?? '0');
  const y = partNum('year');
  const mo = partNum('month');
  const d = partNum('day');
  // Wall-clock midnight at the start of tomorrow in PT, converted to UTC.
  const wallAsUTC = Date.UTC(y, mo - 1, d + 1, 0, 0, 0);
  const offFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  // UTC offset (ms) of a given instant, from the PT wall-clock reading
  // of that instant reinterpreted as UTC.
  const offsetAt = (ms: number): number => {
    const parts = offFmt.formatToParts(new Date(ms));
    const get = (t: string) => Number(parts.find((x) => x.type === t)?.value);
    const asUTC = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
    return asUTC - ms;
  };
  // S04 L1: the offset must be sampled AT the target midnight, not at
  // wallAsUTC (midnight UTC = the previous PT afternoon): on the two
  // DST-transition days the offset changes at 02:00 PT between those
  // two instants, which made the result 1 h late in spring and 1 h
  // early in autumn. Re-sample once at the first estimate — the
  // estimate is within an hour of the true midnight, past the 02:00
  // transition, so the second sample sees the post-transition offset.
  const firstEstimate = wallAsUTC - offsetAt(wallAsUTC);
  return wallAsUTC - offsetAt(firstEstimate);
}

/** Human status text for a limit kind. Never shows a raw 429 to the user. */
export function limitLabel(kind: RateLimitKind, retryInSec?: number): string {
  if (kind === 'rpd') return 'daily limit — resets midnight Pacific';
  if (kind === 'tpm') return `tokens-per-minute limit — retrying in ${String(Math.max(1, retryInSec ?? 60))}s`;
  if (kind === 'rpm') return `per-minute limit — retrying in ${String(Math.max(1, retryInSec ?? 60))}s`;
  return 'rate limit — retrying shortly';
}

function dailyCap(id: string): number {
  // Gemini: NO assumed cap — limits are per-project, unpublished for
  // Hydrogen, and observed via 429s (see recordModelFailure).
  // A20 (M90): this is deliberately a DIFFERENT layer from the
  // pre-send gate in keyState.ts, where Gemini has an explicit safe
  // default of 500/day (GEMINI_DAILY_BUDGET env, default 500) that
  // drops a key from selection BEFORE it sends. The chain stays
  // observed-only so a gate default never silently shrinks the chain;
  // the gate's drops are surfaced in the Keys tab (routerKeyStatus).
  // Caps follow the PROVIDER (R1 F-07), not the id string: a
  // 'google/gemma-4-31b-it:free' id is OpenRouter (50/day), and
  // 'openai/gpt-oss-120b' is Groq (1,000/day) — string tests on the id
  // gave both the wrong budget.
  const provider = providerOf(id);
  if (provider === 'gemini') return Infinity;
  // Groq free (checked 27 Nov 2026): 1,000 RPD per chat model
  // (gpt-oss-120b/20b, qwen3.8-27b). The old 14,400 figure belonged to
  // llama-3.1-8b-instant, whose free access ended 16 Aug 2026. Groq caps
  // are PER ORGANIZATION — extra Groq keys in one org do NOT multiply quota
  // (unlike Gemini project keys). Limits are observed via 429s regardless.
  if (provider === 'groq') return 1000;
  return 50;
}

function rpmCap(id: string): number {
  // Gemini: NO assumed RPM cap — observed via 429s, not guessed.
  const provider = providerOf(id);
  if (provider === 'gemini') return Infinity;
  if (provider === 'groq') return 30;
  return 20; // OpenRouter free shared 20 RPM
}


// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
interface ModelUsage {
  dayKey: string;
  dayCount: number;
  minuteStamps: number[];
  /** S04 M5: SERVED requests only (provider answered — success or an
   * HTTP error response, never a timeout/transport failure). The
   * daily/RPM caps for non-OpenRouter models are driven by these, not
   * by the attempt counters above: attempts that never reached the
   * provider (timeout, 5xx, transport) must not burn the daily
   * budget or park a healthy model. OpenRouter keeps the attempt
   * counters for its per-model RPM check (plus the persisted served
   * pool counter and the shared served-RPM counter below). */
  servedDayCount: number;
  servedMinuteStamps: number[];
  cooldownUntil: number;
  dead: boolean;
  /** Parked until this timestamp (RPD: next midnight Pacific); undefined = dead for the day. */
  deadUntil?: number;
  /** Which budget the last 429 hit: rpm | tpm | rpd. */
  lastLimitKind?: RateLimitKind;
  lastLimitAt?: number;
  lastError?: string;
}

const catalog = new Map<string, DiscoveredModel>();
/** RAM S10 (R05 U9 / R13 §3): catalog admission caps. Provider-
 * controlled ids had no count or length bound, providers[] was
 * append-only, the persisted load accepted any file, and catalog
 * fetches parsed unbounded res.json() bodies. Realistic catalog is
 * 50-90 entries, so these caps only bite a buggy/hostile upstream
 * or a hand-grown persisted file. Existing entries always update;
 * only NEW admissions are refused past the cap. */
export const CATALOG_MAX_ENTRIES = 2000;
export const CATALOG_MAX_ID_LENGTH = 200;
export const CATALOG_MAX_PROVIDERS = 8;
export const CATALOG_FETCH_MAX_BYTES = 4 * 1024 * 1024;

function catalogAdmissionRefused(id: string): boolean {
  return !id || id.length > CATALOG_MAX_ID_LENGTH
    || (!catalog.has(id) && catalog.size >= CATALOG_MAX_ENTRIES);
}

function pushCatalogProvider(entry: DiscoveredModel, provider: string): void {
  // C03-H2: never attach a provider label inconsistent with the id shape.
  if (!isProviderConsistentWithModelId(entry.id, provider)) return;
  if (!entry.providers.includes(provider) && entry.providers.length < CATALOG_MAX_PROVIDERS) {
    entry.providers.push(provider);
  }
}
let catalogFetchedAt: number | null = null;
let catalogVersion = 0;
export function catalogVersionForCache(): number { return catalogVersion; }
let catalogSources: string[] = [];
const usage = new Map<string, ModelUsage>();
/** B03-H1: quota/cooldown health is namespaced by serving identity;
 * only model-dead (404/model-fault) is global. */
export function modelHealthNamespace(explicit?: string): string {
  if (explicit) return explicit;
  const idn = currentTurnIdentity();
  if (idn?.googleSub) return `g:${idn.googleSub}`;
  if (idn?.ownerKey && idn.ownerKey !== 'legacy') return `p:${idn.ownerKey}`;
  return 'shared';
}
const globalDeadModels = new Map<string, number>(); // model -> untilMs (0 = UTC day)
/** C03-H3: per-namespace dead reports; global promotion needs >=2
 * distinct namespaces (or a catalog-absent id). */
const deadReportsByModel = new Map<string, Map<string, number>>();
function noteDeadReport(model: string, ns: string, untilMs: number): void {
  let reports = deadReportsByModel.get(model);
  if (!reports) { reports = new Map(); deadReportsByModel.set(model, reports); }
  for (const [k, until] of [...reports]) if (until <= Date.now()) reports.delete(k);
  reports.set(ns, untilMs);
  if (reports.size > 64) reports.delete(reports.keys().next().value as string);
  if (deadReportsByModel.size > 500) deadReportsByModel.delete(deadReportsByModel.keys().next().value as string);
  if (reports.size >= 2 || !catalog.has(model)) globalDeadModels.set(model, untilMs);
}
function clearDeadReport(model: string, ns: string): void {
  const reports = deadReportsByModel.get(model);
  if (reports) {
    reports.delete(ns);
    if (reports.size === 0) deadReportsByModel.delete(model);
  }
  // Success clears only its own namespace (C03-H3): the global park
  // stands while another namespace's report still supports it.
  if (!reports || reports.size < 2) globalDeadModels.delete(model);
}
function isGloballyDead(id: string): boolean {
  const until = globalDeadModels.get(id);
  if (until === undefined) return false;
  if (until > 0 && until <= Date.now()) { globalDeadModels.delete(id); return false; }
  return true;
}
/** R4 F-01/M-2: ids admitted to the usage map while uncatalogued
 * (at most MODEL_USAGE_MAX_UNCATALOGUED) — the visibility budget.
 * A key is dropped when its map entry is evicted or the id enters
 * the catalog (see resolveUncataloguedModelKey). */
const uncataloguedUsageKeys = new Set<string>();
/** C03-L5: uncatalogued admission budget is per health namespace. */
const uncataloguedByNs = new Map<string, Set<string>>();
function uncataloguedSetFor(ns: string): Set<string> {
  let set = uncataloguedByNs.get(ns);
  if (!set) {
    if (uncataloguedByNs.size >= 256) uncataloguedByNs.delete(uncataloguedByNs.keys().next().value as string);
    set = new Set(); uncataloguedByNs.set(ns, set);
  }
  return set;
}

/** R4 MEMORY F-01 / S04 M-2: the model-usage map is bounded. A distinct
 * entry used to be created per distinct client-supplied model string,
 * forever (a 404 parked it dead forever, invisible to the UI). The map
 * holds at most 500 entries (oldest-first eviction) and at most 100
 * distinct UNCATALOGUED ids keep their own key — a new-but-legit model
 * or a typo stays visible in the usage report instead of vanishing
 * into one shared bucket, while a junk-id flood collapses into the
 * single 'unknown' bucket past that bound. The same scheme (via
 * resolveUncataloguedModelKey) is used by the router's usage map, so
 * the two maps can never disagree about which ids are visible. */
export const MODEL_USAGE_MAX_ENTRIES = 500;
export const MODEL_USAGE_MAX_UNCATALOGUED = 100;
export const MODEL_USAGE_UNKNOWN_BUCKET = 'unknown';

/** Map an arbitrary model id to the usage-map key it is tracked under:
 * catalog ids and `auto:*` pseudo-models keep their own key; an
 * uncatalogued id keeps its own key while fewer than
 * MODEL_USAGE_MAX_UNCATALOGUED distinct uncatalogued ids are already
 * admitted (tracked in `admittedUncatalogued`, one set per map), and
 * collapses into the shared 'unknown' bucket beyond that. Only ids
 * admitted WHILE uncatalogued consume the budget — an entry that was
 * once in the catalog but has since been pruned from it does not, so
 * catalog turnover can never hide a new uncatalogued model. An id that
 * enters the catalog drops out of the admitted set. `admit=false`
 * (peek reads) never admits a new id. Callers must delete a key from
 * the admitted set when its map entry is evicted. */
export function resolveUncataloguedModelKey(
  id: string,
  isKnown: (candidate: string) => boolean,
  admittedUncatalogued: Set<string>,
  admit = true,
): string {
  if (!id) return MODEL_USAGE_UNKNOWN_BUCKET;
  if (id === 'auto:smart' || id === 'auto:balanced' || id === 'auto:fast') return id;
  if (isKnown(id)) {
    admittedUncatalogued.delete(id);
    return id;
  }
  if (id === MODEL_USAGE_UNKNOWN_BUCKET) return MODEL_USAGE_UNKNOWN_BUCKET;
  if (admittedUncatalogued.has(id)) return id;
  if (!admit) return MODEL_USAGE_UNKNOWN_BUCKET;
  // Drop admissions for ids that have since entered the catalog, so a
  // stale admission never holds budget (cheap: the set holds <=100 ids).
  for (const k of [...admittedUncatalogued]) {
    if (isKnown(k)) admittedUncatalogued.delete(k);
  }
  if (admittedUncatalogued.size < MODEL_USAGE_MAX_UNCATALOGUED) {
    admittedUncatalogued.add(id);
    return id;
  }
  return MODEL_USAGE_UNKNOWN_BUCKET;
}

/** Test-only: replace the catalog with the given ids (source 'test'),
 * or null to drop the test entries again. Production never calls this. */
export function setCatalogIdsForTests(ids: string[] | null): void {
  catalogVersion++;
  for (const [id, entry] of [...catalog]) {
    if (entry.source === 'test') catalog.delete(id);
  }
  if (ids) {
    for (const id of ids) {
      if (!catalogAdmissionRefused(id)) catalog.set(id, { id, providers: ['test'], source: 'test' });
    }
  }
}

/** Test-only: how many entries the model-usage map currently holds. */
export function modelChainUsageCountForTests(): number {
  return usage.size;
}

/** Test-only: snapshot of the usage map's keys + the unknown bucket's day count. */
export function modelChainUsageSnapshotForTests(): { models: string[]; unknownDayCount: number } {
  return {
    models: [...usage.keys()],
    unknownDayCount: usage.get(MODEL_USAGE_UNKNOWN_BUCKET)?.dayCount ?? 0,
  };
}
let openRouterPoolDay: { dayKey: string; count: number; byNs: Record<string, number> } = { dayKey: '', count: 0, byNs: {} };

function todayKey(): string {
  // R5 H1 test seam: derived from Date.now(), not a bare new Date(),
  // so tests can advance the clock by stubbing Date.now. Behaviour in
  // production is identical.
  return new Date(Date.now()).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// A20 (M89): the OpenRouter shared-pool (50/day) counter, PERSISTED.
// It used to live only in memory and was incremented once per KEY
// ATTEMPT inside the route loop — a restart reset it to 0 while
// OpenRouter still counted the day's usage (gate passed, provider
// 429'd), and one model tried across 8 keys burned 8 of the 50 for
// attempts that may never have reached the provider. Now it is a
// Pacific-day-keyed file (data/openrouter-pool-day.json, same day-bucket
// pattern as keyState.ts) and increments once per SERVED request — on
// success, or on any provider HTTP response (see
// noteOpenRouterServedRequest, called from recordModelSuccess /
// recordModelFailure) — never per attempt, never on a transport error
// or a client-side timeout (no provider response happened).
// ---------------------------------------------------------------------------
const OPENROUTER_POOL_FILE = path.join(process.cwd(), 'data', 'openrouter-pool-day.json');

/** Pacific-day string 'YYYY-MM-DD' in America/Los_Angeles (local copy
 * of keyState.ts's pacificDayString — this file must not import
 * keyState, which imports from here). */
function pacificDayStringLocal(nowMs = Date.now()): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(nowMs));
  const get = (t: string) => parts.find((x) => x.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

let openRouterPoolLoaded = false;

/** C03-L4: namespace ids are hashed at rest; 'shared' stays plain. */
function poolNsKey(ns: string): string {
  return ns === 'shared' ? 'shared' : `h:${crypto.createHash('sha256').update(ns).digest('hex').slice(0, 24)}`;
}
function loadOpenRouterPoolDay(): void {
  if (openRouterPoolLoaded) return;
  openRouterPoolLoaded = true;
  try {
    const parsed: unknown = JSON.parse(readFileSyncCapped(OPENROUTER_POOL_FILE));
    if (isRecord(parsed) && typeof parsed.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.day)
      && typeof parsed.count === 'number' && Number.isFinite(parsed.count) && parsed.count >= 0 && parsed.count <= 100000) {
      const byNs: Record<string, number> = {};
      if (isRecord(parsed.byNs)) {
        for (const [k, v] of Object.entries(parsed.byNs).slice(0, 200)) {
          if (k.length <= 128 && typeof v === 'number' && Number.isFinite(v) && v >= 0) {
            const key = k === 'shared' || k.startsWith('h:') ? k : poolNsKey(k);
            byNs[key] = (byNs[key] ?? 0) + Math.floor(v);
          }
        }
      }
      // C03-L4: legacy file without byNs — seed shared from count so
      // the gate does not reset on upgrade.
      if (Object.keys(byNs).length === 0 && Math.floor(parsed.count) > 0) byNs.shared = Math.floor(parsed.count);
      openRouterPoolDay = { dayKey: parsed.day, count: Object.values(byNs).reduce((a, b) => a + b, 0), byNs };
    } else {
      console.error('[model-chain] OpenRouter pool file invalid — preserved, count NOT silently reset to a fresh pool without trace');
      preserveCorruptFile(OPENROUTER_POOL_FILE);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') { preserveCorruptFile(OPENROUTER_POOL_FILE); console.error('[model-chain] OpenRouter pool file corrupt — preserved:', err); }
  }
}

function saveOpenRouterPoolDay(): void {
  try {
    mkdirSync(path.dirname(OPENROUTER_POOL_FILE), { recursive: true });
    atomicWriteFileSync(OPENROUTER_POOL_FILE, JSON.stringify({ day: openRouterPoolDay.dayKey, count: openRouterPoolDay.count, byNs: openRouterPoolDay.byNs }));
  } catch (e: unknown) {
    console.error('[model-chain] Failed to persist OpenRouter pool day:', e);
  }
}

/** Count one served OpenRouter request against the shared 50/day pool.
 * Call only when the provider actually answered (success or an HTTP
 * error response). A new Pacific day resets the count to 0. */
export function noteOpenRouterServedRequest(namespace?: string): void {
  loadOpenRouterPoolDay();
  const today = pacificDayStringLocal();
  if (openRouterPoolDay.dayKey !== today) openRouterPoolDay = { dayKey: today, count: 0, byNs: {} };
  const ns = modelHealthNamespace(namespace);
  const key = poolNsKey(ns);
  if (!(key in openRouterPoolDay.byNs) && Object.keys(openRouterPoolDay.byNs).length >= 200) {
    const oldest = Object.keys(openRouterPoolDay.byNs).find((k) => k !== 'shared');
    if (oldest) delete openRouterPoolDay.byNs[oldest];
  }
  openRouterPoolDay.byNs[key] = (openRouterPoolDay.byNs[key] ?? 0) + 1;
  openRouterPoolDay.count = Object.values(openRouterPoolDay.byNs).reduce((a, b) => a + b, 0);
  // S04 M6: the same served request counts against the shared 20 RPM window.
  noteOpenRouterServedMinute(Date.now(), ns);
  saveOpenRouterPoolDay();
}

/** Test-only: today's persisted OpenRouter pool count (0 when the
 * stored day is not today). */
export function openRouterPoolCountForTests(): number {
  loadOpenRouterPoolDay();
  return openRouterPoolDay.dayKey === pacificDayStringLocal() ? (openRouterPoolDay.byNs[poolNsKey(modelHealthNamespace())] ?? 0) : 0;
}

/** Test-only: drop the in-memory pool cache (and the count) so the
 * next call re-reads data/openrouter-pool-day.json from disk — the
 * proof harness uses this to simulate a restart. Also clears the
 * shared per-minute window (S04 M6), which is part of the same pool
 * state. */
export function resetOpenRouterPoolDayForTests(): void {
  openRouterPoolDay = { dayKey: '', count: 0, byNs: {} };
  openRouterPoolLoaded = false;
  openRouterMinuteStampsByNs.clear();
}

/** True when the persisted OpenRouter shared pool is exhausted for
 * the current Pacific day. */
function openRouterPoolExhausted(namespace?: string): boolean {
  loadOpenRouterPoolDay();
  if (openRouterPoolDay.dayKey !== pacificDayStringLocal()) return false;
  const ns = modelHealthNamespace(namespace);
  return (openRouterPoolDay.byNs[poolNsKey(ns)] ?? 0) >= 50;
}

/** S04 M6: served OpenRouter requests in the last rolling minute,
 * SHARED across all :free models — the published 20 RPM limit is per
 * account, not per model, so per-model checks alone let a chain of N
 * models burst to 20*N/min before any 429 teaches it. In-memory
 * only: a 60 s window does not need to survive a restart the way the
 * persisted daily pool file does. */
const openRouterMinuteStampsByNs = new Map<string, number[]>();

/** S04 M6: count one served OpenRouter request against the shared
 * per-minute window. Called from noteOpenRouterServedRequest — the
 * single served-signal funnel (success or provider HTTP error, never
 * a 408/transport failure). */
function noteOpenRouterServedMinute(now: number, namespace?: string): void {
  const ns = modelHealthNamespace(namespace);
  const arr = (openRouterMinuteStampsByNs.get(ns) ?? []).filter((t) => now - t < 60000);
  arr.push(now);
  openRouterMinuteStampsByNs.set(ns, arr);
  if (openRouterMinuteStampsByNs.size > 500) openRouterMinuteStampsByNs.delete(openRouterMinuteStampsByNs.keys().next().value as string);
}

/** S04 M6: served OpenRouter requests in the current rolling minute. */
function openRouterMinuteServedCount(namespace?: string): number {
  const now = Date.now();
  const ns = modelHealthNamespace(namespace);
  const arr = (openRouterMinuteStampsByNs.get(ns) ?? []).filter((t) => now - t < 60000);
  openRouterMinuteStampsByNs.set(ns, arr);
  return arr.length;
}

/** Test-only: served OpenRouter requests in the current rolling minute. */
export function openRouterMinuteCountForTests(): number {
  return openRouterMinuteServedCount();
}

function isOpenRouterModel(id: string): boolean {
  return providerOf(id) === 'openrouter' || id.endsWith(':free');
}

/** R2P1 L3: is this usage entry's park still live? A 404 park
 * (deadUntil undefined) lasts the UTC day it was recorded; an RPD park
 * lasts until its own midnight-Pacific deadline, which can run up to
 * 8 h past the UTC rollover. A park past its deadline is not live —
 * the entry reads as fresh (see peekUsage). */
function isUsageParked(u: ModelUsage): boolean {
  if (!u.dead) return false;
  if (u.deadUntil !== undefined) return u.deadUntil > Date.now();
  return u.dayKey === todayKey();
}

function usageKeyFor(id: string, admit = true, namespace?: string): string {
  const ns = modelHealthNamespace(namespace);
  const resolved = resolveUncataloguedModelKey(id, (c) => catalog.has(c), uncataloguedSetFor(ns), admit);
  return ns === 'shared' ? resolved : `${ns}\u0000${resolved}`;
}
function getUsage(id: string, namespace?: string): ModelUsage {
  // R4 F-01: the key is bounded — an uncatalogued client-supplied id
  // keeps its own entry only within the shared uncatalogued budget,
  // otherwise it lands in the 'unknown' bucket (see
  // resolveUncataloguedModelKey). The map itself is capped at
  // MODEL_USAGE_MAX_ENTRIES with oldest-first eviction, so a junk-id
  // flood can never grow it without bound. Eviction prefers
  // uncatalogued (junk) entries, then the 'unknown' bucket, and only
  // as a last resort a catalog entry — a junk flood must never push
  // live models (and their 404 parks / cooldowns) out of the map.
  const key = usageKeyFor(id, true, namespace);
  const u = usage.get(key);
  const day = todayKey();
  if (!u || u.dayKey !== day) {
    const fresh: ModelUsage = { dayKey: day, dayCount: 0, minuteStamps: [], servedDayCount: 0, servedMinuteStamps: [], cooldownUntil: 0, dead: false };
    // S04 M3: a still-valid RPD park (deadUntil in the future, keyed to
    // midnight Pacific — up to 8 h after the UTC day rolls over) must
    // survive the UTC day change, exactly as peekUsage() already does.
    // Without this, any creating call (noteModelAttempt /
    // recordModel*()) in the 00:00 UTC → midnight-PT window cleared
    // the park and the model re-entered service early. The park's
    // label/state carries over; the day counters reset for the new day.
    if (u && u.dead && u.deadUntil && u.deadUntil > Date.now()) {
      fresh.dead = true;
      fresh.deadUntil = u.deadUntil;
      fresh.lastError = u.lastError;
      fresh.lastLimitKind = u.lastLimitKind;
      fresh.lastLimitAt = u.lastLimitAt;
    }
    if (!usage.has(key) && usage.size >= MODEL_USAGE_MAX_ENTRIES) {
      // Victim categories, in order: uncatalogued (junk), the shared
      // 'unknown' bucket, then catalog entries as a last resort.
      // R2P1 L3 + R2P2 S04 L1: WITHIN every category the victim must
      // not be parked (404/RPD) or cooling down (RPM/TPM) — that
      // record is what keeps a dead/walled model out of chains, and
      // evicting it re-admits the model against a wall it already
      // hit. The pass-1 fix applied this only to the last-resort
      // loop, so a parked model pruned from the catalog became the
      // FIRST eviction candidate via the uncatalogued loop. Prefer
      // the oldest unblocked entry in the earliest category that has
      // one; only when every entry is blocked does the oldest
      // blocked entry (earliest category first) go.
      const bare = (k: string): string => k.includes('\u0000') ? k.slice(k.indexOf('\u0000') + 1) : k;
      const categoryOf = (k: string): number =>
        bare(k) === MODEL_USAGE_UNKNOWN_BUCKET ? 1 : catalog.has(bare(k)) ? 2 : 0;
      const isBlocked = (k: string): boolean => {
        const entry = usage.get(k);
        return entry !== undefined && (isUsageParked(entry) || entry.cooldownUntil > Date.now());
      };
      let victim: string | undefined;
      let oldestBlocked: string | undefined;
      let oldestBlockedCategory = Infinity;
      for (let category = 0; category <= 2 && victim === undefined; category++) {
        for (const k of usage.keys()) {
          if (k === key || categoryOf(k) !== category) continue;
          if (isBlocked(k)) {
            if (category < oldestBlockedCategory) {
              oldestBlocked = k;
              oldestBlockedCategory = category;
            }
            continue;
          }
          victim = k;
          break;
        }
      }
      // C03-L5: never evict a parked/cooling entry — when every
      // entry is blocked the new record stays unstored (returned
      // fresh below) instead of dropping a live park.
      if (victim === undefined && oldestBlocked !== undefined) return fresh;
      if (victim !== undefined) {
        usage.delete(victim);
        const bareVictim = victim.includes('\u0000') ? victim.slice(victim.indexOf('\u0000') + 1) : victim;
        const victimNs = victim.includes('\u0000') ? victim.slice(0, victim.indexOf('\u0000')) : 'shared';
        uncataloguedByNs.get(victimNs)?.delete(bareVictim);
        uncataloguedUsageKeys.delete(bareVictim);
      }
    }
    usage.set(key, fresh);
    return fresh;
  }
  // LRU touch so eviction does not drop just-refreshed entries.
  usage.delete(key); usage.set(key, u);
  return u;
}

/** Non-creating read for status/health checks: modelChainStatus() and
 * isHealthy() iterate the WHOLE catalog, and a creating read would
 * churn the capped map — with a catalog larger than the cap, the loop
 * would evict and recreate every entry (including a just-parked
 * model's 404 park) before reading it. A missing entry reads as a
 * fresh, healthy record without being stored.
 * R5 H1: a STALE-dated stored entry reads as fresh too (dayCount 0,
 * no cooldown, not dead) — the day rolls over on READ, not only on
 * the creating getUsage() call. Before this, a model that hit its
 * per-model daily cap (or 404-parked) never re-entered any chain on
 * the next day: recovery required an attempt, and an attempt required
 * health, so the model stayed excluded until a server restart. One
 * exception: a still-valid RPD park (deadUntil in the future) is
 * keyed to midnight Pacific, up to 8h after the UTC day rolls over —
 * it stays parked until its own deadline, not the UTC date change. */
function peekUsage(id: string, namespace?: string): ModelUsage {
  const ns = modelHealthNamespace(namespace);
  const admitted = uncataloguedByNs.get(ns) ?? new Set<string>();
  const resolved = resolveUncataloguedModelKey(id, (candidate) => catalog.has(candidate), admitted, false);
  if (resolved === MODEL_USAGE_UNKNOWN_BUCKET && id !== MODEL_USAGE_UNKNOWN_BUCKET && !admitted.has(id)) {
    return { dayKey: todayKey(), dayCount: 0, minuteStamps: [], servedDayCount: 0, servedMinuteStamps: [], cooldownUntil: 0, dead: false };
  }
  const key = usageKeyFor(id, false, namespace);
  const stored = usage.get(key);
  if (!stored) return { dayKey: todayKey(), dayCount: 0, minuteStamps: [], servedDayCount: 0, servedMinuteStamps: [], cooldownUntil: 0, dead: false };
  if (stored.dayKey !== todayKey() && !(stored.dead && stored.deadUntil && stored.deadUntil > Date.now())) {
    return { dayKey: todayKey(), dayCount: 0, minuteStamps: [], servedDayCount: 0, servedMinuteStamps: [], cooldownUntil: 0, dead: false };
  }
  return stored;
}

/** R2P2 S04 L5: true while a model's recorded park (404/RPD) or
 * cooldown (RPM/TPM/5xx) is still live — callers with a fallback
 * (the Decisions API) skip straight to it instead of paying for
 * doomed attempts against a wall already recorded here. */
export function isModelParkedOrCoolingDown(id: string, namespace?: string): boolean {
  if (isGloballyDead(id)) return true;
  const u = peekUsage(id, namespace);
  return isUsageParked(u) || u.cooldownUntil > Date.now();
}

/** Test-only: forget one model's usage record (park/cooldown/counters). */
export function clearModelUsageForTests(id: string): void {
  for (const k of [...usage.keys()]) if (k === id || k.endsWith(`\u0000${id}`)) usage.delete(k);
  uncataloguedUsageKeys.delete(id);
  for (const set of uncataloguedByNs.values()) set.delete(id);
  globalDeadModels.delete(id);
  deadReportsByModel.delete(id);
}

/** Test-only: attempts counted for one model today (noteModelAttempt). */
export function modelAttemptCountForTests(id: string): number {
  return peekUsage(id).dayCount;
}

function pruneMinuteStamps(u: ModelUsage, now: number): void {
  u.minuteStamps = u.minuteStamps.filter((t) => now - t < 60000);
}

/** S04 M5: drop served-request stamps older than the rolling 60 s window. */
function pruneServedStamps(u: ModelUsage, now: number): void {
  u.servedMinuteStamps = u.servedMinuteStamps.filter((t) => now - t < 60000);
}

/** S04 M5: count one request the provider actually answered (success
 * or an HTTP error response — the same served rule as the persisted
 * OpenRouter pool counter). Timeouts (408) and transport failures
 * (no status) never reached the provider and do not count. */
function noteServedRequest(u: ModelUsage, now: number): void {
  pruneServedStamps(u, now);
  u.servedMinuteStamps.push(now);
  u.servedDayCount++;
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------
function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

async function fetchFreeLLMAPI(deadlineMs?: number): Promise<string[]> {
  const baseUrl = validateFreeLlmApiUrl(process.env.FREE_LLM_API_URL);
  const apiKey = process.env.FREE_LLM_API_KEY || '';
  if (!baseUrl || !apiKey) return [];
  const res = await fetch(`${baseUrl}/models`, {
    redirect: 'manual',
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(Math.max(1, Math.min(20000, (deadlineMs ?? Date.now() + 20000) - Date.now()))),
  });
  if (!res.ok) throw new Error(`FreeLLMAPI /v1/models HTTP ${String(res.status)}`);
  const body: unknown = JSON.parse(await readCappedBodyTextOrThrow(res, CATALOG_FETCH_MAX_BYTES, 'FreeLLMAPI catalog response'));
  const data = isRecord(body) && Array.isArray(body.data) ? body.data : [];
  return data
    .map((m) => (isRecord(m) && typeof m.id === 'string' ? m.id : ''))
    .filter(Boolean);
}

async function fetchOpenRouter(deadlineMs?: number): Promise<Array<{ id: string; contextLength?: number }>> {
  const res = await fetch('https://openrouter.ai/api/v1/models', {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(Math.max(1, Math.min(20000, (deadlineMs ?? Date.now() + 20000) - Date.now()))),
  });
  if (!res.ok) throw new Error(`OpenRouter /v1/models HTTP ${String(res.status)}`);
  const body: unknown = JSON.parse(await readCappedBodyTextOrThrow(res, CATALOG_FETCH_MAX_BYTES, 'OpenRouter catalog response'));
  const all = isRecord(body) && Array.isArray(body.data) ? body.data : [];
  return all.flatMap((m): Array<{ id: string; contextLength?: number }> => {
    if (!isRecord(m) || typeof m.id !== 'string' || !m.id.endsWith(':free')) return [];
    return [{ id: m.id, contextLength: typeof m.context_length === 'number' && Number.isFinite(m.context_length) ? Math.max(0, Math.min(10_000_000, Math.floor(m.context_length))) : undefined }];
  });
}

// Live Gemini discovery, reusing the proven endpoint/filter from
// fetchLiveProviderModels (apiOrchestrator.ts): GET /v1beta/models with any
// one Gemini key, keep only models that support generateContent, drop the
// retired 1.0/1.5 generations, strip the `models/` prefix. Exclusion of
// paid/media models happens at ingestion (isModelExcluded), not here.
export async function fetchGeminiModels(apiKey: string, deadlineMs?: number): Promise<string[]> {
  // ORC-M6: follow nextPageToken — the old single fetch silently dropped
  // every model past the first page (the live list is ~100+ models, and
  // the API pages at 50 by default). Safety cap: 10 pages.
  const ids: string[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 10; page++) {
    if (deadlineMs !== undefined && Date.now() >= deadlineMs) break;
    const url = `https://generativelanguage.googleapis.com/v1beta/models?pageSize=100${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
    const res = await fetch(url, {
      redirect: 'manual',
      headers: { Accept: 'application/json', 'x-goog-api-key': apiKey },
      signal: AbortSignal.timeout(Math.max(1, Math.min(20000, (deadlineMs ?? Date.now() + 20000) - Date.now()))),
    });
    if (!res.ok) throw new Error(`Gemini /v1beta/models HTTP ${String(res.status)}`);
    const body: unknown = JSON.parse(await readCappedBodyTextOrThrow(res, CATALOG_FETCH_MAX_BYTES, 'Gemini catalog response'));
    const models = isRecord(body) && Array.isArray(body.models) ? body.models : [];
    // STEP 16 (a): NO cap on the live list. The old `.slice(0, 25)` silently
    // dropped any free model past position 25. Paid/retired models are
    // dropped at ingestion (isModelExcluded in refreshCatalog), never by
    // position, so the full live list is safe to keep.
    ids.push(...models
      .filter((m): m is Record<string, unknown> =>
        isRecord(m) &&
        Array.isArray(m.supportedGenerationMethods) &&
        m.supportedGenerationMethods.includes('generateContent'),
      )
      .map((m) => (typeof m.name === 'string' ? m.name.replace(/^models\//, '') : ''))
      .filter((id) => id && !/^gemini-(1\.0|1\.5)(-|$)/.test(id)));
    pageToken = isRecord(body) && typeof body.nextPageToken === 'string' && body.nextPageToken ? body.nextPageToken : undefined;
    if (!pageToken) break;
  }
  return ids;
}

// R1 M2 — owner filter for the two JSON key stores. Mirrors
// isRouterKeyVisibleTo in server/router/keys.ts; modelChain must not
// import keys.ts (keys.ts imports classifyRateLimit from here), so the
// rule lives here too — keep the two in sync. Env keys stay shared
// (server-wide by design: the operator's env lists). A dashboard /
// secrets-pool key is usable by the pairing that added it, and an
// unstamped key (addedBy null — added before stamps existed) belongs
// to the legacy owner: reachable by 'legacy' and by any owner pairing
// (ownerMatches — an owner pairing claims the legacy slot), never by
// a non-owner pairing.
// R3 L1: fail-closed — without an owner the JSON stores are env-only.
// No owner threaded (server-side callers such as refreshCatalog) keeps
// the old unfiltered pool ONLY when they pass { unfiltered: true }
// explicitly; a per-turn read that forgets its ownerKey must never
// spend another pairing's dashboard/secrets key.
function isStoreKeyVisibleToOwner(addedBy: string | null, ownerKey: string | undefined, unfiltered = false, googleSub?: string | null, entryGoogleSub?: string | null): boolean {
  if (unfiltered) return true;
  // Google sign-in (2026-12-06): a key stamped with a Firebase uid
  // belongs to that account alone — fail closed without a matching uid.
  if (entryGoogleSub) return googleSub != null && entryGoogleSub === googleSub;
  if (ownerKey === undefined) return false;
  if (addedBy === null || addedBy === 'legacy') return isOwnerPairing(ownerKey); // B02-H1
  return addedBy === ownerKey;
}

// Keys for a provider from EVERY store the app uses — env lists, the
// dashboard pool (data/router-keys.json) and the synced secrets pool
// (.secrets.json) — not env alone. modelChain must not import keys.ts
// (keys.ts imports classifyRateLimit from here), so the two JSON stores are
// read directly. Values are used only to call Google's model list; they are
// never logged or persisted.
// R1 M2: when the caller's ownerKey is threaded, the JSON stores are
// filtered by addedBy (env keys stay shared) — a second pairing's
// turns can no longer burn the owner's dashboard/secrets keys.
/** R2-P2-S05-M4: a provider key WITH its accounting identity. Voice
 * paths used to receive bare values and attribute every key to the
 * caller's uid — an env/shared key's cooldown/disable/budget then
 * landed in the caller's namespace, never the shared one the router
 * consults. `ownerUid` is undefined for env/unstamped (shared
 * namespace) and the stamped/pool uid otherwise. */
export interface ProviderKeyDescriptor {
  value: string;
  ownerUid?: string;
  projectId?: string;
  group?: string;
  source: 'env' | 'dashboard' | 'secrets' | 'pool';
}

async function readProviderKeyDescriptorsFromStores(provider: 'gemini' | 'groq' | 'openrouter', ownerKey?: string, opts?: { unfiltered?: boolean; googleSub?: string | null; envOnly?: boolean }): Promise<ProviderKeyDescriptor[]> {
  const out: ProviderKeyDescriptor[] = [];
  const add = (v: string | undefined, desc: Omit<ProviderKeyDescriptor, 'value'>) => {
    const clean = (v || '').trim();
    if (!clean) return;
    const existing = out.find((d) => d.value === clean);
    if (existing) {
      // Prefer caller's owned copy over env/shared (namespace isolation).
      if (desc.ownerUid && !existing.ownerUid) Object.assign(existing, desc);
      return;
    }
    out.push({ value: clean, ...desc });
  };
  // Operator env keys are owner-only (Pass1 A02-H1): unfiltered
  // server-side catalog reads and owner pairings only.
  if (opts?.unfiltered || opts?.envOnly || (ownerKey !== undefined && isOwnerPairing(ownerKey))) {
    for (const k of envProviderKeys(provider)) add(k, { source: 'env' });
  }
  if (opts?.envOnly) return filterDisabledDescriptors(provider, out);
  // C03-M6: bounded reads (size + entry caps, like readSecretsPool)
  // and disabled/inactive rows never handed out.
  const readCappedJsonArray = async (file: string): Promise<unknown[]> => {
    const stat = await fs.stat(file).catch(() => null);
    if (!stat || stat.size > 4_000_000) return [];
    const parsed: unknown = JSON.parse(await fs.readFile(file, 'utf-8'));
    return Array.isArray(parsed) ? parsed.slice(0, 1000) : [];
  };
  try {
    const parsed = await readCappedJsonArray(path.join(DATA_DIR, 'router-keys.json'));
    if (Array.isArray(parsed)) {
      for (const s of parsed) {
        if (isRecord(s) && s.provider === provider && typeof s.key === 'string'
          && s.disabled !== true && s.isActive !== false && s.status !== 'disabled'
          && isStoreKeyVisibleToOwner(typeof s.addedBy === 'string' ? s.addedBy : null, ownerKey, opts?.unfiltered, opts?.googleSub, typeof s.googleSub === 'string' ? s.googleSub : null)) {
          add(s.key, {
            source: 'dashboard',
            ...(typeof s.googleSub === 'string' && s.googleSub ? { ownerUid: s.googleSub } : {}),
            ...(typeof s.projectId === 'string' && s.projectId ? { projectId: s.projectId } : {}),
            ...(typeof s.group === 'string' && s.group ? { group: s.group } : {}),
          });
        }
      }
    }
  } catch { /* no dashboard keys yet */ }
  try {
    const parsed = await readCappedJsonArray(path.join(process.cwd(), '.secrets.json'));
    if (Array.isArray(parsed)) {
      for (const s of parsed) {
        if (isRecord(s) && s.provider === provider && s.isActive !== false && s.disabled !== true && s.status !== 'disabled' && typeof s.apiKey === 'string'
          && isStoreKeyVisibleToOwner(typeof s.addedBy === 'string' ? s.addedBy : null, ownerKey, opts?.unfiltered, opts?.googleSub, typeof s.googleSub === 'string' ? s.googleSub : null)) {
          add(s.apiKey, {
            source: 'secrets',
            ...(typeof s.googleSub === 'string' && s.googleSub ? { ownerUid: s.googleSub } : {}),
            ...(typeof s.projectId === 'string' && s.projectId ? { projectId: s.projectId } : {}),
            ...(typeof s.group === 'string' && s.group ? { group: s.group } : {}),
          });
        }
      }
    }
  } catch { /* no secrets pool yet */ }
  // Google sign-in (2026-12-06): the signed-in account's own Firestore
  // pool keys (decrypted in memory only, for this call path).
  // F12b: a failed pool read is NOT an empty pool — readPoolKeysForCall
  // throws the coded KEY_POOL_READ_FAILED error after retries, and it
  // propagates unchanged from here so callers can tell "pool read
  // failed" from "pool empty" (a missing/empty pool doc still returns
  // [] — no error, no seeding, identical to before). Callers that must
  // degrade (refreshCatalog's live-discovery step) catch the coded
  // error explicitly; per-turn paths surface it honestly at the gate
  // instead of listing/seeding as if the pool were empty. No key
  // material is ever in the error.
  if (opts?.googleSub) {
    for (const row of await readPoolKeysForCall(opts.googleSub, provider)) {
      add(row.apiKey, {
        source: 'pool',
        ownerUid: opts.googleSub,
        ...(row.projectId ? { projectId: row.projectId } : {}),
        ...(row.group ? { group: row.group } : {}),
      });
    }
  }
  return filterDisabledDescriptors(provider, out);
}

/** C03-M6: overlay persisted disabled state (data/key-state.json,
 * read directly — keyState imports this module) so voice/decision/
 * discovery callers never receive a disabled key. Bounded read;
 * a missing/corrupt file filters nothing (other gates still apply). */
async function filterDisabledDescriptors(
  provider: 'gemini' | 'groq' | 'openrouter',
  descriptors: ProviderKeyDescriptor[],
): Promise<ProviderKeyDescriptor[]> {
  if (!descriptors.length) return descriptors;
  try {
    const file = path.join(DATA_DIR, 'key-state.json');
    const stat = await fs.stat(file).catch(() => null);
    if (!stat || stat.size > 4_000_000) return descriptors;
    const parsed: unknown = JSON.parse(await fs.readFile(file, 'utf-8'));
    const entries = isRecord(parsed) && isRecord(parsed.entries) ? parsed.entries : null;
    if (!entries) return descriptors;
    return descriptors.filter((d) => {
      const fp = crypto.createHash('sha256').update(d.value.trim()).digest('hex');
      const key = d.ownerUid ? `${d.ownerUid}:${provider}:${fp}` : `${provider}:${fp}`;
      const entry = entries[key];
      return !(isRecord(entry) && entry.status === 'disabled');
    });
  } catch {
    return descriptors;
  }
}

/**
 * Voice calling (TTS + Live proxy) reads the Gemini pool through here —
 * env lists, the dashboard pool and the synced secrets pool, deduped.
 * Values are used only to call Google; they are never logged or sent to
 * a client. The Live proxy must use this list + keyState, never the
 * single-key client in geminiService.ts.
 * R1 M2: pass the caller's ownerKey to scope the JSON stores to their
 * own keys (+ shared env keys); without it the pool is env-only
 * (R3 L1 — fail-closed, unless { unfiltered: true } is passed).
 * F12b: when a googleSub is passed, a Firestore pool-read failure
 * propagates as the coded KEY_POOL_READ_FAILED error — never an empty
 * list — so the caller can tell "pool read failed" from "pool empty".
 */
export async function listProviderKeys(provider: 'gemini' | 'groq', ownerKey?: string, opts?: { unfiltered?: boolean; googleSub?: string | null; envOnly?: boolean }): Promise<string[]> {
  return (await readProviderKeyDescriptorsFromStores(provider, ownerKey, opts)).map((d) => d.value);
}

/** R2-P2-S05-M4: descriptor form of listProviderKeys — voice paths
 * account each key in its OWN namespace (see ProviderKeyDescriptor). */
export async function listProviderKeyDescriptors(provider: 'gemini' | 'groq', ownerKey?: string, opts?: { unfiltered?: boolean; googleSub?: string | null; envOnly?: boolean }): Promise<ProviderKeyDescriptor[]> {
  return readProviderKeyDescriptorsFromStores(provider, ownerKey, opts);
}

/**
 * Gemini keys from EVERY store (env lists, dashboard pool, secrets pool) —
 * the voice Live proxy's key list. Same source as the chat chain, so a key
 * added in any store works for live calls too. Values are used only to call
 * Google; they are never logged, persisted, or sent to a client.
 * R1 M2: pass the caller's ownerKey (see listProviderKeys).
 * R3 L1: without an ownerKey the pool is env-only unless
 * { unfiltered: true } is passed (server-side catalog reads only).
 * F12b: when a googleSub is passed, a Firestore pool-read failure
 * propagates as the coded KEY_POOL_READ_FAILED error — never an empty
 * list — so the caller can tell "pool read failed" from "pool empty".
 */
export async function readGeminiKeysFromStores(ownerKey?: string, opts?: { unfiltered?: boolean; googleSub?: string | null; envOnly?: boolean }): Promise<string[]> {
  return (await readProviderKeyDescriptorsFromStores('gemini', ownerKey, opts)).map((d) => d.value);
}

/** R2-P2-S05-M4: descriptor form for the voice Live proxy. */
export async function readGeminiKeyDescriptorsFromStores(ownerKey?: string, opts?: { unfiltered?: boolean; googleSub?: string | null; envOnly?: boolean }): Promise<ProviderKeyDescriptor[]> {
  return readProviderKeyDescriptorsFromStores('gemini', ownerKey, opts);
}

// Configured-provider free models.
//
// The live catalogs (FreeLLMAPI + OpenRouter) never list Gemini models —
// Gemini's free tier is served directly by Google, not through OpenRouter's
// free list. So when the user has configured keys for a provider, that
// provider's DOCUMENTED free models are added to the catalog (source:
// 'configured'). These are the free tiers verified 2026-11-27, not guesses:
// Gemini (free tier, per-project quotas, no billing): hydrogen, 3.8/3.6
// flash, 3.5/3.1 flash-lite, 2.5-flash-lite where served, gemma.
// (2.5-pro / 2.5-flash were retired 1 Dec 2026 — see EXCLUDED above.)
// Groq (free, per-organization caps): gpt-oss-120b/20b, qwen3.8-27b.
// They are scored by the same FAMILY_SCORES, subject to the same paid/
// retired blocklist, and marked unhealthy on 429 like any other model.
// Without a key for a provider, its models never enter the catalog —
// the chain can only route to providers the user actually configured.
// EMBEDDINGS: gemini-embedding-001 / gemini-embedding-2 are registered
// here so the catalog lists them when Gemini is configured, but they are
// NON-GENERATIVE — getChainForTask() / verifyLive() never route them
// into a text chain (see isNonGenerativeModel). Free tier (user's own
// AI Studio rate-limits table, his account, no billing, 2026-12-03):
// 100 RPM / 30,000 TPM / 1,000 RPD for both embedding models.
// Exported so tests can pin the roster (test-r3-routing-fixes.ts),
// like CURATED_PROVIDER_MODELS in apiOrchestrator.ts.
export const CONFIGURED_FREE_MODELS: Array<{ id: string; providers: string[]; envVar: string }> = [
  { id: 'gemini-4-hydrogen', providers: ['gemini'], envVar: 'GEMINI_API_KEYS' },
  { id: 'gemini-3.8-flash', providers: ['gemini'], envVar: 'GEMINI_API_KEYS' },
  { id: 'gemini-3.6-flash', providers: ['gemini'], envVar: 'GEMINI_API_KEYS' },
  { id: 'gemini-3.5-flash-lite', providers: ['gemini'], envVar: 'GEMINI_API_KEYS' },
  { id: 'gemini-3.1-flash-lite', providers: ['gemini'], envVar: 'GEMINI_API_KEYS' },
  { id: 'gemini-2.5-flash-lite', providers: ['gemini'], envVar: 'GEMINI_API_KEYS' },
  { id: 'gemma-3-27b-it', providers: ['gemini'], envVar: 'GEMINI_API_KEYS' },
  { id: 'gemini-embedding-001', providers: ['gemini'], envVar: 'GEMINI_API_KEYS' },
  { id: 'gemini-embedding-2', providers: ['gemini'], envVar: 'GEMINI_API_KEYS' },
  { id: 'openai/gpt-oss-120b', providers: ['groq'], envVar: 'GROQ_API_KEYS' },
  { id: 'openai/gpt-oss-20b', providers: ['groq'], envVar: 'GROQ_API_KEYS' },
  { id: 'qwen/qwen3.8-27b', providers: ['groq'], envVar: 'GROQ_API_KEYS' },
  // R2P1 M2: the OpenRouter auto-router id. It is a first-class callable
  // id everywhere else (headliner pick in both picker lists, cold-boot
  // default for env OpenRouter keys) but it is NEVER in the live
  // catalog — fetchOpenRouter admits only ids ending in ':free', and
  // 'openrouter/free' does not end in ':free'. So on a warm server the
  // explicit-model liveness gate dropped it silently and the turn ran a
  // different model with no warning. Seeding it here as a synthetic
  // 'configured' entry (provider openrouter) makes every liveness-gated
  // path (isModelLive, verifyLive, isSelectableFreeModel, chain
  // building) treat it uniformly. It carries no FAMILY_SCORES entry
  // (default 50, tier 3), so it sits at the tail of a chain as a
  // failover, never ahead of a scored model — and the refresh prune
  // drops it on every refresh (the live list never contains it) right
  // before this seeder re-adds it, so it is present exactly when
  // OpenRouter keys exist.
  { id: 'openrouter/free', providers: ['openrouter'], envVar: 'OPENROUTER_API_KEYS' },
  // R3: qwen/qwen3-32b REMOVED — Groq shut it down 17 Jul 2026
  // (replacement openai/gpt-oss-120b, already in the list above).
  // It 404s on free/developer tiers, so it must not be seeded into
  // any catalog, picker, or chain. (Was here per R2 F5; the id was
  // already dead when R2 verified the picker against the repo's own
  // record instead of Groq's live deprecation list.)
];

// Exported so tests can pin the seeding rule (test-pool-key-catalog-seed.ts),
// like CONFIGURED_FREE_MODELS above.
export async function seedConfiguredProviderModels(skipGemini = false): Promise<number> {
  catalogVersion++;
  let added = 0;
  // A provider counts as configured when a key exists in ANY store (env,
  // dashboard Keys tab, or the synced secrets pool) — env-only gating hid
  // Gemini entirely when the user's keys lived only in the dashboard.
  // R3 L1: this is a server-side catalog read, not a per-turn read, so
  // it passes the explicit { unfiltered: true } flag.
  const [geminiKeys, groqKeys, openRouterKeys] = await Promise.all([
    listProviderKeys('gemini', undefined, { unfiltered: true }),
    listProviderKeys('groq', undefined, { unfiltered: true }),
    readProviderKeyDescriptorsFromStores('openrouter', undefined, { unfiltered: true }),
  ]);
  // Per-login pools (2026-12-06): pool keys live in Firestore under each
  // user's uid, invisible to this uid-less server-side read — so a user
  // whose keys live ONLY in their pool would never seed their provider's
  // models, and every turn would fail with an empty chain ("provider
  // error") before any call to Google. The catalog is a global model
  // list, not a capability grant: the per-turn key check (an empty
  // activePool ends the turn with the honest NO_PROVIDER_KEYS message,
  // before any chain is built) is what enforces access, so seeding the
  // configured ids when the pool store is available is safe — a caller
  // without keys still fails closed with "no keys", never with another
  // user's key. (OpenRouter needs no seeding here: its live list is
  // fetched keyless.)
  const poolStoreAvailable = isPoolStoreAvailable();
  const hasGemini = geminiKeys.length > 0 || poolStoreAvailable;
  const hasGroq = groqKeys.length > 0 || poolStoreAvailable;
  // C03-M5: seeded solely on pool-store existence = unkeyed seed.
  const unkeyedSeed = (envVar: string): boolean => poolStoreAvailable && (
    (envVar === 'GEMINI_API_KEYS' && geminiKeys.length === 0)
    || (envVar === 'GROQ_API_KEYS' && groqKeys.length === 0)
    || (envVar === 'OPENROUTER_API_KEYS' && openRouterKeys.length === 0));
  // R2P1 M2 + R2P2 S04 M2: OpenRouter counts as configured from ANY
  // store (env, dashboard Keys tab, secrets pool) or a per-login
  // pool — the pass-1 fix read env + pool only, so a dashboard-only
  // OpenRouter key on a no-Firestore deployment never seeded the
  // synthetic openrouter/free entry and the explicit auto-router
  // request was silently dropped on a warm catalog.
  const hasOpenRouter = openRouterKeys.length > 0 || poolStoreAvailable;
  for (const m of CONFIGURED_FREE_MODELS) {
    if (isModelExcluded(m.id)) continue;
    const configuredNow = (m.envVar === 'GEMINI_API_KEYS' && hasGemini) || (m.envVar === 'GROQ_API_KEYS' && hasGroq) || (m.envVar === 'OPENROUTER_API_KEYS' && hasOpenRouter);
    if (!configuredNow) {
      const existing = catalog.get(m.id);
      if (existing && existing.source === 'configured') {
        existing.providers = existing.providers.filter((pr) => !m.providers.includes(pr));
        if (existing.providers.length === 0) catalog.delete(m.id);
      }
      continue;
    }
    // When the live Gemini fetch succeeded, its list is authoritative —
    // the hardcoded Gemini ids are a fallback only, so skip them here.
    // EXCEPT non-generative models (embeddings): live discovery lists
    // only generateContent models, so it can never see them — they must
    // always seed from this list when Gemini is configured, or the
    // registry would lose them on every successful live refresh.
    if (skipGemini && m.envVar === 'GEMINI_API_KEYS' && !isNonGenerativeModel(m.id)) continue;
    const configured = (m.envVar === 'GEMINI_API_KEYS' && hasGemini) || (m.envVar === 'GROQ_API_KEYS' && hasGroq) || (m.envVar === 'OPENROUTER_API_KEYS' && hasOpenRouter);
    if (!configured) continue;
    const existing = catalog.get(m.id);
    if (!existing) {
      if (catalogAdmissionRefused(m.id)) continue;
      catalog.set(m.id, { id: m.id, providers: [...m.providers].slice(0, CATALOG_MAX_PROVIDERS), source: 'configured', ...(unkeyedSeed(m.envVar) ? { seededUnkeyed: true } : {}) });
      added++;
    } else {
      for (const p of m.providers) pushCatalogProvider(existing, p);
      if (!unkeyedSeed(m.envVar)) delete existing.seededUnkeyed;
    }
  }
  return added;
}

/** Canonical catalog `source` value for a provider name. */
function sourceForProvider(provider: string): string | undefined {
  if (provider === 'gemini') return 'gemini-live';
  if (provider === 'freellmapi') return 'freellmapi';
  if (provider === 'openrouter') return 'openrouter';
  return undefined;
}

/** S04 M2: drop `provider` from every catalog entry the fresh `kept`
 * list no longer contains. `providers[]` is append-only everywhere
 * else, and `source` is single-valued (later sources overwrite it),
 * so the old source-based prune (`entry.source === 'openrouter'`)
 * never fired for a model also listed by another source — the dead
 * provider stayed in `providers[]` forever, and `providerOf()` /
 * caps / provider-filtered chains kept routing to it. An entry whose
 * last provider drops is deleted whole; otherwise its `source` is
 * re-pointed at a provider it still has. Runs only on a successful
 * fetch, like the old prune, so a failed fetch never wipes anything. */
function pruneStaleProvider(provider: string, kept: Set<string>): void {
  for (const [id, entry] of [...catalog]) {
    if (!entry.providers.includes(provider) || kept.has(id)) continue;
    entry.providers = entry.providers.filter((p) => p !== provider);
    if (entry.providers.length === 0) {
      catalog.delete(id);
      continue;
    }
    if (entry.source === sourceForProvider(provider)) {
      entry.source = sourceForProvider(entry.providers[0]) ?? entry.source;
    }
  }
}

type RefreshCounts = { freellmapi: number; openrouter: number; geminiLive: number; total: number; live: boolean };
let refreshCatalogInFlight: Promise<RefreshCounts> | null = null;
let refreshInFlightIdentity = '';
/** C03-M4: at most ONE queued follow-up; latest identity wins. */
let queuedRefresh: { promise: Promise<RefreshCounts>; ownerKey?: string; googleSub?: string | null } | null = null;
let lastRefreshCompletedAt = 0;
export function refreshCatalog(ownerKey?: string, googleSub?: string | null): Promise<RefreshCounts> {
  const identity = `${ownerKey ?? ''}\u0000${googleSub ?? ''}`;
  if (refreshCatalogInFlight) {
    if (identity === refreshInFlightIdentity && (ownerKey || googleSub)) return refreshCatalogInFlight; // identity-less (key-add) must queue a follow-up: in-flight may predate the new key
    if (queuedRefresh) {
      queuedRefresh.ownerKey = ownerKey;
      queuedRefresh.googleSub = googleSub;
      return queuedRefresh.promise;
    }
    const promise = refreshCatalogInFlight.then(() => {
      const q = queuedRefresh;
      queuedRefresh = null;
      return refreshCatalog(q?.ownerKey, q?.googleSub);
    });
    queuedRefresh = { promise, ownerKey, googleSub };
    return promise;
  }
  refreshInFlightIdentity = identity;
  refreshCatalogInFlight = refreshCatalogInner(ownerKey, googleSub)
    .finally(() => { refreshCatalogInFlight = null; refreshInFlightIdentity = ''; lastRefreshCompletedAt = Date.now(); });
  return refreshCatalogInFlight;
}
/** C03-M4: ms since last completed refresh (route throttle seam). */
export function catalogRefreshAgeMs(): number {
  return lastRefreshCompletedAt ? Date.now() - lastRefreshCompletedAt : Number.POSITIVE_INFINITY;
}
async function refreshCatalogInner(ownerKey?: string, googleSub?: string | null): Promise<RefreshCounts> {
  // C03-M4: overall 60 s deadline across all provider fetches.
  const refreshDeadlineMs = Date.now() + 60_000;
  const counts = { freellmapi: 0, openrouter: 0, geminiLive: 0, total: 0 };
  const sources: string[] = [];
  // Live Gemini discovery FIRST: the live list is authoritative for which
  // Gemini ids exist today; CONFIGURED_FREE_MODELS below is only a fallback
  // when this fetch returns nothing (no key, or Google unreachable).
  let liveGeminiIds: string[] = [];
  let keptGeminiCount = 0;
  try {
    // SEC-L8 (full-code audit, Phase 2): the discovery fetch must not
    // burn another pairing's key. listProviderKeys puts the
    // shared env keys first, then the requesting owner's own store keys
    // (owner-scoped, never unfiltered) — so geminiKeys[0] is an env key
    // when one exists, else the requester's own key. A server-side
    // refresh with no requester (boot / 24 h timer) sees env keys only
    // and skips the live fetch when there is no env key, instead of
    // spending the first key in the whole pool.
    const geminiKeys = await listProviderKeys('gemini', ownerKey, { googleSub, envOnly: ownerKey === undefined && !googleSub });
    if (geminiKeys.length) {
      let lastErr: unknown = null;
      for (const k of geminiKeys.slice(0, 3)) {
        try { liveGeminiIds = await fetchGeminiModels(k, refreshDeadlineMs); lastErr = null; break; }
        catch (e) { lastErr = e; }
      }
      if (lastErr) throw lastErr;
      let excluded = 0; let admissionRefused = 0;
      const keptGemini = new Set<string>();
      for (const id of liveGeminiIds) {
        // R2P1 L1: an expired time-limited free id is dropped at
        // ingestion like a paid/retired one — it must not re-enter the
        // catalog from a stale live list past its free window.
        if (!isFreeAllowlistedModel(id) || isExpiredFreeModel(id) || expectedProviderForModelId(id) !== 'gemini') { excluded++; continue; }
        if (catalogAdmissionRefused(id)) { excluded++; admissionRefused++; continue; }
        keptGemini.add(id);
        const prev = catalog.get(id) || { id, providers: [], source: 'gemini-live' };
        pushCatalogProvider(prev, 'gemini');
        prev.source = 'gemini-live';
        catalog.set(id, prev);
      }
      counts.geminiLive = keptGemini.size;
      if (excluded) console.log(`[model-chain] Gemini live: dropped ${String(excluded)} paid/retired models`);
      // R2P1 L4: a source counts as live only when it admitted at
      // least one USABLE model — a list of only excluded/expired ids
      // admits zero, so it must not re-stamp the catalog as fresh.
      keptGeminiCount = keptGemini.size;
      if (keptGemini.size) sources.push('gemini-live');
      // Prune stale live entries the new list no longer contains —
      // provider-based (S04 M2), so a model also listed by another
      // source loses only its 'gemini' provider instead of vanishing
      // whole or keeping a dead provider forever.
      // R2P2 S04 M3: only when the kept set is non-empty — a
      // successful fetch returning ONLY excluded/expired ids (or
      // nothing) is "nothing usable discovered", not authoritative-
      // empty; pruning on it wiped the whole provider until the
      // next refresh. Same kept-count rule as the sources stamp.
      if (keptGemini.size && admissionRefused === 0) pruneStaleProvider('gemini', keptGemini);
    }
  } catch (err: unknown) {
    // F12b: a pool-read failure is not a fetch failure and not an empty
    // pool — the coded error propagates out of listProviderKeys
    // and is caught here, where the catalog refresh degrades honestly:
    // live Gemini discovery is skipped for this refresh, the pool keys
    // are treated as unknown (not absent), and the other catalog sources
    // still run. No crash, no silent empty-list.
    if (isKeyPoolReadFailed(err) || isKeyPoolDocInvalid(err)) {
      console.warn('[model-chain] Gemini live catalog fetch skipped: key pool read failed (KEY_POOL_READ_FAILED) — pool keys unknown, not empty; using other catalog sources.');
    } else {
      console.warn(`[model-chain] Gemini live catalog fetch failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  try {
    const ids = Date.now() < refreshDeadlineMs ? await fetchFreeLLMAPI(refreshDeadlineMs) : [];
    let excluded = 0; let admissionRefused = 0;
    const keptFreellmapi = new Set<string>();
    for (const id of ids) {
      // Paid-only / retired models never enter the catalog (no billing).
      // R2P1 L1: expired time-limited free ids are dropped the same way.
      if (!isFreeAllowlistedModel(id) || isExpiredFreeModel(id)) { excluded++; continue; }
      if (catalogAdmissionRefused(id)) { excluded++; admissionRefused++; continue; }
      keptFreellmapi.add(id);
      const prev = catalog.get(id) || { id, providers: [], source: 'freellmapi' };
      pushCatalogProvider(prev, 'freellmapi');
      prev.source = 'freellmapi';
      catalog.set(id, prev);
    }
    counts.freellmapi = keptFreellmapi.size;
    if (excluded) console.log(`[model-chain] FreeLLMAPI: dropped ${String(excluded)} paid/retired models (argon/neon/carbon/pro-preview/media/retired)`);
    // R2P1 L4: kept count, not raw list length — see the gemini-live
    // branch above.
    if (keptFreellmapi.size) sources.push('freellmapi');
    // S04 M2: prune stale freellmapi entries the new list no longer
    // contains — provider-based (not source-based), so a model also
    // listed by another source loses only its 'freellmapi' provider
    // instead of vanishing whole or keeping a dead provider forever.
    // Only on a SUCCESSFUL fetch, so a failed fetch never wipes the
    // catalog; R2P2 S04 M3: and only on a non-empty kept set (an
    // all-excluded/empty list prunes nothing).
    if (keptFreellmapi.size && admissionRefused === 0) pruneStaleProvider('freellmapi', keptFreellmapi);
  } catch (err: unknown) {
    console.warn(`[model-chain] FreeLLMAPI catalog fetch failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    const models = Date.now() < refreshDeadlineMs ? await fetchOpenRouter(refreshDeadlineMs) : [];
    let excluded = 0; let admissionRefused = 0;
    const keptOpenRouter = new Set<string>();
    for (const m of models) {
      // R2P1 L1: expired time-limited free ids are dropped at ingestion
      // like paid/retired ones.
      if (!isFreeAllowlistedModel(m.id) || isExpiredFreeModel(m.id) || expectedProviderForModelId(m.id) !== 'openrouter') { excluded++; continue; }
      if (catalogAdmissionRefused(m.id)) { excluded++; admissionRefused++; continue; }
      keptOpenRouter.add(m.id);
      const prev = catalog.get(m.id) || { id: m.id, providers: [], source: 'openrouter', contextLength: m.contextLength };
      pushCatalogProvider(prev, 'openrouter');
      // S04 L3: refresh contextLength on the existing entry too — the
      // creation literal above only sets it for new entries, so a model
      // whose context window changed on OpenRouter kept the stale value
      // in the persisted catalog indefinitely.
      if (typeof m.contextLength === 'number') prev.contextLength = Math.max(0, Math.min(10_000_000, Math.floor(m.contextLength)));
      catalog.set(m.id, prev);
    }
    counts.openrouter = keptOpenRouter.size;
    if (excluded) console.log(`[model-chain] OpenRouter: dropped ${String(excluded)} paid/retired models`);
    // R2P1 L4: kept count, not raw list length — see the gemini-live
    // branch above.
    if (keptOpenRouter.size) sources.push('openrouter');
    // S04 M2: same provider-based stale-entry prune as gemini-live /
    // freellmapi above (successful fetch only); R2P2 S04 M3: non-empty
    // kept set only — an all-excluded :free list must not wipe every
    // OpenRouter entry.
    if (keptOpenRouter.size && admissionRefused === 0) pruneStaleProvider('openrouter', keptOpenRouter);
  } catch (err: unknown) {
    console.warn(`[model-chain] OpenRouter catalog fetch failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  counts.total = catalog.size;
  // Configured providers' documented free models (Gemini/Groq) are not in
  // any live catalog — add them when keys for that provider are configured.
  // Gemini ids seed ONLY when the live fetch above kept nothing usable
  // (R2P2 S04 M3: an all-excluded live list must not block re-seeding
  // the configured Gemini ids, exactly like an empty/failed fetch).
  const seeded = await seedConfiguredProviderModels(keptGeminiCount > 0);
  if (seeded) sources.push('configured');
  counts.total = catalog.size;
  // Live refresh = at least one LIVE catalog source answered (gemini-live /
  // freellmapi / openrouter). 'configured' seeding alone is a fallback, not
  // a live refresh — it must not mask a failed live fetch.
  const live = sources.some((s) => s === 'gemini-live' || s === 'freellmapi' || s === 'openrouter');
  if (sources.length) {
    // Something refreshed — persist it. fetchedAt records the last LIVE
    // fetch only, so a configured-only refresh never re-stamps a stale
    // live catalog as fresh. When NOTHING succeeded, the write is skipped
    // on purpose: the persisted catalog keeps its true fetchedAt (a later
    // boot can still tell it is stale) and a failed refresh can never
    // wipe or re-stamp it.
    if (live) catalogFetchedAt = Date.now();
    if (live) catalogSources = sources;
    else if (!catalogSources.length) catalogSources = sources;
    try {
      await fs.mkdir(DATA_DIR, { recursive: true });
      await atomicWriteFile(CATALOG_FILE, JSON.stringify({ fetchedAt: catalogFetchedAt, sources: catalogSources, models: [...catalog.values()] }));
    } catch { /* persistence is best-effort */ }
  } else {
    console.warn('[model-chain] WARNING: all live catalog sources failed and no provider models were seeded — serving the existing in-memory/persisted catalog unchanged (NOT wiped).');
  }
  catalogVersion++;
  console.log(`[model-chain] Catalog refreshed: ${String(counts.freellmapi)} FreeLLMAPI + ${String(counts.openrouter)} OpenRouter-free = ${String(counts.total)} models (${sources.join(', ') || 'no live source — using persisted list'})`);
  return { ...counts, live };
}

async function loadPersistedCatalog(): Promise<void> {
  catalogVersion++;
  try {
    const stat = await fs.stat(CATALOG_FILE);
    if (stat.size > CATALOG_FETCH_MAX_BYTES) return;
    const raw = await fs.readFile(CATALOG_FILE, 'utf-8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return;
    const models = Array.isArray(parsed.models) ? parsed.models : [];
    const KNOWN_SOURCES = new Set(['gemini-live', 'freellmapi', 'openrouter', 'configured']);
    const seenIds = new Set<string>();
    for (const m of models.slice(0, CATALOG_MAX_ENTRIES)) {
      if (
        isRecord(m) &&
        typeof m.id === 'string' &&
        !seenIds.has(m.id) &&
        !catalogAdmissionRefused(m.id) &&
        isFreeAllowlistedModel(m.id) &&
        !isExpiredFreeModel(m.id) &&
        m.source !== 'configured' &&
        Array.isArray(m.providers) &&
        typeof m.source === 'string' && KNOWN_SOURCES.has(m.source)
      ) {
        seenIds.add(m.id);
        const KNOWN = new Set(['gemini', 'groq', 'openrouter', 'freellmapi']);
        // C03-H2: provider labels must be consistent with id shape —
        // inconsistent labels are stripped, and an entry whose only
        // labels were inconsistent is dropped whole (never routed
        // to the wrong/paid provider).
        const providers = [...new Set(m.providers
          .filter((p): p is string => typeof p === 'string' && KNOWN.has(p) && isProviderConsistentWithModelId(m.id as string, p)))]
          .slice(0, CATALOG_MAX_PROVIDERS);
        if (!providers.length) continue;
        catalog.set(m.id, {
          id: m.id,
          providers,
          contextLength: typeof m.contextLength === 'number' && Number.isFinite(m.contextLength)
            ? Math.max(0, Math.min(10_000_000, Math.floor(m.contextLength))) : undefined,
          source: m.source,
        });
      }
    }
    // C03-M5: future fetchedAt clamps to now; sources whitelisted.
    catalogFetchedAt = typeof parsed.fetchedAt === 'number' && Number.isFinite(parsed.fetchedAt)
      ? Math.min(parsed.fetchedAt, Date.now()) : null;
    catalogSources = Array.isArray(parsed.sources)
      ? parsed.sources.filter((s): s is string => typeof s === 'string' && KNOWN_SOURCES.has(s)).slice(0, 16)
      : [];
  } catch { /* no persisted catalog yet */ }
}

let refreshTimer: NodeJS.Timeout | null = null;
export async function initModelChain(): Promise<void> {
  await loadPersistedCatalog();
  loadPreferencesSync();
  // Age of the persisted catalog BEFORE this boot's live refresh — the
  // refresh never re-stamps fetchedAt on failure (see refreshCatalog), so
  // this is the honest staleness signal for the warning below.
  const persistedAt = catalogFetchedAt;
  const counts = await refreshCatalog();
  if (!counts.live) {
    // Live refresh failed: never crash, never wipe the catalog — serve
    // the persisted/configured list, but say so loudly when it is stale.
    const ageMs = persistedAt === null ? null : Date.now() - persistedAt;
    if (ageMs === null) {
      console.warn('[model-chain] WARNING: live catalog refresh failed at boot and there is NO persisted catalog — chains run on configured-provider models only until a refresh succeeds. Retry with POST /api/models/refresh. The catalog was NOT wiped.');
    } else if (ageMs > 24 * 3600 * 1000) {
      console.warn(`[model-chain] WARNING: live catalog refresh failed at boot and the persisted catalog is STALE (${String(Math.round(ageMs / 3600000))}h old, ${String(counts.total)} models) — serving it unchanged, NOT wiped. Next automatic retry in 24h, or POST /api/models/refresh to retry now.`);
    }
  }
  if (!refreshTimer) {
    refreshTimer = setInterval(() => { refreshCatalog().catch(() => {}); }, 24 * 3600 * 1000);
    refreshTimer.unref();
  }
}

// R2P2 S04 L6: adding a provider key must make that provider's models
// appear without waiting for boot / the 24 h timer / a manual refresh.
// Key-add routes call this; it debounces (a 200-key batch is one
// refresh, not 200), coalesces with an in-flight refresh (one queued
// re-run), and never blocks or fails the key-add response — the
// refresh is fire-and-forget with the requester's owner/sub threaded
// so live Gemini discovery can use their own key.
let keyAddRefreshTimer: NodeJS.Timeout | null = null;
let keyAddRefreshArgs: { ownerKey?: string; googleSub?: string | null } = {};
let keyAddRefreshInFlight = false;
let keyAddRefreshQueued = false;
export function scheduleCatalogRefreshAfterKeyAdd(
  ownerKey?: string,
  googleSub?: string | null,
  delayMs = 1500,
): void {
  keyAddRefreshArgs = { ownerKey, googleSub };
  if (keyAddRefreshInFlight) {
    keyAddRefreshQueued = true;
    return;
  }
  if (keyAddRefreshTimer) clearTimeout(keyAddRefreshTimer);
  keyAddRefreshTimer = setTimeout(() => {
    keyAddRefreshTimer = null;
    keyAddRefreshInFlight = true;
    const args = keyAddRefreshArgs;
    refreshCatalog(args.ownerKey, args.googleSub)
      .catch(() => { /* refreshCatalog already logs; key add already succeeded */ })
      .finally(() => {
        keyAddRefreshInFlight = false;
        if (keyAddRefreshQueued) {
          keyAddRefreshQueued = false;
          scheduleCatalogRefreshAfterKeyAdd(keyAddRefreshArgs.ownerKey, keyAddRefreshArgs.googleSub, delayMs);
        }
      });
  }, delayMs);
  keyAddRefreshTimer.unref();
}

export function catalogStatus(): { fetchedAt: number | null; sources: string[]; total: number } {
  return { fetchedAt: catalogFetchedAt, sources: catalogSources, total: catalog.size };
}

/** All live-discovered model ids (free + verified only — paid/retired are dropped at ingestion). */
export function listCatalogIds(): string[] {
  return [...catalog.keys()];
}

export interface ModelStatusEntry {
  model: string;
  provider: string;
  healthy: boolean;
  /** Which budget the last 429 hit, if any: rpm | tpm | rpd. */
  limitKind?: RateLimitKind;
  /** Human status text — never a raw 429. */
  limitLabel?: string;
  cooldownRemainingSec: number;
  /** Midnight Pacific reset time (ms epoch) when limitKind is rpd. */
  dailyResetAt?: number;
  lastError?: string;
}

/** Per-model live status for the UI: working / per-minute-limited / daily-limited. */
export function modelChainStatus(): ModelStatusEntry[] {
  const now = Date.now();
  const out: ModelStatusEntry[] = [];
  for (const [id] of catalog) {
    // R2P2 S04 L2: an expired time-limited free id is not present or
    // healthy, even while a stale catalog entry awaits the next
    // refresh prune — chains/picker already omit it; status must too.
    if (isExpiredFreeModel(id)) continue;
    const u = peekUsage(id);
    const shared = peekUsage(id, 'shared'); // C03-M1: serving-key (shared) health is visible too
    const inCooldown = u.cooldownUntil > now || shared.cooldownUntil > now;
    const parked = (u.dead && (!u.deadUntil || now < u.deadUntil)) || (shared.dead && (!shared.deadUntil || now < shared.deadUntil));
    out.push({
      model: id,
      provider: providerOf(id),
      healthy: isHealthy(id) && isHealthy(id, 'shared'),
      limitKind: u.lastLimitKind,
      limitLabel: u.lastLimitKind ? limitLabel(u.lastLimitKind, inCooldown ? Math.ceil((u.cooldownUntil - now) / 1000) : undefined) : undefined,
      cooldownRemainingSec: inCooldown ? Math.ceil((Math.max(u.cooldownUntil, shared.cooldownUntil) - now) / 1000) : 0,
      dailyResetAt: parked && u.deadUntil ? u.deadUntil : undefined,
      lastError: u.lastError,
    });
  }
  return out;
}

/** Verify seed candidate IDs against the live catalog — unverified IDs are dropped, never assumed. Non-generative models (embeddings) never verify for a text chain. R2P1 L1: an expired time-limited free id never verifies either. */
export function verifyLive(ids: string[]): string[] {
  if (!catalog.size) return [];
  return ids.filter((id) => catalog.has(id) && isFreeAllowlistedModel(id) && !isNonGenerativeModel(id) && !isExpiredFreeModel(id));
}

export function isModelLive(id: string): boolean {
  // R2P1 L1: an expired time-limited free id is not live, even when a
  // stale catalog entry still lists it — the explicit-model gate
  // (explicitModelGoesFirst) must not honour it past its free window.
  return catalog.has(id) && isFreeAllowlistedModel(id) && !isExpiredFreeModel(id);
}

/** First live OpenRouter :free model id known right now (in-memory catalog,
 * else the persisted catalog file). Used as the default model for env
 * OpenRouter keys. Returns null when nothing is known yet — the caller falls
 * back to today's verified free default. */
export async function firstOpenRouterFreeModel(): Promise<string | null> {
  const candidates = [...catalog.keys()]
    .filter((id) => id.endsWith(':free') && isFreeAllowlistedModel(id) && !isExpiredFreeModel(id) && isHealthy(id))
    .sort((a, b) => scoreModel(b, 'chat') - scoreModel(a, 'chat') || a.localeCompare(b));
  if (candidates.length) return candidates[0];
  try {
    const stat = await fs.stat(CATALOG_FILE);
    if (stat.size > CATALOG_FETCH_MAX_BYTES) return null;
    const raw = await fs.readFile(CATALOG_FILE, 'utf-8');
    const parsed: unknown = JSON.parse(raw);
    const models = isRecord(parsed) && Array.isArray(parsed.models) ? parsed.models : [];
    const persisted = models
      .flatMap((m) => (isRecord(m) && typeof m.id === 'string' ? [m.id] : []))
      .filter((id) => id.endsWith(':free') && isFreeAllowlistedModel(id) && !isExpiredFreeModel(id) && isHealthy(id))
      .sort((a, b) => scoreModel(b, 'chat') - scoreModel(a, 'chat') || a.localeCompare(b));
    if (persisted.length) return persisted[0];
  } catch { /* no persisted catalog yet */ }
  return null;
}

// ---------------------------------------------------------------------------
// Usage / cooldowns
// ---------------------------------------------------------------------------
export function parseRetryAfter(value: string | null | undefined): number | null {
  if (!value) return null;
  const secs = Number(value);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs, 3600);
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, Math.min(3600, Math.floor((date - Date.now()) / 1000)));
  return null;
}

export function noteModelAttempt(model: string, keyId?: string, namespace?: string): void {
  const u = getUsage(model, namespace);
  const now = Date.now();
  pruneMinuteStamps(u, now);
  u.minuteStamps.push(now);
  u.dayCount++;
  // A20 (M89): the OpenRouter pool counter is NOT bumped here — an
  // attempt is not a served request. It moves on success / provider
  // response (noteOpenRouterServedRequest via recordModelSuccess /
  // recordModelFailure).
  // Per-key rotation is tracked by the orchestrator's key pool; keep keyId in signature for callers.
  if (keyId === '__never__') u.dayCount += 0;
}

export function recordModelSuccess(model: string, namespace?: string): void {
  clearDeadReport(model, modelHealthNamespace(namespace));
  const u = getUsage(model, namespace);
  u.cooldownUntil = 0;
  u.lastError = undefined;
  // R2-P3-S04-L1: a served success is stronger evidence than an earlier
  // park — explicit attempts bypass health, so a model parked by a 404
  // or an RPD 429 can prove itself live; without clearing the park it
  // stayed out of every non-explicit chain for hours despite that proof.
  u.dead = false;
  u.deadUntil = undefined;
  u.lastLimitKind = undefined;
  u.lastLimitAt = undefined;
  // S04 M5: a success is a served request — it counts toward the
  // served daily/RPM budgets (non-OpenRouter caps are served-based).
  noteServedRequest(u, Date.now());
  // A20 (M89): one served request against the shared OpenRouter pool.
  if (isOpenRouterModel(model)) noteOpenRouterServedRequest(namespace);
}

export function recordModelFailure(model: string, status?: number, retryAfter?: string | null, message?: string | null, namespace?: string): void {
  const u = getUsage(model, namespace);
  const now = Date.now();
  // A20 (M89): a real provider HTTP response counts as one served
  // OpenRouter request even when it is an error (429/5xx/404 — the
  // provider received and counted it). A client-side timeout (408) or
  // a transport failure (no status) never reached the provider, so it
  // does not count.
  if (isOpenRouterModel(model) && status !== undefined && status !== 408) noteOpenRouterServedRequest(namespace);
  // S04 M5: a provider HTTP response is a served request (success or
  // error — the provider received and counted it), so it counts
  // toward the served daily/RPM budgets. A client-side timeout (408)
  // or a transport failure (no status) never reached the provider.
  if (status !== undefined && status !== 408) noteServedRequest(u, now);
  if (status === 429) {
    const ra = parseRetryAfter(retryAfter);
    // S04 M1: classify ONLY from this failure's own message. The old
    // `message ?? u.lastError` fallback fed the PREVIOUS failure's
    // human label (e.g. 'daily limit — resets midnight Pacific' or
    // 'tokens-per-minute limit — retrying in 65s') into
    // classifyRateLimit(), which matches those strings — so a bare
    // 429 after an earlier TPM 429 was misclassified `tpm` and parked
    // only 65 s instead of until midnight Pacific (and vice versa).
    // No message means 'unknown' → the short RPM cooldown.
    let kind = classifyRateLimit(status, message);
    // C03-L6: a short Retry-After contradicts an RPD classification.
    if (kind === 'rpd' && ra !== null && ra <= 120) kind = 'rpm';
    u.lastLimitKind = kind;
    u.lastLimitAt = now;
    if (kind === 'rpd') {
      // Daily wall: park until midnight Pacific, not forever. The model
      // re-enters the chain automatically after the reset.
      u.dead = true;
      u.deadUntil = nextMidnightPacificMs(now);
      u.cooldownUntil = 0;
      u.lastError = 'daily limit — resets midnight Pacific';
    } else {
      // RPM/TPM: per-minute budget, rolling reset. Short cooldown; the
      // chain rotates to the next key/model immediately.
      // C03-L6: RPM/TPM park capped at 120 s (RPD handled above).
      const waitSec = Math.min(120, Math.max(65, ra ?? 65));
      u.cooldownUntil = now + waitSec * 1000;
      u.lastError = `${limitLabel(kind, waitSec)}${ra ? ` (Retry-After ${String(ra)}s)` : ''}`;
    }
  } else if (status === 404) {
    noteDeadReport(model, modelHealthNamespace(namespace), Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate() + 1));
    u.dead = true;
    u.deadUntil = undefined;
    u.lastError = 'HTTP 404 — model unavailable';
  } else if (status === 400) {
    // S04 H1: a 400 is NOT in general "model not found" — it is also
    // returned for a bad prompt / safety block / rejected
    // reasoning_effort / malformed payload / bad key. Only a 400 whose
    // body says the MODEL id itself is at fault parks the model for
    // the day; a request-fault 400 gets the short cooldown only, so one
    // bad request can never remove a healthy model (e.g. Hydrogen)
    // from every chain until the UTC day rolls over. With no message
    // the fault is unprovable, so it is treated as request-fault.
    if (isModelFault400(message)) {
      noteDeadReport(model, modelHealthNamespace(namespace), Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate() + 1));
      u.dead = true;
      u.deadUntil = undefined;
      u.lastError = 'HTTP 400 — model unavailable';
    } else {
      // Request-fault 400: no model cooldown.
      u.lastError = 'HTTP 400 — request rejected';
    }
  } else if (status === 401 || status === 403) {
    // Key-shaped failure: key record only, model stays healthy.
    u.lastError = `HTTP ${String(status)} — key rejected`;
  } else {
    u.cooldownUntil = now + 60 * 1000;
    u.lastError = status ? `HTTP ${String(status)}` : 'request failed';
  }
}

/** S04 H1: true when a 400 body says the MODEL id itself is at fault
 * (not found / unsupported / no endpoint serves it) rather than the
 * request (bad prompt, safety block, rejected reasoning_effort, bad
 * key, malformed payload). Only the provider's message is consulted
 * — the raw text is never stored (recordModelFailure keeps status
 * labels only, never the upstream body). Exported for llmClient.ts
 * (R2-P1-S03-L2): the chain-walk needs the same test to fail a
 * request-fault 400 fast instead of cooling down every model. */
export function isModelFault400(message?: string | null): boolean {
  const m = (message ?? '').toLowerCase();
  if (!m) return false;
  // C03-H3: capability/schema rejections ("model does not support
  // tools/response_format/image…") are request faults, never dead-park.
  if (/(tool|function|schema|response_format|image|modality|parameter)/.test(m)) return false;
  if (/no endpoints found/.test(m)) return true;
  if (/model[^]{0,100}(not found|not a valid model|invalid model|does not exist|doesn't exist|no longer (available|exists))/.test(m)) return true;
  if (/(not found|does not exist|doesn't exist)[^]{0,60}model/.test(m)) return true;
  return false;
}

function isHealthy(id: string, namespace?: string): boolean {
  if (isGloballyDead(id)) return false;
  const u = peekUsage(id, namespace);
  // An RPD park expires at midnight Pacific; after that the model is live again.
  if (u.dead && u.deadUntil && Date.now() >= u.deadUntil) {
    u.dead = false;
    u.deadUntil = undefined;
    u.lastLimitKind = undefined;
  }
  if (u.dead) return false;
  if (u.cooldownUntil > Date.now()) return false;
  pruneMinuteStamps(u, Date.now());
  pruneServedStamps(u, Date.now());
  if (isOpenRouterModel(id)) {
    // Per-model attempt RPM stays as the self-throttle; the SERVED
    // budgets below are the provider's own accounting.
    if (u.minuteStamps.length >= rpmCap(id)) return false;
    // S04 M6: the published OpenRouter free limit is a SHARED 20 RPM
    // across all :free models — with N healthy models in a chain each
    // could otherwise send 20/min (3 models = 60/min) before any 429.
    if (openRouterMinuteServedCount(namespace) >= 20) return false;
  } else {
    // S04 M5: non-OpenRouter caps count SERVED requests, not attempts
    // — timeouts / 5xx / transport failures never reached the provider
    // and must not burn the daily budget or park a healthy model.
    // (OpenRouter got the same treatment for its daily pool in
    // ORC-L4; this extends the served rule to every other provider.)
    if (u.servedMinuteStamps.length >= rpmCap(id)) return false;
    if (u.servedDayCount >= dailyCap(id)) return false;
  }
  if (isOpenRouterModel(id) && openRouterPoolExhausted(namespace)) {
    return false; // OpenRouter free 50/day shared pool exhausted (persisted)
  }
  return true;
}

/** R2-P3-S03-M2: exported health check for the router's caller-chain
 * builder — the same dead-park / cooldown / served-cap / pool test
 * getChainForTask applies, so a caller-constrained chain stops
 * re-attempting a parked head model across every key on every
 * sub-call. */
export function isModelHealthy(id: string, namespace?: string): boolean {
  return isHealthy(id, namespace);
}
/** C03-M1: serving-key health namespace (key owner uid, else shared). */
export function servingKeyNamespace(googleSub?: string | null, addedBy?: string | null): string {
  if (googleSub) return `g:${googleSub}`;
  if (addedBy && addedBy !== 'legacy') return `p:${addedBy}`;
  return 'shared';
}

// ---------------------------------------------------------------------------
// Chain building
// ---------------------------------------------------------------------------
const ROUTER_CHAINS: Record<TaskKind, string[]> = {
  coding: ['auto:smart', 'auto:balanced', 'auto:fast'],
  planning: ['auto:smart', 'auto:balanced'],
  chat: ['auto:fast', 'auto:balanced'],
};

/**
 * Quality-ordered chain for a task. Verified live models first (best score,
 * same tier grouped), then the router's own named chains as the floor.
 * `providerFilter` restricts to one provider's models (e.g. 'openrouter').
 */
export function getChainForTask(task: TaskKind, providerFilter?: string, limit = 8): ChainEntry[] {
  const entries: ChainEntry[] = [];
  for (const [id] of catalog) {
    if (providerFilter && providerOf(id) !== providerFilter) continue;
    // Paid-only / retired models never enter a chain (belt & braces — the
    // catalog filter above already drops them at ingestion).
    if (!isFreeAllowlistedModel(id)) continue;
    // Non-generative models (embeddings) are catalogued but are NOT
    // generateContent models — they must never enter a text chain.
    if (isNonGenerativeModel(id)) continue;
    // R2P1 L1: a time-limited free id past its free window never enters
    // a chain, even if a stale catalog entry still lists it.
    if (isExpiredFreeModel(id)) continue;
    // Skip router pseudo-models and non-free OpenRouter entries in the chain;
    // the router chains are added as the floor below.
    if (id.startsWith('auto:')) continue;
    if (!isHealthy(id)) continue;
    const score = scoreModel(id, task);
    entries.push({ model: id, provider: providerOf(id), tier: tierFor(score), score });
  }
  entries.sort((a, b) => b.score - a.score || a.model.localeCompare(b.model));
  const seen = new Set<string>();
  const chain: ChainEntry[] = [];
  for (const e of entries) {
    if (seen.has(e.model)) continue;
    seen.add(e.model);
    chain.push(e);
    if (chain.length >= limit) break;
  }
  // Floor: the router's own live-ranked chains (never a hardcoded model ID).
  // ORC-M5: only when no provider filter is set — a filtered chain must
  // contain only that provider's models. An 'auto:*' entry is a
  // freellmapi router pseudo-model, not a Gemini/OpenRouter model, and
  // orderGeminiChain was passing it to the Gemini SDK as a model id.
  if (!providerFilter) {
    for (const m of ROUTER_CHAINS[task]) {
      chain.push({ model: m, provider: 'freellmapi', tier: 3, score: 40 });
    }
  }
  return chain;
}

export function tierOfModel(model: string, task: TaskKind): ModelTier {
  return tierFor(scoreModel(model, task));
}

/** Next healthy entry AFTER `failedModel` in the task chain (same tier first).
 * The old implementation returned the FIRST same-tier entry, which could be
 * the model before the failed one — the router then retried a model it had
 * already passed. */
export function nextAfterFailure(failedModel: string, task: TaskKind, providerFilter?: string): ChainEntry | null {
  const chain = getChainForTask(task, providerFilter, 12);
  const idx = chain.findIndex((e) => e.model === failedModel);
  const after = idx >= 0 ? chain.slice(idx + 1) : chain;
  const failedTier = tierOfModel(failedModel, task);
  const sameTier = after.find((e) => e.model !== failedModel && e.tier === failedTier);
  if (sameTier) return sameTier;
  if (after.length) return after[0];
  return chain.find((e) => e.model !== failedModel) || null;
}

// ---------------------------------------------------------------------------
// Context handoff + degradation
// ---------------------------------------------------------------------------
export function handoffNote(prevModel: string, reason: string, nextModel: string): string {
  return `[Context handoff: the previous model (${prevModel}) stopped (${reason}). Continue from the conversation and tool results above — do NOT restart the task or re-ask what is already known. You are ${nextModel}; the plan and progress so far are in the history.]`;
}

export interface Degradation {
  dropped: boolean;
  fromTier: ModelTier;
  toTier: ModelTier;
  fromModel: string;
  toModel: string;
}

export function degradationBetween(startModel: string, currentModel: string, task: TaskKind): Degradation {
  const fromTier = tierOfModel(startModel, task);
  const toTier = tierOfModel(currentModel, task);
  return { dropped: toTier > fromTier, fromTier, toTier, fromModel: startModel, toModel: currentModel };
}

// ---------------------------------------------------------------------------
// Per-task free-only model preferences & All-Models catalog
// ---------------------------------------------------------------------------
export type AllModelTask = 'coding' | 'planning' | 'chat' | 'vision' | 'voice' | 'tts';
export type SelectableTask = 'coding' | 'planning' | 'chat' | 'vision';
export type ModelPreferences = Partial<Record<SelectableTask, string>>;

export interface AllModelOption {
  id: string;
  provider: string;
  label: string;
  short: string;
  desc: string;
  healthy: boolean;
  limitLabel?: string;
  selectable: boolean;
}

const PREFERENCES_FILE = path.join(DATA_DIR, 'model-preferences.json');
const SELECTABLE_TASKS: ReadonlySet<string> = new Set<SelectableTask>(['coding', 'planning', 'chat', 'vision']);
let storedPreferences: ModelPreferences = {};
let preferencesLoaded = false;

/** Providers the key stores know about — the only ones the
 * keyed-provider gate (R2P1 L5) applies to. Any other provider label
 * (an external FreeLLMAPI model, a test seed) is left ungated: it has
 * no key concept here, and the turn-time router already decides what
 * happens to it. */
const KEYED_PROVIDERS: ReadonlySet<string> = new Set(['gemini', 'groq', 'openrouter']);

const KEYED_PROVIDER_LABELS: Readonly<Record<string, string>> = {
  gemini: 'Gemini',
  groq: 'Groq',
  openrouter: 'OpenRouter',
};

/** True when a model id is a live, free, generative text/multimodal model
 * permitted in per-task overrides. Blocks paid, retired, Live, TTS, image,
 * and non-generative IDs even if manually placed in the store. With
 * `opts.keyedProviders` (R2P1 L5) it also blocks a live model whose
 * provider the requesting caller holds no key for — storing it would be
 * silently ignored at turn time (explicitModelGoesFirst requires a
 * keyed provider), so the rejection says which key is missing. Without
 * keyedProviders the old behaviour stands (no gate). */
export function isSelectableFreeModel(
  modelId: string,
  opts?: { keyedProviders?: Set<string>; task?: SelectableTask },
): { ok: true; id: string } | { ok: false; reason: string } {
  const clean = (modelId || '').trim();
  if (!clean) return { ok: false, reason: 'Model ID is required.' };
  if (clean.startsWith('auto:')) {
    return { ok: false, reason: 'Router aliases (auto:*) are managed automatically.' };
  }
  if (isModelExcluded(clean) || isNonGenerativeModel(clean) || /-(live|tts|image)$/i.test(clean)) {
    return { ok: false, reason: `Model ${clean} is paid, retired, media-only, or non-generative and cannot be selected.` };
  }
  if (verifyLive([clean]).length !== 1) {
    return { ok: false, reason: `Model ${clean} is not present in the live free catalog.` };
  }
  // R2P2 S04 L4: capability is validated on WRITE, not only in the
  // picker list — a text-only model stored as the vision preference
  // was prepended to every vision chain and failed before failover.
  if (opts?.task === 'vision' && !isVisionCapableFreeModel(clean, providerOf(clean))) {
    return { ok: false, reason: `Model ${clean} cannot read images and cannot be the vision model.` };
  }
  // C03-M5: an unkeyed seed is selectable only with proof of a key.
  if (catalog.get(clean)?.seededUnkeyed && opts?.keyedProviders && !opts.keyedProviders.has(providerOf(clean))) {
    const label = KEYED_PROVIDER_LABELS[providerOf(clean)] ?? providerOf(clean);
    return { ok: false, reason: `Model ${clean} needs a ${label} key — add one in the Keys tab to use it.` };
  }
  if (opts?.keyedProviders) {
    const provider = providerOf(clean);
    if (KEYED_PROVIDERS.has(provider) && !opts.keyedProviders.has(provider)) {
      const label = KEYED_PROVIDER_LABELS[provider] ?? provider;
      return { ok: false, reason: `Model ${clean} needs a ${label} key — add one in the Keys tab to use it.` };
    }
  }
  return { ok: true, id: clean };
}

function loadPreferencesSync(): void {
  if (preferencesLoaded) return;
  preferencesLoaded = true;
  try {
    const raw = readFileSyncCapped(PREFERENCES_FILE);
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return;
    const next: ModelPreferences = {};
    for (const task of ['coding', 'planning', 'chat', 'vision'] as SelectableTask[]) {
      const val = parsed[task];
      if (typeof val === 'string' && val.trim()) {
        next[task] = val.trim();
      }
    }
    storedPreferences = next;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error('[model-chain] model-preferences.json corrupt — preserved:', err);
      preserveCorruptFile(PREFERENCES_FILE);
    }
    storedPreferences = {};
  }
}

/** Force reload preferences from disk (primarily for unit tests). */
export function reloadModelPreferencesForTest(): void {
  preferencesLoaded = false;
  storedPreferences = {};
  loadPreferencesSync();
}

/** Read-time validated preferences: drops any ID that fails verifyLive,
 * isModelExcluded, or isNonGenerativeModel. */
export function getTaskModelPreferences(): ModelPreferences {
  loadPreferencesSync();
  const out: ModelPreferences = {};
  for (const task of ['coding', 'planning', 'chat', 'vision'] as SelectableTask[]) {
    const candidate = storedPreferences[task];
    if (!candidate) continue;
    if (isSelectableFreeModel(candidate, { task }).ok) {
      out[task] = candidate;
    }
  }
  return out;
}

/** Validated preferred free model for one task (undefined when unset or invalid). */
export function getPreferredModelForTask(task: SelectableTask): string | undefined {
  return getTaskModelPreferences()[task];
}

export async function setTaskModelPreference(
  task: string,
  modelId: string | null | undefined,
  opts?: { keyedProviders?: Set<string>; task?: SelectableTask },
): Promise<{ ok: true; preferences: ModelPreferences } | { ok: false; reason: string }> {
  return setTaskModelPreferences([{ task, modelId }], opts);
}

/** S22-M6: validate a whole batch of preference changes first, then
 * persist ONCE. The old route called setTaskModelPreference per entry,
 * which persisted immediately — so `POST {preferences: {coding: <ok>,
 * bogusTask: <x>}}` returned 400 but the `coding` change had already
 * landed and stayed. A batch with one bad entry now changes nothing.
 *
 * R2-P3-S04-L2: saves are serialised on a promise chain and applied to
 * memory only after the persist succeeds. The old code assigned
 * storedPreferences before the awaits, so a failed write still served
 * the new preference until restart, and two concurrent saves could
 * interleave so the earlier one's rename landed last and silently
 * reverted the later (already-acknowledged) save on disk and in memory. */
let preferenceSaveQueue: Promise<unknown> = Promise.resolve();
export function setTaskModelPreferences(
  entries: Array<{ task: string; modelId: string | null | undefined }>,
  opts?: { keyedProviders?: Set<string>; task?: SelectableTask },
): Promise<{ ok: true; preferences: ModelPreferences } | { ok: false; reason: string }> {
  const run = preferenceSaveQueue.then(() => setTaskModelPreferencesSerialised(entries, opts));
  // A failed save must not poison the queue for the next caller.
  preferenceSaveQueue = run.catch(() => undefined);
  return run;
}

async function setTaskModelPreferencesSerialised(
  entries: Array<{ task: string; modelId: string | null | undefined }>,
  opts?: { keyedProviders?: Set<string>; task?: SelectableTask },
): Promise<{ ok: true; preferences: ModelPreferences } | { ok: false; reason: string }> {
  loadPreferencesSync();
  // Validate every entry against a scratch copy — nothing is persisted
  // (and storedPreferences is untouched) until all entries pass.
  const next: ModelPreferences = { ...storedPreferences };
  for (const { task, modelId } of entries) {
    if (!SELECTABLE_TASKS.has(task)) {
      return { ok: false, reason: `Task "${task}" cannot store a text model override.` };
    }
    const t = task as SelectableTask;
    const trimmed = typeof modelId === 'string' ? modelId.trim() : '';
    if (!trimmed || trimmed.toLowerCase() === 'default') {
      delete next[t];
    } else {
      const check = isSelectableFreeModel(trimmed, { ...opts, task: t });
      if (!check.ok) return { ok: false, reason: check.reason };
      next[t] = check.id;
    }
  }
  // R2-P3-S04-L2: persist FIRST — storedPreferences is assigned only
  // after the rename succeeds, so a failed save changes neither disk
  // nor memory (the route's error then tells the truth).
  await fs.mkdir(DATA_DIR, { recursive: true });
  // R2P2 S04 L3: persist the validated `next` map — NOT the
  // read-filtered view. getTaskModelPreferences() drops ids that do
  // not verify against the CURRENT catalog (cold catalog, temporary
  // prune, provider not yet seeded); persisting that view made a
  // transient catalog gap destructive: saving one preference erased
  // the others from disk. Read-time filtering still governs serving,
  // and the response below returns that filtered view.
  const toSave = next;
  // Persist clean validated preferences atomically.
  // S04 L2: the temp name must be unique per CALL, not per process —
  // process.pid is identical for every save in the same server, so two
  // concurrent saves shared one temp path and could persist each
  // other's content (or fail the second rename with ENOENT).
  const tmp = `${PREFERENCES_FILE}.tmp-${String(process.pid)}-${String(Date.now())}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    const handle = await fs.open(tmp, 'w', 0o600);
    try { await handle.writeFile(JSON.stringify(toSave, null, 2), 'utf-8'); await handle.sync(); }
    finally { await handle.close(); }
    await fs.rename(tmp, PREFERENCES_FILE);
  } catch (err) {
    await fs.unlink(tmp).catch(() => undefined);
    throw err;
  }
  storedPreferences = toSave;
  return { ok: true, preferences: getTaskModelPreferences() };
}

function shortLabelForModel(id: string): string {
  if (id === 'gemini-4-hydrogen') return 'Hydrogen';
  if (id === 'gemini-3.8-flash') return '3.8 Flash';
  if (id === 'gemini-3.6-flash') return '3.6 Flash';
  if (id === 'gemini-3.5-flash-lite') return '3.5 Lite';
  if (id === 'gemini-3.1-flash-lite') return '3.1 Lite';
  if (id === 'gemini-2.5-flash-lite') return '2.5 Lite';
  if (id === 'gemma-3-27b-it') return 'Gemma 27B';
  if (id === 'openrouter/free') return 'OR Free';
  if (id === 'openai/gpt-oss-120b') return 'GPT-120B';
  if (id === 'openai/gpt-oss-20b') return 'GPT-20B';
  if (id === 'qwen/qwen3.8-27b') return 'Qwen 3.8';
  const tail = (id.split('/').pop() ?? id).replace(/:free$/i, '');
  if (tail.length <= 10) return tail;
  const compact = tail
    .replace(/^gemini-/i, '')
    .replace(/-instruct/i, '')
    .replace(/-preview/i, '')
    .replace(/-it$/i, '');
  return compact.length <= 10 ? compact : compact.slice(0, 10);
}

function labelForModel(id: string): string {
  if (id === 'gemini-4-hydrogen') return 'Gemini 4 Hydrogen';
  if (id === 'gemini-3.8-flash') return 'Gemini 3.8 Flash';
  if (id === 'gemini-3.6-flash') return 'Gemini 3.6 Flash';
  if (id === 'gemini-3.5-flash-lite') return 'Gemini 3.5 Flash Lite';
  if (id === 'gemini-3.1-flash-lite') return 'Gemini 3.1 Flash Lite';
  if (id === 'gemini-2.5-flash-lite') return 'Gemini 2.5 Flash Lite';
  if (id === 'gemma-3-27b-it') return 'Gemma 3 27B';
  if (id === 'openrouter/free') return 'OpenRouter Free Auto';
  return id.replace(/:free$/i, ' (:free)');
}

export function isVisionCapableModel(id: string): boolean {
  const clean = (id || '').trim();
  if (!clean || clean.startsWith('auto:')) return false;
  // Non-generative media ids are never vision chat models.
  if (/(tts|embedding|embed|live|imagen|image-generation|veo|lyria|audio|whisper|music)/i.test(clean)) return false;
  return isVisionCapableFreeModel(clean, providerOf(clean));
}

function isVisionCapableFreeModel(id: string, provider: string): boolean {
  // A gemini-* generative model is multimodal by family, whatever
  // provider label the catalog entry carries (a test seed, or a
  // third-party catalog listing it under another provider): keying
  // capability off the label alone rejected gemini-3.8-flash as a
  // vision preference whenever providerOf did not say 'gemini'.
  // Media/non-generative gemini ids (tts/live/image/embedding) are
  // already excluded by isSelectableFreeModel before this runs.
  if (/^gemini-/i.test(id)) return true;
  if (provider === 'gemini' && /^gemma-[34]/i.test(id)) return true;
  return /(vl|omni|vision|multimodal|gemma-[34])/i.test(id);
}

export function getAllModelsByTask(opts: { voiceModels?: readonly string[]; ttsModels?: readonly string[]; keyedProviders?: Set<string> } = {}): Record<AllModelTask, AllModelOption[]> {
  const now = Date.now();
  const baseSelectable: Array<{ id: string; provider: string; healthy: boolean; limitLabel?: string; selectable: boolean; needsKeyLabel?: string }> = [];
  for (const [id] of catalog) {
    if (id.startsWith('auto:')) continue;
    // Admissibility only here; keyed-ness drives visible-but-unselectable below.
    if (!isSelectableFreeModel(id).ok) continue;
    const provider = providerOf(id);
    // R2P1 L5: with the caller's keyed providers threaded, a model
    // whose provider they hold no key for stays VISIBLE (discoverable)
    // but unselectable, with the reason in its description — instead of
    // being offered as a live choice and then silently ignored at turn
    // time. Without keyedProviders the old behaviour stands (all
    // selectable).
    const keyed = opts.keyedProviders;
    const needsKey = KEYED_PROVIDERS.has(provider) && !(keyed?.has(provider) ?? false) && (keyed !== undefined || catalog.get(id)?.seededUnkeyed === true);
    const u = peekUsage(id);
    const inCooldown = u.cooldownUntil > now;
    baseSelectable.push({
      id,
      provider,
      healthy: isHealthy(id),
      limitLabel: u.lastLimitKind ? limitLabel(u.lastLimitKind, inCooldown ? Math.ceil((u.cooldownUntil - now) / 1000) : undefined) : undefined,
      selectable: !needsKey,
      ...(needsKey ? { needsKeyLabel: KEYED_PROVIDER_LABELS[provider] ?? provider } : {}),
    });
  }
  const toOption = (entry: { id: string; provider: string; healthy: boolean; limitLabel?: string; selectable: boolean; needsKeyLabel?: string }, taskLabel: string): AllModelOption => ({
    id: entry.id,
    provider: entry.provider,
    label: labelForModel(entry.id),
    short: shortLabelForModel(entry.id),
    desc: `${entry.provider} · free · ${taskLabel}${entry.needsKeyLabel ? ` · needs a ${entry.needsKeyLabel} key` : ''}`,
    healthy: entry.healthy,
    ...(entry.limitLabel ? { limitLabel: entry.limitLabel } : {}),
    selectable: entry.selectable,
  });

  const sortFor = (task: TaskKind) =>
    [...baseSelectable].sort((a, b) => scoreModel(b.id, task) - scoreModel(a.id, task) || a.id.localeCompare(b.id));

  return {
    coding: sortFor('coding').map((e) => toOption(e, 'coding')),
    planning: sortFor('planning').map((e) => toOption(e, 'planning')),
    chat: sortFor('chat').map((e) => toOption(e, 'chat')),
    vision: sortFor('planning')
      .filter((e) => isVisionCapableFreeModel(e.id, e.provider))
      .map((e) => toOption(e, 'vision')),
    voice: (opts.voiceModels ?? []).map((id) => ({
      id,
      provider: 'gemini',
      label: id,
      short: 'Voice Live',
      desc: 'gemini · free · Live API (read-only)',
      healthy: true,
      selectable: false,
    })),
    tts: (opts.ttsModels ?? []).map((id) => ({
      id,
      provider: 'gemini',
      label: id,
      short: 'TTS Audio',
      desc: 'gemini · free · TTS audio (read-only)',
      healthy: true,
      selectable: false,
    })),
  };
}
