import React, { useState, useEffect } from 'react';
import { X, Github, CheckCircle, AlertCircle, Loader2, GitCommit } from 'lucide-react';
import { useModalKeyboard } from '../lib/useModalKeyboard';
import { parseJsonSafe, SERVER_WAKING_MESSAGE } from './SecretsModal';

interface GitHubSyncModalProps {
  isOpen: boolean;
  onClose: () => void;
}

interface GitHubUser {
  login: string;
  name?: string | null;
  avatar_url?: string;
}

// ---- Unknown-JSON narrowing helpers -------------------------------------
// fetch().json() returns `any`; every access below goes through these
// guards so a malformed payload degrades to an error message / null instead
// of an unsafe value flowing into state and the UI. (Same helpers as
// Dashboard.tsx.)
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  return 'Unknown error';
}

// Error string from an unknown JSON payload, or `fallback` when absent.
function errorField(data: unknown, fallback: string): string {
  return isRecord(data) ? asString(data.error) || fallback : fallback;
}

// The live server returns the authenticated user as separate scalar fields
// (`user`: login string, `name`, `avatar`) — not a user object — so build
// the GitHubUser the UI renders from those fields. A user object is also
// accepted, so either wire shape works.
function toGitHubUser(value: unknown): GitHubUser | null {
  if (!isRecord(value)) return null;
  const userField = value.user;
  if (typeof userField === 'string' && userField.trim()) {
    return {
      login: userField,
      name: asString(value.name) ?? null,
      avatar_url: asString(value.avatar),
    };
  }
  if (isRecord(userField) && typeof userField.login === 'string' && userField.login.trim()) {
    return {
      login: userField.login,
      name: asString(userField.name) ?? null,
      avatar_url: asString(userField.avatar_url),
    };
  }
  return null;
}

export const GitHubSyncModal: React.FC<GitHubSyncModalProps> = ({ isOpen, onClose }) => {
  const [token, setToken] = useState('');
  const [user, setUser] = useState<GitHubUser | null>(null);
  const [repo, setRepo] = useState('');
  const [commitMessage, setCommitMessage] = useState('feat: update project via Nexus AI');
  const [isLoading, setIsLoading] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [isError, setIsError] = useState(false);
  const [avatarBroken, setAvatarBroken] = useState(false);
  // R2-P2-S25-L10: closing clears the PAT draft + commit message.
  const handleClose = (): void => {
    setToken('');
    setCommitMessage('feat: update project via Nexus AI');
    onClose();
  };

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    {
      // R2-P1-S25-L5: clear the previous session's user / repo / status
      // on open — a failed status fetch must not leave the old
      // "Authenticated @login" chip on screen as if current.
      setUser(null);
      setRepo('');
      setToken('');
      setCommitMessage('feat: update project via Nexus AI');
      setAvatarBroken(false);
      setStatusMessage(null);
      setIsError(false);
      fetch('/api/github/status')
        .then(async (res) => ({ res, data: await parseJsonSafe(res) }))
        .then(({ res, data }) => {
          if (cancelled) return;
          if (!res.ok || data === null) {
            setIsError(true);
            setStatusMessage(data === null ? SERVER_WAKING_MESSAGE : 'Could not check GitHub status — try again or reconnect.');
            return;
          }
          if (isRecord(data) && data.configured === true) {
            const githubUser = toGitHubUser(data);
            if (githubUser !== null) setUser(githubUser);
            setRepo(asString(data.repo) || '');
          }
        })
        .catch(() => {
          if (cancelled) return;
          setIsError(true);
          setStatusMessage('Could not check GitHub status — the previous sign-in may no longer be valid. Try again or reconnect.');
        });
    }
    return () => { cancelled = true; };
  }, [isOpen]);

  // R2 S05 M-B: Escape-to-close + focus into the dialog on open + focus
  // return on close. R2 S05 M-C: scroll containment on short viewports
  // (Secrets/Dashboard pattern) — this dialog is tall enough to clip
  // its bottom actions on a 360x640 phone.
  // R3 S05 F3: opened from a Settings row, which unmounts with Settings
  // in the same commit — so on close focus returns to the header
  // Settings button that started the chain, not to <body>.
  // R3 S05 F4: backdrop-click close, like the four header modals.
  const { dialogRef } = useModalKeyboard(isOpen, handleClose, {
    fallbackFocusSelector: '[aria-label="Settings (সেটিংস: এপিআই সিক্রেটস ও গিটহাব)"]',
  });

  if (!isOpen) return null;

  const handleVerify = async () => {
    if (!token.trim()) return;
    setIsLoading(true);
    setStatusMessage(null);
    setIsError(false);
    try {
      const res = await fetch('/api/github/verify-token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: token.trim() }),
      });
      const data: unknown = await parseJsonSafe(res);
      // M8 (slice 26): a non-JSON reply (Render wake-up HTML) parses
      // to null instead of throwing a raw SyntaxError at the user.
      if (data === null) {
        setIsError(true);
        setStatusMessage(SERVER_WAKING_MESSAGE);
        return;
      }
      if (res.ok && isRecord(data)) {
        const githubUser = toGitHubUser(data);
        if (githubUser !== null) {
          setUser(githubUser);
          setStatusMessage(`Connected as @${githubUser.login}`);
        } else {
          setIsError(true);
          setStatusMessage(errorField(data, 'Failed to verify token'));
        }
      } else {
        setIsError(true);
        setStatusMessage(errorField(data, 'Failed to verify token'));
      }
    } catch (err: unknown) {
      setIsError(true);
      setStatusMessage(errorMessage(err));
    } finally {
      setIsLoading(false);
    }
  };

  const handleSync = async () => {
    if (!repo.trim()) {
      setIsError(true);
      setStatusMessage('Please specify a repository (owner/repo)');
      return;
    }
    setIsLoading(true);
    setStatusMessage(null);
    setIsError(false);
    try {
      const res = await fetch('/api/github/sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: token.trim() || undefined,
          repoName: repo.trim(),
          commitMessage: commitMessage.trim() || undefined,
        }),
      });
      const data: unknown = await parseJsonSafe(res);
      // M8 (slice 26): see handleVerify — a null parse means the
      // server never answered JSON (Render waking up).
      if (data === null) {
        setIsError(true);
        setStatusMessage(SERVER_WAKING_MESSAGE);
        return;
      }
      if (res.ok && isRecord(data) && data.success === true) {
        setStatusMessage(asString(data.message) || `Successfully synced with ${repo}!`);
      } else {
        setIsError(true);
        setStatusMessage(errorField(data, 'Failed to sync with GitHub'));
      }
    } catch (err: unknown) {
      setIsError(true);
      setStatusMessage(errorMessage(err));
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[110] flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm animate-fade-in overflow-y-auto" onClick={handleClose}>
      <div ref={dialogRef} role="dialog" aria-modal="true" tabIndex={-1} onClick={(e) => { e.stopPropagation(); }} className="w-full max-w-lg bg-[#0b1329] border border-slate-800 rounded-2xl shadow-2xl overflow-y-auto max-h-[90vh] my-auto flex flex-col">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-slate-800 text-white flex items-center justify-center border border-slate-700">
              {/* eslint-disable-next-line @typescript-eslint/no-deprecated -- lucide-react deprecated brand icons with no drop-in replacement; the icon still renders. */}
              <Github className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-white">GitHub Synchronization</h3>
              <p className="text-[11px] text-slate-400">Push, commit, and auto-sync changes to GitHub</p>
            </div>
          </div>
          <button 
            data-modal-autofocus
            onClick={handleClose}
            className="w-8 h-8 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 flex items-center justify-center transition-colors"
            aria-label="Close GitHub sync"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Content */}
        <div className="p-5 space-y-4 text-xs">
          {user ? (
            <div className="p-3 bg-slate-900 border border-slate-800 rounded-xl flex items-center gap-3">
              {user.avatar_url && !avatarBroken
                ? <img src={user.avatar_url} alt={user.login} onError={() => { setAvatarBroken(true); }} className="w-10 h-10 rounded-full border border-slate-700" />
                : <span className="w-10 h-10 rounded-full border border-slate-700 bg-slate-800 flex items-center justify-center font-bold text-white">{user.login.slice(0, 1).toUpperCase()}</span>}
              <div className="flex-1">
                <div className="font-bold text-white flex items-center gap-1.5">
                  <span>{user.name || user.login}</span>
                  <span className="text-slate-400 font-normal">(@{user.login})</span>
                </div>
                <div className="text-[11px] text-emerald-400 flex items-center gap-1">
                  <CheckCircle className="w-3 h-3" />
                  <span>Authenticated</span>
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              <label className="text-slate-300 font-medium block">Personal Access Token (PAT):</label>
              <div className="flex gap-2">
                <input
                  type="password"
                  value={token}
                  onChange={(e) => { setToken(e.target.value); }}
                  placeholder="ghp_xxxxxxxxxxxxxxxxxxxx"
                  className="flex-1 bg-slate-900 border border-slate-700 rounded-xl px-3.5 py-2 text-white font-mono text-xs focus:outline-none focus:border-indigo-500"
                />
                <button
                  onClick={() => void handleVerify()}
                  disabled={isLoading || !token}
                  className="px-3.5 py-2 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-xl font-semibold flex items-center gap-1.5"
                >
                  {isLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <span>Connect</span>}
                </button>
              </div>
            </div>
          )}

          <div className="space-y-2">
            <label className="text-slate-300 font-medium block">Repository Name (owner/repo):</label>
            <input
              type="text"
              value={repo}
              onChange={(e) => { setRepo(e.target.value); }}
              placeholder="username/my-nexus-app"
              className="w-full bg-slate-900 border border-slate-700 rounded-xl px-3.5 py-2 text-white text-xs focus:outline-none focus:border-indigo-500"
            />
          </div>

          <div className="space-y-2">
            <label className="text-slate-300 font-medium block">Commit Message:</label>
            <input
              type="text"
              value={commitMessage}
              onChange={(e) => { setCommitMessage(e.target.value); }}
              className="w-full bg-slate-900 border border-slate-700 rounded-xl px-3.5 py-2 text-white text-xs focus:outline-none focus:border-indigo-500"
            />
          </div>

          {statusMessage && (
            <div className={`p-3 rounded-xl border flex items-center gap-2 text-[11px] ${
              isError ? 'bg-rose-500/10 border-rose-500/30 text-rose-300' : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
            }`}>
              {isError ? <AlertCircle className="w-4 h-4 flex-shrink-0" /> : <CheckCircle className="w-4 h-4 flex-shrink-0" />}
              <span>{statusMessage}</span>
            </div>
          )}

          <div className="pt-2 flex justify-end gap-2">
            <button
              onClick={handleClose}
              className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl font-medium"
            >
              Close
            </button>
            <button
              onClick={() => void handleSync()}
              disabled={isLoading || !repo}
              className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white rounded-xl font-semibold flex items-center gap-1.5"
            >
              {isLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <GitCommit className="w-3.5 h-3.5" />}
              <span>Commit & Push</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
