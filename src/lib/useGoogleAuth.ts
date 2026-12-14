// Google sign-in — shared session hook (user order 2026-12-06 ~00:02:
// "রেন্ডার থেকে কি সরাও আর গুগল সাইন ইন সিস্টেম করো"; Firebase Auth
// replacement ordered 2026-12-06 ~00:44, replacing the GIS implementation
// pushed as aab54e2).
//
// Firebase Authentication flow: the client signs in with Google via
// signInWithPopup, gets a fresh Firebase ID token and sends it as the
// Bearer token to the server's /api/google/* endpoints, which verify it
// server-side. The ID token is NEVER stored — not in localStorage, not
// in state — and the client holds only the profile the session endpoints
// return, exactly like the GitHub button holds only { connected, login,
// avatarUrl, source } from GET /api/github/connection.
//
// One hook, one session fetch: the drawer account row, SecretsModal and the
// Dashboard Keys tab all read the same identity from here (App creates the
// hook once and passes it down) instead of each fetching the session.
//
// The session profile carries a `role: 'admin' | 'user'` (main admins:
// the two admin accounts, decided server-side from the verified email).
// The role comes from the server session response ONLY — it is never
// derived or hardcoded in the client — and is carried through so a future
// admin panel can reuse it. No admin panel is built here.

import { useState, useEffect, useCallback, useRef } from 'react';
import {
  GoogleAuthProvider,
  getRedirectResult,
  onIdTokenChanged,
  signInWithPopup,
  signInWithRedirect,
  signOut as firebaseSignOut,
} from 'firebase/auth';
import { getFirebaseAuth, isFirebaseConfigured, isFirebaseInitFailed } from './firebaseClient';

export interface GoogleUserProfile {
  /** Stable Firebase Auth user id (the Firebase `uid`) — NOT a Google `sub`. */
  uid: string;
  name?: string;
  email?: string;
  picture?: string;
  /** 'admin' for the site's main admins, 'user' for everyone else.
      Server-decided, from the verified session — never set client-side. */
  role: 'admin' | 'user';
}

export interface GoogleAuthState {
  user: GoogleUserProfile | null;
  /** True while the first session probe is in flight. */
  loading: boolean;
  /** True once the Firebase client config (VITE_FIREBASE_* env vars)
      is present. False when the env vars are absent. */
  configured: boolean;
  /** True while a sign-in attempt is running (Firebase popup open). */
  signingIn: boolean;
  /** Pass3 C27-L5b/M3: hook-level, shared by every button instance. */
  signingOut: boolean;
  error: string | null;
  signIn: () => Promise<void>;
  signOut: () => Promise<void>;
  refresh: () => Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** The session profile, narrowed from an unknown JSON payload. The role
    defaults to 'user' — only an explicit 'admin' from the server counts.
    The id is read from `uid` (Firebase Auth); a legacy `sub` is accepted
    as a fallback and mapped onto `uid` so a server still returning it
    does not silently sign the user out. */
function asGoogleUserProfile(value: unknown): GoogleUserProfile | null {
  if (!isRecord(value)) return null;
  const name = asString(value.name);
  const email = asString(value.email);
  const picture = asString(value.picture);
  const uid = asString(value.uid) ?? asString(value.sub);
  // A27-M2: a profile without a uid is not adoptable — it could carry
  // role:'admin' with no identity to cross-check against Firebase.
  if (!uid) return null;
  return {
    uid,
    ...(name ? { name } : {}),
    ...(email ? { email } : {}),
    ...(picture ? { picture } : {}),
    role: value.role === 'admin' ? 'admin' : 'user',
  };
}

/** R2-P3-S27-M1: explicit signed-out intent. Set when sign-out starts,
 * cleared only by a successful explicit sign-in (or a sign-out that
 * failed before the server session was revoked). While set, refresh()
 * must not auto-align (re-POST sign-in for a restored Firebase
 * session) — that silently undid sign-outs, deterministically when
 * firebaseSignOut threw and the session survived to the next load.
 * Persisted in localStorage so the intent survives a browser
 * restart, matching the Firebase session's own persistence. */
export const SIGNED_OUT_INTENT_KEY = 'nexus_google_signed_out';

interface IntentStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function intentStorage(storage?: IntentStorage): IntentStorage | null {
  if (storage) return storage;
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

// B27-M6: in-memory mirror — blocked/full localStorage used to
// silently defeat intent (fail-open). The mirror is authoritative
// whenever persistence cannot be verified; storage remains the
// cross-reload / cross-tab layer when it works.
let intentMirror: boolean | null = null;
let intentStorageBroken = false;
// Pass3 C27-H1: subscribers (cloud sync) drop cached identity state
// the moment signed-out intent is marked — not at next probe.
const signedOutIntentListeners = new Set<() => void>();
export function onSignedOutIntent(listener: () => void): () => void {
  signedOutIntentListeners.add(listener);
  return () => { signedOutIntentListeners.delete(listener); };
}

export function markSignedOutIntent(storage?: IntentStorage): void {
  intentMirror = true;
  for (const listener of [...signedOutIntentListeners]) {
    try { listener(); } catch { /* listener cleanup is best-effort */ }
  }
  try {
    const store = intentStorage(storage);
    if (!store) { intentStorageBroken = true; return; }
    store.setItem(SIGNED_OUT_INTENT_KEY, '1');
    intentStorageBroken = store.getItem(SIGNED_OUT_INTENT_KEY) !== '1';
  } catch { intentStorageBroken = true; }
}

export function clearSignedOutIntent(storage?: IntentStorage): void {
  intentMirror = false;
  try {
    const store = intentStorage(storage);
    if (!store) { intentStorageBroken = true; return; }
    store.removeItem(SIGNED_OUT_INTENT_KEY);
    intentStorageBroken = store.getItem(SIGNED_OUT_INTENT_KEY) === '1';
  } catch { intentStorageBroken = true; }
}

export function hasSignedOutIntent(storage?: IntentStorage): boolean {
  try {
    const store = intentStorage(storage);
    if (!store) return intentMirror === true;
    const stored = store.getItem(SIGNED_OUT_INTENT_KEY) === '1';
    if (intentStorageBroken && !storage) return intentMirror === true;
    if (stored) { intentMirror = true; return true; }
    // Storage readable and empty: trust it (another tab may have
    // cleared intent with an explicit sign-in) unless our own
    // write was verified broken above.
    if (intentStorageBroken) return intentMirror === true;
    intentMirror = false;
    return false;
  } catch {
    return intentMirror === true;
  }
}

/** Pass3 C27-L3: a once-broken storage flag used to stick forever,
 * so another tab's explicit sign-in never lifted this tab's intent.
 * Re-verify on focus/storage events: write the mirror back and read
 * it; only a verified round-trip clears the broken flag. */
export function reverifyIntentStorage(storage?: IntentStorage): void {
  if (!intentStorageBroken) return;
  try {
    const store = intentStorage(storage);
    if (!store) return;
    if (intentMirror === true) store.setItem(SIGNED_OUT_INTENT_KEY, '1');
    else store.removeItem(SIGNED_OUT_INTENT_KEY);
    intentStorageBroken = (store.getItem(SIGNED_OUT_INTENT_KEY) === '1') !== (intentMirror === true);
  } catch { intentStorageBroken = true; }
}

/** Pass3 C27-L3: adopt another tab's intent change (storage event). */
export function syncSignedOutIntentFromStorage(newValue: string | null): void {
  intentMirror = newValue === '1';
  intentStorageBroken = false;
  if (intentMirror) {
    for (const listener of [...signedOutIntentListeners]) {
      try { listener(); } catch { /* best-effort */ }
    }
  }
}

/** R2-P3-S27-M1: may refresh() fire the alignment sign-in POST?
 * Only for the current generation, with no signed-out intent, a
 * token, and a Firebase uid that still matches the one the probe
 * read (re-checked immediately before the POST), when the slot
 * profile is missing/mismatched. */
export function shouldAutoAlignGoogleSession(args: {
  generationCurrent: boolean;
  signedOutIntent: boolean;
  hasToken: boolean;
  fbUid: string | undefined;
  freshFbUid: string | undefined;
  profileUid: string | undefined;
  mismatch: boolean;
}): boolean {
  if (!args.generationCurrent || args.signedOutIntent || !args.hasToken) return false;
  if (!args.fbUid || args.freshFbUid !== args.fbUid) return false;
  return args.mismatch || !args.profileUid || args.profileUid !== args.fbUid;
}

async function parseJsonSafe(res: Response): Promise<unknown> {
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('application/json')) return null;
  try {
    return (await res.json()) as unknown;
  } catch {
    return null;
  }
}

/** Fresh Firebase ID token for the signed-in user, for Bearer auth on
 * API calls made outside this hook (e.g. the chat POST in gemini.ts,
 * which is not a React component and cannot call the hook).
 *
 * NEVER throws and NEVER logs the token: undefined when signed out,
 * unconfigured, or the refresh fails — callers then send no
 * Authorization header and the server falls back to the pairing-slot
 * identity. The token is never stored anywhere. `getIdToken()` returns
 * the cached token while it is still valid and refreshes it when it
 * has expired. */
/** B27-M3: bound any Firebase promise — a hung token refresh /
 * sign-out wedged the re-entry guards until reload. Resolves
 * `fallback` on timeout; rejections propagate to the caller. */
export function withAuthTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  // Pass3 C27-L4: clear the timer on settle — every token fetch used
  // to leave a live 10 s timer behind.
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<T>((resolve) => { timer = setTimeout(() => { resolve(fallback); }, timeoutMs); }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

/** Pass3 C27-M5/L4: sign the Firebase session out ONLY if it is
 * still the account the caller means — a stale recovery path must
 * never sign out the account that replaced the rejected one.
 * 'timeout' is distinct from success so callers can surface a
 * partial sign-out instead of claiming completion. */
export async function signOutFirebaseIfUid(
  uid: string | null | undefined,
): Promise<'done' | 'timeout' | 'skipped' | 'error'> {
  try {
    const auth = getFirebaseAuth();
    if (!auth) return 'skipped';
    if (uid && auth.currentUser?.uid !== uid) return 'skipped';
    const mark = Symbol('signout-timeout');
    const outcome = await withAuthTimeout<symbol | undefined>(
      firebaseSignOut(auth).then(() => undefined),
      10_000,
      mark,
    );
    return outcome === mark ? 'timeout' : 'done';
  } catch {
    return 'error';
  }
}

export interface GoogleIdTokenWithUid { uid: string; token: string }

/** Pass3 C27-H1/M5: the Firebase uid right now (synchronous), or
 * null when signed out / intent marked. Lets callers bind a
 * snapshot to its owner at schedule time. */
export function getCurrentGoogleUid(): string | null {
  if (hasSignedOutIntent()) return null;
  try { return getFirebaseAuth()?.currentUser?.uid ?? null; } catch { return null; }
}

export async function getFreshGoogleIdTokenWithUid(): Promise<GoogleIdTokenWithUid | undefined> {
  // A27-H1: signed-out intent gates the DATA plane too, not just the
  // UI probe — when the Firebase session survives a sign-out, every
  // token consumer (chat, cloud sync, jobs, voice re-sign-in) used to
  // keep acting as that account while the UI showed signed out.
  if (hasSignedOutIntent()) return undefined;
  try {
    const auth = getFirebaseAuth();
    const fbUser = auth?.currentUser ?? null;
    if (!fbUser) return undefined;
    try {
      // A27-M3: bound the refresh — a hung token fetch blocked the
      // chat POST before it started, with no link to Stop.
      const token = await withAuthTimeout(fbUser.getIdToken(), 10_000, undefined);
      // B27-H1: re-check AFTER the await — sign-out / account
      // switch during the refresh window must not hand back the
      // old account's token.
      if (!token || hasSignedOutIntent()) return undefined;
      if (getFirebaseAuth()?.currentUser?.uid !== fbUser.uid) return undefined;
      return { uid: fbUser.uid, token };
    } catch {
      return undefined;
    }
  } catch {
    return undefined;
  }
}

export async function getFreshGoogleIdToken(): Promise<string | undefined> {
  return (await getFreshGoogleIdTokenWithUid())?.token;
}

// Pass3 C27-M4: EVERY alignment sign-in POST (refresh, VoiceCall
// prepare) is tracked in one module-level set, so sign-in/sign-out
// await all of them — the old single ref was overwritten by
// overlapping refreshes and never saw VoiceCall's POST at all.
const alignmentInFlight = new Set<Promise<unknown>>();
export function trackGoogleAlignment<T>(promise: Promise<T>): Promise<T> {
  alignmentInFlight.add(promise);
  void promise.catch(() => undefined).finally(() => { alignmentInFlight.delete(promise); });
  return promise;
}
export async function waitForGoogleAlignments(): Promise<void> {
  while (alignmentInFlight.size > 0) {
    await Promise.allSettled([...alignmentInFlight]);
  }
}

/** Pass3 C27-M6: headers + BODY under one abort timer. fetchAuth
 * cleared its timer when headers arrived, so a stalled/trickling
 * body hung parseJsonSafe forever and wedged the sign-in/out
 * guards. Every auth call that reads a body goes through here. */
async function fetchAuthJson(
  path: string,
  init?: RequestInit,
  timeoutMs = 20_000,
): Promise<{ res: Response; data: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => { controller.abort(); }, timeoutMs);
  try {
    const res = await fetch(path, { ...init, signal: controller.signal });
    const data = await parseJsonSafe(res);
    return { res, data };
  } finally {
    clearTimeout(timer);
  }
}

/** GET /api/google/connection with the Firebase ID token as the Bearer
    token when one is available. Returns the server profile when the
    session is connected, null otherwise. */
async function fetchConnection(idToken?: string): Promise<{ profile: GoogleUserProfile | null; mismatch: boolean; transient: boolean; authRejected: boolean }> {
  const { res, data } = await fetchAuthJson(
    '/api/google/connection',
    idToken ? { headers: { Authorization: `Bearer ${idToken}` } } : undefined,
  );
  // A27-M1: a 5xx / wake-up HTML page is TRANSIENT, not signed-out.
  // Only a definitive answer (2xx JSON, or 401/403) may clear the user.
  const transient = (!res.ok && res.status !== 401 && res.status !== 403) || data === null;
  if (transient) return { profile: null, mismatch: false, transient: true, authRejected: false };
  // R2-P2-S06-M3: the server verifies the bearer and reports when
  // the pairing slot holds a different account (or none) than the
  // token — refresh() then re-signs-in to align the slot.
  const mismatch = isRecord(data) && data.mismatch === true;
  if (isRecord(data) && data.connected === true) {
    // A slot profile beside a rejected bearer must not mask the
    // rejection (Pass3 C27-M2) — surface both.
    return {
      profile: asGoogleUserProfile(data),
      mismatch,
      transient: false,
      authRejected: Boolean(idToken) && data.authRejected === true,
    };
  }
  // B27-M5 + Pass3 C27-M2: a presented token the server could not
  // verify is signalled explicitly (authRejected:true on a 200 slot
  // answer, or 401/403) — refresh() force-refreshes once. The old
  // server swallowed the verification failure into a plain 200, so
  // this recovery was dead code.
  const authRejected = Boolean(idToken)
    && (res.status === 401 || res.status === 403 || (isRecord(data) && data.authRejected === true));
  return { profile: null, mismatch, transient: false, authRejected };
}

/** Friendly message for a Firebase Auth popup failure. The raw error
    code is never shown to the user. */
function popupErrorMessage(err: unknown): string {
  const code = isRecord(err) ? asString(err.code) : undefined;
  switch (code) {
    case 'auth/popup-closed-by-user':
    case 'auth/cancelled-popup-request':
      return 'Google সাইন ইন শেষ হওয়ার আগেই বন্ধ হয়ে গেছে — আবার চেষ্টা করুন।';
    case 'auth/popup-blocked':
      return 'Google সাইন ইন-এর পপআপ আটকে গেছে — এই সাইটের জন্য পপআপ চালু করে আবার চেষ্টা করুন।';
    case 'auth/unauthorized-domain':
      return 'এই সাইটে Google সাইন ইন এখনো চালু হয়নি — সাইটের মালিককে জানান, অথবা সাইন ইন ছাড়াই ফ্রি সার্ভিস ব্যবহার করুন।';
    case 'auth/network-request-failed':
      return 'Google সাইন ইন হয়নি — ইন্টারনেট সংযোগ দেখে আবার চেষ্টা করুন।';
    case 'auth/web-storage-unsupported':
    case 'auth/operation-not-supported-in-this-environment':
      return 'এই ব্রাউজার ভিউতে Google সাইন ইন চলবে না — Chrome-এ সাইটটি খুলে আবার চেষ্টা করুন।';
    case 'auth/too-many-requests':
      return 'অনেকবার সাইন ইন চেষ্টা হয়েছে — কয়েক মিনিট অপেক্ষা করে আবার চেষ্টা করুন।';
    case 'auth/user-disabled':
      return 'এই Google অ্যাকাউন্টটি এই অ্যাপের জন্য বন্ধ করা আছে।';
    case 'auth/internal-error':
      return 'Google সাইন ইনে সমস্যা হয়েছে — আবার চেষ্টা করুন।';
    default:
      // A27-M6: never leak raw Firebase English into the Bengali UI.
      return 'Google সাইন ইন হয়নি — আবার চেষ্টা করুন।';
  }
}

function googleProvider(): GoogleAuthProvider {
  const provider = new GoogleAuthProvider();
  // B27-L2: always offer the account chooser — Firebase sign-out
  // does not sign out of Google, so without this switching accounts
  // on a shared device may be impossible.
  provider.setCustomParameters({ prompt: 'select_account' });
  return provider;
}

/** B27-M1: transient exchange failure marker (5xx / wake-up /
 * network) — the Firebase session is kept, alignment retries. */
class TransientExchangeError extends Error {}
class DefinitiveExchangeError extends Error {}

export function useGoogleAuth(): GoogleAuthState {
  const [user, setUser] = useState<GoogleUserProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [configured, setConfigured] = useState(isFirebaseConfigured);
  const [signingIn, setSigningIn] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // R2-P2-S27-M5: identity generation. Every refresh/signIn/signOut
  // (and unmount) bumps it; only the latest generation may setUser.
  // Without this a slow probe started before sign-out resolved after
  // it and resurrected the signed-out profile (wrong pool scoping),
  // and a stale null probe could clear a fresh sign-in.
  const generationRef = useRef(0);
  // R2-P3-S27-M1: an alignment sign-in POST already in flight when
  // the user signs out (or signs in as another account) must settle
  // BEFORE the disconnect/sign-in POST, or it can land last and
  // re-populate the slot with the old identity.
  // Pass3 C27-M3: one shared auth-operation lock — sign-in and
  // sign-out refuse while the other runs (generation bumps alone
  // never gated their side effects).
  const authOpRef = useRef<'in' | 'out' | null>(null);
  const settleErrorRef = useRef(false);
  // A27-M4/L3: synchronous re-entry guards (state updates async, so
  // two fast clicks / two instances could both enter).
  const signingInRef = useRef(false);
  const signingOutRef = useRef(false);
  // A27-M1: bounded background retry after a transient probe failure.
  const probeRetryRef = useRef<{ timer: ReturnType<typeof setTimeout> | null; attempts: number; lastFailureAt: number }>({ timer: null, attempts: 0, lastFailureAt: 0 });
  const lastProbeAtRef = useRef(0);
  // B27-L4: consecutive definitive alignment failures — after the
  // bound, stop auto-aligning until an explicit sign-in.
  const alignmentFailuresRef = useRef<{ uid: string | null; count: number }>({ uid: null, count: 0 });

  // Re-reads the Firebase ID token and re-fetches the server connection.
  // Best-effort, mirroring GitHubConnectButton.refresh(): a failed probe
  // clears the session (signed out on first load).
  const refresh = useCallback(async (): Promise<void> => {
    const generation = ++generationRef.current;
    lastProbeAtRef.current = Date.now();
    const scheduleProbeRetry = (): void => {
      // A27-M1: transient failure keeps the previous user and retries
      // in the background (bounded) instead of signing out in the UI
      // until reload.
      // Pass3 C27-M7: the budget replenishes after a quiet period —
      // five failures one sleeping-Render morning used to exhaust
      // retries for the page's whole lifetime.
      if (Date.now() - probeRetryRef.current.lastFailureAt > 60_000) {
        probeRetryRef.current.attempts = 0;
      }
      if (probeRetryRef.current.timer || probeRetryRef.current.attempts >= 5) return;
      probeRetryRef.current.attempts += 1;
      probeRetryRef.current.lastFailureAt = Date.now();
      probeRetryRef.current.timer = setTimeout(() => {
        probeRetryRef.current.timer = null;
        void refresh();
      }, 5_000);
    };
    try {
      // Pass3 C27-M5: capture {uid, token} together — alignment
      // requires token-uid === current fbUid, so a stale refresh
      // can never POST account A's token under account B.
      const tokenWithUid = await getFreshGoogleIdTokenWithUid();
      let idToken = tokenWithUid?.token;
      let tokenUid = tokenWithUid?.uid;
      let { profile, mismatch, transient, authRejected } = await fetchConnection(idToken);
      if (transient) {
        if (generation === generationRef.current) scheduleProbeRetry();
        return;
      }
      if (authRejected && !hasSignedOutIntent()) {
        // B27-M5: the presented token was definitively rejected
        // (revoked/disabled) — force-refresh ONCE and re-probe; if
        // that fails too, clear the Firebase session so chat/cloud
        // stop presenting a dead bearer for up to an hour.
        const fbUser = getFirebaseAuth()?.currentUser ?? null;
        // Only force-refresh the account whose token was rejected.
        if (fbUser && tokenUid && fbUser.uid !== tokenUid) {
          if (generation === generationRef.current) scheduleProbeRetry();
          return;
        }
        let forced: string | undefined;
        let forceTimedOut = false;
        try {
          const timeoutMark = Symbol('timeout');
          const forcedOrTimeout = fbUser
            ? await withAuthTimeout<string | symbol>(fbUser.getIdToken(true), 10_000, timeoutMark)
            : undefined;
          if (forcedOrTimeout === timeoutMark) forceTimedOut = true;
          else forced = forcedOrTimeout as string | undefined;
        } catch { forced = undefined; }
        if (forceTimedOut) {
          // A timeout is not proof of revocation — retry later,
          // keep the session.
          if (generation === generationRef.current) scheduleProbeRetry();
          return;
        }
        if (forced && fbUser && getFirebaseAuth()?.currentUser?.uid === fbUser.uid && !hasSignedOutIntent()) {
          idToken = forced;
          tokenUid = fbUser.uid;
          ({ profile, mismatch, transient, authRejected } = await fetchConnection(idToken));
          if (transient) {
            if (generation === generationRef.current) scheduleProbeRetry();
            return;
          }
        }
        if (authRejected || !forced) {
          // Pass3 C27-M5: uid-checked — never sign out a successor.
          await signOutFirebaseIfUid(tokenUid ?? fbUser?.uid);
          if (generation === generationRef.current) {
            setUser(null);
            setError('Google সেশন শেষ হয়ে গেছে — আবার সাইন ইন করুন।');
          }
          return;
        }
      }
      // B27-M4: attempts reset only on alignment/profile success
      // below — resetting here made alignment-transient retries
      // unbounded (connection ok + alignment 502 looped forever).
      const fbUid = getFirebaseAuth()?.currentUser?.uid;
      // Pass3 C27-M8: failure bound is per-uid — account A's three
      // failures must not suppress account B's auto-align.
      if (alignmentFailuresRef.current.uid !== (fbUid ?? null)) {
        alignmentFailuresRef.current = { uid: fbUid ?? null, count: 0 };
      }
      // Pass3 C27-M5: token belongs to a previous account — do not
      // align with it; a fresh probe (retry) reads B's token.
      if (idToken && tokenUid && fbUid && tokenUid !== fbUid) {
        if (generation === generationRef.current) scheduleProbeRetry();
        return;
      }
      // Pass3 C27-M7: token fetch timed out while a Firebase user
      // exists and the slot is missing/mismatched — schedule the
      // bounded retry instead of presenting signed-out until the
      // next focus/token event.
      if (!idToken && fbUid && !hasSignedOutIntent()
        && (mismatch || !profile || profile.uid !== fbUid)) {
        if (generation === generationRef.current) { setUser(null); scheduleProbeRetry(); }
        return;
      }
      // R2-P2-S06-M3: a restored Firebase session in a browser whose
      // pairing slot is empty or holds another account used to show
      // signed-out / the wrong account while turns acted as the
      // token account. Re-POST sign-in (verified server-side) to
      // align the slot with the token identity.
      // R2-P3-S27-M1: signed-out intent suppresses both the alignment
      // POST and any slot profile a racing sign-in re-populated.
      // shouldAutoAlignGoogleSession also carries the R2-P3-S06-L3
      // guards: a superseded generation, or a Firebase user that is
      // no longer the token's account, must not POST at all (it
      // would resurrect the server slot after disconnect).
      if (hasSignedOutIntent()) {
        if (generation === generationRef.current) {
          setUser(null);
          if (settleErrorRef.current) { settleErrorRef.current = false; setError(null); }
        }
        return;
      }
      if (shouldAutoAlignGoogleSession({
        generationCurrent: generation === generationRef.current,
        signedOutIntent: hasSignedOutIntent(),
        hasToken: Boolean(idToken),
        fbUid,
        freshFbUid: getFirebaseAuth()?.currentUser?.uid,
        profileUid: profile?.uid,
        mismatch,
      }) && idToken && alignmentFailuresRef.current.count < 3) {
        let alignmentTransient = false;
        const alignment = trackGoogleAlignment((async (): Promise<GoogleUserProfile | null> => {
          const { res, data } = await fetchAuthJson('/api/google/signin', {
            method: 'POST',
            // Pass3 C27-M4: alignment (not explicit sign-in) — the
            // server refuses it for a just-disconnected pairing.
            headers: { Authorization: `Bearer ${idToken}`, 'x-google-align': '1' },
          });
          // B27-M4: 5xx / wake-up HTML is transient, not signed-out.
          if (!res.ok && res.status !== 400 && res.status !== 401 && res.status !== 403) alignmentTransient = true;
          if (data === null) alignmentTransient = true;
          return res.ok ? asGoogleUserProfile(data) : null;
        })());
        try {
          const aligned = await alignment;
          // A27-M2: adopt only the Firebase account's own profile.
          if (aligned && aligned.uid === fbUid) {
            alignmentFailuresRef.current = { uid: fbUid, count: 0 };
            probeRetryRef.current.attempts = 0;
            if (generation === generationRef.current) { setUser(aligned); setError(null); }
            return;
          }
        } catch {
          alignmentTransient = true; // network/abort — B27-M4
        }
        if (alignmentTransient) {
          // B27-M4: keep any previous user, retry in background
          // (bounded) — a sleeping server must not present a valid
          // Firebase session as signed out.
          if (generation === generationRef.current) scheduleProbeRetry();
          return;
        }
        // B27-L4: definitive failure — count it; after the bound
        // stop auto-aligning and say so instead of looping forever.
        alignmentFailuresRef.current.count += 1;
        if (generation === generationRef.current) {
          setUser(null);
          if (alignmentFailuresRef.current.count >= 3) {
            setError('Google সাইন ইন সার্ভারে মেলানো যায়নি — আবার সাইন ইন করে দেখুন।');
          }
        }
        return;
      }
      if (idToken && fbUid && alignmentFailuresRef.current.count >= 3
        && (mismatch || !profile || profile.uid !== fbUid)) {
        // B27-L4 bound reached: signed-out UI + error, no more POSTs.
        if (generation === generationRef.current) setUser(null);
        return;
      }
      // A27-M2: a slot profile for a different account than the
      // Firebase session is never adopted as-is.
      if (profile && fbUid && profile.uid !== fbUid) {
        if (generation === generationRef.current) setUser(null);
        return;
      }
      if (generation === generationRef.current) {
        setUser(profile);
        // Pass3 C27-M7/L1: a definitive answer replenishes the
        // retry budget and clears a settle-backstop error — a
        // signed-out user must not keep a stale "refresh" warning.
        probeRetryRef.current.attempts = 0;
        if (profile) { alignmentFailuresRef.current = { uid: profile.uid, count: 0 }; setError(null); }
        else if (settleErrorRef.current) { settleErrorRef.current = false; setError(null); }
      }
    } catch {
      // A27-M1: network failure is transient — keep the previous
      // user, retry in the background.
      if (generation === generationRef.current) scheduleProbeRetry();
    }
  }, []);

  useEffect(() => {
    setConfigured(isFirebaseConfigured);
    // A27-L2: a malformed config must degrade to not-configured,
    // never crash the effect.
    let auth: ReturnType<typeof getFirebaseAuth> = null;
    try { auth = getFirebaseAuth(); } catch { auth = null; }
    if (!auth) {
      // Not configured (or B27-M8 init failed) — the sign-in button
      // shows the setup notice instead of failing generically.
      if (isFirebaseInitFailed()) setConfigured(false);
      setUser(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    let settled = false;
    const settle = () => {
      if (!settled) {
        settled = true;
        if (!cancelled) setLoading(false);
      }
    };
    // Firebase restores the session itself (IndexedDB persistence), so a
    // returning user arrives here already signed in — probe the server
    // connection with a fresh ID token to confirm the site session.
    // A27-M5: onIdTokenChanged (not just auth-state) so token refresh
    // revalidates role/profile; focus/visibility re-probes (throttled)
    // so admin promotion/demotion shows without a reload.
    // B27-M7: error callback + settle backstop — a persistence-layer
    // error (IndexedDB blocked/corrupt) must not leave loading true
    // and the button disabled forever with no error shown.
    // Pass3 C27-L1: 60 s — the first probe can legitimately spend
    // 10 s token + 20 s connection + force-refresh on a sleeping
    // server; the old 20 s backstop fired mid-probe and its error
    // then stuck on a signed-out user. refresh() clears it on a
    // definitive answer (settleErrorRef).
    const settleTimer = setTimeout(() => {
      if (!settled && !cancelled) {
        settleErrorRef.current = true;
        setError('Google সাইন ইন যাচাইয়ে দেরি হচ্ছে — পেজটি রিফ্রেশ করে আবার চেষ্টা করুন।');
      }
      settle();
    }, 60_000);
    const unsubscribe = onIdTokenChanged(auth, () => {
      void refresh().finally(settle);
    }, () => {
      if (!cancelled) setError('Google সাইন ইন যাচাই করা যায়নি — Chrome-এ সাইটটি খুলে আবার চেষ্টা করুন।');
      settle();
    });
    // A27-M6: complete a redirect sign-in (popup-blocked fallback).
    // Pass3 C27-M6: bounded — a hung redirect result never settled.
    void withAuthTimeout(getRedirectResult(auth), 15_000, null).then(async (result) => {
      if (!result || cancelled) return;
      // Pass3 C27-M1: an explicit redirect result IS the user's
      // sign-in intent — clear signed-out intent BEFORE the
      // exchange, or a transient failure leaves refresh() gated
      // forever behind the old intent. Definitive failure below
      // re-marks it.
      clearSignedOutIntent();
      alignmentFailuresRef.current = { uid: result.user.uid, count: 0 };
      try {
        const idToken = await withAuthTimeout<string | undefined>(result.user.getIdToken(), 10_000, undefined);
        if (!idToken) {
          // B27-M1/M3: transient — keep the Firebase session; the
          // alignment probe completes the exchange.
          if (!cancelled) { setError('সার্ভার এখন জেগে উঠছে — একটু পর আবার চেষ্টা হবে।'); void refresh(); }
          return;
        }
        const { res, data } = await fetchAuthJson('/api/google/signin', {
          method: 'POST',
          headers: { Authorization: `Bearer ${idToken}` },
        });
        const profile = res.ok ? asGoogleUserProfile(data) : null;
        if (profile && profile.uid === result.user.uid && !cancelled) {
          clearSignedOutIntent();
          alignmentFailuresRef.current = { uid: profile.uid, count: 0 };
          generationRef.current += 1;
          setUser(profile);
          setError(null);
        } else if (!cancelled && ((!res.ok && res.status !== 400 && res.status !== 401 && res.status !== 403)
          || data === null || (res.ok && !profile))) {
          // Pass3 C27-L2: parenthesised (a cancelled effect must not
          // run this), and a uid-less/non-JSON 200 is transient —
          // same as the popup path — never a session destroyer.
          // B27-M1: transient exchange failure (503/wake-up) keeps
          // the valid Firebase session — no intent, no sign-out.
          setError('সার্ভার এখন জেগে উঠছে — সাইন ইন একটু পর নিজে থেকেই শেষ হবে।');
          void refresh();
        } else if (!cancelled) {
          markSignedOutIntent();
          await signOutFirebaseIfUid(result.user.uid);
          setError('Google সাইন ইন সার্ভারে শেষ হয়নি — আবার চেষ্টা করুন।');
        }
      } catch {
        // B27-M1: network/abort during exchange is transient.
        if (!cancelled) { setError('Google সাইন ইন শেষ হয়নি — ইন্টারনেট দেখে আবার চেষ্টা করুন।'); void refresh(); }
      } finally {
        settle();
      }
    }).catch((err: unknown) => {
      // B27-L1: redirect errors are surfaced (Bengali), not swallowed.
      if (!cancelled) setError(popupErrorMessage(err));
      settle();
    });
    const onVisible = (): void => {
      if (document.visibilityState !== 'visible') return;
      reverifyIntentStorage(); // Pass3 C27-L3
      if (Date.now() - lastProbeAtRef.current < 60_000) return;
      void refresh();
    };
    // Pass3 C27-L3: sign-out/in in another tab updates this tab's
    // intent mirror + UI instead of waiting for a focus probe.
    const onStorage = (e: StorageEvent): void => {
      if (e.key !== SIGNED_OUT_INTENT_KEY) return;
      syncSignedOutIntentFromStorage(e.newValue);
      void refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    window.addEventListener('storage', onStorage);
    return () => {
      cancelled = true;
      clearTimeout(settleTimer);
      // Invalidate any in-flight probe so it cannot setUser after
      // unmount (same generation guard as sign-in/out).
      generationRef.current += 1;
      if (probeRetryRef.current.timer) clearTimeout(probeRetryRef.current.timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      window.removeEventListener('storage', onStorage);
      unsubscribe();
    };
  }, [refresh]);

  const signIn = useCallback(async (): Promise<void> => {
    if (signingInRef.current) return; // A27-M4: ref guard, not state
    // Pass3 C27-M3: shared lock — never race a running sign-out.
    if (authOpRef.current === 'out') {
      setError('সাইন আউট চলছে — একটু অপেক্ষা করে আবার সাইন ইন করুন।');
      return;
    }
    authOpRef.current = 'in';
    signingInRef.current = true;
    alignmentFailuresRef.current = { uid: null, count: 0 };
    generationRef.current += 1;
    setError(null);
    setSigningIn(true);
    let popupSucceeded = false;
    const popupUidRef = { current: null as string | null };
    try {
      const auth = getFirebaseAuth();
      if (!auth) {
        throw new Error('Google sign-in is not set up yet — the Firebase web config (VITE_FIREBASE_* env vars) is missing on this server.');
      }
      // Firebase popup (user gesture — this call runs inside the click
      // handler). The ID token rides ONLY as an Authorization Bearer
      // header for the server exchange — never in a JSON body (a body
      // token lands in request logs / error reports) and never stored
      // anywhere on the client.
      let result;
      try {
        result = await signInWithPopup(auth, googleProvider());
      } catch (popupErr: unknown) {
        // A27-M6: popup-blocked / unsupported-environment falls back
        // to the redirect flow (completed in the mount effect).
        const popupCode = isRecord(popupErr) ? asString(popupErr.code) : undefined;
        if (popupCode === 'auth/popup-blocked'
          || popupCode === 'auth/operation-not-supported-in-this-environment') {
          await signInWithRedirect(auth, googleProvider());
          return;
        }
        throw popupErr;
      }
      popupSucceeded = true;
      popupUidRef.current = result.user.uid;
      // Pass3 C27-M1: explicit popup success is the sign-in intent
      // — clear signed-out intent before the exchange so a
      // transient failure can self-complete via refresh().
      clearSignedOutIntent();
      alignmentFailuresRef.current = { uid: result.user.uid, count: 0 };
      const idToken = await withAuthTimeout<string | undefined>(result.user.getIdToken(), 10_000, undefined);
      if (!idToken) throw new TransientExchangeError('token timeout');
      // R2-P3-S27-M1: let any in-flight alignment POST for the
      // previous identity settle first, so it cannot land after this
      // sign-in and re-populate the slot with the old account.
      await waitForGoogleAlignments();
      const { res, data } = await fetchAuthJson('/api/google/signin', {
        method: 'POST',
        headers: { Authorization: `Bearer ${idToken}` },
      });
      if (!res.ok) {
        // B27-M1: 5xx/503/wake-up is transient — keep the session.
        if (res.status !== 400 && res.status !== 401 && res.status !== 403) {
          throw new TransientExchangeError(`exchange HTTP ${String(res.status)}`);
        }
        throw new DefinitiveExchangeError('exchange refused');
      }
      if (data === null) throw new TransientExchangeError('exchange non-JSON');
      const profile = asGoogleUserProfile(data);
      if (!profile) throw new TransientExchangeError('exchange no profile');
      // A27-M2: the adopted profile must be the popup account's.
      if (profile.uid !== result.user.uid) {
        throw new DefinitiveExchangeError('uid mismatch');
      }
      // Invalidate probes started during the popup (onAuthStateChanged
      // fires refresh) so a late null cannot clear this sign-in.
      generationRef.current += 1;
      // R2-P3-S27-M1: an explicit successful sign-in is the only
      // thing that lifts signed-out intent.
      clearSignedOutIntent();
      setUser(profile);
    } catch (err: unknown) {
      const code = isRecord(err) ? asString(err.code) : undefined;
      // B27-M1: transient exchange failure (5xx/network/timeout)
      // after a successful popup keeps the valid Firebase session
      // and lets refresh() alignment complete it — destroying the
      // session over a sleeping server forced a full redo.
      const transient = err instanceof TransientExchangeError
        || (popupSucceeded && !(code && code.startsWith('auth/'))
          && !(err instanceof DefinitiveExchangeError));
      if (popupSucceeded && transient) {
        setError('সার্ভার এখন জেগে উঠছে — সাইন ইন একটু পর নিজে থেকেই শেষ হবে।');
        void refresh();
      } else {
        // A27-H2: definitive failure — roll the Firebase session
        // back (and mark intent so a racing alignment cannot
        // resurrect the slot).
        if (popupSucceeded) {
          markSignedOutIntent();
          generationRef.current += 1;
          setUser(null);
          // Pass3 C27-M5: only the popup account's session.
          await signOutFirebaseIfUid(popupUidRef.current);
        }
        setError(code && code.startsWith('auth/') ? popupErrorMessage(err) : 'Google সাইন ইন হয়নি — আবার চেষ্টা করুন।');
      }
    } finally {
      signingInRef.current = false;
      if (authOpRef.current === 'in') authOpRef.current = null;
      setSigningIn(false);
    }
  }, [refresh]);

  // Sign-out mirrors GitHubConnectButton.disconnect(): on failure, stay
  // signed in and show the error — a failed disconnect must not claim a
  // sign-out. The server session is revoked FIRST (with the current ID
  // token as Bearer) so a failed revoke leaves the Firebase session
  // untouched; only then is the Firebase session signed out. Nothing is
  // cleared from localStorage for the session itself (nothing was
  // stored); the per-account key list is server-side.
  const signOut = useCallback(async (): Promise<void> => {
    if (signingOutRef.current) return; // A27-L3: hook-level guard
    // Pass3 C27-M3: shared lock — never race a running sign-in.
    if (authOpRef.current === 'in') {
      setError('সাইন ইন চলছে — শেষ হলে আবার সাইন আউট করুন।');
      return;
    }
    authOpRef.current = 'out';
    signingOutRef.current = true;
    setSigningOut(true);
    try {
    // Invalidate in-flight probes first: none may resurrect the
    // profile after this sign-out clears it.
    generationRef.current += 1;
    // R2-P3-S27-M1: record intent BEFORE the disconnect POST so a
    // refresh probe racing this sign-out cannot fire an alignment
    // sign-in POST that lands after the disconnect.
    markSignedOutIntent();
    setError(null);
    // R2-P3-S27-M1: an alignment POST already in flight must land
    // BEFORE the disconnect below, never after it.
    // Pass3 C27-M4: await the whole tracked set (refresh +
    // VoiceCall); a client-aborted alignment that still lands
    // server-side is refused there by the disconnect tombstone.
    await waitForGoogleAlignments();
    const signOutUid = (() => { try { return getFirebaseAuth()?.currentUser?.uid ?? null; } catch { return null; } })();
    try {
      const auth = getFirebaseAuth();
      const fbUser = auth?.currentUser ?? null;
      // R2-P2-S06-M2: always disconnect server-side, even when the
      // Firebase user is already gone (expired/cleared in another
      // tab) — the route authorises by pairing cookie, and skipping
      // it left the stored identity to resurrect on the next probe.
      // NOTE: intent is already marked, so getFreshGoogleIdToken
      // would refuse (A27-H1) — read the token directly here; this
      // disconnect is the one call that must carry it.
      // B27-M3: bounded — on timeout proceed without a token (the
      // route authorises by pairing cookie) instead of wedging.
      const idToken = fbUser
        ? await withAuthTimeout<string | undefined>(fbUser.getIdToken().catch(() => undefined), 10_000, undefined)
        : undefined;
      const { res } = await fetchAuthJson(
        '/api/google/disconnect',
        {
          method: 'POST',
          ...(idToken ? { headers: { Authorization: `Bearer ${idToken}` } } : {}),
        },
      );
      // R2-P3-S06-L2: a disconnect 401 means no pairing id was
      // presented, i.e. there is no stored slot to delete —
      // regardless of whether a Firebase user remains. Tolerating
      // it only without a Firebase user made sign-out impossible
      // when the pairing cookie was gone but the Firebase session
      // persisted: every attempt threw before firebaseSignOut.
      if (!res.ok && res.status !== 401) {
        // B27-M2: only a 4xx refusal is definitive. A 5xx (or
        // 408/429) is ambiguous — the disconnect may have landed
        // server-side before a later step threw — so it takes the
        // lost-response path below: intent kept, no silent
        // re-sign-in on the next refresh.
        const definitive = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
        const httpErr = new Error('Google থেকে সাইন আউট হয়নি — আবার চেষ্টা করুন।') as Error & { definitive?: boolean };
        httpErr.definitive = definitive;
        throw httpErr;
      }
      // The server session is gone, so the site session is over even if
      // the local Firebase sign-out below throws — clear the local user
      // and surface that error instead of claiming to still be signed in.
      // Pass3 C27-L4/L5d: timeout is reported as partial (intent
      // still masks the session); sign-out here means this browser
      // + server slot — the Firebase refresh token is not revoked
      // server-side, other devices stay signed in by design.
      const fbOutcome = await signOutFirebaseIfUid(fbUser?.uid);
      if (fbOutcome === 'timeout' || fbOutcome === 'error') {
        setError('Google থেকে সাইন আউট পুরোপুরি শেষ হয়নি — এই ব্রাউজারে আপনি সাইন আউট আছেন।');
      }
      generationRef.current += 1;
      setUser(null);
    } catch (err: unknown) {
      // A27-L3: only a DEFINITIVE refusal lifts intent. A lost
      // response may mean the disconnect DID land server-side —
      // clearing intent then auto-aligns and silently signs back in.
      // Keep intent, drop the local session, and say so.
      if (isRecord(err) && err.definitive === true) {
        clearSignedOutIntent();
        setError('Google থেকে সাইন আউট হয়নি — আবার চেষ্টা করুন।');
        throw new Error('Google থেকে সাইন আউট হয়নি — আবার চেষ্টা করুন।');
      }
      generationRef.current += 1;
      setUser(null);
      await signOutFirebaseIfUid(signOutUid);
      setError('সাইন আউট নিশ্চিত করা যায়নি — এই ব্রাউজারে আপনি সাইন আউট আছেন।');
    }
    } finally {
      signingOutRef.current = false;
      if (authOpRef.current === 'out') authOpRef.current = null;
      setSigningOut(false);
    }
  }, []);

  return { user, loading, configured, signingIn, signingOut, error, signIn, signOut, refresh };
}
