// Live voice-call client for the website-builder site (Slice 3).
//
// Talks to the Slice-2 proxy at WS /api/voice/live (same origin, same port
// as the site — Render Free included). The server owns the Gemini keys, the
// model and the Live session; the client NEVER receives, stores or logs any
// API key. Auth is the paired cookie the server sets on pairing. The
// SERVER LOCK REMOVED (2026-12-05, user order): the old `?token=` retry
// is gone — the server never closes an upgrade with 4401 anymore and no
// server-lock token exists, so no token is ever sent on connect (R2
// voice N3's retry applied only while the lock existed). Auth is the
// paired cookie the server sets on pairing. WS cannot set an
// Authorization header.
//
// Message contract (mirrors server/agent/voiceLive.ts — audit A20 C3:
// the client used to accept a DIFFERENT dialect (user_transcript /
// assistant_transcript / speaking-only) and dropped every server
// transcript, speaking, interrupted and ended message, so no live
// transcript ever appeared and barge-in was dead. ONE contract now):
//   client -> server: { type: 'audio', data: '<base64 PCM16 16kHz mono>' }
//                     { type: 'config', conversationId } // first message
//                     { type: 'mute', muted: boolean }
//                     { type: 'end' }
//   server -> client: { type: 'ready' }
//                     { type: 'transcript', role: 'user'|'model', text, final, turnId? }
//                     { type: 'audio', data: '<base64 PCM16>', sampleRate? }
//                       (sampleRate defaults to 24000, Gemini Live native;
//                       the proxy may send 16000 if it resamples)
//                     { type: 'speaking', speaking: boolean }
//                     { type: 'interrupted' }        // barge-in: stop playback
//                     { type: 'turn-complete' }
//                     { type: 'status', message }    // e.g. wake-retry notice
//                     { type: 'ended', reason? }
//                     { type: 'error', code?, message, fallback?: 'push-to-talk' }
//                       // code 'pool-full' means the call pool is full:
//                       // fail fast with the message, never wake-retry.
//                     { type: 'live_browser', sessionId, url?, createdOnSecondary? }
//                       // a voice turn opened a live browser tab (2026-12-03)
//                     { type: 'preview_ready', url, html?, sessionId? }
//                       // a voice turn built a preview (2026-12-03)
//
// Recording ownership (audit A20 M77, revised for user bar #7): the
// SERVER owns the durable server-side record (saveChatTurn + recordTurn
// at close). Final transcripts the client receives are appended to the
// open chat and persisted with the session, exactly like a typed turn —
// one copy per store, no visible duplication. VoiceCall/App must dedupe
// by turnId, never display the same turn twice.
//
// Wake-retry reuses the browser-worker pattern: the Render Free worker may
// be asleep, so a failed connect retries 3x with 5s / 15s / 30s gaps while
// the UI shows the bilingual "waking up" message. A 20 s setup watchdog
// (app fix V1) closes a session that never becomes ready and falls back to
// push-to-talk. Every close path stops the mic tracks, stops playback and
// closes the socket (app fixes: cancellation handlers, mic-leak).

import {
  BrowserLiveCallAudio,
  decodePcm16Base64,
  encodePcm16Base64,
  type LiveCallAudio,
} from './voiceAudio';

export type { LiveCallAudio } from './voiceAudio';

export const LIVE_WS_PATH = '/api/voice/live';
/** 20 s setup watchdog (app fix V1): Live session not open in time -> close
 * it and fall back to push-to-talk with a visible message. */
export const LIVE_SETUP_TIMEOUT_MS = 20_000;
/** Wake-retry gaps, same pattern as the browser worker fix (5s/15s/30s). */
export const LIVE_WAKE_RETRY_DELAYS_MS: readonly number[] = [5000, 15000, 30000];
export const LIVE_MAX_ATTEMPTS = 3;
/** Mic PCM is 16 kHz mono; one WS audio frame = 100 ms of audio. */
export const LIVE_FRAME_SAMPLES = 1600;
/** Mic RMS level above this while the model speaks counts as barge-in. */
export const LIVE_BARGE_IN_LEVEL = 0.2;

export const LIVE_WAKING_MESSAGE =
  'ব্রাউজার জেগে উঠছে — একটু অপেক্ষা করুন… / Waking up the voice service — please wait…';
export const LIVE_CONNECT_FAILED_MESSAGE =
  'Could not connect to the live voice service. Check your connection, or use push-to-talk.';
export const LIVE_MIC_UNAVAILABLE_MESSAGE =
  'Microphone is not available in this browser. Use push-to-talk instead.';
export const LIVE_MIC_DENIED_MESSAGE =
  'Microphone permission was denied. Allow mic access, or use push-to-talk instead.';
export const LIVE_ENDED_MESSAGE = 'The live call ended. Use push-to-talk to continue.';

export const LIVE_POOL_FULL_MESSAGE =
  'Too many live calls — close one and retry.';

/** R2 voice N3 (superseded 2026-12-05 by the server-lock removal): the
 * server used to close a no-auth WS upgrade with this code (see the
 * deleted VOICE_LIVE_UNAUTHENTICATED_CLOSE_CODE in
 * server/agent/voiceLive.ts). The server never sends 4401 anymore, but
 * the client still fails fast with the pairing message if one ever
 * arrives, instead of burning wake-retries on an auth failure. */
export const LIVE_UNAUTHENTICATED_CLOSE_CODE = 4401;

export const LIVE_AUTH_FAILED_MESSAGE =
  'Live voice needs pairing — pair this browser first, then try the call again.';

export type LiveCallState =
  | 'idle'
  | 'waking'
  | 'connecting'
  | 'listening'
  | 'speaking'
  | 'error';

export type LiveClientMessage =
  | { type: 'audio'; data: string }
  | { type: 'config'; conversationId: string }
  | { type: 'mute'; muted: boolean }
  | { type: 'end' };

/** The ONE server->client contract (audit A20 C3). `transcript` carries
 * the speaking side in `role`; `turnId` is the server's dedupe key
 * (audit A20 M77) — the client must not display the same turnId twice. */
export type LiveServerMessage =
  | { type: 'ready' }
  | { type: 'transcript'; role: 'user' | 'model'; text: string; final: boolean; turnId?: string }
  | { type: 'audio'; data: string; sampleRate?: number }
  | { type: 'speaking'; speaking: boolean }
  | { type: 'interrupted' }
  | { type: 'turn-complete' }
  | { type: 'status'; message: string }
  | { type: 'ended'; reason?: string }
  | { type: 'error'; code?: string; message: string; fallback?: string }
  /** Live-call execution (2026-12-03): a voice turn opened a live
   * browser tab — the client opens it exactly like a typed turn's
   * `live_browser` SSE event. */
  | { type: 'live_browser'; sessionId: string; url?: string; createdOnSecondary?: boolean }
  /** Live-call execution (2026-12-03): a voice turn built a preview —
   * the client opens it exactly like a typed turn's `preview_ready`
   * SSE event. */
  | { type: 'preview_ready'; url: string; html?: string; sessionId?: string };

export interface LiveCallCallbacks {
  onState(state: LiveCallState, detail?: string): void;
  onUserTranscript(text: string, final: boolean, turnId?: string): void;
  onAssistantTranscript(text: string, final: boolean, turnId?: string): void;
  /** Mic level 0..1, throttled (~10 Hz) — drives the waveform. */
  onLevel(level: number): void;
  /** fallbackToPushToTalk is true for every setup/connect failure: the
   * push-to-talk path (VoiceInput) still works when live cannot start. */
  onError(message: string, fallbackToPushToTalk: boolean): void;
  /** Live-call execution (2026-12-03): a voice turn opened a live
   * browser tab — same shape as the chat path's onLiveBrowser. */
  onLiveBrowser?: (info: { sessionId: string; url?: string; createdOnSecondary?: boolean }) => void;
  /** Live-call execution (2026-12-03): a voice turn built a preview —
   * same shape as the chat path's onPreviewReady. */
  onPreviewReady?: (url: string, html?: string, sessionId?: string) => void;
}

export interface LiveCallOptions {
  audio?: LiveCallAudio;
  socketFactory?: (url: string) => WebSocket;
  /** Test override for window.location.origin (defaults to the page origin). */
  origin?: string;
  /** Audit A20 H34: the active chat session — threaded onto the WS URL
   * as ?conversationId= so the call records into the open chat. */
  conversationId?: string;
  maxAttempts?: number;
  setupTimeoutMs?: number;
  wakeDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  /** Optional session-preparation step run after mic capture starts and before
   * opening the WebSocket (e.g. establishing a local pairing cookie or
   * refreshing a Google session cookie). */
  prepareConnect?: () => Promise<{ ok: true } | { ok: false; message: string }>;
}

/** Minimal socket surface the client uses — a real WebSocket satisfies it
 * structurally, and tests inject a fake without implementing all of
 * WebSocket. */
export interface LiveSocket {
  readonly readyState: number;
  readonly bufferedAmount?: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  onerror: ((ev: Event) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
}

// ---- Unknown-value narrowing (same pattern as VoiceInput.tsx) -----------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Parse one server WS message. Returns null for anything malformed — a bad
 * frame never crashes the call, it is dropped. Audit A20 L87: an audio
 * frame whose sample rate is outside 8000–48000 Hz is dropped too — a
 * bad rate used to wedge PcmPlayer permanently (see voiceAudio.ts). */
export function parseLiveServerMessage(data: unknown): LiveServerMessage | null {
  if (typeof data === 'string') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(data) as unknown;
    } catch {
      return null;
    }
    data = parsed;
  }
  if (!isRecord(data)) return null;
  const type = asString(data.type);
  if (type === 'ready') return { type: 'ready' };
  if (type === 'transcript') {
    const role = asString(data.role);
    const text = asString(data.text);
    const final = asBoolean(data.final);
    if ((role !== 'user' && role !== 'model') || text === undefined || final === undefined) return null;
    const turnId = asString(data.turnId);
    return turnId === undefined
      ? { type: 'transcript', role, text, final }
      : { type: 'transcript', role, text, final, turnId };
  }
  if (type === 'audio') {
    const audio = asString(data.data);
    if (audio === undefined) return null;
    const sampleRate = asNumber(data.sampleRate);
    if (sampleRate !== undefined && (sampleRate < 8000 || sampleRate > 48000)) return null;
    return sampleRate === undefined
      ? { type: 'audio', data: audio }
      : { type: 'audio', data: audio, sampleRate };
  }
  if (type === 'speaking') {
    const speaking = asBoolean(data.speaking);
    if (speaking === undefined) return null;
    return { type: 'speaking', speaking };
  }
  if (type === 'interrupted') return { type: 'interrupted' };
  if (type === 'turn-complete') return { type: 'turn-complete' };
  if (type === 'status') {
    const message = asString(data.message);
    if (message === undefined) return null;
    return { type: 'status', message };
  }
  if (type === 'live_browser') {
    const sessionId = asString(data.sessionId);
    if (sessionId === undefined) return null;
    const url = asString(data.url);
    const createdOnSecondary = asBoolean(data.createdOnSecondary);
    return {
      type: 'live_browser',
      sessionId,
      ...(url !== undefined ? { url } : {}),
      ...(createdOnSecondary === true ? { createdOnSecondary: true } : {}),
    };
  }
  if (type === 'preview_ready') {
    const url = asString(data.url);
    if (url === undefined) return null;
    const html = asString(data.html);
    const sessionId = asString(data.sessionId);
    return {
      type: 'preview_ready',
      url,
      ...(html !== undefined ? { html } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
    };
  }
  if (type === 'ended') {
    const reason = asString(data.reason);
    return reason === undefined ? { type: 'ended' } : { type: 'ended', reason };
  }
  if (type === 'error') {
    const message = asString(data.message);
    if (message === undefined) return null;
    const code = asString(data.code);
    const fallback = asString(data.fallback);
    return {
      type: 'error',
      ...(code !== undefined ? { code } : {}),
      message,
      ...(fallback !== undefined ? { fallback } : {}),
    };
  }
  return null;
}

/** WS URL for the live proxy: same origin, ws(s) scheme. Callers must
 * never log the returned URL. Audit A20 H34: the active chat's
 * conversationId rides on the URL so the call records into the open
 * chat (the server binds it to the caller).
 * SERVER LOCK REMOVED (2026-12-05, user order): the `?token=` fallback
 * is gone — no token is ever passed (connectOnce() always passes ''),
 * so no server token can land in Render/proxy access logs. The `token`
 * parameter stays only so the signature is unchanged; pass ''. */
export function buildLiveWsUrl(origin: string, token: string, conversationId?: string): string {
  // Pass3 C08-L3: neither token nor conversationId rides the URL
  // (access logs) — the config frame carries the conversation id.
  void token;
  void conversationId;
  const wsOrigin = origin.replace(/^http/, 'ws');
  return new URL(LIVE_WS_PATH, wsOrigin).toString();
}

// ---- Client ---------------------------------------------------------------

export class LiveCallClient {
  private readonly callbacks: LiveCallCallbacks;
  private readonly audio: LiveCallAudio | null;
  private readonly socketFactory: (url: string) => WebSocket;
  private readonly origin: string;
  private readonly conversationId?: string;
  private readonly maxAttempts: number;
  private readonly setupTimeoutMs: number;
  private readonly wakeDelaysMs: readonly number[];
  private readonly sleepFn: (ms: number) => Promise<void>;
  private prepareConnectFn: (() => Promise<{ ok: true } | { ok: false; message: string }>) | null;

  private state: LiveCallState = 'idle';
  private socket: LiveSocket | null = null;
  private audioImpl: LiveCallAudio | null = null;
  private muted = false;
  /** Pass2 B08-L7: after a local barge-in, drop model audio until
   * the turn ends — the server's interrupted frame races playback. */
  private suppressModelAudio = false;
  private suppressModelAudioUntilMs = 0;
  private lastPreReadyErrorCode: string | null = null;
  private ended = false;
  /** R2-P1-S18-M3: generation of the start() loop currently in
   * flight. start() captures its own epoch; end() bumps it, so a
   * start() still sleeping through a wake-retry after the user ended
   * the call (and started a new one) recognises itself as stale and
   * returns silently — its post-sleep setState('idle') used to fire
   * into the NEW call's UI, vanishing the call bar while the new call
   * was still live. end() already emitted 'idle' for its own call,
   * so the stale loop has nothing left to report. */
  private startEpoch = 0;
  /** R2-P2-S27-M1: epoch of the start() run that currently owns
   * audioImpl. A stale run's cleanup must only stop audio it still
   * owns — after a replacement call starts, audioImpl (even the same
   * injected instance) belongs to the new call. */
  private audioOwnerEpoch = 0;
  /** Audit A20 M78: set when the server rejects the session as pool-full
   * before `ready` — start() then fails fast instead of wake-retrying. */
  private poolFullMessage: string | null = null;
  /** R1 voice H2: the last specific pre-ready error message the server
   * sent (e.g. 'no-keys', 'keys-unavailable', 'setup-timeout') — kept
   * the same way as poolFullMessage so start() can show the server's
   * diagnosis instead of the generic connect-failed message. */
  private lastPreReadyErrorMessage: string | null = null;
  /** R2 voice N3: set when the server closes an upgrade with 4401 and
   * there is no stored token to retry with (or the token was rejected
   * too) — start() then fails fast with the pairing message instead
   * of burning wake-retries on an auth failure that cannot succeed. */
  private authFailedMessage: string | null = null;
  /** R2 voice N2: the last non-final transcript per side — the
   * in-progress turn's words. Promoted to final turns by
   * promoteInterims() when the call ends or the socket dies
   * unexpectedly, so the visible chat keeps the partial turn the
   * server already saved. Cleared by any final transcript. */
  private lastInterimUser = '';
  private lastInterimAssistant = '';
  /** R3 voice R3-3: the settle of the connectOnce attempt currently
   * in flight, if any — end() can run mid-connect, and closeSocket()
   * detaches every handler that could settle the attempt, so the
   * settle is tracked here and resolved from closeSocket() with
   * false; otherwise start() would await the attempt forever.
   * Cleared when the attempt settles. */
  private pendingConnectSettle: ((ok: boolean) => void) | null = null;

  /** Take (and clear) a recorded pool-full rejection, if any. A method —
   * not a bare field read — so the check in start() sees the declared
   * `string | null` type instead of the narrowed `null` from the reset
   * at the top of start(). */
  private takePoolFullMessage(): string | null {
    const message = this.poolFullMessage;
    this.poolFullMessage = null;
    return message;
  }

  /** Take (and clear) the last specific pre-ready error message, if
   * any — same take-and-clear pattern as takePoolFullMessage, so a
   * stale message from an earlier call can never surface later. */
  private takeLastPreReadyErrorMessage(): string | null {
    const message = this.lastPreReadyErrorMessage;
    this.lastPreReadyErrorMessage = null;
    return message;
  }

  /** Take (and clear) a recorded 4401 auth failure, if any — same
   * take-and-clear pattern as takePoolFullMessage. */
  private takeAuthFailedMessage(): string | null {
    const message = this.authFailedMessage;
    this.authFailedMessage = null;
    return message;
  }
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  private frameQueue: Int16Array[] = [];
  private frameQueued = 0;

  constructor(callbacks: LiveCallCallbacks, options: LiveCallOptions = {}) {
    this.callbacks = callbacks;
    this.audio = options.audio ?? null;
    this.socketFactory = options.socketFactory ?? ((url: string) => new WebSocket(url));
    this.origin = options.origin ??
      (typeof window !== 'undefined' ? window.location.origin : 'http://localhost');
    this.conversationId = options.conversationId;
    this.maxAttempts = options.maxAttempts ?? LIVE_MAX_ATTEMPTS;
    this.setupTimeoutMs = options.setupTimeoutMs ?? LIVE_SETUP_TIMEOUT_MS;
    this.wakeDelaysMs = options.wakeDelaysMs ?? LIVE_WAKE_RETRY_DELAYS_MS;
    this.sleepFn = options.sleep ?? ((ms: number) => new Promise<void>((r) => { setTimeout(r, ms); }));
    this.prepareConnectFn = options.prepareConnect ?? null;
  }

  /** Set (or replace) the pre-connect session check without changing the
   * constructor signature. */
  setPrepareConnect(
    fn: (() => Promise<{ ok: true } | { ok: false; message: string }>) | null,
  ): void {
    this.prepareConnectFn = fn;
  }

  get currentState(): LiveCallState {
    return this.state;
  }

  get isMuted(): boolean {
    return this.muted;
  }

  /** Read through a method: end() can run from another tap while start()
   * awaits, so the field must not be control-flow-narrowed at the checks. */
  private isEnded(): boolean {
    return this.ended;
  }

  /** Start a call. Resolves true once the Live session is open and the mic
   * is streaming, false if setup failed (error already reported via
   * onError, with fallback to push-to-talk). */
  async start(): Promise<boolean> {
    if (this.state !== 'idle' && this.state !== 'error') return false;
    // R2-P1-S18-M3: this start() run's generation — end() bumps the
    // epoch, so every await below can tell a stale run from a live one.
    const epoch = ++this.startEpoch;
    this.ended = false;
    // R2-P3-S27-L6: never carry queued mic frames across calls.
    this.clearFrameQueue();
    // R1 voice M1: muted is NOT reset here — VoiceCall's muted state
    // survives a wake-retry, so a muted mic must stay muted when the
    // mic re-opens for the next attempt (the old reset streamed audio
    // while the UI still showed "Muted"). A fresh client starts
    // unmuted (field default false); setMuted owns the flag.
    this.poolFullMessage = null;
    this.lastPreReadyErrorMessage = null;
    this.lastPreReadyErrorCode = null;
    this.authFailedMessage = null;
    this.lastInterimUser = '';
    this.lastInterimAssistant = '';
    this.setState('connecting');

    const audio = this.audio ?? new BrowserLiveCallAudio();
    this.audioImpl = audio;
    this.audioOwnerEpoch = epoch;

    if (this.prepareConnectFn) {
      let prep: { ok: true } | { ok: false; message: string };
      try {
        prep = await this.prepareConnectFn();
      } catch {
        prep = { ok: false, message: LIVE_CONNECT_FAILED_MESSAGE };
      }
      if (this.isEnded() || epoch !== this.startEpoch) {
        // R2-P1-S18-M3: stale run — end() already reported 'idle'
        // for this call, so report nothing; a new call's UI must
        // never see this run's post-await 'idle'. Cleanup is
        // ownership-scoped (S27 cleanupOwnAudio) so a restarted call
        // sharing audioImpl keeps its mic (S18-M3).
        this.cleanupOwnAudio(epoch);
        return false;
      }
      if (!prep.ok) {
        this.cleanupOwnAudio(epoch);
        this.fail(prep.message);
        return false;
      }
    }

    // Pass3 C08-L9: mic opens only after prepareConnect passes —
    // a refused session no longer leaves a hot mic / permission
    // prompt for a call that never starts.
    if (!(await this.startMic(audio, epoch))) return false;
    if (this.isEnded() || epoch !== this.startEpoch) {
      this.cleanupOwnAudio(epoch);
      return false;
    }

    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      if (this.isEnded() || epoch !== this.startEpoch) {
        // R2-P1-S18-M3: stale run — see the prepareConnect check above.
        this.cleanupOwnAudio(epoch);
        return false;
      }
      const ready = await this.connectOnce();
      if (this.isEnded() || epoch !== this.startEpoch) return false;
      if (ready) {
        // A stale pre-ready error from a failed attempt must not surface
        // after a later attempt succeeded.
        this.lastPreReadyErrorMessage = null;
        this.setState('listening');
        return true;
      }
      if (this.isEnded() || epoch !== this.startEpoch) {
        // R2-P1-S18-M3: stale run — see the prepareConnect check above.
        this.cleanupOwnAudio(epoch);
        return false;
      }
      // Audit A20 M78: a full pool can never succeed until someone hangs
      // up — fail fast with the server's message instead of burning the
      // wake-retry sleeps telling the user the service is waking up.
      const poolFullMessage = this.takePoolFullMessage();
      if (poolFullMessage) {
        this.cleanupOwnAudio(epoch);
        this.fail(poolFullMessage);
        return false;
      }
      // R2 voice N3: an unauthenticated upgrade (4401, no token to
      // retry with or the token rejected too) can never succeed by
      // waiting — fail fast with the pairing message instead of
      // burning the wake-retry sleeps.
      const authFailedMessage = this.takeAuthFailedMessage();
      if (authFailedMessage) {
        this.cleanupOwnAudio(epoch);
        this.fail(authFailedMessage);
        return false;
      }
      // Pass3 C08-M6: keys-unavailable retries at most once.
      if (this.lastPreReadyErrorCode === 'keys-unavailable' && attempt >= 2) {
        this.cleanupOwnAudio(epoch);
        this.fail(this.takeLastPreReadyErrorMessage() ?? LIVE_CONNECT_FAILED_MESSAGE);
        return false;
      }
      if (attempt < this.maxAttempts) {
        // Worker may be asleep on Render Free — wait, then retry.
        // Audit A20 L91: the mic stays hot through the 5s/15s/30s waits
        // with no call in existence — stop it for the wait and restart
        // it before the next attempt (permission is already granted, so
        // no second prompt).
        audio.stopMic();
        this.setState('waking', LIVE_WAKING_MESSAGE);
        const delay = this.wakeDelaysMs[attempt - 1] ?? 5000;
        await this.sleepFn(delay);
        if (this.isEnded() || epoch !== this.startEpoch) {
          // R2-P1-S18-M3: stale run — the wake-retry sleep resolved
          // after end() (the exact case: end during the 5/15/30 s
          // wait, then a new call started). Report nothing.
          this.cleanupOwnAudio(epoch);
          return false;
        }
        if (!(await this.startMic(audio, epoch))) return false;
        if (this.isEnded() || epoch !== this.startEpoch) {
          this.cleanupOwnAudio(epoch);
          return false;
        }
        this.setState('connecting');
      }
    }
    this.cleanupOwnAudio(epoch);
    // R1 voice H2: prefer the server's specific pre-ready diagnosis
    // (no-keys / keys-unavailable / setup-timeout) over the generic
    // message — the generic is kept only when no server message arrived
    // (bare socket error / watchdog timeout).
    this.fail(this.takeLastPreReadyErrorMessage() ?? LIVE_CONNECT_FAILED_MESSAGE);
    return false;
  }

  /** Open the mic (fail-fast on denied/unavailable, with a plain message).
   * Returns false when the mic could not start (error already reported). */
  private async startMic(audio: LiveCallAudio, epoch: number): Promise<boolean> {
    try {
      await audio.startMic(
        (pcm) => { this.onMicFrame(pcm); },
        (level) => { this.onMicLevel(level); },
      );
      // R2-P2-S18-M3: ended/restarted while the mic opened — this
      // run must not proceed (the audio layer's generation guard
      // already stopped a cancelled stream).
      if (this.isEnded() || epoch !== this.startEpoch) return false;
      return true;
    } catch (err) {
      // R2-P1-S18-M3 / R2-P2-S27-M1: the call was ended (or replaced)
      // while the mic was starting — report nothing; end() already put
      // the UI at 'idle', and a stale 'mic denied' error must never
      // clear (or stop the audio of) a replacement call. isEnded()
      // alone is not enough: the replacement start() reset it.
      if (this.isEnded() || epoch !== this.startEpoch) {
        this.cleanupOwnAudio(epoch);
        return false;
      }
      if (err instanceof Error && err.message === 'MIC_CANCELLED') return false;
      const message = err instanceof Error && err.message === 'MIC_DENIED'
        ? LIVE_MIC_DENIED_MESSAGE
        : LIVE_MIC_UNAVAILABLE_MESSAGE;
      this.cleanupOwnAudio(epoch);
      this.fail(message);
      return false;
    }
  }

  /** End the call from any state. Idempotent: safe to call twice, from
   * unmount cleanup, and from the End button. */
  end(): void {
    if (this.state === 'idle' && !this.socket) return;
    this.ended = true;
    // R2-P1-S18-M3: invalidate any start() still awaiting (wake-retry
    // sleep, mic start, prepareConnect) so its post-await reporting
    // can never fire into a replacement call's UI.
    this.startEpoch += 1;
    this.sendMessage({ type: 'end' });
    // R2 voice N2: the socket closes below, so the server's flushed
    // final for the in-progress turn can no longer arrive — promote
    // the interim text first, so the visible chat keeps the partial
    // turn the server already saved.
    this.promoteInterims();
    this.closeSocket();
    this.cleanupAudio();
    this.clearFrameQueue();
    this.setState('idle');
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) this.callbacks.onLevel(0);
    this.sendMessage({ type: 'mute', muted });
  }

  // ---- internals ----------------------------------------------------------

  private setState(state: LiveCallState, detail?: string): void {
    this.state = state;
    this.callbacks.onState(state, detail);
  }

  private fail(message: string): void {
    this.setState('error');
    this.callbacks.onError(message, true);
  }

  /** One connect attempt: resolves true on the server's `ready`, false on
   * any close/error/timeout before it. The 20 s watchdog bounds the wait.
   * SERVER LOCK REMOVED (2026-12-05, user order): the socket never
   * carries a token and a 4401 close is never retried with one — the
   * server no longer sends 4401 and no token exists. Any pre-ready
   * failure (sleeping server, pool-full, no-keys, 4401) fails fast. */
  private connectOnce(): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const deadline = Date.now() + this.setupTimeoutMs;
      const attempt = (): void => {
        const url = buildLiveWsUrl(this.origin, '', this.conversationId);
        let socket: LiveSocket;
        try {
          socket = this.socketFactory(url);
        } catch {
          // R3 voice R3-3: a factory throw mid-connect would
          // otherwise leave pendingConnectSettle pointing at the
          // orphaned settle — clear it so the tracker
          // only ever names a live attempt's settle.
          this.pendingConnectSettle = null;
          resolve(false);
          return;
        }
        this.socket = socket;
        let settled = false;
        const settle = (ok: boolean): void => {
          if (settled) return;
          settled = true;
          if (this.pendingConnectSettle === settle) this.pendingConnectSettle = null;
          this.clearWatchdog();
          if (!ok) this.detachSocket(socket);
          resolve(ok);
        };
        // R3 voice R3-3: track the attempt's settle so closeSocket()
        // can resolve it when end() detaches the socket mid-connect.
        this.pendingConnectSettle = settle;
        // One watchdog budget for the attempt: the worst-case wait per
        // outer attempt is bounded by the deadline.
        this.watchdog = setTimeout(() => { settle(false); }, Math.max(1, deadline - Date.now()));
        socket.onopen = () => {
          // Audit A20 H34 (belt-and-braces): the conversation id rides the
          // URL, and is also sent as the first config message — the server
          // binds either to the caller's pairing.
          if (this.conversationId) {
            this.sendMessage({ type: 'config', conversationId: this.conversationId });
          }
          // R1 voice M1: a fresh socket (wake-retry re-connect) starts
          // unmuted server-side — re-apply the mute the user still holds,
          // so the server drops frames until the user unmutes.
          if (this.muted) {
            this.sendMessage({ type: 'mute', muted: true });
          }
        };
        socket.onmessage = (ev: MessageEvent) => {
          const raw: unknown = ev.data;
          const msg = parseLiveServerMessage(raw);
          if (!msg) return;
          if (msg.type === 'ready') {
            socket.onmessage = (liveEv: MessageEvent) => { this.onLiveMessage(liveEv); };
            socket.onclose = () => { this.onLiveClose(); };
            socket.onerror = () => { /* close follows; handled there */ };
            settle(true);
            return;
          }
          if (msg.type === 'status') {
            // R1 voice M2: the server's pre-ready status (e.g. the 20 s
            // failover retry notice) is surfaced like the post-ready path
            // — the user sees "waking up" instead of a static
            // "Connecting…" while the server retries.
            this.callbacks.onState(this.state, msg.message);
            return;
          }
          if (msg.type === 'error') {
            // Pass2 B08-H1 defence: config refusals from an older
            // server are non-fatal — the call proceeds on the
            // caller's own conversation; never burn wake retries.
            if (msg.code === 'forbidden-conversation' || msg.code === 'config-locked') return;
            // Server rejected the session before it opened. Non-retryable
            // conditions (pool-full, auth-required, identity/pool read error,
            // model-unavailable) fail fast instead of burning wake-retries.
            if (msg.code === 'pool-full') {
              this.poolFullMessage = msg.message || LIVE_POOL_FULL_MESSAGE;
            } else if (
              msg.code === 'auth-required' ||
              msg.code === 'identity-read-failed' ||
              msg.code === 'pool-read-failed' ||
              msg.code === 'model-unavailable' ||
              // Pass1 A08-05: coded non-retryable rejections fail fast
              // with the server's reason, no wake-retry burn.
              msg.code === 'free-tier-voice' ||
              msg.code === 'pairing-required' ||
              msg.code === 'pairing-revoked' ||
              msg.code === 'origin-forbidden' ||
              msg.code === 'upgrade-throttled' ||
              msg.code === 'voice-gate-unavailable' ||
              // Pass3 C08-M6: deterministic pre-ready failures fail
              // fast instead of burning wake retries.
              msg.code === 'no-keys' ||
              msg.code === 'setup-timeout'
            ) {
              this.authFailedMessage = msg.message || LIVE_CONNECT_FAILED_MESSAGE;
            } else if (msg.message) {
              this.lastPreReadyErrorMessage = msg.message;
              this.lastPreReadyErrorCode = msg.code ?? null;
            }
            this.closeSocket();
            settle(false);
            return;
          }
          // Audio/transcripts before `ready` are dropped.
        };
        socket.onerror = () => { settle(false); };
        socket.onclose = (ev: CloseEvent) => {
          // SERVER LOCK REMOVED (2026-12-05): a 4401 close is never
          // retried with a token — there is none. It fails fast with
          // the pairing message instead of burning the wake-retries.
          if (ev.code === LIVE_UNAUTHENTICATED_CLOSE_CODE) {
            // The server no longer sends 4401 (lock removed 2026-12-05);
            // if one ever arrives, fail fast with the pairing message
            // instead of burning the wake-retries on an auth failure
            // that cannot succeed.
            this.authFailedMessage = LIVE_AUTH_FAILED_MESSAGE;
          }
          settle(false);
        };
      };
      attempt();
    });
  }

  private onLiveMessage(ev: MessageEvent): void {
    const raw: unknown = ev.data;
    const msg = parseLiveServerMessage(raw);
    if (!msg) return;
    if (msg.type === 'transcript') {
      // R2 voice N2: remember the last non-final text per side — it is
      // the in-progress turn, promoted to a final turn by
      // promoteInterims() if the call ends or the socket dies before
      // the server's final arrives. A final clears its side.
      if (msg.role === 'user') {
        this.lastInterimUser = msg.final ? '' : msg.text;
        this.callbacks.onUserTranscript(msg.text, msg.final, msg.turnId);
      } else {
        this.lastInterimAssistant = msg.final ? '' : msg.text;
        this.callbacks.onAssistantTranscript(msg.text, msg.final, msg.turnId);
      }
      return;
    }
    if (msg.type === 'audio') {
      // Pass3 C08-L5: suppression is time-bound — quiet speech that
      // never triggers interrupted/turn-complete must not drop the
      // rest of the reply.
      if (this.suppressModelAudio && Date.now() > this.suppressModelAudioUntilMs) {
        this.suppressModelAudio = false;
      }
      if (this.suppressModelAudio) return;
      const pcm = decodePcm16Base64(msg.data);
      if (!pcm) return;
      // Gemini Live audio is 24 kHz unless the proxy says otherwise.
      // playAudio throws when the browser has no AudioContext — guard
      // it so one bad frame cannot throw out of the socket's onmessage
      // handler as an uncaught exception.
      try {
        this.audioImpl?.playAudio(pcm, msg.sampleRate ?? 24000);
      } catch (err) {
        console.warn('[liveCall] incoming audio playback failed:', err);
      }
      return;
    }
    if (msg.type === 'speaking') {
      if (!msg.speaking) this.suppressModelAudio = false;
      if (this.state === 'listening' || this.state === 'speaking') {
        this.setState(msg.speaking ? 'speaking' : 'listening');
      }
      return;
    }
    if (msg.type === 'interrupted') {
      this.suppressModelAudio = false;
      // Server-side barge-in (audit A20 C3): the model was cut off — stop
      // playback now instead of letting queued audio play over the user.
      this.audioImpl?.stopPlayback();
      if (this.state === 'speaking' || this.state === 'listening') {
        this.setState('listening');
      }
      return;
    }
    if (msg.type === 'turn-complete') {
      this.suppressModelAudio = false;
      if (this.state === 'speaking') this.setState('listening');
      return;
    }
    if (msg.type === 'status') {
      // Server notice (e.g. wake-retry) — surface it as state detail
      // without changing the state.
      this.callbacks.onState(this.state, msg.message);
      return;
    }
    if (msg.type === 'live_browser') {
      // Live-call execution (2026-12-03): a voice turn opened a live
      // browser tab — same handling as a typed turn's live_browser event.
      this.callbacks.onLiveBrowser?.({
        sessionId: msg.sessionId,
        ...(msg.url !== undefined ? { url: msg.url } : {}),
        ...(msg.createdOnSecondary === true ? { createdOnSecondary: true } : {}),
      });
      return;
    }
    if (msg.type === 'preview_ready') {
      // Live-call execution (2026-12-03): a voice turn built a preview —
      // same handling as a typed turn's preview_ready event.
      this.callbacks.onPreviewReady?.(msg.url, msg.html, msg.sessionId);
      return;
    }
    if (msg.type === 'ended') {
      const message = msg.reason ? `The live call ended (${msg.reason}).` : LIVE_ENDED_MESSAGE;
      this.end();
      this.fail(message);
      return;
    }
    if (msg.type === 'error') {
      if (msg.code === 'forbidden-conversation' || msg.code === 'config-locked') return;
      const message = msg.message || LIVE_ENDED_MESSAGE;
      this.end();
      this.fail(message);
    }
  }

  private onLiveClose(): void {
    if (this.ended) return;
    // R2 voice N2: the server closed mid-call — the in-progress turn's
    // interim text is all the client will ever see of it (the server's
    // flushed final is dropped on the dead socket). Promote it to a
    // final turn before failing, so the visible chat keeps the partial
    // turn the server already saved — then end locally and fall back
    // to push-to-talk.
    this.promoteInterims();
    this.closeSocket();
    this.cleanupAudio();
    // R2-P3-S27-L6: a server-closed call left up to ~100ms of mic
    // audio queued, merged into the next call's first frame.
    this.clearFrameQueue();
    this.fail(LIVE_ENDED_MESSAGE);
  }

  /** R2 voice N2: promote the last interim text per side to a final
   * turn (no turnId — the server's id for the in-progress turn is
   * unknown client-side), then clear, so a second call can never
   * re-promote the same words. Safe against double-append: after this
   * runs the socket is closed (end()) or already dead (onLiveClose),
   * so the server's flushed final for the same turn can no longer
   * arrive; and a final that DID arrive already cleared the interim
   * above. Empty sides are skipped, so a quiet call promotes nothing. */
  private promoteInterims(): void {
    const user = this.lastInterimUser.trim();
    const assistant = this.lastInterimAssistant.trim();
    this.lastInterimUser = '';
    this.lastInterimAssistant = '';
    if (user) this.callbacks.onUserTranscript(user, true);
    if (assistant) this.callbacks.onAssistantTranscript(assistant, true);
  }

  private clearFrameQueue(): void {
    this.frameQueue = [];
    this.frameQueued = 0;
  }

  private onMicFrame(pcm: Int16Array): void {
    if (this.ended || this.muted) return;
    if (this.state !== 'listening' && this.state !== 'speaking') return;
    this.frameQueue.push(pcm);
    this.frameQueued += pcm.length;
    while (this.frameQueued >= LIVE_FRAME_SAMPLES) {
      const merged = mergeFrames(this.frameQueue, this.frameQueued);
      const frame = merged.subarray(0, LIVE_FRAME_SAMPLES);
      const rest = merged.subarray(LIVE_FRAME_SAMPLES);
      this.frameQueue = rest.length > 0 ? [rest.slice()] : [];
      this.frameQueued = rest.length;
      this.sendMessage({ type: 'audio', data: encodePcm16Base64(frame) });
    }
  }

  private onMicLevel(level: number): void {
    if (this.muted) {
      this.callbacks.onLevel(0);
      return;
    }
    // Barge-in: user speech while the model speaks mutes model playback
    // locally (the server also barges in on its side).
    if (this.state === 'speaking' && level >= LIVE_BARGE_IN_LEVEL) {
      this.suppressModelAudio = true;
      this.suppressModelAudioUntilMs = Date.now() + 3_000;
      this.audioImpl?.stopPlayback();
      this.setState('listening');
    }
    this.callbacks.onLevel(level);
  }

  private sendMessage(msg: LiveClientMessage): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    // Pass1 A08-11: drop mic frames behind a stalled socket instead
    // of queueing them unboundedly; control messages always go.
    if (msg.type === 'audio' && (socket.bufferedAmount ?? 0) > 256 * 1024) return;
    try {
      socket.send(JSON.stringify(msg));
    } catch { /* socket closing — the close path handles it */ }
  }

  private closeSocket(): void {
    const socket = this.socket;
    this.socket = null;
    this.clearWatchdog();
    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try { socket.close(); } catch { /* already closed */ }
    }
    // R3 voice R3-3: a connectOnce attempt may still be awaiting its
    // socket — every handler that could settle it was just detached,
    // so settle it here with false, or start() would await it
    // forever. Settle AFTER detaching, so the settle's own
    // detachSocket(socket) cannot re-enter the handlers above; a
    // settle that already ran is a no-op via its settled guard.
    const pendingSettle = this.pendingConnectSettle;
    this.pendingConnectSettle = null;
    pendingSettle?.(false);
  }

  private detachSocket(socket: LiveSocket): void {
    if (this.socket === socket) this.socket = null;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    try { socket.close(); } catch { /* already closed */ }
  }

  private clearWatchdog(): void {
    if (this.watchdog !== null) {
      clearTimeout(this.watchdog);
      this.watchdog = null;
    }
  }

  /** Stop mic/playback only when `epoch` still owns audioImpl
   * (R2-P2-S27-M1) — a stale start() run must never silence the
   * replacement call that took the audio over. */
  private cleanupOwnAudio(epoch: number): void {
    if (this.audioOwnerEpoch === epoch) this.cleanupAudio();
  }

  private cleanupAudio(): void {
    this.audioImpl?.stopMic();
    this.audioImpl?.stopPlayback();
  }
}

function mergeFrames(frames: Int16Array[], total: number): Int16Array {
  const out = new Int16Array(total);
  let at = 0;
  for (const f of frames) {
    out.set(f, at);
    at += f.length;
  }
  return out;
}
