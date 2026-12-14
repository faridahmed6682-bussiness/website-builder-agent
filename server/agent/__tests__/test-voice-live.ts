// Voice Live proxy tests — Slice B of the website-builder site calling system.
//
// Run: npx tsx server/agent/__tests__/test-voice-live.ts
// Exit 0 on pass, non-zero on failure.
//
// Pins server/agent/voiceLive.ts against a stubbed Google Live socket (no
// real Google call, no real key, no file writes — key store, key list, Live
// connect and both recorders are injected fakes):
//   - 20 s setup watchdog fires (short watchdog in-test) -> error +
//     fallback to push-to-talk, lease released, nothing recorded
//   - key failover on 429: first key parked, second key opens the session
//   - lease released on client disconnect, Live session closed
//   - transcript recorded once via saveTurn (chat history) + recordTurn
//     (per-chat memory), with the conversationId from the WS URL
//   - audio relay both ways (16 kHz PCM up, model audio down) + barge-in
//   - upgrade auth: cookie or ?token= opens, missing/wrong token gets an
//     accepted upgrade closed at once with 4401 (unauthenticated) —
//     R2 voice N3: a browser WebSocket cannot see an HTTP 401, so the
//     distinct close code is the client's retry-with-token signal
//   - session cap: over-cap connections get a pre-close pool-full error +
//     close 1013 (never a bare 503); the GLOBAL cap binds across pairings
//   - lease heartbeat re-leases the held key while live, stops on close
//   - no keys configured ('no-keys') vs keys exist but unusable
//     ('keys-unavailable') are distinct errors
//   - model audio emits speaking:true, turn-complete clears it; final
//     transcripts carry turnId dedupe keys
//   - no key value ever appears in any message sent to the browser
//
// The browser side is a real `ws` client over a real local HTTP server, so
// the upgrade routing, auth check and cap are exercised end to end.

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { initServerAuth } from '../../auth.ts';
import { registerPairing } from '../pairingRegistry.ts';
import { ensureSessionAccess } from '../sessionOwnership.ts';
import {
  attachVoiceLive,
  activeVoiceLiveCount,
  closeAllVoiceLiveSessions,
  appendCappedTranscript,
  voiceTurnId,
  VOICE_LIVE_MODELS,
  VOICE_TRANSCRIBE_LIVE_MODELS,
  type LiveConnectCallbacks,
  type LiveConnectFn,
  type LiveKeyStore,
  type LiveRecorder,
  type LiveSessionHandle,
  type VoiceLiveOptions,
} from '../voiceLive.ts';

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

async function waitFor(
  cond: () => boolean,
  timeoutMs = 5000,
  label = 'condition',
): Promise<void> {
  const started = Date.now();
  while (!cond()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------
class FakeKeyStore implements LiveKeyStore {
  leased = new Map<string, string>();
  leaseCalls: Array<{ key: string; holder: string }> = [];
  failures: Array<{ key: string; status?: number; message?: string | null }> = [];
  successes: string[] = [];
  usableKeys: Set<string>;
  overBudgetKeys = new Set<string>();

  constructor(keys: string[]) {
    this.usableKeys = new Set(keys);
  }

  isUsable(key: string): Promise<boolean> {
    return Promise.resolve(this.usableKeys.has(key));
  }

  isOverBudget(key: string): Promise<boolean> {
    return Promise.resolve(this.overBudgetKeys.has(key));
  }

  lease(key: string, holder: string): Promise<boolean> {
    this.leaseCalls.push({ key, holder });
    const held = this.leased.get(key);
    if (held && held !== holder) return Promise.resolve(false);
    this.leased.set(key, holder);
    return Promise.resolve(true);
  }

  release(key: string, holder: string): Promise<void> {
    if (this.leased.get(key) === holder) this.leased.delete(key);
    return Promise.resolve();
  }

  recordSuccess(key: string): Promise<void> {
    this.successes.push(key);
    return Promise.resolve();
  }

  recordFailure(key: string, status?: number, message?: string | null): Promise<void> {
    this.failures.push({ key, status, message });
    return Promise.resolve();
  }
}

interface FakeLiveCall {
  apiKey: string;
  model: string;
  callbacks: LiveConnectCallbacks;
  closed: boolean;
  sentAudio: unknown[];
  sentContent: unknown[];
}

class FakeLiveFactory {
  calls: FakeLiveCall[] = [];
  behavior: (call: FakeLiveCall) => void | Promise<void>;

  constructor(behavior: (call: FakeLiveCall) => void | Promise<void>) {
    this.behavior = behavior;
  }

  connect: LiveConnectFn = async (input) => {
    const call: FakeLiveCall = {
      apiKey: input.apiKey,
      model: input.model,
      callbacks: input.callbacks,
      closed: false,
      sentAudio: [],
      sentContent: [],
    };
    this.calls.push(call);
    await this.behavior(call);
    const handle: LiveSessionHandle = {
      sendRealtimeInput: (params) => {
        call.sentAudio.push(params);
      },
      sendClientContent: (params) => {
        call.sentContent.push(params);
      },
      close: () => {
        call.closed = true;
      },
    };
    return handle;
  };
}

class FakeRecorder implements LiveRecorder {
  saved: Array<{ conversationId: string; userText: string; assistantText: string }> = [];
  recorded: Array<{ conversationId: string; userText: string; assistantText: string; ownerKey?: string }> = [];

  saveTurn(conversationId: string, userText: string, assistantText: string): Promise<void> {
    this.saved.push({ conversationId, userText, assistantText });
    return Promise.resolve();
  }

  recordTurn(conversationId: string, userText: string, assistantText: string, ownerKey?: string): Promise<void> {
    this.recorded.push({ conversationId, userText, assistantText, ownerKey });
    return Promise.resolve();
  }
}

function assertNoKeyLeak(messages: unknown[], keys: string[]): void {
  const blob = JSON.stringify(messages);
  for (const key of keys) {
    assert.ok(!blob.includes(key), `a client message leaked key material (${key.slice(0, 6)}…)`);
  }
}

// ---------------------------------------------------------------------------
// Test server + browser client
// ---------------------------------------------------------------------------
/** Decode a `ws` message payload to text without Object's default toString. */
function rawDataToString(d: WebSocket.RawData): string {
  if (typeof d === 'string') return d;
  if (Buffer.isBuffer(d)) return d.toString('utf-8');
  if (Array.isArray(d)) return Buffer.concat(d).toString('utf-8');
  return Buffer.from(d).toString('utf-8');
}

interface TestServer {
  server: Server;
  url: string;
  close: () => Promise<void>;
}

async function startTestServer(options: VoiceLiveOptions): Promise<TestServer> {
  const server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  attachVoiceLive(server, options);
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    url: `http://127.0.0.1:${String(port)}`,
    close: async () => {
      await closeAllVoiceLiveSessions();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

interface ClientCapture {
  ws: WebSocket;
  messages: unknown[];
  closeCode: number | null;
  closeReason: string | null;
}

/** Connect a browser client. Rejects with `HTTP <status>` on upgrade refusal. */
/** SEC-H1 (Phase 2): the WS upgrade now requires a pairing id — a
 * token alone no longer opens a live call. The harness presents a
 * pairing by default (a caller may override it via extraHeaders, or
 * pass an empty value to test the unpaired path) so the checks below
 * exercise session behaviour, not the gate; the gate itself is
 * covered by test-sec-h1-close.ts and the unpaired check in §5. */
const TEST_PAIRING = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
async function connectClient(url: string, query: string, extraHeaders: Record<string, string> = {}): Promise<ClientCapture> {
  const ws = new WebSocket(`${url}/api/voice/live${query}`, {
    headers: { 'x-nexus-pairing': TEST_PAIRING, ...extraHeaders },
  });
  const cap: ClientCapture = { ws, messages: [], closeCode: null, closeReason: null };
  ws.on('message', (d) => {
    const text = rawDataToString(d);
    try {
      cap.messages.push(JSON.parse(text));
    } catch {
      cap.messages.push(text);
    }
  });
  ws.on('close', (code, reason) => {
    cap.closeCode = code;
    cap.closeReason = reason.toString();
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => {
      resolve();
    });
    ws.once('unexpected-response', (_req, res) => {
      reject(new Error(`HTTP ${String(res.statusCode)}`));
    });
    ws.once('error', (err) => {
      reject(err);
    });
  });
  return cap;
}

function driveSetup(call: FakeLiveCall): void {
  call.callbacks.onmessage({ setupComplete: true });
}

const TEST_TOKEN = 'test-server-token-0123456789abcdef0123456789';

async function main(): Promise<void> {
  process.env.SERVER_AUTH_TOKEN = TEST_TOKEN;
  await initServerAuth();
  // Pass1 A08-03: upgrades require a REGISTERED pairing.
  for (const p of [TEST_PAIRING, 'a'.repeat(32), 'b'.repeat(32)]) {
    registerPairing(p, { claimOwnerIfNone: false });
  }
  ensureSessionAccess('chat-1', TEST_PAIRING);

  const keys = ['key-A-111111', 'key-B-222222'];

  // 0. Free Live model list: gemini-4-live first (new primary, verified
  //    FREE on the API free tier, released 2 Dec 2026), 3.1 Flash Live
  //    Preview last as the fallback; exactly four models, no duplicates.
  check('VOICE_LIVE_MODELS order is 4-live first, 3.1-flash-live last', () => {
    assert.deepStrictEqual([...VOICE_LIVE_MODELS], [
      'gemini-4-live',
      'gemini-3.8-live',
      'gemini-3.8-live-extended-thinking',
      'gemini-3.1-flash-live-preview',
    ]);
    assert.strictEqual(new Set(VOICE_LIVE_MODELS).size, VOICE_LIVE_MODELS.length);
  });
  check('VOICE_LIVE_MODELS first model is the fallback-free primary', () => {
    assert.strictEqual(VOICE_LIVE_MODELS[0], 'gemini-4-live');
    assert.strictEqual(VOICE_LIVE_MODELS.at(-1), 'gemini-3.1-flash-live-preview');
  });
  // 0b. Live transcription list: the 3.5 transcribe-live model only —
  //     Groq Whisper stays the /api/voice/transcribe default.
  check('VOICE_TRANSCRIBE_LIVE_MODELS lists only gemini-3.5-transcribe-live', () => {
    assert.deepStrictEqual([...VOICE_TRANSCRIBE_LIVE_MODELS], ['gemini-3.5-transcribe-live']);
  });

  // 1. Watchdog fires: Live connect never resolves -> setup-timeout error,
  //    fallback to push-to-talk, lease released, nothing recorded.
  {
    const store = new FakeKeyStore(keys);
    const recorder = new FakeRecorder();
    const factory = new FakeLiveFactory(() => new Promise<void>(() => undefined));
    const t = await startTestServer({
      watchdogMs: 300,
      retryDelaysMs: [50],
      listKeys: () => Promise.resolve([...keys]),
      keyStore: store,
      connectLive: factory.connect,
      recorder,
    });
    try {
      const client = await connectClient(t.url, `?token=${TEST_TOKEN}`);
      await waitFor(() => client.messages.some((m) => (m as { type?: string }).type === 'error'), 5000, 'watchdog error');
      const err = client.messages.find((m) => (m as { type?: string }).type === 'error') as {
        code?: string;
        fallback?: string;
      };
      check('watchdog error code is setup-timeout', () => {
        assert.strictEqual(err.code, 'setup-timeout');
      });
      check('watchdog error falls back to push-to-talk', () => {
        assert.strictEqual(err.fallback, 'push-to-talk');
      });
      await waitFor(() => client.closeCode !== null, 5000, 'browser socket closed after watchdog');
      check('watchdog releases the key lease', () => {
        assert.strictEqual(store.leased.size, 0);
      });
      check('watchdog records no transcript', () => {
        assert.strictEqual(recorder.saved.length, 0);
        assert.strictEqual(recorder.recorded.length, 0);
      });
      check('watchdog leaks no key to the client', () => {
        assertNoKeyLeak(client.messages, keys);
      });
    } finally {
      await t.close();
    }
  }

  // 2. Key failover on 429: key-A fails, key-B opens the session.
  {
    const store = new FakeKeyStore(keys);
    const recorder = new FakeRecorder();
    const factory = new FakeLiveFactory((call) => {
      if (call.apiKey === 'key-A-111111') throw new Error('Live connect failed: HTTP 429 Too Many Requests');
      call.callbacks.onopen?.();
    });
    const t = await startTestServer({
      watchdogMs: 5000,
      retryDelaysMs: [50],
      listKeys: () => Promise.resolve([...keys]),
      keyStore: store,
      connectLive: factory.connect,
      recorder,
    });
    try {
      const client = await connectClient(t.url, `?token=${TEST_TOKEN}`);
      await waitFor(() => factory.calls.length >= 2, 5000, 'second connect attempt');
      check('failover tried the next key after 429', () => {
        assert.strictEqual(factory.calls[0].apiKey, 'key-A-111111');
        assert.strictEqual(factory.calls[1].apiKey, 'key-B-222222');
      });
      check('failover tried the first Live model first', () => {
        assert.strictEqual(factory.calls[0].model, VOICE_LIVE_MODELS[0]);
      });
      driveSetup(factory.calls[1]);
      await waitFor(() => client.messages.some((m) => (m as { type?: string }).type === 'ready'), 5000, 'ready');
      check('failover recorded the 429 against key-A', () => {
        assert.strictEqual(store.failures.length, 1);
        assert.strictEqual(store.failures[0].key, 'key-A-111111');
        assert.strictEqual(store.failures[0].status, 429);
      });
      check('failover recorded success for key-B', () => {
        assert.deepStrictEqual(store.successes, ['key-B-222222']);
      });
      check('failover leaks no key to the client', () => {
        assertNoKeyLeak(client.messages, keys);
      });
      client.ws.close();
      await waitFor(() => activeVoiceLiveCount() === 0, 5000, 'session count back to 0');
    } finally {
      await t.close();
    }
  }

  // 3. Lease released on client disconnect; Live session closed; mic audio
  //    streamed up as 16 kHz PCM.
  {
    const store = new FakeKeyStore(keys);
    const recorder = new FakeRecorder();
    const factory = new FakeLiveFactory((call) => {
      call.callbacks.onopen?.();
    });
    const t = await startTestServer({
      watchdogMs: 5000,
      retryDelaysMs: [50],
      listKeys: () => Promise.resolve([...keys]),
      keyStore: store,
      connectLive: factory.connect,
      recorder,
    });
    try {
      const client = await connectClient(t.url, `?token=${TEST_TOKEN}`);
      await waitFor(() => factory.calls.length >= 1, 5000, 'connect attempt');
      driveSetup(factory.calls[0]);
      await waitFor(() => client.messages.some((m) => (m as { type?: string }).type === 'ready'), 5000, 'ready');
      check('session holds a key lease while live', () => {
        assert.strictEqual(store.leased.size, 1);
      });
      client.ws.send(JSON.stringify({ type: 'audio', data: Buffer.from([0, 1, 2, 3]).toString('base64') }));
      await waitFor(() => factory.calls[0].sentAudio.length >= 1, 5000, 'audio relayed up');
      check('mic audio relayed as 16 kHz PCM', () => {
        const sent = factory.calls[0].sentAudio[0] as { audio?: { mimeType?: string; data?: string } };
        assert.ok(sent.audio);
        assert.strictEqual(sent.audio.mimeType, 'audio/pcm;rate=16000');
        assert.ok((sent.audio.data || '').length > 0);
      });
      client.ws.close();
      await waitFor(() => factory.calls[0].closed, 5000, 'Live session closed');
      check('disconnect releases the key lease', () => {
        assert.strictEqual(store.leased.size, 0);
      });
      check('disconnect with no transcript records nothing', () => {
        assert.strictEqual(recorder.saved.length, 0);
        assert.strictEqual(recorder.recorded.length, 0);
      });
      check('disconnect leaks no key to the client', () => {
        assertNoKeyLeak(client.messages, keys);
      });
    } finally {
      await t.close();
    }
  }

  // 4. Full turn: model audio down + barge-in + transcripts recorded once
  //    (chat history AND per-chat memory) with the URL conversationId.
  {
    const store = new FakeKeyStore(keys);
    const recorder = new FakeRecorder();
    const factory = new FakeLiveFactory((call) => {
      call.callbacks.onopen?.();
    });
    const t = await startTestServer({
      watchdogMs: 5000,
      retryDelaysMs: [50],
      listKeys: () => Promise.resolve([...keys]),
      keyStore: store,
      connectLive: factory.connect,
      recorder,
    });
    try {
      const client = await connectClient(t.url, `?token=${TEST_TOKEN}&conversationId=chat-1`);
      await waitFor(() => factory.calls.length >= 1, 5000, 'connect attempt');
      driveSetup(factory.calls[0]);
      await waitFor(() => client.messages.some((m) => (m as { type?: string }).type === 'ready'), 5000, 'ready');
      const call = factory.calls[0];
      call.callbacks.onmessage({
        serverContent: {
          modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAAACg==' } }] },
        },
      });
      await waitFor(
        () => client.messages.some((m) => (m as { type?: string }).type === 'audio'),
        5000,
        'model audio down',
      );
      check('model audio relayed down with sample rate', () => {
        const audio = client.messages.find((m) => (m as { type?: string }).type === 'audio') as {
          data?: string;
          sampleRate?: number;
        };
        assert.strictEqual(audio.data, 'AAAACg==');
        assert.strictEqual(audio.sampleRate, 24000);
      });
      call.callbacks.onmessage({ serverContent: { interrupted: true } });
      await waitFor(
        () => client.messages.some((m) => (m as { type?: string }).type === 'interrupted'),
        5000,
        'interrupted',
      );
      check('barge-in forwards an interrupted message', () => {
        assert.ok(client.messages.some((m) => (m as { type?: string }).type === 'interrupted'));
      });
      // Audit A20 user bar #2: a transcription fragment WITHOUT a turn
      // end arrives as a LIVE interim transcript (final: false) — the
      // user sees their words as they speak, not only at turn end.
      call.callbacks.onmessage({
        serverContent: { inputTranscription: { text: 'আমি একটি দোকান ' } },
      });
      await waitFor(
        () =>
          client.messages.some(
            (m) =>
              (m as { type?: string }).type === 'transcript' &&
              (m as { final?: boolean }).final === false,
          ),
        5000,
        'interim transcript',
      );
      check('interim transcript arrives live, before the turn completes', () => {
        const interim = client.messages.find(
          (m) =>
            (m as { type?: string }).type === 'transcript' &&
            (m as { final?: boolean }).final === false,
        ) as { role?: string; text?: string; turnId?: string } | undefined;
        assert.strictEqual(interim?.role, 'user');
        assert.ok((interim.text || '').includes('আমি একটি দোকান'));
        assert.strictEqual(interim.turnId, undefined, 'interim carries no dedupe key');
      });
      call.callbacks.onmessage({
        // Continuation of the interim fragment above: the pending turn
        // now reads 'আমি একটি দোকান বানাতে চাই' in full.
        serverContent: { inputTranscription: { text: 'বানাতে চাই' }, turnComplete: true },
      });
      call.callbacks.onmessage({
        serverContent: { outputTranscription: { text: 'অবশ্যই, কী ধরনের দোকান?' }, turnComplete: true },
      });
      await waitFor(
        () => client.messages.filter((m) => (m as { type?: string }).type === 'transcript').length >= 2,
        5000,
        'transcripts',
      );
      check('speaking true is sent with model audio (C3)', () => {
        const speaking = client.messages.find(
          (m) => (m as { type?: string }).type === 'speaking',
        ) as { speaking?: boolean } | undefined;
        assert.strictEqual(speaking?.speaking, true);
      });
      check('turn-complete clears speaking again (C3)', () => {
        const idxAudio = client.messages.findIndex((m) => (m as { type?: string }).type === 'audio');
        const idxSpeakingFalse = client.messages.findIndex(
          (m) => (m as { type?: string }).type === 'speaking' && (m as { speaking?: boolean }).speaking === false,
        );
        assert.ok(idxAudio >= 0 && idxSpeakingFalse > idxAudio, 'speaking:false follows model audio');
        assert.ok(client.messages.some((m) => (m as { type?: string }).type === 'turn-complete'));
      });
      check('final transcripts carry distinct turnId dedupe keys (M77)', () => {
        const transcripts = client.messages.filter(
          (m) => (m as { type?: string }).type === 'transcript' && (m as { final?: boolean }).final === true,
        ) as Array<{ role?: string; turnId?: string }>;
        assert.strictEqual(transcripts.length, 2);
        for (const t of transcripts) {
          assert.ok(typeof t.turnId === 'string' && t.turnId.startsWith('live-'), 'turnId present');
        }
        assert.notStrictEqual(transcripts[0].turnId, transcripts[1].turnId);
      });
      client.ws.send(JSON.stringify({ type: 'end' }));
      await waitFor(() => recorder.saved.length >= 1, 5000, 'saveTurn called');
      await waitFor(() => recorder.recorded.length >= 1, 5000, 'recordTurn called');
      check('transcript saved to chat history exactly once', () => {
        assert.strictEqual(recorder.saved.length, 1);
        assert.strictEqual(recorder.saved[0].conversationId, 'chat-1');
        assert.strictEqual(recorder.saved[0].userText, 'আমি একটি দোকান বানাতে চাই');
        assert.strictEqual(recorder.saved[0].assistantText, 'অবশ্যই, কী ধরনের দোকান?');
      });
      check('transcript recorded in per-chat memory exactly once', () => {
        assert.strictEqual(recorder.recorded.length, 1);
        assert.strictEqual(recorder.recorded[0].conversationId, 'chat-1');
        assert.strictEqual(recorder.recorded[0].userText, 'আমি একটি দোকান বানাতে চাই');
        assert.strictEqual(recorder.recorded[0].assistantText, 'অবশ্যই, কী ধরনের দোকান?');
      });
      check('close-time recordTurn forwards the session owner (H35, two layers)', () => {
        // The merge branch's recordChatTurn defaults a missing owner to
        // 'legacy' and silently refuses a paired owner's conversation —
        // the session must forward its owner explicitly. SEC-H1: this
        // client now presents TEST_PAIRING (a token alone no longer
        // opens a call), so the forwarded owner is that pairing.
        assert.strictEqual(recorder.recorded[0].ownerKey, TEST_PAIRING);
      });
      check('turn leaks no key to the client', () => {
        assertNoKeyLeak(client.messages, keys);
      });
      await waitFor(() => activeVoiceLiveCount() === 0, 5000, 'session count back to 0');
    } finally {
      await t.close();
    }
  }

  // 4b. Audit A20 H35, two layers (memory cluster 42360cc): a PAIRED
  //     owner's call records with the pairing's owner key — not 'legacy'.
  //     The merge branch's recordChatTurn refuses a foreign conversation,
  //     so a close-time record that omitted the owner would be silently
  //     dropped for this pairing. Negative control: without the forward,
  //     recorder.recorded[0].ownerKey would be undefined.
  {
    const PAIRED_OWNER = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    registerPairing(PAIRED_OWNER, { claimOwnerIfNone: false });
    ensureSessionAccess('chat-paired-2', PAIRED_OWNER);
    const store = new FakeKeyStore(keys);
    const recorder = new FakeRecorder();
    const factory = new FakeLiveFactory((call) => {
      call.callbacks.onopen?.();
    });
    const t = await startTestServer({
      watchdogMs: 5000,
      retryDelaysMs: [50],
      listKeys: () => Promise.resolve([...keys]),
      keyStore: store,
      connectLive: factory.connect,
      recorder,
    });
    try {
      // NOTE: the query is built with concatenation (not a template
      // literal) — a template interpolation here was once mangled into a
      // literal placeholder by a redaction step while editing.
      const client = await connectClient(t.url, '?token=' + TEST_TOKEN + '&conversationId=chat-paired-2', {
        'x-nexus-pairing': PAIRED_OWNER,
      });
      await waitFor(() => factory.calls.length >= 1, 5000, 'connect attempt');
      driveSetup(factory.calls[0]);
      await waitFor(() => client.messages.some((m) => (m as { type?: string }).type === 'ready'), 5000, 'ready');
      const call = factory.calls[0];
      call.callbacks.onmessage({
        serverContent: { inputTranscription: { text: 'জোড়া মালিকের কল' }, turnComplete: true },
      });
      await waitFor(
        () =>
          client.messages.some(
            (m) => (m as { type?: string }).type === 'transcript' && (m as { final?: boolean }).final === true,
          ),
        5000,
        'final transcript',
      );
      client.ws.send(JSON.stringify({ type: 'end' }));
      await waitFor(() => recorder.recorded.length >= 1, 5000, 'recordTurn called');
      check('paired owner call records with the pairing owner key (H35)', () => {
        assert.strictEqual(recorder.recorded.length, 1);
        assert.strictEqual(recorder.recorded[0].conversationId, 'chat-paired-2');
        assert.strictEqual(recorder.recorded[0].ownerKey, PAIRED_OWNER);
      });
      await waitFor(() => activeVoiceLiveCount() === 0, 5000, 'session count back to 0');
    } finally {
      await t.close();
    }
  }

  // 5. Upgrade auth (SERVER LOCK REMOVED 2026-12-05, user order): no
  //    token gate anymore — a no-token / wrong-token upgrade is ACCEPTED
  //    and the socket stays open (the token is ignored entirely). The
  //    pairing-id check is independent and stays: a caller WITHOUT a
  //    pairing id is still refused at the upgrade (HTTP 403).
  {
    const store = new FakeKeyStore(keys);
    const recorder = new FakeRecorder();
    const factory = new FakeLiveFactory((call) => {
      call.callbacks.onopen?.();
    });
    const t = await startTestServer({
      watchdogMs: 5000,
      retryDelaysMs: [50],
      listKeys: () => Promise.resolve([...keys]),
      keyStore: store,
      connectLive: factory.connect,
      recorder,
    });
    try {
      const noTokenClient = await connectClient(t.url, '');
      check('no token opens the socket (lock removed — no 4401 anymore)', () => {
        assert.strictEqual(noTokenClient.ws.readyState, WebSocket.OPEN);
        assert.strictEqual(noTokenClient.closeCode, null);
      });
      const wrongTokenClient = await connectClient(t.url, '?token=wrong-token');
      check('wrong token opens the socket (the token is ignored now)', () => {
        assert.strictEqual(wrongTokenClient.ws.readyState, WebSocket.OPEN);
        assert.strictEqual(wrongTokenClient.closeCode, null);
      });
      // SEC-H1 + pass1 A08-05: a caller WITHOUT a pairing id gets an
      // accepted upgrade with a pre-close coded error (fail-fast, no
      // wake-retry burn) — the token never stood in for the pairing.
      const unpaired = await connectClient(t.url, '?token=' + TEST_TOKEN, { 'x-nexus-pairing': '' });
      await waitFor(() => unpaired.closeCode !== null, 5000, 'unpaired socket closed');
      check('no pairing gets coded pairing-required rejection', () => {
        assert.ok(unpaired.messages.some((m) => (m as { code?: string }).code === 'pairing-required'));
      });
      check('no pairing is refused and creates no live session', () => {
        assert.strictEqual(activeVoiceLiveCount(), 2, 'only the two accepted sockets hold sessions');
      });
      // The two open sockets already hold this pairing's whole 2-call
      // cap (VOICE_LIVE_MAX_SESSIONS_OTHER) — close them before the
      // cookie client, or it would pool-full instead of opening.
      noTokenClient.ws.close();
      wrongTokenClient.ws.close();
      await waitFor(() => activeVoiceLiveCount() === 0, 5000, 'session count back to 0');
      const cookieClient = await connectClient(t.url, '', { Cookie: `nexus_auth=${TEST_TOKEN}` });
      check('paired cookie opens the socket', () => {
        assert.strictEqual(cookieClient.ws.readyState, WebSocket.OPEN);
      });
      cookieClient.ws.close();
      await waitFor(() => activeVoiceLiveCount() === 0, 5000, 'session count back to 0');
    } finally {
      await t.close();
    }
  }

  // 6. Session cap: maxSessions=2, the third connection gets a pool-full
  //    signal, not a bare HTTP 503 (audit A20 M78 — a browser WebSocket
  //    cannot see an HTTP status, so the upgrade is accepted, a pre-close
  //    { code: 'pool-full' } error is sent, and the socket closes 1013).
  {
    const store = new FakeKeyStore(keys);
    const recorder = new FakeRecorder();
    const factory = new FakeLiveFactory((call) => {
      call.callbacks.onopen?.();
    });
    const t = await startTestServer({
      watchdogMs: 5000,
      retryDelaysMs: [50],
      maxSessions: 2,
      listKeys: () => Promise.resolve([...keys]),
      keyStore: store,
      connectLive: factory.connect,
      recorder,
    });
    try {
      const c1 = await connectClient(t.url, `?token=${TEST_TOKEN}`);
      const c2 = await connectClient(t.url, `?token=${TEST_TOKEN}`);
      await waitFor(() => activeVoiceLiveCount() === 2, 5000, 'two sessions live');
      const c3 = await connectClient(t.url, `?token=${TEST_TOKEN}`);
      await waitFor(
        () => c3.messages.some((m) => (m as { code?: string }).code === 'pool-full'),
        5000,
        'pool-full error',
      );
      check('third session over the cap gets a pool-full error, not a 503', () => {
        const err = c3.messages.find((m) => (m as { code?: string }).code === 'pool-full') as {
          type?: string;
          message?: string;
          fallback?: string;
        };
        assert.strictEqual(err.type, 'error');
        assert.ok((err.message || '').includes('Too many live calls'));
        assert.strictEqual(err.fallback, 'push-to-talk');
      });
      await waitFor(() => c3.closeCode !== null, 5000, 'pool-full socket closed');
      check('pool-full socket closes with code 1013', () => {
        assert.strictEqual(c3.closeCode, 1013);
        assert.strictEqual(c3.closeReason, 'pool-full');
      });
      check('cap does not crash the live sessions', () => {
        assert.strictEqual(c1.ws.readyState, WebSocket.OPEN);
        assert.strictEqual(c2.ws.readyState, WebSocket.OPEN);
      });
      check('pool-full rejection creates no session', () => {
        assert.strictEqual(activeVoiceLiveCount(), 2);
      });
      c1.ws.close();
      c2.ws.close();
      await waitFor(() => activeVoiceLiveCount() === 0, 5000, 'session count back to 0');
    } finally {
      await t.close();
    }
  }

  // 7. Audit A20 H33: the GLOBAL cap binds across pairings. maxSessions=3:
  //    pairing A holds its per-pairing max (2), pairing B holds 1 — B's
  //    second attempt must fail on the GLOBAL cap even though B itself
  //    holds only 1 (the old code checked the per-pairing count only, so
  //    owner 4 + second pairing 2 = 6 sessions slipped through).
  {
    // Three sessions need three leasable AND usable keys — the fake store
    // enforces one holder per key and only marks constructor keys usable,
    // so two keys would starve the third session with keys-unavailable
    // instead of testing the cap.
    const capKeys = [...keys, 'key-C-333333'];
    const store = new FakeKeyStore(capKeys);
    const recorder = new FakeRecorder();
    const factory = new FakeLiveFactory((call) => {
      call.callbacks.onopen?.();
    });
    const t = await startTestServer({
      watchdogMs: 5000,
      retryDelaysMs: [50],
      maxSessions: 3,
      listKeys: () => Promise.resolve([...capKeys]),
      keyStore: store,
      connectLive: factory.connect,
      recorder,
    });
    const pairingA = 'a'.repeat(32);
    const pairingB = 'b'.repeat(32);
    try {
      const a1 = await connectClient(t.url, `?token=${TEST_TOKEN}`, { Cookie: `nexus_pair_id=${pairingA}` });
      const a2 = await connectClient(t.url, `?token=${TEST_TOKEN}`, { Cookie: `nexus_pair_id=${pairingA}` });
      const b1 = await connectClient(t.url, `?token=${TEST_TOKEN}`, { Cookie: `nexus_pair_id=${pairingB}` });
      await waitFor(() => activeVoiceLiveCount() === 3, 5000, 'three sessions live');
      const b2 = await connectClient(t.url, `?token=${TEST_TOKEN}`, { Cookie: `nexus_pair_id=${pairingB}` });
      await waitFor(
        () => b2.messages.some((m) => (m as { code?: string }).code === 'pool-full'),
        5000,
        'global-cap pool-full error',
      );
      check('global cap rejects the second pairing at 3 total, not at its own 2', () => {
        assert.ok(b2.messages.some((m) => (m as { code?: string }).code === 'pool-full'));
        assert.strictEqual(activeVoiceLiveCount(), 3);
      });
      check('per-pairing cap still binds first for one pairing alone', () => {
        // A already holds 2 (its non-owner per-pairing max); the global
        // cap is what stopped B, proven by B holding only 1 above.
        assert.strictEqual(a1.ws.readyState, WebSocket.OPEN);
        assert.strictEqual(a2.ws.readyState, WebSocket.OPEN);
        assert.strictEqual(b1.ws.readyState, WebSocket.OPEN);
      });
      a1.ws.close();
      a2.ws.close();
      b1.ws.close();
      await waitFor(() => activeVoiceLiveCount() === 0, 5000, 'session count back to 0');
    } finally {
      await t.close();
    }
  }

  // 8. Audit A20 M74: the key lease is re-leased while live (heartbeat),
  //    and the heartbeat stops when the session closes.
  {
    const store = new FakeKeyStore(keys);
    const recorder = new FakeRecorder();
    const factory = new FakeLiveFactory((call) => {
      call.callbacks.onopen?.();
    });
    const t = await startTestServer({
      watchdogMs: 5000,
      retryDelaysMs: [50],
      leaseHeartbeatMs: 100,
      listKeys: () => Promise.resolve([...keys]),
      keyStore: store,
      connectLive: factory.connect,
      recorder,
    });
    try {
      const client = await connectClient(t.url, `?token=${TEST_TOKEN}`);
      await waitFor(() => factory.calls.length >= 1, 5000, 'connect attempt');
      driveSetup(factory.calls[0]);
      await waitFor(() => client.messages.some((m) => (m as { type?: string }).type === 'ready'), 5000, 'ready');
      await waitFor(() => store.leaseCalls.length >= 3, 5000, 'lease heartbeat fired');
      check('lease heartbeat re-leases the same key for the same holder', () => {
        const holders = new Set(store.leaseCalls.map((c) => c.holder));
        assert.strictEqual(holders.size, 1);
        assert.ok(store.leaseCalls.every((c) => c.key === 'key-A-111111'));
        assert.ok(store.leaseCalls.length >= 3);
      });
      const callsAtClose = store.leaseCalls.length;
      client.ws.close();
      await waitFor(() => activeVoiceLiveCount() === 0, 5000, 'session count back to 0');
      await new Promise((r) => setTimeout(r, 300));
      check('lease heartbeat stops after close', () => {
        assert.strictEqual(store.leaseCalls.length, callsAtClose);
      });
    } finally {
      await t.close();
    }
  }

  // 9. Audit A20 L90: no keys configured vs keys exist but all unusable.
  {
    // (a) No keys at all -> 'no-keys'.
    const storeA = new FakeKeyStore(keys);
    const recorderA = new FakeRecorder();
    const factoryA = new FakeLiveFactory((call) => {
      call.callbacks.onopen?.();
    });
    const tA = await startTestServer({
      watchdogMs: 5000,
      retryDelaysMs: [50],
      listKeys: () => Promise.resolve([]),
      keyStore: storeA,
      connectLive: factoryA.connect,
      recorder: recorderA,
    });
    try {
      const client = await connectClient(tA.url, `?token=${TEST_TOKEN}`);
      await waitFor(() => client.messages.some((m) => (m as { type?: string }).type === 'error'), 5000, 'no-keys error');
      check('empty key pool reports no-keys', () => {
        const err = client.messages.find((m) => (m as { type?: string }).type === 'error') as { code?: string };
        assert.strictEqual(err.code, 'no-keys');
      });
    } finally {
      await tA.close();
    }
    // (b) Keys exist but none usable -> 'keys-unavailable', not 'no-keys'.
    const storeB = new FakeKeyStore(keys);
    storeB.usableKeys = new Set();
    const recorderB = new FakeRecorder();
    const factoryB = new FakeLiveFactory((call) => {
      call.callbacks.onopen?.();
    });
    const tB = await startTestServer({
      watchdogMs: 5000,
      retryDelaysMs: [50],
      listKeys: () => Promise.resolve([...keys]),
      keyStore: storeB,
      connectLive: factoryB.connect,
      recorder: recorderB,
    });
    try {
      const client = await connectClient(tB.url, `?token=${TEST_TOKEN}`);
      await waitFor(() => client.messages.some((m) => (m as { type?: string }).type === 'error'), 5000, 'keys-unavailable error');
      check('all keys unusable reports keys-unavailable, not no-keys', () => {
        const err = client.messages.find((m) => (m as { type?: string }).type === 'error') as {
          code?: string;
          message?: string;
        };
        assert.strictEqual(err.code, 'keys-unavailable');
        assert.ok((err.message || '').includes('busy') || (err.message || '').includes('cooling'));
      });
      check('no connect attempt is made when no key is usable', () => {
        assert.strictEqual(factoryB.calls.length, 0);
      });
    } finally {
      await tB.close();
    }
  }

  // 10. R1 voice H1: the per-session turn counter distinguishes repeated
  //     identical utterances; the hash still dedupes a replay of the
  //     same turn (same counter, same text -> same id).
  check('voiceTurnId counter: same text, different n -> different ids', () => {
    const first = voiceTurnId('sess-1', 'user', 'হ্যাঁ', 1);
    const second = voiceTurnId('sess-1', 'user', 'হ্যাঁ', 2);
    assert.notStrictEqual(first, second);
    assert.ok(first.startsWith('live-sess-1-user-1-'), `first id shape: ${first}`);
    assert.ok(second.startsWith('live-sess-1-user-2-'), `second id shape: ${second}`);
  });
  check('voiceTurnId replay: same n + same text -> same id (still dedupes)', () => {
    assert.strictEqual(
      voiceTurnId('sess-1', 'user', 'হ্যাঁ', 1),
      voiceTurnId('sess-1', 'user', 'হ্যাঁ', 1),
    );
  });
  check('voiceTurnId without a counter keeps the old shape', () => {
    assert.ok(/^live-sess-1-user-[0-9a-f]+$/.test(voiceTurnId('sess-1', 'user', 'হ্যাঁ')));
  });

  // 10b. R1 voice H1, end to end: the user says "হ্যাঁ" twice in one
  // call — the two final transcripts carry DISTINCT turnIds, so the
  // client shows both instead of dropping the second as a replay.
  {
    const store = new FakeKeyStore(keys);
    const recorder = new FakeRecorder();
    const factory = new FakeLiveFactory((call) => {
      call.callbacks.onopen?.();
    });
    const t = await startTestServer({
      watchdogMs: 5000,
      retryDelaysMs: [50],
      listKeys: () => Promise.resolve([...keys]),
      keyStore: store,
      connectLive: factory.connect,
      recorder,
    });
    try {
      const client = await connectClient(t.url, `?token=${TEST_TOKEN}`);
      await waitFor(() => factory.calls.length >= 1, 5000, 'connect attempt');
      driveSetup(factory.calls[0]);
      await waitFor(() => client.messages.some((m) => (m as { type?: string }).type === 'ready'), 5000, 'ready');
      const call = factory.calls[0];
      call.callbacks.onmessage({
        serverContent: { inputTranscription: { text: 'হ্যাঁ' }, turnComplete: true },
      });
      call.callbacks.onmessage({
        serverContent: { inputTranscription: { text: 'হ্যাঁ' }, turnComplete: true },
      });
      await waitFor(
        () =>
          client.messages.filter(
            (m) => (m as { type?: string }).type === 'transcript' && (m as { final?: boolean }).final === true,
          ).length >= 2,
        5000,
        'two final transcripts',
      );
      check('repeated identical utterances get distinct turnIds (H1)', () => {
        const finals = client.messages.filter(
          (m) => (m as { type?: string }).type === 'transcript' && (m as { final?: boolean }).final === true,
        ) as Array<{ text?: string; turnId?: string }>;
        assert.strictEqual(finals.length, 2);
        assert.strictEqual(finals[0].text, 'হ্যাঁ');
        assert.strictEqual(finals[1].text, 'হ্যাঁ');
        assert.notStrictEqual(finals[0].turnId, finals[1].turnId);
        assert.ok(/-user-1-[0-9a-f]+$/.test(finals[0].turnId || ''), `first turn carries counter 1: ${finals[0].turnId || ''}`);
        assert.ok(/-user-2-[0-9a-f]+$/.test(finals[1].turnId || ''), `second turn carries counter 2: ${finals[1].turnId || ''}`);
      });
      client.ws.close();
      await waitFor(() => activeVoiceLiveCount() === 0, 5000, 'session count back to 0');
    } finally {
      await t.close();
    }
  }

  // 11. R1 voice M1: the server honours { type: 'mute' } — audio frames
  //     are dropped while muted and relayed again after unmute.
  {
    const store = new FakeKeyStore(keys);
    const recorder = new FakeRecorder();
    const factory = new FakeLiveFactory((call) => {
      call.callbacks.onopen?.();
    });
    const t = await startTestServer({
      watchdogMs: 5000,
      retryDelaysMs: [50],
      listKeys: () => Promise.resolve([...keys]),
      keyStore: store,
      connectLive: factory.connect,
      recorder,
    });
    try {
      const client = await connectClient(t.url, `?token=${TEST_TOKEN}`);
      await waitFor(() => factory.calls.length >= 1, 5000, 'connect attempt');
      driveSetup(factory.calls[0]);
      await waitFor(() => client.messages.some((m) => (m as { type?: string }).type === 'ready'), 5000, 'ready');
      const call = factory.calls[0];
      const sendAudio = (): void => {
        client.ws.send(JSON.stringify({ type: 'audio', data: Buffer.from([0, 1, 2, 3]).toString('base64') }));
      };
      client.ws.send(JSON.stringify({ type: 'mute', muted: true }));
      sendAudio();
      await new Promise((r) => setTimeout(r, 200));
      check('audio frames are dropped while muted (M1)', () => {
        assert.strictEqual(call.sentAudio.length, 0);
      });
      client.ws.send(JSON.stringify({ type: 'mute', muted: false }));
      sendAudio();
      await waitFor(() => call.sentAudio.length >= 1, 5000, 'audio relayed after unmute');
      check('audio frames relay again after unmute (M1)', () => {
        assert.strictEqual(call.sentAudio.length, 1);
      });
      client.ws.close();
      await waitFor(() => activeVoiceLiveCount() === 0, 5000, 'session count back to 0');
    } finally {
      await t.close();
    }
  }

  // 12. R1 voice L8: the stale "clean 503 at upgrade" comment is gone —
  // the header now describes the pool-full pre-close error + close 1013.
  check('voiceLive header describes the pool-full path, not a clean 503 (L8)', () => {
    const src = fs.readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'voiceLive.ts'),
      'utf8',
    );
    assert.ok(!src.includes('clean 503 at upgrade'), 'stale 503 comment must be gone');
    assert.ok(src.includes("code: 'pool-full'"), 'header must name the pool-full path');
    assert.ok(src.includes('close 1013'), 'header must name close code 1013');
  });

  // 13. R1 voice L4: a cumulative fragment must not double the pending
  //     transcript, while a genuine incremental continuation (and a
  //     genuine repeat) still appends.
  check('appendCappedTranscript: incremental fragments still append (L4)', () => {
    assert.strictEqual(
      appendCappedTranscript('আমি একটি দোকান ', 'বানাতে চাই'),
      'আমি একটি দোকান বানাতে চাই',
    );
  });
  check('appendCappedTranscript: cumulative fragment replaces, not doubles (L4)', () => {
    assert.strictEqual(
      appendCappedTranscript('আমি একটি দোকান ', 'আমি একটি দোকান বানাতে চাই'),
      'আমি একটি দোকান বানাতে চাই',
    );
  });
  check('appendCappedTranscript: genuine repeat with its leading space still appends (L4)', () => {
    assert.strictEqual(appendCappedTranscript('হ্যাঁ', ' হ্যাঁ'), 'হ্যাঁ হ্যাঁ');
  });
  check('appendCappedTranscript: empty addition is a no-op (L4)', () => {
    assert.strictEqual(appendCappedTranscript('আমি', ''), 'আমি');
  });
  // R2-P1-S18-L1 (regression of old S18-L3): a genuine repeated word
  // must append even when it IS the previous fragment — the old
  // exact-tail drop could not tell a repeat from a re-send, so it
  // dropped the word. There is no exact-tail drop anymore: only the
  // cumulative shape above dedupes. The finding's exact failing case:
  // fragments "hello ", "world", "world" (the user said "world
  // world") — the second "world" appends (spacing follows the
  // fragments themselves, which carry no space here).
  check('appendCappedTranscript: genuine repeat appends when it equals the previous fragment (S18 L1)', () => {
    assert.strictEqual(appendCappedTranscript('hello world', 'world'), 'hello worldworld');
    assert.strictEqual(appendCappedTranscript('hello world ', 'world'), 'hello world world');
    assert.strictEqual(appendCappedTranscript('hello world', ' world'), 'hello world world');
    assert.strictEqual(
      appendCappedTranscript('আমি একটি দোকান বানাতে চাই', 'বানাতে চাই'),
      'আমি একটি দোকান বানাতে চাইবানাতে চাই',
    );
  });

  // 14. R3 voice R3-2: a connectLive that resolves AFTER close() must
  //     not orphan the Gemini Live handle. The browser socket dies
  //     while the Google connect is still in flight (End tapped
  //     during the "Connecting…" window): close() runs, the setup
  //     waiter resolves, the failover loop exits — and only then does
  //     the connect resolve. The late handle must be closed at once,
  //     never stored: close() already ran, so nothing else would ever
  //     close it. Proved with a gated fake connect: the gate is held
  //     until the session has fully closed, then released.
  {
    const store = new FakeKeyStore(keys);
    const recorder = new FakeRecorder();
    let releaseGate: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const factory = new FakeLiveFactory(() => gate);
    const t = await startTestServer({
      watchdogMs: 5000,
      retryDelaysMs: [50],
      listKeys: () => Promise.resolve([...keys]),
      keyStore: store,
      connectLive: factory.connect,
      recorder,
    });
    try {
      const client = await connectClient(t.url, '?token=' + TEST_TOKEN);
      await waitFor(() => factory.calls.length >= 1, 5000, 'connect attempt started');
      // End the call while the Google connect is still in flight.
      client.ws.close();
      await waitFor(() => activeVoiceLiveCount() === 0, 5000, 'session closed');
      check('late-connect session releases the key lease on close (R3-2)', () => {
        assert.strictEqual(store.leased.size, 0);
      });
      // NOW the upstream connect resolves — after close() already ran.
      releaseGate();
      await waitFor(() => factory.calls[0].closed, 5000, 'late Live handle closed');
      check('a connectLive resolving after close() has its handle closed at once (R3-2)', () => {
        assert.strictEqual(factory.calls[0].closed, true, 'the orphaned upstream session must be closed, not stored');
      });
      check('late-connect session records no transcript (R3-2)', () => {
        assert.strictEqual(recorder.saved.length, 0);
        assert.strictEqual(recorder.recorded.length, 0);
      });
    } finally {
      await t.close();
    }
  }

  // 15. S18 L4: a connectLive that throws SYNCHRONOUSLY must fail the
  //     attempt like any other connect failure — not reject start()
  //     uncaught (which used to float up as an unhandled rejection
  //     and exit the server via server.ts's handler). Every attempt
  //     throws here, so the session ends in a setup-timeout error
  //     with push-to-talk fallback, the lease released, and this
  //     test process still alive.
  {
    const store = new FakeKeyStore(keys);
    const recorder = new FakeRecorder();
    let syncThrows = 0;
    const throwingConnect: LiveConnectFn = () => {
      syncThrows += 1;
      throw new Error('sync connect boom');
    };
    const t = await startTestServer({
      watchdogMs: 300,
      retryDelaysMs: [50],
      listKeys: () => Promise.resolve([...keys]),
      keyStore: store,
      connectLive: throwingConnect,
      recorder,
    });
    try {
      const client = await connectClient(t.url, '?token=' + TEST_TOKEN);
      await waitFor(() => client.messages.some((m) => (m as { type?: string }).type === 'error'), 5000, 'setup error');
      const err = client.messages.find((m) => (m as { type?: string }).type === 'error') as {
        code?: string;
        fallback?: string;
      };
      check('sync-throwing connectLive is caught: attempts fail, session errors with fallback (S18 L4)', () => {
        assert.ok(syncThrows >= 1, 'the throwing connect must actually have run');
        assert.strictEqual(err.code, 'setup-timeout');
        assert.strictEqual(err.fallback, 'push-to-talk');
      });
      await waitFor(() => client.closeCode !== null, 5000, 'browser socket closed after setup failure');
      check('sync-throwing connectLive leaves no key leased (S18 L4)', () => {
        assert.strictEqual(store.leased.size, 0);
      });
    } finally {
      await t.close();
    }
  }

  // 16. S18 L1: close() running during the lease/reserve awaits must
  //     not leave the failover loop dialling a Live session for a
  //     closed session. The lease is gated: the browser socket closes
  //     while lease() is still pending, the gate is released only
  //     after the session has closed — attemptConnect must never run
  //     and the lease must be released.
  {
    const store = new FakeKeyStore(keys);
    const recorder = new FakeRecorder();
    const factory = new FakeLiveFactory(() => new Promise<void>(() => undefined));
    let releaseLeaseGate: () => void = () => undefined;
    const leaseGate = new Promise<void>((resolve) => {
      releaseLeaseGate = resolve;
    });
    let leaseEntered = false;
    const origLease = store.lease.bind(store);
    store.lease = async (key, holder) => {
      leaseEntered = true;
      await leaseGate;
      return origLease(key, holder);
    };
    const t = await startTestServer({
      watchdogMs: 5000,
      retryDelaysMs: [50],
      listKeys: () => Promise.resolve([...keys]),
      keyStore: store,
      connectLive: factory.connect,
      recorder,
    });
    try {
      const client = await connectClient(t.url, '?token=' + TEST_TOKEN);
      await waitFor(() => leaseEntered, 5000, 'failover loop entered lease()');
      // End the call while the lease is still pending.
      client.ws.close();
      await waitFor(() => activeVoiceLiveCount() === 0, 5000, 'session closed');
      // Only now does the lease resolve — for a session that is
      // already closed.
      releaseLeaseGate();
      await waitFor(() => store.leaseCalls.length >= 1, 5000, 'gated lease resolved');
      await new Promise((r) => setTimeout(r, 300));
      check('no Live connect is dialled for a session closed during lease (S18 L1)', () => {
        assert.strictEqual(factory.calls.length, 0);
      });
      check('the lease taken for a closed session is released (S18 L1)', () => {
        assert.strictEqual(store.leased.size, 0);
      });
    } finally {
      await t.close();
    }
  }

  // 17. S18 L2: history for the intent gate must be in true call
  //     order. The model greets with a question (assistant-only
  //     line), the user answers casually (user-only line) — the old
  //     index-interleaving built [user answer, model question], so
  //     the stale model question sorted after the user's later
  //     answer and the gate read it as the last turn. The history
  //     handed to executeTurn for the user's answer must be
  //     [model greeting, user answer].
  {
    const store = new FakeKeyStore(keys);
    const recorder = new FakeRecorder();
    const factory = new FakeLiveFactory((call) => {
      call.callbacks.onopen?.();
    });
    const turnCalls: Array<{
      text: string;
      history: Array<{ role?: string; parts?: Array<{ text?: string } | string> }>;
    }> = [];
    const t = await startTestServer({
      watchdogMs: 5000,
      retryDelaysMs: [50],
      listKeys: () => Promise.resolve([...keys]),
      keyStore: store,
      connectLive: factory.connect,
      recorder,
      executeTurn: async (req) => {
        turnCalls.push({ text: req.text, history: req.history ?? [] });
        return { handled: false };
      },
    });
    try {
      const client = await connectClient(t.url, '?token=' + TEST_TOKEN);
      await waitFor(() => factory.calls.length >= 1, 5000, 'connect attempt');
      driveSetup(factory.calls[0]);
      await waitFor(() => client.messages.some((m) => (m as { type?: string }).type === 'ready'), 5000, 'ready');
      const call = factory.calls[0];
      // Model greets with a question — assistant-only line.
      call.callbacks.onmessage({
        serverContent: { outputTranscription: { text: 'আপনি কী করতে চান?' }, turnComplete: true },
      });
      await waitFor(
        () =>
          client.messages.filter(
            (m) => (m as { type?: string }).type === 'transcript' && (m as { final?: boolean }).final === true,
          ).length >= 1,
        5000,
        'model greeting transcript',
      );
      // User answers casually — user-only line.
      call.callbacks.onmessage({
        serverContent: { inputTranscription: { text: 'না, ধন্যবাদ' }, turnComplete: true },
      });
      await waitFor(() => turnCalls.length >= 1, 5000, 'user turn executed');
      check('gate history keeps true call order: model greeting before user answer (S18 L2)', () => {
        const history = turnCalls[0].history;
        // R2-P2-S18-M5: history is the turns BEFORE the current one
        // (snapshotted at flush) — it ends with the model's question
        // so the mid-task confirmation check can see it; the current
        // user answer is the prompt itself, never part of history.
        assert.strictEqual(history.length, 1);
        const textOf = (turn: { parts?: Array<{ text?: string } | string> }): string => {
          const part = turn.parts?.[0];
          return typeof part === 'string' ? part : (part?.text ?? '');
        };
        assert.strictEqual(history[0].role, 'model');
        assert.strictEqual(textOf(history[0]), 'আপনি কী করতে চান?');
      });
      client.ws.close();
      await waitFor(() => activeVoiceLiveCount() === 0, 5000, 'session count back to 0');
    } finally {
      await t.close();
    }
  }

  // 18. R2-P1-S18-M1: a genuine repeated turn is saved at close even
  //     when an earlier turn with the same text was executed. The user
  //     says "হ্যাঁ" as a task turn (executed — the orchestrator saved
  //     it) and later says "হ্যাঁ" again casually (never executed).
  //     The old text-keyed skip dropped BOTH from the close-time save;
  //     the seq-keyed skip keeps the second. Same shape on the model
  //     side: the spoken delivery of the executed turn is skipped,
  //     a later identical casual reply is not.
  {
    const store = new FakeKeyStore(keys);
    const recorder = new FakeRecorder();
    const factory = new FakeLiveFactory((call) => {
      call.callbacks.onopen?.();
    });
    let executeCalls = 0;
    const t = await startTestServer({
      watchdogMs: 5000,
      retryDelaysMs: [50],
      listKeys: () => Promise.resolve([...keys]),
      keyStore: store,
      connectLive: factory.connect,
      recorder,
      executeTurn: async () => {
        executeCalls += 1;
        if (executeCalls === 1) return { handled: true, text: 'কাজ শেষ' };
        return { handled: false };
      },
    });
    try {
      const client = await connectClient(t.url, '?token=' + TEST_TOKEN);
      await waitFor(() => factory.calls.length >= 1, 5000, 'connect attempt');
      driveSetup(factory.calls[0]);
      await waitFor(() => client.messages.some((m) => (m as { type?: string }).type === 'ready'), 5000, 'ready');
      const call = factory.calls[0];
      const finalModelTexts = (): string[] =>
        (
          client.messages.filter(
            (m) => (m as { type?: string }).type === 'transcript' && (m as { final?: boolean }).final === true
              && (m as { role?: string }).role === 'model',
          ) as Array<{ text?: string }>
        ).map((m) => m.text ?? '');
      // Turn 1: task "হ্যাঁ" — executed, result injected.
      call.callbacks.onmessage({
        serverContent: { inputTranscription: { text: 'হ্যাঁ' }, turnComplete: true },
      });
      await waitFor(() => executeCalls >= 1, 5000, 'first turn executed');
      await waitFor(() => call.sentContent.length >= 1, 5000, 'result injected');
      // The model's spoken delivery of that result.
      call.callbacks.onmessage({
        serverContent: { outputTranscription: { text: 'হয়ে গেছে' }, turnComplete: true },
      });
      await waitFor(() => finalModelTexts().includes('হয়ে গেছে'), 5000, 'delivery transcript');
      // Turn 2: the SAME user text, casually — never executed.
      call.callbacks.onmessage({
        serverContent: { inputTranscription: { text: 'হ্যাঁ' }, turnComplete: true },
      });
      await waitFor(() => executeCalls >= 2, 5000, 'second turn executed');
      // The model says the SAME delivery text again, casually.
      call.callbacks.onmessage({
        serverContent: { outputTranscription: { text: 'হয়ে গেছে' }, turnComplete: true },
      });
      await waitFor(() => finalModelTexts().length >= 2, 5000, 'second delivery transcript');
      client.ws.send(JSON.stringify({ type: 'end' }));
      await waitFor(() => recorder.saved.length >= 1, 5000, 'saveTurn called');
      check('repeated user turn is saved at close even though the same text was executed (S18 M1)', () => {
        assert.strictEqual(recorder.saved[0].userText, 'হ্যাঁ');
      });
      check('repeated model turn is saved at close even though the same text was a delivery (S18 M1)', () => {
        assert.strictEqual(recorder.saved[0].assistantText, 'হয়ে গেছে');
      });
      await waitFor(() => activeVoiceLiveCount() === 0, 5000, 'session count back to 0');
    } finally {
      await t.close();
    }
  }

  // 19. R2-P1-S18-M2: two quick task turns — turn B injects while turn
  //     A's spoken delivery is still pending. Both deliveries must be
  //     marked, so neither is saved again at close. The old single
  //     boolean was cleared by A's flush, so B's delivery was saved a
  //     second time (a duplicated turn in the server record).
  {
    const store = new FakeKeyStore(keys);
    const recorder = new FakeRecorder();
    const factory = new FakeLiveFactory((call) => {
      call.callbacks.onopen?.();
    });
    const t = await startTestServer({
      watchdogMs: 5000,
      retryDelaysMs: [50],
      listKeys: () => Promise.resolve([...keys]),
      keyStore: store,
      connectLive: factory.connect,
      recorder,
      executeTurn: async () => ({ handled: true, text: 'done' }),
    });
    try {
      const client = await connectClient(t.url, '?token=' + TEST_TOKEN);
      await waitFor(() => factory.calls.length >= 1, 5000, 'connect attempt');
      driveSetup(factory.calls[0]);
      await waitFor(() => client.messages.some((m) => (m as { type?: string }).type === 'ready'), 5000, 'ready');
      const call = factory.calls[0];
      const finalModelTexts = (): string[] =>
        (
          client.messages.filter(
            (m) => (m as { type?: string }).type === 'transcript' && (m as { final?: boolean }).final === true
              && (m as { role?: string }).role === 'model',
          ) as Array<{ text?: string }>
        ).map((m) => m.text ?? '');
      call.callbacks.onmessage({
        serverContent: { inputTranscription: { text: 'কাজ এক' }, turnComplete: true },
      });
      await waitFor(() => call.sentContent.length >= 1, 5000, 'first injection');
      call.callbacks.onmessage({
        serverContent: { inputTranscription: { text: 'কাজ দুই' }, turnComplete: true },
      });
      await waitFor(() => call.sentContent.length >= 2, 5000, 'second injection');
      call.callbacks.onmessage({
        serverContent: { outputTranscription: { text: 'প্রথম কাজ শেষ' }, turnComplete: true },
      });
      await waitFor(() => finalModelTexts().includes('প্রথম কাজ শেষ'), 5000, 'first delivery transcript');
      call.callbacks.onmessage({
        serverContent: { outputTranscription: { text: 'দ্বিতীয় কাজ শেষ' }, turnComplete: true },
      });
      await waitFor(() => finalModelTexts().includes('দ্বিতীয় কাজ শেষ'), 5000, 'second delivery transcript');
      client.ws.send(JSON.stringify({ type: 'end' }));
      await waitFor(() => activeVoiceLiveCount() === 0, 5000, 'session count back to 0');
      await new Promise((r) => setTimeout(r, 200));
      check('overlapping deliveries are both skipped at close, not saved twice (S18 M2)', () => {
        assert.strictEqual(recorder.saved.length, 0);
      });
    } finally {
      await t.close();
    }
  }

  // 20. R2-P1-S18-L2: a handled turn that ERRORED ran no tool, so it
  //     must not set calledAnyTool — otherwise the next casual "হ্যাঁ"
  //     is routed into the full agent loop. Only a turn that completed
  //     without error sets it.
  {
    const store = new FakeKeyStore(keys);
    const recorder = new FakeRecorder();
    const factory = new FakeLiveFactory((call) => {
      call.callbacks.onopen?.();
    });
    const turnReqs: Array<{ text: string; calledAnyTool?: boolean }> = [];
    let executeCalls = 0;
    const t = await startTestServer({
      watchdogMs: 5000,
      retryDelaysMs: [50],
      listKeys: () => Promise.resolve([...keys]),
      keyStore: store,
      connectLive: factory.connect,
      recorder,
      executeTurn: async (req) => {
        executeCalls += 1;
        turnReqs.push({ text: req.text, calledAnyTool: req.calledAnyTool });
        if (executeCalls === 1) return { handled: true, error: 'কাজটি করতে গিয়ে সমস্যা হয়েছে।' };
        if (executeCalls === 2) return { handled: false };
        if (executeCalls === 3) return { handled: true, text: 'হয়ে গেছে' };
        return { handled: false };
      },
    });
    try {
      const client = await connectClient(t.url, '?token=' + TEST_TOKEN);
      await waitFor(() => factory.calls.length >= 1, 5000, 'connect attempt');
      driveSetup(factory.calls[0]);
      await waitFor(() => client.messages.some((m) => (m as { type?: string }).type === 'ready'), 5000, 'ready');
      const call = factory.calls[0];
      // Turn 1 errors before doing anything.
      call.callbacks.onmessage({
        serverContent: { inputTranscription: { text: 'কাজ করো' }, turnComplete: true },
      });
      await waitFor(() => turnReqs.length >= 1, 5000, 'errored turn executed');
      // Turn 2: casual "হ্যাঁ" — must NOT see calledAnyTool.
      call.callbacks.onmessage({
        serverContent: { inputTranscription: { text: 'হ্যাঁ' }, turnComplete: true },
      });
      await waitFor(() => turnReqs.length >= 2, 5000, 'casual turn executed');
      // Turn 3 completes a task.
      call.callbacks.onmessage({
        serverContent: { inputTranscription: { text: 'আরেকটা কাজ করো' }, turnComplete: true },
      });
      await waitFor(() => turnReqs.length >= 3, 5000, 'completed turn executed');
      // Turn 4: casual "হ্যাঁ" again — NOW it must see calledAnyTool.
      call.callbacks.onmessage({
        serverContent: { inputTranscription: { text: 'হ্যাঁ' }, turnComplete: true },
      });
      await waitFor(() => turnReqs.length >= 4, 5000, 'second casual turn executed');
      check('errored turn does not set calledAnyTool for the next turn (S18 L2)', () => {
        assert.strictEqual(turnReqs[1]?.calledAnyTool, false);
      });
      check('casual turn after an error still sees no tool use (S18 L2)', () => {
        assert.strictEqual(turnReqs[2]?.calledAnyTool, false);
      });
      check('completed turn sets calledAnyTool for the next turn (S18 L2)', () => {
        assert.strictEqual(turnReqs[3]?.calledAnyTool, true);
      });
      client.ws.close();
      await waitFor(() => activeVoiceLiveCount() === 0, 5000, 'session count back to 0');
    } finally {
      await t.close();
    }
  }

  // 21. R2-P1-S18-L3: inbound audio is bounded and validated BEFORE
  //     decoding — an oversize frame and malformed base64 are dropped
  //     without reaching the Live session, while a small valid frame
  //     still relays.
  {
    const store = new FakeKeyStore(keys);
    const recorder = new FakeRecorder();
    const factory = new FakeLiveFactory((call) => {
      call.callbacks.onopen?.();
    });
    const t = await startTestServer({
      watchdogMs: 5000,
      retryDelaysMs: [50],
      listKeys: () => Promise.resolve([...keys]),
      keyStore: store,
      connectLive: factory.connect,
      recorder,
    });
    try {
      const client = await connectClient(t.url, '?token=' + TEST_TOKEN);
      await waitFor(() => factory.calls.length >= 1, 5000, 'connect attempt');
      driveSetup(factory.calls[0]);
      await waitFor(() => client.messages.some((m) => (m as { type?: string }).type === 'ready'), 5000, 'ready');
      const call = factory.calls[0];
      const valid = Buffer.from([1, 2, 3, 4]).toString('base64');
      client.ws.send(JSON.stringify({ type: 'audio', data: valid }));
      await waitFor(() => call.sentAudio.length >= 1, 5000, 'valid audio relayed');
      check('small valid audio frame still relays (S18 L3)', () => {
        assert.strictEqual(call.sentAudio.length, 1);
      });
      client.ws.send(JSON.stringify({ type: 'audio', data: '!!!not-base64!!!' }));
      client.ws.send(JSON.stringify({ type: 'audio', data: 'A'.repeat(90000) }));
      client.ws.send(JSON.stringify({ type: 'audio', data: 'AQIDBA' }));
      await new Promise((r) => setTimeout(r, 300));
      check('malformed, oversize and unpadded audio frames are dropped, never relayed (S18 L3)', () => {
        assert.strictEqual(call.sentAudio.length, 1);
      });
      check('bad audio frames do not kill the session (S18 L3)', () => {
        assert.strictEqual(client.closeCode, null);
      });
      client.ws.close();
      await waitFor(() => activeVoiceLiveCount() === 0, 5000, 'session count back to 0');
    } finally {
      await t.close();
    }
  }

  console.log(`\nvoice-live: ${String(checks - failures.length)}/${String(checks)} checks passed`);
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
