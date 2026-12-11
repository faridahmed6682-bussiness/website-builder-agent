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
  onAuthStateChanged,
  signInWithPopup,
  signOut as firebaseSignOut,
} from 'firebase/auth';
import { getFirebaseAuth, isFirebaseConfigured } from './firebaseClient';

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
  if (!uid && !name && !email) return null;
  return {
    uid: uid ?? '',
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

export function markSignedOutIntent(storage?: IntentStorage): void {
  try { intentStorage(storage)?.setItem(SIGNED_OUT_INTENT_KEY, '1'); } catch { /* blocked storage */ }
}

export function clearSignedOutIntent(storage?: IntentStorage): void {
  try { intentStorage(storage)?.removeItem(SIGNED_OUT_INTENT_KEY); } catch { /* blocked storage */ }
}

export function hasSignedOutIntent(storage?: IntentStorage): boolean {
  try { return intentStorage(storage)?.getItem(SIGNED_OUT_INTENT_KEY) === '1'; } catch { return false; }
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
export async function getFreshGoogleIdToken(): Promise<string | undefined> {
  try {
    const auth = getFirebaseAuth();
    const fbUser = auth?.currentUser ?? null;
    if (!fbUser) return undefined;
    try {
      return await fbUser.getIdToken();
    } catch {
      return undefined;
    }
  } catch {
    return undefined;
  }
}

/** GET /api/google/connection with the Firebase ID token as the Bearer
    token when one is available. Returns the server profile when the
    session is connected, null otherwise. */
async function fetchConnection(idToken?: string): Promise<{ profile: GoogleUserProfile | null; mismatch: boolean }> {
  const res = await fetch(
    '/api/google/connection',
    idToken ? { headers: { Authorization: `Bearer ${idToken}` } } : undefined,
  );
  const data = await parseJsonSafe(res);
  // R2-P2-S06-M3: the server verifies the bearer and reports when
  // the pairing slot holds a different account (or none) than the
  // token — refresh() then re-signs-in to align the slot.
  const mismatch = isRecord(data) && data.mismatch === true;
  if (isRecord(data) && data.connected === true) {
    return { profile: asGoogleUserProfile(data), mismatch };
  }
  return { profile: null, mismatch };
}

/** Friendly message for a Firebase Auth popup failure. The raw error
    code is never shown to the user. */
function popupErrorMessage(err: unknown): string {
  const code = isRecord(err) ? asString(err.code) : undefined;
  switch (code) {
    case 'auth/popup-closed-by-user':
    case 'auth/cancelled-popup-request':
      return 'Google sign-in was closed before finishing — try again.';
    case 'auth/popup-blocked':
      return 'The Google sign-in popup was blocked — allow popups for this site and try again.';
    case 'auth/unauthorized-domain':
      return 'This site is not authorised for Google sign-in in Firebase yet — add its domain under Firebase Authentication → Settings → Authorised domains.';
    case 'auth/network-request-failed':
      return 'Google sign-in failed — check the network connection and try again.';
    default:
      return err instanceof Error ? err.message : 'Google sign-in failed.';
  }
}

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

  // Re-reads the Firebase ID token and re-fetches the server connection.
  // Best-effort, mirroring GitHubConnectButton.refresh(): a failed probe
  // clears the session (signed out on first load).
  const refresh = useCallback(async (): Promise<void> => {
    const generation = ++generationRef.current;
    try {
      const idToken = await getFreshGoogleIdToken();
      const { profile, mismatch } = await fetchConnection(idToken);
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
      }) && idToken) {
        const alignment = (async (): Promise<GoogleUserProfile | null> => {
          const res = await fetch('/api/google/signin', {
            method: 'POST',
            headers: { Authorization: `Bearer ${idToken}` },
          });
          const data = await parseJsonSafe(res);
          return res.ok ? asGoogleUserProfile(data) : null;
        })();
        alignmentInFlightRef.current = alignment;
        try {
          const aligned = await alignment;
          if (aligned) {
            if (generation === generationRef.current) setUser(aligned);
            return;
          }
        } catch { /* alignment failed — handled below */ } finally {
          if (alignmentInFlightRef.current === alignment) alignmentInFlightRef.current = null;
        }
        // R2-P3-S06-L3: alignment did not produce the token account's
        // profile and the mismatch is proven, so the slot profile
        // is NOT the token account — showing it would re-present
        // the wrong account. Show signed-out instead.
        if (generation === generationRef.current) setUser(null);
        return;
      }
      if (generation === generationRef.current) setUser(profile);
    } catch {
      if (generation === generationRef.current) setUser(null);
    }
  }, []);

  useEffect(() => {
    setConfigured(isFirebaseConfigured);
    const auth = getFirebaseAuth();
    if (!auth) {
      // Not configured — no Firebase session can exist; the sign-in
      // button shows the setup notice instead.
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
    const unsubscribe = onAuthStateChanged(auth, () => {
      void refresh().finally(settle);
    });
    return () => {
      cancelled = true;
      // Invalidate any in-flight probe so it cannot setUser after
      // unmount (same generation guard as sign-in/out).
      generationRef.current += 1;
      unsubscribe();
    };
  }, [refresh]);

  const signIn = useCallback(async (): Promise<void> => {
    if (signingIn) return;
    generationRef.current += 1;
    setError(null);
    setSigningIn(true);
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
      const result = await signInWithPopup(auth, new GoogleAuthProvider());
      const idToken = await result.user.getIdToken();
      // R2-P3-S27-M1: let any in-flight alignment POST for the
      // previous identity settle first, so it cannot land after this
      // sign-in and re-populate the slot with the old account.
      await alignmentInFlightRef.current?.catch(() => null);
      const res = await fetch('/api/google/signin', {
        method: 'POST',
        headers: { Authorization: `Bearer ${idToken}` },
      });
      const data = await parseJsonSafe(res);
      if (!res.ok) {
        const message = isRecord(data) && typeof data.error === 'string' ? data.error : 'Google sign-in failed on the server.';
        throw new Error(message);
      }
      const profile = asGoogleUserProfile(data);
      if (!profile) throw new Error('Google sign-in succeeded but the server returned no profile.');
      // Invalidate probes started during the popup (onAuthStateChanged
      // fires refresh) so a late null cannot clear this sign-in.
      generationRef.current += 1;
      // R2-P3-S27-M1: an explicit successful sign-in is the only
      // thing that lifts signed-out intent.
      clearSignedOutIntent();
      setUser(profile);
    } catch (err: unknown) {
      // A Firebase popup error carries a machine code — map it to a
      // readable message; a server error already carries its message.
      const code = isRecord(err) ? asString(err.code) : undefined;
      setError(code && code.startsWith('auth/') ? popupErrorMessage(err) : err instanceof Error ? err.message : 'Google sign-in failed.');
    } finally {
      setSigningIn(false);
    }
  }, [signingIn]);

  // Sign-out mirrors GitHubConnectButton.disconnect(): on failure, stay
  // signed in and show the error — a failed disconnect must not claim a
  // sign-out. The server session is revoked FIRST (with the current ID
  // token as Bearer) so a failed revoke leaves the Firebase session
  // untouched; only then is the Firebase session signed out. Nothing is
  // cleared from localStorage for the session itself (nothing was
  // stored); the per-account key list is server-side.
  const signOut = useCallback(async (): Promise<void> => {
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
    await alignmentInFlightRef.current?.catch(() => null);
    try {
      const auth = getFirebaseAuth();
      const fbUser = auth?.currentUser ?? null;
      // R2-P2-S06-M2: always disconnect server-side, even when the
      // Firebase user is already gone (expired/cleared in another
      // tab) — the route authorises by pairing cookie, and skipping
      // it left the stored identity to resurrect on the next probe.
      const idToken = fbUser ? await getFreshGoogleIdToken() : undefined;
      const res = await fetch(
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
        const message = isRecord(data) && typeof data.error === 'string' ? data.error : 'Failed to sign out of Google';
        throw new Error(message);
      }
      // The server session is gone, so the site session is over even if
      // the local Firebase sign-out below throws — clear the local user
      // and surface that error instead of claiming to still be signed in.
      try {
        if (auth) await firebaseSignOut(auth);
      } catch (err: unknown) {
        setError(err instanceof Error ? err.message : 'Failed to sign out of Google');
      }
      generationRef.current += 1;
      setUser(null);
    } catch (err: unknown) {
      // The server session was NOT revoked (disconnect failed), so
      // the user is still signed in — lift the intent again. (The
      // firebaseSignOut-throws path above does not reach here: the
      // server session is gone and the intent must stay.)
      clearSignedOutIntent();
      setError(err instanceof Error ? err.message : 'Failed to sign out of Google');
      throw err;
    }
  }, []);

  return { user, loading, configured, signingIn, error, signIn, signOut, refresh };
}
