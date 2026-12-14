// Live-call client tests (Slice 3) — no mic, no network, no server.
//
// Run: npx tsx src/lib/__tests__/test-live-call.ts
// Exit 0 on pass, non-zero on failure.
//
// Pins src/lib/liveCall.ts + the PCM helpers in src/lib/voiceAudio.ts
// against a fake WebSocket and a fake mic/playback backend:
//   - WS message parsing (valid / malformed / key-free payloads) in the
//     ONE server contract (audit A20 C3): transcript/speaking/
//     interrupted/turn-complete/status/ended/error — the old
//     user_transcript/assistant_transcript dialect is rejected
//   - WS URL shape (wss on https, NO token is ever passed — lock
//     removed 2026-12-05, audit A20 H34; conversationId threaded for
//     the open chat)
//   - PCM base64 round-trip, 48k -> 16k downsample, 8k -> 16k upsample,
//     RMS level; bad sample rates are dropped (audit A20 L87/L89)
//   - Ready flow: transcripts, model audio, speaking state, mute, End
//   - Barge-in: server `interrupted` stops playback; local mic level
//     while speaking stops playback too
//   - Wake-retry: failed connects retry 3x with the 5s/15s/30s gaps,
//     then fall back to push-to-talk; the mic is stopped through the
//     waits and restarted per attempt (audit A20 L91)
//   - Pool-full (audit A20 M78): a pre-ready pool-full error fails fast
//     with the server's message — one attempt, no wake-retry
//   - 20 s setup watchdog: a socket that never says `ready` fails the
//     attempt instead of hanging
//   - Mic denied/unavailable fails fast with a plain message, no WS attempt

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LiveCallClient,
  buildLiveWsUrl,
  parseLiveServerMessage,
  LIVE_CONNECT_FAILED_MESSAGE,
  LIVE_ENDED_MESSAGE,
  LIVE_MIC_DENIED_MESSAGE,
  LIVE_MIC_UNAVAILABLE_MESSAGE,
  LIVE_POOL_FULL_MESSAGE,
  LIVE_AUTH_FAILED_MESSAGE,
  LIVE_UNAUTHENTICATED_CLOSE_CODE,
  type LiveCallAudio,
  type LiveCallState,
  type LiveSocket,
} from '../liveCall.ts';
import {
  computeRmsLevel,
  decodePcm16Base64,
  downsampleTo16k,
  encodePcm16Base64,
} from '../voiceAudio.ts';
import { splitSpeechChunks, sanitizeForSpeech, speakReply, stopSpeaking, TTS_SPEAK_CHUNK_CHARS } from '../../components/voiceTtsPlayer.ts';

const failures: string[] = [];
let checks = 0;

function check(name: string, fn: () => void): void {
  checks += 1;
  try {
    fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

// ---- Fakes ---------------------------------------------------------------

class FakeSocket implements LiveSocket {
  readyState = 0;
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  sent: string[] = [];
  closed = false;

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    const handler = this.onclose;
    if (handler) {
      handler(typeof CloseEvent !== 'undefined' ? new CloseEvent('close') : ({ code: 1000 } as unknown as CloseEvent));
    }
  }

  emitOpen(): void {
    this.readyState = 1;
    const handler = this.onopen;
    if (handler) handler(new Event('open'));
  }

  emitMessage(value: unknown): void {
    const data = typeof value === 'string' ? value : JSON.stringify(value);
    const handler = this.onmessage;
    if (handler) handler({ data } as unknown as MessageEvent);
  }

  emitError(): void {
    const handler = this.onerror;
    if (handler) handler(new Event('error'));
  }

  emitClose(): void {
    this.readyState = 3;
    const handler = this.onclose;
    if (handler) {
      handler(typeof CloseEvent !== 'undefined' ? new CloseEvent('close') : ({ code: 1000 } as unknown as CloseEvent));
    }
  }

  /** Close with an explicit code (e.g. 4401 unauthenticated, 1006
   * abnormal) — the client only reads ev.code, so a plain object
   * carrying it is a faithful stand-in for the browser's CloseEvent. */
  emitCloseCode(code: number): void {
    this.readyState = 3;
    const handler = this.onclose;
    if (handler) handler({ code } as unknown as CloseEvent);
  }
}

class FakeAudio implements LiveCallAudio {
  micStarted = false;
  micStarts = 0;
  micStopped = false;
  micStopCalls = 0;
  playbackStopped = false;
  playbackStopCalls = 0;
  played: Array<{ pcm: Int16Array; sampleRate: number }> = [];
  failMicWith: Error | null = null;
  private onFrame: ((pcm: Int16Array) => void) | null = null;
  private onLevel: ((level: number) => void) | null = null;

  startMic(
    onFrame: (pcm: Int16Array) => void,
    onLevel: (level: number) => void,
  ): Promise<void> {
    if (this.failMicWith) return Promise.reject(this.failMicWith);
    this.micStarted = true;
    this.micStarts += 1;
    this.onFrame = onFrame;
    this.onLevel = onLevel;
    return Promise.resolve();
  }

  stopMic(): void {
    this.micStopped = true;
    this.micStopCalls += 1;
  }

  playAudio(pcm: Int16Array, sampleRate: number): void {
    this.played.push({ pcm, sampleRate });
  }

  stopPlayback(): void {
    this.playbackStopped = true;
    this.playbackStopCalls += 1;
  }

  driveFrame(pcm: Int16Array): void {
    const fn = this.onFrame;
    if (fn) fn(pcm);
  }

  driveLevel(level: number): void {
    const fn = this.onLevel;
    if (fn) fn(level);
  }
}

interface Callbacks {
  states: LiveCallState[];
  /** onState calls with their detail string (R1 voice M2 pins the
   * pre-ready status detail here). */
  details: Array<{ state: LiveCallState; detail?: string }>;
  userTurns: string[];
  assistantTurns: string[];
  levels: number[];
  errors: Array<{ message: string; fallback: boolean }>;
}

function makeCallbacks(): { cb: Callbacks; handlers: {
  onState: (s: LiveCallState, detail?: string) => void;
  onUserTranscript: (t: string, f: boolean) => void;
  onAssistantTranscript: (t: string, f: boolean) => void;
  onLevel: (l: number) => void;
  onError: (m: string, f: boolean) => void;
} } {
  const cb: Callbacks = { states: [], details: [], userTurns: [], assistantTurns: [], levels: [], errors: [] };
  return {
    cb,
    handlers: {
      onState: (s: LiveCallState, detail?: string) => { cb.states.push(s); cb.details.push({ state: s, detail }); },
      onUserTranscript: (t: string, f: boolean) => { if (f) cb.userTurns.push(t); },
      onAssistantTranscript: (t: string, f: boolean) => { if (f) cb.assistantTurns.push(t); },
      onLevel: (l: number) => { cb.levels.push(l); },
      onError: (m: string, f: boolean) => { cb.errors.push({ message: m, fallback: f }); },
    },
  };
}

/** Factory that auto-opens every fake socket on the next microtask. */
function autoOpenFactory(fakes: FakeSocket[]): (url: string) => WebSocket {
  return (): WebSocket => {
    const fake = new FakeSocket();
    fakes.push(fake);
    queueMicrotask(() => { fake.emitOpen(); });
    return fake as unknown as WebSocket;
  };
}

async function main(): Promise<void> {
  // 1. Message parsing — the ONE server contract (audit A20 C3).
  check('parse ready', () => {
    assert.deepStrictEqual(parseLiveServerMessage('{"type":"ready"}'), { type: 'ready' });
  });
  check('parse user transcript with turnId', () => {
    assert.deepStrictEqual(
      parseLiveServerMessage({ type: 'transcript', role: 'user', text: 'হ্যালো', final: true, turnId: 'live-s-user-abc' }),
      { type: 'transcript', role: 'user', text: 'হ্যালো', final: true, turnId: 'live-s-user-abc' },
    );
  });
  check('parse model transcript without turnId', () => {
    assert.deepStrictEqual(
      parseLiveServerMessage({ type: 'transcript', role: 'model', text: 'বলুন', final: false }),
      { type: 'transcript', role: 'model', text: 'বলুন', final: false },
    );
  });
  check('parse audio defaults sampleRate absent', () => {
    assert.deepStrictEqual(parseLiveServerMessage({ type: 'audio', data: 'AAAA' }), { type: 'audio', data: 'AAAA' });
  });
  check('parse audio keeps sampleRate', () => {
    assert.deepStrictEqual(
      parseLiveServerMessage({ type: 'audio', data: 'AAAA', sampleRate: 16000 }),
      { type: 'audio', data: 'AAAA', sampleRate: 16000 },
    );
  });
  check('parse audio drops out-of-range sample rates (L87)', () => {
    assert.strictEqual(parseLiveServerMessage({ type: 'audio', data: 'AAAA', sampleRate: 100 }), null);
    assert.strictEqual(parseLiveServerMessage({ type: 'audio', data: 'AAAA', sampleRate: 96000 }), null);
    assert.notStrictEqual(parseLiveServerMessage({ type: 'audio', data: 'AAAA', sampleRate: 8000 }), null);
    assert.notStrictEqual(parseLiveServerMessage({ type: 'audio', data: 'AAAA', sampleRate: 48000 }), null);
  });
  check('parse speaking + interrupted + turn-complete + status + ended', () => {
    assert.deepStrictEqual(parseLiveServerMessage({ type: 'speaking', speaking: true }), { type: 'speaking', speaking: true });
    assert.deepStrictEqual(parseLiveServerMessage({ type: 'interrupted' }), { type: 'interrupted' });
    assert.deepStrictEqual(parseLiveServerMessage({ type: 'turn-complete' }), { type: 'turn-complete' });
    assert.deepStrictEqual(
      parseLiveServerMessage({ type: 'status', message: 'Live is waking up — retrying…' }),
      { type: 'status', message: 'Live is waking up — retrying…' },
    );
    assert.deepStrictEqual(parseLiveServerMessage({ type: 'ended', reason: 'client-ended' }), { type: 'ended', reason: 'client-ended' });
    assert.deepStrictEqual(parseLiveServerMessage({ type: 'ended' }), { type: 'ended' });
  });
  check('parse error keeps code', () => {
    assert.deepStrictEqual(
      parseLiveServerMessage({ type: 'error', code: 'pool-full', message: 'busy', fallback: 'push-to-talk' }),
      { type: 'error', code: 'pool-full', message: 'busy', fallback: 'push-to-talk' },
    );
    assert.deepStrictEqual(
      parseLiveServerMessage({ type: 'error', message: 'busy', fallback: 'push-to-talk' }),
      { type: 'error', message: 'busy', fallback: 'push-to-talk' },
    );
  });
  check('parse live_browser + preview_ready (voice-task execution, 2026-12-03)', () => {
    assert.deepStrictEqual(
      parseLiveServerMessage({ type: 'live_browser', sessionId: 'tab-1', url: 'https://ai.studio/apps', createdOnSecondary: true }),
      { type: 'live_browser', sessionId: 'tab-1', url: 'https://ai.studio/apps', createdOnSecondary: true },
    );
    assert.deepStrictEqual(
      parseLiveServerMessage({ type: 'live_browser', sessionId: 'tab-1' }),
      { type: 'live_browser', sessionId: 'tab-1' },
    );
    assert.deepStrictEqual(
      parseLiveServerMessage({ type: 'preview_ready', url: '/projects/chat-1/index.html', html: '<html/>', sessionId: 'chat-1' }),
      { type: 'preview_ready', url: '/projects/chat-1/index.html', html: '<html/>', sessionId: 'chat-1' },
    );
    assert.deepStrictEqual(
      parseLiveServerMessage({ type: 'preview_ready', url: '/projects/chat-1/index.html' }),
      { type: 'preview_ready', url: '/projects/chat-1/index.html' },
    );
    assert.strictEqual(parseLiveServerMessage({ type: 'live_browser' }), null);
    assert.strictEqual(parseLiveServerMessage({ type: 'preview_ready' }), null);
  });
  check('parse rejects the old client dialect (C3 — one contract)', () => {
    assert.strictEqual(parseLiveServerMessage({ type: 'user_transcript', text: 'x', final: true }), null);
    assert.strictEqual(parseLiveServerMessage({ type: 'assistant_transcript', text: 'x', final: true }), null);
  });
  check('parse rejects malformed frames', () => {
    assert.strictEqual(parseLiveServerMessage('not json'), null);
    assert.strictEqual(parseLiveServerMessage('{}'), null);
    assert.strictEqual(parseLiveServerMessage({ type: 'audio' }), null);
    assert.strictEqual(parseLiveServerMessage({ type: 'transcript', text: 'x' }), null);
    assert.strictEqual(parseLiveServerMessage({ type: 'transcript', role: 'other', text: 'x', final: true }), null);
    assert.strictEqual(parseLiveServerMessage({ type: 'nope' }), null);
    assert.strictEqual(parseLiveServerMessage(null), null);
  });
  check('parsed messages carry no key/token field', () => {
    const msg = parseLiveServerMessage({ type: 'ready', key: 'sk-secret', token: 'abc' });
    assert.ok(msg !== null && !('key' in msg) && !('token' in msg));
  });

  // 2. WS URL shape. L1 (audit slice 29): §2 used to pin
  // token-appending as if it were live behaviour, while §11 pins the
  // opposite (no token is ever passed) — the two read as one file
  // disagreeing with itself. The truth, per liveCall.ts: the token
  // parameter stays only so the signature is unchanged, and the ONE
  // production caller (connectOnce) always passes ''. The helper
  // assertions below therefore pin the legacy parameter's URL
  // building only; the check after them pins the production
  // invariant — a single call site, always ''.
  check('ws url is wss on https, plain path, no token when none stored', () => {
    const url = buildLiveWsUrl('https://example.onrender.com', '');
    assert.strictEqual(url, 'wss://example.onrender.com/api/voice/live');
  });
  check('ws url is ws on http and appends token once (legacy parameter only)', () => {
    const url = buildLiveWsUrl('http://localhost:3000', 'tok123');
    assert.strictEqual(url, 'ws://localhost:3000/api/voice/live?token=tok123');
  });
  check('ws url threads the conversationId (H34)', () => {
    const url = buildLiveWsUrl('https://example.onrender.com', 'tok123', 'chat-42');
    assert.strictEqual(url, 'wss://example.onrender.com/api/voice/live?token=tok123&conversationId=chat-42');
  });
  check('the only production caller of buildLiveWsUrl passes no token (lock removed)', () => {
    const src = fs.readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'liveCall.ts'),
      'utf8',
    );
    const callSites = [...src.matchAll(/buildLiveWsUrl\(/g)];
    assert.strictEqual(callSites.length, 2, `expected 2 buildLiveWsUrl mentions (definition + one caller), got ${String(callSites.length)}`);
    assert.ok(src.includes("buildLiveWsUrl(this.origin, '', this.conversationId)"), 'the single caller must pass an empty token');
    assert.ok(!src.includes('getServerToken'), 'liveCall.ts must not read a stored server token anymore');
  });

  // 3. PCM helpers.
  check('base64 round-trip', () => {
    const pcm = new Int16Array([0, 1, -1, 32767, -32768, 12345, -12345]);
    const decoded = decodePcm16Base64(encodePcm16Base64(pcm));
    assert.ok(decoded !== null);
    assert.deepStrictEqual(Array.from(decoded), Array.from(pcm));
  });
  check('base64 rejects malformed input', () => {
    assert.strictEqual(decodePcm16Base64('!!!'), null);
    assert.strictEqual(decodePcm16Base64(''), null);
    assert.strictEqual(decodePcm16Base64('AAA'), null);
  });
  check('downsample 48k -> 16k', () => {
    const input = new Float32Array(4800).fill(0.5);
    const out = downsampleTo16k(input, 48000);
    assert.strictEqual(out.length, 1600);
    assert.ok(out[0] > 16000 && out[0] <= 16384);
  });
  check('downsample passes 16k through', () => {
    const input = new Float32Array([0.25, -0.25, 0]);
    const out = downsampleTo16k(input, 16000);
    assert.strictEqual(out.length, 3);
    assert.strictEqual(out[0], 8191);
  });
  check('downsample upsamples 8k to 16k (L89 — no longer mislabelled)', () => {
    const input = new Float32Array(800).fill(0.5);
    const out = downsampleTo16k(input, 8000);
    assert.strictEqual(out.length, 1600);
    assert.ok(out[0] > 16000 && out[0] <= 16384);
  });
  check('rms level', () => {
    assert.strictEqual(computeRmsLevel(new Float32Array(100)), 0);
    assert.strictEqual(computeRmsLevel(new Float32Array([0.25, -0.25])), 0.5);
    assert.strictEqual(computeRmsLevel(new Float32Array([1, -1])), 1);
  });

  // 4. Ready flow: transcripts, audio, speaking, mute, End — all in the
  //    server contract (audit A20 C3).
  {
    const fakes: FakeSocket[] = [];
    const audio = new FakeAudio();
    const { cb, handlers } = makeCallbacks();
    const client = new LiveCallClient(handlers, {
      audio,
      socketFactory: autoOpenFactory(fakes),
      origin: 'https://example.onrender.com',
      conversationId: 'chat-42',
      sleep: () => Promise.resolve(),
    });
    const started = client.start();
    await sleep(10);
    const socket = fakes[0];
    check('mic starts before connect', () => { assert.strictEqual(audio.micStarted, true); });
    check('conversationId rides the WS URL (H34)', () => {
      // The factory does not record the URL; the URL is asserted in §2.
      // Here the first config message must carry the same id.
      const config = socket.sent.map((s) => JSON.parse(s) as { type?: string; conversationId?: string })
        .find((m) => m.type === 'config');
      assert.strictEqual(config?.conversationId, 'chat-42');
    });
    check('no audio sent before ready', () => {
      const audioFrames = socket.sent.filter((s) => (JSON.parse(s) as { type?: string }).type === 'audio');
      assert.strictEqual(audioFrames.length, 0);
    });
    socket.emitMessage({ type: 'ready' });
    assert.strictEqual(await started, true);
    check('ready -> listening', () => { assert.strictEqual(client.currentState, 'listening'); });

    socket.emitMessage({ type: 'transcript', role: 'user', text: 'একটা ওয়েবসাইট বানাও', final: true, turnId: 'live-s-user-1' });
    socket.emitMessage({ type: 'transcript', role: 'model', text: 'বানাচ্ছি', final: false });
    socket.emitMessage({ type: 'transcript', role: 'model', text: 'বানাচ্ছি', final: true, turnId: 'live-s-model-1' });
    check('final transcripts become turns, interim does not', () => {
      assert.deepStrictEqual(cb.userTurns, ['একটা ওয়েবসাইট বানাও']);
      assert.deepStrictEqual(cb.assistantTurns, ['বানাচ্ছি']);
    });

    const pcm = new Int16Array([100, -100, 200]);
    socket.emitMessage({ type: 'audio', data: encodePcm16Base64(pcm) });
    check('model audio plays at 24k by default', () => {
      assert.strictEqual(audio.played.length, 1);
      assert.strictEqual(audio.played[0]?.sampleRate, 24000);
      assert.deepStrictEqual(Array.from(audio.played[0]?.pcm ?? []), [100, -100, 200]);
    });

    socket.emitMessage({ type: 'speaking', speaking: true });
    check('speaking true -> speaking state', () => { assert.strictEqual(client.currentState, 'speaking'); });
    audio.driveLevel(0.5);
    check('barge-in stops playback and returns to listening', () => {
      assert.strictEqual(audio.playbackStopped, true);
      assert.strictEqual(client.currentState, 'listening');
    });

    // Server-side barge-in (audit A20 C3): `interrupted` stops playback
    // even without a mic level — the message used to be dropped.
    audio.playbackStopped = false;
    socket.emitMessage({ type: 'speaking', speaking: true });
    assert.strictEqual(client.currentState, 'speaking');
    socket.emitMessage({ type: 'interrupted' });
    check('server interrupted stops playback and returns to listening', () => {
      assert.strictEqual(audio.playbackStopped, true);
      assert.strictEqual(client.currentState, 'listening');
    });

    socket.emitMessage({ type: 'turn-complete' });
    check('turn-complete leaves the client listening', () => {
      assert.strictEqual(client.currentState, 'listening');
    });

    client.setMuted(true);
    check('mute sends mute frame', () => {
      const last = socket.sent[socket.sent.length - 1] ?? '';
      assert.deepStrictEqual(JSON.parse(last) as unknown, { type: 'mute', muted: true });
    });
    const sentBefore = socket.sent.length;
    audio.driveFrame(new Int16Array(1600));
    check('no audio frames while muted', () => { assert.strictEqual(socket.sent.length, sentBefore); });

    client.setMuted(false);
    audio.driveFrame(new Int16Array(800).fill(7));
    audio.driveFrame(new Int16Array(800).fill(7));
    check('frames batch to 100ms (1600 samples) before sending', () => {
      const audioFrames = socket.sent.filter((s) => (JSON.parse(s) as { type?: string }).type === 'audio');
      assert.strictEqual(audioFrames.length, 1);
      const data = (JSON.parse(audioFrames[0] ?? '') as { data?: string }).data ?? '';
      const decoded = decodePcm16Base64(data);
      assert.ok(decoded !== null && decoded.length === 1600);
    });
    check('client payloads carry no key/token', () => {
      for (const s of socket.sent) {
        assert.ok(!s.includes('key') && !s.includes('token'));
      }
    });

    client.end();
    check('end closes socket, stops mic + playback, back to idle', () => {
      assert.strictEqual(socket.closed, true);
      assert.strictEqual(audio.micStopped, true);
      assert.strictEqual(audio.playbackStopped, true);
      assert.strictEqual(client.currentState, 'idle');
    });
    check('end is idempotent', () => { client.end(); });
  }

  // 5. Wake-retry: sockets that error immediately -> 3 attempts, 5s/15s gaps.
  {
    const fakes: FakeSocket[] = [];
    const audio = new FakeAudio();
    const { cb, handlers } = makeCallbacks();
    const delays: number[] = [];
    const client = new LiveCallClient(handlers, {
      audio,
      socketFactory: (): WebSocket => {
        const fake = new FakeSocket();
        fakes.push(fake);
        queueMicrotask(() => { fake.emitOpen(); fake.emitError(); });
        return fake as unknown as WebSocket;
      },
      origin: 'https://example.onrender.com',
      maxAttempts: 3,
      wakeDelaysMs: [5000, 15000],
      sleep: (ms: number) => { delays.push(ms); return Promise.resolve(); },
    });
    assert.strictEqual(await client.start(), false);
    check('wake-retry tries 3 times', () => { assert.strictEqual(fakes.length, 3); });
    check('wake-retry waits 5s then 15s', () => { assert.deepStrictEqual(delays, [5000, 15000]); });
    check('wake-retry visits waking state', () => { assert.ok(cb.states.includes('waking')); });
    check('wake-retry ends in error with fallback', () => {
      assert.strictEqual(client.currentState, 'error');
      assert.strictEqual(cb.errors.length, 1);
      assert.strictEqual(cb.errors[0]?.message, LIVE_CONNECT_FAILED_MESSAGE);
      assert.strictEqual(cb.errors[0]?.fallback, true);
    });
    check('wake-retry stops the mic', () => { assert.strictEqual(audio.micStopped, true); });
    check('wake-retry restarts the mic per attempt (L91 — not hot through waits)', () => {
      assert.strictEqual(audio.micStarts, 3);
    });
  }

  // 5a. R2-P1-S18-M3: end() during a wake-retry sleep must not let the
  //     stale start() loop report 'idle' afterwards. The old loop's
  //     post-sleep setState('idle') fired into the UI after the user
  //     had already started a NEW call, vanishing the call bar while
  //     the new call was live (and one more mic tap then created a
  //     third concurrent client). The stale loop must emit nothing
  //     after end(): exactly one 'idle' (from end() itself), no error.
  {
    const fakes: FakeSocket[] = [];
    const audio = new FakeAudio();
    const { cb, handlers } = makeCallbacks();
    let releaseSleep: () => void = () => undefined;
    const sleepGate = new Promise<void>((resolve) => { releaseSleep = resolve; });
    let sleepEntered = false;
    const client = new LiveCallClient(handlers, {
      audio,
      socketFactory: (): WebSocket => {
        const fake = new FakeSocket();
        fakes.push(fake);
        queueMicrotask(() => { fake.emitOpen(); fake.emitError(); });
        return fake as unknown as WebSocket;
      },
      origin: 'https://example.onrender.com',
      maxAttempts: 3,
      wakeDelaysMs: [5000, 15000],
      sleep: () => { sleepEntered = true; return sleepGate; },
    });
    const started = client.start();
    for (let i = 0; i < 100 && !sleepEntered; i += 1) await sleep(10);
    assert.ok(sleepEntered, 'wake-retry sleep entered');
    const statesBeforeEnd = cb.states.length;
    client.end();
    assert.strictEqual(cb.states.length, statesBeforeEnd + 1, 'end() itself emits one state');
    assert.strictEqual(cb.states[cb.states.length - 1], 'idle');
    const idleCountAfterEnd = cb.states.filter((s) => s === 'idle').length;
    // The stale start() loop's sleep now resolves — after end().
    releaseSleep();
    assert.strictEqual(await started, false);
    await sleep(10);
    check('stale start() after end() during wake-retry emits no further state (S18 M3)', () => {
      assert.strictEqual(cb.states.length, statesBeforeEnd + 1, 'only end() itself emits a state after the wait');
      assert.strictEqual(cb.states[cb.states.length - 1], 'idle');
    });
    check('stale start() emits idle exactly once, from end() (S18 M3)', () => {
      assert.strictEqual(cb.states.filter((s) => s === 'idle').length, idleCountAfterEnd);
    });
    check('stale start() reports no error after end() (S18 M3)', () => {
      assert.strictEqual(cb.errors.length, 0);
    });
  }


  // 5a2. R2-P2-S27-M1: the S18-M3 stale-run cleanup must not stop the
  //      REPLACEMENT call's mic/playback. Call A sleeps in wake-retry,
  //      the user ends A and starts B (B connects and listens), then
  //      A's sleep resolves — its cleanup used to stop B's audio while
  //      B's UI still showed listening.
  {
    const fakes: FakeSocket[] = [];
    const audio = new FakeAudio();
    const { cb, handlers } = makeCallbacks();
    let releaseSleep: () => void = () => undefined;
    const sleepGate = new Promise<void>((resolve) => { releaseSleep = resolve; });
    let sleepEntered = false;
    let socketCount = 0;
    const client = new LiveCallClient(handlers, {
      audio,
      socketFactory: (): WebSocket => {
        const fake = new FakeSocket();
        fakes.push(fake);
        socketCount += 1;
        if (socketCount === 1) {
          queueMicrotask(() => { fake.emitOpen(); fake.emitError(); });
        }
        return fake as unknown as WebSocket;
      },
      origin: 'https://example.onrender.com',
      maxAttempts: 3,
      wakeDelaysMs: [5000, 15000],
      sleep: () => { sleepEntered = true; return sleepGate; },
    });
    const startedA = client.start();
    for (let i = 0; i < 100 && !sleepEntered; i += 1) await sleep(10);
    assert.ok(sleepEntered, 'call A wake-retry sleep entered');
    client.end();
    const startedB = client.start();
    for (let i = 0; i < 100 && fakes.length < 2; i += 1) await sleep(10);
    assert.strictEqual(fakes.length, 2, 'call B opened its socket');
    fakes[1].emitOpen();
    fakes[1].emitMessage({ type: 'ready' });
    assert.strictEqual(await startedB, true, 'call B connected');
    assert.strictEqual(client.currentState, 'listening');
    const micStopsBefore = audio.micStopCalls;
    const playbackStopsBefore = audio.playbackStopCalls;
    const statesBefore = cb.states.length;
    releaseSleep();
    assert.strictEqual(await startedA, false);
    await sleep(10);
    check('stale call A cleanup does not stop replacement call B mic (S27 M1)', () => {
      assert.strictEqual(audio.micStopCalls, micStopsBefore);
      assert.strictEqual(audio.playbackStopCalls, playbackStopsBefore);
    });
    check('replacement call B stays listening after stale A resolves (S27 M1)', () => {
      assert.strictEqual(client.currentState, 'listening');
      assert.strictEqual(cb.states.length, statesBefore);
      assert.strictEqual(cb.errors.length, 0);
    });
    client.end();
  }

  // 5b. Pool-full (audit A20 M78): a pre-ready pool-full error fails fast
  //     with the server's message — one attempt, no wake-retry sleeps.
  {
    const fakes: FakeSocket[] = [];
    const audio = new FakeAudio();
    const { cb, handlers } = makeCallbacks();
    const delays: number[] = [];
    const client = new LiveCallClient(handlers, {
      audio,
      socketFactory: (): WebSocket => {
        const fake = new FakeSocket();
        fakes.push(fake);
        queueMicrotask(() => {
          fake.emitOpen();
          fake.emitMessage({
            type: 'error',
            code: 'pool-full',
            message: LIVE_POOL_FULL_MESSAGE,
            fallback: 'push-to-talk',
          });
        });
        return fake as unknown as WebSocket;
      },
      origin: 'https://example.onrender.com',
      maxAttempts: 3,
      wakeDelaysMs: [5000, 15000],
      sleep: (ms: number) => { delays.push(ms); return Promise.resolve(); },
    });
    assert.strictEqual(await client.start(), false);
    check('pool-full tries only once', () => { assert.strictEqual(fakes.length, 1); });
    check('pool-full never sleeps a wake-retry delay', () => { assert.deepStrictEqual(delays, []); });
    check('pool-full fails fast with the server message', () => {
      assert.strictEqual(client.currentState, 'error');
      assert.strictEqual(cb.errors.length, 1);
      assert.strictEqual(cb.errors[0]?.message, LIVE_POOL_FULL_MESSAGE);
      assert.strictEqual(cb.errors[0]?.fallback, true);
    });
    check('pool-full stops the mic', () => { assert.strictEqual(audio.micStopped, true); });
    check('pool-full is not the generic connect-failed message', () => {
      assert.notStrictEqual(cb.errors[0]?.message, LIVE_CONNECT_FAILED_MESSAGE);
    });
  }

  // 5c. R1 voice H2: a specific pre-ready server error (no-keys) survives
  //     to the final failure — the user learns no key is configured,
  //     instead of being told to check their connection. Retries still
  //     happen (H2 does not fail fast); only the message is preferred.
  {
    const fakes: FakeSocket[] = [];
    const audio = new FakeAudio();
    const { cb, handlers } = makeCallbacks();
    const client = new LiveCallClient(handlers, {
      audio,
      socketFactory: (): WebSocket => {
        const fake = new FakeSocket();
        fakes.push(fake);
        queueMicrotask(() => {
          fake.emitOpen();
          fake.emitMessage({
            type: 'error',
            code: 'no-keys',
            message: 'No usable Gemini key is configured for live calls.',
            fallback: 'push-to-talk',
          });
        });
        return fake as unknown as WebSocket;
      },
      origin: 'https://example.onrender.com',
      maxAttempts: 2,
      wakeDelaysMs: [5],
      sleep: () => Promise.resolve(),
    });
    assert.strictEqual(await client.start(), false);
    check('pre-ready no-keys error is retried, then reported verbatim (H2)', () => {
      assert.strictEqual(fakes.length, 2);
      assert.strictEqual(cb.errors.length, 1);
      assert.strictEqual(cb.errors[0]?.message, 'No usable Gemini key is configured for live calls.');
      assert.strictEqual(cb.errors[0]?.fallback, true);
    });
    check('pre-ready server error is not the generic message (H2)', () => {
      assert.notStrictEqual(cb.errors[0]?.message, LIVE_CONNECT_FAILED_MESSAGE);
    });
  }

  // 5d. R1 voice M2: a pre-ready `status` message surfaces via onState
  //     with its detail — the 20 s server-side retry shows "waking up",
  //     not a static "Connecting…".
  {
    const fakes: FakeSocket[] = [];
    const audio = new FakeAudio();
    const { cb, handlers } = makeCallbacks();
    const client = new LiveCallClient(handlers, {
      audio,
      socketFactory: autoOpenFactory(fakes),
      origin: 'https://example.onrender.com',
      sleep: () => Promise.resolve(),
    });
    const started = client.start();
    await sleep(10);
    const socket = fakes[0];
    socket.emitMessage({ type: 'status', message: 'Live is waking up — retrying…' });
    check('pre-ready status surfaces via onState with its message (M2)', () => {
      assert.ok(
        cb.details.some((d) => d.state === 'connecting' && d.detail === 'Live is waking up — retrying…'),
        `expected a connecting state with the status detail, got ${JSON.stringify(cb.details)}`,
      );
    });
    socket.emitMessage({ type: 'ready' });
    assert.strictEqual(await started, true);
    check('status before ready does not stop the call starting (M2)', () => {
      assert.strictEqual(client.currentState, 'listening');
    });
    client.end();
  }

  // 5e. R1 voice M1: mute survives a wake-retry re-connect. The user
  //     mutes while the first attempt fails; the mic re-opens for the
  //     next attempt, but no audio streams (the client kept `muted` and
  //     re-sent the mute frame when the new socket opened).
  {
    const fakes: FakeSocket[] = [];
    const audio = new FakeAudio();
    const { handlers } = makeCallbacks();
    // Holder object (not a bare `let`): a `let` assigned only inside the
    // sleep closure reads back as `null` to control-flow analysis, so
    // the copy below would narrow to `never` and `release()` would not
    // typecheck. A property read keeps the declared union type.
    const sleepGate: { release: (() => void) | null } = { release: null };
    const client = new LiveCallClient(handlers, {
      audio,
      socketFactory: (): WebSocket => {
        const fake = new FakeSocket();
        fakes.push(fake);
        queueMicrotask(() => {
          fake.emitOpen();
          if (fakes.length === 1) fake.emitError();
        });
        return fake as unknown as WebSocket;
      },
      origin: 'https://example.onrender.com',
      maxAttempts: 3,
      wakeDelaysMs: [5000, 15000],
      sleep: () => new Promise<void>((r) => { sleepGate.release = r; }),
    });
    const started = client.start();
    await sleep(10);
    const release = sleepGate.release;
    if (release === null) throw new Error('client never reached the wake-retry wait');
    assert.strictEqual(fakes.length, 1);
    client.setMuted(true);
    assert.strictEqual(client.isMuted, true);
    release();
    await sleep(10);
    assert.strictEqual(fakes.length, 2);
    const socket2 = fakes[1];
    check('muted is re-sent on the re-connect socket (M1)', () => {
      const muteFrames = socket2.sent
        .map((s) => JSON.parse(s) as { type?: string; muted?: boolean })
        .filter((m) => m.type === 'mute');
      assert.strictEqual(muteFrames.length, 1);
      assert.strictEqual(muteFrames[0]?.muted, true);
    });
    socket2.emitMessage({ type: 'ready' });
    assert.strictEqual(await started, true);
    const sentBefore = socket2.sent.length;
    audio.driveFrame(new Int16Array(1600));
    check('no audio frames while muted after re-connect (M1)', () => {
      assert.strictEqual(socket2.sent.length, sentBefore);
    });
    check('muted flag is still set after the retry (M1)', () => {
      assert.strictEqual(client.isMuted, true);
    });
    client.end();
  }

  // 6. Setup watchdog: socket opens but never says `ready`.
  {
    const fakes: FakeSocket[] = [];
    const audio = new FakeAudio();
    const { cb, handlers } = makeCallbacks();
    const client = new LiveCallClient(handlers, {
      audio,
      socketFactory: autoOpenFactory(fakes),
      origin: 'https://example.onrender.com',
      maxAttempts: 2,
      setupTimeoutMs: 60,
      wakeDelaysMs: [5],
      sleep: () => Promise.resolve(),
    });
    const startedAt = Date.now();
    assert.strictEqual(await client.start(), false);
    const elapsed = Date.now() - startedAt;
    check('watchdog fails attempts instead of hanging', () => {
      assert.strictEqual(fakes.length, 2);
      assert.ok(elapsed >= 100, `elapsed ${String(elapsed)}ms`);
    });
    check('watchdog ends in error with fallback', () => {
      assert.strictEqual(client.currentState, 'error');
      assert.strictEqual(cb.errors.length, 1);
      assert.strictEqual(cb.errors[0]?.fallback, true);
    });
  }

  // 7. Mic denied / unavailable fails fast, no WS attempt.
  for (const [code, message] of [
    ['MIC_DENIED', LIVE_MIC_DENIED_MESSAGE],
    ['MIC_UNAVAILABLE', LIVE_MIC_UNAVAILABLE_MESSAGE],
  ] as const) {
    const fakes: FakeSocket[] = [];
    const audio = new FakeAudio();
    audio.failMicWith = new Error(code);
    const { cb, handlers } = makeCallbacks();
    const client = new LiveCallClient(handlers, {
      audio,
      socketFactory: autoOpenFactory(fakes),
      origin: 'https://example.onrender.com',
      sleep: () => Promise.resolve(),
    });
    assert.strictEqual(await client.start(), false);
    check(`mic ${code} fails fast with plain message`, () => {
      assert.strictEqual(fakes.length, 0);
      assert.strictEqual(cb.errors.length, 1);
      assert.strictEqual(cb.errors[0]?.message, message);
      assert.strictEqual(cb.errors[0]?.fallback, true);
    });
  }

  // 8. Server closes mid-call -> error with fallback, mic stopped.
  {
    const fakes: FakeSocket[] = [];
    const audio = new FakeAudio();
    const { cb, handlers } = makeCallbacks();
    const client = new LiveCallClient(handlers, {
      audio,
      socketFactory: autoOpenFactory(fakes),
      origin: 'https://example.onrender.com',
      sleep: () => Promise.resolve(),
    });
    const started = client.start();
    await sleep(10);
    const socket = fakes[0];
    socket.emitMessage({ type: 'ready' });
    assert.strictEqual(await started, true);
    socket.emitClose();
    check('server close mid-call ends with fallback', () => {
      assert.strictEqual(client.currentState, 'error');
      assert.strictEqual(cb.errors.length, 1);
      assert.strictEqual(cb.errors[0]?.fallback, true);
      assert.strictEqual(audio.micStopped, true);
    });
  }

  // 9. Server ends the call with `ended` (audit A20 C3 — the message
  //    used to be dropped, so a server-side end was only learned via
  //    socket close): the client ends cleanly with fallback, mic stopped.
  {
    const fakes: FakeSocket[] = [];
    const audio = new FakeAudio();
    const { cb, handlers } = makeCallbacks();
    const client = new LiveCallClient(handlers, {
      audio,
      socketFactory: autoOpenFactory(fakes),
      origin: 'https://example.onrender.com',
      sleep: () => Promise.resolve(),
    });
    const started = client.start();
    await sleep(10);
    const socket = fakes[0];
    socket.emitMessage({ type: 'ready' });
    assert.strictEqual(await started, true);
    socket.emitMessage({ type: 'ended', reason: 'server-shutdown' });
    await sleep(10);
    check('server ended ends the call with fallback', () => {
      assert.strictEqual(client.currentState, 'error');
      assert.strictEqual(cb.errors.length, 1);
      assert.strictEqual(cb.errors[0]?.fallback, true);
      assert.ok((cb.errors[0]?.message || '').includes('server-shutdown'));
      assert.strictEqual(audio.micStopped, true);
      assert.strictEqual(audio.playbackStopped, true);
    });
  }

  // 10. R1 voice L7: long replies split into speakable chunks — nothing
  // is silently cut mid-sentence, and the pieces reassemble exactly.
  check('short reply is one chunk (L7)', () => {
    assert.deepStrictEqual(splitSpeechChunks('হ্যালো, কেমন আছেন?'), ['হ্যালো, কেমন আছেন?']);
  });
  check('long reply splits at sentence boundaries, nothing lost (L7)', () => {
    const sentence = 'এটি একটি লম্বা বাক্য যা বারবার বলা হচ্ছে। ';
    const text = sentence.repeat(400);
    const chunks = splitSpeechChunks(text);
    assert.ok(chunks.length > 1, `expected several chunks, got ${String(chunks.length)}`);
    assert.ok(chunks.every((c) => c.length <= 5000), 'every chunk fits one TTS request');
    assert.strictEqual(chunks.join(' '), text.trim(), 'chunks reassemble to the full reply');
  });
  check('over-long single word is hard-sliced, nothing lost (L7)', () => {
    const text = 'a'.repeat(9000);
    const chunks = splitSpeechChunks(text);
    assert.deepStrictEqual(chunks.map((c) => c.length), [5000, 4000]);
    assert.strictEqual(chunks.join(''), text);
  });
  check('chunk size is the full server cap, so a 9000-char reply costs 2 TTS units, not 3 (R2 N7)', () => {
    assert.strictEqual(TTS_SPEAK_CHUNK_CHARS, 5000);
    assert.strictEqual(splitSpeechChunks('a'.repeat(9000)).length, 2);
    assert.strictEqual(splitSpeechChunks('a'.repeat(12000)).length, 3);
  });
  check('sanitizeForSpeech no longer silently truncates long replies (L7)', () => {
    assert.strictEqual(sanitizeForSpeech('x'.repeat(9000)).length, 9000);
  });

  // 11. SERVER LOCK REMOVED (2026-12-05, user order): there is no
  // server token anymore, so `?token=` is never sent — buildLiveWsUrl
  // documents the removal, and connectOnce() always passes ''.
  check('buildLiveWsUrl documents the removed token-in-URL fallback (lock removed)', () => {
    const src = fs.readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'liveCall.ts'),
      'utf8',
    );
    assert.ok(src.includes('SERVER LOCK REMOVED'), 'liveCall.ts must carry the lock-removed note');
    assert.ok(src.includes('Render/proxy access logs'), 'the note must still name the log exposure the removal closes');
    assert.ok(src.includes('no token is ever passed'), 'the note must say no token is ever passed');
    assert.ok(!src.includes('getServerToken'), 'liveCall.ts must not read a stored server token anymore');
  });

  // 12. SERVER LOCK REMOVED (2026-12-05, user order): a 4401 close is
  // NEVER retried with a token — the server no longer sends 4401 and
  // no token exists. A 4401 fails fast with the pairing message, one
  // socket, no wake-retry, and no URL ever carries `?token=`.
  {
    // 12a. 4401 fails fast — one socket, no retry, no token in the URL.
    {
      const urls: string[] = [];
      const fakes: FakeSocket[] = [];
      const audio = new FakeAudio();
      const { cb, handlers } = makeCallbacks();
      const delays: number[] = [];
      const client = new LiveCallClient(handlers, {
        audio,
        origin: 'https://example.onrender.com',
        maxAttempts: 3,
        wakeDelaysMs: [5000, 15000],
        socketFactory: (url: string): WebSocket => {
          urls.push(url);
          const fake = new FakeSocket();
          fakes.push(fake);
          queueMicrotask(() => {
            fake.emitOpen();
            fake.emitCloseCode(LIVE_UNAUTHENTICATED_CLOSE_CODE);
          });
          return fake as unknown as WebSocket;
        },
        sleep: (ms: number) => { delays.push(ms); return Promise.resolve(); },
      });
      assert.strictEqual(await client.start(), false);
      check('4401 fails fast with the pairing message, one socket, no token retry (lock removed)', () => {
        assert.strictEqual(fakes.length, 1, 'no second socket: a 4401 is never retried with a token anymore');
        assert.ok(urls.every((u) => !u.includes('token=')), `no URL may carry a token: ${urls.join(' | ')}`);
        assert.deepStrictEqual(delays, []);
        assert.strictEqual(cb.errors.length, 1);
        assert.strictEqual(cb.errors[0]?.message, LIVE_AUTH_FAILED_MESSAGE);
      });
      client.end();
    }
    // 12b. A generic pre-ready close (1006, sleeping server) never
    // sends a token either — the token stays out of every URL.
    {
      const urls: string[] = [];
      const fakes: FakeSocket[] = [];
      const audio = new FakeAudio();
      const { cb, handlers } = makeCallbacks();
      const delays: number[] = [];
      const client = new LiveCallClient(handlers, {
        audio,
        origin: 'https://example.onrender.com',
        maxAttempts: 2,
        wakeDelaysMs: [5000],
        socketFactory: (url: string): WebSocket => {
          urls.push(url);
          const fake = new FakeSocket();
          fakes.push(fake);
          queueMicrotask(() => { fake.emitOpen(); fake.emitCloseCode(1006); });
          return fake as unknown as WebSocket;
        },
        sleep: (ms: number) => { delays.push(ms); return Promise.resolve(); },
      });
      assert.strictEqual(await client.start(), false);
      check('generic pre-ready close never sends the token (lock removed)', () => {
        assert.strictEqual(urls.length, 2);
        assert.ok(urls.every((u) => !u.includes('token=')), `no URL may carry a token: ${urls.join(' | ')}`);
        assert.deepStrictEqual(delays, [5000], 'normal wake-retry still runs');
        assert.strictEqual(cb.errors[0]?.message, LIVE_CONNECT_FAILED_MESSAGE);
      });
      client.end();
    }
  }

  // 13. R2 voice N2: an abrupt disconnect (or End) promotes the last
  // interim per side to a final turn — the visible chat keeps the
  // partial turn the server already saved. A final that already
  // arrived is never re-promoted.
  {
    async function driveReadyCall(): Promise<{ client: LiveCallClient; socket: FakeSocket; audio: FakeAudio; cb: Callbacks }> {
      const fakes: FakeSocket[] = [];
      const audio = new FakeAudio();
      const { cb, handlers } = makeCallbacks();
      const client = new LiveCallClient(handlers, {
        audio,
        socketFactory: autoOpenFactory(fakes),
        origin: 'https://example.onrender.com',
        sleep: () => Promise.resolve(),
      });
      const started = client.start();
      await sleep(10);
      const socket = fakes[0];
      assert.ok(socket);
      socket.emitMessage({ type: 'ready' });
      assert.strictEqual(await started, true);
      return { client, socket, audio, cb };
    }
    {
      const { socket, cb } = await driveReadyCall();
      socket.emitMessage({ type: 'transcript', role: 'user', text: 'আমি বলছি', final: false });
      socket.emitMessage({ type: 'transcript', role: 'model', text: 'বলছি', final: false });
      socket.emitClose();
      check('unexpected close promotes the last interim per side (N2)', () => {
        assert.deepStrictEqual(cb.userTurns, ['আমি বলছি']);
        assert.deepStrictEqual(cb.assistantTurns, ['বলছি']);
        assert.strictEqual(cb.errors.length, 1);
        assert.strictEqual(cb.errors[0]?.message, LIVE_ENDED_MESSAGE);
      });
    }
    {
      const { client, socket, cb } = await driveReadyCall();
      // Interim user + model, then End — the End path closes the socket
      // before the server's flushed finals can arrive, so the interim
      // is the only copy the visible chat will ever see.
      socket.emitMessage({ type: 'transcript', role: 'user', text: 'শেষ কথা', final: false });
      socket.emitMessage({ type: 'transcript', role: 'model', text: 'শেষ উত্তর', final: false });
      client.end();
      check('End promotes the in-progress interim, exactly once (N2)', () => {
        assert.deepStrictEqual(cb.userTurns, ['শেষ কথা']);
        assert.deepStrictEqual(cb.assistantTurns, ['শেষ উত্তর']);
      });
      client.end();
      check('second End does not re-promote (N2)', () => {
        assert.deepStrictEqual(cb.userTurns, ['শেষ কথা']);
        assert.deepStrictEqual(cb.assistantTurns, ['শেষ উত্তর']);
      });
    }
    {
      const { client, socket, cb } = await driveReadyCall();
      socket.emitMessage({ type: 'transcript', role: 'user', text: 'হ্যাঁ', final: false });
      socket.emitMessage({ type: 'transcript', role: 'user', text: 'হ্যাঁ', final: true, turnId: 'live-s-user-9' });
      client.end();
      check('a final that already arrived is never re-promoted (N2)', () => {
        assert.deepStrictEqual(cb.userTurns, ['হ্যাঁ']);
      });
    }
    {
      const { socket, cb } = await driveReadyCall();
      socket.emitMessage({ type: 'transcript', role: 'user', text: 'প্রশ্ন', final: true, turnId: 'live-s-user-10' });
      socket.emitMessage({ type: 'transcript', role: 'model', text: 'উত্তর', final: true, turnId: 'live-s-model-10' });
      socket.emitMessage({ type: 'ended', reason: 'client-ended' });
      check('server ended after finals promotes nothing extra (N2)', () => {
        assert.deepStrictEqual(cb.userTurns, ['প্রশ্ন']);
        assert.deepStrictEqual(cb.assistantTurns, ['উত্তর']);
      });
    }
    {
      const { client, cb } = await driveReadyCall();
      client.end();
      check('a quiet call promotes nothing (N2)', () => {
        assert.deepStrictEqual(cb.userTurns, []);
        assert.deepStrictEqual(cb.assistantTurns, []);
      });
    }
  }

  // 14. R2 voice N4: chunked TTS prefetches the next chunk while the
  // current one plays — no dead air at chunk boundaries. Proved with a
  // stubbed fetch (10 ms TTS round-trip) + a stubbed AudioContext
  // (60 ms playback per chunk): the ordered event log must read
  // fetch-0, fetch-1, play-0, fetch-2, play-1, play-2 — each fetch
  // starts before the previous chunk's playback starts, and playback
  // order stays 0,1,2. Stopping mid-reply must never fetch beyond the
  // one-chunk lookahead.
  {
    const g = globalThis as unknown as {
      fetch?: typeof fetch;
      window?: { AudioContext?: unknown };
    };
    const prevFetch = g.fetch;
    const prevWindow = g.window;
    // One ordered log for fetch starts + playback starts — clock
    // timestamps are too coarse (sub-ms gaps) to prove the overlap.
    const events: string[] = [];
    class FakeAudioBuffer {
      length: number;
      sampleRate: number;
      copied: Float32Array | null = null;
      constructor(length: number, sampleRate: number) {
        this.length = length;
        this.sampleRate = sampleRate;
      }
      copyToChannel(data: Float32Array): void {
        this.copied = data;
      }
    }
    class FakeAudioSource {
      buffer: FakeAudioBuffer | null = null;
      onended: (() => void) | null = null;
      playIndex = 0;
      connect(): void { /* destination sink — nothing to do */ }
      start(): void {
        events.push(`play-${String(this.playIndex)}`);
        setTimeout(() => { this.onended?.(); }, 60);
      }
      stop(): void {
        // Like the real AudioBufferSourceNode, stop() FIRES onended
        // (it does not null it) — speakReply's playback promise
        // resolves on it. The old fake nulled onended here, baking
        // the production hang into the test double (M5, audit
        // slice 29).
        const cb = this.onended;
        this.onended = null;
        cb?.();
      }
    }
    // Buffers/sources the stubbed context creates — section-level
    // arrays, so the test reads them without aliasing `this` out of the
    // constructor and without tripping CFA narrowing on a captured
    // instance (which narrowed a `| null` instance read to `never`).
    const fakeBuffers: FakeAudioBuffer[] = [];
    const fakeSources: FakeAudioSource[] = [];
    class FakeAudioContext {
      state = 'running';
      destination = {};
      createBuffer(_channels: number, length: number, sampleRate: number): AudioBuffer {
        const b = new FakeAudioBuffer(length, sampleRate);
        fakeBuffers.push(b);
        return b as unknown as AudioBuffer;
      }
      createBufferSource(): AudioBufferSourceNode {
        const s = new FakeAudioSource();
        s.playIndex = fakeSources.length;
        fakeSources.push(s);
        return s as unknown as AudioBufferSourceNode;
      }
      resume(): Promise<void> {
        return Promise.resolve();
      }
    }
    g.window = { AudioContext: FakeAudioContext as unknown as typeof AudioContext };
    try {
      const fetchCalls: Array<{ text: string }> = [];
      // R3 voice R3-4: when set, the fetch for that chunk index rejects
      // (quota / 502) instead of returning audio.
      let failFetchIndex: number | null = null;
      g.fetch = (async (_input: unknown, init?: { body?: string }): Promise<unknown> => {
        const body = JSON.parse(init?.body ?? '{}') as { text?: string };
        const idx = fetchCalls.length;
        fetchCalls.push({ text: body.text ?? '' });
        events.push(`fetch-${String(idx)}`);
        if (failFetchIndex === idx) throw new Error('TTS quota exhausted');
        await sleep(10);
        // The PCM marks the chunk by fetch order, so playback order is
        // readable off the played buffers.
        const pcm = new Int16Array([idx, idx]);
        return {
          ok: true,
          json: () => Promise.resolve({ audio: Buffer.from(pcm.buffer).toString('base64'), sampleRateHz: 24000 }),
        };
      }) as unknown as typeof fetch;
      // ~4500 chars per sentence block -> 3 chunks at the 5000 cap.
      const reply = `${'Alpha. '.repeat(643)}${'Beta. '.repeat(750)}${'Gamma. '.repeat(643)}`;
      assert.strictEqual(splitSpeechChunks(reply).length, 3, 'test reply must be 3 chunks');
      await speakReply(reply);
      check('chunked TTS plays all chunks in order (N4)', () => {
        assert.strictEqual(fakeSources.length, 3);
        const played = fakeBuffers.map((b) => Math.round((b.copied?.[0] ?? -1) * 32768));
        assert.deepStrictEqual(played, [0, 1, 2]);
      });
      check('next chunk is fetched while the current one plays (N4)', () => {
        assert.strictEqual(fetchCalls.length, 3);
        assert.deepStrictEqual(events, ['fetch-0', 'fetch-1', 'play-0', 'fetch-2', 'play-1', 'play-2']);
      });
      // Stopping mid-reply: chunk 2 must never be fetched — the
      // lookahead is exactly one chunk. M5 (audit slice 29): the old
      // test waited a fixed 35 ms and then raced the stopped
      // speakReply against a 200 ms timeout it ignored — two
      // sequential 10 ms fetches had to land inside a ~35 ms window
      // (a ~15 ms margin that flakes under load), and the timeout
      // hid the production wart that a stopped speakReply never
      // settled. Now the test waits for the lookahead to LAND
      // (both fetches issued, playback started — polled with a
      // generous deadline, not a fixed sleep) and then asserts the
      // stopped speakReply SETTLES.
      fetchCalls.length = 0;
      events.length = 0;
      const playedBefore = fakeSources.length;
      const stopped = speakReply(reply);
      const stopDeadline = Date.now() + 5000;
      while (!(fetchCalls.length === 2 && events.includes(`play-${String(playedBefore)}`))) {
        if (Date.now() > stopDeadline) throw new Error('one-chunk lookahead did not land before the stop deadline');
        await sleep(5);
      }
      stopSpeaking();
      const settled = await Promise.race([stopped.then(() => 'settled' as const), sleep(2000).then(() => 'timeout' as const)]);
      check('stopping mid-reply never fetches past the one-chunk lookahead (N4)', () => {
        assert.strictEqual(fetchCalls.length, 2, 'only chunks 0 (playing) + 1 (prefetched) may be fetched');
        // playIndex counts from the shared context's earlier sources,
        // so the stopped call's first playback is play-<playedBefore>.
        assert.deepStrictEqual(events, ['fetch-0', 'fetch-1', `play-${String(playedBefore)}`], 'no fetch-2, no play-1');
        assert.strictEqual(fakeSources.length - playedBefore, 1, 'only chunk 0 played');
      });
      check('a stopped speakReply settles instead of hanging (M5)', () => {
        assert.strictEqual(settled, 'settled', 'stopped speakReply must resolve after stopSpeaking(), not hang forever');
      });
      stopSpeaking();
      // R3 voice R3-4: a chunk-0 fetch failure must not spend chunk 1's
      // quota — the prefetch starts only after the current chunk's
      // fetch resolves, so the loop throws before chunk 1 is ever
      // fetched (and the first-chunk-only memory record is not lost to
      // a chunk-1 fetch that played nothing).
      failFetchIndex = 0;
      fetchCalls.length = 0;
      events.length = 0;
      await assert.rejects(speakReply(reply), /TTS quota exhausted/);
      check('chunk-0 fetch failure never fetches chunk 1 (R3-4)', () => {
        assert.strictEqual(fetchCalls.length, 1, 'only chunk 0 may be fetched when it fails');
        assert.deepStrictEqual(events, ['fetch-0']);
      });
      failFetchIndex = null;
      stopSpeaking();
    } finally {
      if (prevFetch === undefined) delete g.fetch; else g.fetch = prevFetch;
      if (prevWindow === undefined) delete g.window; else g.window = prevWindow;
    }
  }

  // 15. R3 voice R3-3: end() during connectOnce settles start()'s
  //     promise — the socket's handlers are all detached by
  //     closeSocket(), so without an explicit settle the pending
  //     connect attempt would hang start() forever (the mic and
  //     socket are already cleaned up, so there is no user-visible
  //     symptom — just a leaked never-settling promise). The socket
  //     here never opens and never says ready; the watchdog is long
  //     on purpose, so it cannot be what settles the attempt.
  {
    const fakes: FakeSocket[] = [];
    const audio = new FakeAudio();
    const { cb, handlers } = makeCallbacks();
    const client = new LiveCallClient(handlers, {
      audio,
      socketFactory: () => {
        const fake = new FakeSocket();
        fakes.push(fake);
        return fake as unknown as WebSocket;
      },
      origin: 'https://example.onrender.com',
      setupTimeoutMs: 5000,
      sleep: () => Promise.resolve(),
    });
    const started = client.start();
    await sleep(10);
    assert.strictEqual(fakes.length, 1, 'one socket must exist while connecting');
    assert.strictEqual(client.currentState, 'connecting');
    client.end();
    const result = await Promise.race([started, sleep(1000).then(() => 'timeout' as const)]);
    check("end() during connect settles start() false instead of hanging (R3-3)", () => {
      assert.strictEqual(result, false, 'start() must resolve false, not hang on the detached attempt');
    });
    check('end() during connect leaves the client idle with the socket closed (R3-3)', () => {
      assert.strictEqual(client.currentState, 'idle');
      assert.strictEqual(fakes[0]?.closed, true);
      assert.deepStrictEqual(cb.errors, [], 'a user-ended connect reports no error');
    });
  }

  // 16. Live-call execution (2026-12-03): a voice turn's `live_browser`
  //     and `preview_ready` server messages reach the callbacks, so the
  //     browser tab opens and the preview appears exactly like a typed
  //     turn's — the client used to drop unknown server messages.
  {
    const fakes: FakeSocket[] = [];
    const audio = new FakeAudio();
    const { handlers } = makeCallbacks();
    const browserTabs: Array<{ sessionId: string; url?: string; createdOnSecondary?: boolean }> = [];
    const previews: Array<{ url: string; html?: string; sessionId?: string }> = [];
    const client = new LiveCallClient(
      {
        ...handlers,
        onLiveBrowser: (info) => { browserTabs.push(info); },
        onPreviewReady: (url, html, sessionId) => { previews.push({ url, html, sessionId }); },
      },
      {
        audio,
        socketFactory: autoOpenFactory(fakes),
        origin: 'https://example.onrender.com',
        conversationId: 'chat-42',
        sleep: () => Promise.resolve(),
      },
    );
    const started = client.start();
    await sleep(10);
    const socket = fakes[0];
    socket.emitMessage({ type: 'ready' });
    assert.strictEqual(await started, true);
    socket.emitMessage({ type: 'live_browser', sessionId: 'tab-1', url: 'https://ai.studio/apps' });
    socket.emitMessage({ type: 'preview_ready', url: '/projects/chat-42/index.html', html: '<html/>', sessionId: 'chat-42' });
    check('live_browser opens the tab via onLiveBrowser', () => {
      assert.deepStrictEqual(browserTabs, [{ sessionId: 'tab-1', url: 'https://ai.studio/apps' }]);
    });
    check('preview_ready opens the preview via onPreviewReady', () => {
      assert.deepStrictEqual(previews, [{ url: '/projects/chat-42/index.html', html: '<html/>', sessionId: 'chat-42' }]);
    });
    client.end();
  }

  // 17. setPrepareConnect rejection cleans up mic immediately and fails fast
  //     without opening any WebSocket or burning wake-retries.
  {
    const fakes: FakeSocket[] = [];
    const audio = new FakeAudio();
    const { cb, handlers } = makeCallbacks();
    const client = new LiveCallClient(handlers, {
      audio,
      socketFactory: autoOpenFactory(fakes),
      sleep: () => Promise.resolve(),
    });
    client.setPrepareConnect(async () => ({
      ok: false,
      message: 'Sign in with Google first to start a live call, or use push-to-talk.',
    }));
    const ok = await client.start();
    check('prepareConnect failure returns false and fails fast', () => {
      assert.strictEqual(ok, false);
      assert.strictEqual(fakes.length, 0);
      assert.strictEqual(audio.micStopped, true);
      assert.ok(cb.errors.some((e) => e.message.includes('Sign in with Google first')));
    });
  }

  // 18. Non-retryable pre-ready errors (identity-read-failed / model-unavailable)
  //     fail fast without burning wake-retries, while no-keys still retries.
  for (const code of ['auth-required', 'identity-read-failed', 'pool-read-failed', 'model-unavailable'] as const) {
    const fakes: FakeSocket[] = [];
    const audio = new FakeAudio();
    const { cb, handlers } = makeCallbacks();
    const client = new LiveCallClient(handlers, {
      audio,
      socketFactory: autoOpenFactory(fakes),
      sleep: () => Promise.resolve(),
    });
    const started = client.start();
    await sleep(10);
    fakes[0].emitMessage({ type: 'error', code, message: `Fatal: ${code}` });
    const ok = await started;
    check(`${code} pre-ready error fails fast without wake-retries`, () => {
      assert.strictEqual(ok, false);
      assert.strictEqual(fakes.length, 1);
      assert.ok(cb.errors.some((e) => e.message === `Fatal: ${code}`));
    });
  }

  console.log(`\nlive-call: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  if (failures.length > 0) {
    console.log('failures:');
    for (const f of failures) console.log(`  - ${f}`);
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.log(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
