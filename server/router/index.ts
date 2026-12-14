// Embedded router — in-process OpenAI-compatible router.
//
// The agent's LLM calls go through here by default (no external FreeLLMAPI
// service needed). It speaks the same /v1/chat/completions interface, so the
// agent's streaming loop needs no changes — it just points at the internal
// endpoint. An external FreeLLMAPI (FREE_LLM_API_URL) remains an optional
// override; day-to-day work uses this router.
//
// Routing: quality-ordered chain (modelChain) across Gemini / Groq /
// OpenRouter. On 429 / 5xx / timeout -> next model in the chain (same task,
// same quality tier if possible), with per-key rotation inside each provider.
// Limits are OBSERVED (429s + Retry-After), never assumed.
//
// Usage is tracked per model (requests + tokens when the provider reports
// them) and per serving key (requests + last use, keyed by the key's 12-char
// fingerprint prefix — never a key value or a full fingerprint) for the
// dashboard Usage tab. Streaming responses report requests only — token
// counts for streams are not visible without reading the stream.
import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import type { Express, Request, Response as ExpressResponse } from 'express';
import {
  getChainForTask,
  recordModelFailure,
  recordModelSuccess,
  noteModelAttempt,
  modelChainStatus,
  listCatalogIds,
  catalogStatus,
  resolveUncataloguedModelKey,
  parseRetryAfter,
  nextMidnightPacificMs,
  isExplicitModelAdmissible,
  isModelExcluded,
  isModelHealthy,
  isModelLive,
  providerOf,
  catalogVersionForCache,
  isFreeAllowlistedModel,
  servingKeyNamespace,
  type TaskKind,
} from '../agent/modelChain.ts';
import { classifyTask } from '../agent/llmClient.ts';
import { listRouterKeys, recordRouterKeyFailure, recordRouterKeySuccess, routerKeyStatus, routerKeyCounts, getRouterApiKey, hasAnyRouterKey, hasAnyConfiguredRouterKey, createPoolReadCache, NO_PROVIDER_KEYS_MESSAGE, NO_PROVIDER_KEYS_CODE, KEY_POOL_READ_FAILED_MESSAGE, KEY_POOL_READ_FAILED_CODE, KEY_POOL_DOC_INVALID_MESSAGE, type RouterProvider } from './keys.ts';
import { isKeyPoolReadFailed, isKeyPoolDocInvalid, KEY_POOL_DOC_INVALID_CODE } from '../agent/userKeyPools.ts';
import { keyFingerprint, fingerprintPrefix, reserveDailyUse, refundDailyUse } from '../agent/keyState.ts';
import { scrubKeyMaterial } from '../agent/keyScrub.ts';
import { callProvider, NonSerializableRequestBodyError, type RouterChatRequest } from './providers.ts';
import { isOwnerKey } from '../agent/sessionOwnership.ts';
import { readCappedBodyText } from '../agent/cappedBody.ts';
import { SlidingWindowBuckets, throttleIpKey } from '../agent/auditPass1Guards.ts';
import { runWithTurnIdentity, currentTurnIdentity } from '../agent/turnIdentity.ts';

// Memory-fix R6: streaming byte cap for non-stream provider bodies
// (1 MB). A completion body is max_tokens-bounded in practice, but a
// provider ERROR body is not — and nothing enforced a byte ceiling.
// The success body throws on cap (a truncated JSON completion is
// unparseable anyway); the loop's catch treats it as a provider
// failure and tries the next key/model. Error bodies truncate instead
// — they are only ever sliced to 200 chars for logging.
const ROUTER_BODY_MAX_BYTES = 1 * 1024 * 1024;

// R2-P2-S23-L4: the streaming equivalent — a stream may legitimately
// exceed the 1 MB non-stream cap (a long code reply), but it may not
// grow without bound on the 512 MB instance. Past this many metered
// bytes (or a single SSE line buffered past it) the metered stream
// reports a failure, sends an SSE error event and cancels upstream.
export const ROUTER_STREAM_MAX_BYTES = 8 * 1024 * 1024;

const DATA_DIR = path.resolve(process.cwd(), 'data');
const USAGE_FILE = path.join(DATA_DIR, 'router-usage.json');

// ---------------------------------------------------------------------------
// Model -> provider
// ---------------------------------------------------------------------------
/** L5 (slice 23): the fallback for an id the router cannot place is
 * 'freellmapi', mirroring modelChain.providerOf — NOT 'gemini'. The
 * old 'gemini' default sent an unrecognised id (e.g. a bare id
 * discovered from an external FreeLLMAPI) to Gemini, where it 404'd
 * and the `404 → break` stopped key rotation for that model. The
 * embedded router has no FreeLLMAPI endpoint, so such ids never enter
 * a chain (pushChain / the cold-boot filter drop them) and the turn
 * falls through to the chain head instead. Callers must narrow the
 * 'freellmapi' case out before using the result as a RouterProvider. */
export function providerOfModel(model: string): RouterProvider | 'freellmapi' {
  const catalogProvider = providerOf(model);
  if (catalogProvider === 'gemini' || catalogProvider === 'groq' || catalogProvider === 'openrouter') return catalogProvider;
  const m = model.toLowerCase();
  // Cold catalog: only provably-free shapes place (B03-L2).
  if (!isFreeAllowlistedModel(model)) return 'freellmapi';
  if (m.endsWith(':free') || m === 'openrouter/free') return 'openrouter';
  if (m === 'openai/gpt-oss-120b' || m === 'openai/gpt-oss-20b' || m === 'qwen/qwen3.8-27b') return 'groq';
  if (/^gemini-/.test(m)) return 'gemini'; // C03-L1: bare gemma never guessed Gemini
  return 'freellmapi'; // unrecognised id — the external FreeLLMAPI's, not Gemini's
}

/** Cold-boot fallback list (M4 R1, F6 R2): appended when the chain holds
 * at most the single explicit model because the catalog is empty. Gemini
 * first (deepest free pool), then one live cross-provider id per other
 * keyed provider — a Groq-only or OpenRouter-only setup gets depth too,
 * instead of resting on a single model. Every id here is verified live:
 * gpt-oss-20b is a configured Groq free model, gemma-4-31b-it:free is
 * live + $0 on OpenRouter (checked 2026-12-03). */
export const ROUTER_COLD_BOOT_MODELS: readonly string[] = [
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'openai/gpt-oss-20b',
  'google/gemma-4-31b-it:free',
];

/** F5 (R2): does the explicitly requested model go to the head of the
 * chain? Same gates as before (not excluded / not non-generative /
 * provider keyed / not already in the chain) PLUS liveness — but only
 * when the catalog is known. When the catalog is empty (cold boot) the
 * model is assumed live: `isModelLive` is false for every id on an empty
 * catalog, and gating on it there would drop the user's chosen model
 * entirely. When the catalog IS known and the id is absent, the explicit
 * model is not attempted first (one wasted 404) — the turn falls through
 * to the chain head. Exported so tests can pin the decision. */
export function explicitModelGoesFirst(
  model: string,
  seenModels: Set<string>,
  keyedProviders: Set<RouterProvider>,
): boolean {
  const catalogKnown = listCatalogIds().length > 0;
  // R2P2 S04 M1: expiry is checked independently of catalog warmth —
  // the cold-catalog liveness assumption must not resurrect an
  // expired time-limited free id (isExplicitModelAdmissible).
  const live = isExplicitModelAdmissible(model) && (!catalogKnown || isModelLive(model));
  // L5 (slice 23): providerOfModel returns 'freellmapi' for an id the
  // router cannot place — such an id has no keyed provider here, so it
  // never goes first (it falls through to the chain head instead of
  // being sent to Gemini for a 404).
  const provider = providerOfModel(model);
  const keyed = provider !== 'freellmapi' && keyedProviders.has(provider);
  return keyed && !seenModels.has(model) && live && isModelHealthy(model);
}

function resolveAutoModel(auto: string): string {
  // Merge fix (audit triage): filter router pseudo-models out of the
  // chain — with an empty live catalog getChainForTask returns only the
  // ROUTER_CHAINS floor (['auto:fast', 'auto:balanced']), so cheap()
  // would return the chain tail 'auto:balanced' and the auto:smart /
  // auto:balanced branches could return an 'auto:' alias that no
  // provider is keyed for (slice 23 changed providerOfModel's default
  // to 'freellmapi'). Filtering lets cheap() fall back to the
  // hardcoded 'gemini-3.5-flash-lite' and the other branches to their
  // hardcoded real models.
  const chain = (task: TaskKind): string[] => getChainForTask(task, undefined, 8).map((e) => e.model).filter((m) => !m.startsWith('auto:'));
  const cheap = (): string => {
    const chat = chain('chat');
    // R2-P3-S03-M1: never fall back to the chat-chain tail — when
    // Hydrogen is the only live chat model the tail IS Hydrogen, and
    // every auto:fast caller (planner/casual/intent/history/memory)
    // is budgeted cheap-only. The hardcoded flash-lite is gated by
    // liveness/keyed checks downstream like any candidate.
    return chat.find((id) => /flash-lite|gpt-oss-20b|lfm-3/i.test(id)) || 'gemini-3.5-flash-lite';
  };
  switch (auto) {
    case 'auto:smart':
    case 'auto:reliable':
      return chain('coding')[0] || 'gemini-4-hydrogen';
    case 'auto:fast':
    case 'auto:cheap':
      return cheap();
    case 'auto:balanced':
      return chain('chat')[0] || 'gemini-3.8-flash';
    default:
      return ''; // unknown auto:* is rejected, never widened (B03-L2)
  }
}
export const KNOWN_AUTO_MODELS: ReadonlySet<string> = new Set(['auto:smart','auto:reliable','auto:fast','auto:cheap','auto:balanced']);

/**
 * Ordered candidates for an `auto:` profile, head = resolveAutoModel.
 * The profile is a cross-provider blend (llmClient CHEAP_SEED comment),
 * but resolveAutoModel alone is Gemini-biased: on a cold catalog it
 * returns a Gemini id, so a Groq-only or OpenRouter-only key pool got
 * NO_LIVE_MODEL from every caller-constrained cheap/smart chain
 * (S03-M1 removed the cold-boot padding that used to rescue this).
 * The caller-chain builder walks this list and takes every candidate
 * that passes the same gates (keyed provider, live, generative, not
 * excluded) in profile order (R2-P3-S03-L3 candidate depth) — the
 * head is identical to the old single resolution whenever usable.
 */
function autoModelCandidates(auto: string): string[] {
  const head = resolveAutoModel(auto);
  switch (auto) {
    case 'auto:smart':
    case 'auto:reliable':
      return [head, 'gemini-4-hydrogen', 'openai/gpt-oss-120b', 'google/gemma-4-31b-it:free'];
    case 'auto:fast':
    case 'auto:cheap':
      return [
        head,
        'gemini-3.5-flash-lite',
        'gemini-3.1-flash-lite',
        'openai/gpt-oss-20b',
        'google/gemma-4-31b-it:free',
        'google/gemma-4-26b-a4b-it:free',
      ];
    case 'auto:balanced':
      return [head, 'gemini-3.8-flash', 'openai/gpt-oss-120b', 'google/gemma-4-31b-it:free'];
    default:
      return [];
  }
}

// ---------------------------------------------------------------------------
// Usage tracking (dashboard Usage tab)
// ---------------------------------------------------------------------------
/** A20 (L105): whether the token numbers are provider-reported (false)
 * or a ~1-token-per-4-chars estimate (true). The Usage tab shows "~est"
 * for estimated rows instead of presenting estimates as exact numbers. */
interface ModelUsage { requests: number; promptTokens: number; completionTokens: number; estimated: boolean; estimatedAt?: number; }
/** Phase 7 (byKey): per-key attribution — requests served by a key plus
 * when it last served one, keyed by the key's 12-char fingerprint prefix.
 * Never a key value, never a full fingerprint. */
interface KeyUsage { requests: number; lastUsedAt: number; }
/** R3 MEMORY M2: both usage maps are capped — a distinct map entry (plus
 * a persisted-file entry) used to be created per distinct client-
 * supplied model string, forever, because the requested id was never
 * validated against the catalog before it became a key. 500 entries is
 * far past the live catalog (hundreds of models); the oldest
 * first-seen entry is evicted when the cap is hit. */
export const ROUTER_USAGE_MAX_MODELS = 500;
export const ROUTER_USAGE_MAX_KEYS = 500;
const usageByModel = new Map<string, ModelUsage>();
/** R4 S04 M-2: ids admitted to usageByModel while uncatalogued
 * (at most MODEL_USAGE_MAX_UNCATALOGUED) — the visibility budget.
 * Shared helper: resolveUncataloguedModelKey in modelChain. */
const uncataloguedUsageKeys = new Set<string>();
const usageByKey = new Map<string, KeyUsage>();
/** L3 (slice 23): the in-flight usage load, shared by concurrent
 * callers. The old `usageLoaded` boolean was set BEFORE the async
 * read, so a second concurrent call proceeded with an empty map and
 * its rows were then overwritten by the first load. Awaiting one
 * shared promise makes every caller see the loaded map. */
let usageLoadPromise: Promise<void> | null = null;
// R2-P3-S23-L5: true when router-usage.json existed at load but
// could not be read (non-ENOENT) or a corrupt file could not be
// preserved. The in-memory map then holds only post-boot rows, so a
// save must not overwrite the unread history — it first retries the
// load and merges (readAndMergeUsageFile), or skips the write.
let usageLoadIncomplete = false;

function isEnoent(err: unknown): boolean {
  return err !== null && typeof err === 'object' && (err as { code?: unknown }).code === 'ENOENT';
}

// Test-only override for the known-model set (the live catalog is
// populated by refreshCatalog, which a unit test cannot drive). Same
// pattern as setSessionOwnersFileForTests: production never calls this.
let knownModelsOverride: Set<string> | null = null;
/** Test-only: fix the known-model set used by recordUsage, or null to
 * use the live catalog again. */
export function setRouterKnownModelsForTests(ids: string[] | null): void {
  knownModelsOverride = ids === null ? null : new Set(ids);
}
/** Test-only: how many model entries the usage map currently holds. */
export function routerUsageModelCountForTests(): number {
  return usageByModel.size;
}
/** Test-only: record one usage row through the real recordUsage path
 * (normalisation + caps). Production calls recordUsage internally. */
export function recordRouterUsageForTests(model: string, promptTokens: number, completionTokens: number, keyPrefix?: string): void {
  recordUsage(model, promptTokens, completionTokens, keyPrefix);
}
/** Test-only: how many key entries the usage map currently holds. */
export function routerUsageKeyCountForTests(): number {
  return usageByKey.size;
}
/** Test-only: snapshot of the usage map's keys + the unknown bucket. */
export function routerUsageSnapshotForTests(): { models: string[]; unknownRequests: number } {
  return {
    models: [...usageByModel.keys()],
    unknownRequests: usageByModel.get('unknown')?.requests ?? 0,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
function isModelUsage(value: unknown): value is ModelUsage {
  if (!isRecord(value)) return false;
  return typeof value.requests === 'number' && typeof value.promptTokens === 'number' && typeof value.completionTokens === 'number'
    && (value.estimated === undefined || typeof value.estimated === 'boolean')
    && (value.estimatedAt === undefined || typeof value.estimatedAt === 'number');
}
function isKeyUsage(value: unknown): value is KeyUsage {
  if (!isRecord(value)) return false;
  return typeof value.requests === 'number' && typeof value.lastUsedAt === 'number';
}

/** Merge a parsed router-usage.json into the in-memory maps by
 * ADDING counts: on the first load the maps hold at most rows
 * recorded before the load finished, and on a recovery re-read
 * (R2-P3-S23-L5) they hold the post-boot increments — either way the
 * file rows and the in-memory rows are disjoint increments of the
 * same totals, so summing is the correct merge. */
const clampCount = (n: number): number => Number.isFinite(n) ? Math.max(0, Math.min(1e12, Math.floor(n))) : 0;
function mergeUsageFile(parsed: Record<string, unknown>): void {
  let entries = 0;
  for (const [k, v] of Object.entries(parsed)) {
    if (++entries > 5000 || k.length > 300) continue;
    // Phase 7: top-level `byKey` holds per-key attribution. A legacy
    // file has no `byKey` — it loads with an empty per-key map and gains
    // `byKey` on the next write. Per-model entries load untouched.
    if (k === 'byKey') {
      if (isRecord(v)) {
        for (const [prefix, ku] of Object.entries(v).slice(0, ROUTER_USAGE_MAX_KEYS)) {
          if (prefix.length > 64 || !isKeyUsage(ku)) continue;
          const cur = usageByKey.get(prefix);
          if (cur) {
            cur.requests += clampCount(ku.requests);
            cur.lastUsedAt = Math.max(cur.lastUsedAt, ku.lastUsedAt);
          } else {
            usageByKey.set(prefix, { requests: clampCount(ku.requests), lastUsedAt: clampCount(ku.lastUsedAt) });
          }
        }
      }
      continue;
    }
    if (!isModelUsage(v)) continue;
    const cur = usageByModel.get(k);
    if (cur) {
      cur.requests += clampCount(v.requests);
      cur.promptTokens += clampCount(v.promptTokens);
      cur.completionTokens += clampCount(v.completionTokens);
      if (v.estimated === true) { cur.estimated = true; cur.estimatedAt = Math.max(cur.estimatedAt ?? 0, v.estimatedAt ?? 0); }
    } else {
      if (usageByModel.size >= ROUTER_USAGE_MAX_MODELS) {
        const oldest = usageByModel.keys().next().value;
        if (oldest !== undefined) usageByModel.delete(oldest);
      }
      usageByModel.set(k, { requests: clampCount(v.requests), promptTokens: clampCount(v.promptTokens), completionTokens: clampCount(v.completionTokens), estimated: v.estimated === true, estimatedAt: v.estimatedAt });
    }
  }
  while (usageByKey.size > ROUTER_USAGE_MAX_KEYS) {
    const oldest = usageByKey.keys().next().value;
    if (oldest === undefined) break;
    usageByKey.delete(oldest);
  }
}

/** Read + merge router-usage.json once. Returns false only when the
 * file exists but could not be accounted for (read failure, or
 * corrupt and unpreservable) — the caller then marks the load
 * incomplete so saves do not overwrite it. ENOENT (no usage yet)
 * and corrupt-but-preserved both return true. */
async function readAndMergeUsageFile(): Promise<boolean> {
  let raw: string;
  try {
    const stat = await fs.stat(USAGE_FILE).catch(() => null);
    if (stat && stat.size > 4 * 1024 * 1024) { console.error('[router] router-usage.json exceeds size cap — not loading.'); return false; }
    raw = await fs.readFile(USAGE_FILE, 'utf-8');
  } catch (readErr) {
    if (isEnoent(readErr)) return true;
    console.error('[router] Could not read router-usage.json — usage history is unavailable until it can be read, and saves will not overwrite it:', readErr);
    return false;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (parseErr) {
    // L3 (slice 23) / D4 (same as router-keys.json): a corrupt
    // router-usage.json used to be silently discarded (`catch {}`
    // → empty map) and the next save overwrote it with in-memory
    // data — usage history lost with no trace. Preserve the corrupt
    // file for inspection and start with empty usage.
    const backup = `${USAGE_FILE}.corrupt-${String(Date.now())}`;
    const preserved = await fs.rename(USAGE_FILE, backup).then(() => true).catch((e: unknown) => { console.error('[router] Could not preserve corrupt router-usage.json as ' + backup + ':', e); return false; });
    console.error(`[router] router-usage.json is corrupt JSON — preserved as ${backup}, starting with empty usage:`, parseErr);
    return preserved;
  }
  if (isRecord(parsed)) mergeUsageFile(parsed);
  return true;
}

async function loadUsage(): Promise<void> {
  if (usageLoadPromise) return usageLoadPromise;
  usageLoadPromise = (async () => {
    // R2-P3-S23-L5: a non-ENOENT read failure used to be cached as
    // "no usage yet" for the process lifetime, and the first save
    // overwrote the intact history with post-boot rows only.
    if (!await readAndMergeUsageFile()) usageLoadIncomplete = true;
  })();
  return usageLoadPromise;
}

let saveTimer: NodeJS.Timeout | null = null;
// R2-P3-S23-L5: saves are serialised (the debounce timer is cleared
// when it fires, not when the write completes, so a slow write let
// a second writeFile to the same path run concurrently) and atomic
// (tmp + rename, mirroring saveDashboardKeys — the old in-place
// write truncated first, so a crash mid-write left a corrupt file
// and the next boot dropped the whole history).
let usageSaveQueue: Promise<void> = Promise.resolve();

async function saveUsageNow(): Promise<void> {
  // Never write before the initial load has merged the file rows —
  // a debounced save racing the load would overwrite the history
  // (and the load would then merge the overwritten file back).
  await loadUsage();
  if (usageLoadIncomplete) {
    // Retry the load and merge before writing; while the file is
    // still unreadable, skip this save rather than overwrite the
    // history it holds. The next recordUsage reschedules.
    if (!await readAndMergeUsageFile()) {
      console.error('[router] Skipping usage save — router-usage.json is still unreadable and must not be overwritten.');
      return;
    }
    usageLoadIncomplete = false;
  }
  await fs.mkdir(DATA_DIR, { recursive: true });
  const tmp = `${USAGE_FILE}.tmp-${String(process.pid)}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    await fs.writeFile(tmp, JSON.stringify({ ...Object.fromEntries(usageByModel), byKey: Object.fromEntries(usageByKey) }, null, 2), 'utf-8');
    await fs.rename(tmp, USAGE_FILE);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

function queueUsageSave(): Promise<void> {
  const run = usageSaveQueue.then(
    () => saveUsageNow(),
    () => saveUsageNow(),
  );
  usageSaveQueue = run.then(() => undefined, () => undefined);
  return run;
}

/** Test-only: run a usage save now (through the real queue) instead
 * of waiting out the 5 s debounce. Production uses saveUsageSoon. */
export function flushRouterUsageForTests(): Promise<void> {
  return queueUsageSave();
}

/** B20-H6: production shutdown flush — cancel the debounce and
 * write now through the real queue. */
export async function flushRouterUsage(): Promise<void> {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  await queueUsageSave().catch((e: unknown) => { console.error('[router] Failed to persist usage on shutdown:', e); });
}

function saveUsageSoon(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    // LOW bug (silent write failure): the old `.catch(() => {})` dropped
    // usage data without a trace. Log it as an error.
    queueUsageSave().catch((e: unknown) => { console.error('[router] Failed to persist usage:', e); });
  }, 5000);
  saveTimer.unref();
}

/** R4 S04 F-08: the known-model Set is cached and rebuilt only when
 * the catalog refreshes (catalogStatus().fetchedAt changes) — the old
 * code rebuilt it from listCatalogIds() on every recordUsage call, a
 * few hundred strings allocated and discarded per served reply. */
let cachedKnownModels: { key: string; set: Set<string> } | null = null;
function liveKnownModels(): Set<string> {
  const st = catalogStatus();
  const key = `${String(catalogVersionForCache())}:${String(st.fetchedAt)}:${String(st.total)}:${st.sources.join(',')}`;
  if (cachedKnownModels && cachedKnownModels.key === key) return cachedKnownModels.set;
  const set = new Set(listCatalogIds());
  cachedKnownModels = { key, set };
  return set;
}
/** Test-only: the known-model Set recordUsage would use right now
 * (override when set, else the cached live-catalog Set). Lets a test
 * assert the F-08 cache reuses one Set instance across calls. */
export function routerKnownModelsSetForTests(): Set<string> {
  return knownModelsOverride ?? liveKnownModels();
}

/** R4 S04 M-2: normalise a model id before it becomes a usage key.
 * The router's chain models are catalog ids; `auto:*` pseudo-models are
 * legitimate router input. An uncatalogued id keeps its OWN key while
 * fewer than MODEL_USAGE_MAX_UNCATALOGUED distinct uncatalogued ids are
 * tracked, so the owner can still see which model burned quota in the
 * router usage report; past that bound it collapses into the shared
 * 'unknown' bucket (the R3 M2 behaviour). The scheme is
 * resolveUncataloguedModelKey from modelChain — shared with the
 * modelChain usage map, so the two maps agree. `known` is the live
 * catalog set, or the test override when set. */
function normaliseUsageModel(model: string, known: Set<string>): string {
  return resolveUncataloguedModelKey(model, (id) => known.has(id), uncataloguedUsageKeys);
}

function recordUsage(model: string, promptTokens: number, completionTokens: number, keyPrefix?: string, estimated = false): void {
  // R3 MEMORY M2 / R4 F-08: validate against the live catalog (cached
  // Set, rebuilt only when the catalog refreshes) and cap both maps.
  const known = knownModelsOverride ?? liveKnownModels();
  const key = normaliseUsageModel(model, known);
  const cur = usageByModel.get(key) || { requests: 0, promptTokens: 0, completionTokens: 0, estimated: false };
  cur.requests++;
  // C03-L11: per-call clamp 10M (lifetime totals still clamp 1e12).
  const clampPerCall = (n: number): number => Math.min(10_000_000, clampCount(n));
  cur.promptTokens += clampPerCall(promptTokens);
  cur.completionTokens += clampPerCall(completionTokens);
  // C03-L11: estimated flag is a 24 h window, not sticky forever.
  if (estimated) { cur.estimated = true; cur.estimatedAt = Date.now(); }
  else if (cur.estimatedAt !== undefined && Date.now() - cur.estimatedAt > 24 * 3600 * 1000) cur.estimated = false;
  if (!usageByModel.has(key) && usageByModel.size >= ROUTER_USAGE_MAX_MODELS) {
    const oldest = usageByModel.keys().next().value;
    if (oldest !== undefined && oldest !== key) {
      usageByModel.delete(oldest);
      uncataloguedUsageKeys.delete(oldest);
    }
  }
  usageByModel.set(key, cur);
  if (keyPrefix) {
    const keyCur = usageByKey.get(keyPrefix) || { requests: 0, lastUsedAt: 0 };
    keyCur.requests++;
    keyCur.lastUsedAt = Date.now();
    if (!usageByKey.has(keyPrefix) && usageByKey.size >= ROUTER_USAGE_MAX_KEYS) {
      const oldestKey = usageByKey.keys().next().value;
      if (oldestKey !== undefined && oldestKey !== keyPrefix) usageByKey.delete(oldestKey);
    }
    usageByKey.set(keyPrefix, keyCur);
  }
  saveUsageSoon();
}

// STEP 15 (b): real token counts on the streaming path. Streaming SSE
// chunks carry the provider's usage in the final chunk — OpenAI shape
// (`usage: { prompt_tokens, completion_tokens }`, sent when
// stream_options.include_usage is requested) or Gemini native shape
// (`usageMetadata: { promptTokenCount, candidatesTokenCount }`). Returns
// null when the chunk carries no usage. The usage chunk is the LAST chunk,
// so the last non-null value wins (never summed — it is a turn total).
export function parseSseUsageChunk(json: unknown): { promptTokens: number; completionTokens: number; cachedTokens?: number } | null {
  if (!isRecord(json)) return null;
  const u = isRecord(json.usage) ? json.usage : null;
  if (u && typeof u.prompt_tokens === 'number') {
    // Slice 1: provider-reported cached input tokens (OpenAI shape:
    // usage.prompt_tokens_details.cached_tokens, honoured by OpenRouter
    // / Groq on the final usage chunk). Absent when not reported.
    const details = isRecord(u.prompt_tokens_details) ? u.prompt_tokens_details : null;
    const cached = details && typeof details.cached_tokens === 'number' ? details.cached_tokens : undefined;
    return {
      promptTokens: clampCount(u.prompt_tokens),
      completionTokens: typeof u.completion_tokens === 'number' ? clampCount(u.completion_tokens) : 0,
      ...(cached !== undefined ? { cachedTokens: cached } : {}),
    };
  }
  const rawMeta = json.usageMetadata ?? json.usage_metadata;
  const m = isRecord(rawMeta) ? rawMeta : null;
  if (m && typeof m.promptTokenCount === 'number') {
    // Slice 1: Gemini native shape — cachedContentTokenCount is the
    // implicit-cache read for this request.
    const cached = typeof m.cachedContentTokenCount === 'number' ? m.cachedContentTokenCount : undefined;
    return {
      promptTokens: clampCount(m.promptTokenCount),
      completionTokens: typeof m.candidatesTokenCount === 'number' ? clampCount(m.candidatesTokenCount) : 0,
      ...(cached !== undefined ? { cachedTokens: cached } : {}),
    };
  }
  return null;
}

/** Rough token estimate (~1 token per 4 chars) — only the fallback when a
 * provider sends no usage at all. Never record (0, 0) for a served reply. */
export function estimateTokensFromChars(chars: number): number {
  return Math.max(0, Math.ceil(chars / 4));
}

// R2-P1-S23-L4: cancel reason the mount relay passes when it abandons
// a stalled stream — meterStreamUsage treats it as a failed turn (see
// cancel() below), not as a later success.
export const ROUTER_STREAM_STALL_REASON = 'router-stream-stalled';

// R2-P1-S23-L1: the message of a provider-sent SSE error event
// (`data: {"error": ...}`), or null when the chunk carries none.
// R2-P2-S23-L3: the same extractor serves the non-stream 200-with-
// error-body check below, including the string form (`"error": "..."`)
// some OpenAI-compatible endpoints send.
function sseErrorMessage(json: unknown): string | null {
  if (!isRecord(json)) return null;
  if (typeof json.error === 'string') return json.error ? json.error : 'Provider stream error';
  if (!isRecord(json.error)) return null;
  const m = json.error.message;
  return typeof m === 'string' && m ? m : 'Provider stream error';
}

/** R2-P3-S23-L2: the HTTP-status class of a provider error body, or
 * undefined when it carries none. An OpenAI-shaped error body holds
 * the same information as the HTTP status line (`error.code` /
 * `error.status`, numeric or numeric-string, plus `error.type` /
 * gRPC-style `error.status` names) — discarding it made a
 * request-shaped 400 delivered as HTTP 200 park every key for 60 s
 * and walk the whole key×model grid, where the identical failure
 * delivered as HTTP 400 breaks to the next model and parks nothing. */
function providerErrorBodyStatus(json: unknown): number | undefined {
  if (!isRecord(json) || !isRecord(json.error)) return undefined;
  const err = json.error;
  for (const field of [err.code, err.status]) {
    const n = typeof field === 'number' ? field : typeof field === 'string' && /^\d{3}$/.test(field.trim()) ? Number(field.trim()) : NaN;
    if (Number.isInteger(n) && n >= 400 && n <= 599) return n;
  }
  const name = typeof err.type === 'string' ? err.type : typeof err.status === 'string' ? err.status : '';
  switch (name) {
    case 'invalid_request_error':
    case 'INVALID_ARGUMENT':
      return 400;
    case 'not_found_error':
    case 'NOT_FOUND':
      return 404;
    case 'authentication_error':
    case 'UNAUTHENTICATED':
      return 401;
    case 'permission_error':
    case 'PERMISSION_DENIED':
      return 403;
    case 'rate_limit_error':
    case 'RESOURCE_EXHAUSTED':
      return 429;
    case 'overloaded_error':
    case 'api_error':
    case 'INTERNAL':
    case 'UNAVAILABLE':
      return 500;
    default:
      return undefined;
  }
}

/** A non-stream HTTP 200 carrying a provider error body (no usable
 * choices), with the body's status class when it carries one — the
 * catch in routeChatCompletion mirrors the HTTP-status path for it. */
class ProviderErrorBodyError extends Error {
  status: number | undefined;
  constructor(message: string, status: number | undefined) {
    super(message);
    this.status = status;
  }
}

// STEP 15 (b): wrap an upstream SSE response so its bytes pass through
// unchanged while the final usage chunk is captured. Exactly one
// recordUsage call happens per stream: the provider-reported numbers when
// a usage chunk arrived, otherwise an estimate from the streamed content
// (completion) and the request messages + tools (prompt). The wrapper is
// transparent to the relay in mountRouter (it just reads response.body).
export function meterStreamUsage(model: string, req: RouterChatRequest, upstream: Response, keyPrefix?: string, onStreamError?: (message: string, servedContent: boolean) => void, onStreamSuccess?: () => void): Response {
  const upstreamBody = upstream.body;
  if (!upstreamBody) {
    recordUsage(model, estimateTokensFromChars(JSON.stringify(req.messages).length + JSON.stringify(req.tools ?? []).length), 0, keyPrefix);
    return upstream;
  }
  const promptChars = JSON.stringify(req.messages).length + JSON.stringify(req.tools ?? []).length;
  let usage: { promptTokens: number; completionTokens: number } | null = null;
  let completionChars = 0;
  let sawToolCall = false;
  let finishReason: string | null = null;
  let recorded = false;
  // R2-P1-S23-L1: a provider-sent SSE error event (`data: {"error":
  // ...}` after HTTP 200 — content filter, mid-stream quota error)
  // is a failed turn, not a served one. The stream closes normally
  // afterwards, so without this the key kept its success and the
  // reservation was consumed.
  let sseError: string | null = null;
  // R2-P1-S23-L4: the relay abandoned the stream (stall/timeout) —
  // also a failed turn, not a later success.
  // The failure is reported at most once — a stream can both carry an
  // error event and then fail its read, and the caller's callback
  // records a key failure + refunds the reservation each time it runs.
  let errorReported = false;
  const reportStreamError = (message: string): void => {
    if (errorReported) return;
    errorReported = true;
    try {
      onStreamError?.(message, completionChars > 0 || sawToolCall);
    } catch { /* failure reporting must never break the error event below */ }
  };
  const recordOnce = (): void => {
    if (recorded) return;
    recorded = true;
    // R2-P1-S23-L1/L4: a stream that errored mid-stream or was
    // abandoned is not a served turn — no usage row for it.
    // C03-M11: every delivered send is metered once — an SSE error
    // or abandonment after the provider accepted the request still
    // consumed quota. (Reservation refund is the caller's decision,
    // gated on content below.)
    // A20 (L105): provider-reported usage when a usage chunk arrived,
    // otherwise a character-count estimate — flagged, never exact.
    if (usage) recordUsage(model, usage.promptTokens, usage.completionTokens, keyPrefix, false);
    else recordUsage(model, estimateTokensFromChars(promptChars), estimateTokensFromChars(completionChars), keyPrefix, true);
  };
  const reader = upstreamBody.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  // R2-P2-S23-L4: pull-based flow control + a byte cap. The old
  // start() loop read the upstream as fast as it arrived and enqueued
  // regardless of consumer demand, and the line buffer grew without
  // bound — a slow client (or a single newline-less SSE line) buffered
  // the whole stream in process memory on the 512 MB instance. Now
  // one upstream read happens per consumer pull, and past
  // ROUTER_STREAM_MAX_BYTES total (or buffered in one line) the stream
  // fails like a mid-stream error: reported once, SSE error event,
  // upstream cancelled, no usage row.
  let totalBytes = 0;
  let finished = false;
  let cancelled = false;
  const processLine = (line: string, countContent: boolean): void => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:') || trimmed === 'data: [DONE]') return;
    try {
      const json: unknown = JSON.parse(trimmed.slice(5).trim());
      const u = parseSseUsageChunk(json);
      if (u) usage = u;
      // R2-P1-S23-L1: a provider-sent error event mid-stream.
      const errMsg = sseErrorMessage(json);
      if (errMsg && !sseError) sseError = errMsg;
      if (countContent) {
        const choices = isRecord(json) && Array.isArray(json.choices) ? json.choices : null;
        const first = choices && isRecord(choices[0]) ? choices[0] : null;
        const delta = first && isRecord(first.delta) ? first.delta : null;
        const content = delta?.content;
        if (typeof content === 'string') completionChars += content.length;
        // C03-M11: reasoning deltas are content, not an empty stream.
        for (const field of ['reasoning', 'reasoning_content']) {
          const r = delta?.[field];
          if (typeof r === 'string') completionChars += r.length;
        }
        if (delta && (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0)) sawToolCall = true;
        if (first && typeof first.finish_reason === 'string') finishReason = first.finish_reason;
      }
    } catch { /* not a JSON SSE data line — ignore */ }
  };
  let successReported = false;
  const reportSuccessOnce = (): void => {
    if (successReported) return;
    successReported = true;
    try { onStreamSuccess?.(); } catch { /* accounting only */ }
  };
  const finish = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
    if (finished) return;
    finished = true;
    if (sseError) reportStreamError(sseError);
    else if (completionChars === 0 && !sawToolCall) { sseError = 'Model returned an empty stream'; reportStreamError(sseError); }
    else if (finishReason === 'length') { sseError = 'Model reply was truncated (finish_reason length)'; reportStreamError(sseError); }
    else reportSuccessOnce();
    recordOnce();
    try { controller.close(); } catch { /* already closed */ }
  };
  const enqueueErrorEvent = (controller: ReadableStreamDefaultController<Uint8Array>, message: string): void => {
    try {
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ error: { message: scrubKeyMaterial(message).slice(0, 300), type: 'server_error' } })}\n\n`));
    } catch { /* the controller is already closed — nothing to send to */ }
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (finished || cancelled) return;
      let readResult: ReadableStreamReadResult<Uint8Array>;
      try {
        readResult = await reader.read();
      } catch (err) {
        // L1 (slice 23) / ERR-M3: the upstream died mid-stream. Report
        // it (key cooldown + reservation refund via the caller) and
        // enqueue an SSE error event so the client can tell a failed
        // stream from a finished one, instead of counting a truncated
        // reply as a served turn.
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : 'Upstream stream failed';
        reportStreamError(msg);
        enqueueErrorEvent(controller, msg);
        finish(controller);
        return;
      }
      if (cancelled || finished) return;
      const { done, value } = readResult;
      if (done) {
        const tail = decoder.decode();
        if (tail) buffer += tail;
        // R2-P1-S23-L1: the leftover buffered line is processed even
        // when the decoder has nothing left to flush (for ASCII input
        // decoder.decode() returns '' and the old `if (tail)` guard
        // skipped it) — a provider error event sent as the final line
        // with no trailing newline must still be caught.
        if (buffer) {
          for (const line of buffer.split('\n')) processLine(line, true);
          buffer = '';
        }
        finish(controller);
        return;
      }
      totalBytes += value.byteLength;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';
      if (totalBytes > ROUTER_STREAM_MAX_BYTES || buffer.length > ROUTER_STREAM_MAX_BYTES) {
        // R2-P2-S23-L4: over the stream cap — do not relay this chunk;
        // fail the turn (single report, no usage row) and release the
        // upstream connection instead of buffering without bound.
        sseError = `Model ${model} stream exceeds the ${String(Math.round(ROUTER_STREAM_MAX_BYTES / 1024 / 1024))} MB size cap`;
        reportStreamError(sseError);
        enqueueErrorEvent(controller, sseError);
        reader.cancel().catch(() => {});
        finish(controller);
        return;
      }
      controller.enqueue(value);
      for (const line of lines) processLine(line, true);
    },
    cancel(reason?: unknown) {
      cancelled = true;
      // R2-P1-S23-L4: a relay-abandoned stream (stall/timeout) is a
      // failed turn, not a later success — report it so the key cools
      // down and the reservation is refunded, and recordOnce below
      // skips the usage row. A plain cancel (consumer went away)
      // keeps the old accounting: the usage recorded so far stands.
      if (reason === ROUTER_STREAM_STALL_REASON) {
        reportStreamError('Upstream stream stalled (no data for 60 s)');
      }
      // A provider error event already seen is a failed turn even if
      // the consumer cancels before the stream ends (the old start()
      // loop reported it in its finally; pull-based flow must do it
      // here, since no further pull will run finish()).
      if (sseError) reportStreamError(sseError);
      // C03-M11: plain cancel after content = served send: record
      // success (key/model/OpenRouter pool) as well as usage.
      else if (reason !== ROUTER_STREAM_STALL_REASON && (completionChars > 0 || sawToolCall)) reportSuccessOnce();
      recordOnce();
      reader.cancel().catch(() => {});
    },
  });
  const headers = new Headers(upstream.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  return new Response(stream, { status: upstream.status, headers });
}

export async function routerUsageSummary(includeByKey = false): Promise<{
  byModel: Array<{ model: string; requests: number; promptTokens: number; completionTokens: number; totalTokens: number; estimated: boolean }>;
  /** A20 (L106): per-key attribution (12-char fingerprint prefix) —
   * the usageByKey ledger is now returned, not just recorded.
   * SEC-L2 (full-code audit, Phase 2): the byKey ledger is owner-only —
   * a non-owner pairing must not see every pairing's key fingerprint
   * prefixes and request counts. Pass includeByKey=false for
   * non-owner callers (they still get the global byModel totals). */
  byKey: Array<{ keyPrefix: string; requests: number; lastUsedAt: number }>;
  totalRequests: number;
  totalTokens: number;
  costUsd: 0;
}> {
  await loadUsage();
  // C03-M11: byModel totals are owner-only too (includeByKey is the
  // owner flag) — non-owners/mount get empty aggregates.
  const byModel = includeByKey ? [...usageByModel.entries()]
    .map(([model, u]) => ({ model, requests: u.requests, promptTokens: u.promptTokens, completionTokens: u.completionTokens, totalTokens: u.promptTokens + u.completionTokens, estimated: u.estimated && (u.estimatedAt === undefined || Date.now() - u.estimatedAt <= 24 * 3600 * 1000) }))
    .sort((a, b) => b.totalTokens - a.totalTokens) : [];
  const byKey = includeByKey
    ? [...usageByKey.entries()]
      .map(([keyPrefix, u]) => ({ keyPrefix, requests: u.requests, lastUsedAt: u.lastUsedAt }))
      .sort((a, b) => b.requests - a.requests)
    : [];
  return {
    byModel,
    byKey,
    totalRequests: byModel.reduce((n, m) => n + m.requests, 0),
    totalTokens: byModel.reduce((n, m) => n + m.totalTokens, 0),
    costUsd: 0, // free tiers only — cost is always $0
  };
}

// ---------------------------------------------------------------------------
// Core routing
// ---------------------------------------------------------------------------
export interface RoutedResult {
  response: Response;
  model: string;
  provider: RouterProvider;
  keyName: string;
}

/** The task this turn is really doing, derived from the user messages —
 * the chain is quality-ordered per task, so a hardcoded 'coding' sent chat
 * turns down the coding chain and vice versa.
 * M1 (R1): classifyTask (llmClient) is the single classifier — word
 * boundaries, the translation override and bare-noun demotion live there.
 * The router has no TaskKind 'reasoning'; it maps to 'planning'. */
function taskOfRequest(req: RouterChatRequest): TaskKind {
  // C03-L11: classify from the FIRST substantive user message —
  // tool-result turns append synthetic user messages that derived
  // chat chains for coding work.
  const users = (Array.isArray(req.messages) ? req.messages : [])
    .filter((m): m is Record<string, unknown> => isRecord(m) && m.role === 'user');
  const textOf = (m: Record<string, unknown>): string => typeof m.content === 'string' ? m.content
    : Array.isArray(m.content)
      ? m.content.map((part: unknown) => isRecord(part) && typeof part.text === 'string' ? part.text : '').join(' ')
      : '';
  const substantive = users.map(textOf).filter((t) => t.trim().length >= 8
    && !/^(tool result|function result|observation)[:\s]/i.test(t.trim()));
  const text = substantive[0] ?? (users.length ? textOf(users[users.length - 1]) : '');
  const classified = classifyTask(text);
  return classified === 'reasoning' ? 'planning' : classified;
}

/** R2-P2-S03-M2: is a non-streaming 200 body a usable reply? Unparseable
 * JSON, or a choice with neither text content nor tool/function calls,
 * is a model failure — it must fail over, not be credited as a success
 * (the old code recorded success before anyone checked the content, so
 * one empty reply ended the sub-call and kept the model chain head).
 * Tool calls with empty text are a valid reply and stay usable —
 * but only when the caller actually sent tools (R2-P3-S03-L1):
 * chatOnce never sends tools and reads text only, so a hallucinated
 * tool-call-only reply to a tool-less request is an empty reply
 * there and must fail over instead of earning a success credit. */
function nonStreamReplyUsable(text: string, toolsSent: boolean): { usable: boolean; reason: string } {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { usable: false, reason: 'unparseable JSON' };
  }
  if (!isRecord(body) || !Array.isArray(body.choices)) return { usable: false, reason: 'empty reply' };
  const first: unknown = body.choices[0];
  if (!isRecord(first) || !isRecord(first.message)) return { usable: false, reason: 'empty reply' };
  const message = first.message;
  const hasToolCall = (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) || isRecord(message.function_call);
  if (hasToolCall && toolsSent) return { usable: true, reason: '' };
  const content = message.content;
  const out = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((part: unknown) => (isRecord(part) && typeof part.text === 'string' ? part.text : '')).join('')
      : '';
  if (first.finish_reason === 'length' && !hasToolCall) return { usable: false, reason: 'truncated reply' };
  if (out.trim()) return { usable: true, reason: '' };
  return { usable: false, reason: hasToolCall ? 'tool-call-only reply' : 'empty reply' };
}

class RouterCodedError extends Error {
  code: string;
  /** Seconds for the mount's Retry-After header, when known. */
  retryAfterSec: number | undefined;
  constructor(message: string, code: string, retryAfterSec?: number) {
    super(message);
    this.code = code;
    this.retryAfterSec = retryAfterSec;
  }
}

/** L2 (slice 23): a non-JSON-serializable request body is a client
 * bug — the /v1 mount answers 400 for this code, like NO_PROVIDER_KEYS. */
export const INVALID_REQUEST_BODY_CODE = 'INVALID_REQUEST_BODY';

/** R2-P1-S23-M1: coded routine-unavailability errors, so the /v1 mount
 * can answer 429/503 instead of 502 for them (the orchestrator treats
 * 502 as a retryable provider failure and would fail over through
 * models/keys that all hit the same budget). */
export const DAILY_BUDGET_REACHED_CODE = 'DAILY_BUDGET_REACHED';
export const KEYS_UNSELECTABLE_CODE = 'KEYS_UNSELECTABLE';

/** R2-P2-S23-M2: a delivered reply over the 1 MB cap is request/
 * model-shaped, not key-shaped — fail fast with this code (mount
 * 413, non-retryable) instead of re-sending through every remaining
 * key/model and surfacing an uncoded 502 that invites a retry. */
export const RESPONSE_TOO_LARGE_CODE = 'RESPONSE_TOO_LARGE';

/** R2-P2-S23-L2: keyed providers but no live model is routine
 * unavailability (mount 503), not a bad gateway (502). */
export const NO_LIVE_MODEL_CODE = 'NO_LIVE_MODEL';

/** R2-P3-S23-L1: the whole chain exhausted uniformly on provider
 * 429s — routine rate-limit exhaustion (mount 429 + Retry-After
 * when a provider sent one), not a bad gateway (502) that invites
 * an immediate re-walk into the same parked keys. */
export const PROVIDER_RATE_LIMITED_CODE = 'PROVIDER_RATE_LIMITED';

/** R2-P3-S23-L1: the whole chain exhausted uniformly on provider
 * 400s — the request itself is malformed (mount 400), not a bad
 * gateway the client should retry unchanged. */
export const PROVIDER_BAD_REQUEST_CODE = 'PROVIDER_BAD_REQUEST';

/** M2 (slice 23): the daily-use bookkeeping must never break the chat
 * path — the same rule recordRouterKeyFailure / recordRouterKeySuccess
 * already follow ("a failed persist must never break the chat path").
 * A failed reserve still sends (the in-memory count was already
 * bumped before the failed write, and the success is recorded with
 * alreadyReserved so the use is counted exactly once); a failed
 * refund only leaks one counted use, never the turn. */
async function reserveDailyUseSafe(provider: RouterProvider, key: string, googleSub?: string): Promise<boolean> {
  try {
    return await reserveDailyUse(provider, key, googleSub ?? undefined);
  } catch (e: unknown) {
    console.error('[router] reserveDailyUse failed — failing closed:', e);
    return false;
  }
}
async function refundDailyUseSafe(provider: RouterProvider, key: string, googleSub?: string): Promise<void> {
  try {
    await refundDailyUse(provider, key, googleSub ?? undefined);
  } catch (e: unknown) {
    console.error('[router] refundDailyUse failed — one reserved use may stay counted:', e);
  }
}

export async function routeChatCompletion(req: RouterChatRequest): Promise<RoutedResult> {
  // C03-M1/C1: explicit request identity wins over ALS; ALS only
  // fills gaps. Captured once — stream callbacks reuse it.
  const als = currentTurnIdentity();
  const explicit = req.ownerKey !== undefined || req.googleSub !== undefined;
  const identity = explicit
    ? { ownerKey: req.ownerKey, googleSub: req.googleSub, isOwnerOrAdmin: undefined }
    : { ownerKey: als?.ownerKey, googleSub: als?.googleSub, isOwnerOrAdmin: als?.isOwnerOrAdmin };
  return runWithTurnIdentity(identity, () => routeChatCompletionInner(req, identity));
}
async function routeChatCompletionInner(reqIn: RouterChatRequest, capturedIdentity: { ownerKey?: string; googleSub?: string | null }): Promise<RoutedResult> {
  const req: RouterChatRequest = {
    ...reqIn,
    ...(typeof reqIn.max_tokens === 'number'
      ? { max_tokens: Math.max(1, Math.min(128_000, Math.floor(reqIn.max_tokens))) } : {}),
  };
  // R2-P2-S03-L3: a pre-aborted caller signal counts no phantom
  // attempt — check unconditionally before any pool read / key loop
  // (the old check was skipped until attemptedAnyKey, so an abort
  // during pool reads still counted an attempt + reserve/refund).
  const throwIfCallerAborted = (): void => {
    if (!req.signal?.aborted) return;
    throw req.signal.reason instanceof Error
      ? req.signal.reason
      : new DOMException('The operation was aborted.', 'AbortError');
  };
  throwIfCallerAborted();
  await loadUsage();
  // F11 (2026-12-06): one per-turn pool-read cache (same turn, same
  // googleSub, 60 s TTL — never shared across turns or users).
  // R2-P3-S23-L6: it is created BEFORE the gate and threaded through
  // the gate, the configured-check, the chain builder and the
  // per-model key loop, so each provider's pool doc is read at most
  // once per turn — the old gate + configured-check each re-read all
  // three docs uncached on every exhausted-pool turn, doubling
  // Firestore reads exactly while the budget stayed exhausted. A
  // failed provider's cached failure is rethrown without another
  // retry round (total-outage reads stay 9 = 3 providers x 3
  // readPool attempts, the retry policy in userKeyPools.ts).
  const poolCache = createPoolReadCache(req.googleSub);
  // NO KEYS AT ALL: answer immediately in Bengali and point at the Keys
  // tab. Never rotate through keyless providers and never surface a
  // misleading "trying <next model>" error (live QA 2026-11-27).
  // Phase 6: the gate takes the request's lease holder, so a parallel
  // run holding every key still sees its own keys as selectable.
  // A pool READ failure is not "no keys" (2026-12-06 live incident: a
  // transient first-read failure was reported as "no API key added"
  // for a pool holding 35 keys): hasAnyRouterKey throws
  // KEY_POOL_READ_FAILED, and the gate answers with an honest
  // "could not read your key pool — try again" error under a distinct
  // code (never NO_PROVIDER_KEYS_CODE).
  let hasKey: boolean;
  try {
    hasKey = await hasAnyRouterKey(req.leaseHolder, req.ownerKey, req.googleSub, poolCache);
  } catch (err) {
    if (isKeyPoolReadFailed(err) || isKeyPoolDocInvalid(err)) {
      throw new RouterCodedError(isKeyPoolDocInvalid(err) ? KEY_POOL_DOC_INVALID_MESSAGE : KEY_POOL_READ_FAILED_MESSAGE, isKeyPoolDocInvalid(err) ? KEY_POOL_DOC_INVALID_CODE : KEY_POOL_READ_FAILED_CODE);
    }
    throw err;
  }
  if (!hasKey && !req.unfiltered) {
    // R2-P2-S23-L2: listRouterKeys already drops over-budget/disabled/
    // leased keys, so an exhausted-at-turn-start pool lands here too —
    // but "no API key has been added" (400) is false for it. Keys
    // configured but none selectable is the coded 429 class; only a
    // truly empty pool keeps NO_PROVIDER_KEYS.
    let configured = false;
    try {
      configured = await hasAnyConfiguredRouterKey({ ownerKey: req.ownerKey, googleSub: req.googleSub, poolCache });
    } catch (err) {
      if (isKeyPoolReadFailed(err) || isKeyPoolDocInvalid(err)) {
        throw new RouterCodedError(isKeyPoolDocInvalid(err) ? KEY_POOL_DOC_INVALID_MESSAGE : KEY_POOL_READ_FAILED_MESSAGE, isKeyPoolDocInvalid(err) ? KEY_POOL_DOC_INVALID_CODE : KEY_POOL_READ_FAILED_CODE);
      }
      throw err;
    }
    if (configured) {
      throw new RouterCodedError('Provider keys exist but none is selectable right now (daily budget reached, leased by another turn, or disabled) — try again shortly.', KEYS_UNSELECTABLE_CODE);
    }
    throw new RouterCodedError(NO_PROVIDER_KEYS_MESSAGE, NO_PROVIDER_KEYS_CODE);
  }
  // M1 (slice 23): the gate above reads the env-only unscoped pool —
  // the gate call must keep mirroring the owner filter, so it cannot
  // see the mount's unfiltered scope. For an unfiltered caller the
  // gate is only advisory: the chain builder below re-decides with
  // the full server-side pool (dashboard + secrets keys included)
  // and raises the honest coded error itself when no provider
  // survives, so a dashboard-only deploy no longer answers
  // NO_PROVIDER_KEYS over HTTP while the in-process path works.
  // poolReadFailed remembers a provider whose pool doc could not be
  // read this turn. A single provider's failure must NOT kill a turn
  // that has healthy keys on another provider (F11): the chain builder
  // and the per-model loop skip the failed provider and use the healthy
  // ones. It is raised honestly as KEY_POOL_READ_FAILED only when no
  // keyed provider survived at all, or when no model was ever attempted
  // because every model was skipped on a pool failure.
  let poolReadFailed: unknown = null;
  const task = taskOfRequest(req);
  let model = req.model || 'auto:balanced';
  if (model.startsWith('auto:')) {
    if (!KNOWN_AUTO_MODELS.has(model)) throw new RouterCodedError(`Unknown auto model: ${model}`, INVALID_REQUEST_BODY_CODE);
    model = resolveAutoModel(model);
  }
  let lastErr = new Error('No provider key is configured. Add Gemini / Groq / OpenRouter keys in the Keys tab or as env vars (GEMINI_API_KEYS / GROQ_API_KEYS / OPENROUTER_API_KEYS).');

  // Chain for this turn, built ONCE (not re-derived per failure):
  // Gemini first — the user's 10 Gemini keys are the deepest free pool, and
  // the old quality-ordered chain starved Gemini behind OpenRouter :free
  // models — then the full cross-provider chain, de-duplicated. Bound by
  // chain length (40), not a 5-attempt cap: keyless/excluded models are
  // pre-filtered OUT, so they can no longer burn attempts.
  const keyedProviders = new Set<RouterProvider>();
  const keysCache = new Map<RouterProvider, Awaited<ReturnType<typeof listRouterKeys>>>();
  for (const p of ['gemini', 'groq', 'openrouter'] as RouterProvider[]) {
    try {
      // M1 (slice 23): thread the caller's scope — an unfiltered
      // caller (the /v1 mount) reads the whole server-side pool, not
      // just env keys.
      const listed = await listRouterKeys(p, { leaseHolder: req.leaseHolder, ownerKey: req.ownerKey, googleSub: req.googleSub, unfiltered: req.unfiltered, poolCache });
      keysCache.set(p, listed);
      if (listed.length) keyedProviders.add(p);
    } catch (err) {
      // F11: one provider's transient pool-doc failure must not kill a
      // turn that has healthy keys on another provider — skip it and
      // build the chain from the providers that did read. The failure
      // is remembered: if NO provider survives, the turn fails honestly
      // with KEY_POOL_READ_FAILED below instead of the misleading
      // "no live model" error. Non-pool errors still throw.
      if (isKeyPoolReadFailed(err) || isKeyPoolDocInvalid(err)) {
        if (!poolReadFailed) poolReadFailed = err;
        continue;
      }
      throw err;
    }
  }
  if (keyedProviders.size === 0 && poolReadFailed) {
    throw new RouterCodedError(isKeyPoolDocInvalid(poolReadFailed) ? KEY_POOL_DOC_INVALID_MESSAGE : KEY_POOL_READ_FAILED_MESSAGE, isKeyPoolDocInvalid(poolReadFailed) ? KEY_POOL_DOC_INVALID_CODE : KEY_POOL_READ_FAILED_CODE);
  }
  // M1 (slice 23): an unfiltered caller skipped the gate's
  // NO_PROVIDER_KEYS throw above, so the chain builder is the
  // definitive no-keys check for it — answer the same coded error
  // when no provider has any key, instead of the generic "no live
  // model" error below (which the mount would answer as a 502).
  if (keyedProviders.size === 0 && req.unfiltered) {
    // R2-P2-S23-L2: same distinction at the chain-build stage — a
    // configured-but-unselectable pool is KEYS_UNSELECTABLE (429),
    // not "no key added" (400).
    let configured = false;
    try {
      configured = await hasAnyConfiguredRouterKey({ googleSub: req.googleSub, unfiltered: true, poolCache });
    } catch (err) {
      if (isKeyPoolReadFailed(err) || isKeyPoolDocInvalid(err)) {
        throw new RouterCodedError(isKeyPoolDocInvalid(err) ? KEY_POOL_DOC_INVALID_MESSAGE : KEY_POOL_READ_FAILED_MESSAGE, isKeyPoolDocInvalid(err) ? KEY_POOL_DOC_INVALID_CODE : KEY_POOL_READ_FAILED_CODE);
      }
      throw err;
    }
    if (configured) {
      throw new RouterCodedError('Provider keys exist but none is selectable right now (daily budget reached, leased by another turn, or disabled) — try again shortly.', KEYS_UNSELECTABLE_CODE);
    }
    throw new RouterCodedError(NO_PROVIDER_KEYS_MESSAGE, NO_PROVIDER_KEYS_CODE);
  }
  const ordered: string[] = [];
  const seenModels = new Set<string>();
  const pushChain = (entries: Array<{ model: string }>) => {
    for (const e of entries) {
      if (e.model.startsWith('auto:')) continue; // router pseudo-models, not callable models
      if (seenModels.has(e.model) || isModelExcluded(e.model)) continue;
      // L5 (slice 23): a 'freellmapi' id has no provider in this
      // router — it never enters a chain (the external FreeLLMAPI path
      // serves it), instead of being sent to Gemini for a 404.
      const entryProvider = providerOfModel(e.model);
      if (entryProvider === 'freellmapi' || !keyedProviders.has(entryProvider)) continue;
      seenModels.add(e.model);
      ordered.push(e.model);
    }
  };
  // R2-P2-S03-M1: a caller-supplied chain is a CONSTRAINT, not a hint.
  // Failover stays inside it, in caller order (auto: entries resolved,
  // excluded / non-generative / unkeyed / known-dead entries dropped) —
  // the old code passed only the head and re-derived a quality chain
  // here, so a cheap-only planner/casual/vision sub-call failed over
  // to Hydrogen. No chain (the /v1 mount) keeps the derivation below.
  const callerChain = (req.chain ?? []).filter((m) => typeof m === 'string' && m.length > 0);
  if (callerChain.length) {
    const catalogKnown = listCatalogIds().length > 0;
    const collected: string[] = [];
    for (const entry of callerChain) {
      // An `auto:` entry contributes ALL its usable profile candidates
      // in profile order (see autoModelCandidates) — a Groq-only pool
      // must not die on a Gemini-biased single resolution, and a
      // cold-boot chain that is only ['auto:fast'] keeps cross-model
      // depth when the head 429s/times out (R2-P3-S03-L3; the old
      // first-usable-and-break left it a single model). Every
      // candidate is inside the caller's stated profile constraint.
      // Explicit entries stay single-candidate: the constraint is
      // the point (S03-M1).
      const candidates = entry.startsWith('auto:') ? autoModelCandidates(entry) : [entry];
      for (const resolved of candidates) {
        // R2-P3-S04-M1: the shared admissibility gate runs warm OR cold —
        // exclusion / non-generative / expiry are one check, so an
        // expired time-limited free id in a caller chain is never
        // attempted just because the catalog has not warmed yet (the
        // isModelLive check below only runs on a warm catalog).
        if (seenModels.has(resolved) || !isExplicitModelAdmissible(resolved)) continue;
        if (catalogKnown && !isModelLive(resolved)) continue;
        const entryProvider = providerOfModel(resolved);
        if (entryProvider === 'freellmapi' || !keyedProviders.has(entryProvider)) continue;
        seenModels.add(resolved);
        collected.push(resolved);
      }
    }
    // R2-P3-S03-M2: honour model health like getChainForTask does —
    // a parked/cooled/capped entry is demoted behind every healthy
    // entry (stable partition, caller order kept within each half)
    // instead of being re-attempted across every key on every
    // sub-call. Nothing is dropped: when every entry is unhealthy
    // the full caller order stands, so a constrained call never
    // ends with an empty chain for health reasons alone.
    ordered.push(
      ...collected.filter((m) => isModelHealthy(m)),
      ...collected.filter((m) => !isModelHealthy(m)),
    );
  } else {
    pushChain(getChainForTask(task, 'gemini', 12));
    pushChain(getChainForTask(task, undefined, 40));
    // The explicitly requested model goes first when it is keyed and live.
    // L2 (R1): non-generative models (embeddings, Decision 1) are never
    // a text chain head, even when explicitly requested.
    // F5 (R2): liveness is part of the gate — see explicitModelGoesFirst.
    if (explicitModelGoesFirst(model, seenModels, keyedProviders)) {
      ordered.unshift(model);
    } else if (seenModels.has(model)) {
      ordered.splice(ordered.indexOf(model), 1);
      if (isModelHealthy(model)) ordered.unshift(model); else ordered.push(model);
    } else if (isExplicitModelAdmissible(model) && providerOfModel(model) !== 'freellmapi'
        && keyedProviders.has(providerOfModel(model) as RouterProvider)) {
      ordered.push(model); // unhealthy explicit: last resort only
    }
  }
  // M4 (R1): cold boot — the catalog is empty, so the chain above holds
  // at most the single explicit model. Append the cold-boot default list
  // (ROUTER_COLD_BOOT_MODELS), filtered by keyed provider, so one
  // dead/rate-limited model does not end the turn. F6 (R2): the list is
  // no longer Gemini-only — Groq/OpenRouter-only setups get depth too.
  // R2-P2-S03-M1: never pad a caller-constrained chain with cold-boot
  // models (Hydrogen heads that list) — the constraint is the point.
  if (!callerChain.length && ordered.length <= 1 && listCatalogIds().length === 0) {
    for (const fallback of ROUTER_COLD_BOOT_MODELS) {
      if (seenModels.has(fallback) || !isExplicitModelAdmissible(fallback)) continue;
      // L5 (slice 23): a 'freellmapi' id has no provider in this router.
      const fallbackProvider = providerOfModel(fallback);
      if (fallbackProvider === 'freellmapi' || !keyedProviders.has(fallbackProvider)) continue;
      seenModels.add(fallback);
      ordered.push(fallback);
    }
  }
  if (!ordered.length) {
    // R2-P2-S23-L2: coded — the mount answers 503 (routine
    // unavailability), not a retryable-looking 502.
    throw new RouterCodedError('No keyed provider has a live model for this request. Add a key for Gemini, Groq or OpenRouter in the Keys tab.', NO_LIVE_MODEL_CODE);
  }

  // Walk the chain. Per model, iterate ALL keys for its provider (inner key
  // loop): a 429 rotates to the next key, SAME model — only when every key
  // for the model is exhausted (or the model itself is unavailable, 404/400)
  // does the loop drop to the next model. No attempt counter is burned by
  // skips: the chain was pre-filtered, so every entry here is attempted.
  // F11: attemptedAnyKey tracks whether any model was ever actually
  // tried with a key, and poolSkippedModel whether the per-model loop
  // skipped a model because its provider's pool read failed mid-turn
  // (cache expired, then the re-read failed). If every model was
  // skipped that way, the final error below must be the honest
  // KEY_POOL_READ_FAILED, not the stale "no provider key" lastErr.
  // (A failure recorded while building the chain is handled earlier:
  // keyedProviders empty + poolReadFailed throws there.)
  let attemptedAnyKey = false;
  // R2-P2-S05-M1: oversize replies are a (prompt, model) property, not
  // a key property — cap them per turn so one huge reply cannot walk
  // the whole key x model grid burning counted quota.
  let poolSkippedModel = false;
  let keysEmptyMidTurn = false;
  // R2-P3-S03-L6: models that rejected reasoning_effort with an
  // effort-naming 400 this turn — retried once without the flag
  // (same key/model), and the flag stays dropped for that model for
  // the rest of the turn instead of cooling/skipping it.
  const effortDroppedFor = new Set<string>();
  const truncatedRetriedFor = new Set<string>();
  let maxTokensBoost = 0;
  // R2-P3-S23-L1: track whether every failed attempt carried the
  // same provider status, so a chain that exhausts uniformly on 429
  // (rate-limited) or 400 (request-shaped) can throw a coded error
  // the mount maps honestly instead of an uncoded 502. A failure
  // with no provider status (transport, timeout, empty reply,
  // budget refusal) breaks uniformity; mixed statuses keep 502.
  let exhaustionStatus: number | null = null;
  let exhaustionUniform = true;
  let exhaustionRetryAfterSec: number | undefined;
  const noteAttemptFailure = (status: number | null, retryAfterSec?: number | null): void => {
    if (status === null) {
      exhaustionUniform = false;
      return;
    }
    if (exhaustionStatus === null) exhaustionStatus = status;
    else if (exhaustionStatus !== status) exhaustionUniform = false;
    if (retryAfterSec !== null && retryAfterSec !== undefined) {
      exhaustionRetryAfterSec = Math.max(exhaustionRetryAfterSec ?? 0, retryAfterSec);
    }
  };
  let sends = 0;
  let reserveFailures = 0;
  const MAX_ROUTE_SENDS = 24;
  const deferredModels: string[] = [];
  let deferredPass = false;
  for (let modelIdx = 0; modelIdx < ordered.length; modelIdx++) {
    if (modelIdx >= ordered.length) break;
    if (sends >= MAX_ROUTE_SENDS) break;
    throwIfCallerAborted();
    if (deferredModels.length && modelIdx >= ordered.length - deferredModels.length) deferredPass = true;
    const chainModel = ordered[modelIdx];
    // C03-M11: max_tokens boost belongs to the truncated model only.
    if (chainModel !== model) maxTokensBoost = 0;
    model = chainModel;
    const provider = providerOfModel(model);
    // L5 (slice 23): 'freellmapi' ids never enter `ordered` (pushChain
    // drops them), so this is unreachable — but the type needs the
    // narrowing before the provider can be used as a RouterProvider.
    if (provider === 'freellmapi') continue;
    let keysForModel: Awaited<ReturnType<typeof listRouterKeys>>;
    try {
      // M1 (slice 23): thread the caller's scope — an unfiltered caller
      // (the /v1 mount) reads the whole server-side pool here too, not
      // just env keys (the chain builder above already does).
      keysForModel = keysCache.get(provider) ?? await listRouterKeys(provider, { leaseHolder: req.leaseHolder, ownerKey: req.ownerKey, googleSub: req.googleSub, unfiltered: req.unfiltered, poolCache });
      keysCache.delete(provider); // invalidate after first use / any attempt records
    } catch (err) {
      // F11: a provider whose pool read fails mid-turn (after the chain
      // was built from its cached keys) drops just its own models —
      // the chain still tries the other providers' models. Non-pool
      // errors still throw.
      if (isKeyPoolReadFailed(err) || isKeyPoolDocInvalid(err)) {
        if (!poolReadFailed) poolReadFailed = err;
        poolSkippedModel = true;
        continue;
      }
      throw err;
    }
    if (!keysForModel.length) {
      // L4 (slice 23): every key for this model became unselectable
      // mid-turn (daily budget reached, leased by another turn, or
      // disabled) — remember it so the turn ends with an honest error
      // instead of the stale "No provider key is configured" lastErr.
      keysEmptyMidTurn = true;
      continue;
    }
    // Parallel-build key pin: a worker's sticky key is tried FIRST for
    // models of its provider, then the rest in normal order (deduped).
    // Phase 6: a pin leased to another holder never reaches this list
    // (listRouterKeys drops it), so the pin falls through to the other
    // keys; a pin leased to THIS request's holder stays first.
    // Failover below is untouched — a 429 on the pinned key rotates to the
    // next key, same model.
    // Key-pin follow-up (2026-12-01): the pin is matched by FINGERPRINT
    // first — the pool id is positional for env keys (`gemini-env-1` in
    // the router vs `env-gemini-1` in the orchestrator for the SAME value),
    // so an id pin can never match across pools. The fingerprint is the
    // stable cross-pool identity (provider + SHA-256 of the value). The
    // id pin stays as a fallback for callers that already hold a router
    // key id (parallel coders pass both).
    const pinKeyId = req.pinKeyId;
    const pinnedKey = req.pinKeyFingerprint
      ? keysForModel.find((k) => keyFingerprint(k.key) === req.pinKeyFingerprint)
      : undefined;
    const pinnedById = !pinnedKey && pinKeyId
      ? keysForModel.find((k) => k.id === pinKeyId)
      : undefined;
    const pinned = pinnedKey ?? pinnedById;
    const pinnedOrdered = pinned
      ? [pinned, ...keysForModel.filter((k) => k !== pinned)]
      : keysForModel;
    const excluded = new Set(req.excludeKeyFingerprints ?? []);
    const notSibling = pinnedOrdered.filter((k) => !excluded.has(keyFingerprint(k.key)));
    const healthyKeys = notSibling.filter((k) => k.cooldownUntil <= Date.now());
    const parkedKeys = notSibling.filter((k) => k.cooldownUntil > Date.now());
    // C03-M3: parked keys must not burn the send budget ahead of a
    // later model with healthy keys. Defer parked-only models to a
    // second pass (deferredModels) when any later model is healthy;
    // otherwise they remain last resort in place.
    if (healthyKeys.length === 0 && parkedKeys.length > 0 && !deferredPass) {
      const laterHealthy = ordered.slice(modelIdx + 1).some((later) => {
        const lp = providerOfModel(later);
        if (lp === 'freellmapi') return false;
        const cached = keysCache.get(lp);
        return cached !== undefined && cached.some((k) => k.cooldownUntil <= Date.now());
      });
      if (laterHealthy) { deferredModels.push(chainModel); ordered.push(chainModel); continue; }
    }
    const orderedKeys = [...healthyKeys, ...parkedKeys];
    if (!orderedKeys.length) continue;
    for (let keyIdx = 0; keyIdx < orderedKeys.length; keyIdx++) {
      throwIfCallerAborted();
      if (sends >= MAX_ROUTE_SENDS) break;
      const key = orderedKeys[keyIdx];
      // A20 (L103): reserve one daily use BEFORE sending — the
      // check-then-send race let two turns both pass at 499/500 and
      // both send. A failed send refunds the reservation below; a
      // success is recorded with alreadyReserved so the use is counted
      // exactly once.
      // Health state is namespaced by the key's own account uid
      // (key.googleSub) — an env key stays in the shared namespace.
      const reserved = await reserveDailyUseSafe(provider, key.key, key.googleSub ?? undefined);
      if (!reserved) {
        // C03-M3: reserve failures count toward a loop bound.
        if (++reserveFailures > 96) break;
        // R2-P1-S23-M1: daily-budget exhaustion is a coded error, not a
        // generic lastErr — the mount answers 429 with a Retry-After
        // to midnight Pacific instead of a failover-able 502.
        lastErr = new RouterCodedError(`Daily budget reached for ${provider} — resets midnight Pacific.`, DAILY_BUDGET_REACHED_CODE);
        noteAttemptFailure(null);
        continue;
      }
      // R2-P1-S05-L1: the reserve/refund pairing is single-shot per
      // attempt — the store cannot tell a legitimate refund from a
      // duplicate (refundDailyUse is a blind decrement), and this loop
      // used to refund the same reservation twice: the non-ok branch
      // below refunds, then throwIfCallerAborted throws, and the
      // catch's abort branch refunded again. The flag is cleared
      // SYNCHRONOUSLY before the refund await, mirroring voiceLive's
      // leasedKeyReserved guard. successRecorded marks a send whose
      // use was genuinely consumed (recorded before the body read) —
      // a body that then proves unreadable (oversize cap) must not
      // refund the use nor park the key that just succeeded.
      let refunded = false;
      let successRecorded = false;
      const refundReservationOnce = (): Promise<void> => {
        if (refunded) return Promise.resolve();
        refunded = true;
        return refundDailyUseSafe(provider, key.key, key.googleSub ?? undefined);
      };
      // R2-P3-S03-L4: count the attempt only now — after a successful
      // reserve, immediately before the send. Counting before the
      // reserve await charged a phantom attempt on the abort-during-
      // reserve and budget-exhausted exits, pushing a healthy model
      // toward its self-throttle caps with no provider contact. An
      // abort that landed during the reserve refunds and rethrows
      // before any counting.
      if (req.signal?.aborted) {
        await refundReservationOnce();
        throwIfCallerAborted();
      }
      attemptedAnyKey = true;
      sends++;
      // C03-M1: health namespace = serving key's owner, not caller.
      const healthNs = servingKeyNamespace(key.googleSub, key.addedBy);
      noteModelAttempt(model, key.id, healthNs);
      // C03-M3: stream attempts honour perAttemptTimeoutMs when the
      // caller supplied one (mount passes 60 s header bound via its
      // own deadline for the body); default stays 600 s.
      const attemptTimeoutMs = req.stream
        ? (req.perAttemptTimeoutMs && req.perAttemptTimeoutMs > 0
          ? Math.min(600_000, Math.max(1_000, req.perAttemptTimeoutMs))
          : 600_000)
        : Math.min(120_000, Math.max(1_000, req.perAttemptTimeoutMs && req.perAttemptTimeoutMs > 0 ? req.perAttemptTimeoutMs : 60_000));
      try {
        const res = await callProvider(
          provider, model,
          { ...req, ...(effortDroppedFor.has(model) ? { reasoning_effort: undefined } : {}), ...(maxTokensBoost ? { max_tokens: maxTokensBoost } : {}) },
          key.key, attemptTimeoutMs,
        );
        if (res.ok) {
          // Phase 7 (byKey): attribute the turn to the serving key — its
          // 12-char fingerprint prefix only, never the key value.
          const keyPrefix = fingerprintPrefix(keyFingerprint(key.key));
          if (!req.stream) {
            // R2-P1-S23-L2: the body is read BEFORE the success is
            // recorded. Recording at headers double-counted a body
            // that then exceeded the 1 MB cap as both a success and a
            // failure (the catch below records the failure). Only a
            // body read within the cap is a served turn.
            // Merge reconciliation with R2-P1-S05-L1: a delivered-but-
            // oversize reply still consumed provider quota, so its use
            // stays counted and the healthy key is not parked — the
            // turn throws the size-cap error (model failure recorded
            // in the catch) with no refund and no key failure.
            const capped = await readCappedBodyText(res, ROUTER_BODY_MAX_BYTES);
            if (capped.truncated) {
              // Delivered: count the key use once and keep the key live
              // (no model success — the catch records the model failure).
              // R2-P2-S23-M2: coded, and the catch rethrows it at once —
              // reply size is a property of the request/model, not the
              // key, so failing over would re-send the identical request
              // through every remaining key/model, burning one counted
              // provider use per attempt, then surface as a retryable
              // 502. One delivered send proves the cap; stop there.
              await recordRouterKeySuccess(key.id, { alreadyReserved: true }, key.googleSub ?? req.googleSub ?? undefined, key.key);
              successRecorded = true;
              recordUsage(model, estimateTokensFromChars(JSON.stringify(req.messages).length + JSON.stringify(req.tools ?? []).length), estimateTokensFromChars(ROUTER_BODY_MAX_BYTES), keyPrefix, true);
              throw new RouterCodedError(`Model ${model} response exceeds the ${String(Math.round(ROUTER_BODY_MAX_BYTES / 1024 / 1024))} MB size cap`, RESPONSE_TOO_LARGE_CODE);
            }
            const text = capped.text;
            // R2-P2-S23-L3: parse BEFORE recording success — an HTTP 200
            // carrying a top-level `error` and no usable choices (the
            // non-stream half of the SSE error-event class, R2-P1-S23-L1)
            // is a failed turn, not a served one. Throwing here (before
            // any success is recorded) lets the catch record the model/
            // key failure, refund the reservation and fail over, instead
            // of returning an unusable body as the turn result.
            let body: unknown = null;
            let bodyParsed = false;
            try {
              body = JSON.parse(text);
              bodyParsed = true;
            } catch { /* unparseable — S03-M2 validation below fails it over */ }
            if (bodyParsed) {
              const errMsg = sseErrorMessage(body);
              const choices = isRecord(body) && Array.isArray(body.choices) ? body.choices : null;
              if (errMsg && (!choices || choices.length === 0)) {
                // C03-M11: delivered error body consumed quota — meter it.
                recordUsage(model, estimateTokensFromChars(JSON.stringify(req.messages).length + JSON.stringify(req.tools ?? []).length), estimateTokensFromChars(text.length), keyPrefix, true);
                // R2-P3-S23-L2: carry the body's status class so the
                // catch can mirror the HTTP-status path (400/404
                // breaks to the next model, parks nothing).
                throw new ProviderErrorBodyError(`Model ${model} failed: ${scrubKeyMaterial(errMsg, [key.key]).slice(0, 200)}`, providerErrorBodyStatus(body));
              }
            }
            // R2-P2-S03-M2: validate BEFORE recording success. An
            // empty/unparseable reply is a model failure: record it,
            // count the delivered key use once (quota was consumed,
            // key stays live — same accounting as the oversize body
            // above), and break to the next model instead of returning
            // it as a credited success.
            const reply = nonStreamReplyUsable(text, Boolean(req.tools?.length));
            if (!reply.usable && reply.reason === 'truncated reply' && !truncatedRetriedFor.has(model)) {
              truncatedRetriedFor.add(model);
              // C03-M11: meter the truncated first send too.
              recordUsage(model, estimateTokensFromChars(JSON.stringify(req.messages).length + JSON.stringify(req.tools ?? []).length), estimateTokensFromChars(text.length), keyPrefix, true);
              maxTokensBoost = Math.min(32_000, Math.max(8_000, (req.max_tokens ?? 4_000) * 2));
              await recordRouterKeySuccess(key.id, { alreadyReserved: true }, key.googleSub ?? req.googleSub ?? undefined, key.key);
              successRecorded = true;
              keyIdx -= 1;
              continue;
            }
            if (!reply.usable) {
              recordUsage(model, estimateTokensFromChars(JSON.stringify(req.messages).length + JSON.stringify(req.tools ?? []).length), estimateTokensFromChars(text.length), keyPrefix, true);
              recordModelFailure(model, res.status, null, reply.reason, healthNs);
              await recordRouterKeySuccess(key.id, { alreadyReserved: true }, key.googleSub ?? req.googleSub ?? undefined, key.key);
              successRecorded = true;
              lastErr = new Error(`Model ${model} returned ${reply.reason === 'empty reply' ? 'an empty reply' : reply.reason === 'tool-call-only reply' ? 'a tool-call-only reply to a tool-less request' : 'unparseable JSON'}; trying next in chain.`);
              noteAttemptFailure(null);
              break;
            }
            recordModelSuccess(model, healthNs);
            await recordRouterKeySuccess(key.id, { alreadyReserved: true }, key.googleSub ?? req.googleSub ?? undefined, key.key);
            successRecorded = true;
            if (bodyParsed) {
              const u = isRecord(body) && isRecord(body.usage) ? body.usage : null;
              if (u && typeof u.prompt_tokens === 'number') {
                const comp = typeof u.completion_tokens === 'number' ? u.completion_tokens : 0;
                recordUsage(model, u.prompt_tokens, comp, keyPrefix, false);
              } else {
                // No usage in the body: estimate from request + reply text
                // rather than recording (0, 0) (STEP 15 (b)).
                // A20 (L105): estimates are flagged, never exact.
                recordUsage(model, estimateTokensFromChars(JSON.stringify(req.messages).length + JSON.stringify(req.tools ?? []).length), estimateTokensFromChars(text.length), keyPrefix, true);
              }
            } else {
              recordUsage(model, estimateTokensFromChars(JSON.stringify(req.messages).length), estimateTokensFromChars(text.length), keyPrefix, true);
            }
            return { response: new Response(text, { status: res.status, headers: { 'Content-Type': 'application/json' } }), model, provider, keyName: key.name };
          }
          // Streaming success deferred until first content/clean
          // finish via meter callback (B03-M8) — not at headers.
          successRecorded = true; // reservation consumed unless stream errors (refund in callback)
          // Streaming: meter the SSE (usage chunk when the provider sends
          // one, estimates otherwise) — never recordUsage(model, 0, 0).
          // L1 (slice 23): the turn was recorded as a success at headers;
          // if the upstream dies mid-stream, meterStreamUsage reports it
          // here — cool the key down and refund the reservation, so the
          // next turn fails over instead of retrying the same key. This
          // fires during consumption (after this function returned), so
          // it only ever affects the NEXT turn.
          return {
            response: meterStreamUsage(model, req, res, keyPrefix, (message, servedContent) => {
              // C03-M1: captured identity/namespace, never ALS-at-callback.
              runWithTurnIdentity(capturedIdentity, () => {
                recordModelFailure(model, undefined, null, message, healthNs);
              });
              void recordRouterKeyFailure(key.id, undefined, null, message, key.googleSub ?? req.googleSub ?? undefined, key.key).catch(() => {});
              // C03-M11: content was served — quota consumed, no refund.
              if (!servedContent) void refundReservationOnce();
            }, () => {
              runWithTurnIdentity(capturedIdentity, () => {
                recordModelSuccess(model, healthNs);
              });
              void recordRouterKeySuccess(key.id, { alreadyReserved: true }, key.googleSub ?? req.googleSub ?? undefined, key.key).catch(() => {});
            }),
            model,
            provider,
            keyName: key.name,
          };
        }
        const cappedErr = await readCappedBodyText(res, ROUTER_BODY_MAX_BYTES).catch(() => null);
        const errText = cappedErr ? cappedErr.text : '';
        const retryAfter = res.headers.get('retry-after');
        // R2-P3-S03-L6: an effort-naming 400 is the flag's fault, not
        // the model's — retry the SAME key/model once without
        // reasoning_effort (mirroring chatOnce's external path)
        // instead of cooling the model 60 s and skipping it on every
        // planner call. No failure is recorded for the rejected-flag
        // send and its reservation is refunded; the retry reserves
        // afresh. A generic 400 (body does not name the effort /
        // thinking parameter) keeps the break-to-next-model path.
        if (
          res.status === 400
          && req.reasoning_effort
          && !effortDroppedFor.has(model)
          && /reasoning[_ ]?effort|thinking(_level|_config|_budget)?\b|\beffort\b/i.test(errText)
        ) {
          effortDroppedFor.add(model);
          await refundReservationOnce();
          throwIfCallerAborted();
          keyIdx -= 1; // retry the same key, now without the flag
          continue;
        }
        recordModelFailure(model, res.status, retryAfter, errText, healthNs);
        // R2-P1-S23-L3: a 400/404 is a model/request problem, never a
        // key-health signal — record the model failure only, then break
        // to the next model below. Recording a key failure here parked
        // one key per model for a client bug (bad max_tokens / tool
        // schema), and a 400/404 body carrying an invalid-key phrase
        // could even disable the key via the message match. 401/429/
        // 5xx/timeout still park the key, as before.
        if (res.status !== 400 && res.status !== 404) {
          await recordRouterKeyFailure(key.id, res.status, retryAfter, errText, key.googleSub ?? req.googleSub ?? undefined, key.key);
        }
        await refundReservationOnce();
        // R5 M1: errText is the unparsed upstream body — a provider 5xx
        // echoing the key would ride verbatim into the thrown error and
        // out through the /v1 mount catch below. Scrub at the throw
        // boundary; recordModelFailure / recordRouterKeyFailure above
        // already scrub at their own stores.
        lastErr = new Error(`Model ${model} failed (HTTP ${String(res.status)}): ${scrubKeyMaterial(errText, [key.key]).slice(0, 200)}`);
        noteAttemptFailure(res.status, parseRetryAfter(retryAfter));
        throwIfCallerAborted();
        // Model unavailable for every key — stop burning keys on it.
        if (res.status === 404 || res.status === 400) { break; }
        // 429 / 5xx / other: try the next key, SAME model.
      } catch (err: unknown) {
        // L2 (slice 23): a non-serializable request body is a client bug,
        // not a provider failure — fail fast without recording a model/key
        // failure or parking anything (callProvider throws the typed error;
        // the mount answers 400 for its code).
        // R2-P2-S23-M1: refund the reservation first — no provider call
        // was ever made (serialisation precedes the fetch), so the
        // counted use is pure phantom; leaving it counted let a caller
        // retrying the same malformed turn drain the daily budget
        // request by request. Single-shot guard, like every other exit.
        if (err instanceof NonSerializableRequestBodyError) {
          if (!successRecorded) await refundReservationOnce();
          throw err;
        }
        // R2-P2-S23-M2: oversize fails fast (see the throw site) — the
        // delivered use stays counted exactly once and the key stays
        // live (successRecorded, so no refund/park below would run
        // anyway); record the model failure, then stop the whole
        // failover instead of burning a counted use per remaining
        // key/model on the identical request.
        if (err instanceof RouterCodedError && err.code === RESPONSE_TOO_LARGE_CODE) {
          recordModelFailure(model, undefined, null, err.message, healthNs);
          throw err;
        }
        // ERR-L2: a caller abort is not a provider failure — stop the
        // failover loop at once (every remaining key would abort
        // instantly anyway) instead of recording a 408 against each
        // of them. The reservation is still refunded below — once
        // (R2-P1-S05-L1): the non-ok branch above may already have
        // refunded it before the abort surfaced, and a send already
        // recorded as a success is never refunded at all.
        if (req.signal?.aborted) {
          if (!successRecorded) await refundReservationOnce();
          throw err;
        }
        // R2-P3-S23-L2: a 400/404-class error BODY mirrors the HTTP
        // 400/404 path above — a model/request problem, never a
        // key-health signal: record the model failure only, refund,
        // and break to the next model instead of parking every key
        // for 60 s while re-sending the identical request.
        if (err instanceof ProviderErrorBodyError && (err.status === 400 || err.status === 404)) {
          recordModelFailure(model, err.status, null, err.message, healthNs);
          if (!successRecorded) await refundReservationOnce();
          lastErr = err;
          noteAttemptFailure(err.status);
          break;
        }
        // AbortSignal.timeout aborts with a TimeoutError, not an
        // AbortError — both are timeouts for cooldown purposes.
        const errName = err instanceof Error ? err.name : '';
        const errMsg = err instanceof Error ? err.message : '';
        const isTimeout = errName === 'AbortError' || errName === 'TimeoutError';
        // R2-P3-S23-L2: an error body with another status class
        // (429/401/5xx) records that status, so a 429 body parks the
        // key under the 429 rule instead of the generic 60 s park.
        const bodyStatus = err instanceof ProviderErrorBodyError ? err.status : undefined;
        recordModelFailure(model, isTimeout ? 408 : bodyStatus, null, errMsg, healthNs);
        if (!successRecorded) {
          await recordRouterKeyFailure(key.id, isTimeout ? 408 : bodyStatus, null, errMsg, key.googleSub ?? req.googleSub ?? undefined, key.key);
          await refundReservationOnce();
        }
        lastErr = err instanceof Error ? err : new Error(String(err));
        noteAttemptFailure(bodyStatus ?? null);
        // R2-P2-S03-M3: a timeout breaks to the NEXT MODEL, not the
        // next key — rotating keys on a hung model multiplies the
        // per-attempt bound by the key count (10 keys x half the call
        // budget) and no failover ever fits. A hang is a model/provider
        // signal; 429 remains the key-rotation signal above.
        // R2-P3-S03-M3: on the LAST (or only) model there is no next
        // model to break to — rotate to its remaining keys instead of
        // abandoning them with budget left (the resolved chain can
        // collapse to one model even when the caller's chain had
        // several entries). The caller's overall signal still bounds
        // the total.
        if (isTimeout && modelIdx + 1 < ordered.length) break;
      }
    }
  }
  // (deferred parked-only models were appended to `ordered` inline)
  // F11: no model was ever attempted because every model was skipped
  // on a pool-read failure — say so honestly instead of throwing the
  // stale "no provider key" lastErr. When at least one model WAS
  // attempted, lastErr already carries the honest provider error.
  if (poolSkippedModel && !attemptedAnyKey) {
    throw new RouterCodedError(isKeyPoolDocInvalid(poolReadFailed) ? KEY_POOL_DOC_INVALID_MESSAGE : KEY_POOL_READ_FAILED_MESSAGE, isKeyPoolDocInvalid(poolReadFailed) ? KEY_POOL_DOC_INVALID_CODE : KEY_POOL_READ_FAILED_CODE);
  }
  // L4 (slice 23): no key was ever attempted because every model's keys
  // became unselectable mid-turn (daily budget reached, leased by
  // another turn, or disabled) — say so honestly instead of throwing
  // the stale "No provider key is configured" lastErr.
  if (!attemptedAnyKey && keysEmptyMidTurn) {
    // R2-P1-S23-M1: coded, like the budget error above — the mount
    // answers 429 (retry shortly) instead of a failover-able 502.
    throw new RouterCodedError('Provider keys exist but none is selectable right now (daily budget reached, leased by another turn, or disabled) — try again shortly.', KEYS_UNSELECTABLE_CODE);
  }
  // R2-P3-S23-L1: a chain that exhausted uniformly on provider 429s
  // is rate-limit exhaustion (coded, mount 429 + Retry-After when a
  // provider sent one), and uniformly on 400s is a request-shaped
  // failure (mount 400) — neither is a bad gateway. Mixed/other
  // failures keep the plain lastErr (mount 502).
  if (exhaustionUniform && exhaustionStatus === 429) {
    throw new RouterCodedError(lastErr.message, PROVIDER_RATE_LIMITED_CODE, exhaustionRetryAfterSec);
  }
  if (exhaustionUniform && exhaustionStatus === 400) {
    throw new RouterCodedError(lastErr.message, PROVIDER_BAD_REQUEST_CODE);
  }
  throw lastErr;
}

export async function routerStatus(ownerKey?: string, googleSub?: string | null): Promise<{
  keys: Awaited<ReturnType<typeof routerKeyStatus>>;
  models: ReturnType<typeof modelChainStatus>;
  usage: Awaited<ReturnType<typeof routerUsageSummary>>;
  catalogTotal: number;
}> {
  return {
    keys: await routerKeyStatus(ownerKey, googleSub),
    models: modelChainStatus(),
    // SEC-L2: the per-key fingerprint ledger is owner-only.
    usage: await routerUsageSummary(isOwnerKey(ownerKey ?? '')),
    catalogTotal: listCatalogIds().length,
  };
}

/** R2-P1-S23-L7: the unscoped status view for the /v1 mount — aggregate
 * key counts only, never the full per-key inventory. The mount holds no
 * owner/Google identity, so listing the full inventory there would
 * enumerate every pairing's keys (ids, groups, use counts, cooldowns)
 * to any holder of the shared ROUTER_API_KEY. The full list stays
 * behind the authenticated dashboard API (GET /api/router/status,
 * owner-threaded — see server.ts). */
export async function routerStatusSummary(): Promise<{
  keyCounts: Awaited<ReturnType<typeof routerKeyCounts>>;
  models: ReturnType<typeof modelChainStatus>;
  usage: Awaited<ReturnType<typeof routerUsageSummary>>;
  catalogTotal: number;
}> {
  return {
    keyCounts: await routerKeyCounts(),
    models: modelChainStatus(),
    // SEC-L2: no owner here, so the per-key ledger stays empty.
    usage: await routerUsageSummary(false),
    catalogTotal: listCatalogIds().length,
  };
}

/** R2-P1-S23-M1: map a router error to the /v1 mount's HTTP status.
 * Routine unavailability is NOT a bad gateway: a transient pool-read
 * failure is a 503, daily-budget exhaustion / no-selectable-key is a
 * 429 (budget exhaustion carries a Retry-After to midnight Pacific, so
 * clients stop retrying until the budget resets). Only genuine upstream
 * 5xx / transport failures stay 502. Exported for tests. */
export function routerMountErrorResponse(err: unknown): { status: number; retryAfterSec?: number } {
  const msg = err instanceof Error
    ? err.message
    : typeof err === 'string'
      ? err
      : 'Router failed';
  const code = isRecord(err) ? err.code : undefined;
  if (code === NO_PROVIDER_KEYS_CODE || code === INVALID_REQUEST_BODY_CODE || /No .* key is configured/i.test(msg)) return { status: 400 };
  // R2-P2-S23-M2: oversize is non-retryable (the same request would
  // exceed the cap again) — 413, not a failover-able 502.
  if (code === RESPONSE_TOO_LARGE_CODE) return { status: 413 };
  // R2-P2-S23-L2: no live model is routine unavailability — 503.
  if (code === KEY_POOL_READ_FAILED_CODE || code === KEY_POOL_DOC_INVALID_CODE || code === NO_LIVE_MODEL_CODE) return { status: 503 };
  if (code === DAILY_BUDGET_REACHED_CODE) {
    return { status: 429, retryAfterSec: Math.max(1, Math.ceil((nextMidnightPacificMs() - Date.now()) / 1000)) };
  }
  if (code === KEYS_UNSELECTABLE_CODE) return { status: 429 };
  // R2-P3-S23-L1: uniform provider-429 exhaustion is a 429 (with
  // the provider's Retry-After when one was sent); uniform
  // provider-400 exhaustion is the client's own bad request.
  if (code === PROVIDER_RATE_LIMITED_CODE) {
    const retryAfterSec = isRecord(err) && typeof err.retryAfterSec === 'number' && err.retryAfterSec > 0
      ? Math.ceil(err.retryAfterSec)
      : undefined;
    return { status: 429, ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) };
  }
  if (code === PROVIDER_BAD_REQUEST_CODE) return { status: 400 };
  return { status: 502 };
}

/** R2-P3-S23-L3: wait for a backpressured response to drain, bounded
 * by a timeout. The mount relay's drain wait had no timer: a client
 * that stopped reading but kept the socket open never emitted
 * 'drain' or 'close', hanging the handler (and the upstream stream)
 * indefinitely — the 60 s stall race covered only reader.read().
 * Exported for tests; the relay passes the same 60 s stall bound. */
export function waitForResponseDrain(
  res: {
    once(event: 'drain' | 'close', listener: () => void): unknown;
    off(event: 'drain' | 'close', listener: () => void): unknown;
  },
  timeoutMs: number,
): Promise<'drained' | 'closed' | 'timeout'> {
  return new Promise((resolve) => {
    const settle = (outcome: 'drained' | 'closed' | 'timeout'): void => {
      clearTimeout(timer);
      res.off('drain', onDrain);
      res.off('close', onClose);
      resolve(outcome);
    };
    const onDrain = (): void => { settle('drained'); };
    const onClose = (): void => { settle('closed'); };
    const timer = setTimeout(() => { settle('timeout'); }, timeoutMs);
    res.once('drain', onDrain);
    res.once('close', onClose);
  });
}

// ---------------------------------------------------------------------------
// HTTP mount (same Express app, same port — one service)
// ---------------------------------------------------------------------------
export function mountRouter(app: Express): void {
  // A28-M3: failed-auth brake (correct key always passes) +
  // completion RPM/concurrency caps.
  const failedAuthBuckets = new SlidingWindowBuckets();
  const completionBuckets = new SlidingWindowBuckets();
  // Pass2 B28-L3: success-path throttle for models/status (was
  // failed-auth only) + an owner reserve in completion concurrency:
  // the agent's own internal calls (loopback) keep 2 of 8 slots.
  const readBuckets = new SlidingWindowBuckets(2000);
  let activeCompletions = 0;
  const isLoopback = (req: Request): boolean => {
    const ip = (req.ip || '').replace(/^::ffff:/, '');
    return ip === '::1' || ip.startsWith('127.');
  };
  const requireRouterKey = (req: Request, res: ExpressResponse, next: () => void): void => {
    // A20-L2: timing-safe compare (was `===`) — the server-token check
    // in server/auth.ts already uses crypto.timingSafeEqual.
    const expected = Buffer.from(`Bearer ${getRouterApiKey()}`);
    const actual = Buffer.from(req.headers.authorization || '');
    const matches = actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
    if (matches) { next(); return; }
    const verdict = failedAuthBuckets.check(['global', `ip:${throttleIpKey(req.ip || 'unknown')}`], [100, 30], 60_000);
    if (!verdict.allowed) {
      res.setHeader('Retry-After', String(verdict.retryAfterSeconds));
      res.status(429).json({ error: { message: 'Too many failed router auth attempts — please wait a minute and try again.', type: 'rate_limit_error' } });
      return;
    }
    res.status(401).json({ error: { message: 'Invalid router API key. Set ROUTER_API_KEY env (or use the agent itself, which calls this endpoint internally).', type: 'invalid_request_error' } });
  };

  app.post('/v1/chat/completions', requireRouterKey, (req, res) => {
    // C03-L7: external holders 60/min; loopback agent calls 600/min.
    const rpm = completionBuckets.check([`ip:${throttleIpKey(req.ip || 'unknown')}`], isLoopback(req) ? 600 : 60, 60_000);
    const concurrencyCap = isLoopback(req) ? 8 : 6;
    if (!rpm.allowed || activeCompletions >= concurrencyCap) {
      res.setHeader('Retry-After', String(rpm.retryAfterSeconds || 30));
      res.status(429).json({ error: { message: 'Router busy — too many completions in flight, please retry shortly.', type: 'rate_limit_error' } });
      return;
    }
    activeCompletions += 1;
    let completionReleased = false;
    const releaseCompletion = (): void => {
      if (completionReleased) return;
      completionReleased = true;
      activeCompletions = Math.max(0, activeCompletions - 1);
    };
    res.once('close', releaseCompletion);
    res.once('finish', releaseCompletion);
    void (async () => {
      try {
        const body: unknown = req.body ?? {};
        if (!isRecord(body) || typeof body.model !== 'string' || !body.model || body.model.length > 200
          || !Array.isArray(body.messages) || body.messages.length === 0 || body.messages.length > 200
          || (body.max_tokens !== undefined && (!Number.isInteger(body.max_tokens) || (body.max_tokens as number) <= 0 || (body.max_tokens as number) > 128_000))
          || (body.reasoning_effort !== undefined && !['none','minimal','low','medium','high','xhigh'].includes(String(body.reasoning_effort)))
          || (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.length > 128))) {
          res.status(400).json({ error: { message: 'Invalid model/messages/max_tokens/reasoning_effort/tools.', type: 'invalid_request_error' } });
          return;
        }
        const mountAbort = new AbortController();
        const mountDeadline = setTimeout(() => mountAbort.abort(new Error('Router mount deadline exceeded')), body.stream ? 600_000 : 180_000);
        mountDeadline.unref();
        res.on('close', () => { if (!res.writableEnded) mountAbort.abort(new Error('Client disconnected')); });
        // Key-pin follow-up (2026-12-01): the HTTP mount used to drop
        // pinKeyId / leaseHolder — no HTTP caller could pin at all, so the
        // leased/assigned key never reached the call path over HTTP (the
        // main loop's router-mode calls and the app's /api/gemini/chat
        // path both go through here). Forward the validated string
        // fields; unknown/missing fields simply mean "no pin", exactly
        // as before. pinKeyFingerprint is a SHA-256 hex, never a value.
        if ((body.stream !== undefined && typeof body.stream !== 'boolean')
          || (body.tool_choice !== undefined && typeof body.tool_choice !== 'string' && !isRecord(body.tool_choice))) {
          res.status(400).json({ error: { message: 'Invalid stream/tool_choice.', type: 'invalid_request_error' } });
          return;
        }
        // C03-L7: bound serialized payload sizes before routing.
        const serializedSize = (v: unknown): number => {
          try { return JSON.stringify(v)?.length ?? 0; } catch { return Number.POSITIVE_INFINITY; }
        };
        if (serializedSize(body.messages) > 2_000_000
          || serializedSize(body.tools ?? []) > 512_000
          || serializedSize(body.tool_choice ?? '') > 4_000) {
          res.status(413).json({ error: { message: 'Request payload too large.', type: 'invalid_request_error' } });
          return;
        }
        const boundedStr = (v: unknown, max: number): string | undefined =>
          typeof v === 'string' && v && v.length <= max ? v : undefined;
        const pinKeyId = boundedStr(body.pinKeyId, 200);
        const pinKeyFingerprint = boundedStr(body.pinKeyFingerprint, 128);
        const leaseHolder = boundedStr(body.leaseHolder, 200);
        // C03-C1: caller identity scopes the mount. Identity-bearing
        // calls are ALWAYS scoped; identity-less loopback fails
        // closed (legacy scope = no env/unstamped keys); only a
        // non-loopback operator credential holder stays unfiltered.
        const mountOwnerKey = boundedStr(body.ownerKey, 200);
        const mountGoogleSub = boundedStr(body.googleSub, 200);
        const mountScoped = mountOwnerKey !== undefined || mountGoogleSub !== undefined || isLoopback(req);
        const stream = body.stream === true;
        const { response, model, provider, keyName } = await routeChatCompletion({
          model: body.model,
          messages: body.messages as unknown[],
          tools: Array.isArray(body.tools) ? (body.tools as unknown[]) : undefined,
          tool_choice: body.tool_choice,
          stream,
          max_tokens: typeof body.max_tokens === 'number' ? body.max_tokens : undefined,
          reasoning_effort: typeof body.reasoning_effort === 'string' ? body.reasoning_effort : undefined,
          pinKeyId,
          pinKeyFingerprint,
          leaseHolder,
          signal: mountAbort.signal,
          perAttemptTimeoutMs: 60_000,
          ownerKey: mountScoped ? (mountOwnerKey ?? 'legacy') : undefined,
          googleSub: mountGoogleSub ?? null,
          unfiltered: !mountScoped,
        });
        if (!stream) clearTimeout(mountDeadline);
        res.setHeader('X-Served-Model', model);
        res.setHeader('X-Served-Provider', provider);
        res.setHeader('X-Served-Key', scrubKeyMaterial(String(keyName).replace(/[\r\n]+/g, ' ')).slice(0, 120));
        if (stream) {
          res.setHeader('Content-Type', 'text/event-stream');
          res.setHeader('Cache-Control', 'no-cache');
          const reader = response.body?.getReader();
          if (reader) {
            // ERR-M3: a stalled upstream used to hang this response
            // forever (reader.read() never resolves, never rejects).
            // Race each read against a 60 s stall timer; on stall, end
            // the stream with an SSE error event instead of hanging.
            const readWithStallTimeout = async () => {
              let timer: NodeJS.Timeout | undefined;
              try {
                return await Promise.race([
                  reader.read(),
                  new Promise<never>((_resolve, reject) => {
                    timer = setTimeout(() => reject(new Error('Upstream stream stalled (no data for 60 s)')), 60_000);
                  }),
                ]);
              } finally {
                if (timer) clearTimeout(timer);
              }
            };
            try {
              for (;;) {
                const { done, value } = await readWithStallTimeout();
                if (done) break;
                // R2-P2-S23-L4: honour backpressure — when the socket
                // buffer is full, wait for drain (or the client going
                // away) before pulling more from upstream, instead of
                // buffering the whole stream in process memory behind
                // a slow client.
                if (!res.write(Buffer.from(value))) {
                  // R2-P3-S23-L3: bound the drain wait by the same
                  // 60 s stall limit as the read — a client that
                  // stops reading without disconnecting must not hang
                  // the handler and the upstream stream forever.
                  const outcome = await waitForResponseDrain(res, 60_000);
                  if (outcome === 'timeout') {
                    await reader.cancel(ROUTER_STREAM_STALL_REASON).catch(() => {});
                    res.destroy();
                    break;
                  }
                  if (res.destroyed || res.writableEnded) {
                    await reader.cancel().catch(() => {});
                    break;
                  }
                }
              }
            } catch (err) {
              // R2-P1-S23-L4: a stalled upstream must not keep running
              // after the client already got the error — cancel the
              // metered stream so the upstream connection is released
              // promptly and the turn is accounted as failed, not as a
              // later success if the upstream eventually completes. A
              // plain write error (the client went away) cancels
              // without the stall reason, keeping the old accounting
              // for that path.
              const stalled = err instanceof Error && /stalled/i.test(err.message);
              try {
                const msg = err instanceof Error ? err.message : 'Upstream stream failed';
                res.write(`data: ${JSON.stringify({ error: { message: scrubKeyMaterial(msg).slice(0, 300), type: 'server_error' } })}\n\n`);
              } catch { /* the client already went away */ }
              try {
                await reader.cancel(stalled ? ROUTER_STREAM_STALL_REASON : undefined);
              } catch { /* already closed */ }
            } finally {
              // A stall-timer rejection leaves the reader's read pending —
              // releaseLock throws then, so guard it (the response is
              // ended below regardless).
              try {
                reader.releaseLock();
              } catch { /* a stalled read is still pending */ }
            }
            res.end();
            return;
          }
          res.status(502).json({ error: { message: 'Upstream stream could not be relayed.', type: 'server_error' } });
          return;
        }
        // Memory-fix R6: the router's own non-stream response body is
        // already capped at the provider read above, but cap the relay
        // read too (defence in depth — this body is never re-read
        // uncapped anywhere downstream).
        const text = (await readCappedBodyText(response, ROUTER_BODY_MAX_BYTES)).text;
        res.setHeader('Content-Type', 'application/json');
        res.status(response.status).send(text);
      } catch (err: unknown) {
        // R2-P1-S23-M1: status by error kind — routine unavailability
        // is 429/503, not 502 (see routerMountErrorResponse). The
        // status classification reads the raw msg, so scrubbing only
        // the returned copy below is safe.
        const { status, retryAfterSec } = routerMountErrorResponse(err);
        const msg = err instanceof Error
          ? err.message
          : typeof err === 'string'
            ? err
            : 'Router failed';
        if (retryAfterSec !== undefined) res.setHeader('Retry-After', String(retryAfterSec));
        // R5 M1 (defence in depth): the thrown router error is scrubbed
        // where it is built, but scrub again at this client-facing
        // boundary — the catch also sees errors the key loop never built
        // (e.g. a fetch exception).
        res.status(status).json({ error: { message: scrubKeyMaterial(msg).slice(0, 500), type: 'server_error' } });
      }
    })();
  });

  // R1 H2: the embedded router has NO free image backend — but a
  // caller that POSTs here used to get a bare 404 and fall through to
  // a paid model or a stock photo. Answer an explicit 501 instead, so
  // the failure is loud and honest. Never invent a paid backend.
  app.post('/v1/images/generations', requireRouterKey, (_req, res) => {
    res.status(501).json({ error: { message: 'Image generation is not supported by the embedded router: no free image backend is configured. Set FREE_LLM_API_URL to an external FreeLLMAPI image endpoint.', type: 'unsupported' } });
  });

  app.get('/v1/models', requireRouterKey, (req, res) => {
    const verdict = readBuckets.check([`ip:${throttleIpKey(req.ip || 'unknown')}`], 120, 60_000);
    if (!verdict.allowed) {
      res.setHeader('Retry-After', String(verdict.retryAfterSeconds));
      res.status(429).json({ error: { message: 'Too many router read requests — please wait a minute.', type: 'rate_limit_error' } });
      return;
    }
    const ids = listCatalogIds();
    res.json({
      object: 'list',
      data: ids.map((id) => ({ id, object: 'model', owned_by: providerOfModel(id) })),
    });
  });

  app.get('/v1/router/status', requireRouterKey, (req, res) => {
    const verdict = readBuckets.check([`ip:${throttleIpKey(req.ip || 'unknown')}`], 120, 60_000);
    if (!verdict.allowed) {
      res.setHeader('Retry-After', String(verdict.retryAfterSeconds));
      res.status(429).json({ error: { message: 'Too many router read requests — please wait a minute.', type: 'rate_limit_error' } });
      return;
    }
    void (async () => {
      try {
        // R2-P1-S23-L7: aggregate counts only — the full per-key
        // inventory lives behind the owner-threaded dashboard API.
        res.json(await routerStatusSummary());
      } catch (err: unknown) {
        const msg = scrubKeyMaterial(err instanceof Error ? err.message : 'Status failed');
        res.status(500).json({ error: { message: msg, type: 'server_error' } });
      }
    })();
  });
}

// Re-export for callers that only need the retry parser.
export { parseRetryAfter };
