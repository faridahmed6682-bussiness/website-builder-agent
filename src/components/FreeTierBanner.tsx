// Keyless FreeAI free tier — the "free tier is active" note shown to
// keyless visitors (slice S4). Presentational only: App decides
// visibility (shouldShowFreeTierBanner in lib/freeTier.ts — never the
// admin/owner, never a key holder) and owns the status fetch + the
// Dashboard/sign-in actions. No token or secret ever reaches here.
//
// Dismissal is remembered for the rest of the Dhaka day only, so a
// returning visitor is reminded again tomorrow (when the daily free
// allowance has reset) without being nagged on every reload today.

import React, { useEffect, useState } from 'react';
import { Sparkles, Key, X } from 'lucide-react';
import { freeTierBannerCopy, type FreeTierStatus } from '../lib/freeTier';
import { GoogleSignInButton } from './GoogleSignInButton';
import type { GoogleAuthState } from '../lib/useGoogleAuth';

const DISMISSED_KEY = 'nexus_free_tier_banner_dismissed_on';

/** Today's date in Dhaka (the free-tier reset timezone), YYYY-MM-DD. */
function dhakaToday(): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka' }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

// A13-L5: dismissal is scoped to the identity that dismissed it —
// a shared browser's next account must not inherit it.
function dismissedKeyFor(uid: string | null | undefined): string {
  return `${DISMISSED_KEY}:${uid ?? 'signed-out'}`;
}
function dismissedToday(uid: string | null | undefined): boolean {
  try {
    return localStorage.getItem(dismissedKeyFor(uid)) === dhakaToday();
  } catch {
    return false;
  }
}

interface FreeTierBannerProps {
  /** Server status when known; null = endpoint absent (heuristic). */
  status: FreeTierStatus | null;
  googleAuth: GoogleAuthState;
  /** Open the Dashboard on its Keys tab. */
  onOpenKeys: () => void;
}

export const FreeTierBanner: React.FC<FreeTierBannerProps> = ({ status, googleAuth, onOpenKeys }) => {
  const uid = googleAuth.user?.uid ?? null;
  const [dismissed, setDismissed] = useState(() => dismissedToday(uid));
  // Re-read on identity change, cross-tab dismissal, day rollover
  // (visibility return), so the banner state never goes stale.
  useEffect(() => { setDismissed(dismissedToday(uid)); }, [uid]);
  useEffect(() => {
    const sync = () => { setDismissed(dismissedToday(uid)); };
    const onStorage = (e: StorageEvent) => { if (e.key === dismissedKeyFor(uid)) sync(); };
    window.addEventListener('storage', onStorage);
    document.addEventListener('visibilitychange', sync);
    return () => {
      window.removeEventListener('storage', onStorage);
      document.removeEventListener('visibilitychange', sync);
    };
  }, [uid]);
  if (dismissed) return null;

  const signedIn = googleAuth.user !== null;
  const copy = freeTierBannerCopy(status, signedIn);

  const dismiss = () => {
    try { localStorage.setItem(dismissedKeyFor(uid), dhakaToday()); } catch { /* blocked storage */ }
    setDismissed(true);
  };

  return (
    <div
      role="note"
      aria-label="ফ্রি টিয়ার চালু আছে"
      className="flex-shrink-0 border-b border-emerald-500/25 bg-emerald-500/10 px-3 py-2.5 sm:px-4"
    >
      <div className="mx-auto flex w-full max-w-2xl xl:max-w-4xl items-start gap-2.5">
        <Sparkles className="mt-0.5 h-4 w-4 flex-shrink-0 text-emerald-300" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="text-xs font-bold text-emerald-200">{copy.title}</p>
          <p className="mt-0.5 text-[11px] leading-relaxed text-emerald-100/85 sm:text-xs">
            {copy.body}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {!signedIn && <GoogleSignInButton auth={googleAuth} variant="inline" />}
            <button
              onClick={onOpenKeys}
              className="flex min-h-10 items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1.5 text-xs font-semibold text-emerald-100 transition-colors hover:bg-emerald-500/25 sm:min-h-0"
              title="Keys ট্যাবে নিজের ফ্রি API key যোগ করুন"
              aria-label="Keys ট্যাবে নিজের ফ্রি API key যোগ করুন"
            >
              <Key className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Keys ট্যাবে নিজের key যোগ করুন</span>
            </button>
          </div>
        </div>
        <button
          onClick={dismiss}
          className="-mr-1 flex min-h-10 min-w-10 flex-shrink-0 items-start justify-center p-1.5 text-emerald-200/70 transition-colors hover:text-emerald-100 sm:min-h-0 sm:min-w-0"
          title="বন্ধ করুন"
          aria-label="ফ্রি টিয়ারের নোট বন্ধ করুন"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
};
