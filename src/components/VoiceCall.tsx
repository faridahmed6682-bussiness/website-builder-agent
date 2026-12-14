// Live voice-call UI (Slice 3) — the mic button in the main chat input
// when Live mode is on. The push-to-talk VoiceInput stays untouched beside
// it; this component owns only the live call: tap mic to start/end, a live
// waveform, mute, End, and the connecting / waking / speaking states.
//
// States: idle -> connecting -> listening <-> speaking, with `waking` while
// the Render Free worker is woken (retry 5s/15s/30s, same pattern as the
// browser worker fix). Any failure lands in `error` with the same visible
// bubble VoiceInput uses (C-MED-10) and a "use push-to-talk" switch.
//
// Voice turns land in the chat like normal turns: final user + assistant
// transcripts are handed to App via onUserTurn/onAssistantTurn, which
// appends them as ChatMessages and persists them with the session —
// exactly like a typed turn (audit A20 M77, revised for user bar #7:
// the server owns the durable server-side record + per-chat memory,
// the client owns the UI-session mirror, one copy per store). Interim
// transcripts are shown in the call bar only, never appended. Each
// final transcript carries the server's turnId dedupe key; App skips a
// turnId it already displayed.
import React, { useEffect, useRef, useState } from 'react';
import { Mic, MicOff, PhoneOff, Loader2 } from 'lucide-react';
import { LiveCallClient, type LiveCallState } from '../lib/liveCall';
import { getFreshGoogleIdToken, trackGoogleAlignment } from '../lib/useGoogleAuth';

export interface VoiceCallControl {
  end: () => void;
}

interface VoiceCallProps {
  disabled?: boolean;
  /** Audit A20 H34: the active chat session — threaded to the live
   * client so the call records into the open chat. */
  conversationId?: string;
  /** R3 voice R3-1: App creates the chat session up-front when none is
   * open, so the call binds the real session id instead of the shared
   * `default` conversation — called synchronously on tap, BEFORE the
   * LiveCallClient is constructed (the client binds the id at
   * construction and never re-binds mid-call). When set, its return
   * wins over the conversationId prop. */
  onEnsureConversationId?: () => string;
  /** Final transcripts for the chat (audit A20 M77) — App appends them
   * to the visible chat and persists them with the session, like a typed
   * turn; the server owns the durable server-side record. turnId is the
   * server's dedupe key. */
  onUserTurn: (text: string, turnId?: string) => void;
  onAssistantTurn: (text: string, turnId?: string) => void;
  /** Live-call execution (2026-12-03): a voice turn opened a live
   * browser tab — App opens it exactly like a typed turn's
   * `live_browser` event. */
  onLiveBrowser?: (info: { sessionId: string; url?: string; createdOnSecondary?: boolean }) => void;
  /** Live-call execution (2026-12-03): a voice turn built a preview —
   * App opens it exactly like a typed turn's `preview_ready` event. */
  onPreviewReady?: (url: string, html?: string, sessionId?: string) => void;
  onActiveChange?: (active: boolean) => void;
  /** Offered when live cannot start (mic denied / unreachable): App
   * switches back to the push-to-talk VoiceInput. */
  onRequestPushToTalk?: () => void;
  /** App holds this to end the call from the Send-as-Stop button. */
  controlRef?: { current: VoiceCallControl | null };
}

const WAVE_BARS = [0.6, 1, 0.8, 0.9, 0.7];

function stateLabel(state: LiveCallState, detail?: string): string {
  if (state === 'waking') return detail ?? 'সার্ভার জেগে উঠছে…';
  if (state === 'connecting') return detail ?? 'যুক্ত হচ্ছে…';
  if (state === 'listening') return 'শুনছি… এখন বলুন';
  if (state === 'speaking') return 'বলছি…';
  if (state === 'error') return 'কলটি হয়নি';
  return 'লাইভ কল';
}

/** Ensure the browser has an authenticated session cookie (pairingId cookie or
 * Google session cookie) before opening the WebSocket to /api/voice/live, since
 * WebSocket upgrades cannot send Authorization Bearer headers cleanly.
 * Transient network errors return ok: true so the caller's wake-retry loop
 * still wakes a sleeping Render worker. */
/** R2-P2-S18-M3: every prepare fetch is time-bounded — the mic is
 * already open while this runs, so a hung connection must not hold
 * it (and the connecting UI) forever. */
const PREPARE_FETCH_TIMEOUT_MS = 10_000;

async function ensureBrowserCallSession(): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    const meRes = await fetch('/api/auth/me', {
      credentials: 'include',
      signal: AbortSignal.timeout(PREPARE_FETCH_TIMEOUT_MS),
    });
    if (meRes.ok) {
      const me = (await meRes.json()) as {
        pairingId?: string | null;
        registered?: boolean;
        revoked?: boolean;
      };
      // Pass1 A08-14: /api/auth/me never returned googleUser (dead
      // branch), and a revoked/unregistered pairing must not read ok.
      if (me?.revoked) {
        return {
          ok: false,
          message: 'This browser pairing was revoked — pair again to start a live call.',
        };
      }
      if (me?.pairingId && me?.registered) {
        return { ok: true };
      }
    }
    const cfgRes = await fetch('/api/google/config', {
      credentials: 'include',
      signal: AbortSignal.timeout(PREPARE_FETCH_TIMEOUT_MS),
    });
    const cfg = cfgRes.ok
      ? ((await cfgRes.json()) as { configured?: boolean })
      : { configured: false };
    if (cfg?.configured) {
      const idToken = await Promise.race([
        getFreshGoogleIdToken(),
        new Promise<null>((resolve) => {
          setTimeout(() => { resolve(null); }, PREPARE_FETCH_TIMEOUT_MS);
        }),
      ]);
      if (!idToken) {
        return {
          ok: false,
          message: 'Sign in with Google first to start a live call, or use push-to-talk.',
        };
      }
      // Pass3 C27-M4: tracked alignment — sign-out awaits this too,
      // and the header lets the server refuse it after disconnect.
      const signInRes = await trackGoogleAlignment(fetch('/api/google/signin', {
        method: 'POST',
        credentials: 'include',
        headers: { Authorization: `Bearer ${idToken}`, 'x-google-align': '1' },
        signal: AbortSignal.timeout(PREPARE_FETCH_TIMEOUT_MS),
      }));
      if (!signInRes.ok) {
        return {
          ok: false,
          message: 'Could not verify your Google session for live calling. Sign in again, or use push-to-talk.',
        };
      }
      return { ok: true };
    }
    const localRes = await fetch('/api/auth/local-session', {
      method: 'POST',
      credentials: 'include',
      signal: AbortSignal.timeout(PREPARE_FETCH_TIMEOUT_MS),
    });
    if (!localRes.ok) {
      return {
        ok: false,
        message: 'Live voice needs pairing — pair this browser first, then try the call again.',
      };
    }
    return { ok: true };
  } catch {
    // Transient network failure (server asleep): let the wake-retry
    // path decide — an HTTP refusal above already failed honestly.
    return { ok: true };
  }
}

export const VoiceCall: React.FC<VoiceCallProps> = ({
  disabled,
  conversationId,
  onEnsureConversationId,
  onUserTurn,
  onAssistantTurn,
  onLiveBrowser,
  onPreviewReady,
  onActiveChange,
  onRequestPushToTalk,
  controlRef,
}) => {
  const [callState, setCallState] = useState<LiveCallState>('idle');
  const [stateDetail, setStateDetail] = useState<string | undefined>(undefined);
  const [level, setLevel] = useState(0);
  const [muted, setMuted] = useState(false);
  const [error, setError] = useState('');
  const [errorFallback, setErrorFallback] = useState(false);
  const [interimUser, setInterimUser] = useState('');
  const [interimAssistant, setInterimAssistant] = useState('');
  const clientRef = useRef<LiveCallClient | null>(null);
  // Pass2 B08-L4: synchronous re-entry guard — callState flips only
  // after render, so a fast double-tap started two clients/mics.
  const startingRef = useRef(false);

  // Callbacks arrive over minutes; keep the latest in refs so the client
  // (created on tap) never calls a stale closure.
  const onUserTurnRef = useRef(onUserTurn);
  onUserTurnRef.current = onUserTurn;
  const onAssistantTurnRef = useRef(onAssistantTurn);
  onAssistantTurnRef.current = onAssistantTurn;
  const onLiveBrowserRef = useRef(onLiveBrowser);
  onLiveBrowserRef.current = onLiveBrowser;
  const onPreviewReadyRef = useRef(onPreviewReady);
  onPreviewReadyRef.current = onPreviewReady;
  const onActiveChangeRef = useRef(onActiveChange);
  onActiveChangeRef.current = onActiveChange;

  const isActive =
    callState === 'connecting' || callState === 'waking' ||
    callState === 'listening' || callState === 'speaking';

  const resetCallUi = (): void => {
    setLevel(0);
    setMuted(false);
    setInterimUser('');
    setInterimAssistant('');
  };

  const endCall = (): void => {
    startingRef.current = false;
    clientRef.current?.end();
    clientRef.current = null;
    resetCallUi();
    setCallState('idle');
  };

  useEffect(() => {
    if (controlRef) controlRef.current = { end: endCall };
    return () => {
      if (controlRef) controlRef.current = null;
    };
    // endCall is stable by construction (refs + setState only).
  }, [controlRef]);

  // Unmount (e.g. leaving the chat) ends the call and stops the mic.
  useEffect(() => {
    return () => {
      clientRef.current?.end();
      clientRef.current = null;
    };
  }, []);

  const startCall = (): void => {
    if (startingRef.current || clientRef.current) return;
    startingRef.current = true;
    setError('');
    setErrorFallback(false);
    // R3 voice R3-1: bind the session BEFORE constructing the client —
    // a call started with no open session would otherwise record
    // server-side into the shared `default` conversation while the UI
    // mirror auto-created a different session for the visible turns.
    const boundConversationId = onEnsureConversationId?.() ?? conversationId;
    const client = new LiveCallClient({
      onState: (state, detail) => {
        setCallState(state);
        setStateDetail(detail);
        onActiveChangeRef.current?.(
          state === 'connecting' || state === 'waking' ||
          state === 'listening' || state === 'speaking',
        );
        if (state === 'idle') { startingRef.current = false; resetCallUi(); }
      },
      onUserTranscript: (text, final, turnId) => {
        if (final) {
          setInterimUser('');
          if (text.trim()) onUserTurnRef.current(text, turnId);
        } else {
          setInterimUser(text);
        }
      },
      onAssistantTranscript: (text, final, turnId) => {
        if (final) {
          setInterimAssistant('');
          if (text.trim()) onAssistantTurnRef.current(text, turnId);
        } else {
          setInterimAssistant(text);
        }
      },
      onLiveBrowser: (info) => { onLiveBrowserRef.current?.(info); },
      onPreviewReady: (url, html, sessionId) => { onPreviewReadyRef.current?.(url, html, sessionId); },
      onLevel: (lv) => { setLevel(lv); },
      onError: (message, fallback) => {
        startingRef.current = false;
        setError(message);
        setErrorFallback(fallback);
        clientRef.current = null;
        resetCallUi();
      },
    }, { conversationId: boundConversationId });
    client.setPrepareConnect(ensureBrowserCallSession);
    clientRef.current = client;
    void client.start();
  };

  const toggle = (): void => {
    if (isActive) endCall();
    else startCall();
  };

  const toggleMute = (): void => {
    const next = !muted;
    setMuted(next);
    clientRef.current?.setMuted(next);
  };

  return (
    <div className="relative shrink-0">
      {/* Call bar: status + waveform + interim transcript + mute/End.
          PINNED AT THE TOP (user order 2026-12-03): fixed just below the
          h-16 header, centred, so it stays visible at the top during a
          live call on mobile (360px) and desktop — same dark card, green
          waveform, Mute/End buttons as before. It used to sit as an
          absolute bubble above the mic button at the bottom of the
          screen. R1 S05 M2: width is capped to the viewport. */}
      {isActive && (
        <div className="fixed top-16 left-1/2 -translate-x-1/2 w-[min(22rem,calc(100vw-16px))] z-[120] px-3 py-2.5 bg-slate-900/95 border border-slate-700 rounded-xl shadow-2xl">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-slate-200 truncate" role="status" aria-live="polite">
              {stateLabel(callState, stateDetail)}
            </span>
            <span className={`w-2 h-2 rounded-full shrink-0 ${
              callState === 'speaking' ? 'bg-emerald-400 animate-pulse' :
              callState === 'listening' ? 'bg-rose-500 animate-pulse' :
              'bg-amber-400 animate-pulse'
            }`} />
          </div>
          {/* Waveform: mic level while listening, animated while speaking. */}
          <div className="flex items-end gap-[3px] h-6 mt-2" aria-hidden="true">
            {WAVE_BARS.map((factor, i) => {
              const height = callState === 'speaking'
                ? 35 + factor * 55
                : 15 + level * 85 * factor;
              return (
                <span
                  key={i}
                  className={`flex-1 rounded-sm transition-all duration-100 ${
                    callState === 'speaking' ? 'bg-emerald-400 animate-pulse' : 'bg-rose-400'
                  }`}
                  style={{ height: `${String(Math.round(height))}%` }}
                />
              );
            })}
          </div>
          {/* R1 voice L2: the two interims render as separate lines with
              matching speaker prefixes — the old single-line `interimUser
              || interimAssistant` let a stale user interim mask a live
              assistant interim, and the assistant interim had no prefix
              at all. */}
          {interimUser && (
            <p className="mt-2 text-[11px] text-slate-400 leading-snug truncate" title={interimUser} aria-live="polite">
              You: {interimUser}
            </p>
          )}
          {interimAssistant && (
            <p className="mt-2 text-[11px] text-slate-400 leading-snug truncate" title={interimAssistant} aria-live="polite">
              Model: {interimAssistant}
            </p>
          )}
          <div className="flex items-center gap-2 mt-2.5">
            <button
              onClick={toggleMute}
              // L12 (r2p2-s26): mute must work while connecting/waking —
              // the mic opens before the socket connects, and the client
              // preserves the muted flag across attempts, so pre-muting
              // prevents brief unmuted streaming.
              className="flex-1 px-2 py-1.5 bg-slate-800 hover:bg-slate-700 rounded-lg text-[11px] font-semibold text-white flex items-center justify-center gap-1.5"
              title={muted ? 'Unmute microphone' : 'Mute microphone'}
              aria-label={muted ? 'Unmute microphone' : 'Mute microphone'}
            >
              {muted ? <MicOff className="w-3.5 h-3.5" /> : <Mic className="w-3.5 h-3.5" />}
              {muted ? 'Unmute' : 'Mute'}
            </button>
            <button
              onClick={endCall}
              className="flex-1 px-2 py-1.5 bg-rose-600 hover:bg-rose-500 rounded-lg text-[11px] font-semibold text-white flex items-center justify-center gap-1.5"
              title="End live call"
              aria-label="End live call"
            >
              <PhoneOff className="w-3.5 h-3.5" />
              End
            </button>
          </div>
        </div>
      )}
      {/* Error bubble — same C-MED-10 pattern as VoiceInput: visible above
          the button, never sr-only. */}
      {error && callState === 'error' && (
        <div className="absolute bottom-full right-0 mb-2 w-[min(14rem,calc(100vw-32px))] z-[120] px-3 py-2 bg-rose-950/95 border border-rose-500/40 rounded-xl text-[11px] text-rose-200 leading-snug shadow-2xl">
          {error}
          {errorFallback && onRequestPushToTalk && (
            <button
              onClick={(e) => {
                e.stopPropagation();
                setError('');
                setCallState('idle');
                onRequestPushToTalk();
              }}
              // R4 N2: py-1 (24.5px) — was unpadded ~17px.
              className="block mt-1.5 text-rose-300 underline text-[11px] font-semibold py-1"
            >
              Use push-to-talk instead
            </button>
          )}
          <button
            onClick={(e) => { e.stopPropagation(); setError(''); setCallState('idle'); }}
            // R4 N2: py-1.5 (27px) — text-[10px] (15px) + py-1 would be
            // 23px, still under the floor.
            className="block mt-1 text-rose-300 underline text-[10px] py-1.5"
          >
            Dismiss
          </button>
        </div>
      )}
      <button
        onClick={toggle}
        disabled={disabled}
        title={isActive ? 'Tap to end the live call' : 'Live voice call — tap to start'}
        aria-label={isActive ? 'End the live voice call' : 'Start a live voice call'}
        // H29 (FRONTEND-360 residual): 40px wide below sm, 44px wide at
        // sm+ — height is 36px below sm (p-2 + 20px icon), 40px at sm+.
        // In live-call mode this button replaces the 32px Mic, and the
        // extra 12px pushed the CoderView row ~8px past 360px with the
        // longest model label. 40px wide still meets the L79 touch
        // target (like Send).
        className={`p-2 sm:p-2.5 rounded-xl transition-all flex items-center justify-center min-w-[40px] sm:min-w-[44px] ${
          callState === 'listening' ? 'bg-rose-600 hover:bg-rose-500' :
          callState === 'speaking' ? 'bg-emerald-600 hover:bg-emerald-500' :
          callState === 'connecting' || callState === 'waking' ? 'bg-amber-600 hover:bg-amber-500' :
          'bg-slate-800 hover:bg-slate-700'
        } disabled:opacity-50`}
      >
        {callState === 'connecting' || callState === 'waking' ? (
          <Loader2 className="w-5 h-5 text-white animate-spin" />
        ) : (
          <Mic className="w-5 h-5 text-white" />
        )}
      </button>
    </div>
  );
};
