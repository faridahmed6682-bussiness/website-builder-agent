// Embedded router — key pool.
//
// MERGE NOTE: FreeLLMAPI + the agent are ONE service now. The router runs in
// the same Node process (same port) — no separate FreeLLMAPI service, no
// FREE_LLM_API_URL to configure. The agent's own LLM calls go through this
// router in-process (or via the internal /v1 HTTP endpoint below); the user
// may still point FREE_LLM_API_URL at an external FreeLLMAPI if one is
// deployed, but day-to-day work needs nothing external.
//
// The router covers the three providers the user has keys for — Gemini,
// Groq, OpenRouter — with the same key-rotation + cooldown behaviour as the
// agent's chain: many keys per provider, round-robin, per-key cooldown on
// 429, limits treated as OBSERVED (never assumed).
//
// Keys come from env lists (GEMINI_API_KEYS / GROQ_API_KEYS /
// OPENROUTER_API_KEYS, comma-separated) and from the unified dashboard
// (stored in data/router-keys.json — gitignored, never in code/logs/chat).
// Key VALUES are never returned by any endpoint — only ids, provider, source
// and live/limited status.
//
// The router's own /v1 HTTP endpoint is protected by an internal API key:
// env ROUTER_API_KEY when set, else a random key generated once at boot
// (in-memory only). The agent uses it to call its own endpoint; anyone else
// needs ROUTER_API_KEY to use the router from outside.
import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { classifyRateLimit, limitLabel, nextMidnightPacificMs, parseRetryAfter, type RateLimitKind } from '../agent/modelChain.ts';
import { isOwnerPairing } from '../agent/pairingRegistry.ts';
import { disableKey, getKeyState, getKeyLease, pacificDayString, isKeyOverDailyBudget, isProjectOverDailyBudget, isProviderOverDailyBudget, dailyBudgetFor, isPermanentInvalidKeyError, recordKeyFailure, recordKeySuccess, setProjectId, setKeyGroup, normalizeKeyGroup, INVALID_KEY_MESSAGE, type KeyStateView } from '../agent/keyState.ts';
import { scrubKeyMaterial } from '../agent/keyScrub.ts';
import { addKeysToPool, deletePoolKey, readPoolKeysForCall, readPoolDetailed, listMaskedPool, poolValueHash, isKeyPoolReadFailed, isKeyPoolDocInvalid, KEY_POOL_READ_FAILED_CODE, KEY_POOL_DOC_INVALID_CODE, USER_KEY_PROVIDERS, type UserKeyProvider, type PoolKeyForCall, type MaskedPoolKey } from '../agent/userKeyPools.ts';
import { envProviderKeys, cleanEnvKeyValue } from '../agent/envKeys.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const KEYS_FILE = path.join(DATA_DIR, 'router-keys.json');

export type RouterProvider = 'gemini' | 'groq' | 'openrouter';

export interface RouterKey {
  id: string;
  provider: RouterProvider;
  name: string;
  key: string;
  source: 'env' | 'dashboard' | 'secrets' | 'pool';
  cooldownUntil: number;
  limitKind?: RateLimitKind | null;
  lastError?: string;
  /** R-MED-1 (Phase 4A): a 401 (invalid key) permanently disables the key
   * in the unified store (until enableKey) and reports it as `limited`,
   * not a transient park that keeps retrying a dead key. The in-memory
   * 30-day park below is the observable horizon; the persisted
   * 'disabled' status is what listRouterKeys drops on. Cleared by a
   * later success only via enableKey — recordKeySuccess deliberately
   * does not re-enable a disabled key. */
  invalidKey?: boolean;
  uses: number;
  /** Pacific day `uses` belongs to (windowed rotation, C03-M7). */
  usesDay?: string;
  /** Phase 5: the Gemini project this key belongs to (user-supplied label,
   * stored on the dashboard entry and in the unified key-state store).
   * Keys in one project share one 500/day Gemini budget; an unlabeled key
   * is its own project unit. Env keys have no label. */
  projectId?: string;
  /** Gmail/account group label (e.g. "team@gmail.com") — rotation
   * interleaves across groups and parallel coders pick distinct groups. */
  group?: string;
  /** Pairing that added this dashboard key (S18-H7): the nexus_pair_id
   * that added it, or null for the legacy/default owner. Keys added
   * before this stamp existed have no value — they belong to the owner.
   * Only the adder (or the owner) may delete the key. */
  addedBy?: string | null;
  /** Google sign-in (2026-12-06): the Firebase Auth `uid` that owns
   * this key. Set on per-user Firestore pool keys (source 'pool') and on
   * JSON-pool keys claimed by a signed-in account; env keys never carry
   * it. A stamped key is visible only to that account — never to a signed-out
   * caller and never to another account. */
  googleSub?: string | null;
}

export interface RouterKeyStatus {
  id: string;
  provider: RouterProvider;
  name: string;
  source: 'env' | 'dashboard' | 'secrets' | 'pool';
  status: 'live' | 'limited' | 'cooldown';
  limitKind?: RateLimitKind | null;
  limitLabel?: string;
  retryInSec?: number;
  uses: number;
  group?: string;
  /** Pass1 A02-M1: disabled/undecryptable pool rows stay visible. */
  disabled?: boolean;
  undecryptable?: boolean;
  hint?: string;
}

let keys: RouterKey[] = [];
let keysLoaded = false;
// R2-P3-S23-M1: true when router-keys.json existed at load but could
// not be read (non-ENOENT) or a corrupt file could not be preserved.
// The in-memory pool is then env-only and does NOT reflect the file,
// so saveDashboardKeys must never overwrite it from memory — that
// would permanently delete every stored dashboard key. The flag
// clears only after a successful re-read (recoverDashboardLoad).
let dashboardLoadIncomplete = false;

function isEnoent(err: unknown): boolean {
  return err !== null && typeof err === 'object' && (err as { code?: unknown }).code === 'ENOENT';
}

interface StoredDashboardKey {
  provider: RouterProvider;
  key: string;
  id?: string;
  projectId?: string;
  addedBy?: string | null;
  group?: string;
  googleSub?: string | null;
}

/** Parse the stored dashboard-key array; null when the top level is
 * not an array (corrupt). Malformed entries are skipped, as before. */
function storedDashboardEntries(parsed: unknown): StoredDashboardKey[] | null {
  if (!Array.isArray(parsed)) return null;
  const out: StoredDashboardKey[] = [];
  if (parsed.length > 1000) console.error('[router-keys] router-keys.json has over 1000 entries — extra entries ignored');
  for (const item of parsed.slice(0, 1000)) {
    if (typeof item !== 'object' || item === null) continue;
    const s = item as Record<string, unknown>;
    const provider = s.provider === 'gemini' || s.provider === 'groq' || s.provider === 'openrouter' ? s.provider : undefined;
    if (provider && typeof s.key === 'string' && s.key && s.key.length <= 4096) {
      const bounded = (v: unknown, n: number): string | undefined =>
        typeof v === 'string' && v.length <= n ? v : undefined;
      out.push({
        provider,
        key: s.key,
        id: bounded(s.id, 200),
        projectId: bounded(s.projectId, 40),
        addedBy: bounded(s.addedBy, 200) ?? null,
        group: bounded(s.group, 64),
        googleSub: bounded(s.googleSub, 200) ?? null,
      });
    }
  }
  return out;
}
// MEDIUM bug: loadKeys() used to set keysLoaded = true BEFORE the async
// file read finished, so a concurrent caller during the first load saw an
// empty pool (and assignDistinctKeys had to call listRouterKeys
// sequentially to dodge it). All callers now await one shared load promise
// — the same pattern jobs.ts already uses.
let keysLoadPromise: Promise<void> | null = null;

function stableEnvKeyId(provider: RouterProvider, value: string): string {
  return `${provider}-env-${crypto.createHash('sha256').update(value).digest('hex').slice(0, 12)}`;
}
let envSyncSignature = '';
function syncEnvKeys(): void {
  // C03-M7: signature-cached, O(n), capped at 500/provider. Env lists
  // are still re-read on every load (signature change re-syncs).
  const lists = (['gemini', 'groq', 'openrouter'] as RouterProvider[])
    .map((provider) => [provider, envProviderKeys(provider).slice(0, 500)] as const);
  const signature = crypto.createHash('sha256')
    .update(lists.map(([provider, wanted]) => `${provider}\u0000${wanted.join('\u0000')}`).join('\u0001')).digest('hex');
  if (signature === envSyncSignature) return;
  envSyncSignature = signature;
  for (const [provider, wanted] of lists) {
    const wantedSet = new Set(wanted);
    keys = keys.filter((k) => !(k.provider === provider && k.source === 'env' && !wantedSet.has(k.key)));
    const existingValues = new Set(keys
      .filter((k) => k.provider === provider && k.source === 'env')
      .map((k) => k.key));
    const existingIds = new Set(keys.map((k) => k.id));
    let suffix = keys.filter((k) => k.provider === provider).length + 1;
    for (const value of wanted) {
      // C02-L3: env row always materialises (dedupe at selection/
      // status, priority pool>dashboard>secrets>env); only an existing
      // ENV row for the same value skips. C03: stable fingerprint id.
      if (existingValues.has(value)) continue;
      existingValues.add(value);
      // B13-M6: name suffix must not re-mint a surviving row's suffix.
      while (existingIds.has(`${provider}-env-${String(suffix)}`)) suffix += 1;
      const id = stableEnvKeyId(provider, value);
      existingIds.add(id);
      keys.push({
        id,
        provider,
        // Pass3 C13-L5: name by masked hint — the count-derived
        // number collided after removal+addition.
        name: `${provider} key …${value.slice(-4)} (env)`,
        key: value,
        source: 'env',
        cooldownUntil: 0,
        uses: 0,
        addedBy: null,
      });
      suffix += 1;
    }
  }
}

async function loadKeys(): Promise<void> {
  if (keysLoaded) { syncEnvKeys(); return; }
  if (!keysLoadPromise) {
    keysLoadPromise = doLoadKeys().catch((e: unknown) => { keysLoadPromise = null; throw e; });
  }
  await keysLoadPromise;
  syncEnvKeys();
}

// No provider keys at all: the chat must say so in Bengali and point at
// the Keys tab — never rotate through keyless providers and never offer a
// misleading "trying <next model>" error (live QA 2026-11-27: a keyless
// server offered baidu/ernie and failed with a confusing message).
export const NO_PROVIDER_KEYS_MESSAGE =
  'কোনো API key বসানো হয়নি। Keys ট্যাবে Gemini, Groq বা OpenRouter-এর key বসান, তারপর আবার চেষ্টা করুন।';
export const NO_PROVIDER_KEYS_CODE = 'NO_PROVIDER_KEYS';

// The pool read itself failed (transient Firestore failure, after
// retries in readPool) — this is NOT "no keys". The router gate turns
// this into a RouterCodedError with this message and code
// KEY_POOL_READ_FAILED (re-exported below), so the turn says "try
// again" instead of the false "no API key added". Deliberately
// English: the NO_PROVIDER_KEYS message above is the Bengali
// no-keys pointer; this one names a different failure.
export const KEY_POOL_READ_FAILED_MESSAGE =
  'Could not read your key pool — please try again.';
export { KEY_POOL_READ_FAILED_CODE, KEY_POOL_DOC_INVALID_CODE };
export const KEY_POOL_DOC_INVALID_MESSAGE = 'Your key pool data is unreadable — delete the corrupt pool doc and re-add your keys.';

// ---------------------------------------------------------------------------
// Synced secrets pool (the "Free API Keys" panel)
// ---------------------------------------------------------------------------
// The user's keys live in TWO stores: this router's pool (env lists +
// data/router-keys.json, fed by the Dashboard Keys tab) and the orchestrator's
// synced secrets pool (.secrets.json, fed by the "Free API Keys" panel and
// synced from the browser on every save). The chat path (routeChatCompletion
// via chatOnce) only saw the router pool — so a key added in the Secrets
// panel worked for the agent loop (which reads .secrets.json) but the casual
// greeting still said "no key" from any other browser (live bug 2026-11-27:
// 24 healthy synced keys, greeting answered NO_PROVIDER_KEYS, Dashboard Keys
// tab said "No provider keys yet"). The router reads the secrets pool here
// so both pools count for the no-key gate, for per-provider selection, and
// for the Keys-tab list. Key VALUES are never returned — only ids, provider,
// name and live/cooldown status.
const SECRETS_FILE = path.join(process.cwd(), '.secrets.json');

interface SecretsPoolEntry {
  id: string;
  provider: RouterProvider;
  apiKey: string;
  name?: string;
  model?: string;
  group?: string;
  isActive?: boolean;
  /** Pairing that saved this secrets-pool key (S18-H7 stamp, same as
   * KeyConfig.addedBy) — null/undefined predates stamps (legacy owner). */
  addedBy?: string | null;
  /** Google sign-in (2026-12-06): the Firebase Auth `uid` that owns
   * this key (claimed on first sign-in, or stamped on save while signed
   * in). A stamped key is visible only to that account. */
  googleSub?: string | null;
}

let secretsPoolCache: { hash: string; entries: SecretsPoolEntry[] } | null = null;
async function readSecretsPool(): Promise<SecretsPoolEntry[]> {
  try {
    const stat = await fs.stat(SECRETS_FILE).catch(() => null);
    if (stat && stat.size > 4_000_000) { console.error('[router-keys] .secrets.json too large — ignoring'); return []; }
    const raw = await fs.readFile(SECRETS_FILE, 'utf-8');
    const hash = crypto.createHash('sha256').update(raw).digest('hex');
    if (secretsPoolCache && secretsPoolCache.hash === hash) return secretsPoolCache.entries;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) { console.error('[router-keys] .secrets.json is not an array — ignoring (file preserved)'); return []; }
    if (parsed.length > 1000) console.error('[router-keys] .secrets.json has over 1000 entries — extra entries ignored');
    const entries = parsed.slice(0, 1000).flatMap((item): SecretsPoolEntry[] => {
      if (typeof item !== 'object' || item === null) return [];
      const k = item as Record<string, unknown>;
      if (k.provider !== 'gemini' && k.provider !== 'groq' && k.provider !== 'openrouter') return [];
      if (typeof k.apiKey !== 'string') return [];
      const apiKey = k.apiKey.trim();
      if (!apiKey || apiKey.length > 4096 || k.isActive === false || k.id === 'env-freellmapi' || (typeof k.id === 'string' && k.id.startsWith('pool-')) || apiKey === ROUTER_API_KEY) {
        return [];
      }
      const normGroup = normalizeKeyGroup(k.group);
      return [{
        // B13-M3: a missing/empty id produced duplicate React keys
        // and ambiguous rows — synthesise a stable id from a hash
        // fingerprint (never the value itself).
        id: typeof k.id === 'string' && k.id && k.id.length <= 200 ? k.id : `secrets-${k.provider}-${crypto.createHash('sha256').update(`${typeof k.googleSub === 'string' ? k.googleSub : typeof k.addedBy === 'string' ? k.addedBy : ''}\u0000${apiKey}`).digest('hex').slice(0, 12)}`,
        provider: k.provider,
        apiKey,
        name: typeof k.name === 'string' && k.name.length <= 200 ? k.name : undefined,
        model: typeof k.model === 'string' && k.model.length <= 200 ? k.model : undefined,
        group: normGroup.ok ? normGroup.group : undefined,
        isActive: typeof k.isActive === 'boolean' ? k.isActive : undefined,
        addedBy: typeof k.addedBy === 'string' && k.addedBy.length <= 200 ? k.addedBy : null,
        googleSub: typeof k.googleSub === 'string' && k.googleSub.length <= 200 ? k.googleSub : null,
      }];
    });
    secretsPoolCache = { hash, entries };
    return entries;
  } catch (e) {
    if (!isEnoent(e)) console.error('[router-keys] Could not read .secrets.json — secrets keys unavailable this read (file preserved):', e);
    return [];
  }
}

// In-memory runtime state for secrets-pool keys: the router pool keeps its
// own cooldown/uses on the RouterKey objects, but secrets keys are re-read
// from disk, so their cooldowns and use counts live here.
const secretsCooldownUntil = new Map<string, number>();
const secretsUses = new Map<string, { uses: number; day: string }>();
/** C03-M8: runtime state keyed by owner+provider+value fingerprint,
 * never bare id (ids collide across owners/stores). */
function secretsRuntimeKey(provider: string, value: string, ownerUid?: string | null): string {
  return `${ownerUid ?? ''}:${provider}:${crypto.createHash('sha256').update(value.trim()).digest('hex')}`;
}
function secretsUsesToday(rk: string): number {
  const row = secretsUses.get(rk);
  return row && row.day === pacificDayString() ? row.uses : 0;
}
function routerKeyUsesToday(k: RouterKey): number {
  return k.usesDay === pacificDayString() ? k.uses : 0;
}
// R-MED-1: secrets-pool keys parked for an invalid key (HTTP 401) —
// reported as `limited` in routerKeyStatus, like the router pool's
// `invalidKey` flag. Cleared by a later success.
const secretsInvalidKey = new Set<string>();
function pruneSecretsRuntime(): void {
  for (const m of [secretsCooldownUntil, secretsUses]) {
    while (m.size > 2000) m.delete(m.keys().next().value as string);
  }
  while (secretsInvalidKey.size > 2000) secretsInvalidKey.delete(secretsInvalidKey.values().next().value as string);
}

// ---------------------------------------------------------------------------
// Phase 2: persisted key state (server/agent/keyState.ts)
// ---------------------------------------------------------------------------
// The unified store is keyed by (provider + SHA-256 of the key value), so
// the same value in the router pool, the secrets pool and env lists is ONE
// entry. These overlays merge the persisted state with this process's
// in-memory maps — the persisted value wins when it is newer (every
// record* call below persists after updating memory), and a cold start
// rehydrates purely from disk. A manually disabled key is parked for the
// 30-day prune horizon here; enableKey() + a restart clears it (the
// router pool loads once per process — see doLoadKeys).
interface PersistedOverlay {
  cooldownUntil: number;
  limitKind: RateLimitKind | null;
  lastError: string | undefined;
  invalidKey: boolean;
  uses: number;
}

/** C02-M6: health namespace — googleSub, else pairing stamp,
 * else shared (env/unstamped only). Same value under two
 * pairings no longer shares cooldown/disable/budget. */
export function keyStateOwnerFor(entry: { source?: string; addedBy?: string | null; googleSub?: string | null }): string | undefined {
  if (entry.googleSub) return entry.googleSub;
  if (entry.source === 'env') return undefined;
  const addedBy = entry.addedBy ?? null;
  return addedBy && addedBy !== 'legacy' ? `pair:${addedBy}` : undefined;
}
async function persistedOverlay(
  provider: RouterProvider,
  apiKey: string,
  mem: { cooldownUntil: number; uses: number; invalid: boolean },
  googleSub?: string | null,
): Promise<PersistedOverlay> {
  let stateReadFailed = false;
  const persisted: KeyStateView | null = await getKeyState(provider, apiKey, googleSub ?? undefined)
    .catch(() => { stateReadFailed = true; return null; });
  if (!persisted) {
    // C03-M7: store-read failure fails CLOSED (brief park).
    return stateReadFailed
      ? { cooldownUntil: Math.max(mem.cooldownUntil, Date.now() + 60_000), limitKind: null, lastError: 'Key state store unavailable — retry shortly', invalidKey: mem.invalid, uses: mem.uses }
      : { cooldownUntil: mem.cooldownUntil, limitKind: null, lastError: undefined, invalidKey: mem.invalid, uses: mem.uses };
  }
  const disabled = persisted.status === 'disabled';
  return {
    // A disabled key must never sort as ready: park it for the prune
    // horizon (a restart re-applies it from the store until enableKey).
    cooldownUntil: disabled
      ? Math.max(mem.cooldownUntil, Date.now() + 30 * 24 * 3600 * 1000)
      : Math.max(mem.cooldownUntil, persisted.cooldownUntil),
    limitKind: persisted.limitKind,
    lastError: disabled
      ? (persisted.disabledReason || 'Key disabled')
      : (persisted.lastError ?? undefined),
    invalidKey: mem.invalid || disabled || (persisted.status === 'limited' && persisted.limitKind === null),
    uses: Math.max(mem.uses, persisted.dayBucket === pacificDayString() ? persisted.usesToday : 0),
  };
}

/** F11 (2026-12-06): per-turn cache for Firestore pool reads.
 * Without it the chain builder and the per-model key loop in
 * routeChatCompletion each re-read every provider's pool doc — on a
 * partial outage each re-read costs another full retry round (up to 3
 * Firestore reads) for the failed provider, and on a healthy turn the
 * chain re-reads a provider's doc once per model. A turn creates ONE
 * cache via createPoolReadCache (before the gate — R2-P3-S23-L6: the
 * gate and the configured-check read through it too, so an exhausted
 * pool does not pay a second round of pool-doc reads) and threads it
 * through its chain-builder and per-model listRouterKeys calls, so
 * each (user, provider) doc is read at most once per turn. The cache
 * is scoped to one turn and one googleSub
 * (listRouterKeys only consults it when the uids match), it expires
 * entries after POOL_READ_CACHE_TTL_MS, and it is never shared across
 * turns or users — a fresh turn always re-reads. Failures are cached
 * too: a provider whose doc failed to read stays failed for this turn
 * (the turn skips it and uses healthy providers) instead of paying
 * another retry round on every re-read. Decrypted key values live in
 * memory only for the life of the turn. */
export interface PoolReadCache {
  readonly googleSub: string | null | undefined;
  read(provider: RouterProvider): Promise<PoolKeyForCall[]>;
}

const POOL_READ_CACHE_TTL_MS = 60_000;

export function createPoolReadCache(googleSub: string | null | undefined): PoolReadCache {
  const entries = new Map<RouterProvider, { at: number; promise: Promise<PoolKeyForCall[]> }>();
  return {
    googleSub,
    read(provider: RouterProvider): Promise<PoolKeyForCall[]> {
      const now = Date.now();
      const hit = entries.get(provider);
      if (hit && now - hit.at < POOL_READ_CACHE_TTL_MS) return hit.promise;
      const promise = readPoolKeysForCall(googleSub, provider as UserKeyProvider);
      entries.set(provider, { at: now, promise });
      return promise;
    },
  };
}

/** True when at least one key is actually SELECTABLE right now — not
 * merely configured. Phase 4 gate fix: an all-disabled (or all
 * over-budget) pool used to pass this gate and then select nothing, so
 * the chat fell through to the misleading "no live model" error instead
 * of the honest NO_PROVIDER_KEYS message pointing at the Keys tab.
 * listRouterKeys already drops disabled + over-budget keys, so the gate
 * mirrors selection exactly. Cooldown-parked keys still count — they go
 * live again when the park expires, and routeChatCompletion tries them.
 *
 * A pool READ failure (KEY_POOL_READ_FAILED, after retries in readPool)
 * is NOT "no keys": it is remembered per provider and rethrown at the
 * end when no provider yielded a key — so the gate fails honestly
 * instead of returning false. When another provider DOES have a
 * selectable key the gate still returns true (the turn can proceed on
 * that key; a later listRouterKeys call re-reads the pool and throws
 * honestly if it is still failing). */
export async function hasAnyRouterKey(leaseHolder?: string, ownerKey?: string, googleSub?: string | null, poolCache?: PoolReadCache | null, opts?: { excludeEnv?: boolean }): Promise<boolean> {
  await loadKeys();
  let poolReadFailed: unknown = null;
  for (const p of ['gemini', 'groq', 'openrouter'] as RouterProvider[]) {
    try {
      if ((await listRouterKeys(p, { leaseHolder, ownerKey, googleSub, poolCache, excludeEnv: opts?.excludeEnv })).length > 0) return true;
    } catch (err) {
      if (isKeyPoolReadFailed(err) || isKeyPoolDocInvalid(err)) {
        if (!poolReadFailed) poolReadFailed = err;
        continue;
      }
      throw err;
    }
  }
  if (poolReadFailed) throw poolReadFailed;
  return false;
}

/** Pass1 A08-01: is this key the caller's OWN key? Env keys are
 * server-wide/shared and legacy/unstamped keys belong to the owner
 * pool — neither makes a keyless visitor an own-key holder, however
 * visible they are to listRouterKeys. Own means: stamped with the
 * caller's pairing, stamped with the caller's verified uid, in the
 * caller's uid pool, or (owner pairing only) an unstamped legacy key. */
export function isOwnRouterKey(
  entry: { id: string; source: 'env' | 'dashboard' | 'secrets' | 'pool'; addedBy?: string | null; googleSub?: string | null },
  ownerKey: string,
  googleSub?: string | null,
): boolean {
  if (entry.source === 'env' || entry.id === 'env-freellmapi' || entry.id.startsWith('env-')) return false;
  if (entry.googleSub) return googleSub != null && entry.googleSub === googleSub;
  if (entry.source === 'pool') return googleSub != null;
  const addedBy = entry.addedBy ?? null;
  if (addedBy === null || addedBy === 'legacy') return isOwnerPairing(ownerKey);
  return ownerKey !== 'legacy' && addedBy === ownerKey;
}

/** Pass1 A08-01: does the caller hold any OWN key (see
 * isOwnRouterKey)? Configured, not selectable — a cooling-down own
 * key still makes its holder an own-key caller (the voice/live path
 * then fails honestly as keys-unavailable, not as free-tier). A
 * pool-read failure throws KEY_POOL_READ_FAILED, like hasAnyRouterKey,
 * never a false "keyless". */
export async function hasOwnRouterKey(
  ownerKey: string,
  googleSub?: string | null,
  // Pass2 B08-M5: provider-specific own-key check (voice surfaces
  // spend Gemini/Groq specifically — an OpenRouter-only holder
  // passed the any-key gate then failed 'no Gemini key').
  providers?: readonly RouterProvider[],
): Promise<boolean> {
  const wanted = (provider: string): boolean => !providers || providers.includes(provider as RouterProvider);
  await loadKeys();
  if (keys.some((k) => wanted(k.provider) && isOwnRouterKey(k, ownerKey, googleSub))) return true;
  const secrets = await readSecretsPool();
  if (secrets.some((s) => wanted(s.provider) && isOwnRouterKey(
    { id: s.id, source: 'secrets', addedBy: s.addedBy ?? null, googleSub: s.googleSub ?? null },
    ownerKey,
    googleSub,
  ))) return true;
  if (googleSub) {
    let poolReadFailed: unknown = null;
    for (const provider of USER_KEY_PROVIDERS) {
      if (!wanted(provider)) continue;
      try {
        // Configured presence incl. disabled/undecryptable (B02-M2).
        if ((await listMaskedPool(googleSub, provider)).length > 0) return true;
      } catch (err) {
        if (isKeyPoolReadFailed(err) || isKeyPoolDocInvalid(err)) {
          if (!poolReadFailed) poolReadFailed = err;
          continue;
        }
        throw err;
      }
    }
    if (poolReadFailed) throw poolReadFailed;
  }
  return false;
}

/** R2-P2-S23-L2: is any key CONFIGURED for this caller, selectable or
 * not? hasAnyRouterKey/listRouterKeys drop over-budget, disabled and
 * leased keys, so a pool that is already exhausted at turn start used
 * to answer NO_PROVIDER_KEYS ("no API key has been added", mount 400)
 * even though keys exist. The gate uses this to tell "add a key"
 * apart from "keys exist but none is selectable right now" (coded
 * KEYS_UNSELECTABLE, mount 429). Visibility mirrors listRouterKeys
 * exactly: no owner + not unfiltered = env-only (fail closed), an
 * owner sees their own keys + env, unfiltered (the /v1 mount) reads
 * the whole server-side pool; the Firestore pool loads only with a
 * googleSub. A pool-read failure throws KEY_POOL_READ_FAILED, same
 * as listRouterKeys — never a false "nothing configured". */
export async function hasAnyConfiguredRouterKey(opts?: { ownerKey?: string; googleSub?: string | null; unfiltered?: boolean; poolCache?: PoolReadCache | null }): Promise<boolean> {
  await loadKeys();
  const visible = (entry: { id: string; source: 'env' | 'dashboard' | 'secrets' | 'pool'; addedBy?: string | null; googleSub?: string | null }): boolean => {
    if (opts?.ownerKey !== undefined) return isRouterKeyVisibleTo(entry, opts.ownerKey, opts.googleSub);
    if (opts?.unfiltered === true) return true;
    // C03-M2: googleSub alone scopes to that account's stamped rows.
    return opts?.googleSub != null && entry.googleSub === opts.googleSub;
  };
  if (keys.some((k) => visible(k))) return true;
  if ((await readSecretsPool()).some((s) => visible({ id: s.id, source: 'secrets', addedBy: s.addedBy ?? null, googleSub: s.googleSub ?? null }))) return true;
  // Pool rows are selectable only with an owner or unfiltered scope
  // (listRouterKeys drops source 'pool' otherwise) — mirror that.
  if (opts?.googleSub) {
    let poolFailure: unknown = null;
    for (const provider of USER_KEY_PROVIDERS) {
      try {
        // C02-L1/M2: one masked read (incl. disabled presence);
        // coded failures remembered and rethrown when nothing
        // configured was found — never a false "nothing here".
        // L6: consult the threaded per-turn cache first (same uid
        // only); a usable cached row proves configured without a
        // second pool-doc read. An empty usable list still falls
        // through to the masked read (disabled/undecryptable
        // presence counts as configured, B02-M2).
        if (opts.poolCache && opts.poolCache.googleSub === opts.googleSub
          && (await opts.poolCache.read(provider as RouterProvider)).length > 0) return true;
        if ((await listMaskedPool(opts.googleSub, provider)).length > 0) return true;
      } catch (err) {
        if (isKeyPoolReadFailed(err) || isKeyPoolDocInvalid(err)) { poolFailure ??= err; continue; }
        throw err;
      }
    }
    if (poolFailure) throw poolFailure;
  }
  return false;
}

// The router's own API key (protects /v1/*): env override or boot-generated.
const ROUTER_API_KEY = (cleanEnvKeyValue(process.env.ROUTER_API_KEY).length >= 24 ? cleanEnvKeyValue(process.env.ROUTER_API_KEY) : '') || `router-${crypto.randomBytes(24).toString('hex')}`;
if (process.env.ROUTER_API_KEY !== undefined && cleanEnvKeyValue(process.env.ROUTER_API_KEY).length < 24) {
  console.error('[router-keys] ROUTER_API_KEY is set but too short (<24 chars) — refusing the weak value; a random boot key is used instead.');
}
export function getRouterApiKey(): string {
  return ROUTER_API_KEY;
}

function parseEnvList(value: string | undefined): string[] {
  return value ? [...new Set(value.split(',').map((k) => cleanEnvKeyValue(k)).filter(Boolean))] : [];
}
export { parseEnvList as parseEnvKeyListForTests };

async function doLoadKeys(): Promise<void> {
  const next: RouterKey[] = [];
  // R2-P3-S05-M1: dedupe by (owner namespace + value), never by value
  // alone — the same value held by two accounts (or two pairings) is
  // two keys; collapsing them at load deleted the second owner's copy
  // before visibility filtering ever ran. Env/unstamped share the ''
  // namespace, so an env copy still shadows an unstamped duplicate.
  const seen = new Set<string>();
  const add = (provider: RouterProvider, key: string, source: 'env' | 'dashboard', id?: string, projectId?: string, addedBy?: string | null, group?: string, googleSub?: string | null) => {
    const namespace = googleSub ? `g:${googleSub}` : addedBy && addedBy !== 'legacy' ? `p:${addedBy}` : '';
    const seenKey = `${namespace}\u0000${source}\u0000${provider}\u0000${key}`;
    if (!key || seen.has(seenKey)) return;
    seen.add(seenKey);
    const normGroup = normalizeKeyGroup(group);
    let uniqueId = source === 'env' ? stableEnvKeyId(provider, key)
      : id || `${provider}-${source}-${crypto.createHash('sha256').update(`${namespace}:${key}`).digest('hex').slice(0, 12)}`;
    if (next.some((k) => k.id === uniqueId)) {
      let suffix = 2;
      while (next.some((k) => k.id === `${uniqueId}-${String(suffix)}`)) suffix += 1;
      uniqueId = `${uniqueId}-${String(suffix)}`;
    }
    next.push({
      id: uniqueId,
      provider,
      name: `${provider} key ${String(next.filter((k) => k.provider === provider).length + 1)} (${source})`,
      key,
      source,
      cooldownUntil: 0,
      uses: 0,
      projectId,
      ...(normGroup.ok && normGroup.group ? { group: normGroup.group } : {}),
      addedBy: addedBy ?? null,
      ...(googleSub ? { googleSub } : {}),
    });
  };
  for (const provider of ['gemini', 'groq', 'openrouter'] as RouterProvider[]) {
    for (const k of envProviderKeys(provider)) add(provider, k, 'env');
  }
  // R2-P3-S23-M1: distinguish "no file yet" (ENOENT — genuinely no
  // dashboard keys) from a read failure on an existing file. The old
  // outer `catch {}` treated both as empty and cached env-only for
  // the process lifetime, so the next dashboard add rewrote
  // router-keys.json from memory and permanently deleted every key
  // the failed read had missed. A non-ENOENT failure now logs and
  // sets dashboardLoadIncomplete: routing continues env-only, but
  // saves refuse to overwrite the unread file until a re-read
  // succeeds (recoverDashboardLoad).
  let raw: string | null = null;
  try {
    raw = await fs.readFile(KEYS_FILE, 'utf-8');
  } catch (readErr) {
    if (!isEnoent(readErr)) {
      dashboardLoadIncomplete = true;
      console.error('[router-keys] Could not read router-keys.json — dashboard keys are unavailable until it can be read, and saves will not overwrite it:', readErr);
    }
  }
  if (raw !== null) {
    let stored: StoredDashboardKey[] = [];
    try {
      const parsed: unknown = JSON.parse(raw);
      const entries = storedDashboardEntries(parsed);
      if (entries === null) throw new Error('router-keys.json is not an array');
      stored = entries;
    } catch (parseErr) {
      // D4: a corrupt router-keys.json used to be silently discarded
      // (`catch {}` → empty pool) — the whole dashboard key list vanished
      // with no trace (same pattern as jobs.ts). Preserve the corrupt
      // file for inspection and start with env keys only.
      const backup = `${KEYS_FILE}.corrupt-${String(Date.now())}`;
      const preserved = await fs.rename(KEYS_FILE, backup).then(() => true).catch((e: unknown) => { console.error('[router-keys] Could not preserve corrupt router-keys.json as ' + backup + ':', e); return false; });
      // R2-P3-S23-M1: if the corrupt file could not be moved aside it
      // is still the only copy — a save must not overwrite it either.
      if (!preserved) dashboardLoadIncomplete = true;
      console.error(`[router-keys] router-keys.json is corrupt JSON — preserved as ${backup}, starting with env keys only:`, parseErr);
      stored = [];
    }
    for (const s of stored) {
      add(s.provider, s.key, 'dashboard', s.id, s.projectId, s.addedBy, s.group, s.googleSub);
    }
  }
  // Phase 5: a dashboard key's stored project label (and Gmail group)
  // is pushed into the unified store on load — only when present.
  // R2-P2-S05-L2: in the key's OWN namespace (k.googleSub) — a claimed
  // dashboard key's labels/overlay used to land in the shared entry.
  for (const k of next) {
    if (k.source === 'dashboard' && k.projectId) {
      await setProjectId(k.provider, k.key, k.projectId, keyStateOwnerFor(k)).catch((e: unknown) => { console.error('[router-keys] Failed to persist project label:', e); });
    }
    if (k.source === 'dashboard' && k.group) {
      await setKeyGroup(k.provider, k.key, k.group, keyStateOwnerFor(k)).catch((e: unknown) => { console.error('[router-keys] Failed to persist key group:', e); });
    }
  }
  // Phase 2: rehydrate each pool key's runtime state from the unified
  // persisted store — a key parked until midnight Pacific (or 24 h for an
  // invalid key) stays parked after a restart instead of coming back live.
  for (const k of next) {
    const overlay = await persistedOverlay(k.provider, k.key, { cooldownUntil: 0, uses: 0, invalid: false }, keyStateOwnerFor(k));
    k.cooldownUntil = overlay.cooldownUntil;
    k.limitKind = overlay.limitKind;
    k.lastError = overlay.lastError;
    k.invalidKey = overlay.invalidKey || undefined;
    k.uses = overlay.uses;
  }
  keys = next;
  keysLoaded = true;
}

/** R2-P3-S23-M1: re-read router-keys.json after a failed boot load
 * and merge any dashboard keys memory is missing. Clears
 * dashboardLoadIncomplete only when the file's contents are fully
 * accounted for (read + merged, genuinely absent, or corrupt but
 * preserved aside). Throws — refusing the pending mutation — while
 * the file still cannot be read, so it is never overwritten from an
 * env-only memory image. */
async function recoverDashboardLoad(): Promise<void> {
  if (!dashboardLoadIncomplete) return;
  let raw: string;
  try {
    raw = await fs.readFile(KEYS_FILE, 'utf-8');
  } catch (readErr) {
    if (isEnoent(readErr)) {
      // The file is gone — nothing left to protect.
      dashboardLoadIncomplete = false;
      return;
    }
    throw new Error('router-keys.json could not be read, so dashboard keys cannot be changed right now (refusing to overwrite the unread file). Please try again shortly.', { cause: readErr });
  }
  let stored: StoredDashboardKey[];
  try {
    const entries = storedDashboardEntries(JSON.parse(raw) as unknown);
    if (entries === null) throw new Error('router-keys.json is not an array');
    stored = entries;
  } catch (parseErr) {
    const backup = `${KEYS_FILE}.corrupt-${String(Date.now())}`;
    const preserved = await fs.rename(KEYS_FILE, backup).then(() => true).catch(() => false);
    if (!preserved) {
      throw new Error('router-keys.json is corrupt and could not be preserved aside, so dashboard keys cannot be changed right now. Please try again shortly.', { cause: parseErr });
    }
    console.error(`[router-keys] router-keys.json is corrupt JSON — preserved as ${backup}:`, parseErr);
    dashboardLoadIncomplete = false;
    return;
  }
  for (const s of stored) {
    // B13-M5: namespace+provider+value dedupe, mirroring doLoadKeys
    // — value-only dropped another account's/pairing's copy.
    const ns = s.googleSub ? `g:${s.googleSub}` : s.addedBy && s.addedBy !== 'legacy' ? `p:${s.addedBy}` : '';
    const sameNamespace = (k: RouterKey): boolean => {
      const kns = k.googleSub ? `g:${k.googleSub}` : k.addedBy && k.addedBy !== 'legacy' ? `p:${k.addedBy}` : '';
      return kns === ns;
    };
    if (keys.some((k) => k.provider === s.provider && k.key === s.key && sameNamespace(k))) continue;
    const normGroup = normalizeKeyGroup(s.group);
    const entry: RouterKey = {
      id: s.id && !keys.some((k) => k.id === s.id)
        ? s.id
        : `dashboard-${s.provider}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      provider: s.provider,
      name: `${s.provider} key (dashboard)`,
      key: s.key,
      source: 'dashboard',
      cooldownUntil: 0,
      uses: 0,
      projectId: s.projectId,
      ...(normGroup.ok && normGroup.group ? { group: normGroup.group } : {}),
      addedBy: s.addedBy ?? null,
      ...(s.googleSub ? { googleSub: s.googleSub } : {}),
    };
    const overlay = await persistedOverlay(entry.provider, entry.key, { cooldownUntil: 0, uses: 0, invalid: false }, keyStateOwnerFor(entry));
    entry.cooldownUntil = overlay.cooldownUntil;
    entry.limitKind = overlay.limitKind;
    entry.lastError = overlay.lastError;
    entry.invalidKey = overlay.invalidKey || undefined;
    entry.uses = overlay.uses;
    keys.push(entry);
    if (entry.projectId) {
      await setProjectId(entry.provider, entry.key, entry.projectId, keyStateOwnerFor(entry)).catch((e: unknown) => { console.error('[router-keys] Failed to persist project label:', e); });
    }
    if (entry.group) {
      await setKeyGroup(entry.provider, entry.key, entry.group, keyStateOwnerFor(entry)).catch((e: unknown) => { console.error('[router-keys] Failed to persist key group:', e); });
    }
  }
  dashboardLoadIncomplete = false;
}

// R2-P3-S23-L4: saves are serialised through this queue. Each save
// was atomic on its own (tmp + rename), but two concurrent
// add/remove saves could rename out of order: the later mutation's
// snapshot landed first and the earlier save's older snapshot then
// overwrote it, silently dropping a key that was reported added
// (the mirror image resurrected a rolled-back key). The snapshot is
// taken inside the queued section, so renames land in mutation
// order and rollbacks compose with concurrent saves.
let dashboardSaveQueue: Promise<void> = Promise.resolve();

function saveDashboardKeys(): Promise<void> {
  const run = dashboardSaveQueue.then(
    () => saveDashboardKeysNow(),
    () => saveDashboardKeysNow(),
  );
  dashboardSaveQueue = run.then(() => undefined, () => undefined);
  return run;
}

async function saveDashboardKeysNow(): Promise<void> {
  // R2-P3-S23-M1: never overwrite a file the boot load could not
  // read — recover (merge) first, or refuse the save.
  await recoverDashboardLoad();
  await fs.mkdir(DATA_DIR, { recursive: true });
  const stored = keys.filter((k) => k.source === 'dashboard').map((k) => ({
    id: k.id, provider: k.provider, key: k.key,
    ...(k.projectId ? { projectId: k.projectId } : {}),
    ...(k.group ? { group: k.group } : {}),
    ...(k.addedBy ? { addedBy: k.addedBy } : {}),
    ...(k.googleSub ? { googleSub: k.googleSub } : {}),
  }));
  // LOW bug (silent write failure): the old code swallowed write errors
  // (`.catch(() => {})`), so addRouterKey reported success while the key
  // was never persisted. Let the error propagate to the caller.
  // R2 S01 L-1: router-keys.json holds plaintext provider keys — write
  // it 0600 (and tighten a pre-existing 0644 file), like the GitHub
  // token file and the server token file. The mode only applies on
  // creation, so the chmod covers files written before this fix.
  // R2-P2-S23-L5: write atomically (tmp in the same directory +
  // rename, mirroring keyState's writeKeyStateAtomic) — the old
  // in-place writeFile truncated first, so a crash/ENOSPC mid-write
  // left a corrupt file and the next boot dropped the whole dashboard
  // pool (env keys only). The tmp name is unique per save so two
  // concurrent saves cannot interleave on one tmp file; a failed save
  // removes its tmp and leaves the previous file untouched (the
  // callers' in-memory rollback then still agrees with disk).
  const tmp = `${KEYS_FILE}.tmp-${String(process.pid)}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    await fs.writeFile(tmp, JSON.stringify(stored, null, 2), { encoding: 'utf-8', mode: 0o600 });
    await fs.rename(tmp, KEYS_FILE);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
  await fs.chmod(KEYS_FILE, 0o600).catch(() => {});
}

/** B13-M1: is this value already in a store VISIBLE to the caller?
 * The add routes check this BEFORE live verification, so re-adding
 * an existing key burns no provider request / daily-budget
 * reservation. Same visibility scope as addRouterKey's own checks. */
// B13-M1: short-lived pool-read cache for duplicate checks — a
// 50-key batch must not pay 50 Firestore pool reads. Invalidated
// on pool add/remove below; a stale hit only costs one verify
// (addRouterKey re-checks), never a wrong add.
const poolDuplicateCache = new Map<string, { at: number; promise: Promise<MaskedPoolKey[]> }>();
function poolKeysForDuplicateCheck(googleSub: string, provider: RouterProvider): Promise<MaskedPoolKey[]> {
  const cacheKey = `${googleSub}\u0000${provider}`;
  const hit = poolDuplicateCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 10_000) return hit.promise;
  // C02-M8: masked rows incl. disabled/undecryptable (valueHash).
  const promise = listMaskedPool(googleSub, provider as UserKeyProvider);
  poolDuplicateCache.set(cacheKey, { at: Date.now(), promise });
  promise.catch(() => { poolDuplicateCache.delete(cacheKey); });
  return promise;
}
export function invalidatePoolDuplicateCache(googleSub?: string | null): void {
  if (!googleSub) { poolDuplicateCache.clear(); return; }
  for (const k of [...poolDuplicateCache.keys()]) {
    if (k.startsWith(`${googleSub}\u0000`)) poolDuplicateCache.delete(k);
  }
}

export async function isRouterKeyDuplicate(
  provider: RouterProvider,
  key: string,
  ownerKey: string,
  googleSub?: string | null,
): Promise<boolean> {
  await loadKeys();
  const clean = (key || '').trim();
  if (!clean) return false;
  if (keys.some((k) => k.provider === provider && k.key === clean && isRouterKeyVisibleTo(k, ownerKey, googleSub))) return true;
  if ((await readSecretsPool()).some((k) => k.provider === provider && k.apiKey === clean
    && isRouterKeyVisibleTo({ id: k.id, source: 'secrets', addedBy: k.addedBy ?? null, googleSub: k.googleSub ?? null }, ownerKey, googleSub))) return true;
  if (googleSub) {
    const poolKeys = await poolKeysForDuplicateCheck(googleSub, provider);
    const hash = poolValueHash(clean);
    if (poolKeys.some((k) => k.valueHash === hash)) return true;
  }
  return false;
}

/** Add a provider key from the dashboard. Returns the key id (never the value).
 * Phase 5: an optional Gemini project label is stored on the dashboard
 * entry (data/router-keys.json) and pushed into the unified store right
 * away, so the label is live immediately — not only after a restart.
 * Optional Gmail/account group label is normalized and persisted identically.
 * S18-H7: the adding pairing is stamped (addedBy) — only the adder (or
 * the legacy owner) may delete the key.
 * Google sign-in (2026-12-06): when a verified Firebase uid is passed,
 * the key goes into that account's Firestore pool
 * (nexus_users/{uid}/keyPools/{provider}) instead of the
 * shared JSON file, and the returned id is `pool-<provider>-<keyId>` —
 * so a signed-in user's Keys-tab adds land in their own pool, and a
 * signed-out add keeps the old JSON path exactly as before. */
let keyMutationQueue: Promise<unknown> = Promise.resolve();
function serialiseKeyMutation<T>(fn: () => Promise<T>): Promise<T> {
  const run = keyMutationQueue.then(fn, fn);
  keyMutationQueue = run.then(() => undefined, () => undefined);
  return run;
}
export async function addRouterKey(provider: RouterProvider, key: string, projectId?: string, addedBy?: string | null, group?: string, googleSub?: string | null): Promise<{ id: string }> {
  return serialiseKeyMutation(() => addRouterKeyInner(provider, key, projectId, addedBy, group, googleSub));
}
/** Bulk add: one pool transaction per provider (B02-M6). Signed-in
 * path batches through addKeysToPool once; JSON path adds serially. */
export interface BulkAddEntry { value: string; projectId?: string; group?: string }
export interface BulkAddResult { index: number; id?: string; reason?: string }
/** B02-M6: bulk add — signed-in path is ONE pool transaction per
 * provider (not one read/decrypt/write per key); JSON path stays
 * serial through the mutation queue. Per-entry results preserved. */
/** C03-M9: visible keys across dashboard + secrets + pool stores. */
async function visibleKeyCountForCap(provider: RouterProvider, ownerKey: string, googleSub?: string | null): Promise<number> {
  await loadKeys();
  const seen = new Set<string>();
  for (const k of keys) {
    if (k.provider === provider && k.source !== 'env' && isRouterKeyVisibleTo(k, ownerKey, googleSub)) seen.add(k.key);
  }
  for (const sec of await readSecretsPool()) {
    if (sec.provider === provider && isRouterKeyVisibleTo({ id: sec.id, source: 'secrets', addedBy: sec.addedBy ?? null, googleSub: sec.googleSub ?? null }, ownerKey, googleSub)) seen.add(sec.apiKey);
  }
  if (googleSub) {
    for (const row of await readPoolKeysForCall(googleSub, provider as UserKeyProvider)) seen.add(row.apiKey);
  }
  return seen.size;
}
export async function addRouterKeysBulk(provider: RouterProvider, entries: BulkAddEntry[], addedBy?: string | null, googleSub?: string | null): Promise<BulkAddResult[]> {
  const clean = entries.slice(0, 100).map((e) => ({ ...e, value: (e.value || '').trim() }));
  // C02-M7: bare legacy owns nothing — refuse instead of orphaning.
  // An absent addedBy is a server-internal/owner-local seed (the HTTP
  // route always passes an explicit ownerKey, 'legacy' when
  // cookie-less), so only the explicit legacy stamp is refused.
  if (!googleSub && addedBy === 'legacy') {
    return clean.map((_e, index) => ({ index, reason: 'Pair this browser or sign in with Google first — keys added without a pairing cannot be kept as yours.' }));
  }
  if (googleSub) {
    await loadKeys();
    const callerOwnerKey = addedBy ?? 'legacy';
    // C02-M3: same dashboard/secrets duplicate checks as single-add.
    const secrets = await readSecretsPool();
    const preRejected = new Map<number, string>();
    const dupFree: Array<{ index: number; entry: BulkAddEntry }> = [];
    clean.forEach((e, index) => {
      const dup = keys.some((k) => k.provider === provider && k.key === e.value && isRouterKeyVisibleTo(k, callerOwnerKey, googleSub))
        || secrets.some((k) => k.provider === provider && k.apiKey === e.value
          && isRouterKeyVisibleTo({ id: k.id, source: 'secrets', addedBy: k.addedBy ?? null, googleSub: k.googleSub ?? null }, callerOwnerKey, googleSub));
      if (dup) preRejected.set(index, 'This key is already in the pool.');
      else dupFree.push({ index, entry: e });
    });
    // C03-M9: cross-store cap — allowance counts visible keys across
    // dashboard + secrets + pool; excess entries are refused per-index.
    const existingTotal = await visibleKeyCountForCap(provider, callerOwnerKey, googleSub);
    const allowance = Math.max(0, 50 - existingTotal);
    const toPool = dupFree.slice(0, allowance);
    for (const excess of dupFree.slice(allowance)) {
      preRejected.set(excess.index, 'Key pool is full for this provider (50 keys). Remove an old key first.');
    }
    const { results } = await addKeysToPool(googleSub, provider as UserKeyProvider,
      toPool.map(({ entry: e }) => ({ key: e.value, name: `${provider} key (dashboard)`, ...(e.projectId ? { projectId: e.projectId } : {}), ...(e.group ? { group: e.group } : {}) })));
    const out: BulkAddResult[] = clean.map((_e, index) => ({ index, reason: preRejected.get(index) ?? 'This key is already in the pool.' }));
    for (const r of results) {
      const orig = toPool[r.index];
      if (!orig) continue;
      if (r.id) {
        out[orig.index] = { index: orig.index, id: `pool-${provider}-${r.id}` };
        // Same labelling as single-add.
        const label = (orig.entry.projectId || '').trim() || undefined;
        const grp = normalizeKeyGroup(orig.entry.group);
        if (label) await setProjectId(provider, orig.entry.value, label, googleSub).catch((e: unknown) => { console.error('[router-keys] Failed to persist project label:', e); });
        if (grp.ok && grp.group) await setKeyGroup(provider, orig.entry.value, grp.group, googleSub).catch((e: unknown) => { console.error('[router-keys] Failed to persist key group:', e); });
      } else {
        out[orig.index] = { index: orig.index, reason: r.reason ?? 'This key is already in the pool.' };
      }
    }
    invalidatePoolDuplicateCache(googleSub);
    return out;
  }
  const results: BulkAddResult[] = [];
  for (let index = 0; index < clean.length; index++) {
    try {
      const { id } = await addRouterKey(provider, clean[index].value, clean[index].projectId, addedBy, clean[index].group, null);
      results.push({ index, id });
    } catch (e) { results.push({ index, reason: e instanceof Error ? e.message : 'rejected' }); }
  }
  return results;
}
async function addRouterKeyInner(provider: RouterProvider, key: string, projectId?: string, addedBy?: string | null, group?: string, googleSub?: string | null): Promise<{ id: string }> {
  await loadKeys();
  const clean = (key || '').trim();
  if (!clean) throw new Error('Key is empty.');
  if (clean.length > 4096) throw new Error('Key is too long.');
  // C02-L4: one label limit on every path (server normalize + pool: 40).
  if ((projectId || '').trim().length > 40) throw new Error('Project label is too long — use at most 40 characters.');
  // R2-P3-S23-M1: a JSON-pool add must see the keys a failed boot
  // load missed (dedupe + the save snapshot) — recover first, or
  // refuse while the file is unreadable. Pool (googleSub) adds never
  // touch the JSON file and are not blocked by it.
  if (!googleSub) await recoverDashboardLoad();
  // R2-P3-S05-M1: a duplicate only blocks the add when the existing
  // copy is VISIBLE to the caller. The same value held by another
  // account/pairing is not the caller's key — rejecting on it made a
  // second account unable to add a key it legitimately owns, with an
  // error naming a pool it cannot see. Env copies are visible to
  // everyone, so they still block.
  const callerOwnerKey = addedBy ?? 'legacy';
  // C02-M7: explicit 'legacy' = cookie-less HTTP caller — refuse
  // instead of orphaning. Absent addedBy = server-internal/owner
  // seed into the legacy slot (visible to the owner pairing).
  if (!googleSub && addedBy === 'legacy') {
    throw new Error('Pair this browser or sign in with Google first — keys added without a pairing cannot be kept as yours.');
  }
  if (keys.some((k) => k.provider === provider && k.key === clean && isRouterKeyVisibleTo(k, callerOwnerKey, googleSub))) {
    throw new Error('This key is already in the pool.');
  }
  // The same value in the synced secrets pool is the same key — don't add
  // a second copy of it to the router pool (same visibility scope).
  if ((await readSecretsPool()).some((k) => k.provider === provider && k.apiKey === clean
    && isRouterKeyVisibleTo({ id: k.id, source: 'secrets', addedBy: k.addedBy ?? null, googleSub: k.googleSub ?? null }, callerOwnerKey, googleSub))) {
    throw new Error('This key is already in the pool.');
  }
  const cleanLabel = (projectId || '').trim() || undefined;
  const normGroup = normalizeKeyGroup(group);
  if (!normGroup.ok) throw new Error(normGroup.reason);
  const cleanGroup = normGroup.group;
  if (googleSub) {
    if (await visibleKeyCountForCap(provider, callerOwnerKey, googleSub) >= 50) {
      throw new Error('Key pool is full for this provider (50 keys). Remove an old key first.');
    }
    // Per-user Firestore pool: dedupe against the caller's own pool too
    // (the JSON checks above cannot see it), then store encrypted.
    const poolKeys = await listMaskedPool(googleSub, provider as UserKeyProvider);
    if (poolKeys.some((k) => k.valueHash === poolValueHash(clean))) throw new Error('This key is already in the pool.');
    const { added, rejected } = await addKeysToPool(googleSub, provider as UserKeyProvider, [
      { key: clean, name: `${provider} key (dashboard)`, projectId: cleanLabel, group: cleanGroup },
    ]);
    if (added.length === 0) {
      throw new Error(rejected[0]?.reason || 'This key could not be added to your pool.');
    }
    const poolId = added[0].id;
    if (cleanLabel) await setProjectId(provider, clean, cleanLabel, googleSub).catch((e: unknown) => { console.error('[router-keys] Failed to persist project label:', e); });
    if (cleanGroup) {
      await setKeyGroup(provider, clean, cleanGroup, googleSub).catch((e: unknown) => { console.error('[router-keys] Failed to persist key group:', e); });
    }
    invalidatePoolDuplicateCache(googleSub);
    return { id: `pool-${provider}-${poolId}` };
  }
  // C03-M9: cap counts every store visible to the caller.
  if (await visibleKeyCountForCap(provider, callerOwnerKey, googleSub) >= 50) {
    throw new Error('Key pool is full for this provider (50 keys). Remove an old key first.');
  }
  const id = `dashboard-${provider}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
  const entry: RouterKey = {
    id,
    provider,
    name: `${provider} key (dashboard)`,
    key: clean,
    source: 'dashboard',
    cooldownUntil: 0,
    uses: 0,
    projectId: cleanLabel,
    ...(cleanGroup ? { group: cleanGroup } : {}),
    addedBy: addedBy ?? null,
  };
  keys.push(entry);
  try {
    await saveDashboardKeys();
  } catch (e) {
    // R2-P1-S23-L5: a failed persist must not leave a ghost key in the
    // live pool — roll the in-memory add back so memory and disk agree
    // (the caller is told the add failed, so the key must not be
    // usable until the next restart either).
    const i = keys.indexOf(entry);
    if (i !== -1) keys.splice(i, 1);
    throw e;
  }
  const stateOwner = keyStateOwnerFor(entry);
  if (cleanLabel) {
    await setProjectId(provider, clean, cleanLabel, stateOwner).catch((e: unknown) => { console.error('[router-keys] Failed to persist project label:', e); });
  }
  if (cleanGroup) {
    await setKeyGroup(provider, clean, cleanGroup, stateOwner).catch((e: unknown) => { console.error('[router-keys] Failed to persist key group:', e); });
  }
  return { id };
}

/** Remove a dashboard key (env keys cannot be removed here — unset the env var).
 * S18-H7: only the pairing that added the key (or the legacy owner) may
 * delete it. Returns 'ok' on deletion, 'not-found' when there is no such
 * dashboard key, and 'forbidden' when the key belongs to another pairing.
 * Google sign-in (2026-12-06): a `pool-<provider>-<keyId>` id deletes
 * from the caller's own Firestore pool (only with a verified uid — a
 * signed-out caller can never delete a pool key); a JSON-pool key stamped
 * with a googleSub can only be deleted by that same account. */
export async function removeRouterKey(id: string, callerOwnerKey?: string | null, googleSub?: string | null): Promise<'ok' | 'not-found' | 'forbidden'> {
  return serialiseKeyMutation(() => removeRouterKeyInner(id, callerOwnerKey, googleSub));
}
async function removeRouterKeyInner(id: string, callerOwnerKey?: string | null, googleSub?: string | null): Promise<'ok' | 'not-found' | 'forbidden'> {
  await loadKeys();
  if (id.startsWith('pool-')) {
    // id shape: pool-<provider>-<poolKeyId>, poolKeyId = 'key-<16 hex>'
    // (no dashes inside the hex), so the provider is the segment before
    // the first dash and the rest is the pool key id verbatim.
    const rest = id.slice('pool-'.length);
    const firstDash = rest.indexOf('-');
    if (firstDash === -1) return 'not-found';
    const provider = rest.slice(0, firstDash) as RouterProvider;
    const poolKeyId = rest.slice(firstDash + 1);
    if (provider !== 'gemini' && provider !== 'groq' && provider !== 'openrouter') return 'not-found';
    if (!poolKeyId.startsWith('key-')) return 'not-found';
    if (!googleSub) return 'forbidden';
    const deleted = await deletePoolKey(googleSub, provider as UserKeyProvider, poolKeyId);
    if (deleted) invalidatePoolDuplicateCache(googleSub);
    return deleted ? 'ok' : 'not-found';
  }
  // R2-P3-S23-M1: same recovery as add — a key the failed boot load
  // missed must be findable (and the save must not drop the rest).
  await recoverDashboardLoad();
  const idx = keys.findIndex((k) => k.id === id && k.source === 'dashboard');
  if (idx === -1) return 'not-found';
  const key = keys[idx];
  if (key.googleSub) {
    if (!googleSub || googleSub !== key.googleSub) return 'forbidden';
  }
  const caller = callerOwnerKey ?? 'legacy';
  const owner = key.addedBy ?? null;
  // Keys added before stamps existed (addedBy null) belong to the owner;
  // any other key belongs to its adder. The legacy owner may delete any
  // key; a second pairing may delete only keys it added itself.
  // R2-P3-S05-L3: a googleSub-stamped key belongs to that ACCOUNT
  // (visibility is googleSub-based) — when the caller's verified sub
  // matches the stamp (checked above), the account is the owner from
  // ANY pairing, so the pairing check must not veto its own delete
  // (mirrors isCallersOwn in mergeSecretsSave).
  const googleOwner = Boolean(key.googleSub) && googleSub === key.googleSub;
  // B02-H1: bare 'legacy' (cookie-less) owns nothing. Owner pairing
  // may delete unstamped/any JSON key; others only their own stamp.
  if (!googleOwner && !isOwnerPairing(caller) && !(owner !== null && owner !== 'legacy' && owner === caller)) return 'forbidden';
  keys.splice(idx, 1);
  try {
    await saveDashboardKeys();
  } catch (e) {
    // R2-P1-S23-L5: a failed persist must not resurrect the key from
    // disk on restart while memory says it is gone — put the entry
    // back so memory and disk agree (the caller is told the remove
    // failed, so the key must keep being used).
    keys.splice(idx, 0, key);
    throw e;
  }
  return 'ok';
}

// STEP 16 (d): selectRouterKey was DELETED, not wired in. It was dead code
// in production — the only caller was scripts/failover-proof.mts, and its
// excludeIds param existed only for that script. The real rotation already
// goes through listRouterKeys() below (routeChatCompletion iterates ALL of
// a provider's keys per model, healthy first, so every key is tried before
// the chain drops to the next model). Wiring a second single-pick
// round-robin path would have duplicated that merge + cooldown logic and
// risked the two paths diverging. The proof script now picks its key from
// listRouterKeys() instead.
/** ALL keys for a provider (router pool + synced secrets pool), healthy
 * first, least-used first — the per-model inner key loop in
 * routeChatCompletion iterates this list so every key is tried for one
 * model before the chain drops to the next model. Values are never exposed
 * outside the server; this is a server-internal accessor.
 * R3 L1: owner-scoping is fail-closed — without an ownerKey the pool is
 * ENV-ONLY (env keys are server-wide by design; a dashboard/secrets key
 * belongs to the pairing that added it, so an unscoped read must never
 * hand it out). Every production per-turn caller threads its ownerKey
 * ('legacy' for the legacy owner, via ownerKeyForPairing), so only
 * direct/internal callers see the narrower pool. Server-side catalog
 * reads that genuinely need the whole pool pass { unfiltered: true }
 * explicitly — that flag is the only unscoped escape hatch. */
export async function listRouterKeys(provider: RouterProvider, opts?: { leaseHolder?: string; ownerKey?: string; unfiltered?: boolean; googleSub?: string | null; poolCache?: PoolReadCache | null; excludeEnv?: boolean }): Promise<RouterKey[]> {
  await loadKeys();
  const now = Date.now();
  // C03-M7: candidates collected first, overlays resolved in parallel.
  type PendingKey = {
    provider: RouterProvider; value: string; ownerSub?: string;
    mem: { cooldownUntil: number; uses: number; invalid: boolean };
    source: RouterKey['source'];
    make: (overlay: PersistedOverlay) => RouterKey;
  };
  const pending: PendingKey[] = [];
  const seen = new Set<string>();
  // R2-P3-S05-M1: visibility filtering runs BEFORE dedupe-by-value.
  // The old order let another account's copy of the same value claim
  // the `seen` slot, dedupe the caller's own pool row away, and then
  // get visibility-filtered out itself — the caller ended with no
  // selectable copy of a key they own. This predicate mirrors the
  // selectable loop's visibility rules exactly (env-only unscoped,
  // owner-scoped via isRouterKeyVisibleTo, unfiltered = whole pool).
  const visibleForCaller = (entry: { id: string; source: RouterKey['source']; addedBy?: string | null; googleSub?: string | null }): boolean => {
    // A01-L8: env keys are the owner's — free-tier eligibility must
    // not count them as the visitor's own keys; unscoped reads fail
    // closed entirely (env keys are not handed out unscoped either).
    if (opts?.excludeEnv && (entry.source === 'env' || entry.id.startsWith('env-'))) return false;
    if (opts?.unfiltered === true) return true;
    if (opts?.ownerKey === undefined) {
      // C03-M2: a verified googleSub alone is sufficient scope for
      // that account's own stamped/pool rows.
      return opts?.googleSub != null && entry.googleSub === opts.googleSub;
    }
    return isRouterKeyVisibleTo(entry, opts.ownerKey, opts.googleSub);
  };
  for (const k of keys.filter((x) => x.provider === provider)) {
    if (!visibleForCaller(k)) continue;
    if (seen.has(k.key)) continue;
    seen.add(k.key);
    pending.push({
      provider: k.provider, value: k.key, ownerSub: keyStateOwnerFor(k), source: k.source,
      mem: { cooldownUntil: k.cooldownUntil, uses: routerKeyUsesToday(k), invalid: k.invalidKey === true },
      make: (overlay) => ({ ...k, cooldownUntil: overlay.cooldownUntil, limitKind: overlay.limitKind ?? k.limitKind,
        lastError: overlay.lastError ?? k.lastError, invalidKey: overlay.invalidKey || undefined, uses: overlay.uses }),
    });
  }
  for (const s of (await readSecretsPool()).filter((x) => x.provider === provider)) {
    if (!visibleForCaller({ id: s.id, source: 'secrets', addedBy: s.addedBy ?? null, googleSub: s.googleSub ?? null })) continue;
    if (seen.has(s.apiKey)) {
      const idx = pending.findIndex((x) => x.value === s.apiKey && x.source === 'env');
      if (idx === -1) continue;
      pending.splice(idx, 1);
    }
    seen.add(s.apiKey);
    // Phase 2: secrets keys are re-read from disk on every call, so their
    // persisted park/use counts are overlaid here (a cold start rehydrates
    // purely from the store — the in-memory maps start empty).
    pending.push({
      provider: s.provider, value: s.apiKey, ownerSub: keyStateOwnerFor({ source: 'secrets', addedBy: s.addedBy ?? null, googleSub: s.googleSub ?? null }), source: 'secrets',
      mem: {
        cooldownUntil: secretsCooldownUntil.get(secretsRuntimeKey(s.provider, s.apiKey, s.googleSub)) || 0,
        uses: secretsUsesToday(secretsRuntimeKey(s.provider, s.apiKey, s.googleSub)),
        invalid: secretsInvalidKey.has(secretsRuntimeKey(s.provider, s.apiKey, s.googleSub)),
      },
      make: (overlay) => ({
      id: s.id,
      provider: s.provider,
      name: s.name || `${s.provider} key (secrets)`,
      key: s.apiKey,
      source: 'secrets',
      cooldownUntil: overlay.cooldownUntil,
      limitKind: overlay.limitKind,
      lastError: overlay.lastError,
      invalidKey: overlay.invalidKey || undefined,
      uses: overlay.uses,
      ...(s.group ? { group: s.group } : {}),
      // R2 S01 M-7: carry the S18-H7 stamp so the owner filter below (and
      // callers that sort own-keys-first) can see who added this key.
      addedBy: s.addedBy ?? null,
      ...(s.googleSub ? { googleSub: s.googleSub } : {}),
      }),
    });
  }
  // Google sign-in (2026-12-06): the signed-in account's own Firestore
  // pool (nexus_users/{uid}/keyPools/{provider}).
  // Decrypted in memory only, for this call path — values never leave
  // the server. Without a verified uid there is no pool to read (fail
  // closed); env + JSON pools above are unaffected.
  // A transient pool-read failure throws KEY_POOL_READ_FAILED (after
  // retries in readPool) and is NOT caught here: swallowing it made
  // the gate report "no API key added" for a pool that exists. An
  // empty pool still yields [] naturally. Callers that must survive a
  // single provider's failure (routeChatCompletion's chain builder and
  // per-model loop, F11) catch isKeyPoolReadFailed around this call
  // and skip that provider — they never catch here, or the gate could
  // not tell "failed" from "empty".
  // F11: when the caller threads a per-turn poolCache (same turn, same
  // googleSub — checked), the doc is read at most once per turn
  // instead of once per listRouterKeys call; a cached failure is
  // rethrown without another retry round.
  if (opts?.googleSub) {
    const poolRows = opts.poolCache && opts.poolCache.googleSub === opts.googleSub
      ? await opts.poolCache.read(provider)
      : await readPoolKeysForCall(opts.googleSub, provider as UserKeyProvider);
    for (const row of poolRows) {
      // Pool rows are the caller's own, but an unscoped (no owner, not
      // unfiltered) read drops them in the selectable loop — skip
      // them here too so they cannot claim a dedupe slot (M1).
      if (opts.ownerKey === undefined && opts.unfiltered !== true && !opts.googleSub) continue;
      if (seen.has(row.apiKey)) {
        const idx = pending.findIndex((x) => x.value === row.apiKey && x.source !== 'pool');
        if (idx === -1) continue;
        pending.splice(idx, 1);
      }
      seen.add(row.apiKey);
      pending.push({
        provider: row.provider, value: row.apiKey, ownerSub: opts.googleSub, source: 'pool',
        mem: { cooldownUntil: 0, uses: 0, invalid: false },
        make: (overlay) => ({
        id: `pool-${row.provider}-${row.id}`,
        provider: row.provider,
        name: row.name,
        key: row.apiKey,
        source: 'pool',
        cooldownUntil: overlay.cooldownUntil,
        limitKind: overlay.limitKind,
        lastError: overlay.lastError,
        invalidKey: overlay.invalidKey || undefined,
        uses: overlay.uses,
        ...(row.projectId ? { projectId: row.projectId } : {}),
        ...(row.group ? { group: row.group } : {}),
        addedBy: opts.ownerKey ?? null,
        googleSub: opts.googleSub,
        }),
      });
    }
  }
  const out: RouterKey[] = await Promise.all(pending.map(async (cand) =>
    cand.make(await persistedOverlay(cand.provider, cand.value, cand.mem, cand.ownerSub))));
  const selectableChecks = await Promise.all(out.map(async (k): Promise<RouterKey | null> => {
    if (opts?.ownerKey === undefined && opts?.unfiltered !== true && !opts?.googleSub) return null;
    if (opts?.unfiltered !== true && opts?.ownerKey !== undefined && !isRouterKeyVisibleTo(k, opts.ownerKey, opts.googleSub)) return null;
    if (opts?.unfiltered !== true && opts?.ownerKey === undefined && k.googleSub !== opts?.googleSub) return null;
    const ownerSub = keyStateOwnerFor(k);
    const [overBudget, state, lease] = await Promise.all([
      k.provider === 'gemini'
        ? isProjectOverDailyBudget(k.provider, k.key, ownerSub)
        : Promise.all([isProviderOverDailyBudget(k.provider, ownerSub), isKeyOverDailyBudget(k.provider, k.key, ownerSub)]).then(([a,b]) => a || b),
      // C03-M7: state/lease read failure fails closed; overlay
      // already proved invalid/disabled for most rows.
      k.invalidKey ? Promise.resolve(null) : getKeyState(k.provider, k.key, ownerSub).catch(() => 'error' as const),
      getKeyLease(k.provider, k.key, ownerSub).catch(() => 'error' as const),
    ]);
    if (state === 'error' || lease === 'error') return null;
    if (k.invalidKey) return null;
    if (overBudget) return null;
    if (state?.status === 'disabled') return null;
    if (state?.projectId) k.projectId = state.projectId;
    if (!k.group && state?.group) k.group = state.group;
    if (lease && lease.holder !== opts?.leaseHolder) return null;
    return k;
  }));
  const selectable: RouterKey[] = selectableChecks.filter((k): k is RouterKey => k !== null);
  // R2 S01 M-7: own keys sort before shared env keys, healthy before
  // cooling-down, least-used first — then interleave across Gmail groups
  // within each (ownRank, inCooldown) tier so rotation alternates
  // Gmail1-P1, Gmail2-P1, ..., Gmail1-P2, ... instead of draining one
  // Gmail's quota first.
  const ownRank = (k: RouterKey): number => (opts?.ownerKey !== undefined && (k.addedBy ?? null) === opts.ownerKey ? 0 : 1);
  // C03-M7: cooldown tier before own-rank — a cooling own key must
  // not head the list ahead of a healthy shared key.
  selectable.sort((a, b) => (a.cooldownUntil > now ? 1 : 0) - (b.cooldownUntil > now ? 1 : 0) || ownRank(a) - ownRank(b) || a.uses - b.uses);
  return interleaveByGroup(selectable, now, ownRank);
}

/** Interleave keys by `group` within each `(ownRank, inCooldown)` tier,
 * preserving the least-used order inside each group. Ungrouped/env keys
 * act as their own singleton group so they never collapse together. */
function interleaveByGroup(
  sorted: RouterKey[],
  now: number,
  ownRank: (k: RouterKey) => number,
): RouterKey[] {
  if (sorted.length <= 1) return sorted;
  const result: RouterKey[] = [];
  let idx = 0;
  while (idx < sorted.length) {
    const tierCd = sorted[idx].cooldownUntil > now ? 1 : 0;
    const tierOwn = ownRank(sorted[idx]);
    const buckets = new Map<string, RouterKey[]>();
    const groupOrder: string[] = [];
    while (
      idx < sorted.length
      && (sorted[idx].cooldownUntil > now ? 1 : 0) === tierCd
      && ownRank(sorted[idx]) === tierOwn
    ) {
      const k = sorted[idx];
      const gk = k.group ? `group:${k.group}` : `ungrouped:${k.id}`;
      let list = buckets.get(gk);
      if (!list) {
        list = [];
        buckets.set(gk, list);
        groupOrder.push(gk);
      }
      list.push(k);
      idx++;
    }
    let remaining = true;
    let round = 0;
    while (remaining) {
      remaining = false;
      for (const gk of groupOrder) {
        const list = buckets.get(gk)!;
        if (round < list.length) {
          result.push(list[round]);
          if (round + 1 < list.length) remaining = true;
        }
      }
      round++;
    }
  }
  return result;
}

export async function recordRouterKeyFailure(keyId: string, status?: number, retryAfter?: string | null, message?: string | null, googleSub?: string | null, keyValue?: string): Promise<void> {
  pruneSecretsRuntime();
  await loadKeys();
  // Owner namespace for the persisted health state: the key's own
  // Firebase uid when known (dashboard/secrets stamp, or the pool id's
  // caller uid), else the shared namespace — a 401 on one account's key
  // must never disable the same value for another account.
  const ownerSubFor = (k: { source?: string; addedBy?: string | null; googleSub?: string | null } | undefined): string | undefined =>
    k ? keyStateOwnerFor(k) : (keyId.startsWith('pool-') ? googleSub ?? undefined : undefined);
  /** Persist a failure for a key reached by id only (secrets/pool):
   * the value comes from the pool read (secrets) or from the caller
   * (pool keys — the router loop holds the decrypted value). */
  const isInvalidKey = isPermanentInvalidKeyError(status, message);
  const persistFailureForValue = async (provider: RouterProvider, value: string, owner: string | undefined): Promise<void> => {
    await recordKeyFailure(provider, value, { status, retryAfter, message }, owner).catch((e: unknown) => { console.error('[router-keys] Failed to persist key failure state:', e); });
    if (isInvalidKey) {
      await disableKey(provider, value, INVALID_KEY_MESSAGE, owner).catch((e: unknown) => { console.error('[router-keys] Failed to persist key disable state:', e); });
    }
  };
  const poolProviderForId = (): RouterProvider | null => {
    if (!keyId.startsWith('pool-')) return null;
    const provider = keyId.slice('pool-'.length).split('-')[0];
    return provider === 'gemini' || provider === 'groq' || provider === 'openrouter' ? provider : null;
  };
  const k = keys.find((x) => x.id === keyId && (keyValue === undefined || x.key === keyValue));
  if (!k) {
    // C03-M8: resolve the matching secrets entry FIRST; runtime
    // state is keyed by owner+provider+fingerprint and written only
    // for a verified secrets entry. Pool/unknown ids never pollute
    // the secrets maps.
    const s = (await readSecretsPool()).find((x) => x.id === keyId && (keyValue === undefined || x.apiKey === keyValue));
    if (s) {
      const rk = secretsRuntimeKey(s.provider, s.apiKey, s.googleSub);
      if (isInvalidKey) {
        secretsCooldownUntil.set(rk, Date.now() + 30 * 24 * 3600 * 1000);
        secretsInvalidKey.add(rk);
      } else if (status === 429) {
        const kind = classifyRateLimit(status, message);
        if (kind === 'rpd') {
          secretsCooldownUntil.set(rk, Math.max(nextMidnightPacificMs(), Date.now() + 60_000));
        } else {
          const ra = parseRetryAfter(retryAfter);
          // C03-L6 parity: RPM park capped at 120 s.
          secretsCooldownUntil.set(rk, Date.now() + Math.min(120, Math.max(65, ra ?? 0)) * 1000);
        }
      } else {
        secretsCooldownUntil.set(rk, Date.now() + 60_000);
      }
      pruneSecretsRuntime();
      await persistFailureForValue(s.provider, s.apiKey, keyStateOwnerFor({ source: 'secrets', addedBy: s.addedBy ?? null, googleSub: s.googleSub ?? null }));
    } else {
      const poolProvider = poolProviderForId();
      if (poolProvider && keyValue) await persistFailureForValue(poolProvider, keyValue, googleSub ?? undefined);
    }
    return;
  }
  if (status === 429) {
    const kind = classifyRateLimit(status, message);
    const ra = parseRetryAfter(retryAfter);
    k.limitKind = kind;
    if (kind === 'rpd') {
      // Daily limit — park until midnight Pacific (same rule as the chain).
      k.cooldownUntil = Math.max(nextMidnightPacificMs(), Date.now() + 60_000);
    } else {
      k.cooldownUntil = Date.now() + Math.min(120, Math.max(65, ra ?? 0)) * 1000;
    }
    k.lastError = limitLabel(kind, ra ?? undefined);
  } else if (isInvalidKey) {
    // Phase 4A: the key itself is invalid — disable it permanently in
    // the unified store (until enableKey) and report it as `limited`
    // with a plain-words error. The in-memory 30-day park is the
    // observable horizon; the persisted 'disabled' status is what
    // listRouterKeys drops on. (Bare 403 stays at 60 s.)
    k.cooldownUntil = Date.now() + 30 * 24 * 3600 * 1000;
    k.invalidKey = true;
    k.lastError = INVALID_KEY_MESSAGE;
  } else {
    k.cooldownUntil = Date.now() + 60_000;
    // R4 M1: the in-memory copy is surfaced by routerKeyStatus, so a
    // provider-echoed key must be scrubbed here too — not only in the
    // persisted store (recordKeyFailure below).
    k.lastError = message ? scrubKeyMaterial(message).slice(0, 120) : `HTTP ${String(status || 'error')}`;
  }
  // Phase 2: persist through the unified store (see above).
  await recordKeyFailure(k.provider, k.key, { status, retryAfter, message }, ownerSubFor(k)).catch((e: unknown) => { console.error('[router-keys] Failed to persist key failure state:', e); });
  // Phase 4A: recordKeyFailure FIRST (counters + lastUsedAt for prune
  // accounting), then disableKey — disableKey alone doesn't update those.
  if (isInvalidKey) {
    await disableKey(k.provider, k.key, INVALID_KEY_MESSAGE, ownerSubFor(k)).catch((e: unknown) => { console.error('[router-keys] Failed to persist key disable state:', e); });
  }
}

/** A20 (L103): `alreadyReserved` — the caller reserved the use with
 * reserveDailyUse before sending, so recordKeySuccess must not count
 * it a second time (it still bumps totalRequests and clears parks). */
export async function recordRouterKeySuccess(keyId: string, opts: { alreadyReserved?: boolean } = {}, googleSub?: string | null, keyValue?: string): Promise<void> {
  await loadKeys();
  const k = keys.find((x) => x.id === keyId && (keyValue === undefined || x.key === keyValue));
  if (!k) {
    // C03-M8: verified secrets entry only, fingerprint-keyed.
    const s = (await readSecretsPool()).find((x) => x.id === keyId && (keyValue === undefined || x.apiKey === keyValue));
    if (s) {
      const rk = secretsRuntimeKey(s.provider, s.apiKey, s.googleSub);
      secretsUses.set(rk, { uses: secretsUsesToday(rk) + 1, day: pacificDayString() });
      secretsCooldownUntil.delete(rk);
      secretsInvalidKey.delete(rk);
      pruneSecretsRuntime();
      await recordKeySuccess(s.provider, s.apiKey, opts, keyStateOwnerFor({ source: 'secrets', addedBy: s.addedBy ?? null, googleSub: s.googleSub ?? null })).catch((e: unknown) => { console.error('[router-keys] Failed to persist key success state:', e); });
    }
    else if (keyId.startsWith('pool-') && keyValue) {
      const provider = keyId.slice('pool-'.length).split('-')[0];
      if (provider === 'gemini' || provider === 'groq' || provider === 'openrouter') {
        await recordKeySuccess(provider, keyValue, opts, googleSub ?? undefined).catch((e: unknown) => { console.error('[router-keys] Failed to persist key success state:', e); });
      }
    }
    return;
  }
  if (k.usesDay !== pacificDayString()) { k.uses = 0; k.usesDay = pacificDayString(); }
  k.uses++;
  // R2-P1-S23-L6: a success must not clear the in-memory invalid /
  // cooldown flags while the persisted store still says 'disabled' —
  // another turn's 401 disables the key in the store, and clearing
  // here made the Keys tab show 'live' for a key no turn will ever
  // select (listRouterKeys drops persisted-disabled keys). recordKeySuccess
  // deliberately does not re-enable a disabled key; the in-memory
  // flags must agree with it. A merely cooling-down key (429 park)
  // still clears, as before.
  const persisted = await getKeyState(k.provider, k.key, keyStateOwnerFor(k)).catch(() => null);
  if (persisted?.status !== 'disabled') {
    k.cooldownUntil = 0;
    k.limitKind = null;
    k.lastError = undefined;
    k.invalidKey = undefined;
  }
  // Phase 2: persist through the unified store (see above).
  await recordKeySuccess(k.provider, k.key, opts, keyStateOwnerFor(k)).catch((e: unknown) => { console.error('[router-keys] Failed to persist key success state:', e); });
}

/** R2 S01 M-2/M-7 — key visibility by pairing (same rule as GET
 * /api/secrets): env keys are server-wide; a key stamped with the
 * caller's pairing is theirs; unstamped / 'legacy'-stamped keys belong
 * to the legacy owner only. Exported for tests + the orchestrator's
 * chat-turn pool filter.
 * R1 M2: "legacy owner" means the legacy slot, which an owner pairing
 * claims (ownerMatches) — so an adopted owner pairing sees/uses
 * unstamped keys too, exactly like legacy-owned projects/jobs (R1 L1).
 * A non-owner pairing never sees them. */
export function isRouterKeyVisibleTo(
  entry: { id: string; source: 'env' | 'dashboard' | 'secrets' | 'pool'; addedBy?: string | null; googleSub?: string | null },
  ownerKey: string,
  googleSub?: string | null,
): boolean {
  if (entry.source === 'env' || entry.id.startsWith('env-')) {
    // Pass1 A02-H1: operator env keys are owner-only, never shared
    // with visitors/other accounts. Legacy alone is not proof of
    // ownership (cookie-less visitor), so an owner pairing is required.
    // C03-C1: env-freellmapi (embedded-router credential) is
    // OWNER-ONLY like every env entry — visible-to-all let visitor/
    // keyless turns spend other pairings' keys via the mount.
    return isOwnerPairing(ownerKey);
  }
  // Google sign-in (2026-12-06): a key stamped with a Firebase uid
  // belongs to that account alone — fail closed: a signed-out caller or
  // a different account never sees it, whatever the pairing stamp says.
  if (entry.googleSub) return googleSub != null && entry.googleSub === googleSub;
  const addedBy = entry.addedBy ?? null;
  if (addedBy === null || addedBy === 'legacy') return isOwnerPairing(ownerKey); // B02-H1: bare legacy owns nothing
  return addedBy === ownerKey;
}

export async function routerKeyStatus(ownerKey?: string, googleSub?: string | null, opts?: { unfiltered?: boolean }): Promise<RouterKeyStatus[]> {
  await loadKeys();
  const now = Date.now();
  // R2 S01 M-2: when the caller threads an owner, only that pairing's
  // keys + the server-wide env keys are listed (no owner = unfiltered,
  // for the readiness probe's counts).
  const list: RouterKeyStatus[] = [];
  // B13-M3: the same value in two stores showed twice (inflating
  // counts, possibly with different statuses). Collect with the
  // value (server-side only, stripped before return) and keep one
  // row per provider+value, preferring the deletable/own row:
  // pool > dashboard > secrets > env.
  const collected: Array<{ row: RouterKeyStatus; value: string; priority: number }> = [];
  const hintFor = (value: string): string => (value.length > 4 ? `…${value.slice(-4)}` : '…');
  // A20 (M90): a key the pre-send GATE drops (daily budget reached)
  // is surfaced here as 'limited' with a gate label — the Keys tab
  // must say the gate (not the provider) dropped it, instead of
  // silently showing no live key. The gate budgets are safe defaults
  // (Gemini 500/day per project, configurable via GEMINI_DAILY_BUDGET;
  // Groq 1,000/day shared; OpenRouter 50/day shared).
  // C02-M5: collect ALL rows; priority dedupe below decides.
  // Pass3 C13-H2: NO early-continue dedupe here. The old
  // statusSeen() first-wins skip made the priority resolution
  // below dead code: an env/secrets copy shadowed the caller's
  // deletable pool row (no delete button, free-lane toggle hid).
  // Every visible copy is collected; bestByValue picks by
  // priority pool > dashboard > secrets > env.
  const gateLabelFor = async (provider: RouterProvider, apiKey: string, owner?: string | null): Promise<string | null> => {
    if (provider === 'gemini') {
      if (await isProjectOverDailyBudget(provider, apiKey, owner ?? undefined)) {
        return `Daily budget reached (gate, not provider) — Gemini safe default ${String(dailyBudgetFor('gemini') ?? 500)}/day per project`;
      }
      return null;
    }
    if (await isProviderOverDailyBudget(provider, owner ?? undefined)) {
      return `Shared daily budget reached (gate, not provider) — ${provider === 'groq' ? 'Groq 1,000/day per org' : 'OpenRouter 50/day account-wide'}`;
    }
    // B13-M4: selection also drops per-key over-budget keys — the
    // status must say so instead of showing 'live'.
    if (await isKeyOverDailyBudget(provider, apiKey, owner ?? undefined)) {
      return 'Daily budget reached for this key (gate, not provider) — try again after midnight Pacific';
    }
    return null;
  };
  // C03-L8: no owner + no explicit unfiltered = fail closed
  // (googleSub alone lists only that account's stamped rows).
  // Pass3 merge: dedupe is F2a's collect-all priority pass below
  // (pool > dashboard > secrets > env), not first-seen skipping.
  const statusVisible = (entry: { id: string; source: RouterKey['source']; addedBy?: string | null; googleSub?: string | null }): boolean => {
    if (opts?.unfiltered === true) return true;
    if (ownerKey !== undefined) return isRouterKeyVisibleTo(entry, ownerKey, googleSub);
    return googleSub != null && entry.googleSub === googleSub;
  };
  for (const k of keys.filter((k) => statusVisible(k))) {
    // R2-P2-S23-L1: overlay the persisted state here too, exactly as
    // the secrets/pool loops below do. The router-pool loop used to
    // read only the in-memory flags, so a key disabled/cooled via a
    // path that never touched this process's RouterKey object (the
    // orchestrator's handling of the same value, a manual disable)
    // showed 'live' in the Keys tab while listRouterKeys dropped it
    // as persisted-disabled — status and selection must read the
    // same source.
    const overlay = await persistedOverlay(k.provider, k.key, {
      cooldownUntil: k.cooldownUntil,
      uses: routerKeyUsesToday(k),
      invalid: k.invalidKey === true,
    }, keyStateOwnerFor(k));
    const retryInSec = overlay.cooldownUntil > now ? Math.ceil((overlay.cooldownUntil - now) / 1000) : 0;
    const gateLabel = await gateLabelFor(k.provider, k.key, keyStateOwnerFor(k)).catch(() => null);
    const limitKind = overlay.limitKind || k.limitKind || null;
    const status: RouterKeyStatus['status'] = gateLabel
      ? 'limited'
      : (overlay.cooldownUntil > now ? (limitKind === 'rpd' || overlay.invalidKey ? 'limited' : 'cooldown') : 'live');
    collected.push({ value: k.key, priority: k.source === 'dashboard' ? 3 : 1, row: {
      id: k.id,
      provider: k.provider,
      name: k.name,
      source: k.source,
      status,
      limitKind,
      limitLabel: gateLabel || overlay.lastError || k.lastError || undefined,
      retryInSec: overlay.invalidKey ? undefined : (retryInSec ? Math.min(retryInSec, 86_400) : undefined),
      uses: overlay.uses,
      hint: hintFor(k.key),
      ...(overlay.invalidKey ? { disabled: true } : {}),
      ...(k.group ? { group: k.group } : {}),
    } });
  }
  // Secrets-pool keys (added in the "Free API Keys" panel) are listed too,
  // marked source 'secrets' — otherwise the Keys tab claims "No provider
  // keys yet" while the pool has keys (live bug 2026-11-27). They are
  // read-only here (managed in the Secrets panel, so no delete button —
  // the Dashboard only offers delete for source 'dashboard').
  for (const s of await readSecretsPool()) {
    // R2 S01 M-2: same pairing filter as the dashboard keys above.
    if (!statusVisible({ id: s.id, source: 'secrets', addedBy: s.addedBy ?? null, googleSub: s.googleSub ?? null })) continue;
    // Phase 2: overlay the persisted state (cold-start rehydrate + the
    // unified use counts), same as listRouterKeys above.
    const overlay = await persistedOverlay(s.provider, s.apiKey, {
      cooldownUntil: secretsCooldownUntil.get(secretsRuntimeKey(s.provider, s.apiKey, s.googleSub)) || 0,
      uses: secretsUsesToday(secretsRuntimeKey(s.provider, s.apiKey, s.googleSub)),
      invalid: secretsInvalidKey.has(secretsRuntimeKey(s.provider, s.apiKey, s.googleSub)),
    }, keyStateOwnerFor({ source: 'secrets', addedBy: s.addedBy ?? null, googleSub: s.googleSub ?? null }));
    const cd = overlay.cooldownUntil;
    const invalid = overlay.invalidKey;
    const gateLabel = await gateLabelFor(s.provider, s.apiKey, keyStateOwnerFor({ source: 'secrets', addedBy: s.addedBy ?? null, googleSub: s.googleSub ?? null })).catch(() => null);
    collected.push({ value: s.apiKey, priority: 2, row: {
      id: s.id,
      provider: s.provider,
      name: s.name || `${s.provider} key (secrets)`,
      source: 'secrets',
      status: gateLabel ? 'limited' : (cd > now ? (overlay.limitKind === 'rpd' || invalid ? 'limited' : 'cooldown') : 'live'),
      limitKind: overlay.limitKind,
      limitLabel: gateLabel || overlay.lastError || (invalid ? 'Invalid API key — check the key' : undefined),
      retryInSec: invalid ? undefined : (cd > now ? Math.min(Math.ceil((cd - now) / 1000), 86_400) : undefined),
      uses: overlay.uses,
      hint: hintFor(s.apiKey),
      ...(invalid ? { disabled: true } : {}),
      ...(s.group ? { group: s.group } : {}),
    } });
  }
  // Google sign-in (2026-12-06): the signed-in account's Firestore pool
  // rows (masked — values are decrypted in memory only to overlay the
  // persisted health state, and never returned). Without a verified uid
  // there is no pool to list.
  // F12a: a transient pool-read failure throws KEY_POOL_READ_FAILED
  // (after retries in readPool) and is NOT caught here: swallowing it
  // made the Keys tab show no pool keys while the pool exists. An
  // empty pool still yields [] naturally (readPool returns null for a
  // missing doc). Callers surface the coded error honestly (GET
  // /api/router/keys answers 500 with the coded message via the
  // Express error handler) instead of a list that lies about "no keys".
  if (googleSub) {
    // C02-L1: providers in parallel, one detailed decrypt pass each.
    const perProvider = await Promise.all(USER_KEY_PROVIDERS.map(async (provider) => {
      const detailed = await readPoolDetailed(googleSub, provider);
      return { provider, masked: detailed.masked, usable: new Map(detailed.usable.map((r) => [r.id, r])) };
    }));
    for (const { provider, masked, usable } of perProvider) {
      for (const row of masked) {
        const usableRow = usable.get(row.id);
        if (!usableRow) {
          collected.push({ value: row.valueHash ? `hash:${row.valueHash}` : `pool-row:${row.id}`, priority: 4, row: {
            id: `pool-${provider}-${row.id}`,
            provider,
            name: row.name,
            source: 'pool',
            status: 'limited',
            limitLabel: row.undecryptable ? 'Key could not be decrypted — delete and re-add it' : 'Key disabled — re-enable or delete it',
            uses: 0,
            disabled: row.disabled === true,
            undecryptable: row.undecryptable === true,
            hint: row.hintLast4 ? `…${row.hintLast4}` : '…',
            ...(row.group ? { group: row.group } : {}),
          } });
          continue;
        }
        const overlay = await persistedOverlay(provider, usableRow.apiKey, { cooldownUntil: 0, uses: 0, invalid: false }, googleSub);
        const cd = overlay.cooldownUntil;
        const gateLabel = await gateLabelFor(provider, usableRow.apiKey, googleSub).catch(() => null);
        collected.push({ value: usableRow.apiKey, priority: 4, row: {
          id: `pool-${provider}-${row.id}`,
          provider,
          name: row.name,
          source: 'pool',
          status: gateLabel ? 'limited' : (cd > now ? (overlay.limitKind === 'rpd' || overlay.invalidKey ? 'limited' : 'cooldown') : 'live'),
          limitKind: overlay.limitKind,
          limitLabel: gateLabel || overlay.lastError || (overlay.invalidKey ? 'Invalid API key — check the key' : undefined),
          retryInSec: overlay.invalidKey ? undefined : (cd > now ? Math.min(Math.ceil((cd - now) / 1000), 86_400) : undefined),
          uses: overlay.uses,
          hint: hintFor(usableRow.apiKey),
          ...(overlay.invalidKey ? { disabled: true } : {}),
          ...(row.group ? { group: row.group } : {}),
        } });
      }
    }
  }
  const bestByValue = new Map<string, { row: RouterKeyStatus; priority: number }>();
  for (const entry of collected) {
    const dedupeKey = `${entry.row.provider}\u0000${entry.value.startsWith('hash:') || entry.value.startsWith('pool-row:') ? entry.value : `hash:${poolValueHash(entry.value)}`}`;
    const prev = bestByValue.get(dedupeKey);
    if (!prev || entry.priority > prev.priority) bestByValue.set(dedupeKey, entry);
  }
  const kept = new Set([...bestByValue.values()].map((e) => e.row));
  for (const entry of collected) {
    if (!kept.has(entry.row)) continue;
    // Pass3 C13-M6: never mangle a duplicate id — the client
    // separates its React key from the action id it sends back,
    // so the real id must survive verbatim or delete 404s.
    list.push(entry.row);
  }
  return list;
}

export async function routerKeyCounts(): Promise<Record<RouterProvider, { total: number; live: number }>> {
  const list = await routerKeyStatus(undefined, undefined, { unfiltered: true });
  const out: Record<RouterProvider, { total: number; live: number }> = {
    gemini: { total: 0, live: 0 },
    groq: { total: 0, live: 0 },
    openrouter: { total: 0, live: 0 },
  };
  for (const k of list) {
    out[k.provider].total++;
    if (k.status === 'live') out[k.provider].live++;
  }
  return out;
}
