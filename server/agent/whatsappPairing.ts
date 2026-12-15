// WhatsApp linked-device pairing backend (2026-12-15).
//
// App contract (WhatsAppPairing.kt / WhatsAppTools.kt):
//   GET  /api/whatsapp/pairing/status
//   POST /api/whatsapp/pairing/start       {"phone":"8801…"}
//   POST /api/whatsapp/pairing/disconnect  {}
//   GET  /api/whatsapp/chats|messages, POST /api/whatsapp/send
// Every call carries BOTH a Firebase Bearer token and the site
// pairing id (x-nexus-pairing); the routes in server.ts verify
// both and bind them to the same account before touching state.
//
// Honesty rule: a pairing code is only ever a code a real
// WhatsApp linked-device transport (e.g. Baileys) obtained from
// WhatsApp for that phone number, and "connected" only ever a
// transport-confirmed open session. This module never invents a
// code or a connected state. No transport ships today — assessed
// 2026-12-16, exact blocker (full design + evidence in
// docs/WHATSAPP_BAILEYS_SESSION.md):
//   * Durable credentials are SOLVABLE: encrypted Firestore store
//     (browserProfileStore precedent) survives the ephemeral disk.
//   * An always-on socket is NOT available: Render Free sleeps
//     after 15 min idle (docs/CHAT_AGENT_SITE.md), killing the
//     linked-device WebSocket; neither free service can host it
//     safely — the api service runs a 256 MB heap cap in 512 MB
//     with a proven OOM history, and the worker deliberately
//     holds no Firebase/secret env because it executes generated
//     code, so WhatsApp credentials must never live there.
//   * Baileys is unofficial linked-device automation: ban risk
//     to the owner's number needs his explicit acceptance, and
//     pairing can only be proven with his phone in hand.
// So the default transport is unavailable, `start` answers 501
// (the app renders that as "server pairing is not set up yet" +
// wa.me hand-off), and status answers not_connected with
// available:false plus the machine-readable blocker below.
// When a real transport lands (always-on host + the durable
// store in the design doc), it implements WhatsAppTransport and
// is installed via setWhatsAppTransport — no route/app change.

type WhatsAppPairingStateName =
  | 'not_connected'
  | 'awaiting_code'
  | 'connected';

export interface WhatsAppPairingStatus {
  success: true;
  state: WhatsAppPairingStateName;
  connected: boolean;
  /** False when no linked-device transport is installed. */
  available: boolean;
  /** Exact blocker code when available is false (additive field;
   * older app builds ignore it). */
  blocker?: string;
  phone?: string;
  pairingCode?: string;
  /** Epoch ms when an awaiting_code pairing stops being valid. */
  expiresAt?: number;
  message?: string;
}

/** What a real linked-device transport must provide. */
interface WhatsAppTransport {
  /** Begin pairing for `phone`; resolves with the code WhatsApp
   * issued for that number (never a locally invented one). */
  startPairing(uid: string, phone: string): Promise<{ pairingCode: string }>;
  /** Live session truth for this account. */
  sessionState(uid: string): Promise<
    | { state: 'connected'; phone: string }
    | { state: 'awaiting_code'; pairingCode?: string }
    | { state: 'not_connected' }
  >;
  /** Log the linked device out and drop its credentials. */
  disconnect(uid: string): Promise<void>;
}

export const WHATSAPP_PAIRING_UNAVAILABLE_CODE =
  'WHATSAPP_PAIRING_UNAVAILABLE';
/** Why no transport ships: no always-on host on the free tier
 * (see header + docs/WHATSAPP_BAILEYS_SESSION.md). */
export const WHATSAPP_BLOCKER_NO_ALWAYS_ON_HOST =
  'WHATSAPP_NO_ALWAYS_ON_HOST';
export const WHATSAPP_UNAVAILABLE_MESSAGE =
  'WhatsApp server pairing is not set up yet — there is no ' +
  'linked-device session on the server, so the agent cannot ' +
  'receive or send WhatsApp messages.';

/** Pairing codes live a few minutes; the app polls ~3 minutes. */
export const WHATSAPP_PAIRING_TTL_MS = 3 * 60_000;

interface PairingRecord {
  phone: string;
  pairingCode: string;
  startedAt: number;
  expiresAt: number;
}

// Per-account pending-pairing records. In-memory by design: a
// pending code is worthless after a restart (the transport
// socket that issued it is gone), so persisting it would only
// risk showing a dead code as live. Connected truth is always
// re-read from the transport, never cached here.
const pendingByUid = new Map<string, PairingRecord>();

let transport: WhatsAppTransport | null = null;

/** Install (or clear, with null) the linked-device transport. */
export function setWhatsAppTransport(next: WhatsAppTransport | null): void {
  transport = next;
  if (!next) pendingByUid.clear();
}

export function whatsAppTransportAvailable(): boolean {
  return transport !== null;
}

/**
 * Normalise a user-typed number to bare country-code digits.
 * Mirrors the app's normalizeWhatsAppPhone exactly: blank -> '',
 * letters / local 0-prefixed / outside 7–15 digits -> null.
 */
export function normalizeWhatsAppPhone(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (/[^0-9+ \-().]/.test(trimmed)) return null;
  const plusCount = (trimmed.match(/\+/g) ?? []).length;
  if (plusCount > 1 || (trimmed.includes('+') && !trimmed.startsWith('+'))) {
    return null;
  }
  let digits = trimmed.replace(/[^0-9]/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('0')) return null;
  if (digits.length > 0 && (digits.length < 7 || digits.length > 15)) {
    return null;
  }
  return digits;
}

function livePending(uid: string, now: number): PairingRecord | null {
  const record = pendingByUid.get(uid);
  if (!record) return null;
  if (now >= record.expiresAt) {
    pendingByUid.delete(uid);
    return null;
  }
  return record;
}

function notConnectedStatus(): WhatsAppPairingStatus {
  return {
    success: true,
    state: 'not_connected',
    connected: false,
    available: transport !== null,
    ...(transport === null
      ? {
          message: WHATSAPP_UNAVAILABLE_MESSAGE,
          blocker: WHATSAPP_BLOCKER_NO_ALWAYS_ON_HOST,
        }
      : {}),
  };
}

/** Current pairing truth for one account. */
export async function whatsAppPairingStatus(
  uid: string,
  now: number = Date.now(),
): Promise<WhatsAppPairingStatus> {
  if (!transport) return notConnectedStatus();
  const session = await transport.sessionState(uid);
  if (session.state === 'connected') {
    pendingByUid.delete(uid);
    return {
      success: true,
      state: 'connected',
      connected: true,
      available: true,
      phone: session.phone,
    };
  }
  const pending = livePending(uid, now);
  if (session.state === 'awaiting_code' || pending) {
    const code = session.state === 'awaiting_code'
      ? session.pairingCode ?? pending?.pairingCode
      : pending?.pairingCode;
    return {
      success: true,
      state: 'awaiting_code',
      connected: false,
      available: true,
      ...(pending ? { phone: pending.phone, expiresAt: pending.expiresAt } : {}),
      ...(code ? { pairingCode: code } : {}),
    };
  }
  return notConnectedStatus();
}

export type WhatsAppStartResult =
  | { ok: true; status: WhatsAppPairingStatus }
  | {
      ok: false;
      httpStatus: number;
      error: string;
      code: string;
      blocker?: string;
    };

/** Begin pairing. Without a transport this is an honest 501 —
 * never a fabricated code. */
export async function startWhatsAppPairing(
  uid: string,
  rawPhone: unknown,
  now: number = Date.now(),
): Promise<WhatsAppStartResult> {
  const phone = normalizeWhatsAppPhone(rawPhone);
  if (!phone) {
    return {
      ok: false,
      httpStatus: 400,
      error:
        'Enter your WhatsApp number with country code ' +
        '(not starting with 01).',
      code: 'WHATSAPP_PHONE_INVALID',
    };
  }
  if (!transport) {
    return {
      ok: false,
      httpStatus: 501,
      error: WHATSAPP_UNAVAILABLE_MESSAGE,
      code: WHATSAPP_PAIRING_UNAVAILABLE_CODE,
      blocker: WHATSAPP_BLOCKER_NO_ALWAYS_ON_HOST,
    };
  }
  const current = await whatsAppPairingStatus(uid, now);
  if (current.state === 'connected') {
    // Already linked (possibly to another number): report the
    // live session instead of starting a second pairing over it.
    return { ok: true, status: current };
  }
  const { pairingCode } = await transport.startPairing(uid, phone);
  const record: PairingRecord = {
    phone,
    pairingCode,
    startedAt: now,
    expiresAt: now + WHATSAPP_PAIRING_TTL_MS,
  };
  pendingByUid.set(uid, record);
  return {
    ok: true,
    status: {
      success: true,
      state: 'awaiting_code',
      connected: false,
      available: true,
      phone,
      pairingCode,
      expiresAt: record.expiresAt,
    },
  };
}

/** Disconnect: drop any pending pairing and, when a transport
 * exists, log the linked device out. Idempotent. */
export async function disconnectWhatsApp(
  uid: string,
): Promise<WhatsAppPairingStatus> {
  pendingByUid.delete(uid);
  if (transport) await transport.disconnect(uid);
  return notConnectedStatus();
}

/**
 * Auth decision for /api/whatsapp/… (pure; server.ts does the
 * IO). Both credentials are mandatory, matching the app: a
 * verified Firebase Bearer uid AND a site pairing id bound to
 * that same account (stored identity uid matches), or the
 * recorded owner pairing presenting an admin Bearer. Anything
 * else fails closed — pairing state is per-account and must
 * never be read or mutated anonymously or cross-account.
 */
export function authorizeWhatsAppRequest(input: {
  bearerUid: string | null;
  pairingId: string | null;
  pairingUid: string | null;
  isOwnerPairing: boolean;
  isAdmin: boolean;
}): { allowed: true; uid: string } | { allowed: false; httpStatus: 401 | 403; error: string } {
  if (!input.bearerUid) {
    return {
      allowed: false,
      httpStatus: 401,
      error: 'Sign in to the site first, then connect WhatsApp.',
    };
  }
  if (!input.pairingId) {
    return {
      allowed: false,
      httpStatus: 403,
      error: 'Sign in to the site first, then connect WhatsApp.',
    };
  }
  const bound = input.pairingUid !== null && input.pairingUid === input.bearerUid;
  const ownerAdmin = input.isOwnerPairing && input.isAdmin;
  if (!bound && !ownerAdmin) {
    return {
      allowed: false,
      httpStatus: 403,
      error: 'Sign in to the site first, then connect WhatsApp.',
    };
  }
  return { allowed: true, uid: input.bearerUid };
}

/** Test seam: forget all pending pairings + transport. */
export function resetWhatsAppPairingForTests(): void {
  pendingByUid.clear();
  transport = null;
}
