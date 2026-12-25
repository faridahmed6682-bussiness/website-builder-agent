// Pairing client support.
//
// SERVER LOCK REMOVED (2026-12-05, user order "হ্যাঁ, তালা খুলে দাও"):
// the token half of this module is deleted — no stored server token in
// localStorage, no pair-token helpers, no fetch wrapper, no lock
// screen. /api/* is public and no token is attached to any request.
//
// What stays: the per-pairing helpers (pairings list, adopt-owner, own
// pairing status). Pairing still identifies a browser for ownership /
// GitHub slots (see server/auth.ts); the pair endpoints themselves stay
// server-side but nothing in the client invokes them for locking —
// Settings' "Pair this browser" no-ops with no stored token.

export interface PairingInfo {
  id: string;
  createdAt: number;
  lastSeenAt: number;
  isOwner: boolean;
}

const OWN_PAIRING_ID_KEY = 'nexus_pairing_id';

export function getOwnPairingId(): string {
  try {
    return localStorage.getItem(OWN_PAIRING_ID_KEY) || '';
  } catch {
    return '';
  }
}

function setOwnPairingId(id: string): void {
  try {
    if (id) localStorage.setItem(OWN_PAIRING_ID_KEY, id);
  } catch { /* private mode — the list just won't tag this browser */ }
}

/** R2-P3-S27-L4: narrow the pairings list per row — malformed rows
 * are dropped and unknown fields stripped instead of casting the
 * server array wholesale (the Settings UI dereferences id/dates). */
export function parsePairings(value: unknown): PairingInfo[] {
  if (!Array.isArray(value)) return [];
  const out: PairingInfo[] = [];
  for (const row of value) {
    if (typeof row !== 'object' || row === null) continue;
    const r = row as Record<string, unknown>;
    if (typeof r.id !== 'string' || !r.id) continue;
    if (typeof r.createdAt !== 'number' || !Number.isFinite(r.createdAt)) continue;
    if (typeof r.lastSeenAt !== 'number' || !Number.isFinite(r.lastSeenAt)) continue;
    out.push({
      id: r.id,
      createdAt: r.createdAt,
      lastSeenAt: r.lastSeenAt,
      isOwner: r.isOwner === true,
    });
  }
  return out;
}

/** GET /api/auth/pairings — owner-only. Resolves with the list, or
 * rejects with an Error whose message is 'not-owner' when the caller
 * is paired but not an owner (HTTP 403), so the UI can say so plainly
 * instead of showing a generic failure. */
export async function fetchPairings(): Promise<PairingInfo[]> {
  const res = await fetch('/api/auth/pairings');
  if (res.status === 403) throw new Error('not-owner');
  if (!res.ok) throw new Error(`Pairings list failed (HTTP ${String(res.status)})`);
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    throw new Error('Pairings list was not JSON');
  }
  const rec = (typeof data === 'object' && data !== null) ? data as Record<string, unknown> : {};
  if (!Array.isArray(rec.pairings)) throw new Error('Pairings list was not JSON');
  return parsePairings(rec.pairings);
}

/** POST /api/auth/pairings/:id/adopt-owner — owner-only. Promotes a
 * paired browser into the owner set, so its Verify/Lint/Install and
 * other owner-only routes stop 403ing. The adopted browser picks the
 * powers up on its next request — no reload needed there. */
export async function adoptPairing(id: string): Promise<boolean> {
  // Network failure must resolve false, never reject: the Settings
  // caller awaits this inside try/finally with no catch, so a throw
  // became an unhandled rejection and the Adopt click silently did
  // nothing (R2-P1-S27-L2).
  try {
    const res = await fetch(`/api/auth/pairings/${encodeURIComponent(id)}/adopt-owner`, { method: 'POST' });
    return res.ok;
  } catch {
    return false;
  }
}

/** GET /api/auth/me — this browser's own pairing id + owner state, so
 * the UI can tell (without the pairings list) whether this browser is
 * an owner, and tag itself in the list. Never reveals other pairings. */
export async function fetchOwnPairingStatus(): Promise<{ pairingId: string | null; isOwner: boolean }> {
  // Network failure must resolve the same fallback as a non-OK
  // response, never reject: the Settings caller awaits this with no
  // .catch, so a throw became an unhandled rejection and the pairing
  // id silently never updated (R2-P1-S27-L2).
  let res: Response;
  try {
    res = await fetch('/api/auth/me');
  } catch {
    return { pairingId: getOwnPairingId() || null, isOwner: false };
  }
  if (!res.ok) return { pairingId: getOwnPairingId() || null, isOwner: false };
  try {
    const data = await res.json() as { pairingId?: unknown; isOwner?: unknown };
    const pairingId = typeof data.pairingId === 'string' ? data.pairingId : null;
    if (pairingId) setOwnPairingId(pairingId);
    return { pairingId, isOwner: data.isOwner === true };
  } catch {
    return { pairingId: getOwnPairingId() || null, isOwner: false };
  }
}

export async function createPairingCode(scope: 'owner' | 'extension' = 'owner'): Promise<string> {
  const res = await fetch('/api/auth/pair-code', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope }),
  });
  if (!res.ok) throw new Error('not-owner');
  const d = await res.json() as { code?: string };
  if (!d.code) throw new Error('no code');
  return d.code;
}
