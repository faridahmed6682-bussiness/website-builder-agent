import { ApiProviderId, KeyConfig } from '../types/secrets';

const STORAGE_KEY = 'nexus_api_keys_pool';
const FREE_ONLY_KEY = 'nexus_prefer_only_custom_keys';

export interface ModelPreset {
  id: string;
  label: string;
  badge: string;
}

export interface ProviderPresetInfo {
  id: ApiProviderId;
  label: string;
  freeTierNote: string;
  keyPlaceholder: string;
  defaultBaseUrl?: string;
  models: ModelPreset[];
}

export const PROVIDER_CATALOG: ProviderPresetInfo[] = [
  {
    id: 'gemini',
    label: 'Google Gemini (Free Tier · AI Studio)',
    freeTierNote: 'Free API key at aistudio.google.com (AIza... or AQ....) — supports tool calling & coding',
    keyPlaceholder: 'AIzaSy... or AQ.Ab8...',
    models: [
      { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite', badge: 'Free · Ultra Fast' },
      { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', badge: 'Free · Coding' },
      { id: 'gemini-3.6-flash', label: 'Gemini 3.6 Flash', badge: 'Free · Coding' },
      { id: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash Lite', badge: 'Free · ≈500 RPD/project' },
      { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', badge: 'Deep Reasoning' },
    ],
  },
  {
    id: 'openrouter',
    label: 'OpenRouter (Free :free Models)',
    freeTierNote: 'Multiple free coding models at openrouter.ai/keys ($0/token)',
    keyPlaceholder: 'sk-or-v1-...',
    models: [
      // F1 (R2): the five :free ids below were removed 2026-12-03 — the
      // live OpenRouter /v1/models list (checked 2026-12-03) no longer
      // lists qwen3-coder:free, deepseek-r1:free,
      // deepseek-chat-v3-0324:free, llama-3.3-70b-instruct:free,
      // mistral-small-3.1-24b-instruct:free or gemma-3-27b-it:free.
      // Only ids verified live + $0 on that list are offered here, kept
      // in sync with the server curated fallback in apiOrchestrator.ts.
      { id: 'openrouter/free', label: 'OpenRouter Free Auto-Router', badge: 'Free · Auto' },
      { id: 'google/gemma-4-31b-it:free', label: 'Gemma 4 31B (:free)', badge: 'Free · Coding' },
      { id: 'google/gemma-4-26b-a4b-it:free', label: 'Gemma 4 26B (:free)', badge: 'Free · Coding' },
      { id: 'nvidia/nemotron-3-ultra-550b-a55b:free', label: 'Nemotron 3 Ultra (:free)', badge: 'Free · Reasoning' },
      // Part B (2026-12-10, live /v1/models re-fetch): meta/muse-ember-1.1
      // is NEW — coding/agent model, 1M context, tools supported.
      // LIMITED-TIME free promo: free window ends 11:59pm PT 15 Dec 2026
      // (then $0.07/M in / $0.35/M out); only the :free id is ever
      // offered, and the refresh prune drops it when it leaves the live
      // list, so no paid call is ever made. R2P1 L1: the deadline is
      // also enforced in getProviderPreset below, so the static list
      // stops offering it past the deadline even when the live fetch
      // fails.
      // baidu/ernie-5.5-flash-preview:free, scaledown/toolcall:free and
      // particle-ai/particle-1:free are GONE from the picker — ernie is
      // chain-excluded, toolcall never generates text (and no chain uses
      // it as a backend; R2P1 M1 excludes it at ingestion too),
      // particle-1 is absent from the live list.
      { id: 'meta/muse-ember-1.1:free', label: 'Muse Ember 1.1 (:free)', badge: 'Free · Coding' },
      { id: 'liquid/lfm-3-1.7b:free', label: 'LFM-3 1.7B (:free)', badge: 'Free · Ultra Fast' },
      { id: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free', label: 'Nemotron 3 Nano Omni Reasoning (:free)', badge: 'Free · Reasoning' },
      { id: 'nvidia/nemotron-3.5-lightning:free', label: 'Nemotron 3.5 Lightning (:free)', badge: 'Free · Fast' },
      { id: 'nvidia/nemotron-3.5-super-vl:free', label: 'Nemotron 3.5 Super VL (:free)', badge: 'Free · Multimodal' },
      { id: 'recursive/flint-v1.1:free', label: 'Flint 1.1 (:free)', badge: 'Free · Coding' },
    ],
  },
  {
    id: 'groq',
    label: 'Groq Cloud (Free Tier · Ultra-Fast LPU)',
    freeTierNote: 'Free high-speed API key at console.groq.com/keys',
    keyPlaceholder: 'gsk_...',
    models: [
      // F1 (R2): llama-3.3-70b-versatile and llama-3.1-8b-instant lost
      // free access 16 Aug 2026 (modelChain.ts) — replaced with the same
      // verified Groq free ids the server curated fallback uses. The
      // first entry is the auto-selected default for a new Groq key, so
      // it must be a live id.
      { id: 'openai/gpt-oss-120b', label: 'GPT-OSS 120B', badge: 'Free · 120B' },
      { id: 'openai/gpt-oss-20b', label: 'GPT-OSS 20B', badge: 'Free · Fast' },
      { id: 'qwen/qwen3.8-27b', label: 'Qwen 3.8 27B', badge: 'Free · Reasoning' },
      // R3: qwen/qwen3-32b removed — Groq shut it down 17 Jul 2026
      // (replacement gpt-oss-120b, listed first here); it 404s on
      // free/developer tiers.
    ],
  },
  {
    id: 'cerebras',
    label: 'Cerebras Inference (Free Tier)',
    freeTierNote: 'Free ultra-low-latency API key at cloud.cerebras.ai',
    keyPlaceholder: 'csk-...',
    models: [
      { id: 'llama-3.3-70b', label: 'Llama 3.3 70B', badge: 'Free · Fast' },
      { id: 'qwen-3-32b', label: 'Qwen 3 32B', badge: 'Free · Coding' },
      { id: 'llama3.1-8b', label: 'Llama 3.1 8B', badge: 'Free · Instant' },
    ],
  },
  {
    id: 'mistral',
    label: 'Mistral AI (Free Experiment Tier)',
    freeTierNote: 'Free API key & Codestral at console.mistral.ai',
    keyPlaceholder: 'mistral key...',
    models: [
      { id: 'codestral-latest', label: 'Codestral Latest', badge: 'Free · Coding' },
      { id: 'mistral-small-latest', label: 'Mistral Small Latest', badge: 'Free · Fast' },
      { id: 'devstral-small-latest', label: 'Devstral Small', badge: 'Free · Agents' },
    ],
  },
  {
    id: 'grok',
    label: 'xAI Grok',
    freeTierNote: 'xAI console API key',
    keyPlaceholder: 'xai-...',
    models: [
      { id: 'grok-2-latest', label: 'Grok 2 Latest', badge: 'Default' },
      { id: 'grok-3-mini', label: 'Grok 3 Mini', badge: 'Fast' },
    ],
  },
  {
    id: 'custom',
    label: 'Custom Free OpenAI-Compatible API',
    freeTierNote: 'GitHub Models, NVIDIA NIM, Together, Ollama, or any /v1/chat/completions endpoint',
    keyPlaceholder: 'Bearer / API Key...',
    defaultBaseUrl: 'https://models.inference.ai.azure.com',
    models: [
      { id: 'gpt-4o-mini', label: 'gpt-4o-mini (GitHub Models Free)', badge: 'Custom' },
      { id: 'deepseek-r1', label: 'deepseek-r1', badge: 'Custom' },
      { id: 'qwen2.5-coder-32b-instruct', label: 'qwen2.5-coder-32b-instruct', badge: 'Custom' },
    ],
  },
];

/** Legacy presets kept ONLY so existing saved rows render and can
 * be deleted safely. Never offered in the add-key list: the
 * FreeLLMAPI localhost preset is dead on the deployed site (no
 * second service on Render). Server plumbing (ApiProviderId,
 * embedded router) is unchanged. */
export const LEGACY_PROVIDER_PRESETS: ProviderPresetInfo[] = [
  {
    id: 'freellmapi',
    label: 'FreeLLMAPI Router (legacy — আর যোগ করা যায় না)',
    freeTierNote: 'Legacy preset: the localhost FreeLLMAPI router does not run on the deployed site, so new keys cannot be added. Existing rows stay visible and can be deleted safely.',
    keyPlaceholder: 'freellmapi-...',
    models: [
      { id: 'auto:balanced', label: 'Auto · Balanced (default)', badge: 'Free · Auto' },
      { id: 'auto:fast', label: 'Auto · Fast', badge: 'Free · Fast' },
      { id: 'auto:smart', label: 'Auto · Smart', badge: 'Free · Smart' },
      { id: 'auto:reliable', label: 'Auto · Reliable', badge: 'Free · Reliable' },
      { id: 'auto:cheap', label: 'Auto · Cheap', badge: 'Free · Cheap' },
    ],
  },
];

const ALL_PROVIDER_PRESETS: ProviderPresetInfo[] = [
  ...PROVIDER_CATALOG,
  ...LEGACY_PROVIDER_PRESETS,
];

// R2P1 L1: time-limited free promos — same deadline as
// server/agent/modelChain.ts EXPIRING_FREE_MODEL_DEADLINES (the client
// cannot import server code, so the deadline is duplicated here; keep
// the two in sync). A listed id is offered only while its free window
// lasts; past the deadline getProviderPreset drops it from the picker
// even when the live fetch fails and the static list is the fallback.
export const MUSE_EMBER_FREE_EXPIRY_MS = Date.UTC(2026, 11, 16, 8, 0, 0);

/** True when a time-limited free preset id is past its free window. */
export function isExpiredFreeModelId(id: string, nowMs: number = Date.now()): boolean {
  if (id === 'meta/muse-ember-1.1:free') return nowMs >= MUSE_EMBER_FREE_EXPIRY_MS;
  return false;
}

export function getProviderPreset(provider: ApiProviderId): ProviderPresetInfo {
  const preset = ALL_PROVIDER_PRESETS.find(p => p.id === provider) || PROVIDER_CATALOG[0];
  // R2P1 L1: expired time-limited free ids leave the picker — every
  // model-list read in the Keys UI goes through here.
  const models = preset.models.filter((m) => !isExpiredFreeModelId(m.id));
  return models.length === preset.models.length ? preset : { ...preset, models };
}

export function getLocalKeys(): KeyConfig[] {
  return readKeyList(STORAGE_KEY);
}

// ---- Per-account key pool (Google sign-in, 2026-12-06) ------------------
// Signed in, the SecretsModal pool is the SIGNED-IN ACCOUNT's pool, not
// the shared browser pool: same KeyConfig rows, same server sync
// (POST /api/secrets — the server scopes it by the verified Firebase
// identity), but the browser mirror lives under a per-account key so two
// accounts on one browser never see each other's keys. The signed-out
// path (STORAGE_KEY above) is untouched and stays the signed-out pool.
// The account id is the Firebase Auth `uid` when the session carries it,
// else the lowercased email — the value only ever names a localStorage
// key, never an identity decision (the server decides the account).
// Note: the Firebase `uid` is NOT the Google `sub` the GIS version used,
// so a mirror written under a `sub` id is orphaned by this switch — the
// server pool is authoritative and the one-time import offer in
// SecretsModal still copies this browser's local pool in.
export function accountStorageKey(accountId: string): string {
  return `${STORAGE_KEY}:google:${accountId}`;
}

export function accountIdForUser(user: { uid?: string; email?: string } | null | undefined): string | null {
  if (!user) return null;
  // R2-P3-S27-L5: Firebase uids are case-sensitive — lowercasing one
  // made case-variant uids share a key-pool mirror. Only the email
  // fallback is case-insensitive.
  const uid = (user.uid || '').trim();
  if (uid) return uid;
  const email = (user.email || '').trim().toLowerCase();
  return email || null;
}

export function getAccountKeys(accountId: string): KeyConfig[] {
  return readKeyList(accountStorageKey(accountId));
}

export function saveAccountKeys(accountId: string, keys: KeyConfig[]): void {
  persistKeyList(accountStorageKey(accountId), keys);
}

export async function saveAccountKeysAndSync(
  accountId: string,
  keys: KeyConfig[],
  timeoutMs?: number,
): Promise<{ ok: boolean; rejected: SyncRejectedItem[]; error?: string }> {
  return persistKeyListAndSync(accountStorageKey(accountId), keys, timeoutMs);
}

export function addAccountKey(accountId: string, keyData: Partial<KeyConfig>): KeyConfig {
  return addKeyTo(accountStorageKey(accountId), keyData);
}

export function updateAccountKey(accountId: string, id: string, patch: Partial<KeyConfig>): void {
  const current = readKeyList(accountStorageKey(accountId));
  const updated = current.map(k => k.id === id ? { ...k, ...patch } : k);
  persistKeyList(accountStorageKey(accountId), updated);
}

export function removeAccountKey(accountId: string, id: string): void {
  const current = readKeyList(accountStorageKey(accountId));
  const filtered = current.filter(k => k.id !== id);
  persistKeyList(accountStorageKey(accountId), filtered);
}

export function toggleAccountKeyActive(accountId: string, id: string): void {
  const current = readKeyList(accountStorageKey(accountId));
  const updated = current.map(k => k.id === id ? { ...k, isActive: !k.isActive } : k);
  persistKeyList(accountStorageKey(accountId), updated);
}

// Signed-in badge count: the server's per-account pool (GET /api/secrets
// is scoped by the signed-in Google identity server-side) — count the
// account's own active keys, never the env keys and never the local
// browser pool. Returns null when the fetch fails so the caller keeps
// the previous count instead of flashing 0.
export async function fetchServerAccountKeysCount(provider?: string): Promise<number | null> {
  try {
    const res = await fetch('/api/secrets');
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('application/json')) return null;
    const data: unknown = await res.json().catch(() => null);
    if (typeof data !== 'object' || data === null) return null;
    const keys: unknown = (data as { keys?: unknown }).keys;
    if (!Array.isArray(keys)) return null;
    let count = 0;
    for (const k of keys) {
      if (typeof k !== 'object' || k === null) continue;
      const id = (k as { id?: unknown }).id;
      const isActive = (k as { isActive?: unknown }).isActive;
      const status = (k as { status?: unknown }).status;
      const rowProvider = (k as { provider?: unknown }).provider;
      if (provider && rowProvider !== provider) continue;
      if (typeof id === 'string' && !id.startsWith('env-') && id !== 'env-freellmapi' && isActive !== false && status === 'healthy') count += 1;
    }
    return count;
  } catch {
    return null;
  }
}

// Internal storage-key-parameterised implementations — the get/save/add
// exports above delegate here so the signed-out and per-account paths
// cannot drift apart.
function readKeyList(storageKey: string): KeyConfig[] {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    // localStorage data is untrusted — keep only rows shaped like a
    // key (R2-P2-S27-L8: id+apiKey alone let legacy/corrupt rows with
    // undefined provider/model/name into the chat POST and Keys UI).
    // Provider must be a known catalog id; isActive/rpmLimit default
    // instead of flowing through as undefined.
    const providers = new Set(ALL_PROVIDER_PRESETS.map((preset) => preset.id));
    const out: KeyConfig[] = [];
    for (const row of parsed) {
      if (typeof row !== 'object' || row === null) continue;
      const k = row as Partial<KeyConfig>;
      if (typeof k.id !== 'string' || !k.id) continue;
      if (typeof k.apiKey !== 'string' || !k.apiKey) continue;
      if (typeof k.provider !== 'string' || !providers.has(k.provider)) continue;
      if (typeof k.name !== 'string' || !k.name) continue;
      if (typeof k.model !== 'string' || !k.model) continue;
      const groupNorm = typeof k.group === 'string' ? normalizeClientKeyGroup(k.group) : null;
      // R2-P3-S27-L4: no raw spread — a non-string group/baseUrl (or
      // any unknown field) from corrupt localStorage used to reach
      // React rendering in SecretsModal as an object child. Known
      // optional fields survive only with the right type, below.
      out.push({
        id: k.id,
        apiKey: k.apiKey,
        provider: k.provider,
        name: k.name,
        model: k.model,
        // Legacy FreeLLMAPI rows stay visible/deletable but never
        // ride a turn (localhost router is dead on the site).
        isActive: k.provider === 'freellmapi'
          ? false
          : typeof k.isActive === 'boolean' ? k.isActive : true,
        rpmLimit: typeof k.rpmLimit === 'number' && Number.isFinite(k.rpmLimit) && k.rpmLimit > 0
          ? k.rpmLimit
          : 15,
        ...(typeof k.baseUrl === 'string' && k.baseUrl ? { baseUrl: k.baseUrl } : {}),
        ...(groupNorm?.ok && groupNorm.group ? { group: groupNorm.group } : {}),
        ...(k.status === 'healthy' || k.status === 'cooldown' || k.status === 'error'
          ? { status: k.status }
          : {}),
        ...(typeof k.cooldownRemainingSec === 'number' && Number.isFinite(k.cooldownRemainingSec)
          ? { cooldownRemainingSec: k.cooldownRemainingSec }
          : {}),
        ...(typeof k.requestsThisMinute === 'number' && Number.isFinite(k.requestsThisMinute)
          ? { requestsThisMinute: k.requestsThisMinute }
          : {}),
        ...(typeof k.totalRequests === 'number' && Number.isFinite(k.totalRequests)
          ? { totalRequests: k.totalRequests }
          : {}),
        ...(typeof k.lastError === 'string' || k.lastError === null ? { lastError: k.lastError } : {}),
        ...(typeof k.apiKeyMasked === 'string' ? { apiKeyMasked: k.apiKeyMasked } : {}),
      });
    }
    return out;
  } catch (err) {
    console.error('Failed to parse local API keys:', err instanceof Error ? err.name : 'unknown'); // B23-M1: never log the error object beside stored keys
    return [];
  }
}

// Pure construction of a KeyConfig row (id, defaults, group) with no
// persistence — the single-key form builds the row, then saves the whole
// list through the CHECKED savePoolKeysAndSync path (M1 r2p1-s26) instead
// of the old fire-and-forget addKeyTo. addKeyTo keeps its old behaviour
// (build + persist) for any other caller.
export function buildKeyConfig(keyData: Partial<KeyConfig>): KeyConfig {
  const provider = keyData.provider || 'gemini';
  const preset = getProviderPreset(provider);
  const normGroup = keyData.group ? normalizeClientKeyGroup(keyData.group) : { ok: true as const, group: undefined };
  return {
    id: `key_${String(Date.now())}_${Math.random().toString(36).slice(2, 6)}`,
    provider,
    name: keyData.name || `${provider.toUpperCase()} Free Key`,
    apiKey: (keyData.apiKey || '').trim(),
    model: (keyData.model || preset.models[0]?.id || 'gemini-3.8-flash').trim(),
    baseUrl: keyData.baseUrl?.trim() || preset.defaultBaseUrl,
    isActive: keyData.isActive !== false,
    rpmLimit: keyData.rpmLimit || 15,
    status: 'healthy',
    ...(normGroup.ok && normGroup.group ? { group: normGroup.group } : {}),
  };
}

function addKeyTo(storageKey: string, keyData: Partial<KeyConfig>): KeyConfig {
  const current = readKeyList(storageKey);
  const newKey = buildKeyConfig(keyData);
  current.push(newKey);
  persistKeyList(storageKey, current);
  return newKey;
}

function persistKeyList(storageKey: string, keys: KeyConfig[]): void {
  try {
    localStorage.setItem(storageKey, JSON.stringify(keys));
    fetch('/api/secrets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys }),
    }).catch(() => {});
  } catch (err) {
    console.error('Failed to save local API keys:', err instanceof Error ? err.name : 'unknown');
  }
}

async function persistKeyListAndSync(
  storageKey: string,
  keys: KeyConfig[],
  // Pass3 C13-M2: bulk chunk saves verify sequentially server-side
  // and need a longer window than the 30 s single-save default.
  timeoutMs = 30_000,
): Promise<{ ok: boolean; rejected: SyncRejectedItem[]; error?: string }> {
  try {
    localStorage.setItem(storageKey, JSON.stringify(keys));
  } catch (err: unknown) {
    // Quota exhaustion / blocked storage: report failure in the return
    // value (as this function's type promises) instead of rejecting, so
    // callers such as SecretsModal's bulk-add can clear their busy state.
    return {
      ok: false,
      rejected: [],
      error: err instanceof Error ? err.message : 'Failed to save local API keys.',
    };
  }
  try {
    const res = await fetch('/api/secrets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys }),
      // R2-P3-S26-M1: a hung sync POST wedged the modal's serial
      // mutation queue forever (every control disabled, no cancel).
      signal: AbortSignal.timeout(timeoutMs),
    });
    const ct = res.headers.get('content-type') || '';
    const data: unknown = ct.includes('application/json') ? await res.json().catch(() => null) : null;
    if (!res.ok) {
      const errText =
        typeof data === 'object' && data !== null && typeof (data as { error?: unknown }).error === 'string'
          ? (data as { error: string }).error
          : `Server rejected save (HTTP ${String(res.status)})`;
      return { ok: false, rejected: [], error: errText };
    }
    const rawRej =
      typeof data === 'object' && data !== null && Array.isArray((data as { rejected?: unknown }).rejected)
        ? ((data as { rejected: unknown[] }).rejected)
        : [];
    const rejected: SyncRejectedItem[] = rawRej
      .filter((r): r is Record<string, unknown> => typeof r === 'object' && r !== null)
      .map((r) => ({
        id: typeof r.id === 'string' ? r.id : undefined,
        provider: typeof r.provider === 'string' ? r.provider : undefined,
        name: typeof r.name === 'string' ? r.name : undefined,
        reason: typeof r.reason === 'string' ? r.reason : undefined,
      }));
    return { ok: true, rejected };
  } catch (err: unknown) {
    return {
      ok: false,
      rejected: [],
      error: err instanceof Error ? err.message : 'Network error syncing keys.',
    };
  }
}

export function normalizeClientKeyGroup(value: string): { ok: true; group?: string } | { ok: false; reason: string } {
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, group: undefined };
  if (trimmed.length > 64) return { ok: false, reason: 'Gmail/group নাম সর্বোচ্চ ৬৪ অক্ষরের হতে হবে।' };
  if (!/^[A-Za-z0-9._@-]+$/.test(trimmed)) {
    return { ok: false, reason: 'Gmail/group নামে শুধু অক্ষর, সংখ্যা, ".", "_", "@", "-" ব্যবহার করা যাবে।' };
  }
  return { ok: true, group: trimmed };
}

export function saveLocalKeys(keys: KeyConfig[]): void {
  persistKeyList(STORAGE_KEY, keys);
}

export interface SyncRejectedItem {
  id?: string;
  provider?: string;
  name?: string;
  reason?: string;
}

export async function saveLocalKeysAndSync(
  keys: KeyConfig[],
  timeoutMs?: number,
): Promise<{ ok: boolean; rejected: SyncRejectedItem[]; error?: string }> {
  return persistKeyListAndSync(STORAGE_KEY, keys, timeoutMs);
}

// Self-heal after a server redeploy wiped the server's key stores
// (.secrets.json + data/router-keys.json are ephemeral on Render): if this
// browser still holds keys locally but the server's synced pool is empty,
// re-send the full local list through the same endpoint the save path uses
// (POST /api/secrets — replace semantics, idempotent). Runs once on app
// load; silent — chat just works on first load after a deploy.
// - Only sends keys the user already stored locally; never invents keys.
// - Checks pool-status first: when the server already has synced keys,
//   nothing is sent (no needless re-sends, and keys saved from another
//   browser are never overwritten).
// - Env keys (id starts with 'env-') are server-owned: they are never
//   counted as "synced" and never re-sent (saveSecrets strips them anyway).
// - A non-JSON answer (Render free waking up, HTML page) is retried once
//   after 5 s, matching the key-test retry; any other failure is silent
//   and the next app load retries.
const RESTORE_RETRY_MS = 5000;

export async function restoreServerKeysFromLocal(opts?: { signedIn?: boolean; isSignedIn?: () => boolean }): Promise<boolean> {
  // Google sign-in gate (2026-12-06): while signed in, this restore
  // must NEVER run — it would re-send one browser's local keys into the
  // signed-in account's pool (and, before per-account scoping, into the
  // shared pool). Signed-out behaviour is unchanged: the deploy-wipe
  // self-heal. App also gates the call on the session probe; this
  // early-return is the second lock for any other caller.
  if (opts?.signedIn) return false;
  // R2-P3-S24-M4: live re-probe — sign-in can land during the pool
  // fetch / 5 s retry below; checked again immediately before POST.
  if (opts?.isSignedIn?.()) return false;
  let local: KeyConfig[];
  try {
    local = getLocalKeys().filter((k) => (k.apiKey || '').trim());
  } catch {
    return false;
  }
  if (!local.length) return false;
  const fetchPool = async (): Promise<unknown[] | null> => {
    try {
      const res = await fetch('/api/secrets/pool-status');
      const ct = res.headers.get('content-type') || '';
      if (!ct.includes('application/json')) return null;
      const data: unknown = await res.json().catch(() => null);
      if (typeof data !== 'object' || data === null) return null;
      const pool: unknown = (data as { pool?: unknown }).pool;
      if (!Array.isArray(pool)) return null;
      // Array.isArray narrows unknown to any[] — re-narrow to unknown[]
      // so the return is type-safe.
      return pool as unknown[];
    } catch {
      return null;
    }
  };
  let pool = await fetchPool();
  if (opts?.isSignedIn?.()) return false;
  if (pool === null) {
    await new Promise((r) => setTimeout(r, RESTORE_RETRY_MS));
    if (opts?.isSignedIn?.()) return false;
    pool = await fetchPool();
  }
  if (pool === null) return false;
  // Env keys (id starting 'env-') are server-owned — a pool entry without
  // a string id counts as synced, matching the old String(p?.id || '')
  // behaviour ('' never starts with 'env-').
  const syncedCount = pool.filter((p: unknown) => {
    const id = typeof p === 'object' && p !== null ? (p as { id?: unknown }).id : undefined;
    const idText = typeof id === 'string' ? id : '';
    return !idText.startsWith('env-');
  }).length;
  if (syncedCount > 0) return false;
  if (opts?.isSignedIn?.()) return false;
  try {
    const res = await fetch('/api/secrets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys: local }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export function addLocalKey(keyData: Partial<KeyConfig>): KeyConfig {
  return addKeyTo(STORAGE_KEY, keyData);
}

export function updateLocalKey(id: string, patch: Partial<KeyConfig>): void {
  const current = readKeyList(STORAGE_KEY);
  const updated = current.map(k => k.id === id ? { ...k, ...patch } : k);
  persistKeyList(STORAGE_KEY, updated);
}

export function removeLocalKey(id: string): void {
  const current = readKeyList(STORAGE_KEY);
  const filtered = current.filter(k => k.id !== id);
  persistKeyList(STORAGE_KEY, filtered);
}

export function toggleKeyActive(id: string): void {
  const current = readKeyList(STORAGE_KEY);
  const updated = current.map(k => k.id === id ? { ...k, isActive: !k.isActive } : k);
  persistKeyList(STORAGE_KEY, updated);
}

export function getPreferOnlyCustomKeys(): boolean {
  try {
    return localStorage.getItem(FREE_ONLY_KEY) === 'true';
  } catch {
    return false;
  }
}

export function setPreferOnlyCustomKeys(value: boolean): void {
  try {
    localStorage.setItem(FREE_ONLY_KEY, value ? 'true' : 'false');
  } catch { /* localStorage unavailable — preference is best-effort */ }
}

const STICKY_KEY_STORAGE = 'nexus_last_successful_key_id';

export function getLastSuccessfulKeyId(): string | null {
  try {
    return localStorage.getItem(STICKY_KEY_STORAGE);
  } catch {
    return null;
  }
}

export function setLastSuccessfulKeyId(keyId: string | null): void {
  try {
    if (keyId) {
      localStorage.setItem(STICKY_KEY_STORAGE, keyId);
    } else {
      localStorage.removeItem(STICKY_KEY_STORAGE);
    }
  } catch { /* localStorage unavailable — sticky key is best-effort */ }
}
