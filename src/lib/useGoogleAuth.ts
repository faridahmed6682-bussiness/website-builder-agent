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

export function markSignedOutIntent(storage?: IntentStorage): void {
  intentMirror = true;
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
  return Promise.race([
    promise,
    new Promise<T>((resolve) => { setTimeout(() => { resolve(fallback); }, timeoutMs); }),
  ]);
}

export async function getFreshGoogleIdToken(): Promise<string | undefined> {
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
      return token;
    } catch {
      return undefined;
    }
  } catch {
    return undefined;
  }
}

/** A27-M3: every auth fetch is time-bounded (sleeping Render). */
async function fetchAuth(path: string, init?: RequestInit, timeoutMs = 20_000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => { controller.abort(); }, timeoutMs);
  try {
    return await fetch(path, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** GET /api/google/connection with the Firebase ID token as the Bearer
    token when one is available. Returns the server profile when the
    session is connected, null otherwise. */
async function fetchConnection(idToken?: string): Promise<{ profile: GoogleUserProfile | null; mismatch: boolean; transient: boolean; authRejected: boolean }> {
  const res = await fetchAuth(
    '/api/google/connection',
    idToken ? { headers: { Authorization: `Bearer ${idToken}` } } : undefined,
  );
  const data = await parseJsonSafe(res);
  // A27-M1: a 5xx / wake-up HTML page is TRANSIENT, not signed-out.
  // Only a definitive answer (2xx JSON, or 401/403) may clear the user.
  const transient = (!res.ok && res.status !== 401 && res.status !== 403) || data === null;
  if (transient) return { profile: null, mismatch: false, transient: true, authRejected: false };
  // R2-P2-S06-M3: the server verifies the bearer and reports when
  // the pairing slot holds a different account (or none) than the
  // token — refresh() then re-signs-in to align the slot.
  const mismatch = isRecord(data) && data.mismatch === true;
  if (isRecord(data) && data.connected === true) {
    return { profile: asGoogleUserProfile(data), mismatch, transient: false, authRejected: false };
  }
  // B27-M5: a definitive 401/403 to a PRESENTED token means the
  // token is revoked/disabled — refresh() force-refreshes once.
  return { profile: null, mismatch, transient: false, authRejected: Boolean(idToken) && (res.status === 401 || res.status === 403) };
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
  const alignmentInFlightRef = useRef<Promise<unknown> | null>(null);
  // A27-M4/L3: synchronous re-entry guards (state updates async, so
  // two fast clicks / two instances could both enter).
  const signingInRef = useRef(false);
  const signingOutRef = useRef(false);
  // A27-M1: bounded background retry after a transient probe failure.
  const probeRetryRef = useRef<{ timer: ReturnType<typeof setTimeout> | null; attempts: number }>({ timer: null, attempts: 0 });
  const lastProbeAtRef = useRef(0);
  // B27-L4: consecutive definitive alignment failures — after the
  // bound, stop auto-aligning until an explicit sign-in.
  const alignmentFailuresRef = useRef(0);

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
      if (probeRetryRef.current.timer || probeRetryRef.current.attempts >= 5) return;
      probeRetryRef.current.attempts += 1;
      probeRetryRef.current.timer = setTimeout(() => {
        probeRetryRef.current.timer = null;
        void refresh();
      }, 5_000);
    };
    try {
      let idToken = await getFreshGoogleIdToken();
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
          ({ profile, mismatch, transient, authRejected } = await fetchConnection(idToken));
          if (transient) {
            if (generation === generationRef.current) scheduleProbeRetry();
            return;
          }
        }
        if (authRejected || !forced) {
          const authNow = (() => { try { return getFirebaseAuth(); } catch { return null; } })();
          if (authNow) await withAuthTimeout(firebaseSignOut(authNow).catch(() => {}), 10_000, undefined);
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
        if (generation === generationRef.current) setUser(null);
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
      }) && idToken && alignmentFailuresRef.current < 3) {
        let alignmentTransient = false;
        const alignment = (async (): Promise<GoogleUserProfile | null> => {
          const res = await fetchAuth('/api/google/signin', {
            method: 'POST',
            headers: { Authorization: `Bearer ${idToken}` },
          });
          const data = await parseJsonSafe(res);
          // B27-M4: 5xx / wake-up HTML is transient, not signed-out.
          if (!res.ok && res.status !== 400 && res.status !== 401 && res.status !== 403) alignmentTransient = true;
          if (data === null) alignmentTransient = true;
          return res.ok ? asGoogleUserProfile(data) : null;
        })();
        alignmentInFlightRef.current = alignment;
        try {
          const aligned = await alignment;
          // A27-M2: adopt only the Firebase account's own profile.
          if (aligned && aligned.uid === fbUid) {
            alignmentFailuresRef.current = 0;
            probeRetryRef.current.attempts = 0;
            if (generation === generationRef.current) { setUser(aligned); setError(null); }
            return;
          }
        } catch {
          alignmentTransient = true; // network/abort — B27-M4
        } finally {
          if (alignmentInFlightRef.current === alignment) alignmentInFlightRef.current = null;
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
        alignmentFailuresRef.current += 1;
        if (generation === generationRef.current) {
          setUser(null);
          if (alignmentFailuresRef.current >= 3) {
            setError('Google সাইন ইন সার্ভারে মেলানো যায়নি — আবার সাইন ইন করে দেখুন।');
          }
        }
        return;
      }
      if (idToken && fbUid && alignmentFailuresRef.current >= 3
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
        if (profile) { alignmentFailuresRef.current = 0; probeRetryRef.current.attempts = 0; setError(null); } // A27-L1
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
    const settleTimer = setTimeout(() => {
      if (!settled && !cancelled) {
        setError('Google সাইন ইন যাচাইয়ে দেরি হচ্ছে — পেজটি রিফ্রেশ করে আবার চেষ্টা করুন।');
      }
      settle();
    }, 20_000);
    const unsubscribe = onIdTokenChanged(auth, () => {
      void refresh().finally(settle);
    }, () => {
      if (!cancelled) setError('Google সাইন ইন যাচাই করা যায়নি — Chrome-এ সাইটটি খুলে আবার চেষ্টা করুন।');
      settle();
    });
    // A27-M6: complete a redirect sign-in (popup-blocked fallback).
    void getRedirectResult(auth).then(async (result) => {
      if (!result || cancelled) return;
      try {
        const idToken = await withAuthTimeout<string | undefined>(result.user.getIdToken(), 10_000, undefined);
        if (!idToken) {
          // B27-M1/M3: transient — keep the Firebase session; the
          // alignment probe completes the exchange.
          if (!cancelled) { setError('সার্ভার এখন জেগে উঠছে — একটু পর আবার চেষ্টা হবে।'); void refresh(); }
          return;
        }
        const res = await fetchAuth('/api/google/signin', {
          method: 'POST',
          headers: { Authorization: `Bearer ${idToken}` },
        });
        const data = await parseJsonSafe(res);
        const profile = res.ok ? asGoogleUserProfile(data) : null;
        if (profile && profile.uid === result.user.uid && !cancelled) {
          clearSignedOutIntent();
          alignmentFailuresRef.current = 0;
          generationRef.current += 1;
          setUser(profile);
          setError(null);
        } else if (!cancelled && (!res.ok && res.status !== 400 && res.status !== 401 && res.status !== 403 || data === null)) {
          // B27-M1: transient exchange failure (503/wake-up) keeps
          // the valid Firebase session — no intent, no sign-out.
          setError('সার্ভার এখন জেগে উঠছে — সাইন ইন একটু পর নিজে থেকেই শেষ হবে।');
          void refresh();
        } else if (!cancelled) {
          markSignedOutIntent();
          await withAuthTimeout(firebaseSignOut(auth).catch(() => {}), 10_000, undefined);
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
      if (Date.now() - lastProbeAtRef.current < 60_000) return;
      void refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      cancelled = true;
      clearTimeout(settleTimer);
      // Invalidate any in-flight probe so it cannot setUser after
      // unmount (same generation guard as sign-in/out).
      generationRef.current += 1;
      if (probeRetryRef.current.timer) clearTimeout(probeRetryRef.current.timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      unsubscribe();
    };
  }, [refresh]);

  const signIn = useCallback(async (): Promise<void> => {
    if (signingInRef.current) return; // A27-M4: ref guard, not state
    signingInRef.current = true;
    alignmentFailuresRef.current = 0;
    generationRef.current += 1;
    setError(null);
    setSigningIn(true);
    let popupSucceeded = false;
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
      const idToken = await withAuthTimeout<string | undefined>(result.user.getIdToken(), 10_000, undefined);
      if (!idToken) throw new TransientExchangeError('token timeout');
      // R2-P3-S27-M1: let any in-flight alignment POST for the
      // previous identity settle first, so it cannot land after this
      // sign-in and re-populate the slot with the old account.
      await alignmentInFlightRef.current?.catch(() => null);
      const res = await fetchAuth('/api/google/signin', {
        method: 'POST',
        headers: { Authorization: `Bearer ${idToken}` },
      });
      const data = await parseJsonSafe(res);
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
          const authNow = (() => { try { return getFirebaseAuth(); } catch { return null; } })();
          if (authNow) await withAuthTimeout(firebaseSignOut(authNow).catch(() => {}), 10_000, undefined);
        }
        setError(code && code.startsWith('auth/') ? popupErrorMessage(err) : 'Google সাইন ইন হয়নি — আবার চেষ্টা করুন।');
      }
    } finally {
      signingInRef.current = false;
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
    signingOutRef.current = true;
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
    // B27-L5 residual: awaiting only proves the CLIENT settled — a
    // client-aborted alignment POST may still land server-side
    // after disconnect and re-populate the slot. Signed-out intent
    // (above, now mirrored in memory) masks it in UI/token plane;
    // server-side slot ordering/generation is the real fix.
    await alignmentInFlightRef.current?.catch(() => null);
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
      const res = await fetchAuth(
        '/api/google/disconnect',
        {
          method: 'POST',
          ...(idToken ? { headers: { Authorization: `Bearer ${idToken}` } } : {}),
        },
      );
      const data = await parseJsonSafe(res).catch(() => null);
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
      try {
        if (auth) await withAuthTimeout(firebaseSignOut(auth), 10_000, undefined);
      } catch {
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
      const authNow = (() => { try { return getFirebaseAuth(); } catch { return null; } })();
      if (authNow) await withAuthTimeout(firebaseSignOut(authNow).catch(() => {}), 10_000, undefined);
      setError('সাইন আউট নিশ্চিত করা যায়নি — এই ব্রাউজারে আপনি সাইন আউট আছেন।');
    }
    } finally {
      signingOutRef.current = false;
    }
  }, []);

  return { user, loading, configured, signingIn, error, signIn, signOut, refresh };
}
