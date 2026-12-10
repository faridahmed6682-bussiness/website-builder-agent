import React, { useState, useEffect } from 'react';
import {
  X,
  Key,
  Plus,
  Trash2,
  CheckCircle,
  AlertCircle,
  Loader2,
  RefreshCw,
  ToggleLeft,
  ToggleRight,
  Cpu,
  Sparkles,
  ShieldCheck
} from 'lucide-react';
import { ApiProviderId, KeyConfig } from '../types/secrets';
import { useModalKeyboard } from '../lib/useModalKeyboard';
import { GoogleSignInButton } from './GoogleSignInButton';
import { McpConfigSection } from './McpConfigSection';
import type { GoogleAuthState } from '../lib/useGoogleAuth';
import {
  PROVIDER_CATALOG,
  ModelPreset,
  getProviderPreset,
  getLocalKeys,
  getPreferOnlyCustomKeys,
  setPreferOnlyCustomKeys,
  getLastSuccessfulKeyId,
  setLastSuccessfulKeyId,
  normalizeClientKeyGroup,
  buildKeyConfig,
  saveLocalKeysAndSync,
  getAccountKeys,
  saveAccountKeysAndSync,
  accountIdForUser,
  accountStorageKey,
} from '../lib/secretsManager';

interface SecretsModalProps {
  isOpen: boolean;
  onClose: () => void;
  onKeysUpdated?: () => void;
  /** Part A — "Connect repo" button (Keys → MCP Servers → GitHub):
   * dispatch an explicit repo-work turn carrying structured
   * { repo, issueNumber?, task } params. Absent, the button is not
   * offered (McpConfigSection hides it). */
  onStartRepoWork?: (req: { repo: string; issueNumber?: number; task: string }) => void;
  /** Google sign-in session (user order 2026-12-06 ~00:02): the shared
   * useGoogleAuth state from App. Signed in, this modal edits the
   * account's pool; signed out (or unset), it edits the local browser
   * pool exactly as before. */
  googleAuth?: GoogleAuthState;
  /** R4 S05 L3: focus-return fallback order, per mode. The hook tries
   * these in order and takes the first that resolves to a laid-out
   * element, so the FIRST entry must be a mounted element in the
   * mode Secrets was opened from. Default (fallback image/search
   * mode): the header Settings button, then the phone More button.
   * The coding/general branch passes More-first, because the App
   * header (and its Settings button) is not mounted there. */
  fallbackFocusSelector?: string | string[];
}

// ---- Unknown-JSON narrowing helpers --------------------------------------
// fetch().json() returns `any`; every access below goes through these
// guards so a malformed payload degrades to an empty list / null instead
// of an unsafe value flowing into state and the UI.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  return 'Unknown error';
}

// One server pool entry (GET /api/secrets/pool-status): a key's name + live
// status only — key VALUES are never sent to the client. Shared by the
// pool list and the per-key runtime map.
interface PoolEntry {
  id: string;
  provider: string;
  name: string;
  model: string;
  status: string;
  cooldownRemainingSec: number;
  requestsThisMinute?: number;
  rpmLimit?: number;
  isPinned?: boolean;
  limitKind?: string | null;
  limitLabel?: string | null;
  dailyResetAt?: number | null;
  retryInSec?: number;
  group?: string | null;
}

function asPoolEntry(value: unknown): PoolEntry | null {
  if (!isRecord(value)) return null;
  const id = asString(value.id);
  const provider = asString(value.provider);
  const name = asString(value.name);
  const model = asString(value.model);
  const status = asString(value.status);
  const cooldownRemainingSec = asNumber(value.cooldownRemainingSec);
  if (!id || !provider || !name || !model || !status || cooldownRemainingSec === undefined) return null;
  return {
    id,
    provider,
    name,
    model,
    status,
    cooldownRemainingSec,
    requestsThisMinute: asNumber(value.requestsThisMinute),
    rpmLimit: asNumber(value.rpmLimit),
    isPinned: asBoolean(value.isPinned),
    limitKind: asString(value.limitKind),
    limitLabel: asString(value.limitLabel),
    dailyResetAt: asNumber(value.dailyResetAt),
    retryInSec: asNumber(value.retryInSec),
    group: asString(value.group) ?? null,
  };
}

// POST /api/secrets/test-key answer: only success/valid/message/error are
// read; anything else in the payload is ignored.
interface TestKeyResponse {
  success?: boolean;
  valid?: boolean;
  message?: string;
  error?: string;
}

function asTestKeyResponse(value: unknown): TestKeyResponse | null {
  if (!isRecord(value)) return null;
  return {
    success: asBoolean(value.success),
    valid: asBoolean(value.valid),
    message: asString(value.message),
    error: asString(value.error),
  };
}

function isModelPreset(value: unknown): value is ModelPreset {
  return isRecord(value)
    && typeof value.id === 'string'
    && typeof value.label === 'string'
    && typeof value.badge === 'string';
}

function asModelPresets(value: unknown): ModelPreset[] {
  return Array.isArray(value) ? value.filter(isModelPreset) : [];
}

// Safe JSON parse for panel fetches. The server always answers JSON, but
// Render's free-plan proxy answers with an HTML wake-up/error page while
// the service is asleep — res.json() on that throws a raw SyntaxError
// ("Unexpected token '<', '<!DOCTYPE '... is not valid JSON") which used to
// surface verbatim as the key-test result. A non-JSON response returns null
// instead, so callers can show a friendly Bengali message.
export async function parseJsonSafe(res: Response): Promise<unknown> {
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('application/json')) return null; // HTML error page, e.g. Render waking up
  try {
    const data: unknown = await res.json();
    return data;
  } catch { return null; }
}

// The key was NOT checked when the server never answered JSON — say so, so
// the user does not conclude the key itself is bad.
export const SERVER_WAKING_MESSAGE =
  'সার্ভার এখন জেগে উঠছে — কয়েক সেকেন্ড অপেক্ষা করে আবার Test চাপুন। আপনার কী-তে সমস্যা নয়, সার্ভার থেকে উত্তর আসেনি; কী-টি ঠিক আছে কি না, তা এখনো যাচাই হয়নি।';

// POST /api/secrets/test-key with one automatic retry: a null (non-JSON)
// first answer usually means Render free is waking up, which is one-shot —
// retry once after ~5 s before giving up. Returns { res, data } where data
// is null when the server never answered JSON on either attempt.
async function postTestKey(payload: Record<string, unknown>): Promise<{ res: Response; data: unknown }> {
  const doPost = async () => {
    const res = await fetch('/api/secrets/test-key', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return { res, data: await parseJsonSafe(res) };
  };
  const first = await doPost();
  if (first.data) return first;
  await new Promise((r) => setTimeout(r, 5000));
  return doPost();
}

export const SecretsModal: React.FC<SecretsModalProps> = ({ isOpen, onClose, onKeysUpdated, fallbackFocusSelector, googleAuth, onStartRepoWork }) => {
  // Google sign-in pool routing (2026-12-06): signed in, every read and
  // write below goes through the SIGNED-IN ACCOUNT's pool
  // (per-account localStorage mirror + POST /api/secrets, which the
  // server scopes by the verified Google identity); signed out, the
  // local browser pool is the pool, exactly as before. The account list
  // is NEVER auto-merged with the local list — the first sign-in offers
  // a one-time import (see the banner below), nothing more.
  const signedIn = !!googleAuth?.user;
  const accountId = accountIdForUser(googleAuth?.user);
  const readPoolKeys = (): KeyConfig[] => (signedIn && accountId ? getAccountKeys(accountId) : getLocalKeys());
  const poolStorageKey = (): string => (signedIn && accountId ? accountStorageKey(accountId) : 'nexus_api_keys_pool');
  // M1 (r2p1-s26): single-key mutations NO LONGER go through the
  // fire-and-forget add/update/remove/toggle helpers (persistKeyList
  // swallows the POST failure, so the pool on screen could silently
  // diverge from the pool builds use). Every mutation below builds the
  // next list and saves it through the CHECKED savePoolKeysAndSync,
  // reverting localStorage + surfacing the failure when the sync fails
  // — the same revert-and-report handling the bulk flow already had.
  const savePoolKeysAndSync = (keys: KeyConfig[]) => (signedIn && accountId
    ? saveAccountKeysAndSync(accountId, keys)
    : saveLocalKeysAndSync(keys));
  // One-time import offer: this browser's local pool into the account
  // pool. Shown only while signed in, the account pool is empty and the
  // local pool is not — and only when the user taps it. Copy, never
  // move: the local list stays so signing out still shows it.
  const [importDismissed, setImportDismissed] = useState(false);
  const [importDone, setImportDone] = useState(false);
  const [keys, setKeys] = useState<KeyConfig[]>([]);
  const localPoolCount = getLocalKeys().filter((k) => (k.apiKey || '').trim()).length;
  const showImportOffer = signedIn && !!accountId && !importDismissed && !importDone
    && keys.length === 0 && localPoolCount > 0;
  const handleImportLocalPool = async () => {
    if (!accountId) return;
    const local = getLocalKeys().filter((k) => (k.apiKey || '').trim());
    const seen = new Set<string>();
    const toImport = local.filter((k) => {
      if (seen.has(k.apiKey)) return false;
      seen.add(k.apiKey);
      return true;
    });
    const sync = await saveAccountKeysAndSync(accountId, toImport);
    if (!sync.ok) {
      // Keep the offer visible — the import did not land.
      return;
    }
    setImportDone(true);
    loadKeys();
    onKeysUpdated?.();
  };
  const [newKeyName, setNewKeyName] = useState('');
  const [newApiKey, setNewApiKey] = useState('');
  const [newProvider, setNewProvider] = useState<ApiProviderId>('gemini');
  const [newModel, setNewModel] = useState('gemini-3.8-flash');
  const [useCustomModelInput, setUseCustomModelInput] = useState(false);
  const [customModelId, setCustomModelId] = useState('');
  const [newBaseUrl, setNewBaseUrl] = useState('https://models.inference.ai.azure.com');
  const [liveModelsByProvider, setLiveModelsByProvider] = useState<Record<string, ModelPreset[] | undefined>>({});
  const [isFetchingModels, setIsFetchingModels] = useState(false);
  // R3 N7: a failed "Refresh Live Models" fetch must say so — the
  // curated preset list stays, but the user must know it is the saved
  // list, not a fresh live one.
  const [liveModelsError, setLiveModelsError] = useState<string | null>(null);
  // L2 (r2p1-s26): testing is tracked PER KEY id — the old single
  // `isTesting` string let two keys' Test buttons race, so the first
  // test to settle re-enabled the still-running one and overwrote the
  // other test's result. Each id is cleared only by its own finally.
  const [testingIds, setTestingIds] = useState<Set<string>>(new Set());
  const markTesting = (id: string) => {
    setTestingIds((prev) => { const next = new Set(prev); next.add(id); return next; });
  };
  const clearTesting = (id: string) => {
    setTestingIds((prev) => { const next = new Set(prev); next.delete(id); return next; });
  };
  // M1 (r2p1-s26): a single-key save whose server sync failed — shown
  // instead of pretending the change landed.
  const [syncError, setSyncError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<{ id: string; success: boolean; message: string } | null>(null);
  const [preferOnlyFreeKeys, setPreferOnlyFreeKeys] = useState(false);
  const [stickyKeyId, setStickyKeyId] = useState<string | null>(null);
  const [poolRuntimeMap, setPoolRuntimeMap] = useState<Record<string, PoolEntry | undefined>>({});
  // Server-side env key pool (FreeLLMAPI + GEMINI_API_KEYS): names + live
  // status only — key VALUES are never sent to the client or shown here.
  const [poolList, setPoolList] = useState<PoolEntry[]>([]);

  // ---- Bulk key entry: paste many keys at once, one per line -------------
  // Provider is auto-detected from the key prefix; unrecognized lines are
  // reported and never stored. Keys are saved through the SAME local path as
  // the single-key form (addLocalKey) — this panel's pool is local browser
  // storage (synced to the server by saveLocalKeys), NOT the server router
  // pool. Each bulk key gets its own provider's default model (the first
  // model of that provider's preset — the same model a provider switch
  // would pick): the server passes a key's model through verbatim, so a
  // cross-provider model (e.g. a Groq key saved with a Gemini model) would
  // fail. Key VALUES are never shown back — results show only provider + a
  // 4-char hint.
  const [bulkGroup, setBulkGroup] = useState('');
  const [bulkError, setBulkError] = useState<string | null>(null);
  const [bulkText, setBulkText] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  type BulkResult = { provider: string; hint: string; status: 'added' | 'exists' | 'failed' | 'unrecognized'; message?: string };
  const [bulkResults, setBulkResults] = useState<BulkResult[]>([]);

  const detectProvider = (line: string): 'gemini' | 'groq' | 'openrouter' | null => {
    if (line.startsWith('AIza') || line.startsWith('AQ.')) return 'gemini';
    if (line.startsWith('gsk_')) return 'groq';
    if (line.startsWith('sk-or-v1-')) return 'openrouter';
    return null;
  };

  const handleAddBulkKeys = async () => {
    const lines = bulkText.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length || bulkBusy) return;
    const normGroup = normalizeClientKeyGroup(bulkGroup);
    if (!normGroup.ok) {
      setBulkError(normGroup.reason);
      return;
    }
    setBulkError(null);
    setBulkBusy(true);
    setBulkResults([]);

    const existing = readPoolKeys();
    const seen = new Set(existing.map((k) => k.apiKey));
    const results: BulkResult[] = [];
    const pendingEntries: Array<{ resultIdx: number; entry: KeyConfig }> = [];
    let testKeyForbidden = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const provider = detectProvider(line);
      const hint = `${line.slice(0, 4)}…`;
      if (!provider) {
        results.push({ provider: 'অচেনা', hint, status: 'unrecognized', message: 'প্রোভাইডার চেনা যায়নি — AIza / AQ. / gsk_ / sk-or-v1- দিয়ে শুরু হতে হবে।' });
        continue;
      }
      if (seen.has(line)) {
        results.push({ provider, hint, status: 'exists', message: 'এই key আগেই পুলে আছে।' });
        continue;
      }
      seen.add(line);
      const model = getProviderPreset(provider).models[0]?.id || 'gemini-3.8-flash';

      // Verify sequentially before adding when caller can call test-key;
      // non-owner pairings (403) fall back to server-side verifyNewSecretsKeys.
      if (!testKeyForbidden) {
        try {
          const { res, data } = await postTestKey({
            provider,
            apiKey: line,
            model,
            draft: true,
          });
          if (res.status === 403) {
            testKeyForbidden = true;
          } else if (!data) {
            results.push({ provider, hint, status: 'failed', message: SERVER_WAKING_MESSAGE });
            continue;
          } else {
            const body = asTestKeyResponse(data);
            const ok = Boolean(res.ok && (body?.success || body?.valid));
            if (!ok) {
              results.push({ provider, hint, status: 'failed', message: body?.message || body?.error || 'Key যাচাই ব্যর্থ হয়েছে' });
              continue;
            }
          }
        } catch (err: unknown) {
          const message = errorMessage(err);
          results.push({ provider, hint, status: 'failed', message: /Unexpected token|is not valid JSON/i.test(message) ? SERVER_WAKING_MESSAGE : message });
          continue;
        }
      }

      const uniqueName = `${provider.toUpperCase()} (${model.split('/').pop() ?? model}) #${String(i + 1)}`;
      const entry: KeyConfig = {
        id: `key_${String(Date.now())}_${String(i)}_${Math.random().toString(36).slice(2, 6)}`,
        provider,
        name: uniqueName,
        apiKey: line,
        model,
        isActive: true,
        rpmLimit: provider === 'gemini' || provider === 'groq' ? 15 : 20,
        status: 'healthy',
        ...(normGroup.group ? { group: normGroup.group } : {}),
      };
      const resultIdx = results.push({ provider, hint, status: 'added' }) - 1;
      pendingEntries.push({ resultIdx, entry });
    }

    if (pendingEntries.length > 0) {
      const sync = await savePoolKeysAndSync([...existing, ...pendingEntries.map((p) => p.entry)]);
      if (!sync.ok) {
        // Best-effort rollback, never allowed to throw (R2-P1-S27-M1):
        // when the sync failed on quota/blocked storage the lib write
        // already threw, so this write throws the same
        // QuotaExceededError — and the stored value is still `existing`
        // anyway (setItem is atomic). An unguarded throw here skipped
        // setBulkResults/setBulkBusy(false) and stranded the modal on
        // its spinner with no result.
        try {
          localStorage.setItem(poolStorageKey(), JSON.stringify(existing));
        } catch {
          // Quota/blocked storage — nothing stored changed, so there is
          // nothing to roll back; the failure is reported via results.
        }
        for (const p of pendingEntries) {
          results[p.resultIdx] = { ...results[p.resultIdx], status: 'failed', message: sync.error || 'সার্ভারে সেভ করা যায়নি' };
        }
      } else if (sync.rejected.length > 0) {
        const rejectedMap = new Map<string, string>();
        for (const r of sync.rejected) {
          if (r.name) rejectedMap.set(r.name, r.reason || 'Key যাচাই ব্যর্থ হয়েছে');
        }
        const keptEntries: KeyConfig[] = [];
        for (const p of pendingEntries) {
          const rejReason = rejectedMap.get(p.entry.name);
          if (rejReason) {
            results[p.resultIdx] = { ...results[p.resultIdx], status: 'failed', message: rejReason };
          } else {
            keptEntries.push(p.entry);
          }
        }
        localStorage.setItem(poolStorageKey(), JSON.stringify([...existing, ...keptEntries]));
      }
    }

    setBulkResults(results);
    setBulkText('');
    setBulkBusy(false);
    loadKeys();
    onKeysUpdated?.();
  };

  const loadKeys = () => {
    // Signed in: the account pool. Signed out: the local browser pool.
    // The pool-status fetch below is server-scoped by the same identity,
    // so the Server pool section shows the account's server keys too.
    const local = readPoolKeys();
    setKeys(local);
    setPreferOnlyFreeKeys(getPreferOnlyCustomKeys());
    setStickyKeyId(getLastSuccessfulKeyId());
    fetch('/api/secrets/pool-status')
      .then(r => parseJsonSafe(r))
      .then(data => {
        if (!data) return; // HTML wake-up page — keep previous pool state
        if (!isRecord(data)) return;
        const lastId = asString(data.lastSuccessfulKeyId);
        if (lastId) {
          setStickyKeyId(lastId);
          setLastSuccessfulKeyId(lastId);
        }
        if (Array.isArray(data.pool)) {
          const entries: PoolEntry[] = [];
          for (const item of data.pool) {
            const entry = asPoolEntry(item);
            if (entry) entries.push(entry);
          }
          const map: Record<string, PoolEntry> = {};
          for (const entry of entries) {
            map[entry.id] = entry;
          }
          setPoolRuntimeMap(map);
          setPoolList(entries);
        }
      })
      .catch(() => {});
  };

  useEffect(() => {
    if (isOpen) {
      loadKeys();
      setTestResult(null);
      setSyncError(null);
      setImportDismissed(false);
      setImportDone(false);
    }
    // loadKeys is re-created every render; the modal reloads on open and
    // on sign-in/out while open (googleAuth.user below), not on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, googleAuth?.user]);

  // R3 S05 F2: Escape-to-close + focus trap + focus into the dialog on
  // open + focus return on close, like the other seven dialogs.
  // R3 S05 F3: two open paths, so two fallbacks, tried in order — the
  // header Settings button when chained open from inside Settings
  // (that row button unmounts with Settings in the same commit), else
  // the phone More button when opened from the CoderView key-pool
  // button, which lives inside the More menu below sm.
  // R4 S05 L3: the order is per-mode (see the prop comment) — the
  // Settings button is only mounted in the fallback image/search
  // branch, so in coding/general mode it must NOT be first: the hook
  // would waste its first lookup on an element that can never resolve
  // there. The caller passes the order for its branch; the default
  // below is the fallback-branch order.
  const { dialogRef } = useModalKeyboard(isOpen, onClose, {
    fallbackFocusSelector: fallbackFocusSelector ?? [
      '[aria-label="Settings (সেটিংস: এপিআই সিক্রেটস ও গিটহাব)"]',
      '[aria-label="More actions"]',
    ],
  });

  if (!isOpen) return null;

  const activePreset = getProviderPreset(newProvider);
  const availableModels: ModelPreset[] = liveModelsByProvider[newProvider] || activePreset.models;

  const handleProviderChange = (prov: ApiProviderId) => {
    setNewProvider(prov);
    const preset = getProviderPreset(prov);
    const list = liveModelsByProvider[prov] || preset.models;
    setNewModel(list[0]?.id || '');
    setUseCustomModelInput(false);
    setCustomModelId('');
    if (preset.defaultBaseUrl) {
      setNewBaseUrl(preset.defaultBaseUrl);
    }
  };

  const handleFetchLiveModels = async (prov: ApiProviderId = newProvider, keyForAuth?: string, baseUrlForAuth?: string) => {
    setIsFetchingModels(true);
    setLiveModelsError(null);
    try {
      const res = await fetch('/api/secrets/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: prov,
          apiKey: keyForAuth || newApiKey.trim() || undefined,
          baseUrl: baseUrlForAuth || (prov === 'custom' || prov === 'freellmapi' ? newBaseUrl.trim() : undefined),
        }),
      });
      const data = await parseJsonSafe(res);
      if (res.ok && isRecord(data)) {
        const models = asModelPresets(data.models);
        if (models.length > 0) {
          setLiveModelsByProvider(prev => ({ ...prev, [prov]: models }));
          if (!useCustomModelInput && prov === newProvider) {
            setNewModel(models[0].id);
          }
        }
      } else {
        // R3 N7: a non-OK response is a failed refresh too — keep the
        // curated preset list, but say so instead of silently showing it.
        setLiveModelsError('Could not reach the provider — showing the saved list');
      }
    } catch {
      // R3 N7: keep the curated preset list if the fetch fails, but
      // surface the failure — the list on screen is stale, not live.
      setLiveModelsError('Could not reach the provider — showing the saved list');
    } finally {
      setIsFetchingModels(false);
    }
  };

  // M1 (r2p1-s26): save a mutated pool through the CHECKED sync path.
  // On failure the local list is reverted to `prev` (the sync already
  // wrote `next` to localStorage before the POST) and the failure is
  // surfaced, so a key never shows as saved while the server never got
  // it — and a deleted/deactivated key never keeps being used by
  // builds. `rejectName` (single-add only): the server may accept the
  // save but reject this one key — that is a failure too.
  const applyPoolChange = async (next: KeyConfig[], prev: KeyConfig[], rejectName?: string): Promise<boolean> => {
    const sync = await savePoolKeysAndSync(next);
    const rejection = rejectName ? sync.rejected.find((r) => r.name === rejectName) : undefined;
    if (!sync.ok || rejection) {
      localStorage.setItem(poolStorageKey(), JSON.stringify(prev));
      setSyncError(rejection?.reason || sync.error || 'সার্ভারে সেভ করা যায়নি — আবার চেষ্টা করুন।');
      loadKeys();
      return false;
    }
    setSyncError(null);
    loadKeys();
    onKeysUpdated?.();
    return true;
  };

  const handleAddKey = async () => {
    if (!newApiKey.trim()) return;
    const chosenModel = useCustomModelInput ? customModelId.trim() : newModel;
    if (!chosenModel) return;
    const trimmedKey = newApiKey.trim();
    const existing = readPoolKeys();
    // L1 (r2p1-s26): the bulk form dedupes — the single form did not,
    // so the same key could be added twice and waste rotation slots.
    if (existing.some((k) => k.apiKey === trimmedKey)) {
      setSyncError('এই key আগেই পুলে আছে।');
      return;
    }
    const entry = buildKeyConfig({
      name: newKeyName.trim() || `${newProvider.toUpperCase()} (${chosenModel.split('/').pop() ?? chosenModel})`,
      apiKey: trimmedKey,
      provider: newProvider,
      model: chosenModel,
      baseUrl: newProvider === 'custom' || newProvider === 'freellmapi' ? newBaseUrl.trim() : undefined,
      isActive: true,
      rpmLimit: newProvider === 'gemini' || newProvider === 'groq' ? 15 : 20,
    });
    const ok = await applyPoolChange([...existing, entry], existing, entry.name);
    if (!ok) return;
    setNewKeyName('');
    setNewApiKey('');
    setCustomModelId('');
    setUseCustomModelInput(false);
  };

  const handleUpdateKeyModel = async (id: string, model: string) => {
    const prev = readPoolKeys();
    await applyPoolChange(prev.map((k) => (k.id === id ? { ...k, model } : k)), prev);
  };

  const handleDeleteKey = async (id: string) => {
    // C-LOW-17: confirm before a destructive delete — a key delete is
    // irreversible and one stray tap used to wipe it silently.
    if (!window.confirm('Delete this API key? This cannot be undone.')) return;
    const prev = readPoolKeys();
    await applyPoolChange(prev.filter((k) => k.id !== id), prev);
  };

  const handleToggleKey = async (id: string) => {
    const prev = readPoolKeys();
    await applyPoolChange(prev.map((k) => (k.id === id ? { ...k, isActive: !k.isActive } : k)), prev);
  };

  const handleTogglePreferOnlyFree = () => {
    const next = !preferOnlyFreeKeys;
    setPreferOnlyCustomKeys(next);
    setPreferOnlyFreeKeys(next);
  };

  const handleTestDraftKey = async () => {
    if (!newApiKey.trim() || testingIds.has('__draft__')) return;
    const chosenModel = (useCustomModelInput ? customModelId.trim() : newModel) || availableModels[0]?.id;
    markTesting('__draft__');
    setTestResult(null);
    try {
      const { res, data } = await postTestKey({
        provider: newProvider,
        apiKey: newApiKey.trim(),
        model: chosenModel,
        baseUrl: newProvider === 'custom' || newProvider === 'freellmapi' ? newBaseUrl.trim() : undefined,
      });
      if (!data) {
        setTestResult({ id: '__draft__', success: false, message: SERVER_WAKING_MESSAGE });
        return;
      }
      const body = asTestKeyResponse(data);
      const ok = Boolean(res.ok && (body?.success || body?.valid));
      setTestResult({
        id: '__draft__',
        success: ok,
        message: ok
          ? (body?.message || `Valid (${chosenModel})!`)
          : (body?.message || body?.error || 'Failed to authenticate key'),
      });
    } catch (err: unknown) {
      const message = errorMessage(err);
      setTestResult({ id: '__draft__', success: false, message: /Unexpected token|is not valid JSON/i.test(message) ? SERVER_WAKING_MESSAGE : message });
    } finally {
      clearTesting('__draft__');
    }
  };

  const handleTestKey = async (k: KeyConfig) => {
    if (testingIds.has(k.id)) return;
    markTesting(k.id);
    setTestResult(null);
    try {
      const { res, data } = await postTestKey({
        provider: k.provider,
        apiKey: k.apiKey,
        model: k.model,
        baseUrl: k.baseUrl,
      });
      if (!data) {
        setTestResult({ id: k.id, success: false, message: SERVER_WAKING_MESSAGE });
        return;
      }
      const body = asTestKeyResponse(data);
      const ok = Boolean(res.ok && (body?.success || body?.valid));
      setTestResult({
        id: k.id,
        success: ok,
        message: ok
          ? (body?.message || `Valid (${k.model})!`)
          : (body?.message || body?.error || 'Failed to authenticate key'),
      });
    } catch (err: unknown) {
      const message = errorMessage(err);
      setTestResult({ id: k.id, success: false, message: /Unexpected token|is not valid JSON/i.test(message) ? SERVER_WAKING_MESSAGE : message });
    } finally {
      clearTesting(k.id);
    }
  };

  return (
    <div className="fixed inset-0 z-[110] flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm animate-fade-in" onClick={onClose}>
      <div ref={dialogRef} role="dialog" aria-modal="true" tabIndex={-1} onClick={(e) => { e.stopPropagation(); }} className="w-full max-w-2xl bg-[#0b1329] border border-slate-800 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-sky-500/20 text-sky-400 border border-sky-500/30 flex items-center justify-center">
              <Key className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-white">Free API Keys & Model Selection Pool</h3>
              <p className="text-[11px] text-slate-400">
                Gemini Free, OpenRouter (:free), Groq, Cerebras, Mistral বা Custom Free API যুক্ত করে মডেল বেছে নিন
              </p>
            </div>
          </div>
          <button
            data-modal-autofocus
            onClick={onClose}
            aria-label="Close API keys"
            className="w-8 h-8 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 flex items-center justify-center transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Content */}
        <div className="p-5 overflow-y-auto space-y-4 text-xs">
          {/* Signed-in account line (Google sign-in, 2026-12-06): who this
              pool belongs to. Signed out, the same row is the sign-in
              prompt — the pool below is the local browser pool then. */}
          {googleAuth && (
            <div className="flex items-center justify-between gap-2 px-1">
              <GoogleSignInButton auth={googleAuth} variant="inline" />
              {signedIn && (
                <span className="text-[10px] text-slate-500 flex-shrink-0">আপনার অ্যাকাউন্টের key pool</span>
              )}
              {!signedIn && (
                <span className="text-[10px] text-slate-500 flex-shrink-0">সাইন ইন করলে আপনার key pool দেখাবে</span>
              )}
            </div>
          )}

          {/* First sign-in import offer (2026-12-06): this browser's local
              pool into the account pool — offered, NEVER auto-merged. The
              local list is copied, not moved, so signing out still shows it. */}
          {showImportOffer && (
            <div className="p-3 bg-indigo-500/10 border border-indigo-500/30 rounded-xl space-y-2">
              <p className="text-[11px] text-indigo-200 leading-relaxed">
                এই ব্রাউজারে {localPoolCount}টি key আছে — আপনার Google অ্যাকাউন্টে ({googleAuth?.user?.email || 'signed-in account'}) নিতে চান?
              </p>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleImportLocalPool()}
                  className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg font-semibold cursor-pointer"
                >
                  অ্যাকাউন্টে নিন
                </button>
                <button
                  type="button"
                  onClick={() => { setImportDismissed(true); }}
                  className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg font-semibold cursor-pointer"
                >
                  পরে
                </button>
              </div>
            </div>
          )}

          {/* Add Key + Model Selection Form */}
          <div className="p-4 bg-slate-900/90 border border-slate-800 rounded-xl space-y-3">
            <div className="flex items-center justify-between">
              <h4 className="font-bold text-white text-[11px] uppercase tracking-wider flex items-center gap-1.5">
                <Plus className="w-3.5 h-3.5 text-indigo-400" />
                <span>নতুন ফ্রি API কী ও মডেল যুক্ত করুন</span>
              </h4>
              <span className="text-[10px] px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/25">
                Auto-Rotation Enabled
              </span>
            </div>

            {/* Provider & Label */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label className="text-[10px] text-slate-400 mb-1 block">Free API Provider:</label>
                <select
                  value={newProvider}
                  onChange={(e) => { handleProviderChange(e.target.value as ApiProviderId); }}
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-2 text-white text-xs focus:outline-none focus:border-indigo-500"
                >
                  {PROVIDER_CATALOG.map((p) => (
                    <option key={p.id} value={p.id}>{p.label}</option>
                  ))}
                </select>
              </div>

              <div>
                <label className="text-[10px] text-slate-400 mb-1 block">Key Label (ঐচ্ছিক):</label>
                <input
                  type="text"
                  value={newKeyName}
                  onChange={(e) => { setNewKeyName(e.target.value); }}
                  placeholder={`e.g. My ${newProvider.toUpperCase()} Free Key`}
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-2 text-white text-xs focus:outline-none focus:border-indigo-500"
                />
              </div>
            </div>

            <div className="text-[11px] text-indigo-300/90 bg-indigo-500/10 border border-indigo-500/20 rounded-lg px-3 py-1.5 flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 flex-shrink-0 text-indigo-400" />
              <span>{activePreset.freeTierNote}</span>
            </div>

            {/* Model Selection */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label className="text-[10px] text-slate-400 flex items-center gap-1">
                  <Cpu className="w-3 h-3 text-sky-400" />
                  <span>Select Free Model for this Key:</span>
                </label>
                <div className="flex items-center gap-2">
                  {/* R3 N6: py-1.5 — text-[10px] with no padding was a
                      ~15px target; 15 + 12 = 27px. */}
                  <button
                    type="button"
                    onClick={() => void handleFetchLiveModels(newProvider)}
                    disabled={isFetchingModels}
                    className="text-[10px] text-sky-400 hover:text-sky-300 flex items-center gap-1 cursor-pointer py-1.5 px-1"
                    title="Fetch live models from provider API"
                  >
                    <RefreshCw className={`w-3 h-3 ${isFetchingModels ? 'animate-spin' : ''}`} />
                    <span>{isFetchingModels ? 'Fetching...' : 'Refresh Live Models'}</span>
                  </button>
                  {/* R3 N6: same unpadded ~15px text control, same fix. */}
                  <button
                    type="button"
                    onClick={() => { setUseCustomModelInput(!useCustomModelInput); }}
                    className="text-[10px] text-indigo-400 hover:text-indigo-300 underline cursor-pointer py-1.5 px-1"
                  >
                    {useCustomModelInput ? 'Preset List' : 'Custom Model ID'}
                  </button>
                </div>
              </div>

              {/* R3 N7: the refresh failed — the select below still shows
                  the saved (curated) list, and this line says so. */}
              {liveModelsError && (
                <p className="text-[10px] text-rose-400">{liveModelsError}</p>
              )}

              {useCustomModelInput ? (
                <input
                  type="text"
                  value={customModelId}
                  onChange={(e) => { setCustomModelId(e.target.value); }}
                  placeholder="Enter exact model slug (e.g. google/gemma-4-31b-it:free)"
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-2 text-white font-mono text-xs focus:outline-none focus:border-indigo-500"
                />
              ) : (
                <select
                  value={newModel}
                  onChange={(e) => { setNewModel(e.target.value); }}
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-2 text-white font-mono text-xs focus:outline-none focus:border-indigo-500"
                >
                  {availableModels.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label} — [{m.badge}] ({m.id})
                    </option>
                  ))}
                </select>
              )}
            </div>

            {/* Base URL for custom provider */}
            {(newProvider === 'custom' || newProvider === 'freellmapi') && (
              <div>
                <label className="text-[10px] text-slate-400 mb-1 block">OpenAI-Compatible Base URL:</label>
                <input
                  type="text"
                  value={newBaseUrl}
                  onChange={(e) => { setNewBaseUrl(e.target.value); }}
                  placeholder="https://models.inference.ai.azure.com"
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-2 text-white font-mono text-xs focus:outline-none focus:border-indigo-500"
                />
              </div>
            )}

            {/* API Key Input */}
            <div>
              <label className="text-[10px] text-slate-400 mb-1 block">API Key:</label>
              <input
                type="password"
                value={newApiKey}
                onChange={(e) => { setNewApiKey(e.target.value); }}
                placeholder={activePreset.keyPlaceholder}
                className="w-full bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-2 text-white font-mono text-xs focus:outline-none focus:border-indigo-500"
              />
            </div>

            {testResult?.id === '__draft__' && (
              <div
                className={`p-2 rounded-lg border text-[11px] flex items-center gap-1.5 ${
                  testResult.success
                    ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                    : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
                }`}
              >
                {testResult.success ? <CheckCircle className="w-3.5 h-3.5 flex-shrink-0" /> : <AlertCircle className="w-3.5 h-3.5 flex-shrink-0" />}
                <span className="break-all">{testResult.message}</span>
              </div>
            )}

            {syncError && (
              <div className="p-2 rounded-lg border border-rose-500/30 bg-rose-500/10 text-rose-300 text-[11px] flex items-center gap-1.5">
                <AlertCircle className="w-3.5 h-3.5 flex-shrink-0" />
                <span>{syncError}</span>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => void handleTestDraftKey()}
                disabled={!newApiKey.trim() || testingIds.has('__draft__')}
                className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-200 border border-slate-700 rounded-lg font-semibold flex items-center gap-1.5 cursor-pointer"
              >
                {testingIds.has('__draft__') ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />}
                <span>Test Key & Model</span>
              </button>
              <button
                type="button"
                onClick={() => void handleAddKey()}
                disabled={!newApiKey.trim() || (useCustomModelInput && !customModelId.trim())}
                className="px-4 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-lg font-semibold flex items-center gap-1.5 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Save Key to Pool</span>
              </button>
            </div>
          </div>

          {/* Bulk entry — paste all keys at once, one per line */}
          <div className="p-4 bg-slate-900/90 border border-slate-800 rounded-xl space-y-2">
            <p className="font-bold text-white text-[11px] uppercase tracking-wider flex items-center gap-1.5">
              <Plus className="w-3.5 h-3.5 text-indigo-400" />
              <span>একসাথে অনেক key বসান (বাল্ক)</span>
            </p>
            <p className="text-[11px] text-slate-500 leading-relaxed">
              একটি Gmail নাম দিয়ে ওই Gmail-এর সব key (১০–১৫টি) একসাথে পেস্ট করুন — এক লাইনে একটা key। Gemini (AIza… / AQ.…), Groq (gsk_…) ও OpenRouter (sk-or-v1-…) নিজে থেকেই চেনা হবে এবং সেভের আগে যাচাই হবে। Key-র মান কোথাও দেখানো হয় না।
            </p>
            <div>
              <label className="text-[10px] text-slate-400 mb-1 block">Gmail / Group নাম (ঐচ্ছিক — রোটেশন সব Gmail-এর মধ্যে ভাগ করে চলবে):</label>
              <input
                type="text"
                value={bulkGroup}
                onChange={(e) => { setBulkGroup(e.target.value); setBulkError(null); }}
                placeholder="e.g. account1@gmail.com বা gmail-1"
                className="w-full bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-1.5 text-white text-xs placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
              />
              {bulkError && <p className="text-[10px] text-rose-400 mt-1">{bulkError}</p>}
            </div>
            <textarea
              value={bulkText}
              onChange={(e) => { setBulkText(e.target.value); }}
              placeholder={'AIza… / AQ.…\ngsk_…\nsk-or-v1-…'}
              rows={4}
              className="w-full bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-2 text-white placeholder:text-slate-500 focus:outline-none font-mono text-xs resize-y"
            />
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleAddBulkKeys()}
                disabled={!bulkText.trim() || bulkBusy}
                className="px-4 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-lg font-semibold flex items-center gap-1.5 cursor-pointer"
              >
                {bulkBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />} সবগুলো যোগ করুন
              </button>
              {bulkResults.length > 0 && (
                <span className="text-[11px] text-slate-400">
                  {bulkResults.filter((r) => r.status === 'added').length}টি যুক্ত হয়েছে · {bulkResults.filter((r) => r.status === 'exists').length}টি আগে থেকেই ছিল · {bulkResults.filter((r) => r.status === 'failed' || r.status === 'unrecognized').length}টি ব্যর্থ
                </span>
              )}
            </div>
            {bulkResults.length > 0 && (
              <div className="space-y-1.5">
                {bulkResults.map((r, i) => (
                  <div key={i} className="flex items-center gap-2 bg-slate-800 border border-slate-700 rounded-lg px-3 py-2 text-xs">
                    <span className={`w-2 h-2 rounded-full shrink-0 ${r.status === 'added' ? 'bg-emerald-400' : r.status === 'exists' ? 'bg-amber-400' : 'bg-rose-400'}`} />
                    <span className="text-white font-medium">{r.provider}</span>
                    <span className="text-slate-500 font-mono">{r.hint}</span>
                    <span className={r.status === 'added' ? 'text-emerald-300' : r.status === 'exists' ? 'text-amber-300' : 'text-rose-300'}>
                      {r.status === 'added' ? 'যুক্ত হয়েছে' : r.status === 'exists' ? 'আগে থেকেই আছে' : r.status === 'unrecognized' ? 'চেনা যায়নি' : 'ব্যর্থ'}
                    </span>
                    {r.message && <span className="text-slate-400 truncate">{r.message}</span>}
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Server key pool (env vars) — names + live status only, never values.
              GEMINI_API_KEYS: one key per Google Cloud project; quotas are per
              project, so keys from different projects each carry their own
              Hydrogen quota. Limits shown here are OBSERVED (from 429s), never
              assumed numbers. */}
          {poolList.length > 0 && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="font-bold text-slate-300 text-[11px] uppercase tracking-wider">
                  Server pool (env) — {poolList.filter(p => p.status === 'healthy').length} live / {poolList.length} keys
                </h4>
                <span className="text-[10px] text-slate-500">values never shown • limits observed, not assumed</span>
              </div>
              <div className="space-y-1.5">
                {poolList.map((p) => (
                  <div key={p.id} className="flex items-center justify-between gap-2 px-3 py-2 bg-slate-900/60 border border-slate-800 rounded-lg">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className={`w-2 h-2 rounded-full shrink-0 ${p.status === 'healthy' ? 'bg-emerald-400' : p.limitKind === 'rpd' ? 'bg-rose-400' : 'bg-amber-400'}`} />
                      <span className="text-xs font-semibold text-slate-200 truncate">{p.name}</span>
                      <span className="px-1.5 py-0.5 rounded text-[9px] font-mono uppercase bg-indigo-500/15 text-indigo-300 border border-indigo-500/25">{p.provider}</span>
                      {p.group && (
                        <span className="px-1.5 py-0.5 rounded text-[9px] bg-sky-500/15 text-sky-300 border border-sky-500/25 truncate max-w-[140px]" title={p.group}>{p.group}</span>
                      )}
                      <span className="text-[10px] font-mono text-slate-500 truncate">{p.model}</span>
                    </div>
                    {p.limitLabel ? (
                      <span className={`px-1.5 py-0.5 rounded text-[9px] font-mono border shrink-0 ${p.limitKind === 'rpd' ? 'bg-rose-500/15 text-rose-300 border-rose-500/30' : 'bg-amber-500/15 text-amber-300 border-amber-500/30'}`}>
                        {p.limitLabel}
                      </span>
                    ) : (
                      <span className="px-1.5 py-0.5 rounded text-[9px] font-mono bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 shrink-0">live</span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Key Pool List */}
          <div className="space-y-2.5">
            {syncError && (
              <div className="p-2 rounded-lg border border-rose-500/30 bg-rose-500/10 text-rose-300 text-[11px] flex items-center gap-1.5">
                <AlertCircle className="w-3.5 h-3.5 flex-shrink-0" />
                <span>{syncError}</span>
              </div>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="font-bold text-slate-300 text-[11px] uppercase tracking-wider">
                Active Free Keys Pool ({keys.filter(k => k.isActive).length}/{keys.length})
              </h4>

              <button
                type="button"
                onClick={handleTogglePreferOnlyFree}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border flex items-center gap-1.5 cursor-pointer transition-colors ${
                  preferOnlyFreeKeys
                    ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                    : 'bg-slate-900 border-slate-700 text-slate-400 hover:text-slate-200'
                }`}
                title="When enabled, Nexus strictly runs only using your added API keys and never falls back to built-in server quota."
              >
                {preferOnlyFreeKeys ? <ToggleRight className="w-4 h-4 text-emerald-400" /> : <ToggleLeft className="w-4 h-4" />}
                <span>শুধুমাত্র আমার যুক্ত করা Free API Keys ব্যবহার করো</span>
              </button>
            </div>

            {keys.length === 0 ? (
              <div className="p-4 bg-slate-900/40 border border-dashed border-slate-800 rounded-xl text-center text-slate-500 text-xs">
                {signedIn
                  ? `এই অ্যাকাউন্টের (${googleAuth?.user?.email || 'signed-in account'}) জন্য এখনো কোনো key নেই। উপরে আপনার ফ্রি Gemini / OpenRouter / Groq কী ও মডেল যুক্ত করুন।`
                  : 'এখনো কোনো কাস্টম কী যুক্ত করা হয়নি। উপরে আপনার ফ্রি Gemini / OpenRouter / Groq কী ও মডেল যুক্ত করুন।'}
              </div>
            ) : (
              keys.map((k) => {
                const presetModels = liveModelsByProvider[k.provider] || getProviderPreset(k.provider).models;
                const hasModelInPreset = presetModels.some(m => m.id === k.model);
                const runtime = poolRuntimeMap[k.id];
                const isPinned = k.id === stickyKeyId || Boolean(runtime?.isPinned);
                const rpmUsed = runtime?.requestsThisMinute ?? 0;
                const rpmCap = runtime?.rpmLimit ?? k.rpmLimit;
                const cooldownLeft = runtime?.cooldownRemainingSec ?? 0;
                return (
                  <div
                    key={k.id}
                    className={`p-3 bg-slate-900 rounded-xl space-y-2 border ${
                      isPinned ? 'border-emerald-500/40' : 'border-slate-800'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-center gap-2.5 flex-1 overflow-hidden">
                        {/* R3 N4/N5: p-1.5 (32px target, was 20px bare
                            icon) + aria-label matching the title. */}
                        <button
                          onClick={() => { void handleToggleKey(k.id); }}
                          className="p-1.5 text-slate-400 hover:text-white cursor-pointer"
                          title={k.isActive ? 'Deactivate' : 'Activate'}
                          aria-label={k.isActive ? 'Deactivate' : 'Activate'}
                        >
                          {k.isActive ? (
                            <ToggleRight className="w-5 h-5 text-emerald-400" />
                          ) : (
                            <ToggleLeft className="w-5 h-5 text-slate-600" />
                          )}
                        </button>
                        <div className="overflow-hidden">
                          <div className="font-bold text-slate-200 truncate flex flex-wrap items-center gap-1.5">
                            <span>{k.name}</span>
                            <span className="px-1.5 py-0.5 rounded text-[9px] font-mono uppercase bg-indigo-500/15 text-indigo-300 border border-indigo-500/25">
                              {k.provider}
                            </span>
                            {k.group && (
                              <span className="px-1.5 py-0.5 rounded text-[9px] bg-sky-500/15 text-sky-300 border border-sky-500/25 truncate max-w-[140px]" title={k.group}>
                                {k.group}
                              </span>
                            )}
                            {isPinned && k.isActive && (
                              <span className="px-1.5 py-0.5 rounded text-[9px] font-semibold bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                                ★ সচল কী (Pinned)
                              </span>
                            )}
                            {runtime?.limitLabel ? (
                              <span className={`px-1.5 py-0.5 rounded text-[9px] font-mono border ${runtime.limitKind === 'rpd' ? 'bg-rose-500/15 text-rose-300 border-rose-500/30' : 'bg-amber-500/15 text-amber-300 border-amber-500/30'}`}>
                                {runtime.limitLabel}
                              </span>
                            ) : cooldownLeft > 0 ? (
                              <span className="px-1.5 py-0.5 rounded text-[9px] font-mono bg-amber-500/15 text-amber-300 border border-amber-500/30">
                                Cooldown {cooldownLeft}s
                              </span>
                            ) : (
                              <span className="px-1.5 py-0.5 rounded text-[9px] font-mono bg-slate-800 text-slate-400 border border-slate-700/70">
                                {rpmUsed}/{rpmCap} RPM
                              </span>
                            )}
                          </div>
                          <div className="text-[10px] font-mono text-slate-500 truncate">
                            {k.apiKey.length > 8 ? `${k.apiKey.slice(0, 4)}••••${k.apiKey.slice(-4)}` : '••••••••'}
                            {k.baseUrl ? ` • ${k.baseUrl}` : ''}
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-2">
                        <button
                          onClick={() => void handleTestKey(k)}
                          disabled={testingIds.has(k.id)}
                          // R4 N3: py-1.5 (27px) — py-1 + text-[10px]
                          // (15px line-height) was 23px, 1px under the floor.
                          className="px-2.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg text-[10px] font-semibold cursor-pointer"
                        >
                          {testingIds.has(k.id) ? <Loader2 className="w-3 h-3 animate-spin" /> : 'Test'}
                        </button>

                        {/* R3 N3/N5: p-1.5 (24px target, was 22px) +
                            aria-label matching the title. */}
                        <button
                          onClick={() => { void handleDeleteKey(k.id); }}
                          className="p-1.5 text-slate-500 hover:text-rose-400 rounded-lg cursor-pointer"
                          title="Delete key"
                          aria-label="Delete key"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    {/* Inline Model Switcher for each saved key */}
                    <div className="flex flex-wrap items-center gap-2 pl-7">
                      <span className="text-[10px] text-slate-400">Model:</span>
                      <select
                        value={hasModelInPreset ? k.model : '__custom__'}
                        onChange={(e) => {
                          if (e.target.value !== '__custom__') {
                            void handleUpdateKeyModel(k.id, e.target.value);
                          }
                        }}
                        className="flex-1 min-w-[200px] bg-slate-950 border border-slate-800 rounded-lg px-2 py-1 text-[11px] font-mono text-sky-300 focus:outline-none focus:border-indigo-500"
                      >
                        {presetModels.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.label} ({m.id})
                          </option>
                        ))}
                        {!hasModelInPreset && (
                          <option value="__custom__">Custom: {k.model}</option>
                        )}
                      </select>

                      {testResult?.id === k.id && (
                        <span className={`text-[10px] flex items-center gap-1 ${
                          testResult.success ? 'text-emerald-400' : 'text-rose-400'
                        }`}>
                          {testResult.success ? <CheckCircle className="w-3 h-3" /> : <AlertCircle className="w-3 h-3" />}
                          <span className="truncate max-w-[220px]" title={testResult.message}>{testResult.message}</span>
                        </span>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* MCP servers — extra agent tools (GitHub, Supabase, Context7,
              Sequential Thinking). Lives in the Keys tab because it is
              per-account credential config under the same Google identity
              as the key pool — Dashboard settings holds no credentials. */}
          <McpConfigSection signedIn={signedIn} onStartRepoWork={onStartRepoWork} />
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-slate-800 flex justify-between items-center text-[11px] text-slate-400">
          <span>টিপস: চ্যাটে মডেল &quot;Default&quot; রাখলে প্রতিটি API কী তার নিজস্ব সিলেক্ট করা ফ্রি মডেল ব্যবহার করবে।</span>
          <button
            onClick={onClose}
            className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl font-medium cursor-pointer"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
