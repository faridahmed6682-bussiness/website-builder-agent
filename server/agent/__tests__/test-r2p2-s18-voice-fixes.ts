// Pass 2 slice S18 (live voice) fix pins — R2-P2-S18-M1..M5, M7,
// L1, L2, L4, L5, L6. (M6/L7/L3 are dedupe-owned by other slices.)
//
// Run: npx tsx server/agent/__tests__/test-r2p2-s18-voice-fixes.ts
// Exit 0 on pass, non-zero on failure. All fakes: no real key, no
// Google call, fetch stubbed. speakText's key accounting
// (reserveDailyUse / recordKeySuccess / refundDailyUse) DOES write
// through keyState, so the run chdirs to a tmp dir before importing
// voiceTts/voiceLive (R2-P3-S29-M1): keyState pins
// data/key-state.json from process.cwd() at import time, and those
// writes must land in tmp, never the repo's real store.

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type WsWebSocket from 'ws';
import type {
  LiveConnectCallbacks,
  LiveConnectFn,
  LiveKeyStore,
  LiveRecorder,
  VoiceTurnExecutor,
  VoiceTurnOutcome,
  VoiceTurnRequest,
} from '../voiceLive.ts';
import type { LiveCallAudio } from '../../../src/lib/liveCall.ts';

// R2-P3-S29-M1: tmp cwd BEFORE any value import that (transitively)
// loads keyState.ts / memory / usage stores — they pin their data/
// files from process.cwd() at import time. Type-only imports above
// are erased and load nothing.
const ISOLATED_CWD = fs.mkdtempSync(path.join(os.tmpdir(), 'r2p2-s18-'));
process.chdir(ISOLATED_CWD);

const { VoiceLiveSession } = await import('../voiceLive.ts');
const { ensureSessionAccess } = await import('../sessionOwnership.ts');
const { speakText, TtsUpstreamError } = await import('../voiceTts.ts');
const {
  registerLiveTabs,
  liveKeepAliveCount,
  stopAllLiveKeepAlive,
} = await import('../liveKeepAlive.ts');
const { BrowserLiveCallAudio } = await import('../../../src/lib/voiceAudio.ts');
const { LiveCallClient } = await import('../../../src/lib/liveCall.ts');
const { base64ToFloat32, validTtsSampleRate } = await import('../../../src/components/voiceTtsPlayer.ts');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

async function waitFor(cond: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (!cond()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await sleep(5);
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// ---- Session harness -----------------------------------------------------

const keyStore: LiveKeyStore = {
  isUsable: () => Promise.resolve(true),
  isOverBudget: () => Promise.resolve(false),
  lease: () => Promise.resolve(true),
  release: () => Promise.resolve(),
  recordSuccess: () => Promise.resolve(),
  recordFailure: () => Promise.resolve(),
};

interface SavedTurn { conversationId: string; userText: string; assistantText: string }

interface Harness {
  session: InstanceType<typeof VoiceLiveSession>;
  callbacks: () => LiveConnectCallbacks;
  injections: string[];
  saved: SavedTurn[];
  frames: Array<Record<string, unknown>>;
  start: (setupMessage?: Parameters<LiveConnectCallbacks['onmessage']>[0]) => Promise<void>;
  say: (user: string, assistant?: string) => void;
  modelSay: (assistant: string, interrupted?: boolean) => void;
}

function makeHarness(
  executeTurn: VoiceTurnExecutor,
  opts: { deliveryStaleMs?: number; conversationId?: string } = {},
): Harness {
  const injections: string[] = [];
  const saved: SavedTurn[] = [];
  const frames: Array<Record<string, unknown>> = [];
  let callbacks: LiveConnectCallbacks | null = null;
  const recorder: LiveRecorder = {
    saveTurn: (conversationId, userText, assistantText) => {
      saved.push({ conversationId, userText, assistantText });
      return Promise.resolve();
    },
    recordTurn: () => Promise.resolve(),
  };
  const connectLive: LiveConnectFn = (input) => {
    callbacks = input.callbacks;
    return Promise.resolve({
      sendRealtimeInput: () => undefined,
      sendClientContent: (params) => {
        const turns = (params as { turns?: Array<{ parts?: Array<{ text?: string }> }> }).turns ?? [];
        for (const turn of turns) {
          for (const part of turn.parts ?? []) {
            if (typeof part.text === 'string') injections.push(part.text);
          }
        }
      },
      close: () => undefined,
    });
  };
  const socket = {
    readyState: 1, // WebSocket.OPEN
    send: (data: string) => { frames.push(JSON.parse(data) as Record<string, unknown>); },
    close: () => undefined,
  };
  const session = new VoiceLiveSession(
    socket as unknown as WsWebSocket,
    {
      watchdogMs: 5000,
      retryDelaysMs: [10],
      listKeys: () => Promise.resolve(['s18-fake-key']),
      keyStore,
      connectLive,
      recorder,
      executeTurn,
      googleSub: null,
      ...(opts.deliveryStaleMs !== undefined ? { deliveryStaleMs: opts.deliveryStaleMs } : {}),
    },
    opts.conversationId ?? 'chat-s18',
    'legacy',
    null,
  );
  const getCallbacks = (): LiveConnectCallbacks => {
    if (!callbacks) throw new Error('connectLive not called yet');
    return callbacks;
  };
  return {
    session,
    callbacks: getCallbacks,
    injections,
    saved,
    frames,
    start: async (setupMessage) => {
      const started = session.start();
      await waitFor(() => callbacks !== null, 'connectLive called');
      getCallbacks().onmessage(setupMessage ?? { setupComplete: true });
      await started;
    },
    say: (user, assistant) => {
      getCallbacks().onmessage({
        serverContent: {
          inputTranscription: { text: user },
          ...(assistant ? { outputTranscription: { text: assistant } } : {}),
          turnComplete: true,
        },
      });
    },
    modelSay: (assistant, interrupted = false) => {
      getCallbacks().onmessage({
        serverContent: {
          outputTranscription: { text: assistant },
          ...(interrupted ? { interrupted: true } : { turnComplete: true }),
        },
      });
    },
  };
}

const RUN_ID = Date.now().toString(36);

async function main(): Promise<void> {
  // --- M1: an old delivery timer must not steal a later mark --------
  await check('M1: stale timer of a flushed delivery cannot expire a later delivery', async () => {
    let n = 0;
    const execute: VoiceTurnExecutor = (req) => {
      n += 1;
      if (req.text.includes('greeting')) return Promise.resolve({ handled: false });
      return Promise.resolve({ handled: true, text: `result-${String(n)}` });
    };
    const h = makeHarness(execute, { deliveryStaleMs: 400 });
    await h.start();
    h.say('greeting hello', 'hello there');
    await sleep(20);
    h.say('task alpha');
    await waitFor(() => h.injections.length >= 1, 'injection A');
    h.modelSay('delivery alpha');
    await sleep(200);
    h.say('task beta');
    await waitFor(() => h.injections.length >= 2, 'injection B');
    // A's timer (armed ~200 ms ago, 400 ms window) fires during
    // this sleep; under the old counter it decremented B's mark.
    // B's own window (400 ms from its injection) is still open.
    await sleep(250);
    h.modelSay('delivery beta');
    await h.session.close('test-end');
    assert.strictEqual(h.saved.length, 1, 'one close save');
    assert.strictEqual(h.saved[0]?.userText, 'greeting hello');
    assert.strictEqual(h.saved[0]?.assistantText, 'hello there',
      'both deliveries excluded — B was not stolen by A timer');
  });

  // --- L1: barge-in partial must not consume the delivery mark -----
  // R2-P3-S18-L1 tightened this: the partial fragment itself is also
  // marked delivered (it is part of the spoken delivery), so NEITHER
  // fragment reaches the close save — only the token consumption
  // still waits for the turnComplete remainder.
  await check('L1: interrupted partial does not consume the delivery; both fragments marked', async () => {
    const execute: VoiceTurnExecutor = () =>
      Promise.resolve({ handled: true, text: 'the result' });
    const h = makeHarness(execute);
    await h.start();
    h.say('task one');
    await waitFor(() => h.injections.length >= 1, 'injection');
    h.modelSay('partial delivery', true);
    h.modelSay('rest of delivery');
    await h.session.close('test-end');
    const assistant = h.saved.map((s) => s.assistantText).join('\n');
    assert.ok(!assistant.includes('partial delivery'), 'spoken partial is delivery — excluded (R2-P3-S18-L1)');
    assert.ok(!assistant.includes('rest of delivery'), 'remainder is the delivery — excluded');
    assert.ok(!h.saved.some((s) => s.userText.includes('task one')), 'executed user turn excluded');
  });

  // --- M2: ending mid-task must not double-record the user turn ----
  await check('M2: close during a running task excludes the user turn (orchestrator saves it)', async () => {
    const gate = deferred<VoiceTurnOutcome>();
    let called = false;
    const execute: VoiceTurnExecutor = () => { called = true; return gate.promise; };
    const h = makeHarness(execute);
    await h.start();
    h.say('build the big site', 'working on it');
    await waitFor(() => called, 'executor called');
    await h.session.close('test-end');
    gate.resolve({ handled: true, text: 'done' });
    await sleep(30);
    assert.ok(!h.saved.some((s) => s.userText.includes('build the big site')),
      'user turn not in close save');
    assert.strictEqual(h.saved.length, 1);
    assert.strictEqual(h.saved[0]?.assistantText, 'working on it');
  });

  await check('M2: close during a casual turn late-saves the user line exactly once', async () => {
    const gate = deferred<VoiceTurnOutcome>();
    let called = false;
    const execute: VoiceTurnExecutor = () => { called = true; return gate.promise; };
    const h = makeHarness(execute);
    await h.start();
    h.say('how are you today', 'I am well');
    await waitFor(() => called, 'executor called');
    await h.session.close('test-end');
    gate.resolve({ handled: false });
    await waitFor(
      () => h.saved.some((s) => s.userText.includes('how are you today')),
      'late save of casual user line',
    );
    const occurrences = h.saved.filter((s) => s.userText.includes('how are you today')).length;
    assert.strictEqual(occurrences, 1, 'exactly one copy');
  });

  // --- M4: pre-save coded failure keeps the user line, speaks plainly
  await check('M4: coded key-pool throw is not marked executed and speaks the plain message', async () => {
    const execute: VoiceTurnExecutor = () => {
      const err = new Error('pool read failed') as Error & { code?: string };
      err.code = 'KEY_POOL_READ_FAILED';
      return Promise.reject(err);
    };
    const h = makeHarness(execute);
    await h.start();
    h.say('build something please');
    await waitFor(() => h.injections.length >= 1, 'error injection');
    assert.ok((h.injections[0] ?? '').includes('Could not read your key pool'),
      'honest pool message spoken, not the generic failure');
    await h.session.close('test-end');
    assert.ok(h.saved.some((s) => s.userText.includes('build something please')),
      'user line kept in the record');
  });

  // --- M5: gate inputs snapshotted at flush time --------------------
  await check('M5: history excludes current turn + ack; queued turn keeps flush-time conversation/calledAnyTool', async () => {
    const reqs: VoiceTurnRequest[] = [];
    const first = deferred<VoiceTurnOutcome>();
    const execute: VoiceTurnExecutor = (req) => {
      reqs.push(req);
      if (reqs.length === 1) return first.promise;
      return Promise.resolve({ handled: true, text: 'second done' });
    };
    ensureSessionAccess('chat-m5', 'legacy'); // pass1 A08-08: pre-owned chat
    const h = makeHarness(execute, { conversationId: 'chat-m5' });
    await h.start();
    h.modelSay('which colour do you want?');
    h.say('yes please', 'working');
    await waitFor(() => reqs.length >= 1, 'first executor call');
    const historyTexts = (reqs[0]?.history ?? []).map((t) => { const part = t.parts?.[0]; return typeof part === 'string' ? part : (part?.text ?? ''); });
    assert.strictEqual(historyTexts[historyTexts.length - 1], 'which colour do you want?',
      'history ends with the model question');
    assert.ok(!historyTexts.includes('yes please'), 'current turn not in history');
    assert.ok(!historyTexts.includes('working'), 'ack not in history');
    // Second turn queues behind the blocked first; then the call's
    // conversation switches — the queued turn must stay home.
    h.say('second task here');
    await sleep(20);
    h.session.handleBrowserMessage(JSON.stringify({ type: 'config', conversationId: 'chat-m5-other' }));
    first.resolve({ handled: true, text: 'first done' });
    await waitFor(() => reqs.length >= 2, 'second executor call');
    assert.strictEqual(reqs[1]?.conversationId, 'chat-m5', 'queued turn not re-homed');
    assert.strictEqual(reqs[1]?.calledAnyTool, false,
      'calledAnyTool is the flush-time value, not dequeue-time');
    const history2 = (reqs[1]?.history ?? []).map((t) => { const part = t.parts?.[0]; return typeof part === 'string' ? part : (part?.text ?? ''); });
    assert.ok(!history2.includes('second task here'), 'second turn not in its own history');
    await h.session.close('test-end');
  });

  // --- L5: setupComplete + serverContent in one message -------------
  await check('L5: content riding with setupComplete is not dropped', async () => {
    const execute: VoiceTurnExecutor = () => Promise.resolve({ handled: false });
    const h = makeHarness(execute);
    await h.start({
      setupComplete: true,
      serverContent: {
        outputTranscription: { text: 'welcome greeting' },
        turnComplete: true,
      },
    });
    assert.ok(
      h.frames.some((f) => f.type === 'transcript' && f.role === 'model' && f.text === 'welcome greeting'),
      'final model transcript forwarded',
    );
    await h.session.close('test-end');
    assert.ok(h.saved.some((s) => s.assistantText.includes('welcome greeting')),
      'greeting in close save');
  });

  // --- M7: timeout outcome keeps the queue blocked ------------------
  await check('M7: stillRunning blocks the next spoken turn until the timed-out turn settles', async () => {
    const settle = deferred<void>();
    let calls = 0;
    const execute: VoiceTurnExecutor = () => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve({
          handled: true,
          error: 'Turn timed out after 1800s without finishing',
          stillRunning: settle.promise,
        });
      }
      return Promise.resolve({ handled: true, text: 'second done' });
    };
    const h = makeHarness(execute);
    await h.start();
    h.say('very long task');
    await waitFor(() => h.injections.length >= 1, 'timeout spoken');
    h.say('next task');
    await sleep(60);
    assert.strictEqual(calls, 1, 'second turn must not start while first still runs');
    settle.resolve(undefined);
    await waitFor(() => calls >= 2, 'second turn after settle');
    await h.session.close('test-end');
  });

  // --- L2: TTS deadline covers the scan; all-leased is "busy" -------
  await check('L2: all keys leased reports busy (429), not failed-on-every-key', async () => {
    let fetched = false;
    const fetchImpl = (() => {
      fetched = true;
      return Promise.reject(new Error('must not fetch'));
    }) as unknown as typeof fetch;
    await assert.rejects(
      speakText('hello', {
        keys: [`s18-leased-${RUN_ID}`],
        fetchImpl,
        keyStore: {
          lease: () => Promise.resolve(false),
          release: () => Promise.resolve(),
        },
      }),
      (err: unknown) => err instanceof TtsUpstreamError && err.status === 429 && /busy/.test(err.message),
    );
    assert.strictEqual(fetched, false);
  });

  await check('L2: overall deadline bounds the key-usability scan', async () => {
    let fetched = false;
    const fetchImpl = (() => {
      fetched = true;
      return Promise.reject(new Error('must not fetch'));
    }) as unknown as typeof fetch;
    const started = Date.now();
    await assert.rejects(
      speakText('hello', {
        keys: [`s18-scan-${RUN_ID}`],
        fetchImpl,
        overallTimeoutMs: 50,
        keyUsable: () => sleep(400).then(() => true),
      }),
      (err: unknown) => err instanceof TtsUpstreamError && /timed out/.test(err.message),
    );
    assert.ok(Date.now() - started < 300, 'scan aborted at the deadline, not after 400 ms');
    assert.strictEqual(fetched, false);
  });

  // --- L6: TTS audio shape / sample rate validation -----------------
  await check('L6: non-audio part skipped; absurd sample rate degrades to 24000', async () => {
    const audioB64 = Buffer.from(new Int16Array([0, 1000, -1000, 0]).buffer).toString('base64');
    const fetchImpl = (() => Promise.resolve(new Response(JSON.stringify({
      candidates: [{
        content: {
          parts: [
            { inlineData: { mimeType: 'image/png', data: audioB64 } },
            { inlineData: { mimeType: 'audio/L16;codec=pcm;rate=999999999', data: audioB64 } },
          ],
        },
      }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }))) as unknown as typeof fetch;
    const result = await speakText('hello', {
      keys: [`s18-rate-${RUN_ID}`],
      fetchImpl,
      keyStore: {
        lease: () => Promise.resolve(true),
        release: () => Promise.resolve(),
      },
    });
    assert.strictEqual(result.sampleRateHz, 24000);
    assert.strictEqual(result.audioBase64, audioB64);
  });

  await check('L6: odd-byte PCM part is rejected as no audio, player decode guards hold', async () => {
    const oddB64 = Buffer.from([1, 2, 3]).toString('base64');
    const fetchImpl = (() => Promise.resolve(new Response(JSON.stringify({
      candidates: [{
        content: {
          parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: oddB64 } }],
        },
      }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }))) as unknown as typeof fetch;
    await assert.rejects(
      speakText('hello', {
        keys: [`s18-odd-${RUN_ID}`],
        fetchImpl,
        keyStore: {
          lease: () => Promise.resolve(true),
          release: () => Promise.resolve(),
        },
      }),
      (err: unknown) => err instanceof TtsUpstreamError && /no audio|retired|failed/.test(err.message),
    );
    assert.strictEqual(base64ToFloat32(oddB64).length, 1, 'odd trailing byte trimmed');
    assert.throws(() => base64ToFloat32('!!!not-base64!!!'), /invalid/);
    assert.strictEqual(validTtsSampleRate(999999999), 24000);
    assert.strictEqual(validTtsSampleRate(16000), 16000);
  });

  await check('isolation: TTS key accounting writes key-state under the tmp cwd only', () => {
    assert.strictEqual(process.cwd(), ISOLATED_CWD, 'run must stay in the isolated tmp cwd');
    assert.ok(ISOLATED_CWD.startsWith(os.tmpdir()), `isolated cwd must be under tmpdir, got ${ISOLATED_CWD}`);
    assert.ok(
      fs.existsSync(path.join(ISOLATED_CWD, 'data', 'key-state.json')),
      'speakText accounting must write data/key-state.json under the tmp cwd',
    );
  });

  // --- L4: keep-alive revival + sweep re-arm ------------------------
  await check('L4: re-reporting revives a self-stopped touch; sweep options re-arm', async () => {
    stopAllLiveKeepAlive();
    const deaths: Array<() => void> = [];
    let touchCalls = 0;
    const touch = (_id: string, _intervalMs?: number, onDeath?: () => void): (() => void) => {
      touchCalls += 1;
      if (onDeath) deaths.push(onDeath);
      return () => undefined;
    };
    registerLiveTabs(['s18-revive'], { touch, sweepIntervalMs: 20, staleAfterMs: 30 });
    assert.strictEqual(touchCalls, 1);
    deaths[0]?.(); // touch self-stopped after failures
    registerLiveTabs(['s18-revive'], { touch, sweepIntervalMs: 20, staleAfterMs: 30 });
    assert.strictEqual(touchCalls, 2, 'dead touch restarted on re-report');
    // Sweep re-arm: first arm would expire entries after 30 ms; a
    // later call with a long stale window must take over.
    registerLiveTabs(['s18-sweep-a'], { touch, sweepIntervalMs: 20, staleAfterMs: 30 });
    registerLiveTabs(['s18-sweep-b'], { touch, sweepIntervalMs: 20, staleAfterMs: 100000 });
    await sleep(80);
    assert.strictEqual(liveKeepAliveCount(), 3, 're-armed sweep did not expire entries at 30 ms');
    stopAllLiveKeepAlive();
  });

  // --- M3: mic generation guard --------------------------------------
  await check('M3: stopMic during getUserMedia stops the just-granted stream', async () => {
    const gum = deferred<unknown>();
    let trackStopped = false;
    const stream = { getTracks: () => [{ stop: () => { trackStopped = true; } }] };
    installFakeBrowser(() => gum.promise);
    const audio = new BrowserLiveCallAudio();
    const started = audio.startMic(() => undefined, () => undefined);
    const rejection = assert.rejects(started, /MIC_CANCELLED/);
    audio.stopMic();
    gum.resolve(stream);
    await rejection;
    assert.strictEqual(trackStopped, true, 'granted stream stopped at once');
  });

  await check('M3: stale startMic does not stop a restarted mic', async () => {
    const first = deferred<unknown>();
    let firstStopped = false;
    let secondStopped = false;
    const stream1 = { getTracks: () => [{ stop: () => { firstStopped = true; } }] };
    const stream2 = { getTracks: () => [{ stop: () => { secondStopped = true; } }] };
    let call = 0;
    installFakeBrowser(() => {
      call += 1;
      return call === 1 ? first.promise : Promise.resolve(stream2);
    });
    const audio = new BrowserLiveCallAudio();
    const staleStart = audio.startMic(() => undefined, () => undefined);
    const rejection = assert.rejects(staleStart, /MIC_CANCELLED/);
    audio.stopMic();
    await audio.startMic(() => undefined, () => undefined);
    first.resolve(stream1);
    await rejection;
    assert.strictEqual(firstStopped, true);
    assert.strictEqual(secondStopped, false, 'restarted mic untouched');
    audio.stopMic();
  });

  await check('M3: stale mic failure cannot fail a restarted call', async () => {
    const firstMic = deferred<void>();
    let micCalls = 0;
    let stopMicCalls = 0;
    const fakeAudio: LiveCallAudio = {
      startMic: () => {
        micCalls += 1;
        return micCalls === 1 ? firstMic.promise : Promise.resolve();
      },
      stopMic: () => { stopMicCalls += 1; },
      playAudio: () => undefined,
      stopPlayback: () => undefined,
    };
    const errors: string[] = [];
    const states: string[] = [];
    let socket: {
      readyState: number;
      send: (d: string) => void;
      close: () => void;
      onopen: unknown; onmessage: ((ev: { data: string }) => void) | null;
      onerror: unknown; onclose: unknown;
    } | null = null;
    const client = new LiveCallClient(
      {
        onState: (s) => { states.push(s); },
        onUserTranscript: () => undefined,
        onAssistantTranscript: () => undefined,
        onLevel: () => undefined,
        onError: (m) => { errors.push(m); },
      },
      {
        audio: fakeAudio,
        origin: 'http://localhost',
        socketFactory: (() => {
          socket = {
            readyState: 1,
            send: () => undefined,
            close: () => undefined,
            onopen: null, onmessage: null, onerror: null, onclose: null,
          };
          return socket;
        }) as unknown as (url: string) => WebSocket,
      },
    );
    const firstStart = client.start();
    await sleep(10);
    client.end();
    const secondStart = client.start();
    await waitFor(() => socket !== null && socket.onmessage !== null, 'second socket');
    const readySocket = socket as { onmessage: ((ev: { data: string }) => void) | null } | null;
    readySocket?.onmessage?.({ data: JSON.stringify({ type: 'ready' }) });
    assert.strictEqual(await secondStart, true, 'second call listening');
    const stopsBefore = stopMicCalls;
    firstMic.reject(new Error('MIC_DENIED'));
    assert.strictEqual(await firstStart, false);
    await sleep(10);
    assert.deepStrictEqual(errors, [], 'no stale mic error surfaced');
    assert.strictEqual(client.currentState, 'listening');
    assert.strictEqual(stopMicCalls, stopsBefore, 'stale run did not stop the new mic');
    client.end();
  });

  // --- Source pins for wiring without a headless runtime ------------
  await check('M3/L4 wiring pins: prepare timeouts, VoiceInput generation, bridge/runner contracts', () => {
    const read = (rel: string): string => fs.readFileSync(path.join(HERE, rel), 'utf8');
    const voiceCall = read('../../../src/components/VoiceCall.tsx');
    assert.ok(voiceCall.includes('PREPARE_FETCH_TIMEOUT_MS'), 'prepare fetches time-bounded');
    assert.ok((voiceCall.match(/AbortSignal\.timeout\(PREPARE_FETCH_TIMEOUT_MS\)/g) ?? []).length >= 4,
      'every prepare fetch carries the timeout');
    const voiceInput = read('../../../src/components/VoiceInput.tsx');
    assert.ok(voiceInput.includes('startGenerationRef'), 'VoiceInput recorder generation guard');
    const bridge = read('../voiceTaskBridge.ts');
    assert.ok(bridge.includes('saved: false'), 'bridge returns not-saved on coded gate failure');
    assert.ok(bridge.includes('stillRunning'), 'bridge forwards stillRunning');
    const runner = read('../chatTurnRunner.ts');
    assert.ok(runner.includes('stillRunning'), 'runner exposes stillRunning');
    assert.ok(runner.includes('if (finished) return;'), 'runner drops post-timeout events');
  });

  console.log(`\nr2p2-s18-voice-fixes: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  if (failures.length > 0) {
    console.log('failures:');
    for (const f of failures) console.log(`  - ${f}`);
    process.exitCode = 1;
  }
}

/** Minimal browser globals for BrowserLiveCallAudio under Node. The
 * shared AudioContext is cached module-side, so the fake context is
 * installed once and reused; getUserMedia is swapped per scenario. */
let gumImpl: () => Promise<unknown> = () => Promise.reject(new Error('no gum'));
let browserInstalled = false;
function installFakeBrowser(gum: () => Promise<unknown>): void {
  gumImpl = gum;
  if (browserInstalled) return;
  browserInstalled = true;
  class FakeAudioContext {
    state = 'running';
    sampleRate = 48000;
    destination = {};
    audioWorklet = { addModule: () => Promise.resolve() };
    createMediaStreamSource(): { connect: () => void; disconnect: () => void } {
      return { connect: () => undefined, disconnect: () => undefined };
    }
    createGain(): { gain: { value: number }; connect: () => void; disconnect: () => void } {
      return { gain: { value: 0 }, connect: () => undefined, disconnect: () => undefined };
    }
    resume(): Promise<void> { return Promise.resolve(); }
  }
  class FakeAudioWorkletNode {
    port: { onmessage: unknown } = { onmessage: null };
    connect(): void { /* fake */ }
    disconnect(): void { /* fake */ }
  }
  const g = globalThis as unknown as Record<string, unknown>;
  g.window = { AudioContext: FakeAudioContext };
  g.AudioWorkletNode = FakeAudioWorkletNode;
  Object.defineProperty(globalThis, 'navigator', {
    value: { mediaDevices: { getUserMedia: () => gumImpl() } },
    configurable: true,
  });
}

main().catch((err: unknown) => {
  console.log(`ERROR: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exitCode = 1;
});
