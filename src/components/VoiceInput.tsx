// Voice input (Bengali-first): push-to-talk in the PWA.
// Speech-to-text via the browser's built-in recognition where available
// (bn-BD), otherwise MediaRecorder -> free Groq Whisper (/api/voice/transcribe).
// The agent replies in text, and — voice calling Slice A — spoken back
// through POST /api/voice/speak (see voiceTtsPlayer.ts): the mic button
// gains a speaking state (tap to stop playback) and a mute toggle for
// auto-played replies. STT behaviour is otherwise unchanged.
import React, { useState, useRef, useEffect } from 'react';
import { Mic, Loader2, Square, Volume2, VolumeX } from 'lucide-react';
import { ensureAudioContext } from './voiceTtsPlayer';

/** R1 voice M3: client-side deadline for the transcribe fetch — the
 * server caps its Groq failover at the same 30 s, so the UI must not
 * sit in "transcribing" longer than that for a reply that will never
 * come. */
export const TRANSCRIBE_FETCH_TIMEOUT_MS = 30_000;

/** L7 (r2p2-s26): hard cap on one recording — a forgotten recording
 * used to grow until the server's 413. Auto-stops (and transcribes)
 * at the cap. */
export const MAX_RECORDING_MS = 120_000;

interface VoiceInputProps {
  onTranscript: (text: string) => void;
  disabled?: boolean;
  /** A reply is being spoken back (shared player state, owned by App). */
  speaking?: boolean;
  /** Tap-while-speaking stops playback instead of starting recording. */
  onStopSpeaking?: () => void;
  /** Auto-play of spoken replies is muted. */
  voiceMuted?: boolean;
  onToggleVoiceMute?: () => void;
}

/** Web Speech API (Chrome-only, webkit-prefixed) — typed structurally
    because lib.dom ships no SpeechRecognition declarations. */
interface SpeechRecognitionAlternative {
  transcript: string;
}

interface SpeechRecognitionResult {
  0: SpeechRecognitionAlternative;
  readonly length: number;
  [index: number]: SpeechRecognitionAlternative;
}

interface SpeechRecognitionResultList {
  0: SpeechRecognitionResult;
  readonly length: number;
  [index: number]: SpeechRecognitionResult;
}

interface SpeechRecognitionEvent extends Event {
  readonly results: SpeechRecognitionResultList;
}

interface SpeechRecognitionErrorEvent extends Event {
  readonly error?: string;
}

interface SpeechRecognitionInstance {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((event: SpeechRecognitionEvent) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

interface SpeechRecognitionConstructor {
  new (): SpeechRecognitionInstance;
}

interface WindowWithSpeechRecognition extends Window {
  SpeechRecognition?: SpeechRecognitionConstructor;
  webkitSpeechRecognition?: SpeechRecognitionConstructor;
}

// ---- Unknown-value narrowing helpers ------------------------------------
// fetch().json() returns `any` and catch variables are `unknown`; every
// access below goes through these guards so an untyped value never flows
// into state or the UI.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  // DOMException (e.g. getUserMedia denial) is not an Error instance but
  // still carries a string message.
  if (isRecord(err) && typeof err.message === 'string') return err.message;
  return 'Unknown error';
}

export const VoiceInput: React.FC<VoiceInputProps> = ({
  onTranscript,
  disabled,
  speaking = false,
  onStopSpeaking,
  voiceMuted = false,
  onToggleVoiceMute,
}) => {
  const [state, setState] = useState<'idle' | 'listening' | 'transcribing' | 'error'>('idle');
  const [error, setError] = useState('');
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const recogRef = useRef<SpeechRecognitionInstance | null>(null);
  // M6 (slice 26): re-entry guard for the MediaRecorder fallback.
  // `state` only becomes 'listening' AFTER `await getUserMedia(...)`
  // resolves, so a second tap during the permission prompt used to
  // start a second recorder and orphan the first mic/stream. A ref
  // flips synchronously, before any await.
  const startingRef = useRef(false);
  // R2-P2-S18-M3: recorder-start generation — unmount bumps it, so a
  // getUserMedia that resolves after unmount stops its stream
  // instead of starting a recorder nobody can stop (hot mic).
  const startGenerationRef = useRef(0);
  // M5 (r2p2-s26): generation + abort ownership for transcription.
  // Tapping during 'transcribing' used to only flip local state — the
  // fetch still settled, injected the cancelled transcript, and could
  // corrupt a newer recording. Every take bumps the generation; cancel,
  // unmount and a new take abort the fetch and invalidate its settle.
  const generationRef = useRef(0);
  const transcribeAbortRef = useRef<AbortController | null>(null);
  const recordTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  // Pass2 B08-L9: async SR service failure disables SR for the
  // session and falls back to the Whisper recorder.
  const srUnavailableRef = useRef(false);
  const startRef = useRef<(() => Promise<void>) | null>(null);
  const onTranscriptRef = useRef(onTranscript);
  onTranscriptRef.current = onTranscript;

  const clearRecordTimer = () => {
    if (recordTimerRef.current) {
      clearTimeout(recordTimerRef.current);
      recordTimerRef.current = null;
    }
  };

  const cancelTranscription = () => {
    generationRef.current += 1;
    try { transcribeAbortRef.current?.abort(); } catch { /* already settled */ }
    transcribeAbortRef.current = null;
  };

  const stopRecognition = () => {
    generationRef.current += 1;
    clearRecordTimer();
    const recog = recogRef.current;
    recogRef.current = null;
    startingRef.current = false;
    if (recog) {
      recog.onresult = null;
      recog.onerror = null;
      recog.onend = null;
      try { recog.stop(); } catch { /* recognition may already be stopped */ }
    }
  };

  // R1 voice L6: unmount mid-recording must not leave the mic hot.
  // M5 (r2p2-s26): unmount also aborts/invalidates an in-flight
  // transcription so it never fires onTranscript after unmount.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      startGenerationRef.current += 1;
      mountedRef.current = false;
      cancelTranscription();
      const recorder = recorderRef.current;
      if (recorder) recorder.onstop = null;
      stopRecognition();
      try {
        if (recorder?.state === 'recording') recorder.stop();
      } catch { /* recorder may already be stopped */ }
      try {
        recorder?.stream.getTracks().forEach((t) => { t.stop(); });
      } catch { /* stream already stopped */ }
    };
    // Helpers are stable by construction (refs + setState only).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const transcribeBlob = async (blob: Blob, gen: number) => {
    const isCurrent = () => mountedRef.current && gen === generationRef.current;
    if (!isCurrent()) return;
    setState('transcribing');
    const controller = new AbortController();
    transcribeAbortRef.current = controller;
    const timer = setTimeout(() => {
      try { controller.abort(new DOMException('Transcription timed out', 'TimeoutError')); } catch { controller.abort(); }
    }, TRANSCRIBE_FETCH_TIMEOUT_MS);
    try {
      const res = await fetch('/api/voice/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': blob.type || 'audio/webm' },
        body: blob,
        signal: controller.signal,
      });
      if (!isCurrent()) return; // cancelled / superseded / unmounted
      // R4 voice R4-2: a non-JSON error body (e.g. the HTML 413 from the
      // 10 MB transcribe cap in server.ts) must not surface as a raw
      // JSON.parse SyntaxError in the bubble — mirror the guard the TTS
      // slice already uses (voiceTtsPlayer.ts). Check the 413 first,
      // before any parse is attempted.
      if (res.status === 413) throw new Error('Recording too long — try a shorter hold.');
      const data: unknown = await res.json().catch(() => null);
      if (!isCurrent()) return;
      if (!data) throw new Error('Transcription failed — try again.');
      if (!res.ok) throw new Error((isRecord(data) ? asString(data.error) : undefined) || 'Transcription failed');
      const text = isRecord(data) ? asString(data.text) : undefined;
      if (text) onTranscriptRef.current(text);
      else setError('No speech detected.');
      setState(text ? 'idle' : 'error');
    } catch (e: unknown) {
      if (!isCurrent()) return; // our own cancel — stay silent
      // L7 (r2p2-s26): AbortSignal.timeout rejects with TimeoutError,
      // not AbortError — accept both for the friendly line.
      const name = isRecord(e) && typeof e.name === 'string' ? e.name : '';
      if (name === 'AbortError' || name === 'TimeoutError') {
        setError('Transcription timed out — try again.');
      } else {
        setError(errorMessage(e));
      }
      setState('error');
    } finally {
      clearTimeout(timer);
      if (transcribeAbortRef.current === controller) transcribeAbortRef.current = null;
    }
  };

  const start = async () => {
    // Speaking state: tapping the mic stops the spoken reply (End),
    // it never starts a second recording over playback.
    if (speaking) { onStopSpeaking?.(); return; }
    if (state === 'listening') {
      if (recogRef.current) {
        // Stop-tap ends the take and KEEPS the transcript (recog.stop()
        // fires a final onresult) — only the transcribing tap cancels.
        // Handlers stay attached; onresult/onend settle the state.
        clearRecordTimer();
        try { recogRef.current.stop(); } catch { /* already stopped */ }
      } else {
        // Recorder stop fires onstop, which transcribes this take.
        clearRecordTimer();
        try {
          if (recorderRef.current?.state === 'recording') recorderRef.current.stop();
        } catch { /* recorder may already be stopped */ }
      }
      return;
    }
    if (state === 'transcribing') {
      // M5 (r2p2-s26): cancel means cancel — abort the fetch and
      // invalidate its settle so no transcript is injected.
      cancelTranscription();
      setError('');
      setState('idle');
      return;
    }
    // M6/L7: a tap while a take is starting (getUserMedia pending or a
    // SpeechRecognition just created) is a no-op — starting a second
    // one would orphan the first mic/recogniser and duplicate text.
    if (startingRef.current) return;
    setError('');
    // Warm the shared AudioContext on this tap gesture — browsers block
    // autoplay otherwise, and the spoken reply arrives later, outside
    // any gesture. Harmless when playback is never used.
    ensureAudioContext();
    const gen = ++generationRef.current;
    const isCurrent = () => mountedRef.current && gen === generationRef.current;
    const win = window as unknown as WindowWithSpeechRecognition;
    const SR = win.SpeechRecognition || win.webkitSpeechRecognition;
    if (SR && !srUnavailableRef.current) {
      try {
        startingRef.current = true;
        const recog = new SR();
        recogRef.current = recog;
        // R2 voice N6: 'bn-BD' is the DEFAULT only — Web Speech has no
        // auto-detect, so English spoken here still mistranscribes; the
        // recorder->Whisper fallback below auto-detects instead.
        recog.lang = 'bn-BD';
        recog.interimResults = false;
        recog.maxAlternatives = 1;
        let settled = false;
        recog.onresult = (ev: SpeechRecognitionEvent) => {
          if (settled || !isCurrent()) return;
          settled = true;
          clearRecordTimer();
          startingRef.current = false;
          if (recogRef.current === recog) recogRef.current = null;
          // L3 (slice 26): never dereference an empty results list.
          const text = ev.results?.[0]?.[0]?.transcript || '';
          setState('idle');
          if (text) onTranscriptRef.current(text);
        };
        recog.onerror = (ev: SpeechRecognitionErrorEvent) => {
          if (settled || !isCurrent()) return;
          settled = true;
          clearRecordTimer();
          startingRef.current = false;
          if (recogRef.current === recog) recogRef.current = null;
          // Pass2 B08-L9: service-side SR failure (network /
          // service-not-allowed / language) falls back to the
          // Whisper recorder instead of dead-ending every retry.
          const kind = ev?.error || '';
          if (kind === 'network' || kind === 'service-not-allowed'
            || kind === 'language-not-supported') {
            // Pass3 C08-M8: no auto-start — recording begins only on
            // the user's next tap; audio-capture is a mic problem,
            // not an SR-service problem, so it never falls back.
            srUnavailableRef.current = true;
            setState('idle');
            setError('আবার মাইক বোতামে চাপ দিন — এবার রেকর্ডার দিয়ে শোনা হবে।');
            return;
          }
          if (kind === 'audio-capture') {
            setState('error');
            setError('মাইক পাওয়া যাচ্ছে না — মাইক অনুমতি যাচাই করে আবার চেষ্টা করুন।');
            return;
          }
          if (kind === 'no-speech' || kind === 'aborted') {
            setState('idle');
            return;
          }
          setState('error');
          setError('Speech recognition failed — try again.');
        };
        // C-MED-10: onend ALWAYS resets listening → idle. The old
        // `if (state !== 'idle')` read a stale closure, so the button
        // could stick in the listening state after a result arrived.
        recog.onend = () => {
          clearRecordTimer();
          startingRef.current = false;
          if (recogRef.current === recog) recogRef.current = null;
          if (isCurrent()) setState((st) => (st === 'listening' ? 'idle' : st));
        };
        recog.start();
        setState('listening');
        // L7: cap the take; stop() lets a final result still fire.
        recordTimerRef.current = setTimeout(() => {
          try { recog.stop(); } catch { /* already stopped */ }
        }, MAX_RECORDING_MS);
        return;
      } catch {
        startingRef.current = false;
        recogRef.current = null;
        /* fall through to recorder */
      }
    }
    // Fallback: record audio, send to Groq Whisper.
    // R2 voice N6: the server no longer forces `language: 'bn'` on the
    // Whisper call — it auto-detects, so English speech transcribes
    // instead of mistranscribing as Bengali. (The SpeechRecognition
    // path above keeps 'bn-BD' as its default: Web Speech has no
    // auto-detect, and Bengali-first is the user's default.)
    // R2-P3-S26-M9: track the granted stream outside the try — if
    // MediaRecorder construction or start() throws, the catch below
    // stops its tracks instead of leaking a hot mic.
    let grantedStream: MediaStream | null = null;
    try {
      // M6: flip the guard synchronously, before the await — a second
      // tap now hits the guard above instead of starting a second
      // getUserMedia + MediaRecorder.
      startingRef.current = true;
      const generation = startGenerationRef.current;
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      grantedStream = stream;
      // R2-P2-S18-M3 + S26-M5: unmounted/cancelled during the
      // permission prompt — stop the just-granted stream; never
      // start the recorder.
      if (generation !== startGenerationRef.current || !isCurrent()) {
        stream.getTracks().forEach((t) => { t.stop(); });
        return;
      }
      const recorder = new MediaRecorder(stream);
      recorderRef.current = recorder;
      chunksRef.current = [];
      recorder.ondataavailable = (e) => { if (e.data.size) chunksRef.current.push(e.data); };
      recorder.onstop = () => {
        clearRecordTimer();
        stream.getTracks().forEach((t) => { t.stop(); });
        if (!isCurrent()) return;
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        if (blob.size) void transcribeBlob(blob, gen);
        else setState('idle');
      };
      recorder.start();
      setState('listening');
      // L7: auto-stop at the cap; onstop transcribes what was captured.
      recordTimerRef.current = setTimeout(() => {
        try {
          if (recorder.state === 'recording') recorder.stop();
        } catch { /* already stopped */ }
      }, MAX_RECORDING_MS);
    } catch (e: unknown) {
      // R2-P3-S26-M9: never leave a granted mic stream live after a
      // failed recorder setup.
      grantedStream?.getTracks().forEach((t) => { t.stop(); });
      if (recorderRef.current && grantedStream && recorderRef.current.stream === grantedStream) {
        recorderRef.current = null;
      }
      if (isCurrent()) {
        setError('Microphone unavailable: ' + (errorMessage(e) || 'permission denied'));
        setState('error');
      }
    } finally {
      startingRef.current = false;
    }
  };

  startRef.current = start;

  // C-MED-10: recognition errors render VISIBLY near the button (a bubble
  // above it), not in an sr-only span nobody can see.
  return (
    <div className="relative shrink-0 flex items-center gap-1.5">
      {error && state === 'error' && (
        <div className="absolute bottom-full right-0 mb-2 w-56 z-50 px-3 py-2 bg-rose-950/95 border border-rose-500/40 rounded-xl text-[11px] text-rose-200 leading-snug shadow-2xl">
          {error}
          <button
            onClick={(e) => { e.stopPropagation(); setError(''); setState('idle'); }}
            // R4 N2: py-1.5 (27px) — text-[10px] (15px) + py-1 would be
            // 23px, still under the floor.
            className="block mt-1 text-rose-300 underline text-[10px] py-1.5"
          >
            Dismiss
          </button>
        </div>
      )}
      {onToggleVoiceMute && (
        <button
          onClick={() => { onToggleVoiceMute(); }}
          disabled={disabled}
          title={voiceMuted ? 'Voice replies muted — tap to hear replies spoken' : 'Voice replies on — tap to mute spoken replies'}
          aria-label={voiceMuted ? 'Voice replies muted — tap to hear replies spoken' : 'Voice replies on — tap to mute spoken replies'}
          // FRONTEND-360 C2: mute hides below sm — the row has room for one
          // 44px VoiceInput button at 360px (the mic); muting stays
          // available at sm+ and speech can still be stopped via the mic.
          className="p-2.5 rounded-xl transition-all items-center justify-center min-w-[44px] bg-slate-800 hover:bg-slate-700 disabled:opacity-50 hidden sm:flex"
        >
          {voiceMuted ? (
            <VolumeX className="w-5 h-5 text-slate-400" />
          ) : (
            <Volume2 className="w-5 h-5 text-white" />
          )}
        </button>
      )}
      <button
        onClick={() => void start()}
        // L7 (r2p2-s26): stop/cancel stays reachable even if `disabled`
        // flips true mid-recording/transcription.
        disabled={disabled && state !== 'listening' && state !== 'transcribing' && !speaking}
        title={
          speaking
            ? 'Speaking — tap to stop'
            : state === 'listening'
              ? 'Tap to stop recording'
              : state === 'transcribing'
                ? 'Tap to cancel transcription'
                : 'Voice input (Bengali) — tap and speak'
        }
        aria-label={
          speaking
            ? 'Speaking — tap to stop'
            : state === 'listening'
              ? 'Tap to stop recording'
              : state === 'transcribing'
                ? 'Tap to cancel transcription'
                : 'Voice input (Bengali) — tap and speak'
        }
        className={`p-2.5 rounded-xl transition-all flex items-center justify-center min-w-[44px] ${
          speaking
            ? 'bg-indigo-600 hover:bg-indigo-500 animate-pulse'
            : state === 'listening'
              ? 'bg-rose-600 hover:bg-rose-500'
              : 'bg-slate-800 hover:bg-slate-700'
        } disabled:opacity-50`}
      >
        {state === 'transcribing' ? (
          <Loader2 className="w-5 h-5 text-white animate-spin" />
        ) : state === 'listening' || speaking ? (
          <Square className="w-5 h-5 text-white" />
        ) : (
          <Mic className="w-5 h-5 text-white" />
        )}
      </button>
    </div>
  );
};
