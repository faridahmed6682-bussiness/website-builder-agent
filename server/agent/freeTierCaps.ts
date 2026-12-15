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
//     NO TURN LIMIT (owner order 2026-12-14: "টার্নের কোনো লিমিট
//     থাকবেনা"): no global/per-pairing/per-IP/per-uid daily turn
//     or build counts, no burst turn caps, no daily token or
//     awake budget stops a turn. Admission checks only: tier
//     enabled (kill switch), non-legacy pairing, a lane available
//     (per-lane breakers), concurrency 1 (RAM), and owner
//     priority (no free build beside an owner turn). Counters
//     below are metrics only and never refuse a turn. An admitted
//     turn HOLDS a concurrency slot (slotId).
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
import { throttleIpKey } from './auditPass1Guards.ts';
import type { CloudMirror } from './cloudMirror.ts';
import { hasAvailableFreeLane, isFreeTierConfigured, noteFreeProviderFailure, noteFreeProviderSuccess, freeProviderRetryAfterSeconds } from './freeProviders.ts';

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
  /** RAM bound only — not a turn limit. */
  concurrency: number;
  /** Worker-verify awake budget: skips verify, never stops a turn. */
  awakeWorkerMsPerDay: number;
  awakeTailMs: number;
  /** Storage bound for per-identity METRICS only: past it new
   * identities are simply not recorded; turns are never refused. */
  maxIdentitiesPerDay: number;
}

/** R04 §9 cap-hit copy: Bengali first, reset time + own-key path,
 * never blames the visitor, never names IPs/bots/upstream. */
export const FREE_TIER_MESSAGES: Record<FreeTierReason, { bn: string; en: string }> = {
  // Legacy codes kept for the wire contract; no turn/build cap
  // emits them any more (no turn limit, 2026-12-14).
  FREE_TIER_DAILY_CAP: {
    bn: 'ফ্রি সার্ভিস এখন ব্যস্ত আছে। কিছুক্ষণ পর আবার চেষ্টা করুন।',
    en: 'The free service is busy right now — please try again shortly.',
  },
  FREE_TIER_BUILD_CAP: {
    bn: 'ফ্রি সার্ভিস এখন ব্যস্ত আছে। কিছুক্ষণ পর আবার চেষ্টা করুন।',
    en: 'The free service is busy right now — please try again shortly.',
  },
  FREE_TIER_BUSY: {
    bn: 'ফ্রি সার্ভিসের জায়গাটা এখন অন্য একটি কাজে ব্যস্ত আছে — কোনো লাইন (queue) নেই, তাই কিছুক্ষণ পর নিজে আবার চেষ্টা করতে হবে; বড় কাজ হলে অপেক্ষা বেশি হতে পারে। নিজের API key থাকলে ফ্রি জায়গার জন্য অপেক্ষা লাগে না (ফ্রি সার্ভিসের টগল চালু থাকলে বন্ধ করুন), তবে সেই key-এর নিজের ফ্রি সীমা (RPM/RPD) থাকে।',
    en: 'The free slot is busy with another turn — there is no queue, so retry manually in a little while (long builds can take longer). With your own API key you skip the free slot, but that key still has its own free quotas (RPM/RPD).',
  },
  FREE_TIER_CLOSED_TODAY: {
    bn: 'ফ্রি সার্ভিস এখন বন্ধ আছে — কখন আবার চালু হবে তা নিশ্চিত নয়, আজ নাও খুলতে পারে। পরে আবার দেখুন, অথবা নিজের API key যোগ করে চালিয়ে যান।',
    en: 'The free service is currently closed and may not reopen today. Check back later, or add your own API key to continue.',
  },
  FREE_TIER_UPSTREAM_DOWN: {
    bn: 'ফ্রি সার্ভিস এখন বন্ধ আছে — কখন আবার চালু হবে তা নিশ্চিত নয়, আজ নাও খুলতে পারে। পরে আবার দেখুন, অথবা Keys ট্যাবে নিজের API key যোগ করে চালিয়ে যান।',
    en: 'The free service is currently unavailable and may not reopen today. Check back later, or add your own API key in the Keys tab to continue.',
  },
  FREE_TIER_PAIRING_REQUIRED: {
    bn: 'ফ্রি সার্ভিস শুরু করতে পেজটি একবার রিফ্রেশ করে আবার চেষ্টা করুন। বারবার এমন হলে ব্রাউজারে cookie চালু আছে কিনা দেখুন, অথবা Google দিয়ে সাইন ইন করুন।',
    en: 'Refresh the page once to start the free service. If it keeps happening, allow cookies in your browser or sign in with Google.',
  },
  FREE_TIER_DISABLED: {
    bn: 'ফ্রি সার্ভিস এখন বন্ধ রাখা হয়েছে — কখন আবার চালু হবে তা নিশ্চিত নয়। Keys ট্যাবে নিজের API key যোগ করলে নিজের key দিয়ে চালিয়ে যেতে পারবেন।',
    en: 'The free service is currently switched off, with no guaranteed reopening time. Add your own API key in the Keys tab to continue with your own key.',
  },
};

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** No turn limit (owner order 2026-12-14). The old turn/build/
 * burst/token/awake env caps are ignored if still set on the
 * dashboard. Remaining knobs: concurrency (RAM), worker-verify
 * awake budget (skips verify only), metrics storage bound. */
export function freeTierCapsConfig(): FreeTierCapsConfig {
  return {
    concurrency: Math.min(4, Math.max(1, Math.floor(envNumber('FREE_TIER_CONCURRENCY', 1)))),
    awakeWorkerMsPerDay: envNumber('FREE_TIER_WORKER_HOURS_DAY', 0.5) * 3_600_000,
    awakeTailMs: envNumber('FREE_TIER_AWAKE_TAIL_MS', 15 * 60_000),
    maxIdentitiesPerDay: Math.min(2_000, Math.floor(envNumber('FREE_TIER_MAX_IDENTITIES_DAY', 1_000))),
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
  /** USABLE own keys (selectable now), not merely configured:
   * signed-in users whose keys are all exhausted/disabled get free
   * lanes exactly like keyless visitors (owner order 2026-12-14). */
  hasOwnKeys: boolean;
  /** Key holder explicitly opted into free lanes (UI toggle,
   * default off). Owner/admin enter ONLY with an explicit
   * preferred-lane pin as well (consent, freeAi.ts parity). */
  useFreeLanesOptIn?: boolean;
  explicitFreeLanePin?: boolean;
}): boolean {
  if (!input.enabled) return false;
  if (input.isOwner || input.isAdmin) {
    return input.useFreeLanesOptIn === true && input.explicitFreeLanePin === true;
  }
  return input.useFreeLanesOptIn === true || !input.hasOwnKeys;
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
  breakerSetAtMs?: number;
  breakerClearedAtMs?: number;
  upstreamDisabledAtMs?: number;
  upstreamEnabledAtMs?: number;
  updatedAtMs: number;
  awakeSegmentStartedMs?: number;
  awakeSegmentDay?: string;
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
  if (Object.keys(value.days).length > 40) return null;
  const maxDay = dhakaDayKey(Date.now() + 2 * 86_400_000);
  const days: Record<string, DayUsage> = {};
  if (Object.keys(value.days).length > 40) return null;
  for (const [day, raw] of Object.entries(value.days)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day > maxDay || !isRecord(raw) || !isRecord(raw.identities)) return null;
    if (Object.keys(raw.identities).length > 10_000) return null;
    const identities: Record<string, IdentityUsage> = {};
    if (Object.keys(raw.identities).length > 2_000) return null;
    for (const [key, entry] of Object.entries(raw.identities)) {
      if (!isRecord(entry) || key.length > 64 || /\s/.test(key)) return null;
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
  if (typeof value.upstreamDisabledFingerprint === 'string' && value.upstreamDisabledFingerprint
    && value.upstreamDisabledFingerprint.length <= 128) {
    state.upstreamDisabledFingerprint = value.upstreamDisabledFingerprint;
  }
  for (const k of ['breakerSetAtMs','breakerClearedAtMs','upstreamDisabledAtMs','upstreamEnabledAtMs'] as const) {
    if (typeof value[k] === 'number' && Number.isFinite(value[k]) && (value[k] as number) > 0) state[k] = value[k] as number;
  }
  if (typeof value.awakeSegmentStartedMs === 'number' && Number.isFinite(value.awakeSegmentStartedMs)
    && typeof value.awakeSegmentDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.awakeSegmentDay)) {
    state.awakeSegmentStartedMs = value.awakeSegmentStartedMs;
    state.awakeSegmentDay = value.awakeSegmentDay;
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
  // A20-M10: cleared breaker/fingerprint in the NEWER state wins;
  // max/fallback merge resurrected cleared values from stale copies.
  const newer = a.updatedAtMs >= b.updatedAtMs ? a : b;
  out.updatedAtMs = Math.max(a.updatedAtMs, b.updatedAtMs);
  // Breaker/fingerprint: latest explicit set/clear event wins
  // (A20-M10); legacy states without event stamps keep max-merge.
  const bSet = Math.max(a.breakerSetAtMs ?? 0, b.breakerSetAtMs ?? 0);
  const bClear = Math.max(a.breakerClearedAtMs ?? 0, b.breakerClearedAtMs ?? 0);
  if (bSet || bClear) {
    out.breakerSetAtMs = bSet || undefined; out.breakerClearedAtMs = bClear || undefined;
    out.breakerUntilMs = bClear >= bSet ? 0 : Math.max(a.breakerUntilMs, b.breakerUntilMs);
  } else out.breakerUntilMs = Math.max(a.breakerUntilMs, b.breakerUntilMs);
  const fSet = Math.max(a.upstreamDisabledAtMs ?? 0, b.upstreamDisabledAtMs ?? 0);
  const fClear = Math.max(a.upstreamEnabledAtMs ?? 0, b.upstreamEnabledAtMs ?? 0);
  if (fSet || fClear) {
    out.upstreamDisabledAtMs = fSet || undefined; out.upstreamEnabledAtMs = fClear || undefined;
    out.upstreamDisabledFingerprint = fClear >= fSet ? undefined
      : (a.upstreamDisabledAtMs ?? 0) >= (b.upstreamDisabledAtMs ?? 0) ? a.upstreamDisabledFingerprint : b.upstreamDisabledFingerprint;
  } else out.upstreamDisabledFingerprint = a.upstreamDisabledFingerprint ?? b.upstreamDisabledFingerprint;
  out.awakeSegmentStartedMs = newer.awakeSegmentStartedMs;
  out.awakeSegmentDay = newer.awakeSegmentDay;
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
  const cutoff = dhakaDayKey(nowMs - 35 * 86_400_000);
  const identityCutoff = dhakaDayKey(nowMs - 86_400_000);
  s.days = Object.fromEntries(Object.entries(s.days).filter(([day]) => day >= cutoff));
  // A14-M4/A20-H8: identities only today+yesterday; older days keep
  // aggregate totals only. Bounds heap + mirror doc size.
  for (const [day, usage] of Object.entries(s.days)) {
    if (day < identityCutoff) usage.identities = {};
  }
}
export const FREE_TIER_STATE_MAX_BYTES = 800_000;
function compactState(s: FreeTierUsageState): string {
  // Non-mutating: compact a copy, live state keeps identities.
  const copy = JSON.parse(JSON.stringify(s)) as FreeTierUsageState;
  let json = JSON.stringify(copy);
  if (json.length <= FREE_TIER_STATE_MAX_BYTES) return json;
  for (const day of Object.keys(copy.days).sort()) {
    copy.days[day].identities = {};
    json = JSON.stringify(copy);
    if (json.length <= FREE_TIER_STATE_MAX_BYTES) return json;
  }
  return json;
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
  if (state.awakeSegmentStartedMs && awakeSegmentStartedMs === null) {
    awakeSegmentStartedMs = state.awakeSegmentStartedMs;
    awakeSegmentDay = state.awakeSegmentDay ?? null;
  }
  return state;
}

let mirrorTimer: ReturnType<typeof setTimeout> | null = null;
let mirrorQueuedMs = 0;
let mirrorSaveInFlight = false;
let mirrorSaveQueued: { snapshot: FreeTierUsageState; nowMs: number } | null = null;

function persistMirror(nowMs: number): void {
  const s = loadState(nowMs);
  if (!mirror || !mirrorHydrated) return;
  const snapshot = JSON.parse(JSON.stringify(s)) as FreeTierUsageState;
  if (mirrorSaveInFlight) {
    mirrorSaveQueued = { snapshot, nowMs };
    return;
  }
  mirrorSaveInFlight = true;
  const run = (snap: FreeTierUsageState, atMs: number): void => {
    pendingMirrorSave = (mirror as CloudMirror<FreeTierUsageState>).save(snap, atMs)
      .catch(() => undefined)
      .then(() => {
        const queued = mirrorSaveQueued;
        mirrorSaveQueued = null;
        if (queued) run(queued.snapshot, queued.nowMs);
        else mirrorSaveInFlight = false;
      });
  };
  run(snapshot, nowMs);
}

// C14-M3: coalesced async persistence — persist() used to do a
// synchronous write+fsync+deep-copy stringify on every admission/
// record, blocking the event loop several times per free turn.
// Counters are metrics-only (no turn limit), so durability before
// responding is not required; shutdown flush writes synchronously.
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let persistDirty = false;
let persistInFlight: Promise<void> | null = null;
function writeStateFileSync(nowMs: number): void {
  const s = loadState(nowMs);
  try {
    if (!stateFileError) {
      const file = usageFilePath();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp-${String(process.pid)}-${crypto.randomBytes(16).toString('hex')}`;
      const fd = fs.openSync(tmp, 'wx');
      try { fs.writeFileSync(fd, compactState(s)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, file);
      try { const dirFd = fs.openSync(path.dirname(file), 'r'); try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); } } catch { /* unsupported */ }
    }
  } catch {
    console.error('[free-tier] Could not persist usage file (mirror/in-memory still bind).');
  }
}
function persist(nowMs: number): void {
  const s = loadState(nowMs);
  for (const day of Object.values(s.days)) {
    const keys = Object.keys(day.identities);
    if (keys.length > 2_000) for (const k of keys.slice(2_000)) delete day.identities[k];
  }
  s.updatedAtMs = nowMs;
  pruneOldDays(s, nowMs);
  persistDirty = true;
  if (!persistTimer) {
    persistTimer = setTimeout(() => {
      persistTimer = null;
      if (!persistDirty) return;
      persistDirty = false;
      // Async write off the admission path; coalesce behind in-flight.
      const run = async (): Promise<void> => {
        const { atomicWriteFile } = await import('./atomicFile.ts');
        if (!stateFileError) await atomicWriteFile(usageFilePath(), compactState(loadState(Date.now())));
      };
      persistInFlight = (persistInFlight ?? Promise.resolve()).catch(() => undefined).then(run)
        .catch(() => console.error('[free-tier] Could not persist usage file (mirror/in-memory still bind).'));
    }, 1000);
    persistTimer.unref?.();
  }
  // A28-L6: mirror saves debounced/coalesced (metrics only).
  mirrorQueuedMs = nowMs;
  if (!mirrorTimer) {
    mirrorTimer = setTimeout(() => {
      mirrorTimer = null;
      persistMirror(mirrorQueuedMs);
    }, 1000);
    mirrorTimer.unref?.();
  }
}

export function flushFreeTierPersist(): void {
  if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
  if (persistDirty) { persistDirty = false; writeStateFileSync(Date.now()); }
  if (mirrorTimer) {
    clearTimeout(mirrorTimer);
    mirrorTimer = null;
    persistMirror(mirrorQueuedMs || Date.now());
  }
}

/** Hydrate the Firestore mirror (once, bounded, retry after a
 * 60 s cooldown). Returns true when counters are trustworthy:
 * file-only (no Firestore configured) or mirror hydrated. The
 * route awaits this before admission; admitFreeTurn itself is
 * synchronous and fails closed while a configured mirror is
 * unhydrated after a failed attempt. */
let hydrateGeneration = 0;
export async function ensureFreeTierCapsReady(nowMs: number = Date.now()): Promise<boolean> {
  loadState(nowMs);
  if (stateFileError) {
    // A20-M10: a repaired file is picked up without restart.
    try {
      const parsed = validateFreeTierUsageState(JSON.parse(fs.readFileSync(usageFilePath(), 'utf-8')) as unknown);
      if (parsed) { state = parsed; stateFileError = false; }
    } catch { /* still corrupt/unreadable */ }
  }
  if (mirrorHydrated) return true;
  if (mirrorHydratePromise) return mirrorHydratePromise;
  if (mirrorFailed && nowMs - mirrorLastFailureMs < 60_000) return true; // metrics-only: best-effort
  // F2 residual: assume a mirror may exist until proven otherwise,
  // so admission during the dynamic import fails closed instead of
  // judging against unhydrated counters.
  mirrorConfigured = true;
  const generation = ++hydrateGeneration;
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
      if (generation !== hydrateGeneration) return false;
      // A20-H1: corrupt/unreadable cloud doc (unknown) is not empty.
      if (!loaded && rawMirror.lastLoadOutcome?.() === 'unknown') {
        throw new Error('free-tier mirror cloud record unreadable');
      }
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
      if (generation === hydrateGeneration) { mirror = null; }
      mirrorFailed = true;
      mirrorLastFailureMs = Date.now();
      console.error('[free-tier] Usage mirror hydrate failed — metrics degrade to file/in-memory; free admission continues.');
      return true;
    } finally {
      mirrorHydratePromise = null;
    }
  })();
  return mirrorHydratePromise;
}

/** Flush pending mirror save (tests / graceful shutdown). */
export async function flushFreeTierCaps(): Promise<void> {
  flushFreeTierPersist();
  if (persistInFlight) await persistInFlight;
  if (pendingMirrorSave) await pendingMirrorSave;
}

// ---------------------------------------------------------------------------
// Identity hashing
// ---------------------------------------------------------------------------

let processSalt: string | null = null;
let saltWarned = false;
function hashSalt(): string {
  // Stable operator salt preferred; otherwise derive from any
  // configured lane secret so keyless-only deployments with a
  // keyed lane still get a non-public salt. Set
  // FREE_TIER_IDENTITY_SALT so key rotation does not reset the
  // day's identity buckets.
  const configured = process.env.FREE_TIER_IDENTITY_SALT
    || process.env.FREEAI_API_TOKEN
    || process.env.ZAI_API_KEY
    || process.env.AGNES_API_KEY
    || process.env.REQUESTY_API_KEY
    || process.env.CLOUDFLARE_WORKERS_AI_TOKEN
    || process.env.WORKER_SHARED_SECRET
    || process.env.SERVER_AUTH_TOKEN;
  if (configured) {
    if (!process.env.FREE_TIER_IDENTITY_SALT && !saltWarned) {
      saltWarned = true;
      console.warn('[free-tier] FREE_TIER_IDENTITY_SALT unset — identity buckets derive from a lane key and reset on rotation. Set a stable salt.');
    }
    return configured;
  }
  // A20-M10: never a public constant salt (dictionary-reversible).
  // Per-process random salt; metrics buckets reset on restart.
  if (!processSalt) {
    processSalt = crypto.randomBytes(32).toString('hex');
    console.warn('[free-tier] No identity salt/token configured — using a per-process random salt; set FREE_TIER_IDENTITY_SALT for stable buckets.');
  }
  return processSalt;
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
    // Pass3 C28-L2: key by /64 (throttleIpKey), not the raw IPv6
    // address — address rotation minted a fresh identity per turn.
    ip: hashIdentity('i', throttleIpKey(input.ip && input.ip.trim() ? input.ip.trim() : 'unknown')),
    uid: input.uid ? hashIdentity('u', input.uid) : null,
  };
}

// ---------------------------------------------------------------------------
// Concurrency (RAM bound only — no burst/turn caps)
// ---------------------------------------------------------------------------

interface FreeSlot {
  pairing: string | null;
  ip: string;
  uid: string | null;
  isBuild: boolean;
  startedAtMs: number;
  lastHeartbeatMs: number;
}

const activeSlots = new Map<string, FreeSlot>();
// A28-H6: fairness — identities refused while the slot was busy
// queue (hashed pairing -> first-refused ms); when the slot frees,
// the oldest waiter goes first instead of whoever polls fastest
// or the just-finished visitor retaking it back-to-back.
const freeWaiters = new Map<string, { sinceMs: number; ip: string }>();
let slotFreeSinceMs: number | null = null;
const FREE_WAITER_TTL_MS = 90_000;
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
function identityCount(day: DayUsage): number {
  return Object.keys(day.identities).length; // always fresh (deletions count)
}
function noteIdentityAdded(_day: DayUsage): void { /* count is computed fresh */ }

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
  s.awakeSegmentStartedMs = undefined; s.awakeSegmentDay = undefined;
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

const SLOT_TTL_MS = 30 * 60_000; // H2: leaked slots/owner count reap

function reapStaleSlots(nowMs: number): void {
  let reaped = false;
  for (const [id, slot] of activeSlots) {
    if (nowMs - slot.lastHeartbeatMs > SLOT_TTL_MS) { activeSlots.delete(id); reaped = true; }
  }
  if (reaped && activeSlots.size < freeTierCapsConfig().concurrency) slotFreeSinceMs = nowMs; // C11-M6
  if (ownerActiveCount > 0 && nowMs - lastOwnerActivityMs > SLOT_TTL_MS) {
    ownerActiveCount = 0;
  }
}
/** Heartbeat a live free slot / owner turn so long turns are not
 * reaped mid-run (Pass1 A11-M1). Callers interval this during a turn. */
export function touchFreeSlot(slotId: string | null | undefined, nowMs: number = Date.now()): void {
  if (!slotId) return;
  const slot = activeSlots.get(slotId);
  if (slot) slot.lastHeartbeatMs = nowMs;
}
export function touchFreeTierOwnerTurn(nowMs: number = Date.now()): void {
  if (ownerActiveCount > 0) lastOwnerActivityMs = nowMs;
}

// Pass2 B28-L6: waiter identity is uid-or-IP, not the forgeable
// pairing id — rotating pairings used to flood/evict the waiter map.
function waiterKey(hashed: HashedIdentity): string {
  return hashed.uid ? `uid:${hashed.uid}` : `ip:${hashed.ip}`;
}

function concurrencyRefusal(
  hashed: HashedIdentity,
  isBuild: boolean,
  cfg: FreeTierCapsConfig,
  nowMs: number = Date.now(),
): FreeAdmission | null {
  reapStaleSlots(nowMs);
  for (const [key, w] of freeWaiters) {
    if (nowMs - w.sinceMs > FREE_WAITER_TTL_MS) freeWaiters.delete(key);
  }
  if (isBuild && ownerActiveCount > 0) return refuse('FREE_TIER_BUSY', 60);
  const wKey = waiterKey(hashed);
  // Pass3 C28-L4: ONE capped insertion path — the grace branch
  // below used to insert uncapped (no same-IP/global bound).
  const addWaiter = (): void => {
    if (freeWaiters.has(wKey)) return;
    const sameIp = [...freeWaiters.values()].filter((w) => w.ip === hashed.ip).length;
    if (sameIp >= 3) return;
    if (freeWaiters.size >= 1000) freeWaiters.delete(freeWaiters.keys().next().value as string);
    freeWaiters.set(wKey, { sinceMs: nowMs, ip: hashed.ip });
  };
  if (activeSlots.size >= cfg.concurrency) {
    slotFreeSinceMs = null;
    addWaiter();
    return refuse('FREE_TIER_BUSY', 30);
  }
  // C11-M6: grace clock starts at release/reap, not competitor arrival.
  if (freeWaiters.size > 0) {
    const oldestWaiter = freeWaiters.keys().next().value as string;
    if (oldestWaiter !== wKey) {
      // Grace: oldest waiter had 10s after slot freed to return.
      // Pass3 merge (F1+F2a): F2a C11-M6 null-guard on the grace clock
      // + F1 C28-L4 capped insertion path (addWaiter).
      if (slotFreeSinceMs !== null && nowMs - slotFreeSinceMs <= 10_000) {
        addWaiter();
        return refuse('FREE_TIER_BUSY', 15);
      }
      freeWaiters.delete(oldestWaiter);
    }
  }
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
  freeWaiters.delete(waiterKey(hashed));
  const slotId = crypto.randomBytes(12).toString('hex');
  const wasIdle = activeSlots.size === 0;
  slotFreeSinceMs = null;
  activeSlots.set(slotId, {
    pairing: hashed.pairing,
    ip: hashed.ip,
    uid: hashed.uid,
    isBuild,
    startedAtMs: nowMs,
    lastHeartbeatMs: nowMs,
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
    const s = loadState(nowMs);
    s.awakeSegmentStartedMs = nowMs; s.awakeSegmentDay = awakeSegmentDay;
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
  // A verified Firebase uid is an identity on its own (the app's
  // Bearer-only free-completions path); anonymous callers still
  // need a pairing.
  if (!input.pairingId && !input.uid) return refuse('FREE_TIER_PAIRING_REQUIRED');
  const cfg = freeTierCapsConfig();
  const hashed = hashTurnIdentity(input);
  const blocked = concurrencyRefusal(hashed, input.isBuild === true, cfg, nowMs);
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
  if (activeSlots.size < freeTierCapsConfig().concurrency) slotFreeSinceMs = nowMs; // C11-M6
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
  // tier (R03 §1.3): the chat route mints a non-owner visitor
  // pairing first; a direct caller with neither a pairing nor a
  // server-verified uid (app Bearer path) is refused here.
  if (!input.pairingId && !input.uid) return refuse('FREE_TIER_PAIRING_REQUIRED');

  const cfg = freeTierCapsConfig();
  const s = loadState(nowMs);
  // M3: counters are metrics only (no turn limit) — a corrupt
  // metrics file degrades accounting, never blocks a turn. The
  // corrupt file is still never overwritten (persist guard).
  // Metrics mirror is best-effort (no turn limit): never refuse here.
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
    return refuse('FREE_TIER_UPSTREAM_DOWN', freeProviderRetryAfterSeconds(nowMs) ?? 120);
  }

  const isBuild = input.isBuild === true;
  const hashed = hashTurnIdentity(input);
  const day = dayUsage(s, dhakaDayKey(nowMs));

  // Concurrency / owner priority — the only admission bound
  // besides lane availability. No turn/build/burst/token/awake
  // count ever refuses a turn (owner order 2026-12-14).
  const blocked = concurrencyRefusal(hashed, isBuild, cfg, nowMs);
  if (blocked) return blocked;

  // Metrics only: count the turn/build; per-identity recording
  // is storage-bounded and silently stops for new identities
  // past the bound instead of refusing anyone.
  day.turns += 1;
  if (isBuild) day.builds += 1;
  for (const key of [...(hashed.pairing ? [hashed.pairing] : []), hashed.ip, ...(hashed.uid ? [hashed.uid] : [])]) {
    const existing = day.identities[key];
    if (existing) {
      existing.turns += 1;
      if (isBuild) existing.builds += 1;
    } else if (identityCount(day) < cfg.maxIdentitiesPerDay) {
      day.identities[key] = { turns: 1, builds: isBuild ? 1 : 0 }; noteIdentityAdded(day);
    }
  }
  const slotId = takeSlot(hashed, isBuild, nowMs, cfg);
  persist(nowMs);
  return { ok: true, slotId };
}

/** A chat turn that escalates into a build mid-turn: metrics
 * only — no build budget, never refused for count (no turn
 * limit, 2026-12-14). Owner priority was already checked at
 * admission for build turns; escalation keeps the held slot. */
export function recordFreeBuildEscalation(
  input: FreeTurnIdentity,
  opts?: { nowMs?: number },
): FreeAdmission {
  const nowMs = opts?.nowMs ?? Date.now();
  if (!freeTierEnabled()) return refuse('FREE_TIER_DISABLED');
  if (!input.pairingId) return refuse('FREE_TIER_PAIRING_REQUIRED');
  const cfg = freeTierCapsConfig();
  reapStaleSlots(nowMs);
  if (ownerActiveCount > 0) return refuse('FREE_TIER_BUSY', 60);
  const s = loadState(nowMs);
  const day = dayUsage(s, dhakaDayKey(nowMs));
  const hashed = hashTurnIdentity(input);
  day.builds += 1;
  for (const key of [hashed.pairing as string, hashed.ip, ...(hashed.uid ? [hashed.uid] : [])]) {
    const existing = day.identities[key];
    if (existing) existing.builds += 1;
    else if (identityCount(day) < cfg.maxIdentitiesPerDay) {
      day.identities[key] = { turns: 0, builds: 1 }; noteIdentityAdded(day);
    }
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
  if (!input.slotId && typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) && input.durationMs > 0) {
    day.awakeApiMs += Math.floor(input.durationMs);
    changed = true;
  }
  if (typeof input.workerDurationMs === 'number' && Number.isFinite(input.workerDurationMs) && input.workerDurationMs > 0) {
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
  const day = s.days[dhakaDayKey(nowMs)] ?? emptyDay();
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
    s.upstreamDisabledFingerprint = tokenFingerprint(); s.upstreamDisabledAtMs = nowMs;
    console.error('[free-tier] Upstream rejected the server token — free tier self-disabled until the token is rotated. Owner path unaffected.');
    persist(nowMs);
    return;
  }
  if (input.status === 429) {
    const retryMs = (typeof input.retryAfterSeconds === 'number' && Number.isFinite(input.retryAfterSeconds) ? Math.max(0, input.retryAfterSeconds) : 0) * 1000;
    const cooldownMs = Math.min(Math.max(retryMs, 5 * 60_000), 60 * 60_000);
    s.breakerUntilMs = Math.max(s.breakerUntilMs, nowMs + cooldownMs); s.breakerSetAtMs = nowMs;
    persist(nowMs);
  }
}

export function noteFreeTierUpstreamSuccess(opts?: { nowMs?: number; attemptStartedAtMs?: number }): void {
  const nowMs = opts?.nowMs ?? Date.now();
  noteFreeProviderSuccess('freeai', opts?.attemptStartedAtMs);
  const s = loadState(nowMs);
  if (s.breakerUntilMs > 0 && s.breakerUntilMs <= nowMs) {
    s.breakerUntilMs = 0; s.breakerClearedAtMs = nowMs;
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

/** Public, secret-free status for GET /api/free-tier/status:
 * availability verdict only. NO TURN LIMIT (2026-12-14), so
 * dailyLimit/remainingToday/resetsAt are always null — the UI
 * must never promise a daily limit. `available` is false only
 * when the tier is disabled (kill switch / no lane), every lane
 * is breaker-parked, or the mirror is unhydrated. Corrupt
 * metrics never close the tier (M3). */
export function freeTierVisitorStatus(
  identity: FreeTurnIdentity,
  opts?: { nowMs?: number },
): {
  available: boolean;
  busy: boolean;
  chatAvailable: boolean;
  codingAvailable: boolean;
  dailyLimit: null;
  remainingToday: null;
  resetsAt: null;
} {
  void identity;
  const nowMs = opts?.nowMs ?? Date.now();
  loadState(nowMs);
  const chatAvailable = freeTierEnabled() && !(mirrorConfigured && !mirrorHydrated)
    && hasAvailableFreeLane(process.env, 'chat', nowMs);
  const codingAvailable = freeTierEnabled() && !(mirrorConfigured && !mirrorHydrated)
    && hasAvailableFreeLane(process.env, 'coding', nowMs);
  const available = chatAvailable || codingAvailable; // C11-L6
  const busy = activeSlots.size >= freeTierCapsConfig().concurrency;
  return { available, busy, chatAvailable, codingAvailable, dailyLimit: null, remainingToday: null, resetsAt: null };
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
  activeSlots.clear();
  freeWaiters.clear();
  slotFreeSinceMs = null;
  ownerActiveCount = 0;
  lastOwnerActivityMs = 0;
  awakeSegmentStartedMs = null;
  awakeSegmentDay = null;
  lastWorkerEndedMs = 0;
  refusalCounts.clear();
}
