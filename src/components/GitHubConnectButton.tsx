// GitHub one-click connect — AI Studio-style authorize flow + PAT fallback.
//
// First click starts the GitHub OAuth authorize flow (needs a free GitHub
// OAuth App registered once — see README; env GITHUB_OAUTH_CLIENT_ID /
// GITHUB_OAUTH_CLIENT_SECRET). If no OAuth App is configured, the same button
// offers a one-time PAT paste (fine-grained, repo scope). The token is stored
// encrypted server-side (AES-256-GCM) — never in code, logs or chat — and
// Disconnect actually revokes (OAuth) / deletes (PAT) it.
import React, { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { X, Loader2, AlertCircle, LogOut } from 'lucide-react';
import { useModalKeyboard } from '../lib/useModalKeyboard';
import { parseJsonSafe, SERVER_WAKING_MESSAGE } from './SecretsModal';

interface Connection {
  connected: boolean;
  login?: string;
  avatarUrl?: string;
  source?: 'oauth' | 'pat' | 'env';
  /** R2-P3-S06-L5: a stored record exists but is not usable —
   * keep disconnect reachable for the stranded record. */
  storedToken?: boolean;
  error?: string;
}

// Lucide deprecated its brand icons (`Github` included) with no drop-in
// replacement, so this file keeps the same mark as a local inline SVG —
// paths copied from lucide-react's `github` icon (ISC licence).
function GithubIcon({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4" />
      <path d="M9 18c-4.51 2-5-2-7-2" />
    </svg>
  );
}

// fetch().json() returns `any`; every access below goes through these
// guards so a malformed payload degrades instead of an unsafe value
// flowing into state (Dashboard.tsx convention).
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asConnection(value: unknown): Connection | null {
  if (!isRecord(value)) return null;
  return {
    connected: value.connected === true,
    login: typeof value.login === 'string' ? value.login : undefined,
    avatarUrl: typeof value.avatarUrl === 'string' ? value.avatarUrl : undefined,
    source: value.source === 'oauth' || value.source === 'pat' || value.source === 'env' ? value.source : undefined,
    storedToken: value.storedToken === true,
    error: typeof value.error === 'string' ? value.error : undefined,
  };
}

export const GitHubConnectButton: React.FC = () => {
  const [conn, setConn] = useState<Connection | null>(null);
  const [oauthConfigured, setOauthConfigured] = useState(false);
  const [open, setOpen] = useState(false);
  const [pat, setPat] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // R2-P3-S06-L5: set when a plain disconnect could not confirm
  // revocation — the explicit force-disconnect is then offered.
  const [forceAvailable, setForceAvailable] = useState(false);
  // R2 S05 M-B: Escape-to-close + focus into the dialog on open + focus
  // return on close (fallback: the More button, when the trigger is
  // hidden inside the closed phone menu at close time).
  // R2-P2-S25-L9: closing the dialog clears the pasted PAT draft.
  const closeDialog = (): void => { setOpen(false); setPat(''); };
  const { dialogRef, triggerRef } = useModalKeyboard(open, closeDialog, { fallbackFocusSelector: '[aria-label="More actions"]' });

  const refresh = async (): Promise<void> => {
    // R2-P2-S25-L9: only an ok + well-shaped JSON body may overwrite
    // state — an error body must not read as "disconnected".
    try {
      const r = await fetch('/api/github/connection');
      const data: unknown = await parseJsonSafe(r);
      if (r.ok && isRecord(data) && typeof data.connected === 'boolean') setConn(asConnection(data));
    } catch {
      /* best-effort probe — a failed refresh leaves the previous state */
    }
    try {
      const r = await fetch('/api/github/oauth/config');
      const data: unknown = await parseJsonSafe(r);
      if (r.ok && isRecord(data)) setOauthConfigured(data.configured === true);
    } catch {
      /* best-effort probe — the PAT form stays available */
    }
  };

  useEffect(() => {
    void refresh();
    // OAuth callback lands back here as ?github=connected / ?github=error=...
    const params = new URLSearchParams(window.location.search);
    const gh = params.get('github');
    if (gh) {
      // R2-P2-S06-L11: a local-only save warning rides alongside
      // the connected marker — show it, do not claim a durable
      // connect the next redeploy silently undoes.
      const ghWarning = params.get('github_warning');
      if (gh === 'connected') setNotice(ghWarning ? `GitHub connected. ${ghWarning}` : 'GitHub connected — pushes are now one click.');
      else setNotice(`GitHub connect failed: ${gh.replace(/^error=/, '')}`);
      const url = new URL(window.location.href);
      url.searchParams.delete('github');
      url.searchParams.delete('github_warning');
      window.history.replaceState({}, '', url.toString());
      void refresh();
    }
  }, []);

  // C-LOW-15: notices auto-dismiss after 4 s, in both branches.
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => { setNotice(null); }, 4000);
    return () => { clearTimeout(t); };
  }, [notice]);

  // Start the OAuth authorize flow. /api/github/oauth/start is a top-level
  // navigation. SERVER LOCK REMOVED (2026-12-05, user order): the
  // best-effort re-pair that used to re-issue the `nexus_auth` cookie
  // from the stored server token is deleted — there is no token anymore
  // and /api/* is public, so the navigation proceeds directly.
  const startOAuth = async (): Promise<void> => {
    window.location.href = '/api/github/oauth/start';
  };

  const connectPat = async () => {
    if (!pat.trim()) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/github/connect-pat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: pat.trim() }),
      });
      const data: unknown = await parseJsonSafe(res);
      // R2-P2-S25-M3: 2xx non-JSON (wake-up HTML) is NOT a connect —
      // keep the PAT and the dialog so the user can retry.
      if (res.ok && !isRecord(data)) throw new Error(SERVER_WAKING_MESSAGE);
      if (!res.ok) {
        // M8 (slice 26): a non-JSON reply (Render wake-up HTML) parses
        // to null instead of throwing a raw SyntaxError at the user.
        const message = data === null
          ? SERVER_WAKING_MESSAGE
          : isRecord(data) && typeof data.error === 'string' ? data.error : 'Failed to connect';
        throw new Error(message);
      }
      setPat('');
      setOpen(false);
      const login = isRecord(data) && typeof data.login === 'string' ? data.login : '';
      const warning = isRecord(data) && typeof data.warning === 'string' ? data.warning : '';
      // R2-P1-S25-L12: the server may omit the login — "Connected as @"
      // reads as a broken connect. Fall back to a plain confirmation.
      // R2-P2-S06-L11: append any local-only save warning.
      setNotice(`${login ? `Connected as @${login}` : 'GitHub connected.'}${warning ? ` ${warning}` : ''}`);
      void refresh();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Failed to connect');
    } finally {
      setLoading(false);
    }
  };

  const disconnect = async (force = false) => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/github/disconnect', force
        ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ force: true }) }
        : { method: 'POST' });
      const data: unknown = await parseJsonSafe(res);
      // R2-P2-S25-M3: wake-up HTML on 2xx never reached the server —
      // the token is still stored, so stay connected and say so.
      if (res.ok && !isRecord(data)) {
        setError(SERVER_WAKING_MESSAGE);
        return;
      }
      if (!res.ok) {
        // R1 M2: a failed revocation keeps the token stored — stay
        // connected and say why instead of claiming a disconnect.
        // R2-P3-S06-L5: when revocation cannot be confirmed, offer
        // the explicit force disconnect instead of stranding it.
        const message = isRecord(data) && typeof data.error === 'string' ? data.error : 'Failed to disconnect';
        setForceAvailable(isRecord(data) && data.forceAvailable === true);
        setError(message);
        return;
      }
      setForceAvailable(false);
      setConn({ connected: false });
      // R1 M1: a PAT disconnect carries the message the user must see
      // (the PAT stays valid at GitHub until deleted there).
      const message = isRecord(data) && typeof data.message === 'string' && data.message
        ? data.message
        : 'GitHub disconnected.';
      setNotice(message);
    } catch {
      setError('Failed to disconnect');
    } finally {
      // H1 (slice 26): the early `return` above used to bypass the
      // trailing setLoading(false), leaving the button permanently
      // disabled after a failed disconnect. finally always runs.
      setLoading(false);
    }
  };

  if (conn?.connected) {
    return (
      <div className="flex items-center gap-1.5">
        <span className="flex items-center gap-1.5 px-2.5 py-1.5 bg-slate-800 rounded-xl text-xs text-slate-200 border border-slate-700" title={`Connected via ${conn.source ?? 'unknown'}`}>
          {conn.avatarUrl ? <img src={conn.avatarUrl} className="w-4 h-4 rounded-full" alt="" /> : <GithubIcon className="w-3.5 h-3.5" />}
          <span className="hidden sm:inline">@{conn.login}</span>
          <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
        </span>
        <button onClick={() => { void disconnect(); }} disabled={loading} title="Disconnect GitHub" aria-label="Disconnect GitHub" className="p-1.5 text-slate-400 hover:text-rose-400 rounded-lg transition-colors">
          <LogOut className="w-3.5 h-3.5" />
        </button>
        {forceAvailable && (
          <button onClick={() => { void disconnect(true); }} disabled={loading} title="Delete the stored GitHub token without revocation confirmation" className="px-2 py-1.5 bg-rose-600 hover:bg-rose-500 text-white rounded-lg text-xs font-semibold transition-colors">
            Force disconnect
          </button>
        )}
        {/* C-LOW-15: the notice toast renders in the connected branch too
            (it used to be a hidden span here, so "Connected as @x" after a
            PAT connect was never seen). Auto-dismisses via the effect.
            R1 S05 C1: portaled — the chip lives in the phone More menu,
            whose close hides its whole subtree. */}
        {notice && createPortal(
          <span className="fixed bottom-24 right-4 z-50 px-3 py-2 bg-emerald-600 text-white text-xs rounded-xl shadow-lg" onClick={() => { setNotice(null); }}>
            {notice}
          </span>,
          document.body,
        )}
        {/* H1 (slice 26): a failed disconnect used to set `error` that
            this branch never rendered — the failure was invisible while
            the button sat disabled. Portaled like the notice so it
            survives the phone More menu closing; click to dismiss. */}
        {error && createPortal(
          <span className="fixed bottom-24 right-4 z-50 px-3 py-2 bg-rose-600 text-white text-xs rounded-xl shadow-lg flex items-center gap-1.5" onClick={() => { setError(null); }}>
            <AlertCircle className="w-3.5 h-3.5 flex-shrink-0" /> {error}
          </span>,
          document.body,
        )}
      </div>
    );
  }

  return (
    <>
      <button
        ref={triggerRef}
        onClick={() => { setOpen(true); setError(null); void refresh(); }}
        className="flex items-center gap-1.5 px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-white rounded-xl text-xs font-semibold transition-all border border-slate-700"
        title="Connect GitHub — one click, then every push is one click"
      >
        <GithubIcon className="w-3.5 h-3.5" />
        <span className="hidden sm:inline">Connect GitHub</span>
      </button>
      {(conn?.storedToken || forceAvailable) && (
        <button
          onClick={() => { void disconnect(forceAvailable); }}
          disabled={loading}
          title={conn?.error || 'A stored GitHub token record exists but is not usable'}
          className="flex items-center gap-1.5 px-3 py-1.5 bg-rose-600 hover:bg-rose-500 text-white rounded-xl text-xs font-semibold transition-all"
        >
          <LogOut className="w-3.5 h-3.5" />
          <span>{forceAvailable ? 'Force disconnect stored token' : 'Disconnect stored token'}</span>
        </button>
      )}
      {error && createPortal(
        <span className="fixed bottom-24 right-4 z-50 px-3 py-2 bg-rose-600 text-white text-xs rounded-xl shadow-lg flex items-center gap-1.5" onClick={() => { setError(null); }}>
          <AlertCircle className="w-3.5 h-3.5 flex-shrink-0" /> {error}
        </span>,
        document.body,
      )}
      {/* R1 S05 C1+M3: portaled out of the phone More dropdown (its
          click handler hides the dropdown subtree) and scrollable on
          short viewports. The toast below is portaled too — it used to
          sit inside the dropdown and vanish with it. */}
      {notice && createPortal(
        <span className="fixed bottom-24 right-4 z-50 px-3 py-2 bg-emerald-600 text-white text-xs rounded-xl shadow-lg" onClick={() => { setNotice(null); }}>
          {notice}
        </span>,
        document.body,
      )}
      {open && createPortal(
        <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/70 p-4 overflow-y-auto" onClick={closeDialog}>
          <div ref={dialogRef} role="dialog" aria-modal="true" tabIndex={-1} className="bg-slate-900 border border-slate-700 rounded-2xl w-full max-w-md p-5 max-h-[90vh] overflow-y-auto my-auto" onClick={(e) => { e.stopPropagation(); }}>
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-white font-bold flex items-center gap-2"><GithubIcon className="w-5 h-5" /> Connect GitHub</h3>
              <button data-modal-autofocus onClick={closeDialog} className="p-1.5 text-slate-400 hover:text-white" aria-label="Close GitHub connect dialog"><X className="w-5 h-5" /></button>
            </div>
            <p className="text-xs text-slate-400 mb-4 leading-relaxed">
              One click to connect — after that, every push is one click. The token is stored encrypted on the server, never shown anywhere.
            </p>
            {oauthConfigured ? (
              <button
                onClick={() => { void startOAuth(); }}
                className="w-full py-2.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl text-sm font-semibold mb-3"
              >
                Authorize with GitHub
              </button>
            ) : (
              <>
                <p className="text-xs text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2 mb-3">
                  No GitHub OAuth App is configured on this server yet. Paste a Personal Access Token once (fine-grained, repo scope) — or set GITHUB_OAUTH_CLIENT_ID / GITHUB_OAUTH_CLIENT_SECRET and restart for the one-click authorize flow.
                </p>
                <input
                  type="password"
                  value={pat}
                  onChange={(e) => { setPat(e.target.value); }}
                  placeholder="ghp_… / github_pat_… (repo scope)"
                  className="w-full bg-slate-800 border border-slate-700 rounded-xl px-3 py-2.5 text-sm text-white placeholder:text-slate-500 focus:outline-none mb-3"
                />
                <button onClick={() => { void connectPat(); }} disabled={loading || !pat.trim()} className="w-full py-2.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-xl text-sm font-semibold flex items-center justify-center gap-2">
                  {loading && <Loader2 className="w-4 h-4 animate-spin" />} Connect with token
                </button>
              </>
            )}
            {error && <p className="text-xs text-rose-400 mt-3 flex items-center gap-1.5"><AlertCircle className="w-3.5 h-3.5" /> {error}</p>}
            <p className="text-[11px] text-slate-500 mt-4">
              One-time setup: register a free GitHub OAuth App (github.com/settings/developers → OAuth Apps, callback URL = this service URL + /api/github/oauth/callback) OR paste a PAT once. AI Studio ships Google's own OAuth App pre-registered; this agent needs that one 2-minute step.
            </p>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
};
