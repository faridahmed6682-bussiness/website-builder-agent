// FreeAI keyless free tier — admission caps (slice S3, design R04).
//
// CONTRACT (S1 codes against this):
//   freeTierEnabled(): boolean
//     True when at least one free-provider lane is configured
//     (freeProviders.ts registry: keyless lanes need no env, keyed
//     lanes need their server env key) and FREE_TIER_ENABLED is
//     not 'false' (also '0'/'no'/'off' disable — the R04 kill
//     switch spelling). No lane configured => byte-identical
//     pre-free-tier behaviour everywhere; callers must gate on this.
//   admitFreeTurn({ pairingId, ip, uid, isBuild })
//     -> { ok, reason?, code?, messageBn?, messageEn?,
//          retryAfterSeconds?, slotId? }
//     Checks EVERY cap (burst, concurrency, per-pairing / per-IP /
//     per-uid daily, global daily, tokens, awake budgets, upstream
//     breaker) peek-then-increment: a refused admission consumes no
//     budget. An admitted turn has its daily/burst counts reserved
//     immediately and HOLDS a concurrency slot (slotId).
//   recordFreeTurnUsage({ pairingId, ip, uid, tokens, ... })
//     Records token spend (and optionally measured durations) for an
//     admitted turn. It does NOT increment turn/build counts —
//     admitFreeTurn already reserved them, so calling record more
//     than once for token batches is safe. Passing slotId also
//     releases that concurrency slot (idempotent).
//   acquireFreeSlot(...) / releaseFreeSlot(slotId)
//     Concurrency choice (documented per task): admission and slot
//     acquisition are FOLDED — admitFreeTurn acquires the slot, so
//     the normal caller never calls acquireFreeSlot separately
//     (doing so would hold two slots). acquireFreeSlot is exported
//     only for a caller that needs a slot without daily accounting;
//     releaseFreeSlot(slotId) must run in a finally on every settle
//     path (done/error/cancel/timeout) or the slot leaks until
//     process restart. Release is idempotent.
//
// Owner/admin/own-key turns NEVER enter this module: admission only
// applies to free-tier turns. shouldApplyFreeTierCaps() below is the
// pure eligibility helper server.ts uses; the route derives
// owner/admin/own-key state server-side (never from the body).
//
// Persistence (R04 §2): daily counters survive sleep/restart. State
// lives in data/free-tier-usage.json (FREE_TIER_USAGE_FILE overrides,
// for tests/local) AND, when Firestore is configured, in the
// durable-registry mirror document `free-tier-usage` under
// nexus_users/{uid}/serverState/ — the same firestoreMirror pattern
// as pairings/session-owners (durableRegistries.ts), loaded lazily
// via dynamic import so importing this module stays light and
// cycle-free. ensureFreeTierCapsReady() hydrates the mirror
// (max-merge: counters are monotonic, a stale copy can never reset
// a budget); server.ts awaits it before admission. If Firestore is
// configured but hydration fails/times out, admission fails CLOSED
// (FREE_TIER_UPSTREAM_DOWN) rather than handing out a fresh daily
// budget — the owner path is unaffected either way. Mirror saves
// are gated until a load has succeeded, so an unread cloud record
// is never overwritten (the saveGatedMirror rule).
//
// Identities are HMAC-SHA256 hashed (salt: FREE_TIER_IDENTITY_SALT,
// else derived from FREEAI_API_TOKEN — set a stable salt so token
// rotation does not reset the day's identity buckets). Raw IPs,
// pairing ids and uids are never stored or logged. Day boundary is
// Asia/Dhaka midnight. Distinct identities/day are capped
// (FREE_TIER_MAX_IDENTITIES_DAY, default 10000); past the cap NEW
// identities are refused for the day (fail closed) instead of
// evicting existing counters.
//
// Rollout defaults are the R04 half values; every cap is
// env-tunable without a code change (see freeTierCapsConfig).
import fs from 'fs';
import path from 'path';
import crypto from 'node:crypto';
import type { CloudMirror } from './cloudMirror.ts';
import { hasAvailableFreeLane, isFreeTierConfigured, noteFreeProviderFailure, noteFreeProviderSuccess } from './freeProviders.ts';

export type FreeTierReason =
  | 'FREE_TIER_DAILY_CAP'
  | 'FREE_TIER_BUILD_CAP'
  | 'FREE_TIER_BUSY'
  | 'FREE_TIER_CLOSED_TODAY'
  | 'FREE_TIER_UPSTREAM_DOWN'
  | 'FREE_TIER_PAIRING_REQUIRED'
  | 'FREE_TIER_DISABLED';

export interface FreeTurnIdentity {
  pairingId?: string | null;
  ip?: string | null;
  uid?: string | null;
  isBuild?: boolean;
}

export interface FreeAdmission {
  ok: boolean;
  /** Same value as `code`; both are set so either spelling works. */
  reason?: FreeTierReason;
  code?: FreeTierReason;
  messageBn?: string;
  messageEn?: string;
  retryAfterSeconds?: number;
  /** Concurrency slot held by an admitted turn; release it in a
   * finally via releaseFreeSlot(slotId) (or recordFreeTurnUsage
   * with the same slotId). */
  slotId?: string;
}

export interface FreeTierCapsConfig {
  concurrency: number;
  dailyTurns: number;
  dailyBuilds: number;
  dailyTokens: number;
  pairingTurnsPerDay: number;
  pairingBuildsPerDay: number;
  pairingBurstPer10Min: number;
  ipTurnsPerDay: number;
  ipBuildsPerDay: number;
  ipBurstPer10Min: number;
  uidTurnsPerDay: number;
  uidBuildsPerDay: number;
  awakeApiMsPerDay: number;
  awakeWorkerMsPerDay: number;
  awakeMsPerMonth: number;
  awakeTailMs: number;
  maxIdentitiesPerDay: number;
}

/** R04 §9 cap-hit copy: Bengali first, reset time + own-key path,
 * never blames the visitor, never names IPs/bots/upstream. */
export const FREE_TIER_MESSAGES: Record<FreeTierReason, { bn: string; en: string }> = {
  FREE_TIER_DAILY_CAP: {
    bn: 'আজকের ফ্রি মেসেজ শেষ হয়ে গেছে। আগামীকাল (ঢাকার সময় রাত ১২টার পর) আবার ফ্রি ব্যবহার করতে পারবেন। এখনই চালিয়ে যেতে চাইলে নিজের ফ্রি API key যোগ করুন — তাহলে কোনো সীমা থাকবে না।',
    en: "Today's free messages are used up — they reset at midnight (Dhaka time), or add your own free API key for unlimited use.",
  },
  FREE_TIER_BUILD_CAP: {
    bn: 'আজকের ফ্রি ওয়েবসাইট বানানোর সীমা শেষ। চ্যাট এখনো চলবে, আর আগামীকাল (ঢাকার সময় রাত ১২টার পর) আবার ওয়েবসাইট বানাতে পারবেন। নিজের key যোগ করলে সীমা ছাড়াই বানাতে পারবেন।',
    en: "Today's free website builds are used up — chat still works, builds reset at midnight (Dhaka time), or add your own free API key for unlimited builds.",
  },
  FREE_TIER_BUSY: {
    bn: 'এখন অনেকেই ফ্রি সার্ভিস ব্যবহার করছেন, একটু ব্যস্ত আছে। ১–২ মিনিট পর আবার চেষ্টা করুন। নিজের ফ্রি key যোগ করলে অপেক্ষা ছাড়াই ব্যবহার করতে পারবেন।',
    en: 'The free service is busy right now — please try again in 1–2 minutes, or add your own free API key to skip the wait.',
  },
  FREE_TIER_CLOSED_TODAY: {
    bn: 'আজকের ফ্রি সার্ভিসের বাজেট শেষ হয়ে গেছে, আগামীকাল (ঢাকার সময় রাত ১২টার পর) আবার খুলবে। নিজের ফ্রি key যোগ করলে এখনই ব্যবহার করতে পারবেন।',
    en: "Today's free-service budget is used up — it reopens at midnight (Dhaka time), or add your own free API key to continue now.",
  },
  FREE_TIER_UPSTREAM_DOWN: {
    bn: 'ফ্রি সার্ভিস এখন সাময়িকভাবে বন্ধ আছে। কিছুক্ষণ পর চেষ্টা করুন, অথবা নিজের key যোগ করে এখনই চালিয়ে যান।',
    en: 'The free service is temporarily unavailable — please try again in a little while, or add your own key to continue now.',
  },
  FREE_TIER_PAIRING_REQUIRED: {
    bn: 'ফ্রি সার্ভিস শুরু করতে পেজটি একবার রিফ্রেশ করে আবার চেষ্টা করুন। নিজের ফ্রি key যোগ করলেও এখনই ব্যবহার করতে পারবেন।',
    en: 'Please refresh the page once to start the free service, or add your own free API key to continue now.',
  },
  FREE_TIER_DISABLED: {
    bn: 'ফ্রি সার্ভিস এখন সাময়িকভাবে বন্ধ আছে। কিছুক্ষণ পর চেষ্টা করুন, অথবা নিজের key যোগ করে এখনই চালিয়ে যান।',
    en: 'The free service is temporarily unavailable — please try again in a little while, or add your own key to continue now.',
  },
};

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** Half-rollout defaults (R04 §3); raise via env after a week of
 * metrics. Read fresh on every call so an env change + restart is
 * the only step needed to retune. */
export function freeTierCapsConfig(): FreeTierCapsConfig {
  return {
    concurrency: Math.floor(envNumber('FREE_TIER_CONCURRENCY', 1)),
    dailyTurns: Math.floor(envNumber('FREE_TIER_DAILY_TURNS', 100)),
    dailyBuilds: Math.floor(envNumber('FREE_TIER_DAILY_BUILDS', 20)),
    dailyTokens: Math.floor(envNumber('FREE_TIER_DAILY_TOKENS', 2_000_000)),
    pairingTurnsPerDay: Math.floor(envNumber('FREE_TIER_PAIRING_TURNS_DAY', 20)),
    pairingBuildsPerDay: Math.floor(envNumber('FREE_TIER_PAIRING_BUILDS_DAY', 3)),
    pairingBurstPer10Min: Math.floor(envNumber('FREE_TIER_PAIRING_BURST_10MIN', 4)),
    ipTurnsPerDay: Math.floor(envNumber('FREE_TIER_IP_TURNS_DAY', 60)),
    ipBuildsPerDay: Math.floor(envNumber('FREE_TIER_IP_BUILDS_DAY', 8)),
    ipBurstPer10Min: Math.floor(envNumber('FREE_TIER_IP_BURST_10MIN', 12)),
    uidTurnsPerDay: Math.floor(envNumber('FREE_TIER_UID_TURNS_DAY', 30)),
    uidBuildsPerDay: Math.floor(envNumber('FREE_TIER_UID_BUILDS_DAY', 5)),
    awakeApiMsPerDay: envNumber('FREE_TIER_AWAKE_HOURS_DAY', 2) * 3_600_000,
    awakeWorkerMsPerDay: envNumber('FREE_TIER_WORKER_HOURS_DAY', 0.5) * 3_600_000,
    awakeMsPerMonth: envNumber('FREE_TIER_AWAKE_HOURS_MONTH', 100) * 3_600_000,
    awakeTailMs: envNumber('FREE_TIER_AWAKE_TAIL_MS', 15 * 60_000),
    maxIdentitiesPerDay: Math.floor(envNumber('FREE_TIER_MAX_IDENTITIES_DAY', 10_000)),
  };
}

export function freeTierEnabled(): boolean {
  // Any configured lane enables the tier (keyless lanes included);
  // the kill switch and per-lane switches live in freeProviders.ts.
  return isFreeTierConfigured(process.env);
}

/** Pure eligibility helper for the route: caps apply ONLY to a
 * keyless non-owner non-admin turn while the tier is enabled.
 * Owner/admin/own-key turns bypass caps entirely and must never
 * burn free quota. */
export function shouldApplyFreeTierCaps(input: {
  enabled: boolean;
  isOwner: boolean;
  isAdmin: boolean;
  hasOwnKeys: boolean;
}): boolean {
  return input.enabled && !input.isOwner && !input.isAdmin && !input.hasOwnKeys;
}

// ---------------------------------------------------------------------------
// Dhaka day boundary
// ---------------------------------------------------------------------------

const dhakaFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Dhaka',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** YYYY-MM-DD in Asia/Dhaka for a timestamp. */
export function dhakaDayKey(nowMs: number): string {
  // en-CA renders YYYY-MM-DD; verify shape, fall back to UTC+6
  // arithmetic (Bangladesh has no DST) if a runtime differs.
  const rendered = dhakaFmt.format(new Date(nowMs));
  if (/^\d{4}-\d{2}-\d{2}$/.test(rendered)) return rendered;
  return new Date(nowMs + 6 * 3_600_000).toISOString().slice(0, 10);
}

function secondsUntilDhakaMidnight(nowMs: number): number {
  const day = dhakaDayKey(nowMs);
  // Dhaka midnight = 18:00 UTC on the previous UTC day.
  const [y, m, d] = day.split('-').map(Number);
  const nextMidnightUtcMs = Date.UTC(y, m - 1, d + 1) - 6 * 3_600_000;
  return Math.max(1, Math.ceil((nextMidnightUtcMs - nowMs) / 1000));
}

// ---------------------------------------------------------------------------
// Persisted state
// ---------------------------------------------------------------------------

interface IdentityUsage {
  turns: number;
  builds: number;
}

interface DayUsage {
  turns: number;
  builds: number;
  tokens: number;
  awakeApiMs: number;
  awakeWorkerMs: number;
  identities: Record<string, IdentityUsage>;
}

export interface FreeTierUsageState {
  version: 1;
  days: Record<string, DayUsage>;
  breakerUntilMs: number;
  /** HMAC fingerprint of the token that was revoked (401/403);
   * the tier stays self-disabled until the token changes. Never
   * the token itself. */
  upstreamDisabledFingerprint?: string;
  updatedAtMs: number;
}

function emptyDay(): DayUsage {
  return { turns: 0, builds: 0, tokens: 0, awakeApiMs: 0, awakeWorkerMs: 0, identities: {} };
}

function emptyState(): FreeTierUsageState {
  return { version: 1, days: {}, breakerUntilMs: 0, updatedAtMs: 0 };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function nonNeg(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

/** Strict-ish validator for the file / Firestore payload. Returns
 * null on a wrong shape (corrupt record reads as no record to the
 * mirror; the file loader fails closed instead — see loadState). */
export function validateFreeTierUsageState(value: unknown): FreeTierUsageState | null {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.days)) return null;
  const days: Record<string, DayUsage> = {};
  for (const [day, raw] of Object.entries(value.days)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !isRecord(raw) || !isRecord(raw.identities)) return null;
    const identities: Record<string, IdentityUsage> = {};
    for (const [key, entry] of Object.entries(raw.identities)) {
      if (!isRecord(entry)) return null;
      identities[key] = { turns: nonNeg(entry.turns), builds: nonNeg(entry.builds) };
    }
    days[day] = {
      turns: nonNeg(raw.turns),
      builds: nonNeg(raw.builds),
      tokens: nonNeg(raw.tokens),
      awakeApiMs: nonNeg(raw.awakeApiMs),
      awakeWorkerMs: nonNeg(raw.awakeWorkerMs),
      identities,
    };
  }
  const state: FreeTierUsageState = {
    version: 1,
    days,
    breakerUntilMs: nonNeg(value.breakerUntilMs),
    updatedAtMs: nonNeg(value.updatedAtMs),
  };
  if (typeof value.upstreamDisabledFingerprint === 'string' && value.upstreamDisabledFingerprint) {
    state.upstreamDisabledFingerprint = value.upstreamDisabledFingerprint;
  }
  return state;
}

/** Monotonic max-merge of two snapshots: counters only ever grow
 * within a day, so the larger value is the truth and a stale copy
 * (file vs cloud) can never reset a budget. */
export function mergeFreeTierUsageStates(
  a: FreeTierUsageState,
  b: FreeTierUsageState,
): FreeTierUsageState {
  const out = emptyState();
  out.breakerUntilMs = Math.max(a.breakerUntilMs, b.breakerUntilMs);
  out.updatedAtMs = Math.max(a.updatedAtMs, b.updatedAtMs);
  out.upstreamDisabledFingerprint =
    a.updatedAtMs >= b.updatedAtMs
      ? a.upstreamDisabledFingerprint ?? b.upstreamDisabledFingerprint
      : b.upstreamDisabledFingerprint ?? a.upstreamDisabledFingerprint;
  for (const src of [a, b]) {
    for (const [day, usage] of Object.entries(src.days)) {
      const target = out.days[day] ?? (out.days[day] = emptyDay());
      target.turns = Math.max(target.turns, usage.turns);
      target.builds = Math.max(target.builds, usage.builds);
      target.tokens = Math.max(target.tokens, usage.tokens);
      target.awakeApiMs = Math.max(target.awakeApiMs, usage.awakeApiMs);
      target.awakeWorkerMs = Math.max(target.awakeWorkerMs, usage.awakeWorkerMs);
      for (const [key, entry] of Object.entries(usage.identities)) {
        const t = target.identities[key] ?? (target.identities[key] = { turns: 0, builds: 0 });
        t.turns = Math.max(t.turns, entry.turns);
        t.builds = Math.max(t.builds, entry.builds);
      }
    }
  }
  return out;
}

let state: FreeTierUsageState | null = null;
let stateFileError = false;
let mirror: CloudMirror<FreeTierUsageState> | null = null;
let mirrorConfigured = false;
let mirrorHydrated = false;
let mirrorFailed = false;
let mirrorHydratePromise: Promise<boolean> | null = null;
let mirrorLastFailureMs = 0;
let pendingMirrorSave: Promise<void> | null = null;

function usageFilePath(): string {
  return process.env.FREE_TIER_USAGE_FILE || path.join(path.resolve(process.cwd(), 'data'), 'free-tier-usage.json');
}

function pruneOldDays(s: FreeTierUsageState, nowMs: number): void {
  // Keep 35 days (R04 §2): covers the monthly awake sum + audit.
  const cutoff = dhakaDayKey(nowMs - 35 * 86_400_000);
  s.days = Object.fromEntries(Object.entries(s.days).filter(([day]) => day >= cutoff));
}

function loadState(nowMs: number): FreeTierUsageState {
  if (state) return state;
  state = emptyState();
  try {
    const raw = fs.readFileSync(usageFilePath(), 'utf-8');
    const parsed = validateFreeTierUsageState(JSON.parse(raw) as unknown);
    if (!parsed) {
      // A corrupt counter file must not silently reset the day's
      // budgets: fail closed until the mirror recovers it or an
      // operator removes the file.
      stateFileError = true;
      console.error('[free-tier] Usage file is corrupt — free admission fails closed until it is repaired or removed.');
    } else {
      state = parsed;
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      stateFileError = true;
      console.error('[free-tier] Usage file unreadable — free admission fails closed.');
    }
  }
  pruneOldDays(state, nowMs);
  return state;
}

function persist(nowMs: number): void {
  const s = loadState(nowMs);
  s.updatedAtMs = nowMs;
  pruneOldDays(s, nowMs);
  try {
    const file = usageFilePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${String(process.pid)}`;
    fs.writeFileSync(tmp, JSON.stringify(s));
    fs.renameSync(tmp, file);
    stateFileError = false;
  } catch {
    // File write failed (read-only fs): the mirror below is the
    // durable copy on Render; in-memory counters still bind this
    // boot. Never throw into admission.
    console.error('[free-tier] Could not persist usage file (mirror/in-memory still bind).');
  }
  if (mirror && mirrorHydrated) {
    const snapshot = JSON.parse(JSON.stringify(s)) as FreeTierUsageState;
    pendingMirrorSave = mirror.save(snapshot, nowMs).catch(() => undefined);
  }
}

/** Hydrate the Firestore mirror (once, bounded, retry after a
 * 60 s cooldown). Returns true when counters are trustworthy:
 * file-only (no Firestore configured) or mirror hydrated. The
 * route awaits this before admission; admitFreeTurn itself is
 * synchronous and fails closed while a configured mirror is
 * unhydrated after a failed attempt. */
export async function ensureFreeTierCapsReady(nowMs: number = Date.now()): Promise<boolean> {
  loadState(nowMs);
  if (mirrorHydrated) return true;
  if (mirrorHydratePromise) return mirrorHydratePromise;
  if (mirrorFailed && nowMs - mirrorLastFailureMs < 60_000) return false;
  mirrorHydratePromise = (async (): Promise<boolean> => {
    try {
      const { firestoreMirror, saveGatedMirror } = await import('./durableRegistries.ts');
      const rawMirror = firestoreMirror<FreeTierUsageState>('free-tier-usage', validateFreeTierUsageState);
      if (!rawMirror) {
        // No Firestore configured (local/Termux): file is the home.
        mirrorConfigured = false;
        mirrorHydrated = true;
        return true;
      }
      mirrorConfigured = true;
      const gatedMirror = saveGatedMirror(rawMirror);
      if (!gatedMirror) throw new Error('free-tier mirror unavailable');
      mirror = gatedMirror;
      const loaded = await Promise.race([
        gatedMirror.load(),
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => { reject(new Error('free-tier mirror hydrate timeout')); }, 10_000);
        }),
      ]);
      if (loaded) {
        state = mergeFreeTierUsageStates(loadState(nowMs), loaded.data);
        stateFileError = false;
      }
      mirrorHydrated = true;
      mirrorFailed = false;
      // Never overwrite a corrupt local file with an empty state
      // when the cloud had no record to recover from: admission
      // stays fail-closed (stateFileError) until repaired.
      if (!stateFileError) persist(nowMs);
      return true;
    } catch {
      mirrorFailed = true;
      mirrorLastFailureMs = Date.now();
      console.error('[free-tier] Usage mirror hydrate failed — free admission fails closed until it recovers.');
      return false;
    } finally {
      mirrorHydratePromise = null;
    }
  })();
  return mirrorHydratePromise;
}

/** Flush pending mirror save (tests / graceful shutdown). */
export async function flushFreeTierCaps(): Promise<void> {
  if (pendingMirrorSave) await pendingMirrorSave;
}

// ---------------------------------------------------------------------------
// Identity hashing
// ---------------------------------------------------------------------------

function hashSalt(): string {
  // Stable operator salt preferred; otherwise derive from any
  // configured lane secret so keyless-only deployments with a
  // keyed lane still get a non-public salt. Set
  // FREE_TIER_IDENTITY_SALT so key rotation does not reset the
  // day's identity buckets.
  return process.env.FREE_TIER_IDENTITY_SALT
    || process.env.FREEAI_API_TOKEN
    || process.env.ZAI_API_KEY
    || process.env.AGNES_API_KEY
    || process.env.REQUESTY_API_KEY
    || process.env.CLOUDFLARE_WORKERS_AI_TOKEN
    || 'free-tier-no-token';
}

function hashIdentity(kind: 'p' | 'i' | 'u', value: string): string {
  const digest = crypto.createHmac('sha256', hashSalt()).update(`${kind}:${value}`).digest('hex');
  return `${kind}:${digest.slice(0, 32)}`;
}

function tokenFingerprint(): string {
  const token = process.env.FREEAI_API_TOKEN || '';
  return crypto.createHmac('sha256', 'free-tier-token-fingerprint').update(token).digest('hex').slice(0, 32);
}

interface HashedIdentity {
  pairing: string | null;
  ip: string;
  uid: string | null;
}

function hashTurnIdentity(input: FreeTurnIdentity): HashedIdentity {
  return {
    pairing: input.pairingId ? hashIdentity('p', input.pairingId) : null,
    ip: hashIdentity('i', input.ip && input.ip.trim() ? input.ip.trim() : 'unknown'),
    uid: input.uid ? hashIdentity('u', input.uid) : null,
  };
}

// ---------------------------------------------------------------------------
// In-memory burst + concurrency (dualThrottleCheck shape, R04 §1)
// ---------------------------------------------------------------------------

const BURST_WINDOW_MS = 10 * 60_000;
const BURST_MAX_ENTRIES = 5000;
const burstPairing = new Map<string, { windowStart: number; count: number }>();
const burstIp = new Map<string, { windowStart: number; count: number }>();

function burstPeek(
  map: Map<string, { windowStart: number; count: number }>,
  key: string,
  max: number,
  nowMs: number,
): number {
  const entry = map.get(key);
  if (entry && nowMs - entry.windowStart <= BURST_WINDOW_MS && entry.count >= max) {
    return Math.max(1, Math.ceil((entry.windowStart + BURST_WINDOW_MS - nowMs) / 1000));
  }
  return 0;
}

function burstIncrement(
  map: Map<string, { windowStart: number; count: number }>,
  key: string,
  nowMs: number,
): void {
  if (map.size > 1000) {
    for (const [k, v] of map) {
      if (nowMs - v.windowStart > BURST_WINDOW_MS) map.delete(k);
    }
  }
  const entry = map.get(key);
  if (!entry || nowMs - entry.windowStart > BURST_WINDOW_MS) {
    map.set(key, { windowStart: nowMs, count: 1 });
  } else {
    entry.count += 1;
  }
  while (map.size > BURST_MAX_ENTRIES) {
    let evicted = false;
    for (const k of map.keys()) {
      if (k === key) continue;
      map.delete(k);
      evicted = true;
      break;
    }
    if (!evicted) break;
  }
}

interface FreeSlot {
  pairing: string | null;
  ip: string;
  uid: string | null;
  isBuild: boolean;
  startedAtMs: number;
}

const activeSlots = new Map<string, FreeSlot>();
let ownerActiveCount = 0;
let lastOwnerActivityMs = 0;
let awakeSegmentStartedMs: number | null = null;
let awakeSegmentDay: string | null = null;
let lastWorkerEndedMs = 0;
const refusalCounts = new Map<FreeTierReason, number>();

function refuse(reason: FreeTierReason, retryAfterSeconds?: number): FreeAdmission {
  refusalCounts.set(reason, (refusalCounts.get(reason) ?? 0) + 1);
  const msg = FREE_TIER_MESSAGES[reason];
  return {
    ok: false,
    reason,
    code: reason,
    messageBn: msg.bn,
    messageEn: msg.en,
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
  };
}

function dayUsage(s: FreeTierUsageState, day: string): DayUsage {
  return s.days[day] ?? (s.days[day] = emptyDay());
}

function monthAwakeMs(s: FreeTierUsageState, day: string): number {
  const month = day.slice(0, 7);
  let total = 0;
  for (const [d, usage] of Object.entries(s.days)) {
    if (d.startsWith(month)) total += usage.awakeApiMs + usage.awakeWorkerMs;
  }
  return total;
}

function closeAwakeSegment(nowMs: number, chargeTail: boolean, cfg: FreeTierCapsConfig): void {
  if (awakeSegmentStartedMs === null) return;
  const s = loadState(nowMs);
  const day = dayUsage(s, awakeSegmentDay ?? dhakaDayKey(nowMs));
  day.awakeApiMs += Math.max(0, nowMs - awakeSegmentStartedMs) + (chargeTail ? cfg.awakeTailMs : 0);
  awakeSegmentStartedMs = null;
  awakeSegmentDay = null;
  persist(nowMs);
}

/** Owner turn started: free builds stop being admitted beside it
 * (R04 owner priority) and any free-awake segment closes without
 * tail — from here the service would be awake anyway. */
export function noteFreeTierOwnerTurnStart(nowMs: number = Date.now()): void {
  ownerActiveCount += 1;
  lastOwnerActivityMs = nowMs;
  closeAwakeSegment(nowMs, false, freeTierCapsConfig());
}

export function noteFreeTierOwnerTurnEnd(nowMs: number = Date.now()): void {
  ownerActiveCount = Math.max(0, ownerActiveCount - 1);
  lastOwnerActivityMs = nowMs;
}

/** Any owner API activity (awake accounting only). */
export function noteFreeTierOwnerActivity(nowMs: number = Date.now()): void {
  lastOwnerActivityMs = nowMs;
  closeAwakeSegment(nowMs, false, freeTierCapsConfig());
}

function concurrencyRefusal(
  hashed: HashedIdentity,
  isBuild: boolean,
  cfg: FreeTierCapsConfig,
): FreeAdmission | null {
  if (isBuild && ownerActiveCount > 0) return refuse('FREE_TIER_BUSY', 60);
  if (activeSlots.size >= cfg.concurrency) return refuse('FREE_TIER_BUSY', 90);
  let pairingActive = 0;
  let ipActive = 0;
  let uidActive = 0;
  for (const slot of activeSlots.values()) {
    if (hashed.pairing && slot.pairing === hashed.pairing) pairingActive += 1;
    if (slot.ip === hashed.ip) ipActive += 1;
    if (hashed.uid && slot.uid === hashed.uid) uidActive += 1;
  }
  if (pairingActive >= 1 || uidActive >= 1 || ipActive >= 2) {
    return refuse('FREE_TIER_BUSY', 60);
  }
  return null;
}

function takeSlot(hashed: HashedIdentity, isBuild: boolean, nowMs: number, cfg: FreeTierCapsConfig): string {
  const slotId = crypto.randomBytes(12).toString('hex');
  const wasIdle = activeSlots.size === 0;
  activeSlots.set(slotId, {
    pairing: hashed.pairing,
    ip: hashed.ip,
    uid: hashed.uid,
    isBuild,
    startedAtMs: nowMs,
  });
  // Awake clock (R04 §4): starts only when this turn is what keeps
  // the API service awake — no owner activity in the previous
  // tail window and no owner turn running.
  if (
    wasIdle &&
    awakeSegmentStartedMs === null &&
    ownerActiveCount === 0 &&
    nowMs - lastOwnerActivityMs > cfg.awakeTailMs
  ) {
    awakeSegmentStartedMs = nowMs;
    awakeSegmentDay = dhakaDayKey(nowMs);
  }
  return slotId;
}

/** Slot-only acquisition (no daily accounting). Normal callers use
 * admitFreeTurn, which folds this in — see the file header. */
export function acquireFreeSlot(
  input: FreeTurnIdentity,
  opts?: { nowMs?: number },
): FreeAdmission {
  const nowMs = opts?.nowMs ?? Date.now();
  if (!freeTierEnabled()) return refuse('FREE_TIER_DISABLED');
  if (!input.pairingId) return refuse('FREE_TIER_PAIRING_REQUIRED');
  const cfg = freeTierCapsConfig();
  const hashed = hashTurnIdentity(input);
  const blocked = concurrencyRefusal(hashed, input.isBuild === true, cfg);
  if (blocked) return blocked;
  return { ok: true, slotId: takeSlot(hashed, input.isBuild === true, nowMs, cfg) };
}

/** Release a slot (idempotent). Accepts a slotId, or an identity
 * (releases its oldest matching slot). Closing the last slot
 * charges the awake segment + sleep tail to the free tier. */
export function releaseFreeSlot(
  slotIdOrIdentity: string | FreeTurnIdentity | null | undefined,
  opts?: { nowMs?: number },
): boolean {
  const nowMs = opts?.nowMs ?? Date.now();
  let slotId: string | null = null;
  if (typeof slotIdOrIdentity === 'string') {
    slotId = slotIdOrIdentity;
  } else if (slotIdOrIdentity && typeof slotIdOrIdentity === 'object') {
    const hashed = hashTurnIdentity(slotIdOrIdentity);
    for (const [id, slot] of activeSlots) {
      if (hashed.pairing && slot.pairing === hashed.pairing) { slotId = id; break; }
    }
  }
  if (!slotId || !activeSlots.has(slotId)) return false;
  activeSlots.delete(slotId);
  if (activeSlots.size === 0) {
    closeAwakeSegment(nowMs, true, freeTierCapsConfig());
  }
  return true;
}

// ---------------------------------------------------------------------------
// Admission
// ---------------------------------------------------------------------------

export function admitFreeTurn(
  input: FreeTurnIdentity,
  opts?: { nowMs?: number },
): FreeAdmission {
  const nowMs = opts?.nowMs ?? Date.now();
  if (!freeTierEnabled()) return refuse('FREE_TIER_DISABLED');
  // Cookie-less legacy must never enter owner scope via the free
  // tier (R03 §1.3): the route mints a non-owner visitor pairing
  // first; a direct caller without one is refused here.
  if (!input.pairingId) return refuse('FREE_TIER_PAIRING_REQUIRED');

  const cfg = freeTierCapsConfig();
  const s = loadState(nowMs);
  if (stateFileError) return refuse('FREE_TIER_CLOSED_TODAY', secondsUntilDhakaMidnight(nowMs));
  if (mirrorConfigured && !mirrorHydrated) {
    return refuse('FREE_TIER_UPSTREAM_DOWN', 120);
  }
  // Legacy FreeAI upstream breaker / token self-disable: these
  // close admission only when NO lane is available. With other
  // lanes up, per-lane circuit breakers (freeProviders.ts) carry
  // the failure and the tier stays open on the surviving lanes.
  if (!hasAvailableFreeLane(process.env, input.isBuild ? 'coding' : 'chat', nowMs)) {
    if (s.upstreamDisabledFingerprint && s.upstreamDisabledFingerprint === tokenFingerprint()) {
      return refuse('FREE_TIER_UPSTREAM_DOWN', 300);
    }
    if (s.breakerUntilMs > nowMs) {
      return refuse('FREE_TIER_UPSTREAM_DOWN', Math.ceil((s.breakerUntilMs - nowMs) / 1000));
    }
    return refuse('FREE_TIER_UPSTREAM_DOWN', 120);
  }

  const isBuild = input.isBuild === true;
  const hashed = hashTurnIdentity(input);
  const dayKey = dhakaDayKey(nowMs);
  const day = dayUsage(s, dayKey);
  const untilMidnight = secondsUntilDhakaMidnight(nowMs);

  // Burst (peek both buckets; a refusal consumes neither).
  const burstRetry = Math.max(
    burstPeek(burstPairing, hashed.pairing as string, cfg.pairingBurstPer10Min, nowMs),
    burstPeek(burstIp, hashed.ip, cfg.ipBurstPer10Min, nowMs),
  );
  if (burstRetry > 0) return refuse('FREE_TIER_BUSY', burstRetry);

  // Concurrency / owner priority.
  const blocked = concurrencyRefusal(hashed, isBuild, cfg);
  if (blocked) return blocked;

  // Daily identity buckets — every applicable bucket must pass.
  const buckets: Array<{ key: string; turnsCap: number; buildsCap: number }> = [
    { key: hashed.pairing as string, turnsCap: cfg.pairingTurnsPerDay, buildsCap: cfg.pairingBuildsPerDay },
    { key: hashed.ip, turnsCap: cfg.ipTurnsPerDay, buildsCap: cfg.ipBuildsPerDay },
  ];
  if (hashed.uid) {
    buckets.push({ key: hashed.uid, turnsCap: cfg.uidTurnsPerDay, buildsCap: cfg.uidBuildsPerDay });
  }
  for (const bucket of buckets) {
    const usage = Object.prototype.hasOwnProperty.call(day.identities, bucket.key) ? day.identities[bucket.key] : undefined;
    if (usage && usage.turns >= bucket.turnsCap) {
      return refuse('FREE_TIER_DAILY_CAP', untilMidnight);
    }
    if (isBuild && usage && usage.builds >= bucket.buildsCap) {
      return refuse('FREE_TIER_BUILD_CAP', untilMidnight);
    }
  }

  // Fail closed at the distinct-identity cap (never evict).
  const newIdentities = buckets.filter((b) => !(b.key in day.identities)).length;
  if (Object.keys(day.identities).length + newIdentities > cfg.maxIdentitiesPerDay) {
    return refuse('FREE_TIER_CLOSED_TODAY', untilMidnight);
  }

  // Global daily caps.
  if (day.turns >= cfg.dailyTurns) return refuse('FREE_TIER_CLOSED_TODAY', untilMidnight);
  if (isBuild && day.builds >= cfg.dailyBuilds) {
    return refuse('FREE_TIER_BUILD_CAP', untilMidnight);
  }
  if (day.tokens >= cfg.dailyTokens) return refuse('FREE_TIER_CLOSED_TODAY', untilMidnight);

  // Awake budgets (projected with the sleep tail this turn causes).
  const segmentProjectedMs =
    awakeSegmentStartedMs !== null
      ? nowMs - awakeSegmentStartedMs + cfg.awakeTailMs
      : ownerActiveCount === 0 && nowMs - lastOwnerActivityMs > cfg.awakeTailMs
        ? cfg.awakeTailMs
        : 0;
  if (day.awakeApiMs + segmentProjectedMs > cfg.awakeApiMsPerDay) {
    return refuse('FREE_TIER_CLOSED_TODAY', untilMidnight);
  }
  if (monthAwakeMs(s, dayKey) + segmentProjectedMs > cfg.awakeMsPerMonth) {
    return refuse('FREE_TIER_CLOSED_TODAY', untilMidnight);
  }

  // Admitted: reserve counts, burst and the concurrency slot.
  day.turns += 1;
  if (isBuild) day.builds += 1;
  for (const bucket of buckets) {
    const usage = day.identities[bucket.key] ?? (day.identities[bucket.key] = { turns: 0, builds: 0 });
    usage.turns += 1;
    if (isBuild) usage.builds += 1;
  }
  burstIncrement(burstPairing, hashed.pairing as string, nowMs);
  burstIncrement(burstIp, hashed.ip, nowMs);
  const slotId = takeSlot(hashed, isBuild, nowMs, cfg);
  persist(nowMs);
  return { ok: true, slotId };
}

/** A chat turn that escalates into a build mid-turn counts against
 * the build budget at escalation time (R04 §3). Increments build
 * counters only (the turn was already counted at admission). */
export function recordFreeBuildEscalation(
  input: FreeTurnIdentity,
  opts?: { nowMs?: number },
): FreeAdmission {
  const nowMs = opts?.nowMs ?? Date.now();
  if (!freeTierEnabled()) return refuse('FREE_TIER_DISABLED');
  if (!input.pairingId) return refuse('FREE_TIER_PAIRING_REQUIRED');
  const cfg = freeTierCapsConfig();
  const s = loadState(nowMs);
  const day = dayUsage(s, dhakaDayKey(nowMs));
  const hashed = hashTurnIdentity(input);
  const untilMidnight = secondsUntilDhakaMidnight(nowMs);
  const buckets: Array<{ key: string; buildsCap: number }> = [
    { key: hashed.pairing as string, buildsCap: cfg.pairingBuildsPerDay },
    { key: hashed.ip, buildsCap: cfg.ipBuildsPerDay },
  ];
  if (hashed.uid) buckets.push({ key: hashed.uid, buildsCap: cfg.uidBuildsPerDay });
  for (const bucket of buckets) {
    const usage = Object.prototype.hasOwnProperty.call(day.identities, bucket.key) ? day.identities[bucket.key] : undefined;
    if (usage && usage.builds >= bucket.buildsCap) {
      return refuse('FREE_TIER_BUILD_CAP', untilMidnight);
    }
  }
  if (day.builds >= cfg.dailyBuilds) return refuse('FREE_TIER_BUILD_CAP', untilMidnight);
  day.builds += 1;
  for (const bucket of buckets) {
    const usage = day.identities[bucket.key] ?? (day.identities[bucket.key] = { turns: 0, builds: 0 });
    usage.builds += 1;
  }
  persist(nowMs);
  return { ok: true };
}

export interface FreeTurnUsage extends FreeTurnIdentity {
  tokens?: number;
  /** Measured API-side duration. Ignored for awake accounting when
   * slotId is passed (the awake segment already measures it);
   * otherwise added to today's free-awake time. */
  durationMs?: number;
  /** Measured worker (verify) duration; charged to the worker
   * awake budget, plus one sleep tail per isolated wake. */
  workerDurationMs?: number;
  slotId?: string;
}

export function recordFreeTurnUsage(
  input: FreeTurnUsage,
  opts?: { nowMs?: number },
): void {
  const nowMs = opts?.nowMs ?? Date.now();
  const cfg = freeTierCapsConfig();
  const s = loadState(nowMs);
  const day = dayUsage(s, dhakaDayKey(nowMs));
  let changed = false;
  if (typeof input.tokens === 'number' && Number.isFinite(input.tokens) && input.tokens > 0) {
    day.tokens += Math.floor(input.tokens);
    changed = true;
  }
  if (!input.slotId && typeof input.durationMs === 'number' && input.durationMs > 0) {
    day.awakeApiMs += Math.floor(input.durationMs);
    changed = true;
  }
  if (typeof input.workerDurationMs === 'number' && input.workerDurationMs > 0) {
    const isolatedWake = nowMs - lastWorkerEndedMs > cfg.awakeTailMs;
    day.awakeWorkerMs += Math.floor(input.workerDurationMs) + (isolatedWake ? cfg.awakeTailMs : 0);
    lastWorkerEndedMs = nowMs;
    changed = true;
  }
  if (changed) persist(nowMs);
  if (input.slotId) releaseFreeSlot(input.slotId, { nowMs });
}

/** Whether a free verify may wake the worker today (R04 §6: when
 * the worker awake budget is spent, builds still run, verify is
 * skipped). The empty-queue / no-owner-turn checks live with the
 * verify caller. */
export function freeTierWorkerBudgetAvailable(opts?: { nowMs?: number }): boolean {
  const nowMs = opts?.nowMs ?? Date.now();
  const cfg = freeTierCapsConfig();
  const s = loadState(nowMs);
  const day = dayUsage(s, dhakaDayKey(nowMs));
  return day.awakeWorkerMs + cfg.awakeTailMs <= cfg.awakeWorkerMsPerDay;
}

// ---------------------------------------------------------------------------
// Upstream failure handling (R04 §7) — S1 calls these on FreeAI errors.
// ---------------------------------------------------------------------------

/** 429 opens the global breaker for clamp(Retry-After, 5m, 60m);
 * 401/403 self-disables the tier until the token changes. There is
 * never a fallback to owner keys — that is S1's routing invariant;
 * this only stops admission so visitors get the honest message. */
export function noteFreeTierUpstreamFailure(
  input: { status?: number; retryAfterSeconds?: number },
  opts?: { nowMs?: number },
): void {
  const nowMs = opts?.nowMs ?? Date.now();
  // Keep the FreeAI lane's circuit breaker in sync so lane
  // availability (admission/status) reflects this failure.
  noteFreeProviderFailure('freeai', input, process.env, nowMs);
  const s = loadState(nowMs);
  if (input.status === 401 || input.status === 403) {
    s.upstreamDisabledFingerprint = tokenFingerprint();
    console.error('[free-tier] Upstream rejected the server token — free tier self-disabled until the token is rotated. Owner path unaffected.');
    persist(nowMs);
    return;
  }
  if (input.status === 429) {
    const retryMs = (input.retryAfterSeconds ?? 0) * 1000;
    const cooldownMs = Math.min(Math.max(retryMs, 5 * 60_000), 60 * 60_000);
    s.breakerUntilMs = Math.max(s.breakerUntilMs, nowMs + cooldownMs);
    persist(nowMs);
  }
}

export function noteFreeTierUpstreamSuccess(opts?: { nowMs?: number }): void {
  const nowMs = opts?.nowMs ?? Date.now();
  noteFreeProviderSuccess('freeai');
  const s = loadState(nowMs);
  if (s.breakerUntilMs > 0 && s.breakerUntilMs <= nowMs) {
    s.breakerUntilMs = 0;
    persist(nowMs);
  }
}

/** Secret-free status snapshot (hashed identities are not exposed;
 * only totals). For logs/dashboard. */
export function freeTierUsageSnapshot(opts?: { nowMs?: number }): {
  enabled: boolean;
  day: string;
  turns: number;
  builds: number;
  tokens: number;
  awakeApiMs: number;
  awakeWorkerMs: number;
  monthAwakeMs: number;
  identitiesToday: number;
  activeFreeTurns: number;
  breakerUntilMs: number;
  refusals: Record<string, number>;
  config: FreeTierCapsConfig;
} {
  const nowMs = opts?.nowMs ?? Date.now();
  const s = loadState(nowMs);
  const dayKey = dhakaDayKey(nowMs);
  const day = s.days[dayKey] ?? emptyDay();
  return {
    enabled: freeTierEnabled(),
    day: dayKey,
    turns: day.turns,
    builds: day.builds,
    tokens: day.tokens,
    awakeApiMs: day.awakeApiMs,
    awakeWorkerMs: day.awakeWorkerMs,
    monthAwakeMs: monthAwakeMs(s, dayKey),
    identitiesToday: Object.keys(day.identities).length,
    activeFreeTurns: activeSlots.size,
    breakerUntilMs: s.breakerUntilMs,
    refusals: Object.fromEntries(refusalCounts),
    config: freeTierCapsConfig(),
  };
}

/** Public, secret-free per-visitor status for GET
 * /api/free-tier/status (integration): availability verdict plus
 * this identity's remaining free messages today. `available` is
 * false when the tier is disabled (token unset / kill switch),
 * the upstream breaker is open, the token was revoked, the usage
 * file is corrupt, or a global daily budget (turns/tokens/awake)
 * is spent — the UI must never promise a closed tier. Identity
 * buckets are read by hash only; nothing raw is returned. A
 * caller with no pairing yet still gets the global verdict and
 * the pairing daily limit (remaining counts the IP/uid buckets
 * that already exist, else the full limit). */
export function freeTierVisitorStatus(
  identity: FreeTurnIdentity,
  opts?: { nowMs?: number },
): {
  available: boolean;
  dailyLimit: number;
  remainingToday: number;
  resetsAt: string;
} {
  const nowMs = opts?.nowMs ?? Date.now();
  const cfg = freeTierCapsConfig();
  const resetsAt = new Date(nowMs + secondsUntilDhakaMidnight(nowMs) * 1000).toISOString();
  const dailyLimit = identity.uid ? cfg.uidTurnsPerDay : cfg.pairingTurnsPerDay;
  if (!freeTierEnabled()) {
    return { available: false, dailyLimit, remainingToday: 0, resetsAt };
  }
  const s = loadState(nowMs);
  const day = s.days[dhakaDayKey(nowMs)] ?? emptyDay();
  const closed =
    stateFileError ||
    (mirrorConfigured && !mirrorHydrated) ||
    !hasAvailableFreeLane(process.env, 'chat', nowMs) ||
    day.turns >= cfg.dailyTurns ||
    day.tokens >= cfg.dailyTokens ||
    day.awakeApiMs >= cfg.awakeApiMsPerDay;
  const hashed = hashTurnIdentity(identity);
  const buckets: Array<{ key: string | null; cap: number }> = [
    { key: hashed.pairing, cap: cfg.pairingTurnsPerDay },
    { key: hashed.ip, cap: cfg.ipTurnsPerDay },
    { key: hashed.uid, cap: cfg.uidTurnsPerDay },
  ];
  let remainingToday = dailyLimit;
  for (const bucket of buckets) {
    if (!bucket.key) continue;
    const used = day.identities[bucket.key]?.turns ?? 0;
    remainingToday = Math.min(remainingToday, Math.max(0, bucket.cap - used));
  }
  return { available: !closed, dailyLimit, remainingToday, resetsAt };
}

/** Test-only: drop all in-memory state so the next call reloads
 * from the usage file (restart simulation). Production never
 * calls this. */
export function resetFreeTierCapsForTests(): void {
  state = null;
  stateFileError = false;
  mirror = null;
  mirrorConfigured = false;
  mirrorHydrated = false;
  mirrorFailed = false;
  mirrorHydratePromise = null;
  mirrorLastFailureMs = 0;
  pendingMirrorSave = null;
  burstPairing.clear();
  burstIp.clear();
  activeSlots.clear();
  ownerActiveCount = 0;
  lastOwnerActivityMs = 0;
  awakeSegmentStartedMs = null;
  awakeSegmentDay = null;
  lastWorkerEndedMs = 0;
  refusalCounts.clear();
}
