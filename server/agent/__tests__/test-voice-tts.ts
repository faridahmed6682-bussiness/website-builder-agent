// Voice TTS tests — POST /api/voice/speak (Slice 1 of voice calling).
//
// Run: npx tsx server/agent/__tests__/test-voice-tts.ts
// Exit 0 on pass, non-zero on failure.
//
// Pins server/agent/voiceTts.ts against a stubbed Gemini fetch (no real
// Google call, no real key): the Gemini key pool is iterated Groq-style,
//   - first key 429 -> second key 200 (failover, exactly one success)
//   - first key 401 -> second key 200 (bad key parked, not retried)
//   - all keys 500 on the primary model -> fallback model succeeds
//   - all keys 429 on both models -> 429, four attempts, no success
//   - no keys / empty text / unknown voice -> 400
//   - one successful call makes exactly one upstream request
// and the Express handler end-to-end (real local HTTP, stubbed Gemini):
//   - 200 with base64 PCM audio + metadata, no key material anywhere in
//     the response body
//   - {} -> 400, unknown voice -> 400
//   - conversationId + userText accepted (voice turn recorded best-effort)
//
// Key-state assertions read the real keyState store (data/key-state.json,
// gitignored); every check uses distinct fake keys, so no real key state
// is ever touched. No key VALUE is ever asserted on or printed.

import assert from 'node:assert';
import express from 'express';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { speakText, handleVoiceSpeak, TtsUpstreamError, TTS_VOICES, TTS_PRIMARY_MODEL, TTS_FALLBACK_MODEL, TTS_MODELS, type TtsKeyStore } from '../voiceTts.ts';
import { getKeyState, resetKeyStateCacheForTests } from '../keyState.ts';
import { ensureSessionAccess } from '../sessionOwnership.ts';
import { registerPairing, adoptOwnerPairing } from '../pairingRegistry.ts';
for (const id of ['tts-owner-pairing', 'some-other-pairing', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa']) { registerPairing(id); adoptOwnerPairing(id); }

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

// ---- Stubbed Gemini fetch -------------------------------------------------
const realFetch = globalThis.fetch;
/** Scripted Gemini responses, consumed in call order. */
let scripted: Response[] = [];
/** Gemini URLs actually called, in order (key + model visible in each). */
const calledUrls: string[] = [];
/** Pass1 A08-10: keys travel in the x-goog-api-key header, not the URL. */
const calledKeys: string[] = [];

const stubFetch: typeof fetch = async (input, init) => {
  const url =
    typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  // The handler end-to-end check talks real HTTP on localhost.
  if (url.startsWith('http://127.0.0.1') || url.startsWith('http://localhost')) {
    return realFetch(input);
  }
  calledUrls.push(url);
  calledKeys.push(new Headers(init?.headers).get('x-goog-api-key') ?? '');
  const next = scripted.shift();
  if (!next) throw new Error(`no scripted Gemini response left for ${url}`);
  return next;
};

function geminiAudioResponse(audioB64: string): Response {
  return new Response(
    JSON.stringify({
      candidates: [
        {
          content: {
            parts: [
              {
                inlineData: {
                  mimeType: 'audio/L16;codec=pcm;rate=24000',
                  data: audioB64,
                },
              },
            ],
          },
        },
      ],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function geminiErrorResponse(status: number, message: string): Response {
  return new Response(JSON.stringify({ error: { code: status, message } }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// Run-unique fake keys: keyState persists to data/key-state.json, so a
// second run must not inherit the first run's parks (a 401-parked key
// would be skipped as unusable and the failover assertions would fail).
const RUN_ID = Date.now().toString(36);
const fakeKey = (name: string): string => name + '-' + RUN_ID;

const FAKE_AUDIO_B64 = Buffer.from(new Int16Array([0, 1000, -1000, 0]).buffer).toString('base64');

async function main(): Promise<void> {
  resetKeyStateCacheForTests();
  const savedGeminiKeys = process.env.GEMINI_API_KEYS;
  const savedGeminiKey = process.env.GEMINI_API_KEY;
  globalThis.fetch = stubFetch;
  try {
    // 1. First key 429 -> second key 200: failover, exactly one success.
    await check('429 on first key fails over to second key', async () => {
      scripted = [
        geminiErrorResponse(429, 'Quota exceeded.'),
        geminiAudioResponse(FAKE_AUDIO_B64),
      ];
      calledUrls.length = 0; calledKeys.length = 0;
      const result = await speakText('হ্যালো', {
        keys: [fakeKey('tts-key-a1'), fakeKey('tts-key-a2')],
        fetchImpl: stubFetch,
      });
      assert.strictEqual(result.audioBase64, FAKE_AUDIO_B64);
      assert.strictEqual(result.model, 'gemini-3.8-flash-tts');
      assert.strictEqual(result.sampleRateHz, 24000);
      assert.strictEqual(calledUrls.length, 2);
      assert.ok(calledKeys[0] === fakeKey('tts-key-a1'), 'first attempt uses key 1');
      assert.ok(calledKeys[1] === fakeKey('tts-key-a2'), 'second attempt uses key 2');
      const parked = await getKeyState('gemini', fakeKey('tts-key-a1'));
      assert.strictEqual(parked?.status, 'cooldown');
    });

    // 2. First key 401 -> second key 200: bad key disabled, not retried.
    // R2-F05: a 401 means the key itself is invalid — TTS permanently
    // disables it like the chat path (router Phase 4A), not a 24 h park.
    await check('401 on first key disables it and fails over', async () => {
      scripted = [
        geminiErrorResponse(401, 'API key not valid.'),
        geminiAudioResponse(FAKE_AUDIO_B64),
      ];
      calledUrls.length = 0; calledKeys.length = 0;
      const result = await speakText('হ্যালো', {
        keys: [fakeKey('tts-key-b1'), fakeKey('tts-key-b2')],
        fetchImpl: stubFetch,
      });
      assert.strictEqual(result.audioBase64, FAKE_AUDIO_B64);
      assert.strictEqual(calledUrls.length, 2);
      assert.ok(calledKeys[0] === fakeKey('tts-key-b1'));
      assert.ok(calledKeys[1] === fakeKey('tts-key-b2'));
      const parked = await getKeyState('gemini', fakeKey('tts-key-b1'));
      assert.strictEqual(parked?.status, 'disabled');
    });

    // 3. Primary model 500 on every key -> fallback model succeeds.
    await check('500 on primary model falls back to second TTS model', async () => {
      scripted = [
        geminiErrorResponse(500, 'Internal error.'),
        geminiErrorResponse(500, 'Internal error.'),
        geminiAudioResponse(FAKE_AUDIO_B64),
      ];
      calledUrls.length = 0; calledKeys.length = 0;
      const result = await speakText('হ্যালো', {
        keys: [fakeKey('tts-key-d1'), fakeKey('tts-key-d2')],
        fetchImpl: stubFetch,
      });
      assert.strictEqual(result.model, 'gemini-3.8-flash-lite-tts');
      assert.strictEqual(calledUrls.length, 3);
      assert.ok(calledUrls[0].includes('gemini-3.8-flash-tts'));
      assert.ok(calledUrls[2].includes('gemini-3.8-flash-lite-tts'));
    });

    // 4. All keys 429 on both models -> 429 after four attempts.
    await check('all keys 429 on both models throws 429', async () => {
      scripted = [
        geminiErrorResponse(429, 'Quota exceeded.'),
        geminiErrorResponse(429, 'Quota exceeded.'),
        geminiErrorResponse(429, 'Quota exceeded.'),
        geminiErrorResponse(429, 'Quota exceeded.'),
      ];
      calledUrls.length = 0; calledKeys.length = 0;
      let caught: unknown = null;
      try {
        await speakText('হ্যালো', {
          keys: [fakeKey('tts-key-c1'), fakeKey('tts-key-c2')],
          fetchImpl: stubFetch,
        });
      } catch (err: unknown) {
        caught = err;
      }
      assert.ok(caught instanceof TtsUpstreamError, 'throws TtsUpstreamError');
      assert.strictEqual(caught.status, 429);
      assert.strictEqual(calledUrls.length, 4);
    });

    // 4b. C4: 404 on the primary model skips the remaining keys on that
    // model (model-level failure) and the fallback model still succeeds —
    // exactly 2 upstream calls, second key on the primary never tried.
    await check('404 on primary model skips remaining keys, fallback succeeds', async () => {
      scripted = [
        geminiErrorResponse(404, 'Model not found.'),
        geminiAudioResponse(FAKE_AUDIO_B64),
      ];
      calledUrls.length = 0; calledKeys.length = 0;
      const result = await speakText('হ্যালো', {
        keys: [fakeKey('tts-key-g1'), fakeKey('tts-key-g2')],
        fetchImpl: stubFetch,
      });
      assert.strictEqual(result.audioBase64, FAKE_AUDIO_B64);
      assert.strictEqual(result.model, 'gemini-3.8-flash-lite-tts');
      assert.strictEqual(calledUrls.length, 2);
      assert.ok(calledUrls[0].includes('gemini-3.8-flash-tts'));
      assert.ok(calledKeys[0] === fakeKey('tts-key-g1'));
      assert.ok(calledUrls[1].includes('gemini-3.8-flash-lite-tts'));
      assert.ok(!calledKeys.includes(fakeKey('tts-key-g2')), 'second key must never be tried on the retired model');
      assert.ok(!calledUrls.some((u) => u.includes('key=')), 'no key in any URL (pass1 A08-10)');
    });

    // 4c. C4: 404 on BOTH models -> distinct "voice model retired" error,
    // one attempt per model (not one per key per model).
    await check('404 on both models throws a distinct retired-model error', async () => {
      scripted = [
        geminiErrorResponse(404, 'Model not found.'),
        geminiErrorResponse(404, 'Model not found.'),
      ];
      calledUrls.length = 0; calledKeys.length = 0;
      let caught: unknown = null;
      try {
        await speakText('হ্যালো', {
          keys: [fakeKey('tts-key-h1'), fakeKey('tts-key-h2')],
          fetchImpl: stubFetch,
        });
      } catch (err: unknown) {
        caught = err;
      }
      assert.ok(caught instanceof TtsUpstreamError, 'throws TtsUpstreamError');
      assert.strictEqual(caught.status, 502);
      assert.ok(/retired/i.test(caught.message), `error must say the model is retired, got: ${caught.message}`);
      assert.strictEqual(calledUrls.length, 2, 'one attempt per model, not per key');
    });

    // 4d. R1 voice L8: primary 404s (retired) and the fallback ends in
    // 429 — the retired-model signal must win over the 429, not the
    // other way round (the old order rethrew the 429 first and the
    // retired-model diagnosis was lost).
    await check('retired primary + fallback 429 throws the retired-model error, not 429', async () => {
      scripted = [
        geminiErrorResponse(404, 'Model not found.'),
        geminiErrorResponse(429, 'Quota exceeded.'),
        geminiErrorResponse(429, 'Quota exceeded.'),
      ];
      calledUrls.length = 0; calledKeys.length = 0;
      let caught: unknown = null;
      try {
        await speakText('হ্যালো', {
          keys: [fakeKey('tts-key-r1'), fakeKey('tts-key-r2')],
          fetchImpl: stubFetch,
        });
      } catch (err: unknown) {
        caught = err;
      }
      assert.ok(caught instanceof TtsUpstreamError, 'throws TtsUpstreamError');
      assert.strictEqual(caught.status, 502, 'retired wins over 429 (502, not 429)');
      assert.ok(/retired/i.test(caught.message), `error must say the model is retired, got: ${caught.message}`);
      assert.ok(caught.message.includes('gemini-3.8-flash-tts'), 'error must name the retired model');
      assert.strictEqual(calledUrls.length, 3, 'one attempt on the retired primary + two on the fallback');
    });

    // 4e. C4/L88: the voice allowlist holds all 30 prebuilt voices —
    // Zephyr, Orus and Achernar were missing before this fix.
    await check('voice allowlist holds all 30 prebuilt voices incl. Zephyr, Orus, Achernar', async () => {
      assert.strictEqual(TTS_VOICES.size, 30, `expected 30 voices, got ${String(TTS_VOICES.size)}`);
      for (const name of ['Zephyr', 'Orus', 'Achernar', 'Kore']) {
        assert.ok(TTS_VOICES.has(name), `allowlist must include ${name}`);
      }
      assert.strictEqual(TTS_PRIMARY_MODEL, 'gemini-3.8-flash-tts');
      assert.strictEqual(TTS_FALLBACK_MODEL, 'gemini-3.8-flash-lite-tts');
      scripted = [geminiAudioResponse(FAKE_AUDIO_B64)];
      calledUrls.length = 0; calledKeys.length = 0;
      const result = await speakText('হ্যালো', {
        keys: [fakeKey('tts-key-i1')],
        voice: 'Zephyr',
        fetchImpl: stubFetch,
      });
      assert.strictEqual(result.voice, 'Zephyr');
      assert.strictEqual(calledUrls.length, 1);
    });

    // 4e. Free-models-live audit: the TTS chain is EXACTLY the two 3.8
    //     GA ids, in order — and neither retired preview TTS id appears
    //     anywhere in it (both shut down 18 Dec 2026).
    await check('TTS chain is exactly the two 3.8 ids, no retired TTS id', async () => {
      // Pure-constant assertions, but the check helper takes an async fn.
      await Promise.resolve();
      assert.deepStrictEqual([...TTS_MODELS], [
        'gemini-3.8-flash-tts',
        'gemini-3.8-flash-lite-tts',
      ]);
      assert.strictEqual(TTS_PRIMARY_MODEL, 'gemini-3.8-flash-tts');
      assert.strictEqual(TTS_FALLBACK_MODEL, 'gemini-3.8-flash-lite-tts');
      for (const retired of ['gemini-3.1-flash-tts-preview', 'gemini-2.5-flash-preview-tts']) {
        assert.ok(!TTS_MODELS.includes(retired), `retired TTS id must not appear: ${retired}`);
      }
    });

    // 5. One successful call makes exactly one upstream request.
    await check('first key success makes exactly one upstream request', async () => {
      scripted = [geminiAudioResponse(FAKE_AUDIO_B64)];
      calledUrls.length = 0; calledKeys.length = 0;
      const result = await speakText('হ্যালো', {
        keys: [fakeKey('tts-key-e1'), fakeKey('tts-key-e2')],
        fetchImpl: stubFetch,
      });
      assert.strictEqual(result.audioBase64, FAKE_AUDIO_B64);
      assert.strictEqual(calledUrls.length, 1);
      assert.ok(calledKeys[0] === fakeKey('tts-key-e1'));
    });

    // 6. No keys / empty text / unknown voice -> 400, no upstream call.
    await check('no keys throws 400 without calling Gemini', async () => {
      scripted = [];
      calledUrls.length = 0; calledKeys.length = 0;
      let caught: unknown = null;
      try {
        await speakText('হ্যালো', { keys: [], fetchImpl: stubFetch });
      } catch (err: unknown) {
        caught = err;
      }
      assert.ok(caught instanceof TtsUpstreamError);
      assert.strictEqual(caught.status, 400);
      assert.strictEqual(calledUrls.length, 0);
    });

    await check('empty text throws 400', async () => {
      let caught: unknown = null;
      try {
        await speakText('   ', { keys: [fakeKey('tts-key-f1')], fetchImpl: stubFetch });
      } catch (err: unknown) {
        caught = err;
      }
      assert.ok(caught instanceof TtsUpstreamError);
      assert.strictEqual(caught.status, 400);
    });

    await check('unknown voice throws 400', async () => {
      let caught: unknown = null;
      try {
        await speakText('হ্যালো', {
          keys: [fakeKey('tts-key-f1')],
          voice: 'NotARealVoice',
          fetchImpl: stubFetch,
        });
      } catch (err: unknown) {
        caught = err;
      }
      assert.ok(caught instanceof TtsUpstreamError);
      assert.strictEqual(caught.status, 400);
    });

    // 7. Handler end-to-end over real local HTTP (stubbed Gemini).
    await check('handler returns audio, no key material in the response', async () => {
      process.env.GEMINI_API_KEYS = fakeKey('handler-key-1');
      process.env.GEMINI_API_KEY = '';
      scripted = [geminiAudioResponse(FAKE_AUDIO_B64)];
      calledUrls.length = 0; calledKeys.length = 0;
      const app = express();
      app.use(express.json());
      app.post('/api/voice/speak', (req, res) => {
        void handleVoiceSpeak(req, res, { ownerKey: 'tts-owner-pairing' });
      });
      const server = createHttpServer(app);
      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          resolve();
        });
      });
      try {
        const port = (server.address() as AddressInfo).port;
        const base = `http://127.0.0.1:${String(port)}`;
        const res = await realFetch(`${base}/api/voice/speak`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: 'হ্যালো, আমি শুনছি।',
            conversationId: 'test-chat-tts',
            userText: 'হ্যালো বলো',
          }),
        });
        assert.strictEqual(res.status, 200);
        const body: unknown = await res.json();
        assert.strictEqual(asString(isRecord(body) ? body.audio : undefined), FAKE_AUDIO_B64);
        assert.strictEqual(
          isRecord(body) ? body.sampleRateHz : undefined,
          24000,
        );
        assert.strictEqual(
          isRecord(body) ? body.format : undefined,
          'pcm16',
        );
        assert.ok(
          !JSON.stringify(body).includes(fakeKey('handler-key-1')),
          'response must never contain a key',
        );

        const empty = await realFetch(`${base}/api/voice/speak`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        assert.strictEqual(empty.status, 400);

        const badVoice = await realFetch(`${base}/api/voice/speak`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: 'hi', voice: 'Nope' }),
        });
        assert.strictEqual(badVoice.status, 400);
      } finally {
        await new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        });
      }
    });

    // 8. Audit A20 M75: each TTS attempt leases its key and releases it
    //    right after — and a key held by another holder is skipped, not
    //    shared with a live call.
    await check('TTS leases the attempted key and releases it after success', async () => {
      scripted = [geminiAudioResponse(FAKE_AUDIO_B64)];
      calledUrls.length = 0; calledKeys.length = 0;
      const leases: Array<{ key: string; holder: string }> = [];
      const releases: Array<{ key: string; holder: string }> = [];
      const keyStore: TtsKeyStore = {
        lease: (key, holder) => {
          leases.push({ key, holder });
          return Promise.resolve(true);
        },
        release: (key, holder) => {
          releases.push({ key, holder });
          return Promise.resolve();
        },
      };
      const result = await speakText('হ্যালো', {
        keys: [fakeKey('tts-key-g1')],
        fetchImpl: stubFetch,
        keyStore,
      });
      assert.strictEqual(result.audioBase64, FAKE_AUDIO_B64);
      assert.strictEqual(leases.length, 1);
      assert.strictEqual(leases[0]?.key, fakeKey('tts-key-g1'));
      assert.strictEqual(releases.length, 1);
      assert.strictEqual(releases[0]?.key, fakeKey('tts-key-g1'));
      assert.strictEqual(releases[0]?.holder, leases[0]?.holder);
    });

    await check('TTS skips a key leased by another holder (negative control)', async () => {
      scripted = [geminiAudioResponse(FAKE_AUDIO_B64)];
      calledUrls.length = 0; calledKeys.length = 0;
      const leasedKeys = new Set<string>();
      const keyStore: TtsKeyStore = {
        lease: (key) => {
          // key-h1 is held by a live call — the lease must fail.
          if (key === fakeKey('tts-key-h1')) return Promise.resolve(false);
          leasedKeys.add(key);
          return Promise.resolve(true);
        },
        release: (key) => {
          leasedKeys.delete(key);
          return Promise.resolve();
        },
      };
      const result = await speakText('হ্যালো', {
        keys: [fakeKey('tts-key-h1'), fakeKey('tts-key-h2')],
        fetchImpl: stubFetch,
        keyStore,
      });
      assert.strictEqual(result.audioBase64, FAKE_AUDIO_B64);
      assert.strictEqual(calledUrls.length, 1);
      assert.ok(calledKeys[0] === fakeKey('tts-key-h2'), 'only the free key is tried');
      assert.ok(calledKeys[0] !== fakeKey('tts-key-h1'), 'held key is never called');
      assert.strictEqual(leasedKeys.size, 0, 'lease released after the attempt');
    });

    // 9. Audit A20 M76: a stalled upstream aborts at the overall deadline
    //    instead of stacking 60 s attempts — the call must fail in well
    //    under the old worst case.
    await check('overall failover deadline aborts a stalled upstream', async () => {
      let fetchCalls = 0;
      const hangingFetch: typeof fetch = (_input, init) => {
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
      };
      // AbortSignal.timeout() timers are UNREFED — they never fire once
      // the Node event loop empties, so awaiting a hung fetch with no
      // other live handle exits the test process before the deadline.
      // Hold the loop open for the await (production is unaffected: the
      // HTTP server holds the loop open there).
      const keepAlive = setInterval(() => undefined, 1000);
      const startedAt = Date.now();
      let caught: unknown = null;
      try {
        await speakText('হ্যালো', {
          keys: [fakeKey('tts-key-i1'), fakeKey('tts-key-i2')],
          fetchImpl: hangingFetch,
          overallTimeoutMs: 300,
        });
      } catch (err: unknown) {
        caught = err;
      } finally {
        clearInterval(keepAlive);
      }
      const elapsed = Date.now() - startedAt;
      assert.ok(caught instanceof TtsUpstreamError, 'throws TtsUpstreamError');
      assert.strictEqual(caught.status, 502);
      assert.ok(elapsed < 5000, `deadline respected (elapsed ${String(elapsed)}ms, not minutes)`);
      assert.strictEqual(fetchCalls, 1, 'no second attempt starts past the deadline');
    });

    // 10. Audit A20 H35: the handler binds the conversationId to the
    //     caller's pairing before recording — a foreign id is dropped
    //     (audio still returns 200), an own id is recorded.
    await check('handler drops a foreign conversationId, records an own one', async () => {
      process.env.GEMINI_API_KEYS = fakeKey('handler-key-2');
      process.env.GEMINI_API_KEY = '';
      const recorded: Array<{ conversationId: string; userText: string; ownerKey?: string }> = [];
      const app = express();
      app.use(express.json());
      app.post('/api/voice/speak', (req, res) => {
        void handleVoiceSpeak(req, res, {
          ownerKey: 'some-other-pairing',
          recordTurn: (conversationId, turn, ownerKey) => {
            recorded.push({ conversationId, userText: turn.userText, ownerKey });
            return Promise.resolve();
          },
        });
      });
      app.post('/api/voice/speak-own', (req, res) => {
        void handleVoiceSpeak(req, res, {
          ownerKey: 'tts-owner-pairing',
          recordTurn: (conversationId, turn, ownerKey) => {
            recorded.push({ conversationId, userText: turn.userText, ownerKey });
            return Promise.resolve();
          },
        });
      });
      app.post('/api/voice/speak-paired', (req, res) => {
        void handleVoiceSpeak(req, res, {
          ownerKey: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          recordTurn: (conversationId, turn, ownerKey) => {
            recorded.push({ conversationId, userText: turn.userText, ownerKey });
            return Promise.resolve();
          },
        });
      });
      const server = createHttpServer(app);
      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          resolve();
        });
      });
      try {
        const port = (server.address() as AddressInfo).port;
        const base = `http://127.0.0.1:${String(port)}`;
        // Foreign: 'default' belongs to legacy only — a non-legacy caller
        // must never record into it.
        scripted = [geminiAudioResponse(FAKE_AUDIO_B64)];
        const foreign = await realFetch(`${base}/api/voice/speak`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: 'হ্যালো', conversationId: 'default', userText: 'হ্যালো বলো' }),
        });
        assert.strictEqual(foreign.status, 200);
        assert.strictEqual(recorded.length, 0, 'foreign conversationId is dropped, not recorded');
        // Own: legacy caller recording into 'default' is allowed.
        scripted = [geminiAudioResponse(FAKE_AUDIO_B64)];
        const own = await realFetch(`${base}/api/voice/speak-own`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: 'হ্যালো', conversationId: 'voice-tts-owner-pairing', userText: 'হ্যালো বলো' }),
        });
        assert.strictEqual(own.status, 200);
        assert.strictEqual(recorded.length, 1);
        assert.strictEqual(recorded[0]?.conversationId, 'voice-tts-owner-pairing');
        assert.strictEqual(recorded[0]?.userText, 'হ্যালো বলো');
        assert.strictEqual(recorded[0]?.ownerKey, 'tts-owner-pairing');
        // Pass1 A08-08: voice bind no longer first-use claims — the
        // chat must already be owned by the pairing (as after a typed
        // turn) for the record to land.
        ensureSessionAccess('chat-paired-tts', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
        // Paired owner: the handler forwards the pairing's owner key with
        // the record (H35, two layers) — the merge branch's recordChatTurn
        // refuses a paired owner's conversation when no owner is passed
        // (it defaults to 'legacy'), so the forward is what keeps a
        // paired caller's TTS turn recorded.
        scripted = [geminiAudioResponse(FAKE_AUDIO_B64)];
        const paired = await realFetch(`${base}/api/voice/speak-paired`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: 'হ্যালো', conversationId: 'chat-paired-tts', userText: 'হ্যালো বলো' }),
        });
        assert.strictEqual(paired.status, 200);
        assert.strictEqual(recorded.length, 2);
        assert.strictEqual(recorded[1]?.conversationId, 'chat-paired-tts');
        assert.strictEqual(recorded[1]?.ownerKey, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
      } finally {
        await new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        });
      }
    });

    // 11. R1 voice L7: a chunked client reply sends recordText (the FULL
    // reply) with the first chunk — the handler records the whole reply
    // once, not just the spoken chunk and never once per chunk.
    await check('handler records recordText (full reply) instead of the chunk', async () => {
      process.env.GEMINI_API_KEYS = fakeKey('handler-key-3');
      process.env.GEMINI_API_KEY = '';
      const recorded: Array<{ conversationId: string; userText: string; assistantText: string }> = [];
      const app = express();
      app.use(express.json());
      app.post('/api/voice/speak', (req, res) => {
        void handleVoiceSpeak(req, res, {
          ownerKey: 'tts-owner-pairing',
          recordTurn: (conversationId, turn) => {
            recorded.push({ conversationId, userText: turn.userText, assistantText: turn.assistantText });
            return Promise.resolve();
          },
        });
      });
      const server = createHttpServer(app);
      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          resolve();
        });
      });
      try {
        const port = (server.address() as AddressInfo).port;
        scripted = [geminiAudioResponse(FAKE_AUDIO_B64)];
        const res = await realFetch(`http://127.0.0.1:${String(port)}/api/voice/speak`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: 'first chunk of a long reply',
            conversationId: 'voice-tts-owner-pairing',
            userText: 'লম্বা উত্তর দাও',
            recordText: 'first chunk of a long reply, continued in the second chunk, and finished here',
          }),
        });
        assert.strictEqual(res.status, 200);
        assert.strictEqual(recorded.length, 1, 'exactly one record per reply');
        assert.strictEqual(
          recorded[0]?.assistantText,
          'first chunk of a long reply, continued in the second chunk, and finished here',
          'the record holds the full reply, not the chunk',
        );
        assert.strictEqual(recorded[0]?.userText, 'লম্বা উত্তর দাও');
      } finally {
        await new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        });
      }
    });
  } finally {
    globalThis.fetch = realFetch;
    if (savedGeminiKeys === undefined) delete process.env.GEMINI_API_KEYS;
    else process.env.GEMINI_API_KEYS = savedGeminiKeys;
    if (savedGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = savedGeminiKey;
  }

  if (failures.length) {
    console.error(`\nFAIL: ${String(failures.length)} of ${String(checks)} voice-tts checks failed:`);
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log(`PASS: ${String(checks)} voice-tts checks passed.`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
