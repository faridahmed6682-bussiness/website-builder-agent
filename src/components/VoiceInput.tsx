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

interface SpeechRecognitionInstance {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((event: SpeechRecognitionEvent) => void) | null;
  onerror: (() => void) | null;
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

  const stopAll = () => {
    try { recogRef.current?.stop(); } catch { /* recognition may already be stopped */ }
    try {
      if (recorderRef.current?.state === 'recording') recorderRef.current.stop();
    } catch { /* recorder may already be stopped */ }
  };

  // R1 voice L6: unmount mid-recording must not leave the mic hot.
  // stopAll() ends recognition/recording; the recorder's stream tracks
  // are stopped directly (recorder.onstop also stops them, but it is
  // detached here so an unmount never fires a post-unmount transcribe).
  // Contrast VoiceCall.tsx, which already ends the call on unmount.
  useEffect(() => {
    return () => {
      startGenerationRef.current += 1;
      const recorder = recorderRef.current;
      if (recorder) recorder.onstop = null;
      stopAll();
      try {
        recorder?.stream.getTracks().forEach((t) => { t.stop(); });
      } catch { /* stream already stopped */ }
    };
    // stopAll is stable by construction (refs + setState only).
  }, []);

  const transcribeBlob = async (blob: Blob) => {
    setState('transcribing');
    try {
      const res = await fetch('/api/voice/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': blob.type || 'audio/webm' },
        body: blob,
        // R1 voice M3: the fetch never outlives the server's 30 s
        // failover deadline.
        signal: AbortSignal.timeout(TRANSCRIBE_FETCH_TIMEOUT_MS),
      });
      // R4 voice R4-2: a non-JSON error body (e.g. the HTML 413 from the
      // 10 MB transcribe cap in server.ts) must not surface as a raw
      // JSON.parse SyntaxError in the bubble — mirror the guard the TTS
      // slice already uses (voiceTtsPlayer.ts). Check the 413 first,
      // before any parse is attempted.
      if (res.status === 413) throw new Error('Recording too long — try a shorter hold.');
      const data: unknown = await res.json().catch(() => null);
      if (!data) throw new Error('Transcription failed — try again.');
      if (!res.ok) throw new Error((isRecord(data) ? asString(data.error) : undefined) || 'Transcription failed');
      const text = isRecord(data) ? asString(data.text) : undefined;
      if (text) onTranscript(text);
      else setError('No speech detected.');
      setState(text ? 'idle' : 'error');
    } catch (e: unknown) {
      // R1 voice M3: an aborted fetch is a timeout, not a generic
      // failure — say so plainly instead of showing the DOMException.
      if (e instanceof Error && e.name === 'AbortError') {
        setError('Transcription timed out — try again.');
      } else {
        setError(errorMessage(e));
      }
      setState('error');
    }
  };

  const start = async () => {
    // Speaking state: tapping the mic stops the spoken reply (End),
    // it never starts a second recording over playback.
    if (speaking) { onStopSpeaking?.(); return; }
    // M6: a tap while getUserMedia is still pending is a no-op — the
    // first tap's recorder is already starting; starting a second one
    // would orphan the first mic/stream.
    if (startingRef.current) return;
    if (state === 'listening' || state === 'transcribing') { stopAll(); setState('idle'); return; }
    setError('');
    // Warm the shared AudioContext on this tap gesture — browsers block
    // autoplay otherwise, and the spoken reply arrives later, outside
    // any gesture. Harmless when playback is never used.
    ensureAudioContext();
    const win = window as unknown as WindowWithSpeechRecognition;
    const SR = win.SpeechRecognition || win.webkitSpeechRecognition;
    if (SR) {
      try {
        const recog = new SR();
        recogRef.current = recog;
        // R2 voice N6: 'bn-BD' is the DEFAULT only — Web Speech has no
        // auto-detect, so English spoken here still mistranscribes; the
        // recorder->Whisper fallback below auto-detects instead.
        recog.lang = 'bn-BD';
        recog.interimResults = false;
        recog.maxAlternatives = 1;
        recog.onresult = (ev: SpeechRecognitionEvent) => {
          // L3 (slice 26): never dereference an empty results list.
          const text = ev.results?.[0]?.[0]?.transcript || '';
          setState('idle');
          if (text) onTranscript(text);
        };
        recog.onerror = () => { setState('error'); setError('Speech recognition failed — try again.'); };
        // C-MED-10: onend ALWAYS resets listening → idle. The old
        // `if (state !== 'idle')` read a stale closure, so the button
        // could stick in the listening state after a result arrived.
        recog.onend = () => { setState((s) => (s === 'listening' ? 'idle' : s)); };
        recog.start();
        setState('listening');
        return;
      } catch { /* fall through to recorder */ }
    }
    // Fallback: record audio, send to Groq Whisper.
    // R2 voice N6: the server no longer forces `language: 'bn'` on the
    // Whisper call — it auto-detects, so English speech transcribes
    // instead of mistranscribing as Bengali. (The SpeechRecognition
    // path above keeps 'bn-BD' as its default: Web Speech has no
    // auto-detect, and Bengali-first is the user's default.)
    try {
      // M6: flip the guard synchronously, before the await — a second
      // tap now hits the guard above instead of starting a second
      // getUserMedia + MediaRecorder.
      startingRef.current = true;
      const generation = startGenerationRef.current;
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      // R2-P2-S18-M3: unmounted during the permission prompt — stop
      // the just-granted stream; never start the recorder.
      if (generation !== startGenerationRef.current) {
        stream.getTracks().forEach((t) => { t.stop(); });
        return;
      }
      const recorder = new MediaRecorder(stream);
      recorderRef.current = recorder;
      chunksRef.current = [];
      recorder.ondataavailable = (e) => { if (e.data.size) chunksRef.current.push(e.data); };
      recorder.onstop = () => {
        stream.getTracks().forEach((t) => { t.stop(); });
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || 'audio/webm' });
        if (blob.size) void transcribeBlob(blob);
        else setState('idle');
      };
      recorder.start();
      setState('listening');
    } catch (e: unknown) {
      setError('Microphone unavailable: ' + (errorMessage(e) || 'permission denied'));
      setState('error');
    } finally {
      startingRef.current = false;
    }
  };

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
        disabled={disabled}
        title={
          speaking
            ? 'Speaking — tap to stop'
            : state === 'listening'
              ? 'Tap to stop recording'
              : 'Voice input (Bengali) — tap and speak'
        }
        aria-label={
          speaking
            ? 'Speaking — tap to stop'
            : state === 'listening'
              ? 'Tap to stop recording'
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
