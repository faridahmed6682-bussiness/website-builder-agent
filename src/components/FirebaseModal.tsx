import React, { useState, useEffect } from 'react';
import { X, Flame, Shield, CheckCircle, AlertCircle, Loader2, Save } from 'lucide-react';
import { useModalKeyboard } from '../lib/useModalKeyboard';
import { getAllSessions } from '../lib/db';
import { parseJsonSafe, SERVER_WAKING_MESSAGE } from './SecretsModal';

interface FirebaseModalProps {
  isOpen: boolean;
  onClose: () => void;
  // Active chat/project session — Firestore rules live in
  // projects/<sessionId>/firestore.rules (the file the deploy reads),
  // so the modal must send the session with every rules/status call.
  // App.tsx should pass its currentSessionId here. When omitted, the
  // modal falls back to the owner's most recently updated session
  // (the one App restores as current on startup).
  sessionId?: string | null;
}

// ---- Unknown-JSON narrowing helpers -------------------------------------
// fetch().json() returns `any`; every access below goes through these
// guards. (Same helpers as LogsModal.tsx / GitHubSyncModal.tsx.)
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export const FirebaseModal: React.FC<FirebaseModalProps> = ({ isOpen, onClose, sessionId }) => {
  const [projectId, setProjectId] = useState('');
  const [rules, setRules] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [isError, setIsError] = useState(false);
  // Session the rules belong to, resolved when the modal opens (null
  // while resolving / when the owner has no project session at all).
  const [resolvedSessionId, setResolvedSessionId] = useState<string | null>(null);
  // R2-P2-S25-M1: Deploy Rules stays disabled until THIS session's rules
  // actually loaded — a failed/wake-up fetch must not enable deploying
  // empty rules over the project's real ones.
  const [rulesLoadedForSessionId, setRulesLoadedForSessionId] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    // R2-P1-S25-M2: reset everything the previous session left on
    // screen BEFORE the new fetches land — until B's rules arrive the
    // modal showed A's rules as if they were B's, and on a failed fetch
    // they stayed indefinitely with "Deploy Rules" enabled against B's
    // session id (a cross-project rules overwrite). Clearing the
    // resolved id too keeps the save button unusable until the new
    // session is resolved.
    setRules('');
    setProjectId('');
    setStatusMessage(null);
    setIsError(false);
    setResolvedSessionId(null);
    setRulesLoadedForSessionId(null);
    let cancelled = false;
    void (async () => {
      // M4: GET /api/firebase/status and /api/firebase/rules are scoped
      // to the caller's session project (?sessionId=) — without one the
      // status reports hasRules/hasSdk: false and the rules GET returns
      // the default template, not the project's real rules.
      let sid: string | null = sessionId ?? null;
      if (!sid) {
        try {
          const sessions = await getAllSessions();
          sid = sessions.length > 0 ? sessions[0].id : null;
        } catch {
          sid = null;
        }
      }
      if (cancelled) return;
      setResolvedSessionId(sid);

      const qs = sid ? `?sessionId=${encodeURIComponent(sid)}` : '';
      // R2-P2-S25-M1: parseJsonSafe + cancelled guard on every handler —
      // a late response for session A must never overwrite session B,
      // and wake-up HTML must surface instead of vanishing silently.
      fetch(`/api/firebase/status${qs}`)
        .then(async (res) => ({ res, data: await parseJsonSafe(res) }))
        .then(({ res, data }) => {
          if (cancelled) return;
          if (data === null || !isRecord(data)) {
            setIsError(true);
            setStatusMessage(SERVER_WAKING_MESSAGE);
            return;
          }
          if (!res.ok) {
            setIsError(true);
            setStatusMessage(asString(data.error) || 'Failed to load Firebase status');
            return;
          }
          const projectId = asString(data.projectId);
          if (projectId) setProjectId(projectId);
          const err = asString(data.error);
          if (err) {
            setIsError(true);
            setStatusMessage(err);
          }
        })
        .catch(() => {
          if (cancelled) return;
          setIsError(true);
          setStatusMessage('Failed to load Firebase status — check your connection and reopen.');
        });

      if (!sid) {
        // No project session: there are no real rules to show. Say so
        // instead of displaying the default template as if it were the
        // project's rules (and saving would 400 without a sessionId).
        setIsError(true);
        setStatusMessage('No project open yet — Firestore rules belong to a project. Build or open a project first, then reopen Firebase settings.');
        return;
      }

      fetch(`/api/firebase/rules${qs}`)
        .then(async (res) => ({ res, data: await parseJsonSafe(res) }))
        .then(({ res, data }) => {
          if (cancelled) return;
          if (data === null || !isRecord(data)) {
            setIsError(true);
            setStatusMessage(SERVER_WAKING_MESSAGE);
            return;
          }
          if (!res.ok) {
            setIsError(true);
            setStatusMessage(asString(data.error) || 'Failed to load Firestore rules');
            return;
          }
          const loadedRules = asString(data.rules);
          if (loadedRules === undefined) {
            setIsError(true);
            setStatusMessage('Firestore rules could not be read — Deploy Rules stays disabled so nothing is overwritten.');
            return;
          }
          setRules(loadedRules);
          setRulesLoadedForSessionId(sid);
        })
        .catch(() => {
          if (cancelled) return;
          setIsError(true);
          setStatusMessage('Failed to load Firestore rules — Deploy Rules stays disabled so nothing is overwritten.');
        });
    })();
    return () => { cancelled = true; };
  }, [isOpen, sessionId]);

  // R2 S05 M-B: Escape-to-close + focus into the dialog on open + focus
  // return on close. R2 S05 M-C: scroll containment on short viewports
  // (Secrets/Dashboard pattern) — this dialog is tall enough to clip
  // its bottom actions on a 360x640 phone.
  // R3 S05 F3: opened from a Settings row, which unmounts with Settings
  // in the same commit — so on close focus returns to the header
  // Settings button that started the chain, not to <body>.
  // R3 S05 F4: backdrop-click close, like the four header modals.
  const { dialogRef } = useModalKeyboard(isOpen, onClose, {
    fallbackFocusSelector: '[aria-label="Settings (সেটিংস: এপিআই সিক্রেটস ও গিটহাব)"]',
  });

  if (!isOpen) return null;

  const handleSaveRules = async () => {
    // M4: POST /api/firebase/rules requires sessionId in the body and
    // writes projects/<sessionId>/firestore.rules — without one it 400s.
    if (!resolvedSessionId) {
      setIsError(true);
      setStatusMessage('No project open yet — Firestore rules belong to a project. Build or open a project first.');
      return;
    }
    if (rulesLoadedForSessionId !== resolvedSessionId) {
      setIsError(true);
      setStatusMessage('Firestore rules have not loaded for this project yet — wait for them to load before deploying, so empty rules never overwrite the real ones.');
      return;
    }
    setIsLoading(true);
    setStatusMessage(null);
    setIsError(false);
    try {
      const res = await fetch('/api/firebase/rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rules, sessionId: resolvedSessionId }),
      });
      const data: unknown = await parseJsonSafe(res);
      // M8 (slice 26): a non-JSON reply (Render wake-up HTML) parses
      // to null instead of throwing a raw SyntaxError at the user.
      if (data === null) {
        setIsError(true);
        setStatusMessage(SERVER_WAKING_MESSAGE);
        return;
      }
      if (res.ok) {
        setStatusMessage('Firestore security rules updated successfully.');
      } else {
        setIsError(true);
        setStatusMessage(asString(isRecord(data) ? data.error : undefined) || 'Failed to update rules');
      }
    } catch (err: unknown) {
      setIsError(true);
      setStatusMessage(err instanceof Error ? err.message : 'Failed to update rules');
    } finally {
      setIsLoading(false);
    }
  };

  const handleSetup = async () => {
    if (!projectId.trim()) {
      setIsError(true);
      setStatusMessage('Please enter a Firebase Project ID');
      return;
    }
    setIsLoading(true);
    setStatusMessage(null);
    setIsError(false);
    try {
      const res = await fetch('/api/firebase/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: projectId.trim() }),
      });
      const data: unknown = await parseJsonSafe(res);
      // M8 (slice 26): see handleSaveRules — a null parse means the
      // server never answered JSON (Render waking up).
      if (data === null) {
        setIsError(true);
        setStatusMessage(SERVER_WAKING_MESSAGE);
        return;
      }
      if (res.ok) {
        setStatusMessage(`Firebase initialized for project: ${projectId}`);
      } else {
        setIsError(true);
        setStatusMessage(asString(isRecord(data) ? data.error : undefined) || 'Failed to initialize Firebase');
      }
    } catch (err: unknown) {
      setIsError(true);
      setStatusMessage(err instanceof Error ? err.message : 'Failed to initialize Firebase');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[110] flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm animate-fade-in overflow-y-auto" onClick={onClose}>
      <div ref={dialogRef} role="dialog" aria-modal="true" tabIndex={-1} onClick={(e) => { e.stopPropagation(); }} className="w-full max-w-lg bg-[#0b1329] border border-slate-800 rounded-2xl shadow-2xl overflow-y-auto max-h-[90vh] my-auto flex flex-col">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-amber-500/20 text-amber-400 border border-amber-500/30 flex items-center justify-center">
              <Flame className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-white">Firebase & Firestore Integration</h3>
              <p className="text-[11px] text-slate-400">Database persistence, auth rules, and configuration</p>
            </div>
          </div>
          <button 
            data-modal-autofocus
            onClick={onClose}
            className="w-8 h-8 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 flex items-center justify-center transition-colors"
            aria-label="Close Firebase settings"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Content */}
        <div className="p-5 space-y-4 text-xs">
          <div className="space-y-2">
            <label className="text-slate-300 font-medium block">Firebase Project ID:</label>
            <div className="flex gap-2">
              <input
                type="text"
                value={projectId}
                onChange={(e) => { setProjectId(e.target.value); }}
                placeholder="my-firebase-project"
                className="flex-1 bg-slate-900 border border-slate-700 rounded-xl px-3.5 py-2 text-white text-xs focus:outline-none focus:border-amber-500"
              />
              <button
                onClick={() => { void handleSetup(); }}
                disabled={isLoading || !projectId}
                className="px-3.5 py-2 bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-white rounded-xl font-semibold flex items-center gap-1.5"
              >
                {isLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <span>Connect</span>}
              </button>
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label className="text-slate-300 font-medium flex items-center gap-1.5">
                <Shield className="w-3.5 h-3.5 text-amber-400" />
                <span>firestore.rules:</span>
              </label>
              <button
                onClick={() => { void handleSaveRules(); }}
                disabled={isLoading || !resolvedSessionId || rulesLoadedForSessionId !== resolvedSessionId}
                title={!resolvedSessionId ? 'No project open yet — Firestore rules belong to a project' : rulesLoadedForSessionId !== resolvedSessionId ? 'Rules have not loaded yet' : undefined}
                // R4 N2: py-1 (24.5px) — was unpadded ~17px.
                className="text-amber-400 hover:text-amber-300 flex items-center gap-1 text-[11px] font-semibold py-1"
              >
                <Save className="w-3 h-3" />
                <span>Deploy Rules</span>
              </button>
            </div>
            <textarea
              rows={8}
              value={rules}
              onChange={(e) => { setRules(e.target.value); }}
              placeholder="rules_version = '2'; service cloud.firestore { ... }"
              className="w-full bg-slate-900 border border-slate-700 rounded-xl px-3.5 py-2 text-white font-mono text-[11px] focus:outline-none focus:border-amber-500 resize-none leading-relaxed"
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

          <div className="pt-2 flex justify-end">
            <button
              onClick={onClose}
              className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl font-medium"
            >
              Close
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
