// Connect Firebase (one-time) + Add Firebase to this project (one click).
//
// HONEST SETUP: the agent cannot create a Firebase project inside the user's
// Google account by itself. First time, the user connects once — paste the
// Firebase web config JSON or a google-services.json (stored encrypted,
// never in code/logs, never shown). The config is validated and the key is
// tested (Identity Toolkit probe) before it is stored. After that single
// connect, every project gets Firebase in one click (SDK + Auth + Firestore
// wired into the built app). Free Spark plan, no card needed.
import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Flame, X, Loader2, AlertCircle, LogOut, CloudUpload } from 'lucide-react';
import { useModalKeyboard } from '../lib/useModalKeyboard';
import { parseJsonSafe, SERVER_WAKING_MESSAGE } from './SecretsModal';

interface FirebaseConnectionState {
  connected: boolean;
  projectId?: string;
  authDomain?: string;
  error?: string;
}

/** Narrow an unknown JSON value to a plain object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** The `error` string field of an API error body, if present. */
function errorField(data: unknown): string | undefined {
  return isRecord(data) && typeof data.error === 'string' ? data.error : undefined;
}

type FirebaseConnectPayload = { googleServices: unknown } | { config: unknown };

export const FirebaseConnectButton: React.FC = () => {
  const [conn, setConn] = useState<FirebaseConnectionState | null>(null);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // R2 S05 M-B: Escape-to-close + focus into the dialog on open + focus
  // return on close (fallback: the More button, when the trigger is
  // hidden inside the closed phone menu at close time).
  // R2-P2-S25-L9: closing clears the pasted config (incl. its API key).
  const closeDialog = (): void => { setOpen(false); setText(''); };
  const { dialogRef, triggerRef } = useModalKeyboard(open, closeDialog, { fallbackFocusSelector: '[aria-label="More actions"]' });

  const refresh = async () => {
    try {
      const r = await fetch('/api/firebase/connection');
      const data: unknown = await parseJsonSafe(r);
      // R2-P2-S25-L9: error/non-JSON bodies never overwrite state.
      if (r.ok && isRecord(data) && typeof data.connected === 'boolean') {
        setConn({
          connected: data.connected === true,
          projectId: typeof data.projectId === 'string' ? data.projectId : undefined,
          authDomain: typeof data.authDomain === 'string' ? data.authDomain : undefined,
          error: typeof data.error === 'string' ? data.error : undefined,
        });
      }
    } catch {
      /* best-effort probe — a failed refresh leaves the previous state */
    }
  };

  useEffect(() => { void refresh(); }, []);

  const connect = async () => {
    if (!text.trim()) return;
    setLoading(true);
    setError(null);
    try {
      let payload: FirebaseConnectPayload | null = null;
      // R2-P1-S25-L4: a malformed paste is the normal error path here —
      // parse it on its own so the user gets a plain hint instead of
      // the raw JSON.parse SyntaxError.
      let parsed: unknown;
      try {
        parsed = JSON.parse(text.trim());
      } catch {
        setError('That doesn\'t look like valid JSON — paste the whole firebaseConfig object or google-services.json.');
        return;
      }
      if (isRecord(parsed) && (parsed.project_info || parsed.client)) payload = { googleServices: parsed };
      else payload = { config: parsed };
      const res = await fetch('/api/firebase/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data: unknown = await parseJsonSafe(res);
      // M8 (slice 26): a non-JSON reply (Render wake-up HTML) parses
      // to null instead of throwing a raw SyntaxError at the user.
      if (data === null) throw new Error(SERVER_WAKING_MESSAGE);
      if (!res.ok) throw new Error(errorField(data) || 'Failed to connect');
      setOpen(false);
      setText('');
      void refresh();
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : '');
    } finally {
      setLoading(false);
    }
  };

  const disconnect = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/firebase/disconnect', { method: 'POST' });
      // M2 (slice 26): never claim success the server did not confirm —
      // a non-OK reply (500/403) or wake-up page leaves the token/config
      // stored server-side, so stay connected and say why.
      const data: unknown = await parseJsonSafe(res);
      if (!res.ok) {
        setError(errorField(data) || `Failed to disconnect (HTTP ${String(res.status)})`);
        return;
      }
      // R2-P2-S25-M3: 2xx wake-up HTML never reached the server — the
      // config is still stored, so stay connected and say so.
      if (!isRecord(data)) {
        setError(SERVER_WAKING_MESSAGE);
        return;
      }
      setConn({ connected: false });
    } catch (e: unknown) {
      // parseJsonSafe never throws; this is a network failure.
      setError(e instanceof Error ? e.message : 'Failed to disconnect');
    } finally {
      setLoading(false);
    }
  };

  if (conn?.connected) {
    return (
      <div className="flex items-center gap-1.5">
        <span className="flex items-center gap-1.5 px-2.5 py-1.5 bg-slate-800 rounded-xl text-xs text-slate-200 border border-slate-700" title="Firebase connected">
          <Flame className="w-3.5 h-3.5 text-amber-400" />
          <span className="hidden sm:inline">{conn.projectId}</span>
          <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
        </span>
        <button onClick={() => void disconnect()} disabled={loading} title="Disconnect Firebase" aria-label="Disconnect Firebase" className="p-1.5 text-slate-400 hover:text-rose-400 rounded-lg transition-colors">
          <LogOut className="w-3.5 h-3.5" />
        </button>
        {/* M2 (slice 26): a failed disconnect sets `error` — render it
            portaled (the chip lives in the phone More menu, whose close
            hides its whole subtree) instead of leaving the failure
            invisible. Click to dismiss. */}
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
        onClick={() => { setOpen(true); setError(conn?.error ?? null); void refresh(); }}
        className={`flex items-center gap-1.5 px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-white rounded-xl text-xs font-semibold transition-all border ${
          conn?.error ? 'border-rose-500/60' : 'border-slate-700'
        }`}
        title={conn?.error || 'Connect Firebase — one time, then every project gets Firebase in one click'}
      >
        <Flame className={`w-3.5 h-3.5 ${conn?.error ? 'text-rose-400' : 'text-amber-400'}`} />
        <span className="hidden sm:inline">{conn?.error ? 'Reconnect Firebase' : 'Connect Firebase'}</span>
      </button>
      {/* R1 S05 C1+M3: portaled out of the phone More dropdown (its click
          handler hides the dropdown subtree) and scrollable on short
          viewports. */}
      {open && createPortal(
        <div className="fixed inset-0 z-[110] flex items-center justify-center bg-black/70 p-4 overflow-y-auto" onClick={closeDialog}>
          <div ref={dialogRef} role="dialog" aria-modal="true" tabIndex={-1} className="bg-slate-900 border border-slate-700 rounded-2xl w-full max-w-md p-5 max-h-[90vh] overflow-y-auto my-auto" onClick={(e) => { e.stopPropagation(); }}>
            <div className="flex items-center justify-between mb-3">
              <h3 className="text-white font-bold flex items-center gap-2"><Flame className="w-5 h-5 text-amber-400" /> Connect Firebase</h3>
              <button data-modal-autofocus onClick={closeDialog} className="p-1.5 text-slate-400 hover:text-white" aria-label="Close Firebase connect dialog"><X className="w-5 h-5" /></button>
            </div>
            <p className="text-xs text-slate-400 mb-3 leading-relaxed">
              Paste your Firebase web config (Project settings → Your apps → Web app → firebaseConfig) or the whole google-services.json. It is validated + tested, then stored encrypted on the server. The API key is never shown or logged.
            </p>
            <textarea
              value={text}
              onChange={(e) => { setText(e.target.value); }}
              placeholder='{"apiKey": "AIza…", "authDomain": "…", "projectId": "…"}'
              rows={7}
              className="w-full bg-slate-800 border border-slate-700 rounded-xl px-3 py-2.5 text-xs text-white placeholder:text-slate-500 focus:outline-none font-mono mb-3"
            />
            <button onClick={() => void connect()} disabled={loading || !text.trim()} className="w-full py-2.5 bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-white rounded-xl text-sm font-semibold flex items-center justify-center gap-2">
              {loading && <Loader2 className="w-4 h-4 animate-spin" />} Validate &amp; connect
            </button>
            {error && <p className="text-xs text-rose-400 mt-3 flex items-center gap-1.5"><AlertCircle className="w-3.5 h-3.5" /> {error}</p>}
            <p className="text-[11px] text-slate-500 mt-4">
              The agent cannot create a Firebase project inside your Google account — create it once at console.firebase.google.com (free Spark plan, no card), then connect here. After that, “Add Firebase” works in one click per project.
            </p>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
};

export const AddFirebaseButton: React.FC<{ sessionId?: string | null }> = ({ sessionId }) => {
  // R2-P2-S25-M9: completions for a session the user has left must not
  // paint their result onto the new session.
  const sessionIdRef = useRef(sessionId);
  useEffect(() => { sessionIdRef.current = sessionId; }, [sessionId]);
  const [state, setState] = useState<'idle' | 'working' | 'done' | 'error'>('idle');
  const [msg, setMsg] = useState('');
  const [hosting, setHosting] = useState<'idle' | 'working' | 'done' | 'setup-needed' | 'error'>('idle');
  const [hostingMsg, setHostingMsg] = useState('');

  // C-LOW-21(f): the "added" state used to live only in mount-local state,
  // so after a reload the Deploy-to-Hosting button vanished (and the state
  // could even linger across sessions). Persist it per session in
  // localStorage — the hosting button stays reachable after reload — and
  // reset it when the session changes.
  useEffect(() => {
    if (!sessionId) {
      setState('idle');
      setMsg('');
      setHosting('idle');
      setHostingMsg('');
      return;
    }
    // R2-P2-S25-M9: reset hosting in EVERY branch — the previous
    // session's hosting state must not leak into this one.
    setHosting('idle');
    setHostingMsg('');
    try {
      if (localStorage.getItem(`nexus-firebase-added-${sessionId}`) === '1') {
        setState('done');
        setMsg('Firebase already wired into this project.');
      } else {
        setState('idle');
        setMsg('');
      }
    } catch {
      setState('idle');
      setMsg('');
    }
  }, [sessionId]);

  const add = async () => {
    const forSession = sessionId;
    setState('working');
    setMsg('');
    try {
      const res = await fetch('/api/firebase/add-to-project', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: sessionId || undefined }),
      });
      const data: unknown = await parseJsonSafe(res);
      // M8 (slice 26): same wake-up-page guard as `connect` above — a
      // non-JSON reply parses to null instead of throwing a raw
      // SyntaxError at the user.
      if (data === null) throw new Error(SERVER_WAKING_MESSAGE);
      if (!res.ok) throw new Error(errorField(data) || 'Failed to add Firebase');
      if (sessionIdRef.current !== forSession) return;
      const files = isRecord(data) && Array.isArray(data.files) ? (data.files as string[]) : [];
      const needsInstall = isRecord(data) ? data.needsInstall : undefined;
      setState('done');
      setMsg(`Firebase wired into this project (${files.join(', ')}).${needsInstall ? ' Run npm install in the project to install the Firebase SDK.' : ''}`);
      // Persist so the hosting button survives a reload (see above).
      if (forSession) {
        try { localStorage.setItem(`nexus-firebase-added-${forSession}`, '1'); } catch {
          /* storage unavailable — the hosting button just won't survive a reload */
        }
      }
    } catch (e: unknown) {
      if (sessionIdRef.current !== forSession) return;
      setState('error');
      setMsg(e instanceof Error ? e.message : '');
    }
  };

  const deployHosting = async () => {
    const forSession = sessionId;
    setHosting('working');
    setHostingMsg('');
    try {
      const res = await fetch('/api/firebase/deploy-hosting', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: sessionId || undefined }),
      });
      const data: unknown = await parseJsonSafe(res);
      if (sessionIdRef.current !== forSession) return;
      // M8 (slice 26): same wake-up-page guard as `connect` above.
      if (data === null) {
        setHosting('error');
        setHostingMsg(SERVER_WAKING_MESSAGE);
        return;
      }
      if (isRecord(data) && data.status === 'setup-needed') {
        setHosting('setup-needed');
        const steps = Array.isArray(data.steps) ? (data.steps as string[]) : [];
        setHostingMsg(steps.join(' '));
        return;
      }
      if (!res.ok) throw new Error(errorField(data) || 'Hosting deploy failed');
      setHosting('done');
      const liveUrl = isRecord(data) && typeof data.liveUrl === 'string' ? data.liveUrl : undefined;
      setHostingMsg(liveUrl ? `Live on Firebase Hosting: ${liveUrl}` : 'Deployed to Firebase Hosting.');
    } catch (e: unknown) {
      if (sessionIdRef.current !== forSession) return;
      setHosting('error');
      setHostingMsg(e instanceof Error ? e.message : '');
    }
  };

  return (
    <div className="flex flex-col gap-1">
      <button
        onClick={() => void add()}
        disabled={state === 'working' || !sessionId}
        className="flex items-center gap-1.5 px-3 py-1.5 bg-amber-600/20 hover:bg-amber-600/30 text-amber-300 rounded-xl text-xs font-semibold transition-all border border-amber-500/30 disabled:opacity-50"
        title="Wire Firebase (Auth + Firestore) into the current project"
      >
        <Flame className="w-3.5 h-3.5" />
        <span className="hidden sm:inline">Add Firebase</span>
      </button>
      {state === 'done' && (
        <button onClick={() => void deployHosting()} disabled={hosting === 'working'} className="flex items-center gap-1.5 px-2 py-1 text-[11px] text-sky-300 hover:text-sky-200">
          <CloudUpload className="w-3 h-3" /> Deploy to Firebase Hosting
        </button>
      )}
      {msg && (
        <span className={`text-[11px] ${state === 'error' ? 'text-rose-400' : 'text-emerald-400'}`}>{msg}</span>
      )}
      {hostingMsg && (
        <span className={`text-[11px] ${hosting === 'error' || hosting === 'setup-needed' ? 'text-amber-300' : 'text-emerald-400'}`}>{hostingMsg}</span>
      )}
    </div>
  );
};
