// Google sign-in button — the drawer account row + the compact account
// line used in SecretsModal / Dashboard (user order 2026-12-06 ~00:02:
// "রেন্ডার থেকে কি সরাও আর গুগল সাইন ইন সিস্টেম করো"; Firebase Auth
// replacement ordered 2026-12-06 ~00:44).
//
// Custom Bengali button (not the stock FirebaseUI button): the drawer is dark
// (#0b1329), 272px wide at 360px, Bengali UI — the stock button cannot
// match it and cannot render Bengali text. The auth state itself lives in
// the shared useGoogleAuth hook (App owns the one instance); this
// component is presentational only — it never fetches the session itself.
// Sign-in is the Firebase Auth popup flow (hook's signIn).
//
// Signed out: one full-width row — Google "G" mark + "Google দিয়ে সাইন ইন".
// Signed in: avatar + truncated name/email + a small "Admin" label when
// the session role is 'admin' + a sign-out icon button (same treatment as
// GitHubConnectButton's disconnect: on failure, stay signed in and show
// the error). No admin panel is built here — the label is the only
// role-based UI in this change.

import React, { useState, useEffect } from 'react';
import { LogOut, Loader2 } from 'lucide-react';
import type { GoogleAuthState } from '../lib/useGoogleAuth';

// The Google "G" mark as a local inline SVG (brand colours) — lucide
// dropped brand icons, same approach as the inline GithubIcon in
// GitHubConnectButton / SidebarDrawer.
function GoogleIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden="true">
      <path fill="#4285F4" d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z" />
      <path fill="#34A853" d="M12 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96H1.29v3.09C3.26 21.3 7.31 24 12 24z" />
      <path fill="#FBBC05" d="M5.27 14.29c-.25-.72-.38-1.49-.38-2.29s.14-1.57.38-2.29V6.62H1.29C.47 8.24 0 10.06 0 12s.47 3.76 1.29 5.38l3.98-3.09z" />
      <path fill="#EA4335" d="M12 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C17.95 1.19 15.24 0 12 0 7.31 0 3.26 2.7 1.29 6.62l3.98 3.09C6.22 6.86 8.87 4.75 12 4.75z" />
    </svg>
  );
}

interface GoogleSignInButtonProps {
  auth: GoogleAuthState;
  /** 'drawer' — the full-width account row under the drawer header.
      'inline' — the compact account line inside SecretsModal / Dashboard. */
  variant?: 'drawer' | 'inline';
  /** R2-P3-S26-M3: SecretsModal disables sign-in/out while a pool
      mutation is in flight, so queued work cannot land in the
      previous account after an identity switch. */
  disabled?: boolean;
}

export const GoogleSignInButton: React.FC<GoogleSignInButtonProps> = ({ auth, variant = 'drawer', disabled = false }) => {
  const { user, signingIn, signingOut, loading, configured, error, signIn, signOut } = auth; // A27-M4: loading disables too
  const [localError, setLocalError] = useState<string | null>(null);
  const [avatarBroken, setAvatarBroken] = useState(false);
  // R2-P2-S25-L21: stale sign-out error/avatar must not follow a
  // user/sign-out change.
  // B27-L3: key on uid — two accounts sharing email/name must not
  // inherit each other's avatar/error state.
  const userKey = user ? user.uid : null;
  // A27-L4: only https avatar URLs, never leak the page URL.
  const picture = user?.picture && /^https:\/\//i.test(user.picture) ? user.picture : undefined;
  useEffect(() => { setLocalError(null); setAvatarBroken(false); }, [userKey]);
  // Pass3 C27-L5a: a changed picture URL for the same account
  // retries the image instead of keeping the letter fallback.
  useEffect(() => { setAvatarBroken(false); }, [picture]);
  // B27-L3: a later successful refresh clearing the hook error also
  // clears the stale local sign-out error.
  useEffect(() => { if (!error) setLocalError(null); }, [error]);

  // Pass3 C27-L5b: signingOut is hook state — drawer + inline
  // instances disable together.
  const handleSignOut = async () => {
    setLocalError(null);
    try {
      await signOut();
    } catch (err: unknown) {
      setLocalError(err instanceof Error ? err.message : 'Google থেকে সাইন আউট হয়নি — আবার চেষ্টা করুন।');
    }
  };

  const shownError = localError || error;

  if (user) {
    const displayName = user.name || user.email || 'Google অ্যাকাউন্ট';
    if (variant === 'inline') {
      return (
        <div className="flex items-center gap-2 min-w-0">
          {picture && !avatarBroken ? (
            <img src={picture} referrerPolicy="no-referrer" loading="lazy" decoding="async" alt="" onError={() => { setAvatarBroken(true); }} className="w-6 h-6 rounded-full flex-shrink-0" />
          ) : (
            <span className="w-6 h-6 rounded-full bg-indigo-600 text-white text-[10px] font-bold flex items-center justify-center flex-shrink-0" aria-hidden="true">
              {(displayName.charAt(0) || 'G').toUpperCase()}
            </span>
          )}
          <span className="text-xs text-slate-200 truncate" title={user.email || displayName}>
            {displayName}
          </span>
          {user.role === 'admin' && (
            <span className="flex-shrink-0 px-1.5 py-0.5 rounded text-[9px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/30">Admin</span>
          )}
          <button
            onClick={() => { void handleSignOut(); }}
            disabled={signingOut || disabled}
            title="Sign out of Google"
            aria-label="Sign out of Google"
            className="p-1.5 text-slate-400 hover:text-rose-400 rounded-lg transition-colors flex-shrink-0 disabled:opacity-50"
          >
            <LogOut className="w-3.5 h-3.5" />
          </button>
          {shownError && <span className="text-[10px] text-rose-400 truncate">{shownError}</span>}
        </div>
      );
    }
    return (
      <div className="px-3 pt-3">
        <div className="flex items-center gap-2.5 p-2 rounded-xl bg-slate-800/60 border border-slate-800 min-w-0">
          {picture && !avatarBroken ? (
            <img src={picture} referrerPolicy="no-referrer" loading="lazy" decoding="async" alt="" onError={() => { setAvatarBroken(true); }} className="w-8 h-8 rounded-full flex-shrink-0" />
          ) : (
            <span className="w-8 h-8 rounded-full bg-indigo-600 text-white text-xs font-bold flex items-center justify-center flex-shrink-0" aria-hidden="true">
              {(displayName.charAt(0) || 'G').toUpperCase()}
            </span>
          )}
          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="text-xs font-semibold text-white truncate">{displayName}</span>
              {user.role === 'admin' && (
                <span className="flex-shrink-0 px-1.5 py-0.5 rounded text-[9px] font-bold bg-amber-500/15 text-amber-300 border border-amber-500/30">Admin</span>
              )}
            </div>
            {user.email && (
              <div className="text-[10px] text-slate-400 truncate" title={user.email}>{user.email}</div>
            )}
          </div>
          <button
            onClick={() => { void handleSignOut(); }}
            disabled={signingOut || disabled}
            title="Sign out of Google"
            aria-label="Sign out of Google"
            className="p-1.5 text-slate-400 hover:text-rose-400 rounded-lg transition-colors flex-shrink-0 disabled:opacity-50"
          >
            <LogOut className="w-3.5 h-3.5" />
          </button>
        </div>
        {shownError && (
          <p className="text-[10px] text-rose-400 mt-1.5 px-1 leading-relaxed">{shownError}</p>
        )}
      </div>
    );
  }

  // Signed out.
  if (variant === 'inline') {
    return (
      <div className="flex items-center gap-2 min-w-0 flex-wrap">
        <button
          onClick={() => { void signIn(); }}
          disabled={signingIn || signingOut || loading || disabled}
          title={configured ? 'Google দিয়ে সাইন ইন করুন — আপনার key pool দেখতে' : 'Google sign-in is not set up yet — Firebase config is missing on this server'}
          className="flex items-center gap-1.5 px-2.5 py-1.5 bg-white hover:bg-slate-100 disabled:opacity-60 text-slate-800 rounded-lg text-xs font-semibold transition-colors flex-shrink-0"
        >
          {(signingIn || loading) ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <GoogleIcon className="w-3.5 h-3.5" />}
          <span>Google দিয়ে সাইন ইন</span>
        </button>
        {shownError && <span className="text-[10px] text-rose-400">{shownError}</span>}
      </div>
    );
  }
  return (
    <div className="px-3 pt-3">
      <button
        onClick={() => { void signIn(); }}
        disabled={signingIn || signingOut || loading || disabled}
        title={configured ? 'Google দিয়ে সাইন ইন করুন — আপনার key pool দেখতে' : 'Google sign-in is not set up yet — Firebase config is missing on this server'}
        className="w-full min-h-[40px] py-2 px-3 bg-white hover:bg-slate-100 disabled:opacity-60 text-slate-800 rounded-xl font-semibold text-xs flex items-center justify-center gap-2 transition-colors"
      >
        {(signingIn || loading) ? <Loader2 className="w-4 h-4 animate-spin" /> : <GoogleIcon className="w-4 h-4" />}
        <span>{signingIn ? 'সাইন ইন হচ্ছে…' : loading ? 'যাচাই হচ্ছে…' : 'Google দিয়ে সাইন ইন'}</span>
      </button>
      {!configured && (
        <p className="text-[10px] text-amber-300/90 mt-1.5 px-1 leading-relaxed">
          Google sign-in এখনো চালু হয়নি — Firebase সেটআপ (VITE_FIREBASE_* env) বাকি আছে।
        </p>
      )}
      {shownError && (
        <p className="text-[10px] text-rose-400 mt-1.5 px-1 leading-relaxed">{shownError}</p>
      )}
    </div>
  );
};
