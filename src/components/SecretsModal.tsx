import React, { useState, useEffect, useRef } from 'react';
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
      // R2-P3-S26-M1: bulk verify runs INSIDE the serial mutation
      // queue — one hung test-key request wedged the whole pool
      // (all controls disabled) until the browser timeout. A hung
      // call now settles as a reported failure and the queue drains.
      signal: AbortSignal.timeout(30_000),
    });
    return { res, data: await parseJsonSafe(res) };
  };
  // Pass3 C13-L4: retry ONLY a network failure or an explicit
  // wake-up status (502/503/504 non-JSON). A 429 is final whatever
  // the body, and any other non-JSON answer may already have
  // consumed verify budget — retrying double-burned it.
  let first: { res: Response; data: unknown };
  try {
    first = await doPost();
  } catch {
    await new Promise((r) => setTimeout(r, 5000));
    return doPost();
  }
  if (first.data) return first;
  if (first.res.status === 502 || first.res.status === 503 || first.res.status === 504) {
    await new Promise((r) => setTimeout(r, 5000));
    return doPost();
  }
  return first;
}

/** M2 (r2p2-s26) + R2-P3-S26-M2: remove server-rejected entries
 * from a pool list. Rejections now carry the key `id` (names repeat
 * by design) and prune by id exactly. A legacy id-less rejection
 * prunes only when it is unambiguous — `preferId` (the just-added
 * key) matches, or exactly one entry matches name+provider. When
 * several same-name entries match and nothing disambiguates, NOTHING
 * is pruned and the rejection is returned in `ambiguous` for the
 * caller to surface — guessing deleted valid keys one per sync
 * while the rejected key survived. Exported for tests. */
export function pruneRejectedKeys(
  list: KeyConfig[],
  rejected: Array<{ id?: string; name?: string; provider?: string; reason?: string }>,
  preferId?: string,
): { kept: KeyConfig[]; pruned: KeyConfig[]; ambiguous: Array<{ name?: string; provider?: string; reason?: string }> } {
  const kept = [...list];
  const pruned: KeyConfig[] = [];
  const ambiguous: Array<{ name?: string; provider?: string; reason?: string }> = [];
  for (const r of rejected) {
    if (r.id) {
      const idx = kept.findIndex((k) => k.id === r.id);
      if (idx >= 0) {
        pruned.push(kept[idx]);
        kept.splice(idx, 1);
      }
      continue;
    }
    const candidates = kept
      .map((k, idx) => ({ k, idx }))
      .filter(({ k }) => k.name === r.name && (!r.provider || k.provider === r.provider));
    if (candidates.length === 0) continue;
    const preferred = candidates.find(({ k }) => k.id === preferId);
    if (!preferred && candidates.length > 1) {
      ambiguous.push(r);
      continue;
    }
    const pick = preferred ?? candidates[0];
    pruned.push(kept[pick.idx]);
    kept.splice(pick.idx, 1);
  }
  return { kept, pruned, ambiguous };
}

/** R2-P3-S26-M4: three-way merge of a pool mutation onto a list
 * another tab wrote during our sync. The diff prev->next (removed /
 * changed / added ids) is applied to `current` — re-running the
 * mutate function itself would double-toggle or dupe-reject.
 * Exported for tests. */
export function mergePoolChange(prev: KeyConfig[], next: KeyConfig[], current: KeyConfig[]): KeyConfig[] {
  const prevById = new Map(prev.map((k) => [k.id, k]));
  const nextById = new Map(next.map((k) => [k.id, k]));
  const removed = new Set(prev.filter((k) => !nextById.has(k.id)).map((k) => k.id));
  const changed = new Map(
    next.filter((k) => prevById.has(k.id) && JSON.stringify(prevById.get(k.id)) !== JSON.stringify(k))
      .map((k) => [k.id, k]),
  );
  const added = next.filter((k) => !prevById.has(k.id));
  const merged = current
    .filter((k) => !removed.has(k.id))
    .map((k) => changed.get(k.id) ?? k);
  for (const entry of added) {
    if (!merged.some((k) => k.id === entry.id || k.apiKey === entry.apiKey)) merged.push(entry);
  }
  return merged;
}

// R2-P3-S26-M4: the mutation queue is MODULE-level, shared by both
// SecretsModal mounts (coding + fallback branches in App) — a mode
// switch remounting the other instance mid-mutation used to give
// each instance its own chain over the same full-list replace.
const mutationChainRef = { current: Promise.resolve() };
const mutationCountRef = { current: 0 };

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
  const savePoolKeysAndSync = (keys: KeyConfig[], timeoutMs?: number) => (signedIn && accountId
    ? saveAccountKeysAndSync(accountId, keys, timeoutMs)
    : saveLocalKeysAndSync(keys, timeoutMs));
  // M1 (r2p2-s26): pool mutations are full-list replaces — serialise
  // them on a promise chain so two taps during a slow sync cannot
  // snapshot the same `prev` and silently revert each other. Each
  // mutation re-reads the list inside the critical section.
  const identityKey = signedIn && accountId ? accountId : 'local';
  const identityRef = useRef(identityKey);
  identityRef.current = identityKey;
  const loadSeqRef = useRef(0);
  const [poolBusy, setPoolBusy] = useState(false);
  const importBusyRef = useRef(false);
  const bulkBusyRef = useRef(false);
  // Pass3 C13-M1: bulk final writes are generation-guarded — close
  // or identity change invalidates the run, so a finishing bulk
  // never repopulates key drafts under the next account/open.
  const openRef = useRef(isOpen);
  openRef.current = isOpen;
  const bulkGenerationRef = useRef(0);
  const modelsSeqRef = useRef<Record<string, number>>({});
  const newProviderRef = useRef<ApiProviderId>('gemini');
  const newModelRef = useRef('');
  const useCustomModelInputRef = useRef(false);
  const newApiKeyRef = useRef('');
  const enqueuePoolMutation = <T,>(fn: () => Promise<T>): Promise<T> => {
    mutationCountRef.current += 1;
    setPoolBusy(true);
    const run = mutationChainRef.current.then(fn, fn);
    mutationChainRef.current = run.then(() => undefined, () => undefined);
    return run.finally(() => {
      mutationCountRef.current -= 1;
      if (mutationCountRef.current <= 0) setPoolBusy(false);
    });
  };
  // M2 (r2p2-s26): best-effort pool write — a quota/blocked-storage
  // throw must never escape a rollback and swallow the error report.
  const writeListGuarded = (storageKey: string, list: KeyConfig[]): boolean => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(list));
      return true;
    } catch {
      return false;
    }
  };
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
  const [importBusy, setImportBusy] = useState(false);
  const handleImportLocalPool = async () => {
    if (!accountId || importBusyRef.current) return;
    importBusyRef.current = true;
    setImportBusy(true);
    const capturedIdentity = identityKey;
    try {
      await enqueuePoolMutation(async () => {
        // R2-P3-S26-M3: identity switched while queued — never write
        // into the previous account silently.
        if (identityRef.current !== capturedIdentity) {
          setSyncError('অ্যাকাউন্ট বদলে গেছে — import করা হয়নি। আবার চেষ্টা করুন।');
          return;
        }
        const prev = getAccountKeys(accountId);
        if (prev.length > 0) {
          setSyncError('অ্যাকাউন্টে ইতিমধ্যে key আছে — import করা হয়নি।');
          return;
        }
        const local = getLocalKeys().filter((k) => (k.apiKey || '').trim());
        const seen = new Set<string>();
        const toImport = local.filter((k) => {
          if (seen.has(k.apiKey)) return false;
          seen.add(k.apiKey);
          return true;
        });
        const sync = await saveAccountKeysAndSync(accountId, toImport);
        if (!sync.ok) {
          // M3 (r2p2-s26): revert the local mirror and SAY it failed —
          // the offer stays visible for a retry.
          writeListGuarded(accountStorageKey(accountId), prev);
          setSyncError(`Import করা যায়নি: ${sync.error || 'সার্ভারে সেভ করা যায়নি'} — আবার চেষ্টা করুন।`);
          loadKeys();
          return;
        }
        if (sync.rejected.length > 0) {
          // M3: rejected keys are pruned locally (server pool is the
          // truth builds use) and reported; importDone stays false.
          // R2-P3-S26-M2: ambiguous same-name rejections prune
          // nothing and are named as such instead of guessed.
          const { kept, ambiguous } = pruneRejectedKeys(toImport, sync.rejected);
          writeListGuarded(accountStorageKey(accountId), kept);
          setSyncError(`সার্ভার ${String(sync.rejected.length)}টি key নেয়নি (${sync.rejected.map((r) => r.reason || r.name || 'rejected').join('; ')}) — বাকিগুলো অ্যাকাউন্টে গেছে।${ambiguous.length > 0 ? ` একই নামের ${String(ambiguous.length)}টি key-র মধ্যে কোনটি বাদ পড়েছে বোঝা যায়নি বলে কোনোটিই মোছা হয়নি — নাম বদলে আবার সেভ করুন।` : ''} বাদ পড়া key গুলো নিচের ফর্মে আলাদা করে যোগ করুন।`);
          loadKeys();
          onKeysUpdated?.();
          return;
        }
        setSyncError(null);
        setImportDone(true);
        loadKeys();
        onKeysUpdated?.();
      });
    } catch (err: unknown) {
      setSyncError(`Import করা যায়নি: ${errorMessage(err)} — আবার চেষ্টা করুন।`);
    } finally {
      importBusyRef.current = false;
      setImportBusy(false);
    }
  };
  const [newKeyName, setNewKeyName] = useState('');
  const [newApiKey, setNewApiKey] = useState('');
  const [newProvider, setNewProvider] = useState<ApiProviderId>('gemini');
  const [newModel, setNewModel] = useState('gemini-3.8-flash');
  const [useCustomModelInput, setUseCustomModelInput] = useState(false);
  const [customModelId, setCustomModelId] = useState('');
  const [newBaseUrl, setNewBaseUrl] = useState('https://models.inference.ai.azure.com');
  const [liveModelsByProvider, setLiveModelsByProvider] = useState<Record<string, ModelPreset[] | undefined>>({});
  // L3 (r2p2-s26): fetching/error are per-provider, generation-guarded.
  const [fetchingModelsProvider, setFetchingModelsProvider] = useState<ApiProviderId | null>(null);
  // R3 N7: a failed "Refresh Live Models" fetch must say so — the
  // curated preset list stays, but the user must know it is the saved
  // list, not a fresh live one.
  const [liveModelsError, setLiveModelsError] = useState<{ provider: ApiProviderId; message: string } | null>(null);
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
  // L2 (r2p2-s26): test results are per key id — testing key B no
  // longer erases key A's displayed result.
  const [testResults, setTestResults] = useState<Record<string, { success: boolean; message: string }>>({});
  const [preferOnlyFreeKeys, setPreferOnlyFreeKeys] = useState(false);
  newProviderRef.current = newProvider;
  newModelRef.current = newModel;
  useCustomModelInputRef.current = useCustomModelInput;
  newApiKeyRef.current = newApiKey;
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
  // R2-P3-S26-L1: no `line` — the pasted key itself is never kept
  // in result state (only the 4-char hint renders); retry lines
  // live only in bulkText, composed from a handler-local array.
  type BulkResult = { provider: string; hint: string; status: 'added' | 'exists' | 'failed' | 'unrecognized'; message?: string };
  const [bulkResults, setBulkResults] = useState<BulkResult[]>([]);

  const detectProvider = (line: string): 'gemini' | 'groq' | 'openrouter' | null => {
    if (line.startsWith('AIza') || line.startsWith('AQ.')) return 'gemini';
    if (line.startsWith('gsk_')) return 'groq';
    if (line.startsWith('sk-or-v1-')) return 'openrouter';
    return null;
  };

  const handleAddBulkKeys = async () => {
    if (bulkBusyRef.current) return;
    const lines = bulkText.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!lines.length) return;
    // Pass3 C13-M2: bounded paste (chunked saves below handle the
    // rest) — an unbounded paste wedged the 30 s sync.
    if (lines.length > 300) {
      setBulkError('একবারে সর্বোচ্চ ৩০০টি key বসানো যাবে — ভাগ করে আবার চেষ্টা করুন।');
      return;
    }
    const normGroup = normalizeClientKeyGroup(bulkGroup);
    if (!normGroup.ok) {
      setBulkError(normGroup.reason);
      return;
    }
    setBulkError(null);
    const capturedIdentity = identityKey;
    const capturedGeneration = bulkGenerationRef.current;
    const bulkStillValid = (): boolean => identityRef.current === capturedIdentity
      && openRef.current && bulkGenerationRef.current === capturedGeneration;
    bulkBusyRef.current = true;
    setBulkBusy(true);
    setBulkResults([]);
    try {
      // M1 (r2p2-s26): bulk runs inside the same serial queue as
      // single-key mutations, re-reading the pool when its turn comes.
      await enqueuePoolMutation(async () => {
        // R2-P3-S26-M3: identity switched while queued — abort
        // visibly instead of writing to the previous account.
        if (!bulkStillValid()) return; // Pass3 C13-M1: write nothing
        const existing = readPoolKeys();
        const seen = new Set(existing.map((k) => k.apiKey));
        const results: BulkResult[] = [];
        const resultLines: string[] = [];
        let pendingEntries: Array<{ resultIdx: number; entry: KeyConfig }> = [];
        let testKeyForbidden = false;


        // Pass3 C13-M2: save in 50-key chunks with a bulk-length
        // timeout, like Dashboard — one giant full-list sync died
        // at 30 s and saved nothing.
        const flushPending = async (): Promise<boolean> => {
          if (pendingEntries.length === 0) return true;
          if (!bulkStillValid()) return false;
          const chunk = pendingEntries;
          pendingEntries = [];
          const freshBase = readPoolKeys();
          const freshValues = new Set(freshBase.map((k) => k.apiKey));
          const toSave = chunk.filter((p) => !freshValues.has(p.entry.apiKey));
          const sync = await savePoolKeysAndSync(
            [...freshBase, ...toSave.map((p) => p.entry)],
            180_000,
          );
          if (!sync.ok) {
            writeListGuarded(poolStorageKey(), freshBase);
            for (const p of chunk) {
              results[p.resultIdx] = { ...results[p.resultIdx], status: 'failed', message: sync.error || 'সার্ভারে সেভ করা যায়নি' };
            }
          } else if (sync.rejected.length > 0) {
            const rejectedIds = new Map<string, string>();
            const nameReasons = new Map<string, string[]>();
            for (const r of sync.rejected) {
              if (r.id) rejectedIds.set(r.id, r.reason || 'Key যাচাই ব্যর্থ হয়েছে');
              else if (r.name) {
                const arr = nameReasons.get(r.name) ?? [];
                arr.push(r.reason || 'Key যাচাই ব্যর্থ হয়েছে');
                nameReasons.set(r.name, arr);
              }
            }
            const existingNames = new Set(freshBase.map((k) => `${k.provider}:${k.name}`));
            let ambiguousCount = 0;
            const keptEntries: KeyConfig[] = [];
            for (const p of toSave) {
              const byId = rejectedIds.get(p.entry.id);
              if (byId) {
                results[p.resultIdx] = { ...results[p.resultIdx], status: 'failed', message: byId };
                continue;
              }
              const reasons = nameReasons.get(p.entry.name);
              if (reasons && reasons.length > 0) {
                if (existingNames.has(`${p.entry.provider}:${p.entry.name}`)) {
                  ambiguousCount += 1;
                  keptEntries.push(p.entry);
                  continue;
                }
                const rejReason = reasons.shift();
                results[p.resultIdx] = { ...results[p.resultIdx], status: 'failed', message: rejReason };
                continue;
              }
              keptEntries.push(p.entry);
            }
            if (ambiguousCount > 0 && bulkStillValid()) {
              setBulkError(`একই নামের ${String(ambiguousCount)}টি key-র মধ্যে কোনটি সার্ভার নেয়নি বোঝা যায়নি — কোনোটিই মোছা হয়নি। নাম বদলে আবার সেভ করুন।`);
            }
            const prunedBase = freshBase.filter((k) => !rejectedIds.has(k.id));
            if (!writeListGuarded(poolStorageKey(), [...prunedBase, ...keptEntries]) && bulkStillValid()) {
              setBulkError('ব্রাউজার স্টোরেজে সেভ করা যায়নি (quota/blocked) — পুল আবার লোড করে দেখুন।');
            }
          }
          return bulkStillValid();
        };

        for (let i = 0; i < lines.length; i++) {
          if (!bulkStillValid()) return;
          const line = lines[i];
          const provider = detectProvider(line);
          const hint = provider && line.length > 8 ? `${line.slice(0, 4)}…` : '…'; // B13-L4
          if (!provider) {
            resultLines.push(line); results.push({ provider: 'অচেনা', hint, status: 'unrecognized', message: 'প্রোভাইডার চেনা যায়নি — AIza / AQ. / gsk_ / sk-or-v1- দিয়ে শুরু হতে হবে।' });
            continue;
          }
          if (seen.has(line)) {
            resultLines.push(line); results.push({ provider, hint, status: 'exists', message: 'এই key আগেই পুলে আছে।' });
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
              if (res.status === 403 || res.status === 429) {
                // B13-H4: owner/admin test-key is throttled at
                // 10/min — from the 11th key every verify 429'd and
                // was recorded failed. Like 403, fall back to
                // save-time server verification for this and all
                // remaining keys instead of hammering the oracle.
                testKeyForbidden = true;
              } else if (!data) {
                resultLines.push(line); results.push({ provider, hint, status: 'failed', message: SERVER_WAKING_MESSAGE });
                continue;
              } else {
                const body = asTestKeyResponse(data);
                const ok = Boolean(res.ok && (body?.success || body?.valid));
                if (!ok) {
                  resultLines.push(line); results.push({ provider, hint, status: 'failed', message: body?.message || body?.error || 'Key যাচাই ব্যর্থ হয়েছে' });
                  continue;
                }
              }
            } catch (err: unknown) {
              const message = errorMessage(err);
              resultLines.push(line); results.push({ provider, hint, status: 'failed', message: /Unexpected token|is not valid JSON/i.test(message) ? SERVER_WAKING_MESSAGE : message });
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
          resultLines.push(line);
          const resultIdx = results.push({ provider, hint, status: 'added' }) - 1;
          pendingEntries.push({ resultIdx, entry });
          if (pendingEntries.length >= 50) {
            if (!(await flushPending())) return;
          }
        }

        if (!(await flushPending())) return;
        // Pass3 C13-M1: final writes only if still open, same
        // identity, same generation.
        if (!bulkStillValid()) return;
        setBulkResults(results);
        const retryLines = results
          .map((r, i) => ({ r, line: resultLines[i] }))
          .filter(({ r }) => r.status === 'failed' || r.status === 'unrecognized')
          .map(({ line }) => line);
        setBulkText(retryLines.join('\n'));
        loadKeys();
        onKeysUpdated?.();
      });
    } catch (err: unknown) {
      if (bulkStillValid()) setBulkError(errorMessage(err));
    } finally {
      // M4: busy always clears, whatever threw.
      bulkBusyRef.current = false;
      setBulkBusy(false);
    }
  };

  const loadKeys = () => {
    // L1 (r2p2-s26): identity + sequence guard — a slow pool-status
    // response from a previous identity (or before a mutation) must
    // never overwrite the current account's runtime map/sticky key.
    const identity = identityKey;
    if (identityRef.current !== identity) return;
    const seq = ++loadSeqRef.current;
    const local = readPoolKeys();
    setKeys(local);
    setPreferOnlyFreeKeys(getPreferOnlyCustomKeys());
    // R2-P3-S26-L2: sticky/runtime state is identity-scoped — it is
    // cleared on open/identity change and only repopulated by the
    // pool-status fetch below, never seeded from the previous
    // identity's global local value.
    fetch('/api/secrets/pool-status')
      .then(r => parseJsonSafe(r))
      .then(data => {
        if (seq !== loadSeqRef.current || identityRef.current !== identity) return;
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

  const prevIdentityRef = useRef(identityKey);
  useEffect(() => {
    // Pass3 C13-L3: non-key drafts clear with the key drafts — a
    // custom base URL can embed userinfo credentials and must not
    // be one tap from saving into the next account.
    const clearDrafts = (): void => {
      bulkGenerationRef.current += 1; // Pass3 C13-M1
      setNewApiKey('');
      setBulkText('');
      setBulkGroup('');
      setBulkResults([]);
      setBulkError(null);
      setNewKeyName('');
      setCustomModelId('');
      setUseCustomModelInput(false);
      setNewBaseUrl(getProviderPreset(newProviderRef.current).defaultBaseUrl || 'https://models.inference.ai.azure.com');
      setLiveModelsByProvider({});
      setLiveModelsError(null);
    };
    if (isOpen) {
      // B13-M9: account switch while the modal is open must clear
      // typed/pasted key drafts — they were ready to save into the
      // newly signed-in account.
      if (prevIdentityRef.current !== identityKey) {
        prevIdentityRef.current = identityKey;
        clearDrafts();
      }
      // R2-P3-S26-L2: clear the previous identity's runtime map /
      // server-pool list / sticky key BEFORE the fetch settles — a
      // failed fetch used to leave them rendering under the new
      // identity indefinitely.
      setPoolRuntimeMap({});
      setPoolList([]);
      setStickyKeyId(null);
      // R2-P3-S26-L1: stale bulk outcome never greets on reopen.
      setBulkResults([]);
      setBulkError(null);
      loadKeys();
      setTestResults({});
      setSyncError(null);
      setImportDismissed(false);
      setImportDone(false);
    } else {
      prevIdentityRef.current = identityKey;
      // L13 (r2p2-s26): typed secrets do not linger in state across
      // close/reopen (the modal stays mounted while closed).
      loadSeqRef.current += 1;
      clearDrafts();
      setTestResults({});
      setSyncError(null);
    }
    // loadKeys is re-created every render; the modal reloads on open and
    // on sign-in/out while open (googleAuth.user below), not on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, googleAuth?.user, identityKey]);

  // R2-P3-S26-M4: another tab wrote the pool (full-list replace) —
  // reload so this tab's list is not stale until reopen, and its
  // next mutation re-reads/merges instead of reverting that write.
  useEffect(() => {
    if (!isOpen) return;
    const onStorage = (e: StorageEvent) => {
      if (e.key === poolStorageKey()) loadKeys();
    };
    window.addEventListener('storage', onStorage);
    return () => { window.removeEventListener('storage', onStorage); };
    // poolStorageKey/loadKeys are re-created every render; the
    // listener rebinds on open and on identity change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, identityKey]);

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
  const draftTestResult = testResults['__draft__'];
  // L13 (r2p2-s26): pool-status is identity-scoped, so it also lists
  // this pool's own keys — those already render below with runtime
  // badges. The "Server pool (env)" section shows only the rest.
  const serverOnlyPool = poolList.filter((entry) => !keys.some((k) => k.id === entry.id));
  const availableModels: ModelPreset[] = liveModelsByProvider[newProvider] || activePreset.models;

  // R2-P3-S26-L3: a test result describes the exact key/model that
  // was tested — editing any draft field clears it, so a green
  // result never appears to validate a different, untested key.
  const clearDraftTestResult = () => {
    setTestResults((prev) => {
      if (!('__draft__' in prev)) return prev;
      const next = { ...prev };
      delete next['__draft__'];
      return next;
    });
  };

  const handleProviderChange = (prov: ApiProviderId) => {
    clearDraftTestResult();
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
    // L3 (r2p2-s26): per-provider generation guard — a slow fetch for
    // provider A settling after switching to B must not clear B's
    // spinner, show A's error over B, or reset the user's model pick.
    const seq = (modelsSeqRef.current[prov] ?? 0) + 1;
    modelsSeqRef.current[prov] = seq;
    const isCurrent = () => modelsSeqRef.current[prov] === seq;
    setFetchingModelsProvider(prov);
    setLiveModelsError((prev) => (prev?.provider === prov ? null : prev));
    const controller = new AbortController();
    const timer = setTimeout(() => { controller.abort(); }, 20_000);
    try {
      const res = await fetch('/api/secrets/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: prov,
          apiKey: keyForAuth || newApiKey.trim() || undefined,
          baseUrl: baseUrlForAuth || (prov === 'custom' || prov === 'freellmapi' ? newBaseUrl.trim() : undefined),
        }),
        signal: controller.signal,
      });
      const data = await parseJsonSafe(res);
      if (!isCurrent()) return;
      const models = res.ok && isRecord(data) ? asModelPresets(data.models) : [];
      if (models.length > 0) {
        setLiveModelsByProvider(prev => ({ ...prev, [prov]: models }));
        // Only touch the selection when this provider is still the
        // one on screen, and preserve the user's pick if it survives.
        if (prov === newProviderRef.current && !useCustomModelInputRef.current
          && !models.some((m) => m.id === newModelRef.current)) {
          setNewModel(models[0].id);
        }
      } else {
        // R3 N7 + L3: non-OK, non-JSON and EMPTY lists are all a
        // failed refresh — say so, keep the saved list.
        setLiveModelsError({ provider: prov, message: 'Could not reach the provider — showing the saved list' });
      }
    } catch {
      if (isCurrent()) {
        setLiveModelsError({ provider: prov, message: 'Could not reach the provider — showing the saved list' });
      }
    } finally {
      clearTimeout(timer);
      if (isCurrent()) {
        setFetchingModelsProvider((prev) => (prev === prov ? null : prev));
      }
    }
  };

  // M1 (r2p1-s26) + M1/M2 (r2p2-s26): save a mutated pool through the
  // CHECKED sync path, serialised on the mutation queue with the list
  // re-read inside the critical section. On sync failure the local
  // list is reverted (guarded write) and the failure surfaced. ANY
  // server rejection — not just the just-added key's — prunes the
  // rejected entries locally and is reported, so the pool on screen
  // never silently diverges from the pool builds use.
  const applyPoolChange = (
    mutate: (prev: KeyConfig[]) => KeyConfig[] | null,
    preferRejectId?: string,
  ): Promise<boolean> => {
    const capturedIdentity = identityKey;
    return enqueuePoolMutation(async () => {
   try {
    // R2-P3-S26-M3: identity switched while queued — abort visibly
    // instead of writing into the previous account.
    if (identityRef.current !== capturedIdentity) {
      setSyncError('অ্যাকাউন্ট বদলে গেছে — পরিবর্তনটি সেভ করা হয়নি। আবার চেষ্টা করুন।');
      loadKeys();
      return false;
    }
    // R2-P3-S26-M4: cross-tab merge/retry. The list is re-read
    // immediately before each POST; if another tab wrote during
    // our sync (storage now differs from what we wrote), the
    // mutation is re-applied onto that fresh list and re-synced
    // instead of silently reverting the other tab's change.
    let basePrev: KeyConfig[] | null = null;
    let baseNext: KeyConfig[] | null = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const prev = readPoolKeys();
      const next: KeyConfig[] | null = basePrev && baseNext
        ? mergePoolChange(basePrev, baseNext, prev)
        : mutate(prev);
      if (!next) return false;
      basePrev = prev;
      baseNext = next;
      const sync = await savePoolKeysAndSync(next);
      if (!sync.ok) {
        writeListGuarded(poolStorageKey(), prev);
        setSyncError(sync.error || 'সার্ভারে সেভ করা যায়নি — আবার চেষ্টা করুন।');
        loadKeys();
        return false;
      }
      let written = next;
      let rejectedPrefer = false;
      if (sync.rejected.length > 0) {
        const { kept, pruned, ambiguous } = pruneRejectedKeys(next, sync.rejected, preferRejectId);
        written = kept;
        writeListGuarded(poolStorageKey(), kept);
        setSyncError(`সার্ভার ${String(sync.rejected.length)}টি key নেয়নি (${sync.rejected.map((r) => r.reason || r.name || 'rejected').join('; ')}) — ${ambiguous.length > 0 ? `একই নামের ${String(ambiguous.length)}টির মধ্যে কোনটি বাদ পড়েছে বোঝা যায়নি বলে সেগুলো মোছা হয়নি, নাম বদলে আবার সেভ করুন` : 'সেগুলো পুল থেকে বাদ দেওয়া হয়েছে'}।`);
        rejectedPrefer = Boolean(preferRejectId && pruned.some((k) => k.id === preferRejectId));
      } else {
        setSyncError(null);
      }
      const after = readPoolKeys();
      // Canonical compare: readPoolKeys normalizes row key order, so
      // a raw JSON.stringify would differ on every mutation and
      // force pointless re-syncs.
      const canonical = (list: KeyConfig[]) => JSON.stringify(list.map((k) => Object.fromEntries(Object.entries(k).sort(([a], [b]) => a.localeCompare(b)))));
      if (canonical(after) !== canonical(written) && attempt < 2) {
        continue; // external write landed during sync — merge onto it
      }
      loadKeys();
      onKeysUpdated?.();
      return !rejectedPrefer;
    }
    loadKeys();
    return true;
   } catch (err: unknown) {
    setSyncError(errorMessage(err));
    loadKeys();
    return false;
   }
    });
  };

  const handleAddKey = async () => {
    if (!newApiKey.trim()) return;
    const chosenModel = useCustomModelInput ? customModelId.trim() : newModel;
    if (!chosenModel) return;
    const trimmedKey = newApiKey.trim();
    const capturedApiKey = newApiKey;
    const entry = buildKeyConfig({
      name: newKeyName.trim() || `${newProvider.toUpperCase()} (${chosenModel.split('/').pop() ?? chosenModel})`,
      apiKey: trimmedKey,
      provider: newProvider,
      model: chosenModel,
      baseUrl: newProvider === 'custom' || newProvider === 'freellmapi' ? newBaseUrl.trim() : undefined,
      isActive: true,
      rpmLimit: newProvider === 'gemini' || newProvider === 'groq' ? 15 : 20,
    });
    const ok = await applyPoolChange((existing) => {
      // L1 (r2p1-s26): the bulk form dedupes — the single form did not,
      // so the same key could be added twice and waste rotation slots.
      // Checked inside the queue against the fresh list (M1 r2p2-s26).
      if (existing.some((k) => k.apiKey === trimmedKey)) {
        setSyncError('এই key আগেই পুলে আছে।');
        return null;
      }
      return [...existing, entry];
    }, entry.id);
    if (!ok) return;
    // Only clear the form if the user has not typed a new key meanwhile.
    if (newApiKeyRef.current === capturedApiKey) {
      setNewKeyName('');
      setNewApiKey('');
      setCustomModelId('');
      setUseCustomModelInput(false);
    }
  };

  const handleUpdateKeyModel = async (id: string, model: string) => {
    // R2-P3-S26-L3: the row's test result was for the old model.
    setTestResults((prev) => { const next = { ...prev }; delete next[id]; return next; });
    await applyPoolChange((prev) => prev.map((k) => (k.id === id ? { ...k, model } : k)));
  };

  const handleDeleteKey = async (id: string) => {
    // C-LOW-17: confirm before a destructive delete — a key delete is
    // irreversible and one stray tap used to wipe it silently.
    if (!window.confirm('Delete this API key? This cannot be undone.')) return;
    await applyPoolChange((prev) => prev.filter((k) => k.id !== id));
  };

  const handleToggleKey = async (id: string) => {
    await applyPoolChange((prev) => prev.map((k) => (k.id === id ? { ...k, isActive: !k.isActive } : k)));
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
    setTestResults((prev) => { const next = { ...prev }; delete next['__draft__']; return next; });
    try {
      const { res, data } = await postTestKey({
        provider: newProvider,
        apiKey: newApiKey.trim(),
        model: chosenModel,
        baseUrl: newProvider === 'custom' || newProvider === 'freellmapi' ? newBaseUrl.trim() : undefined,
      });
      if (!data) {
        setTestResults((prev) => ({ ...prev, '__draft__': { success: false, message: SERVER_WAKING_MESSAGE } }));
        return;
      }
      const body = asTestKeyResponse(data);
      const ok = Boolean(res.ok && (body?.success || body?.valid));
      setTestResults((prev) => ({ ...prev, '__draft__': {
        success: ok,
        message: ok
          ? (body?.message || `Valid (${chosenModel})!`)
          : (body?.message || body?.error || 'Failed to authenticate key'),
      } }));
    } catch (err: unknown) {
      const message = errorMessage(err);
      setTestResults((prev) => ({ ...prev, '__draft__': { success: false, message: /Unexpected token|is not valid JSON/i.test(message) ? SERVER_WAKING_MESSAGE : message } }));
    } finally {
      clearTesting('__draft__');
    }
  };

  const handleTestKey = async (k: KeyConfig) => {
    if (testingIds.has(k.id)) return;
    markTesting(k.id);
    setTestResults((prev) => { const next = { ...prev }; delete next[k.id]; return next; });
    try {
      const { res, data } = await postTestKey({
        provider: k.provider,
        apiKey: k.apiKey,
        model: k.model,
        baseUrl: k.baseUrl,
      });
      if (!data) {
        setTestResults((prev) => ({ ...prev, [k.id]: { success: false, message: SERVER_WAKING_MESSAGE } }));
        return;
      }
      const body = asTestKeyResponse(data);
      const ok = Boolean(res.ok && (body?.success || body?.valid));
      setTestResults((prev) => ({ ...prev, [k.id]: {
        success: ok,
        message: ok
          ? (body?.message || `Valid (${k.model})!`)
          : (body?.message || body?.error || 'Failed to authenticate key'),
      } }));
    } catch (err: unknown) {
      const message = errorMessage(err);
      setTestResults((prev) => ({ ...prev, [k.id]: { success: false, message: /Unexpected token|is not valid JSON/i.test(message) ? SERVER_WAKING_MESSAGE : message } }));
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
              <GoogleSignInButton auth={googleAuth} variant="inline" disabled={poolBusy || bulkBusy || importBusy} />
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
                  disabled={importBusy || poolBusy}
                  className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-lg font-semibold cursor-pointer"
                >
                  {importBusy ? 'নেওয়া হচ্ছে…' : 'অ্যাকাউন্টে নিন'}
                </button>
                <button
                  type="button"
                  onClick={() => { setImportDismissed(true); }}
                  disabled={importBusy}
                  className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-300 rounded-lg font-semibold cursor-pointer"
                >
                  পরে
                </button>
              </div>
            </div>
          )}

          {/* L13 (r2p2-s26): syncError renders ONCE, sticky so a failure
              from the pool list below is visible without scrolling up. */}
          {(syncError || poolBusy) && (
            <div className="sticky top-0 z-10 space-y-2">
              {poolBusy && (
                <div role="status" className="p-2 rounded-lg border border-sky-500/30 bg-sky-500/10 text-sky-300 text-[11px] flex items-center gap-1.5">
                  <Loader2 className="w-3.5 h-3.5 animate-spin flex-shrink-0" />
                  <span>সার্ভারে সেভ হচ্ছে…</span>
                </div>
              )}
              {syncError && (
                <div role="alert" className="p-2 rounded-lg border border-rose-500/30 bg-rose-500/10 text-rose-300 text-[11px] flex items-center gap-1.5">
                  <AlertCircle className="w-3.5 h-3.5 flex-shrink-0" />
                  <span className="break-all">{syncError}</span>
                </div>
              )}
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
                    disabled={fetchingModelsProvider === newProvider}
                    className="text-[10px] text-sky-400 hover:text-sky-300 flex items-center gap-1 cursor-pointer py-1.5 px-1"
                    title="Fetch live models from provider API"
                  >
                    <RefreshCw className={`w-3 h-3 ${fetchingModelsProvider === newProvider ? 'animate-spin' : ''}`} />
                    <span>{fetchingModelsProvider === newProvider ? 'Fetching...' : 'Refresh Live Models'}</span>
                  </button>
                  {/* R3 N6: same unpadded ~15px text control, same fix. */}
                  <button
                    type="button"
                    onClick={() => { setUseCustomModelInput(!useCustomModelInput); clearDraftTestResult(); }}
                    className="text-[10px] text-indigo-400 hover:text-indigo-300 underline cursor-pointer py-1.5 px-1"
                  >
                    {useCustomModelInput ? 'Preset List' : 'Custom Model ID'}
                  </button>
                </div>
              </div>

              {/* R3 N7: the refresh failed — the select below still shows
                  the saved (curated) list, and this line says so. */}
              {liveModelsError?.provider === newProvider && (
                <p className="text-[10px] text-rose-400">{liveModelsError.message}</p>
              )}

              {useCustomModelInput ? (
                <input
                  type="text"
                  value={customModelId}
                  onChange={(e) => { setCustomModelId(e.target.value); clearDraftTestResult(); }}
                  placeholder="Enter exact model slug (e.g. google/gemma-4-31b-it:free)"
                  className="w-full bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-2 text-white font-mono text-xs focus:outline-none focus:border-indigo-500"
                />
              ) : (
                <select
                  value={newModel}
                  onChange={(e) => { setNewModel(e.target.value); clearDraftTestResult(); }}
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
                  onChange={(e) => { setNewBaseUrl(e.target.value); clearDraftTestResult(); }}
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
                onChange={(e) => { setNewApiKey(e.target.value); clearDraftTestResult(); }}
                placeholder={activePreset.keyPlaceholder}
                className="w-full bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-2 text-white font-mono text-xs focus:outline-none focus:border-indigo-500"
              />
            </div>

            {draftTestResult && (
              <div
                className={`p-2 rounded-lg border text-[11px] flex items-center gap-1.5 ${
                  draftTestResult.success
                    ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                    : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
                }`}
              >
                {draftTestResult.success ? <CheckCircle className="w-3.5 h-3.5 flex-shrink-0" /> : <AlertCircle className="w-3.5 h-3.5 flex-shrink-0" />}
                <span className="break-all">{draftTestResult.message}</span>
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
                disabled={!newApiKey.trim() || (useCustomModelInput && !customModelId.trim()) || poolBusy}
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
              একটি Gmail নাম দিয়ে ওই Gmail-এর সব key (10–15টি) একসাথে পেস্ট করুন — এক লাইনে একটা key। Gemini (AIza… / AQ.…), Groq (gsk_…) ও OpenRouter (sk-or-v1-…) নিজে থেকেই চেনা হবে এবং সংরক্ষণের আগে যাচাই হবে। Key-র মান কোথাও দেখানো হয় না।
            </p>
            <div>
              <label className="text-[10px] text-slate-400 mb-1 block">Gmail / Group নাম (ঐচ্ছিক — রোটেশন সব Gmail-এর মধ্যে ভাগ করে চলবে):</label>
              <input
                type="text"
                disabled={bulkBusy}
                value={bulkGroup}
                onChange={(e) => { setBulkGroup(e.target.value); setBulkError(null); }}
                placeholder="e.g. account1@gmail.com বা gmail-1"
                className="w-full bg-slate-800 border border-slate-700 rounded-lg px-2.5 py-1.5 text-white text-xs placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
              />
              {bulkError && <p className="text-[10px] text-rose-400 mt-1">{bulkError}</p>}
            </div>
            <textarea
              disabled={bulkBusy}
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
                disabled={!bulkText.trim() || bulkBusy || poolBusy}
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
                {bulkResults.slice(0, 50).map((r, i) => (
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
                {bulkResults.length > 50 && (
                  <p className="text-[11px] text-slate-500">আরও {String(bulkResults.length - 50)}টি ফল আছে — প্রথম ৫০টি দেখানো হচ্ছে।</p>
                )}
              </div>
            )}
          </div>

          {/* Server key pool (env vars) — names + live status only, never values.
              GEMINI_API_KEYS: one key per Google Cloud project; quotas are per
              project, so keys from different projects each carry their own
              Hydrogen quota. Limits shown here are OBSERVED (from 429s), never
              assumed numbers. */}
          {serverOnlyPool.length > 0 && (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="font-bold text-slate-300 text-[11px] uppercase tracking-wider">
                  Server pool (env) — {serverOnlyPool.filter(p => p.status === 'healthy').length} live / {serverOnlyPool.length} keys
                </h4>
                <span className="text-[10px] text-slate-500">values never shown • limits observed, not assumed</span>
              </div>
              <div className="space-y-1.5">
                {serverOnlyPool.map((p) => (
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
                <span>শুধুমাত্র আমার যুক্ত করা Free API Keys ব্যবহার করুন</span>
              </button>
            </div>

            {keys.length === 0 ? (
              <div className="p-4 bg-slate-900/40 border border-dashed border-slate-800 rounded-xl text-center text-slate-500 text-xs">
                {signedIn
                  ? `এই অ্যাকাউন্টের (${googleAuth?.user?.email || 'signed-in account'}) জন্য এখনো কোনো key নেই। উপরে আপনার ফ্রি Gemini / OpenRouter / Groq কী ও মডেল যুক্ত করুন।`
                  : 'এখনো কোনো কাস্টম কী যুক্ত করা হয়নি। উপরে আপনার ফ্রি Gemini / OpenRouter / Groq কী ও মডেল যুক্ত করুন।'}
              </div>
            ) : (
              keys.map((k) => {
                const presetModels = liveModelsByProvider[k.provider] || getProviderPreset(k.provider).models;
                const hasModelInPreset = presetModels.some(m => m.id === k.model);
                const runtime = poolRuntimeMap[k.id];
                const isLegacyFreeLlm = k.provider === 'freellmapi';
                const isPinned = k.id === stickyKeyId || Boolean(runtime?.isPinned);
                const rpmUsed = runtime?.requestsThisMinute ?? 0;
                const rpmCap = runtime?.rpmLimit ?? k.rpmLimit;
                const cooldownLeft = runtime?.cooldownRemainingSec ?? 0;
                const rowTestResult = testResults[k.id];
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
                          disabled={poolBusy || isLegacyFreeLlm}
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
                          disabled={testingIds.has(k.id) || isLegacyFreeLlm}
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
                          disabled={poolBusy}
                          className="p-1.5 text-slate-500 hover:text-rose-400 rounded-lg cursor-pointer"
                          title="Delete key"
                          aria-label="Delete key"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    {isLegacyFreeLlm && (
                      <p className="text-[10px] text-amber-300/90 bg-amber-500/10 border border-amber-500/30 rounded-lg px-2.5 py-1.5 leading-relaxed">
                        Legacy FreeLLMAPI row — localhost router deployed site-এ চলে না, তাই এই key আর ব্যবহার হবে না। নিরাপদে Delete করা যাবে; নতুন করে যোগ করা যায় না।
                      </p>
                    )}
                    {/* Inline Model Switcher for each saved key */}
                    <div className="flex flex-wrap items-center gap-2 pl-7">
                      <span className="text-[10px] text-slate-400">Model:</span>
                      <select
                        disabled={poolBusy || isLegacyFreeLlm}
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

                      {rowTestResult && (
                        <span className={`text-[10px] flex items-center gap-1 ${
                          rowTestResult.success ? 'text-emerald-400' : 'text-rose-400'
                        }`}>
                          {rowTestResult.success ? <CheckCircle className="w-3 h-3" /> : <AlertCircle className="w-3 h-3" />}
                          <span className="truncate max-w-[220px]" title={rowTestResult.message}>{rowTestResult.message}</span>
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
