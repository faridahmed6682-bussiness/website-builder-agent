// Keyless free tier (generic free-provider lanes) — client status, banner copy and
// cap-hit message handling (slice S4, UI only).
//
// The free tier itself is entirely server-side: the server decides
// eligibility and holds the lane keys. NO TURN LIMIT (owner order
// 2026-12-14): no daily message/build limit — only concurrency
// (one free turn at a time), owner priority, lane availability
// and the kill switches can make a visitor wait.
// NOTHING secret ever reaches this file — the only server signal the
// UI consumes is the optional public status below.
//
// Server signal: GET /api/free-tier/status EXISTS (server.ts) and
// returns { freeTierAvailable: boolean } (nested shape also accepted).
// No limit fields are parsed or promised (no turn limit). An explicit
// freeTierAvailable:false always hides the banner.
//
// Cap-hit contract (R04 §9): the server refuses a capped free turn
// with HTTP 429 { code, messageBn } or streams the Bengali messageBn
// as the assistant reply. The codes are pinned here; gemini.ts tags
// such errors with `freeTierCode` and App renders messageBn as a
// friendly assistant message — never a raw "Server error 429", never
// the rate-limit cooldown, never the secrets modal.

import { isRecord } from './guards.ts';

/** Refusal codes the server may send for a capped free-tier turn. */
export const FREE_TIER_CODES = [
  'FREE_TIER_DAILY_CAP',
  'FREE_TIER_BUILD_CAP',
  'FREE_TIER_BUSY',
  'FREE_TIER_CLOSED_TODAY',
  'FREE_TIER_UPSTREAM_DOWN',
  // Integration: server also sends these (visitor mint / jobs /
  // voice gates); same {code, messageBn} contract.
  'FREE_TIER_PAIRING_REQUIRED',
  'FREE_TIER_DISABLED',
] as const;

export type FreeTierCode = (typeof FREE_TIER_CODES)[number];

export function isFreeTierCode(value: unknown): value is FreeTierCode {
  return typeof value === 'string' && (FREE_TIER_CODES as readonly string[]).includes(value);
}

/** One free lane, owner/admin status only (server sends the full
 * list solely to a privileged caller; visitors never see ids). */
export interface FreeLaneStatus {
  id: string;
  label: string;
  configured: boolean;
  configuredReason?: string;
  available: boolean;
  trainOnPrompts: boolean;
  caution: boolean;
  freeKind: string;
  chatOnly: boolean;
  specialist: boolean;
  parked: boolean;
  modelCount: number;
  note?: string;
}

/** One lane's live-diagnose verdict (owner/admin only). Category
 * fields only — the server never sends key values, env names or
 * upstream bodies/URLs, and the parser below drops anything else. */
export interface FreeLaneDiagnoseResult {
  id: string;
  label: string;
  configured: boolean;
  available: boolean;
  parked: boolean;
  status: 'ok' | 'fail' | 'parked' | 'not-configured' | 'skipped';
  reason?: string;
  errorCode?: string;
  upstreamCode?: string;
  httpStatus?: number;
  latencyMs?: number;
  model?: string;
  retryAfterSeconds?: number;
}

export interface FreeLanesDiagnoseReport {
  lanes: FreeLaneDiagnoseResult[];
  checkedAt: number;
  cached: boolean;
  tierEnabled: boolean;
}

const DIAGNOSE_STATUSES = ['ok', 'fail', 'parked', 'not-configured', 'skipped'] as const;

/** Narrow an unknown diagnose payload; null when it carries no
 * lane list. Unknown fields are dropped, strings capped. */
function parseFreeLanesDiagnose(payload: unknown): FreeLanesDiagnoseReport | null {
  if (!isRecord(payload) || !Array.isArray(payload.lanes)) return null;
  const lanes: FreeLaneDiagnoseResult[] = payload.lanes
    .filter((l): l is Record<string, unknown> => isRecord(l)
      && typeof l.id === 'string' && /^[a-z][a-z0-9]*$/.test(l.id)
      && typeof l.label === 'string' && typeof l.configured === 'boolean'
      && typeof l.status === 'string'
      && (DIAGNOSE_STATUSES as readonly string[]).includes(l.status))
    .map((l) => ({
      id: l.id as string,
      label: (l.label as string).slice(0, 80),
      configured: l.configured as boolean,
      ...(typeof l.configuredReason === 'string' && /^[a-z][a-z-]*$/.test(l.configuredReason)
        ? { configuredReason: l.configuredReason } : {}),
      available: l.available === true,
      parked: l.parked === true,
      status: l.status as FreeLaneDiagnoseResult['status'],
      ...(typeof l.reason === 'string' && /^[a-z][a-z-]*$/.test(l.reason) ? { reason: l.reason } : {}),
      ...(typeof l.errorCode === 'string' && /^[a-z][a-z-]*$/.test(l.errorCode) ? { errorCode: l.errorCode } : {}),
      ...(typeof l.upstreamCode === 'string' && /^[a-z0-9][a-z0-9_.-]{0,63}$/i.test(l.upstreamCode) ? { upstreamCode: l.upstreamCode } : {}),
      ...(asNonNegativeInt(l.httpStatus) !== undefined ? { httpStatus: asNonNegativeInt(l.httpStatus) } : {}),
      ...(asNonNegativeInt(l.latencyMs) !== undefined ? { latencyMs: asNonNegativeInt(l.latencyMs) } : {}),
      ...(typeof l.model === 'string' && l.model ? { model: l.model.slice(0, 200) } : {}),
      ...(asNonNegativeInt(l.retryAfterSeconds) !== undefined ? { retryAfterSeconds: asNonNegativeInt(l.retryAfterSeconds) } : {}),
    }));
  if (lanes.length === 0) return null;
  return {
    lanes,
    checkedAt: asNonNegativeInt(payload.checkedAt) ?? 0,
    cached: payload.cached === true,
    tierEnabled: payload.tierEnabled !== false,
  };
}

/** POST /api/free/lanes/diagnose — owner/admin only server-side.
 * One tiny probe per configured lane; results are cached server-
 * side for 5 minutes unless force is set. Throws with a plain
 * message on refusal/failure; never sends anything but the
 * pairing cookie + the caller's own ID token. */
export async function diagnoseFreeLanes(
  fetchImpl: typeof fetch = fetch,
  idToken?: string,
  force = false,
): Promise<FreeLanesDiagnoseReport> {
  const res = await fetchImpl('/api/free/lanes/diagnose', {
    method: 'POST',
    credentials: 'include',
    signal: AbortSignal.timeout(90_000),
    headers: {
      'Content-Type': 'application/json',
      ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
    },
    body: JSON.stringify({ force }),
  });
  const data: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const message = isRecord(data) && typeof data.error === 'string' && data.error
      ? data.error.slice(0, 300)
      : 'Provider test failed — please try again.';
    throw new Error(message);
  }
  const report = parseFreeLanesDiagnose(data);
  if (!report) throw new Error('Provider test returned an unreadable result — please try again.');
  return report;
}

export interface FreeTierStatus {
  available: boolean;
  /** Full 24-lane list — present only for owner/admin callers. */
  lanes?: FreeLaneStatus[];
  /** Slot busy right now (available stays true; retry shortly). */
  busy?: boolean;
  /** Labels of live lanes that may train on prompts (server-sent). */
  trainingLanes?: string[];
  /** Free messages per day for this visitor, when the server says. */
  dailyLimit?: number;
  /** Free messages left today for this visitor, when the server says. */
  remainingToday?: number;
  /** ISO timestamp of the next reset (Dhaka midnight), when given. */
  resetsAt?: string;
}


function asNonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}


/** Narrow an unknown status payload. Returns null when the payload
    carries no explicit availability verdict — "unknown" is a
    first-class answer, never guessed from other fields. */
export function parseFreeTierStatus(payload: unknown): FreeTierStatus | null {
  if (!isRecord(payload)) return null;
  const nested = isRecord(payload.freeTier) ? payload.freeTier : null;
  const available = typeof payload.freeTierAvailable === 'boolean'
    ? payload.freeTierAvailable
    : nested && typeof nested.available === 'boolean'
      ? nested.available
      : undefined;
  if (available === undefined) return null;
  const src: Record<string, unknown> = nested ?? payload;
  const dailyLimit = asNonNegativeInt(src.dailyLimit) ?? asNonNegativeInt(src.dailyMessageLimit);
  const remainingToday = asNonNegativeInt(src.remainingToday);
  const resetsAt = typeof src.resetsAt === 'string' && src.resetsAt ? src.resetsAt : undefined;
  const lanesRaw = Array.isArray(src.freeTierLanes) ? src.freeTierLanes : [];
  const trainingLanes = lanesRaw
    .filter((l): l is Record<string, unknown> => isRecord(l) && l.trainOnPrompts === true && typeof l.label === 'string')
    .map((l) => l.label as string);
  // Privileged full lane list: only rows carrying an id + the
  // configured flag count (visitor rows are label-only and never
  // become lanes here).
  const lanes: FreeLaneStatus[] = lanesRaw
    .filter((l): l is Record<string, unknown> => isRecord(l)
      && typeof l.id === 'string' && /^[a-z][a-z0-9]*$/.test(l.id)
      && typeof l.label === 'string' && typeof l.configured === 'boolean')
    .map((l) => ({
      id: l.id as string,
      label: l.label as string,
      configured: l.configured as boolean,
      available: l.available === true,
      trainOnPrompts: l.trainOnPrompts === true,
      caution: l.caution === true,
      freeKind: typeof l.freeKind === 'string' ? l.freeKind : 'recurring',
      chatOnly: l.chatOnly === true,
      specialist: l.specialist === true,
      parked: l.parked === true,
      modelCount: asNonNegativeInt(l.modelCount) ?? 0,
      ...(typeof l.note === 'string' && l.note ? { note: l.note.slice(0, 300) } : {}),
    }));
  const busy = typeof src.freeTierBusy === 'boolean' ? src.freeTierBusy
    : typeof src.busy === 'boolean' ? src.busy : undefined;
  return {
    available,
    ...(lanes.length ? { lanes } : {}),
    ...(busy !== undefined ? { busy } : {}),
    ...(trainingLanes.length ? { trainingLanes } : {}),
    ...(dailyLimit !== undefined ? { dailyLimit } : {}),
    ...(remainingToday !== undefined ? { remainingToday } : {}),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

/** GET /api/free-tier/status — best-effort. Any failure (endpoint not
    deployed yet, offline, non-JSON) resolves null; the caller then
    uses the heuristic. Never throws, never sends anything but the
    pairing cookie the browser already holds. */
export async function fetchFreeTierStatus(
  fetchImpl: typeof fetch = fetch,
  idToken?: string,
): Promise<FreeTierStatus | null> {
  try {
    const res = await fetchImpl('/api/free-tier/status', {
      credentials: 'include',
      signal: AbortSignal.timeout(10_000),
      // Bearer lets a signed-in admin (non-owner pairing) receive
      // the privileged lane list; absent = visitor shape.
      ...(idToken ? { headers: { Authorization: `Bearer ${idToken}` } } : {}),
    });
    if (!res.ok) return null;
    const data: unknown = await res.json().catch(() => null);
    return parseFreeTierStatus(data);
  } catch {
    return null;
  }
}

export interface FreeTierBannerInputs {
  /** Google session probe still in flight — never flash the banner
      at the owner before we know who this is. */
  authLoading: boolean;
  /** Server-decided role; 'admin' is the site owner. */
  role: 'admin' | 'user' | null;
  /** Active own keys (server pool signed in, local pool signed out). */
  activeKeysCount: number;
  usableKeysCount?: number;
  /** True once a definitive keys count has loaded (a failed count
      fetch keeps this false so a key holder is never told they are
      keyless). */
  keysCountKnown: boolean;
  /** Server verdict when known; null = endpoint absent / unknown. */
  serverAvailable: boolean | null;
}

/** Who sees the "free tier is active" note: a keyless visitor —
    signed out, or signed in with an empty pool. The signed-in owner
    (admin) and anyone with their own keys see no change at all. */
export function shouldShowFreeTierBanner(inputs: FreeTierBannerInputs): boolean {
  // Pass1 A29-H3: unknown status must not promise a live free tier.
  if (inputs.serverAvailable !== true) return false;
  if (inputs.authLoading) return false;
  if (inputs.role === 'admin') return false;
  if (!inputs.keysCountKnown) return false;
  if (inputs.usableKeysCount !== undefined ? inputs.usableKeysCount > 0 : inputs.activeKeysCount > 0) return false;
  return true;
}

export interface FreeTierBannerCopy {
  title: string;
  body: string;
}

/** Bengali banner copy. No turn limit: the copy says so plainly
    and never invents a daily limit; the only waits are the
    one-at-a-time concurrency queue and lane availability. */
export function freeTierBannerCopy(
  status: FreeTierStatus | null,
  signedIn: boolean,
): FreeTierBannerCopy {
  const training = (status?.trainingLanes?.length
    ? ` এখন চালু ফ্রি লেনগুলোর মধ্যে ${status.trainingLanes.join(', ')} লেন আপনার প্রম্পট শেখার কাজে ব্যবহার করতে পারে; কোনো কোনো লেনে প্রম্পট কিছুদিন লগ থাকতে বা অন্য দেশের সার্ভার ঘুরতে পারে — গোপন বা ব্যক্তিগত কোড এখানে দেবেন না।`
    : ' কিছু ফ্রি মডেল প্রম্পট শেখার কাজে ব্যবহার করতে পারে, কোনো কোনো লেনে প্রম্পট কিছুদিন লগ থাকতে বা অন্য দেশের সার্ভার ঘুরতে পারে — গোপন বা ব্যক্তিগত কোড এখানে দেবেন না।')
    + ' ছবি বানাতে দিলে ছবির বর্ণনা (prompt) Pollinations-এর কাছে যায়।'
    + (status?.busy ? ' ফ্রি জায়গাটা এখন ব্যস্ত আছে — কিছুক্ষণ পর আবার চেষ্টা করুন।' : '');
  const limits = 'ফ্রি টার্নের সংখ্যার সীমা নেই, তবে ফ্রি সার্ভিসে কিছু টুল নেই: ওয়েবসাইটের শেষ যাচাই (verify), deploy, GitHub, ব্রাউজার, ভয়েস/লাইভ কল, ব্যাকগ্রাউন্ড জব আর পাঠানো ছবি পড়া ফ্রিতে হয় না (ছবি বানানো আর ওয়েব সার্চ হয়)। একসঙ্গে সীমিত সংখ্যক ফ্রি কাজ চলতে পারে এবং কোনো লাইন নেই — জায়গা ব্যস্ত থাকলে পরে নিজে আবার চেষ্টা করতে হবে।';
  const ownKey = 'Keys ট্যাবে নিজের API key যোগ করলে ফ্রি জায়গার অপেক্ষা লাগে না এবং বেশি টুল পাওয়া যায়, তবে সেই key-এর নিজের ফ্রি সীমা (RPM/RPD) থাকে।';
  const body = signedIn
    ? `আপনার অ্যাকাউন্টে এখন সচল নিজের API key পাওয়া যাচ্ছে না, তাই ফ্রি মডেল দিয়ে চ্যাট ও ওয়েবসাইট বানানো যাচ্ছে। ${limits}${training} ${ownKey}`
    : `নিজের API key ছাড়াই ফ্রি মডেল দিয়ে চ্যাট ও ওয়েবসাইট বানাতে পারবেন। ${limits}${training} ${ownKey} key যোগ করতে আগে Google দিয়ে সাইন ইন করুন — সাইন ইন ছাড়া যোগ করা key আলাদা করে আপনার থাকে না।`;
  return { title: 'ফ্রি সার্ভিস চালু আছে', body };
}

/** Local Bengali fallback per refusal code (R04 §9 copy) — used only
    when the server sent a code without its own messageBn. Friendly,
    states the reset, offers the own-key path; never mentions IPs,
    bots, status codes or upstream names. */
export const FREE_TIER_CAP_MESSAGES: Record<FreeTierCode, string> = {
  // Legacy codes: no turn/build cap emits them any more.
  FREE_TIER_DAILY_CAP:
    'ফ্রি সার্ভিস এখন ব্যস্ত আছে। কিছুক্ষণ পর আবার চেষ্টা করুন।',
  FREE_TIER_BUILD_CAP:
    'ফ্রি সার্ভিস এখন ব্যস্ত আছে। কিছুক্ষণ পর আবার চেষ্টা করুন।',
  FREE_TIER_BUSY:
    'ফ্রি সার্ভিসের জায়গাটা এখন অন্য একটি কাজে ব্যস্ত আছে — কোনো লাইন (queue) নেই, তাই কিছুক্ষণ পর নিজে আবার চেষ্টা করতে হবে; বড় কাজ হলে অপেক্ষা বেশি হতে পারে। নিজের API key থাকলে ফ্রি জায়গার জন্য অপেক্ষা লাগে না (ফ্রি সার্ভিসের টগল চালু থাকলে বন্ধ করুন), তবে সেই key-এর নিজের ফ্রি সীমা (RPM/RPD) থাকে।',
  FREE_TIER_CLOSED_TODAY:
    'ফ্রি সার্ভিস এখন বন্ধ আছে — কখন আবার চালু হবে তা নিশ্চিত নয়, আজ নাও খুলতে পারে। পরে আবার দেখুন, অথবা নিজের API key যোগ করে চালিয়ে যান।',
  FREE_TIER_UPSTREAM_DOWN:
    'ফ্রি সার্ভিস এখন বন্ধ আছে — কখন আবার চালু হবে তা নিশ্চিত নয়, আজ নাও খুলতে পারে। পরে আবার দেখুন, অথবা Keys ট্যাবে নিজের API key যোগ করে চালিয়ে যান।',
  FREE_TIER_PAIRING_REQUIRED:
    'ফ্রি সার্ভিস শুরু করতে পেজটি একবার রিফ্রেশ করে আবার চেষ্টা করুন। বারবার এমন হলে ব্রাউজারে cookie চালু আছে কিনা দেখুন, অথবা Google দিয়ে সাইন ইন করুন।',
  FREE_TIER_DISABLED:
    'ফ্রি সার্ভিস এখন বন্ধ রাখা হয়েছে — কখন আবার চালু হবে তা নিশ্চিত নয়। Keys ট্যাবে নিজের API key যোগ করলে নিজের key দিয়ে চালিয়ে যেতে পারবেন।',
};

/** The Bengali text to show for a capped free turn: the server's own
    messageBn always wins; the local fallback covers code-only
    refusals so the visitor never sees a raw error. */
export function freeTierCapMessage(code: FreeTierCode, messageBn?: string | null): string {
  const serverText = typeof messageBn === 'string' ? messageBn.trim() : '';
  return serverText || FREE_TIER_CAP_MESSAGES[code];
}

export interface FreeTierErrorFields {
  code: FreeTierCode;
  messageBn?: string;
  retryAfterSeconds?: number;
}

/** Extract { code, messageBn } from an unknown error payload (HTTP
    error body or SSE error event). Null when it is not a free-tier
    refusal — ordinary errors keep their existing handling. */
export function parseFreeTierErrorFields(payload: unknown): FreeTierErrorFields | null {
  if (!isRecord(payload) || !isFreeTierCode(payload.code)) return null;
  const messageBn = typeof payload.messageBn === 'string' && payload.messageBn.trim()
    ? payload.messageBn
    : undefined;
  const retryAfterSeconds = asNonNegativeInt(payload.retryAfterSeconds);
  return { code: payload.code, ...(messageBn ? { messageBn } : {}), ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}) };
}

/** True for an Error tagged by gemini.ts as a free-tier refusal. */
export function isFreeTierCapError(err: unknown): err is Error & { freeTierCode: FreeTierCode } {
  return isRecord(err) && isFreeTierCode(err.freeTierCode);
}

// ---------------------------------------------------------------------------
// Free-lane opt-in toggle (owner order 2026-12-14): a signed-in key
// holder may choose free lanes instead of own keys. Default OFF
// (existing behaviour unchanged), stored per user+browser
// (localStorage key scoped by Firebase uid). The server re-validates
// every turn: owner/admin enter only with an explicit lane pin,
// and free-turn
// tool fencing applies whenever a free lane serves the turn.
// ---------------------------------------------------------------------------

export function freeLanesToggleKey(uid: string): string {
  return `nexus_use_free_lanes:${uid}`;
}

export function getUseFreeLanes(
  uid: string | null | undefined,
  storage: Pick<Storage, 'getItem'> | undefined =
    typeof localStorage !== 'undefined' ? localStorage : undefined,
): boolean {
  if (!uid || !storage) return false;
  try {
    return storage.getItem(freeLanesToggleKey(uid)) === '1';
  } catch {
    return false;
  }
}

export function setUseFreeLanes(
  uid: string | null | undefined,
  enabled: boolean,
): boolean {
  if (!uid) return false;
  try {
    localStorage.setItem(freeLanesToggleKey(uid), enabled ? '1' : '0');
    return getUseFreeLanes(uid) === enabled;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Preferred free lane (Dashboard lane click): persisted per
// user+browser like the toggle. Clicking a lane is explicit
// consent — for the owner/admin it is what lets a free turn run
// at all, and a pinned train/caution lane serves first with the
// disclosure label (server re-validates every turn; Auto keeps
// the clean-first fencing). Null = Auto.
// ---------------------------------------------------------------------------

function preferredFreeLaneKey(uid: string): string {
  return `nexus_preferred_free_lane:${uid}`;
}

export function getPreferredFreeLane(
  uid: string | null | undefined,
  storage: Pick<Storage, 'getItem'> | undefined =
    typeof localStorage !== 'undefined' ? localStorage : undefined,
): string | null {
  if (!uid || !storage) return null;
  try {
    const v = storage.getItem(preferredFreeLaneKey(uid));
    return v && /^[a-z][a-z0-9]*$/.test(v) && v !== 'morph' ? v : null;
  } catch {
    return null;
  }
}

export function setPreferredFreeLane(
  uid: string | null | undefined,
  laneId: string | null,
): boolean {
  if (!uid) return false;
  try {
    if (laneId === null) localStorage.removeItem(preferredFreeLaneKey(uid));
    else localStorage.setItem(preferredFreeLaneKey(uid), laneId);
    return getPreferredFreeLane(uid) === laneId;
  } catch {
    return false;
  }
}

/** Dashboard grouping: coding lanes first, chat-only after;
 * registry order preserved inside each group. */
export function groupFreeLanes(lanes: FreeLaneStatus[]): {
  coding: FreeLaneStatus[];
  chatOnly: FreeLaneStatus[];
  configuredCount: number;
} {
  return {
    coding: lanes.filter((l) => !l.chatOnly),
    chatOnly: lanes.filter((l) => l.chatOnly),
    configuredCount: lanes.filter((l) => l.configured).length,
  };
}
