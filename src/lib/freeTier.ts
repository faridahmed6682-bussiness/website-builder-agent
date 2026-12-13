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
// SERVER SIGNAL NEEDED FOR INTEGRATION (does not exist yet at base
// 4182e50 — the UI degrades gracefully without it, see below):
//   GET /api/free-tier/status  (public, no auth, no secrets)
//     200 { "freeTierAvailable": boolean,
//           "dailyLimit": null,          // no turn limit — always null
//           "remainingToday": null,
//           "resetsAt": null }
//   A nested { "freeTier": { "available": boolean, ... } } shape is
//   also accepted. Until the endpoint exists the fetch 404s, the
//   status stays null ("unknown") and the banner falls back to the
//   client-side heuristic in shouldShowFreeTierBanner (signed-out or
//   keyless visitor, never the admin/owner, never a key holder).
//   When the server DOES answer, an explicit freeTierAvailable:false
//   (kill switch / closed today / upstream down) always hides the
//   banner, so the UI never promises a free tier that is off.
//
// Cap-hit contract (R04 §9): the server refuses a capped free turn
// with HTTP 429 { code, messageBn } or streams the Bengali messageBn
// as the assistant reply. The codes are pinned here; gemini.ts tags
// such errors with `freeTierCode` and App renders messageBn as a
// friendly assistant message — never a raw "Server error 429", never
// the rate-limit cooldown, never the secrets modal.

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

export interface FreeTierStatus {
  /** Server verdict: is the free tier open right now? */
  available: boolean;
  /** Free messages per day for this visitor, when the server says. */
  dailyLimit?: number;
  /** Free messages left today for this visitor, when the server says. */
  remainingToday?: number;
  /** ISO timestamp of the next reset (Dhaka midnight), when given. */
  resetsAt?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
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
  return {
    available,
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
): Promise<FreeTierStatus | null> {
  try {
    const res = await fetchImpl('/api/free-tier/status', { credentials: 'include' });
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
  if (inputs.serverAvailable === false) return false;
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
  void status;
  const trainNote = ' কিছু ফ্রি মডেল প্রম্পট শেখার কাজে ব্যবহার করতে পারে, তাই গোপন বা ব্যক্তিগত কোড এখানে দেবেন না।';
  const body = signedIn
    ? `আপনার অ্যাকাউন্টে এখন নিজের সচল API key পাওয়া যাচ্ছে না, তাই ফ্রি মডেল দিয়ে চ্যাট ও ওয়েবসাইট বানানো যাচ্ছে। ফ্রি টার্নের কোনো সীমা নেই — যত খুশি মেসেজ পাঠাতে পারবেন; একসঙ্গে সীমিত সংখ্যক ফ্রি ব্যবহারকারী কাজ করতে পারেন, তাই মাঝে মাঝে একটু অপেক্ষা লাগতে পারে।${trainNote} অপেক্ষা ছাড়া ব্যবহার করতে Keys ট্যাবে নিজের ফ্রি API key যোগ করুন।`
    : `নিজের API key ছাড়াই ফ্রি মডেল দিয়ে এখনই চ্যাট ও ওয়েবসাইট বানাতে পারবেন। ফ্রি টার্নের কোনো সীমা নেই — যত খুশি মেসেজ পাঠাতে পারবেন; একসঙ্গে সীমিত সংখ্যক ফ্রি ব্যবহারকারী কাজ করতে পারেন, তাই মাঝে মাঝে একটু অপেক্ষা লাগতে পারে।${trainNote} অপেক্ষা ছাড়া ব্যবহার করতে Google দিয়ে সাইন ইন করে Keys ট্যাবে নিজের ফ্রি API key যোগ করুন।`;
  return { title: 'ফ্রি টিয়ার চালু আছে', body };
}

/** Local Bengali fallback per refusal code (R04 §9 copy) — used only
    when the server sent a code without its own messageBn. Friendly,
    states the reset, offers the own-key path; never mentions IPs,
    bots, status codes or upstream names. */
const FREE_TIER_CAP_MESSAGES: Record<FreeTierCode, string> = {
  // Legacy codes: no turn/build cap emits them any more.
  FREE_TIER_DAILY_CAP:
    'ফ্রি সার্ভিস এখন সাময়িকভাবে ব্যস্ত আছে। একটু পর আবার চেষ্টা করুন — ফ্রি মেসেজের কোনো দৈনিক সীমা নেই।',
  FREE_TIER_BUILD_CAP:
    'ফ্রি সার্ভিস এখন সাময়িকভাবে ব্যস্ত আছে। একটু পর আবার চেষ্টা করুন — ফ্রি ওয়েবসাইট বানানোর কোনো দৈনিক সীমা নেই।',
  FREE_TIER_BUSY:
    'এখন অনেকেই ফ্রি সার্ভিস ব্যবহার করছেন, একটু ব্যস্ত আছে। ১–২ মিনিট পর আবার চেষ্টা করুন।',
  FREE_TIER_CLOSED_TODAY:
    'ফ্রি সার্ভিস এখন সাময়িকভাবে বন্ধ আছে। কিছুক্ষণ পর চেষ্টা করুন — ফ্রি টার্নের কোনো সীমা নেই।',
  FREE_TIER_UPSTREAM_DOWN:
    'ফ্রি সার্ভিস এখন সাময়িকভাবে বন্ধ আছে। কিছুক্ষণ পর চেষ্টা করুন, অথবা Keys ট্যাবে নিজের key যোগ করে এখনই চালিয়ে যান।',
  FREE_TIER_PAIRING_REQUIRED:
    'ফ্রি সার্ভিস শুরু করতে পেজটি একবার রিফ্রেশ করে আবার চেষ্টা করুন। নিজের ফ্রি key যোগ করলেও এখনই ব্যবহার করতে পারবেন।',
  FREE_TIER_DISABLED:
    'ফ্রি সার্ভিস এখন সাময়িকভাবে বন্ধ আছে। কিছুক্ষণ পর চেষ্টা করুন, অথবা Keys ট্যাবে নিজের key যোগ করে এখনই চালিয়ে যান।',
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
}

/** Extract { code, messageBn } from an unknown error payload (HTTP
    error body or SSE error event). Null when it is not a free-tier
    refusal — ordinary errors keep their existing handling. */
export function parseFreeTierErrorFields(payload: unknown): FreeTierErrorFields | null {
  if (!isRecord(payload) || !isFreeTierCode(payload.code)) return null;
  const messageBn = typeof payload.messageBn === 'string' && payload.messageBn.trim()
    ? payload.messageBn
    : undefined;
  return { code: payload.code, ...(messageBn ? { messageBn } : {}) };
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
// every turn: owner/admin never enter the free tier, and free-turn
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
  on: boolean,
  storage: Pick<Storage, 'setItem' | 'removeItem'> | undefined =
    typeof localStorage !== 'undefined' ? localStorage : undefined,
): void {
  if (!uid || !storage) return;
  try {
    if (on) storage.setItem(freeLanesToggleKey(uid), '1');
    else storage.removeItem(freeLanesToggleKey(uid));
  } catch { /* blocked storage — toggle simply does not persist */ }
}
