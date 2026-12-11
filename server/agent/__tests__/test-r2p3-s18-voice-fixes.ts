// Pass 3 slice S18 (live voice) fix pins — R2-P3-S18-M1, L1..L5.
//
// Run: npx tsx server/agent/__tests__/test-r2p3-s18-voice-fixes.ts
// Exit 0 on pass, non-zero on failure. All fakes: no real key, no
// provider call (TTS keys are run-unique fakes, fetch is stubbed;
// keyState only ever sees those fakes). The transcribe route in
// server.ts has no headless runtime, so L2/L3's server.ts half is
// pinned by source assertions (the TTS half is behavioural).

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type WsWebSocket from 'ws';
import {
  VoiceLiveSession,
  type LiveConnectCallbacks,
  type LiveConnectFn,
  type LiveKeyStore,
  type LiveRecorder,
  type VoiceTurnExecutor,
} from '../voiceLive.ts';
import * as voiceLiveModule from '../voiceLive.ts';
import { speakText, TtsUpstreamError } from '../voiceTts.ts';
import { isKeyUsable } from '../keyState.ts';
import { runChatTurnAsText } from '../chatTurnRunner.ts';
import { splitSpeechChunks, TTS_SPEAK_CHUNK_CHARS } from '../../../src/components/voiceTtsPlayer.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`PASS ${name}`);
  } catch (err) {
    const detail = `${name}: ${err instanceof Error ? err.message : String(err)}`;
    failures.push(detail);
    console.log(`FAIL ${detail}`);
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
  session: VoiceLiveSession;
  callbacks: () => LiveConnectCallbacks;
  injections: string[];
  saved: SavedTurn[];
  frames: Array<Record<string, unknown>>;
  socket: { readyState: number; bufferedAmount: number };
  start: () => Promise<void>;
  say: (user: string, assistant?: string) => void;
  modelSay: (assistant: string, interrupted?: boolean) => void;
  modelAudio: (data: string) => void;
}

function makeHarness(executeTurn: VoiceTurnExecutor): Harness {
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
    bufferedAmount: 0,
    send: (data: string) => { frames.push(JSON.parse(data) as Record<string, unknown>); },
    close: () => undefined,
  };
  const session = new VoiceLiveSession(
    socket as unknown as WsWebSocket,
    {
      watchdogMs: 5000,
      retryDelaysMs: [10],
      listKeys: () => Promise.resolve(['s18p3-fake-key']),
      keyStore,
      connectLive,
      recorder,
      executeTurn,
      googleSub: null,
    },
    'chat-s18p3',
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
    socket,
    start: async () => {
      const started = session.start();
      await waitFor(() => callbacks !== null, 'connectLive called');
      getCallbacks().onmessage({ setupComplete: true });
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
    modelAudio: (data) => {
      getCallbacks().onmessage({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data } }] },
        },
      });
    },
  };
}

const RUN_ID = Date.now().toString(36);
const ttsKeyStore = {
  lease: () => Promise.resolve(true),
  release: () => Promise.resolve(),
};

async function main(): Promise<void> {
  // --- M1: audio backpressure --------------------------------------
  await check('M1: model audio dropped past the buffered cap; transcripts still sent', async () => {
    const cap = (voiceLiveModule as Record<string, unknown>).VOICE_LIVE_MAX_BUFFERED_AUDIO_BYTES;
    assert.strictEqual(cap, 2 * 1024 * 1024, 'exported audio backpressure cap is 2 MB');
    const h = makeHarness(() => Promise.resolve({ handled: false }));
    await h.start();
    // Under the cap: audio flows.
    h.modelAudio('AAAA');
    assert.strictEqual(h.frames.filter((f) => f.type === 'audio').length, 1, 'audio sent when socket drains');
    // Stalled client: backlog past the cap — audio is disposable.
    h.socket.bufferedAmount = 3 * 1024 * 1024;
    h.modelAudio('BBBB');
    h.modelAudio('CCCC');
    assert.strictEqual(h.frames.filter((f) => f.type === 'audio').length, 1,
      'audio dropped while bufferedAmount exceeds the cap');
    // Non-audio must never be dropped by the audio guard.
    h.modelSay('still here');
    assert.ok(
      h.frames.some((f) => f.type === 'transcript' && f.text === 'still here'),
      'transcript still forwarded behind a stalled socket',
    );
    // Drained again: audio resumes.
    h.socket.bufferedAmount = 0;
    h.modelAudio('DDDD');
    assert.strictEqual(h.frames.filter((f) => f.type === 'audio').length, 2, 'audio resumes after drain');
    await h.session.close('test-end');
  });

  // --- L1: barge-in / hang-up partial delivery fragments ------------
  await check('L1: barge-in partial AND remainder both excluded from the close save', async () => {
    const h = makeHarness(() => Promise.resolve({ handled: true, text: 'the result' }));
    await h.start();
    h.say('task one');
    await waitFor(() => h.injections.length >= 1, 'injection');
    h.modelSay('partial delivery', true);
    h.modelSay('rest of delivery');
    await h.session.close('test-end');
    const assistant = h.saved.map((s) => s.assistantText).join('\n');
    assert.ok(!assistant.includes('partial delivery'), 'barge-in fragment not double-recorded');
    assert.ok(!assistant.includes('rest of delivery'), 'remainder is the delivery — excluded');
    assert.ok(!h.saved.some((s) => s.userText.includes('task one')), 'executed user turn excluded');
  });

  await check('L1: hang-up mid-delivery fragment excluded from the close save', async () => {
    const h = makeHarness((req) => Promise.resolve(
      req.text.includes('greeting') ? { handled: false } : { handled: true, text: 'the result' },
    ));
    await h.start();
    h.say('greeting hello', 'hello there');
    await sleep(20);
    h.say('task two');
    await waitFor(() => h.injections.length >= 1, 'injection');
    // Delivery in progress (pending, not yet flushed) at hang-up.
    h.callbacks().onmessage({
      serverContent: { outputTranscription: { text: 'delivery in progress' } },
    });
    await h.session.close('test-end');
    assert.strictEqual(h.saved.length, 1, 'one close save');
    assert.strictEqual(h.saved[0]?.userText, 'greeting hello');
    assert.strictEqual(h.saved[0]?.assistantText, 'hello there',
      'mid-delivery fragment not double-recorded; greeting kept');
  });

  // --- L2: deadline abort must not park a healthy TTS key -----------
  await check('L2: attempt with too little budget left never starts; key stays usable', async () => {
    const key = `s18p3-lowbudget-${RUN_ID}`;
    let fetched = false;
    const fetchImpl = (() => {
      fetched = true;
      return Promise.reject(new Error('must not fetch'));
    }) as unknown as typeof fetch;
    const keepAlive = setInterval(() => undefined, 1000);
    try {
      await assert.rejects(
        speakText('hello', {
          keys: [key],
          fetchImpl,
          keyStore: ttsKeyStore,
          overallTimeoutMs: 400,
          // Scan eats 350 ms of the 400 ms budget — 50 ms left is
          // not a real attempt budget.
          keyUsable: () => sleep(350).then(() => true),
        }),
        (err: unknown) => err instanceof TtsUpstreamError && /timed out/.test(err.message),
      );
    } finally {
      clearInterval(keepAlive);
    }
    assert.strictEqual(fetched, false, 'no attempt started on a near-zero budget');
    assert.strictEqual(await isKeyUsable('gemini', key), true, 'healthy key not parked');
  });

  await check('L2: deadline abort of a stalled attempt does not park the key', async () => {
    const key = `s18p3-stalled-${RUN_ID}`;
    let fetchCalls = 0;
    const hangingFetch = ((_input: unknown, init?: { signal?: AbortSignal }) => {
      fetchCalls += 1;
      return new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(new DOMException('aborted', 'AbortError'));
          return;
        }
        signal?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'));
        }, { once: true });
      });
    }) as unknown as typeof fetch;
    const keepAlive = setInterval(() => undefined, 1000);
    try {
      await assert.rejects(
        speakText('hello', {
          keys: [key],
          fetchImpl: hangingFetch,
          keyStore: ttsKeyStore,
          overallTimeoutMs: 300,
        }),
        (err: unknown) => err instanceof TtsUpstreamError && /timed out/.test(err.message),
      );
    } finally {
      clearInterval(keepAlive);
    }
    assert.strictEqual(fetchCalls, 1, 'attempt started with a real budget, aborted at deadline');
    assert.strictEqual(await isKeyUsable('gemini', key), true,
      'self-inflicted deadline abort is not a key failure');
  });

  // --- L2/L3 server.ts half: source pins (no headless route runtime)
  await check('L2/L3: transcribe min-budget, deadline-abort accounting, 401 failover pins', () => {
    const server = fs.readFileSync(path.join(HERE, '../../../server.ts'), 'utf8');
    assert.ok(server.includes('TRANSCRIBE_MIN_ATTEMPT_BUDGET_MS'),
      'transcribe refuses near-zero-budget attempts');
    assert.ok(server.includes('r.status === 401 || r.status === 429 || r.status >= 500'),
      'transcribe fails over on 401 like 429/5xx');
    // The deadline-abort branch must skip recordKeyFailure: pin the
    // guard text the fix introduces.
    assert.ok(server.includes('deadlineAbort'),
      'transcribe distinguishes deadline abort from provider failure');
  });

  // --- L5: handle resolving without res.end() ------------------------
  await check('L5: fulfilment without end() resolves with accumulated text, finish handlers run', async () => {
    let finishRan = false;
    const handleTurn = (_req: unknown, res: {
      on: (event: string, fn: () => void) => unknown;
      write: (chunk: string) => void;
    }): Promise<void> => {
      res.on('finish', () => { finishRan = true; });
      res.write(`data: ${JSON.stringify({ type: 'done', fullText: 'built it' })}\n`);
      return Promise.resolve(); // resolves WITHOUT res.end()
    };
    const result = await Promise.race([
      runChatTurnAsText(
        { messages: [] } as never,
        { timeoutMs: 0, handleTurn: handleTurn as never },
      ),
      sleep(2000).then(() => { throw new Error('caller hung on end-less fulfilment'); }),
    ]);
    assert.strictEqual(result.text, 'built it', 'accumulated text kept, no false timeout');
    assert.strictEqual(result.error, undefined);
    assert.strictEqual(finishRan, true, 'finish handlers ran');
  });

  // --- L4: splitSpeechChunks cap clamp (last: pre-fix it hangs) -----
  await check('L4: non-positive/NaN cap clamps to the default instead of looping', () => {
    const text = 'a'.repeat(9000);
    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const chunks = splitSpeechChunks(text, bad);
      assert.strictEqual(chunks.length, 2, `cap ${String(bad)} clamps to ${String(TTS_SPEAK_CHUNK_CHARS)}`);
      assert.ok(chunks.every((c) => c.length <= TTS_SPEAK_CHUNK_CHARS && c.length > 0));
    }
    assert.deepStrictEqual(splitSpeechChunks('hello world', 0), ['hello world']);
    // A valid small cap still splits at that cap.
    const small = splitSpeechChunks('one two three four', 5);
    assert.ok(small.length > 1 && small.every((c) => c.length <= 5 && c.length > 0));
  });

  console.log(`\nr2p3-s18-voice-fixes: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  if (failures.length > 0) {
    console.log('failures:');
    for (const f of failures) console.log(`  - ${f}`);
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.log(`ERROR: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exitCode = 1;
});
