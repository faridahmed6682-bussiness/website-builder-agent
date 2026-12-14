// Unified persisted key-state store (failover Phase 2).
//
// The problem: key runtime state lived in TWO in-memory places and was
// LOST on every restart/redeploy — the router pool
// (server/router/keys.ts: RouterKey.cooldownUntil/limitKind/lastError/
// invalidKey/uses + the secrets-pool maps) and the orchestrator
// (server/agent/apiOrchestrator.ts: keyStatsMap of KeyRuntimeStats).
// A key parked until midnight Pacific was live again after a restart.
//
// This file is THE single store. It persists per-key STATE only — never
// key VALUES. A key's identity is (owner + provider + SHA-256 fingerprint
// of the key value), so the same key value reached via the router pool, the
// secrets pool or an env list maps to ONE state entry even though each
// pool gives it a different id — AND the same value held by two Google
// accounts is TWO entries (Google sign-in, 2026-12-06, now Firebase
// Auth): one account's 401-disable / cooldown / daily budget must never
// leak into another account's use of the same value. The owner is the
// verified Firebase Auth `uid` for per-user pool keys; '' (the
// shared/legacy namespace) for env keys and keys with no Google account
// — which preserves every pre-existing entry on disk, since those were
// written with no owner at all.
//
// Persistence: data/key-state.json (gitignored data dir, same as
// router-keys.json). Atomic write (tmp file + rename, the
// writeSecretsAtomic pattern) with writes serialised through one
// in-process promise chain (the saveSecretsQueue pattern), so concurrent
// recorders cannot interleave. A corrupt file is preserved as
// key-state.json.corrupt-<timestamp> and the store starts empty with a
// console.error — exactly like the router-keys.json D4 handling — never
// silently discarded, never a boot crash.
//
// Secrets hygiene: key VALUES are never stored, logged or returned. The
// full SHA-256 hex fingerprint is the lookup key and is never printed;
// status output may show only its 12-char prefix (fingerprintPrefix).
import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { classifyRateLimit, limitLabel, nextMidnightPacificMs, parseRetryAfter, type RateLimitKind } from './modelChain.ts';
import { scrubKeyMaterial } from './keyScrub.ts';

const DATA_DIR = path.resolve(process.cwd(), 'data');
const KEY_STATE_FILE = path.join(DATA_DIR, 'key-state.json');

export const INVALID_KEY_MESSAGE = 'Invalid API key — check the key';
export const DAILY_LIMIT_MESSAGE = 'daily limit — resets midnight Pacific';

const PERMANENT_INVALID_KEY_RE =
  /ACCOUNT_STATE_INVALID|API_KEY_INVALID|API key not valid|API key expired|ACCESS_TOKEN_TYPE_UNSUPPORTED|UNAUTHENTICATED|User not found/i;

/** True when a provider error permanently invalidates the key (HTTP 401, or
 * explicit invalid-key / deactivated-account error messages even on HTTP 400/403).
 * Bare 403s without matching error text stay temporary 60 s cooldowns. */
export function isPermanentInvalidKeyError(status?: number, message?: string | null): boolean {
  if (status === 401) return true;
  return Boolean(message && PERMANENT_INVALID_KEY_RE.test(message));
}

// ---------------------------------------------------------------------------
// Phase 3: daily budgets (pre-send enforcement)
// ---------------------------------------------------------------------------
// Conservative per-key daily defaults, in requests/day. These are
// PUBLISHED REFERENCE numbers, not verified facts — treat them as safe
// defaults, not measured limits:
//  - Gemini 500/day: Flash-Lite's published 500 requests/day per project.
//    A20 (M90): this 500 is ONE source of truth for the PRE-SEND gate
//    only — an explicit safe default, configurable via the
//    GEMINI_DAILY_BUDGET env var. The model chain itself (modelChain.ts
//    dailyCap) stays observed-only (Infinity for Gemini: Google
//    publishes no fixed free-tier numbers for Hydrogen, so a 429 is the
//    signal there). The two are deliberately different layers: the gate
//    stops a key before it burns its safe budget; the chain learns the
//    real limit from 429s. When the gate (not the provider) drops a key,
//    routerKeyStatus surfaces it as 'limited' with a gate label, so the
//    Keys tab says so instead of silently showing no live key.
//  - Groq 1,000/day: published 1,000 requests/day per model per org.
//  - OpenRouter 50/day: published 50 free requests/day, account-wide.
// Per-key `rpmLimit` (user-configured, `k.rpmLimit || 15`) is a DIFFERENT
// thing — per-minute pacing — and is untouched by this check.
//
// A20 (M88): Groq's 1,000/day and OpenRouter's 50/day are SHARED
// across ALL keys of that provider (org-wide / account-wide). The
// per-key usesToday check alone under-counts by design, so this store
// now also keeps a persisted SHARED day-counter per provider
// (providerDayCounts, keyed `provider:<pacific-day>`, same file as the
// per-key entries). recordKeySuccess bumps it on every success for a
// shared-budget provider; isProviderOverDailyBudget consults it in
// listRouterKeys / selectBestKey alongside the per-key check. Gemini
// is NOT shared-budget — its quota is per project (see Phase 5) — so
// no shared counter is kept for gemini.
export const DAILY_BUDGET_BY_PROVIDER: Record<string, number> = {
  gemini: geminiDailyBudget(),
  groq: 1000,
  openrouter: 50,
};

/** A20 (M90): the Gemini pre-send gate budget — an explicit safe
 * default of 500/day, overridable with the GEMINI_DAILY_BUDGET env
 * var (a positive integer). An invalid value falls back to 500. */
export function geminiDailyBudget(): number {
  const raw = (process.env.GEMINI_DAILY_BUDGET || '').trim();
  if (!raw) return 500;
  const n = Number(raw);
  if (Number.isInteger(n) && n > 0) return n;
  return 500;
}

/** Daily budget for a provider, or undefined when the provider has no
 * configured budget (no enforcement — an unknown provider is never
 * blocked by a guess). */
export function dailyBudgetFor(provider: string): number | undefined {
  const p = (provider || '').toLowerCase();
  // Pass1 A02-L9: read Gemini budget dynamically, not frozen at import.
  if (p === 'gemini') return geminiDailyBudget();
  return DAILY_BUDGET_BY_PROVIDER[p];
}

/** True when a key has used up its provider's daily budget in the CURRENT
 * Pacific day. A stale dayBucket (yesterday's count) never counts — the
 * new day starts at 0, so the budget resets when the Pacific day rolls
 * over. Unknown providers have no budget and are never over. */
export function isOverDailyBudget(provider: string, usesToday: number, dayBucket: string, nowMs = Date.now()): boolean {
  const budget = dailyBudgetFor(provider);
  if (budget === undefined) return false;
  if (dayBucket !== pacificDayString(nowMs)) return false;
  return usesToday >= budget;
}

/** Async form of isOverDailyBudget: reads the persisted store, so it
 * survives restarts and sees uses from every pool (router, secrets,
 * orchestrator) for the same key value. A key never recorded has 0 uses
 * and is never over. A store error fails OPEN (returns false) — a budget
 * check must never break selection. */
export async function isKeyOverDailyBudget(provider: string, apiKey: string, ownerUid?: string | null): Promise<boolean> {
  try {
    await loadEntries();
    const entry = entries.get(mapKey(provider, keyFingerprint(apiKey), ownerUid));
    if (!entry) return false;
    return isOverDailyBudget(provider, entry.usesToday, entry.dayBucket);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// A20 (M88): shared provider day-counters (Groq org-wide, OpenRouter
// account-wide). Gemini has no shared counter — its quota is per
// project (Phase 5). The counter key is `provider:<pacific-day>`.
// ---------------------------------------------------------------------------

/** True for providers whose daily budget is shared across ALL keys
 * (org/account-wide) rather than per key or per project. */
export function isSharedBudgetProvider(provider: string): boolean {
  const p = (provider || '').toLowerCase();
  return p === 'groq' || p === 'openrouter';
}

function providerDayKey(provider: string, nowMs = Date.now(), ownerUid?: string | null): string {
  const owner = normalizeOwnerUid(ownerUid);
  const base = `${(provider || '').toLowerCase()}:${pacificDayString(nowMs)}`;
  return owner ? `${owner}:${base}` : base;
}

/** Shared uses today for a provider (current Pacific day), from the
 * persisted store. A store error fails OPEN (returns 0). */
export async function providerUsesToday(provider: string, ownerUid?: string | null): Promise<number> {
  try {
    await loadEntries();
    const row = providerDayCounts.get(providerDayKey(provider, Date.now(), ownerUid));
    if (!row || row.day !== pacificDayString()) return 0;
    return row.count;
  } catch {
    return 0;
  }
}

/** True when the provider's SHARED daily budget is exhausted. Gemini
 * never counts here — its budget is per project, not shared. */
export async function isProviderOverDailyBudget(provider: string, ownerUid?: string | null): Promise<boolean> {
  if (!isSharedBudgetProvider(provider)) return false;
  const budget = dailyBudgetFor(provider);
  if (budget === undefined) return false;
  return (await providerUsesToday(provider, ownerUid)) >= budget;
}

/** Bump the shared day-counter for a provider by one (a successful
 * use). Only shared-budget providers count; other providers no-op.
 * The bump rides the same save as the caller's entry write. */
function bumpProviderDayCount(provider: string, now: number, ownerUid?: string | null): void {
  if (!isSharedBudgetProvider(provider)) return;
  const key = providerDayKey(provider, now, ownerUid);
  const today = pacificDayString(now);
  const row = providerDayCounts.get(key);
  if (!row || row.day !== today) providerDayCounts.set(key, { day: today, count: 1 });
  else row.count++;
}

/** Test-only: reset the shared provider counters (in-memory only — the
 * next save overwrites the file). Lets a test set up a fresh day. */
export function resetProviderDayCountsForTests(): void {
  providerDayCounts = new Map();
}

/** Test-only: set the shared provider counter for today (in-memory
 * only). Lets a test drive the shared-budget gate at the boundary
 * (999 vs 1000) without burning a thousand real requests. */
export function setProviderDayCountForTests(provider: string, count: number, ownerUid?: string | null): void {
  const today = pacificDayString();
  providerDayCounts.set(providerDayKey(provider, Date.now(), ownerUid), { day: today, count });
}

// ---------------------------------------------------------------------------
// A20 (L103): reserve-then-send. The budget check and the send are two
// separate steps, so two concurrent turns could both pass at 499/500
// and both send. Reserving increments the governing counter BEFORE the
// send (inside the serialised save chain, so two concurrent reserves
// cannot both see 499); a failed send refunds the reservation.
// ---------------------------------------------------------------------------

/** The governing daily counter for a key: Gemini counts against its
 * PROJECT total (the key's own usesToday, since the project total is
 * the sum of its keys' usesToday); Groq/OpenRouter count against the
 * shared provider counter; any other provider counts per key. */
function governingUsesToday(provider: string, entry: KeyStateEntry, ownerUid?: string | null): number {
  if (isSharedBudgetProvider(provider)) {
    const row = providerDayCounts.get(providerDayKey(provider, Date.now(), ownerUid));
    return row && row.day === pacificDayString() ? row.count : 0;
  }
  return entry.dayBucket === pacificDayString() ? entry.usesToday : 0;
}

/** Reserve one daily use for a key BEFORE sending. Returns false when
 * the governing budget is already exhausted (do not send). The
 * check+increment runs inside the serialised save chain, so concurrent
 * reserves serialize. On success, record the send with
 * recordKeySuccess(..., { alreadyReserved: true }) so the use is not
 * counted twice; on failure, call refundDailyUse. */
export async function reserveDailyUse(provider: string, apiKey: string, ownerUid?: string | null): Promise<boolean> {
  const task = saveQueue.then(async (): Promise<boolean> => {
    await loadEntries();
    const now = Date.now();
    const entry = getOrCreate(provider, apiKey, ownerUid);
    // R2-P3-S05-L4: a persisted-disabled (401) key must never reserve
    // a send, whatever the caller's in-memory stats believe — a
    // cross-account stats prune could revive it in selectBestKey,
    // and this gate is the last line before the provider call.
    if (entry.status === 'disabled') return false;
    const budget = dailyBudgetFor(provider);
    if (budget !== undefined) {
      if ((provider || '').toLowerCase() === 'gemini') {
        // Gemini: the project total governs (sum over the unit, same owner
        // only — another account's keys in the same project label do not
        // spend this account's budget).
        const unit = projectUnitKey(entry);
        const owner = normalizeOwnerUid(ownerUid);
        const today = pacificDayString(now);
        let total = 0;
        for (const e of entries.values()) {
          if (e.provider !== provider) continue;
          if (normalizeOwnerUid(e.ownerUid) !== owner) continue;
          if (projectUnitKey(e) !== unit) continue;
          if (e.dayBucket === today) total += e.usesToday;
        }
        if (total >= budget) return false;
      } else if (governingUsesToday(provider, entry, ownerUid) >= budget) {
        return false;
      }
    }
    rollDayBucket(entry, now);
    // Slice-05 L2: for a shared-budget provider the governing counter
    // is the provider counter — but the PER-KEY usesToday must move
    // too, or isKeyOverDailyBudget (the per-key gate) can never fire
    // for a Groq/OpenRouter key sent via the reserve path. The
    // already-reserved success path below must NOT bump it again.
    if (isSharedBudgetProvider(provider)) {
      bumpProviderDayCount(provider, now, ownerUid);
      entry.usesToday++;
    } else entry.usesToday++;
    entry.lastUsedAt = now;
    await writeKeyStateAtomic();
    return true;
  });
  saveQueue = task.then(() => undefined).catch(() => undefined);
  return task;
}

/** Refund one reserved use after a failed send (floor 0). A use that
 * was never reserved refunds nothing — the counter never goes below 0. */
export async function refundDailyUse(provider: string, apiKey: string, ownerUid?: string | null): Promise<void> {
  const task = saveQueue.then(async (): Promise<void> => {
    await loadEntries();
    const now = Date.now();
    if (isSharedBudgetProvider(provider)) {
      const key = providerDayKey(provider, now, ownerUid);
      const row = providerDayCounts.get(key);
      let changed = false;
      if (row && row.day === pacificDayString(now) && row.count > 0) {
        row.count--;
        changed = true;
      }
      // Slice-05 L2 (refund half): reserveDailyUse bumps the per-key
      // usesToday for shared-budget providers too, so a refund must
      // undo that half as well — otherwise a failed send leaves a
      // phantom per-key use behind.
      const entry = entries.get(mapKey(provider, keyFingerprint(apiKey), ownerUid));
      if (entry && entry.dayBucket === pacificDayString(now) && entry.usesToday > 0) {
        entry.usesToday--;
        changed = true;
      }
      if (changed) await writeKeyStateAtomic();
      return;
    }
    const entry = entries.get(mapKey(provider, keyFingerprint(apiKey), ownerUid));
    if (entry && entry.dayBucket === pacificDayString(now) && entry.usesToday > 0) {
      entry.usesToday--;
      await writeKeyStateAtomic();
    }
  });
  saveQueue = task.catch(() => {});
  return task;
}

/** A key's runtime status. 'limited' = daily (RPD) wall or invalid key;
 * 'cooldown' = short per-minute / transient park. Both clear on expiry. */
export type KeyStateStatus = 'live' | 'cooldown' | 'limited' | 'disabled';

/** Which per-minute/per-day budget the last 429 hit (null = none seen). */
export type KeyLimitKind = 'rpm' | 'tpm' | 'rpd' | null;

/** Phase 6 fills this in; the shape is defined now so later phases don't
 * reshape the file. */
export interface KeyLease {
  holder: string;
  expiresAt: number;
}

export interface KeyStateEntry {
  provider: string;
  /** Owner namespace: the Firebase Auth `uid` for per-user pool keys,
   * absent/'' for the shared/legacy namespace (env keys and pre-login
   * entries). Same value + different owner = different entry. */
  ownerUid?: string;
  /** Full SHA-256 hex of the key value — the lookup identity. Never log it. */
  fingerprint: string;
  status: KeyStateStatus;
  /** ms epoch until which the key is parked (0 = not parked). */
  cooldownUntil: number;
  limitKind: KeyLimitKind;
  /** Human label, never a raw 429. Null when no error is recorded. */
  lastError: string | null;
  lastSuccessAt: number;
  lastUsedAt: number;
  totalRequests: number;
  /** Successful uses in the current Pacific day (see dayBucket). */
  usesToday: number;
  /** Pacific-day string 'YYYY-MM-DD' (America/Los_Angeles) that usesToday
   * belongs to, so RPD accounting aligns with the midnight-Pacific park. */
  dayBucket: string;
  consecutiveFailures: number;
  disabledReason: string | null;
  /** Phase 5 fills this in (which Gemini project the key belongs to). */
  projectId?: string;
  /** Gmail/account group label (e.g. "team@gmail.com" or "gmail1") used
   * to interleave rotation and keep parallel coders on separate Gmails. */
  group?: string;
  /** Phase 6 fills this in (which agent holds the key right now). */
  lease?: KeyLease;
  /** First time this entry was seen — bounds pruning for entries that
   * were recorded (e.g. failed) but never successfully used. */
  firstSeenAt: number;
}

export type NormalizeKeyGroupResult =
  | { ok: true; group: string | undefined }
  | { ok: false; reason: string };

/** Validate + normalize an optional Gmail/account group label. Allows
 * email characters (`@`, `.`) alongside `[A-Za-z0-9_-]`, trimmed, max 64
 * chars. Blank/absent means ungrouped. */
export function normalizeKeyGroup(value: unknown): NormalizeKeyGroupResult {
  if (value === undefined || value === null) return { ok: true, group: undefined };
  if (typeof value !== 'string') return { ok: false, reason: 'Group label must be text.' };
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, group: undefined };
  if (trimmed.length > 64) return { ok: false, reason: 'Group label is too long — use at most 64 characters.' };
  if (!/^[A-Za-z0-9._@-]+$/.test(trimmed)) {
    return { ok: false, reason: 'Group label may only use letters, numbers, ".", "_", "@" and "-".' };
  }
  return { ok: true, group: trimmed };
}

/** What callers see: the stored entry plus a display-safe fingerprint
 * prefix. The full fingerprint stays the lookup key and is never logged. */
export interface KeyStateView extends KeyStateEntry {
  fingerprintPrefix: string;
}

const PRUNE_AFTER_MS = 30 * 24 * 3600 * 1000;
const INVALID_KEY_PARK_MS = 24 * 3600 * 1000;

/** SHA-256 hex fingerprint of a key value (the value itself is never
 * stored). Values are trimmed first — every pool trims on ingestion, so
 * the same key hashes the same everywhere. */
export function keyFingerprint(apiKey: string): string {
  return crypto.createHash('sha256').update((apiKey || '').trim()).digest('hex');
}

/** First 12 chars of a fingerprint — the most that may appear in output. */
export function fingerprintPrefix(fingerprint: string): string {
  return fingerprint.slice(0, 12);
}

/** Normalize a key-state owner: the Firebase Auth `uid` for per-user
 * pool keys, '' for the shared/legacy namespace (env keys, unsigned
 * callers, and every entry written before per-login pools existed).
 * Callers pass the uid only from the verified token, never from the
 * client. */
export function normalizeOwnerUid(value: string | null | undefined): string {
  return (value || '').trim();
}

/** Pacific-day string 'YYYY-MM-DD' in America/Los_Angeles. */
export function pacificDayString(nowMs = Date.now()): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(nowMs));
  const get = (t: string) => parts.find((x) => x.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** Effective status right now: a 'cooldown'/'limited' park whose
 * cooldownUntil has passed is live again — the stored row is left
 * untouched (no write on read), the derived view just says so. */
function effectiveStatus(entry: KeyStateEntry, now: number): KeyStateStatus {
  if (entry.status === 'disabled') return 'disabled';
  if (entry.cooldownUntil > now) return entry.status;
  return 'live';
}

function toView(entry: KeyStateEntry, now = Date.now()): KeyStateView {
  const status = effectiveStatus(entry, now);
  // An expired park carries no live error — don't show a stale label.
  const expired = status === 'live' && (entry.status === 'cooldown' || entry.status === 'limited');
  return {
    ...entry,
    status,
    limitKind: expired ? null : entry.limitKind,
    lastError: expired ? null : entry.lastError,
    fingerprintPrefix: fingerprintPrefix(entry.fingerprint),
  };
}

/** 'unknown' has no stored kind — the chain treats unknown 429s as RPM
 * (short-lived, rotate immediately), so the store does the same. */
function toStoredLimitKind(kind: RateLimitKind): Exclude<KeyLimitKind, null> {
  if (kind === 'tpm') return 'tpm';
  if (kind === 'rpd') return 'rpd';
  return 'rpm';
}

function normalizeRetryAfter(value: string | number | null | undefined): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) return null;
    return Math.min(value, 3600);
  }
  return parseRetryAfter(value);
}

// ---------------------------------------------------------------------------
// Load / save (lazy, one shared load promise — the keys.ts pattern)
// ---------------------------------------------------------------------------
type StoredFile = {
  version: 1;
  entries: Record<string, KeyStateEntry>;
  /** A20 (M88): persisted shared day-counters, keyed
   * `provider:<pacific-day>` (e.g. `groq:2026-12-02`). Same file as
   * the per-key entries, so the shared counts survive restarts. */
  providerDayCounts?: Record<string, { day: string; count: number }>;
};

let entries = new Map<string, KeyStateEntry>();
let entriesLoaded = false;
let entriesLoadPromise: Promise<void> | null = null;
/** A20 (M88): in-memory view of the shared day-counters above. */
let providerDayCounts = new Map<string, { day: string; count: number }>();

function mapKey(provider: string, fingerprint: string, ownerUid?: string | null): string {
  const owner = normalizeOwnerUid(ownerUid);
  return owner ? `${owner}:${provider}:${fingerprint}` : `${provider}:${fingerprint}`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

function normalizeEntry(raw: unknown): KeyStateEntry | null {
  if (!isRecord(raw)) return null;
  const provider = typeof raw.provider === 'string' ? raw.provider : '';
  const fingerprint = typeof raw.fingerprint === 'string' ? raw.fingerprint : '';
  if (!provider || !/^[0-9a-f]{64}$/.test(fingerprint)) return null;
  const now = Date.now();
  const leaseRaw = isRecord(raw.lease) ? raw.lease : null;
  const lease: KeyLease | undefined =
    leaseRaw && typeof leaseRaw.holder === 'string' && typeof leaseRaw.expiresAt === 'number'
      ? { holder: leaseRaw.holder, expiresAt: leaseRaw.expiresAt }
      : undefined;
  return {
    provider,
    ...(typeof raw.ownerUid === 'string' && raw.ownerUid ? { ownerUid: raw.ownerUid }
      // GIS-era entries stored the owner under `ownerSub` (a Google
      // sub, never equal to a Firebase uid). Carried forward as-is so
      // they stay namespaced under that unmatchable value instead of
      // collapsing into the shared namespace — a stale GIS-era
      // 401-disable must never disable the same value for everyone.
      : typeof (raw as Record<string, unknown>).ownerSub === 'string' && (raw as Record<string, unknown>).ownerSub ? { ownerUid: (raw as Record<string, unknown>).ownerSub as string } : {}),
    fingerprint,
    status: raw.status === 'cooldown' || raw.status === 'limited' || raw.status === 'disabled' ? raw.status : 'live',
    cooldownUntil: typeof raw.cooldownUntil === 'number' ? raw.cooldownUntil : 0,
    limitKind: raw.limitKind === 'rpm' || raw.limitKind === 'tpm' || raw.limitKind === 'rpd' ? raw.limitKind : null,
    // RAM S10: slice on load too — writers cap at 120, but a
    // hand-grown file used to load an unbounded lastError whole.
    lastError: typeof raw.lastError === 'string' ? scrubKeyMaterial(raw.lastError).slice(0, 120) : null,
    lastSuccessAt: typeof raw.lastSuccessAt === 'number' ? raw.lastSuccessAt : 0,
    lastUsedAt: typeof raw.lastUsedAt === 'number' ? raw.lastUsedAt : 0,
    totalRequests: typeof raw.totalRequests === 'number' ? raw.totalRequests : 0,
    usesToday: typeof raw.usesToday === 'number' ? raw.usesToday : 0,
    dayBucket: typeof raw.dayBucket === 'string' ? raw.dayBucket : '',
    consecutiveFailures: typeof raw.consecutiveFailures === 'number' ? raw.consecutiveFailures : 0,
    disabledReason: typeof raw.disabledReason === 'string' ? raw.disabledReason : null,
    projectId: typeof raw.projectId === 'string' ? raw.projectId : undefined,
    group: typeof raw.group === 'string' && normalizeKeyGroup(raw.group).ok ? raw.group.trim() || undefined : undefined,
    lease,
    firstSeenAt: typeof raw.firstSeenAt === 'number' ? raw.firstSeenAt : now,
  };
}

async function doLoadEntries(): Promise<void> {
  try {
    const raw = await fs.readFile(KEY_STATE_FILE, 'utf-8');
    let parsedEntries: Record<string, unknown> | null = null;
    let parsedProviderDayCounts: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || !isRecord(parsed.entries)) {
        throw new Error('key-state.json has no entries object');
      }
      parsedEntries = parsed.entries;
      parsedProviderDayCounts = isRecord(parsed.providerDayCounts) ? parsed.providerDayCounts : null;
    } catch (parseErr) {
      // D4 (same handling as router-keys.json / .secrets.json): a corrupt
      // store is preserved for inspection, never silently discarded, and
      // the store starts empty — boot must not crash on a bad file.
      const backup = `${KEY_STATE_FILE}.corrupt-${String(Date.now())}`;
      await fs.rename(KEY_STATE_FILE, backup).catch((e: unknown) => { console.error('[key-state] Could not preserve corrupt key-state.json as ' + backup + ':', e); });
      console.error(`[key-state] key-state.json is corrupt JSON — preserved as ${backup}, starting with an empty key-state store:`, parseErr);
      entries = new Map();
      entriesLoaded = true;
      return;
    }
    const next = new Map<string, KeyStateEntry>();
    // R4 M1: a key-state.json written before the scrub existed may
    // already hold a provider-echoed key in a lastError. normalizeEntry
    // scrubs it in memory; persist the cleaned entries so the secret
    // does not sit at rest until that key next fails or succeeds.
    // Best-effort only — a failed rewrite must never break the load.
    let scrubbedOnLoad = false;
    for (const [, v] of Object.entries(parsedEntries)) {
      const rawLastError = isRecord(v) && typeof v.lastError === 'string' ? v.lastError : null;
      if (rawLastError !== null && scrubKeyMaterial(rawLastError) !== rawLastError) scrubbedOnLoad = true;
      const entry = normalizeEntry(v);
      if (entry) next.set(mapKey(entry.provider, entry.fingerprint, entry.ownerUid), entry);
    }
    entries = next;
    // A20 (M88): load the shared provider day-counters from the same
    // file; stale (non-current-day) buckets read as 0 and are dropped.
    const nextCounts = new Map<string, { day: string; count: number }>();
    // R2-P2-S05-L7: stale-day counter rows read as 0 but were retained
    // forever (one row per owner/provider/day, rewritten on every
    // save). Drop non-current-day rows on load and persist the prune.
    let staleCountsDropped = false;
    if (parsedProviderDayCounts) {
      const today = pacificDayString();
      for (const [k, v] of Object.entries(parsedProviderDayCounts)) {
        if (!isRecord(v) || typeof v.day !== 'string' || typeof v.count !== 'number') continue;
        if (v.day !== today) { staleCountsDropped = true; continue; }
        nextCounts.set(k, { day: v.day, count: v.count });
      }
    }
    providerDayCounts = nextCounts;
    if (scrubbedOnLoad || staleCountsDropped) {
      // Slice-05 M1: write DIRECTLY, never via saveEntries() here.
      // saveEntries() chains on saveQueue, and this load can run
      // INSIDE a saveQueue task (reserveDailyUse / refundDailyUse run
      // their whole body inside saveQueue.then(...)) — awaiting
      // saveEntries() from there waits on saveQueue, which waits on
      // the outer task, which waits on this load: a circular wait
      // that never settles. The direct write is safe: entries and
      // providerDayCounts are already assigned above, and every other
      // writer awaits this load (entriesLoadPromise) before it can
      // save, so no concurrent save can interleave.
      await writeKeyStateAtomic().catch((e: unknown) => { console.error('[key-state] Could not rewrite key-state.json after scrubbing a stored lastError:', e); });
    }
  } catch {
    // No key-state file yet — start empty.
    entries = new Map();
    providerDayCounts = new Map();
  }
  entriesLoaded = true;
}

async function loadEntries(): Promise<void> {
  if (entriesLoaded) return;
  if (!entriesLoadPromise) entriesLoadPromise = doLoadEntries();
  await entriesLoadPromise;
}

// Atomic write — tmp file + rename (the writeSecretsAtomic pattern), so a
// crash mid-write can never leave a half-written key-state.json behind.
async function writeKeyStateAtomic(): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const file: StoredFile = {
    version: 1,
    entries: Object.fromEntries(entries),
    providerDayCounts: Object.fromEntries(providerDayCounts),
  };
  const tmp = `${KEY_STATE_FILE}.tmp-${String(process.pid)}`;
  // SEC-L4: key-state.json holds full SHA-256 fingerprints of every key
  // value — write it 0600 like the other secret stores (.secrets.json,
  // router-keys.json), not the default umask. The chmod after the
  // rename covers a pre-existing 0644 file.
  await fs.writeFile(tmp, JSON.stringify(file), { encoding: 'utf-8', mode: 0o600 }); // B14-M5: no pretty-print
  await fs.rename(tmp, KEY_STATE_FILE);
  await fs.chmod(KEY_STATE_FILE, 0o600).catch(() => {});
}

// Writes serialised through one in-process promise chain (the
// saveSecretsQueue pattern) — concurrent recorders cannot interleave.
let saveQueue: Promise<void> = Promise.resolve();
// B14-M5: coalescing — at most one queued write behind the in-flight
// one; N rapid saves collapse into <=2 full rewrites, and every
// waiter resolves when a write that started after its mutation lands
// (writeKeyStateAtomic snapshots state at write time).
let queuedSave: Promise<void> | null = null;

async function saveEntries(): Promise<void> {
  if (queuedSave) return queuedSave;
  const task = saveQueue.then(async () => {
    if (queuedSave === task) queuedSave = null;
    await writeKeyStateAtomic();
  });
  queuedSave = task;
  // The chain itself must never break on a failure — the caller still sees
  // the rejection via `task`, while the next save runs normally.
  saveQueue = task.catch(() => {});
  return task;
}

/** B20-H6: flush pending key-state writes on shutdown. */
export async function flushKeyStateWrites(): Promise<void> {
  await saveQueue.catch(() => undefined);
}

function getOrCreate(provider: string, apiKey: string, ownerUid?: string | null): KeyStateEntry {
  const fingerprint = keyFingerprint(apiKey);
  const key = mapKey(provider, fingerprint, ownerUid);
  let entry = entries.get(key);
  if (!entry) {
    const now = Date.now();
    const owner = normalizeOwnerUid(ownerUid);
    entry = {
      provider,
      ...(owner ? { ownerUid: owner } : {}),
      fingerprint,
      status: 'live',
      cooldownUntil: 0,
      limitKind: null,
      lastError: null,
      lastSuccessAt: 0,
      lastUsedAt: 0,
      totalRequests: 0,
      usesToday: 0,
      dayBucket: '',
      consecutiveFailures: 0,
      disabledReason: null,
      firstSeenAt: now,
    };
    entries.set(key, entry);
  }
  return entry;
}

/** Roll usesToday over when the Pacific day changes. */
function rollDayBucket(entry: KeyStateEntry, now: number): void {
  const today = pacificDayString(now);
  if (entry.dayBucket !== today) {
    entry.dayBucket = today;
    entry.usesToday = 0;
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Stored state for one key value, or null when never recorded. The
 * returned status is the effective status right now (an expired park
 * reads as 'live'). Never returns a key value. */
export async function getKeyState(provider: string, apiKey: string, ownerUid?: string | null): Promise<KeyStateView | null> {
  await loadEntries();
  const entry = entries.get(mapKey(provider, keyFingerprint(apiKey), ownerUid));
  return entry ? toView(entry) : null;
}

/** All stored key states (effective statuses), provider then fingerprint. */
export async function listKeyStates(ownerUid?: string | null): Promise<KeyStateView[]> {
  await loadEntries();
  const now = Date.now();
  const owner = ownerUid === undefined ? undefined : normalizeOwnerUid(ownerUid);
  return [...entries.values()]
    .filter((e) => owner === undefined || normalizeOwnerUid(e.ownerUid) === owner)
    .map((e) => toView(e, now))
    .sort((a, b) => a.provider.localeCompare(b.provider) || a.fingerprint.localeCompare(b.fingerprint));
}

/** False when the key is disabled, or its park has not expired yet. A key
 * never recorded is usable. */
export async function isKeyUsable(provider: string, apiKey: string, ownerUid?: string | null): Promise<boolean> {
  await loadEntries();
  const entry = entries.get(mapKey(provider, keyFingerprint(apiKey), ownerUid));
  if (!entry) return true;
  if (entry.status === 'disabled') return false;
  return entry.cooldownUntil <= Date.now();
}

export async function recordKeySuccess(
  provider: string,
  apiKey: string,
  opts: { alreadyReserved?: boolean; count?: number; preservePark?: boolean } = {},
  ownerUid?: string | null,
): Promise<KeyStateView> {
  await loadEntries();
  const now = Date.now();
  const entry = getOrCreate(provider, apiKey, ownerUid);
  rollDayBucket(entry, now);
  // R2-P2-S05-M2: a multi-round attempt delivers `count` requests.
  const count = Math.max(1, Math.floor(opts.count ?? 1));
  entry.totalRequests += count;
  // A20 (L103): a use reserved by reserveDailyUse before the send is
  // already in the budget counter — do not count it twice. A20 (M88):
  // a fresh success bumps the SHARED provider counter for Groq /
  // OpenRouter (org/account-wide budgets).
  if (!opts.alreadyReserved) {
    entry.usesToday += count;
    for (let i = 0; i < count; i++) bumpProviderDayCount(provider, now, ownerUid);
  }
  entry.lastSuccessAt = now;
  entry.lastUsedAt = now;
  entry.consecutiveFailures = 0;
  // Pass1 A02-M4: a verify-on-save success must not clear an
  // unexpired provider park.
  if (!(opts.preservePark && entry.cooldownUntil > now)) {
    entry.cooldownUntil = 0;
    entry.limitKind = null;
    entry.lastError = null;
  }
  // A success clears a 401/RPD park — but a manually disabled key stays
  // disabled until enableKey() is called.
  if (entry.status !== 'disabled' && entry.cooldownUntil <= now) entry.status = 'live';
  await saveEntries();
  return toView(entry, now);
}

/** R2-P2-S05-M2: count delivered requests whose daily uses were
 * already reserved (and kept) but whose attempt ultimately failed —
 * totalRequests only; usesToday/shared counters already hold the
 * kept reservations, and no success state (cooldown clear) is touched. */
export async function recordDeliveredUses(provider: string, apiKey: string, count: number, ownerUid?: string | null): Promise<void> {
  if (count <= 0) return;
  await loadEntries();
  const entry = getOrCreate(provider, apiKey, ownerUid);
  entry.totalRequests += Math.floor(count);
  entry.lastUsedAt = Date.now();
  await saveEntries();
}

export interface RecordKeyFailureOptions {
  /** HTTP status of the failure (401 / 429 / 5xx / undefined for network). */
  status?: number;
  /** Retry-After header value (seconds or HTTP date) or seconds. */
  retryAfter?: string | number | null;
  /** Provider error text — stored truncated to 120 chars, never a raw 429. */
  message?: string | null;
  /** Pre-classified budget kind (the orchestrator already classified it);
   * when omitted the kind is classified from status + message. */
  kind?: RateLimitKind;
}

/**
 * Failure rules — the router rules, mirrored exactly:
 *  - 401 → status 'disabled' PERMANENTLY (A20 M91: the guarantee lives
 *    in this primitive now, not in the callers — a 401 through
 *    recordKeyFailure alone used to park 24 h as 'limited' and revive
 *    the dead key. Callers' extra disableKey() is now a harmless
 *    no-op. The way back is enableKey() / a successful testApiKey via
 *    reenableIfDisabled, never a later turn success).
 *  - 429 + RPD → park until midnight Pacific, status 'limited'.
 *  - 429 RPM/TPM (unknown 429s count as RPM) → max(65, Retry-After) seconds.
 *  - anything else → 60 s cooldown.
 */
export async function recordKeyFailure(
  provider: string,
  apiKey: string,
  opts: RecordKeyFailureOptions = {},
  ownerUid?: string | null,
): Promise<KeyStateView> {
  await loadEntries();
  const now = Date.now();
  const entry = getOrCreate(provider, apiKey, ownerUid);
  const wasDisabled = entry.status === 'disabled';
  // Slice-05 L1: a manually disabled key's diagnostic fields are its
  // record of WHY it was disabled — the branches below overwrite
  // lastError / limitKind / cooldownUntil / disabledReason (e.g. a
  // 429-RPD failure would relabel it "daily limit — resets midnight
  // Pacific" with limitKind 'rpd'). Capture them now and restore them
  // below when the key was already disabled.
  const prevLastError = entry.lastError;
  const prevLimitKind = entry.limitKind;
  const prevCooldownUntil = entry.cooldownUntil;
  const prevDisabledReason = entry.disabledReason;
  entry.lastUsedAt = now;
  entry.consecutiveFailures++;
  const status = opts.status;
  if (isPermanentInvalidKeyError(status, opts.message)) {
    entry.status = 'disabled';
    entry.disabledReason = INVALID_KEY_MESSAGE;
    entry.limitKind = null;
    entry.cooldownUntil = now + INVALID_KEY_PARK_MS;
    entry.lastError = INVALID_KEY_MESSAGE;
  } else if (status === 429) {
    const kind = opts.kind ?? classifyRateLimit(status, opts.message ?? null);
    if (kind === 'rpd') {
      entry.status = 'limited';
      entry.limitKind = 'rpd';
      entry.cooldownUntil = nextMidnightPacificMs(now);
      entry.lastError = DAILY_LIMIT_MESSAGE;
    } else {
      const storedKind = toStoredLimitKind(kind);
      const waitSec = Math.max(65, normalizeRetryAfter(opts.retryAfter) ?? 0);
      entry.status = 'cooldown';
      entry.limitKind = storedKind;
      entry.cooldownUntil = now + waitSec * 1000;
      entry.lastError = limitLabel(storedKind, waitSec);
    }
  } else {
    entry.status = 'cooldown';
    entry.limitKind = null;
    entry.cooldownUntil = now + 60 * 1000;
    entry.lastError = opts.message ? scrubKeyMaterial(opts.message).slice(0, 120) : `HTTP ${String(status || 'error')}`;
  }
  // A failure never silently re-enables a manually disabled key — and
  // never rewrites its diagnostic fields either (Slice-05 L1): the
  // manual disable reason / last error / park stay as the disabler
  // left them, so the Keys tab shows why the key was disabled instead
  // of the latest transient failure.
  if (wasDisabled) {
    entry.status = 'disabled';
    entry.lastError = prevLastError;
    entry.limitKind = prevLimitKind;
    entry.cooldownUntil = prevCooldownUntil;
    entry.disabledReason = prevDisabledReason;
  }
  await saveEntries();
  return toView(entry, now);
}

/** Generic park: cooldown for durationSec with a human label. Used for
 * failures the caller already classified (network errors, 401s the
 * orchestrator handled as a plain cooldown). */
export async function recordKeyCooldown(
  provider: string,
  apiKey: string,
  durationSec: number,
  errorMsg?: string,
  ownerUid?: string | null,
): Promise<KeyStateView> {
  await loadEntries();
  const now = Date.now();
  const entry = getOrCreate(provider, apiKey, ownerUid);
  entry.lastUsedAt = now;
  entry.consecutiveFailures++;
  entry.cooldownUntil = now + Math.max(0, durationSec) * 1000;
  entry.lastError = errorMsg ? scrubKeyMaterial(errorMsg).slice(0, 120) : 'Rate limit or failure';
  if (entry.status !== 'disabled') entry.status = 'cooldown';
  await saveEntries();
  return toView(entry, now);
}

/** Attach a Gemini project id to a key (Phase 5 fills it in). */
export async function setProjectId(provider: string, apiKey: string, projectId: string | undefined, ownerUid?: string | null): Promise<KeyStateView> {
  await loadEntries();
  const entry = getOrCreate(provider, apiKey, ownerUid);
  if (projectId) entry.projectId = projectId;
  else delete entry.projectId;
  await saveEntries();
  return toView(entry);
}

/** Attach a normalized Gmail/account group label to a key. */
export async function setKeyGroup(provider: string, apiKey: string, group: string | undefined, ownerUid?: string | null): Promise<KeyStateView> {
  await loadEntries();
  const entry = getOrCreate(provider, apiKey, ownerUid);
  const norm = normalizeKeyGroup(group);
  if (norm.ok && norm.group) entry.group = norm.group;
  else delete entry.group;
  await saveEntries();
  return toView(entry);
}

// ---------------------------------------------------------------------------
// Phase 5: pool keyed by project
// ---------------------------------------------------------------------------
// Google's free quota is per Google Cloud PROJECT (500 Flash-Lite
// requests/day per project), not per key — the user's ~10 keys multiply
// quota only because each sits in its own project. A user-supplied
// projectId groups keys into one project unit; a key with no label is
// its own project unit. Groq (org-wide) and OpenRouter (account-wide)
// quotas are shared across ALL keys, so project grouping does not apply
// to them — their Phase 3 per-key check is the enforcement.

/** The project unit a key belongs to. Labelled keys share
 * `project:<id>`; an unlabeled key is its own unit (`key:<fingerprint>`),
 * so unlabeled keys never share a budget. Stable across pools and
 * restarts — it derives from the stored entry, not a pool id (the router
 * and orchestrator give the same value different pool ids). */
export function projectUnitKey(entry: { projectId?: string; fingerprint: string }): string {
  return entry.projectId ? `project:${entry.projectId}` : `key:${entry.fingerprint}`;
}

/** Stored project label for one key value, or undefined when unlabeled. */
export async function getProjectId(provider: string, apiKey: string, ownerUid?: string | null): Promise<string | undefined> {
  await loadEntries();
  return entries.get(mapKey(provider, keyFingerprint(apiKey), ownerUid))?.projectId;
}

/** Stored Gmail/account group label for one key value, or undefined. */
export async function getKeyGroup(provider: string, apiKey: string, ownerUid?: string | null): Promise<string | undefined> {
  await loadEntries();
  return entries.get(mapKey(provider, keyFingerprint(apiKey), ownerUid))?.group;
}

/** Total uses today (current Pacific day) across every key in the same
 * project unit as this key. A key never recorded contributes 0. */
export async function projectUsesToday(provider: string, apiKey: string, ownerUid?: string | null): Promise<number> {
  await loadEntries();
  const entry = entries.get(mapKey(provider, keyFingerprint(apiKey), ownerUid));
  if (!entry) return 0;
  const today = pacificDayString();
  const unit = projectUnitKey(entry);
  const owner = normalizeOwnerUid(ownerUid);
  let total = 0;
  for (const e of entries.values()) {
    if (e.provider !== provider) continue;
    if (normalizeOwnerUid(e.ownerUid) !== owner) continue;
    if (projectUnitKey(e) !== unit) continue;
    if (e.dayBucket === today) total += e.usesToday;
  }
  return total;
}

/** True when the key's PROJECT is at/over its provider's daily budget.
 * Gemini only — see the note above. A stale dayBucket never counts. */
export async function isProjectOverDailyBudget(provider: string, apiKey: string, ownerUid?: string | null): Promise<boolean> {
  if ((provider || '').toLowerCase() !== 'gemini') return false;
  const budget = dailyBudgetFor(provider);
  if (budget === undefined) return false;
  return (await projectUsesToday(provider, apiKey, ownerUid)) >= budget;
}

// ---------------------------------------------------------------------------
// Phase 6: key leasing
// ---------------------------------------------------------------------------
// A lease is a short reservation: a parallel coder holds one key for the
// length of its build step so two coders never share a key. Leases live
// in the persisted store, so a lease survives a restart — a crashed
// coder's lease expires by TTL instead of needing cleanup. Default TTL
// 10 min (a coder step times out at 90 s; 10 min covers retries). An
// expired lease is no lease at all. Only the holder may release.
export const KEY_LEASE_TTL_MS = 10 * 60 * 1000;

function liveLease(entry: KeyStateEntry, now: number): KeyLease | null {
  const lease = entry.lease;
  if (!lease) return null;
  if (lease.expiresAt <= now) return null;
  return lease;
}

/** Acquire a lease on a key (or refresh it when already held by the same
 * holder). Returns false when a live lease is held by another holder. */
export async function leaseKey(provider: string, apiKey: string, holder: string, ttlMs: number = KEY_LEASE_TTL_MS, ownerUid?: string | null, opts?: { ignoreCooldown?: boolean }): Promise<boolean> {
  await loadEntries();
  const entry = getOrCreate(provider, apiKey, ownerUid);
  const now = Date.now();
  if (entry.status === 'disabled' || (!opts?.ignoreCooldown && entry.cooldownUntil > now)) return false;
  const live = liveLease(entry, now);
  if (live && live.holder !== holder) return false;
  entry.lease = { holder, expiresAt: now + Math.max(1000, ttlMs) };
  await saveEntries();
  return true;
}

/** Release a lease. Only the holder may release it; another holder's
 * release is a no-op, as is releasing a key with no lease. */
export async function releaseKey(provider: string, apiKey: string, holder: string, ownerUid?: string | null): Promise<void> {
  await loadEntries();
  const entry = entries.get(mapKey(provider, keyFingerprint(apiKey), ownerUid));
  if (!entry || !entry.lease) return;
  if (entry.lease.holder !== holder) return;
  delete entry.lease;
  await saveEntries();
}

/** The live lease on a key, or null when unleased / expired. */
export async function getKeyLease(provider: string, apiKey: string, ownerUid?: string | null): Promise<KeyLease | null> {
  await loadEntries();
  const entry = entries.get(mapKey(provider, keyFingerprint(apiKey), ownerUid));
  if (!entry) return null;
  return liveLease(entry, Date.now());
}

/** Manually disable a key (e.g. known-dead key). Selection must skip it
 * until enableKey() is called; a later success does NOT re-enable it. */
export async function disableKey(provider: string, apiKey: string, reason: string, ownerUid?: string | null): Promise<KeyStateView> {
  await loadEntries();
  const entry = getOrCreate(provider, apiKey, ownerUid);
  entry.status = 'disabled';
  entry.disabledReason = reason;
  await saveEntries();
  return toView(entry);
}

export async function enableKey(provider: string, apiKey: string, ownerUid?: string | null): Promise<KeyStateView> {
  await loadEntries();
  const entry = getOrCreate(provider, apiKey, ownerUid);
  entry.status = 'live';
  entry.disabledReason = null;
  entry.cooldownUntil = 0;
  entry.limitKind = null;
  entry.lastError = null;
  await saveEntries();
  return toView(entry);
}

/** Phase 4B: re-enable a key ONLY when it is currently disabled — the way
 * back for a key disabled by a (possibly transient) 401, e.g. after the
 * user fixes the key and a successful testApiKey proves it works again.
 * A live key, a parked (cooldown/limited) key, or a never-recorded key is
 * untouched: no entry is created and nothing is written. Returns true
 * only when a disabled key was actually re-enabled. A normal turn success
 * (recordKeySuccess) deliberately does NOT call this — it must never
 * resurrect a key the user/system disabled. */
export async function reenableIfDisabled(provider: string, apiKey: string, ownerUid?: string | null): Promise<boolean> {
  await loadEntries();
  const entry = entries.get(mapKey(provider, keyFingerprint(apiKey), ownerUid));
  if (!entry || entry.status !== 'disabled') return false;
  entry.status = 'live';
  entry.disabledReason = null;
  entry.cooldownUntil = 0;
  entry.limitKind = null;
  entry.lastError = null;
  await saveEntries();
  return true;
}

/** Drop entries with no use in 30 days (last attempt, success or first
 * sighting — whichever is newest). Returns how many were dropped. */
export async function pruneKeyStates(nowMs = Date.now()): Promise<number> {
  await loadEntries();
  const cutoff = nowMs - PRUNE_AFTER_MS;
  let dropped = 0;
  for (const [key, entry] of [...entries]) {
    // Slice-05 M2: a 'disabled' (401) entry is the ONLY durable record
    // of that key being dead — the pool doc's disabled flag is never
    // set on a 401 and the dashboard-key save persists no disable.
    // A disabled key is never selected, so it is necessarily idle;
    // pruning it would resurrect it as 'live' on next sight and the
    // monthly 401 cycle would repeat. Disabled entries are never
    // pruned — only enableKey() / reenableIfDisabled() revive them.
    if (entry.status === 'disabled') continue;
    const lastActivity = Math.max(entry.lastUsedAt, entry.lastSuccessAt, entry.firstSeenAt);
    if (lastActivity < cutoff) {
      entries.delete(key);
      dropped++;
    }
  }
  // R2-P2-S05-L7: prune stale shared-counter rows too (see load).
  const today = pacificDayString(nowMs);
  for (const [key, row] of [...providerDayCounts]) {
    if (row.day !== today) {
      providerDayCounts.delete(key);
      dropped++;
    }
  }
  if (dropped) await saveEntries();
  return dropped;
}

/**
 * Test-only: drop the in-memory cache + load promise so the next call
 * re-reads data/key-state.json from disk — the proof harness uses this to
 * simulate a restart. Never call in production code.
 */
export function resetKeyStateCacheForTests(): void {
  entries = new Map();
  entriesLoaded = false;
  entriesLoadPromise = null;
  providerDayCounts = new Map();
}
