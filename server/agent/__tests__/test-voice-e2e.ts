// Voice end-to-end test — audit A20 C3.
//
// Run: npx tsx server/agent/__tests__/test-voice-e2e.ts
// Exit 0 on pass, non-zero on failure.
//
// The test the audit found missing: a REAL LiveCallClient (src/lib/
// liveCall.ts) talks over a REAL WebSocket to the REAL attachVoiceLive
// proxy (server/agent/voiceLive.ts) with a FAKE Google Live backend —
// no real key, no real Google call, no file writes. It pins the ONE
// wire contract end to end:
//   - a user transcript from the fake Live backend round-trips into the
//     client's onUserTranscript, and a model transcript into
//     onAssistantTranscript (both with the server's turnId dedupe key)
//   - model audio drives the client into `speaking`, and a server
//     `interrupted` stops playback and returns it to `listening`
//   - the client's conversationId reaches the server in the config
//     frame (Pass3 C08-L3: never the WS URL) and the turn is recorded
//     into exactly that conversation (audit A20 H34)
//   - no key value ever appears in any message the client receives
//   - SERVER LOCK REMOVED (2026-12-05, user order): the client
//     connects with NO token at all and the server accepts the upgrade
//     directly — socketUrls holds exactly one URL, token-free.
//
// The browser side runs in Node: LiveCallClient's WebSocket is injected
// as a thin adapter over the `ws` client, and its mic/playback backend
// is a fake. (SERVER LOCK REMOVED 2026-12-05: the client reads no
// server token from localStorage anymore — the old stub is deleted.)

import assert from 'node:assert';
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
  type LiveConnectCallbacks,
  type LiveConnectFn,
  type LiveKeyStore,
  type LiveRecorder,
  type LiveSessionHandle,
  type VoiceLiveOptions,
} from '../voiceLive.ts';
import {
  LiveCallClient,
  type LiveCallAudio,
  type LiveCallState,
  type LiveSocket,
} from '../../../src/lib/liveCall.ts';
import { encodePcm16Base64 } from '../../../src/lib/voiceAudio.ts';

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

// ---- Fakes ---------------------------------------------------------------

class FakeKeyStore implements LiveKeyStore {
  leased = new Map<string, string>();

  isUsable(): Promise<boolean> {
    return Promise.resolve(true);
  }

  isOverBudget(): Promise<boolean> {
    return Promise.resolve(false);
  }

  lease(key: string, holder: string): Promise<boolean> {
    const held = this.leased.get(key);
    if (held && held !== holder) return Promise.resolve(false);
    this.leased.set(key, holder);
    return Promise.resolve(true);
  }

  release(key: string, holder: string): Promise<void> {
    if (this.leased.get(key) === holder) this.leased.delete(key);
    return Promise.resolve();
  }

  recordSuccess(): Promise<void> {
    return Promise.resolve();
  }

  recordFailure(): Promise<void> {
    return Promise.resolve();
  }
}

class FakeRecorder implements LiveRecorder {
  saved: Array<{ conversationId: string; userText: string; assistantText: string }> = [];
  recorded: Array<{ conversationId: string; userText: string; assistantText: string }> = [];

  saveTurn(conversationId: string, userText: string, assistantText: string): Promise<void> {
    this.saved.push({ conversationId, userText, assistantText });
    return Promise.resolve();
  }

  recordTurn(conversationId: string, userText: string, assistantText: string): Promise<void> {
    this.recorded.push({ conversationId, userText, assistantText });
    return Promise.resolve();
  }
}

interface FakeLiveCall {
  callbacks: LiveConnectCallbacks;
  closed: boolean;
}

/** Fake Google Live backend: records the live call; the test drives its
 * callbacks to simulate the model speaking, transcribing, interrupting. */
class FakeLiveFactory {
  calls: FakeLiveCall[] = [];

  connect: LiveConnectFn = (input) => {
    const call: FakeLiveCall = { callbacks: input.callbacks, closed: false };
    this.calls.push(call);
    const handle: LiveSessionHandle = {
      sendRealtimeInput: () => undefined,
      sendClientContent: () => undefined,
      close: () => {
        call.closed = true;
      },
    };
    return Promise.resolve(handle);
  };
}

class FakeAudio implements LiveCallAudio {
  micStarted = false;
  micStopped = false;
  playbackStopped = false;
  played: Array<{ pcm: Int16Array; sampleRate: number }> = [];

  startMic(): Promise<void> {
    this.micStarted = true;
    return Promise.resolve();
  }

  stopMic(): void {
    this.micStopped = true;
  }

  playAudio(pcm: Int16Array, sampleRate: number): void {
    this.played.push({ pcm, sampleRate });
  }

  stopPlayback(): void {
    this.playbackStopped = true;
  }
}

/** Thin adapter: a real `ws` client shaped as the LiveSocket the
 * LiveCallClient expects. Text frames arrive as strings. */
class WsAdapter implements LiveSocket {
  private readonly ws: WebSocket;
  readonly urls: string[] = [];

  constructor(url: string) {
    this.urls.push(url);
    // SEC-H1 (Phase 2): the voice upgrade now requires a pairing id.
    // A real browser sends the nexus_pair_id cookie automatically on
    // the same-origin upgrade; this raw ws client has no cookie jar,
    // so it presents the pairing as a header instead.
    this.ws = new WebSocket(url, { headers: { 'x-nexus-pairing': 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' } });
    this.ws.on('open', (ev: unknown) => {
      this.onopen?.(ev as Event);
    });
    this.ws.on('message', (d: WebSocket.RawData) => {
      const data =
        typeof d === 'string'
          ? d
          : Buffer.isBuffer(d)
            ? d.toString('utf-8')
            : Array.isArray(d)
              ? Buffer.concat(d).toString('utf-8')
              : Buffer.from(d).toString('utf-8');
      this.onmessage?.({ data } as unknown as MessageEvent);
    });
    this.ws.on('error', (ev: unknown) => {
      this.onerror?.(ev as Event);
    });
    // The `ws` 'close' listener gets (code, reason), NOT a DOM
    // CloseEvent — shape it into one, or the client can never read
    // ev.code (pool-full 1013 / 4401 fast-fail).
    this.ws.on('close', (code: number, reason: Buffer) => {
      this.onclose?.({ code, reason: reason.toString() } as unknown as CloseEvent);
    });
  }

  get readyState(): number {
    return this.ws.readyState;
  }

  send(data: string): void {
    this.ws.send(data);
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
  }

  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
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

const TEST_TOKEN = 'test-server-token-0123456789abcdef0123456789';

async function main(): Promise<void> {
  process.env.SERVER_AUTH_TOKEN = TEST_TOKEN;
  await initServerAuth();
  registerPairing('eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', { claimOwnerIfNone: false }); // pass1 A08-03 registered pairing
  ensureSessionAccess('chat-e2e', 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'); // pass1 A08-08 pre-owned chat
  // SERVER LOCK REMOVED (2026-12-05): no localStorage token stub — the
  // client never reads a server token anymore.

  const store = new FakeKeyStore();
  const recorder = new FakeRecorder();
  const factory = new FakeLiveFactory();
  const t = await startTestServer({
    watchdogMs: 5000,
    retryDelaysMs: [50],
    listKeys: () => Promise.resolve(['e2e-key-1']),
    keyStore: store,
    connectLive: factory.connect,
    recorder,
  });
  try {
    const audio = new FakeAudio();
    const states: LiveCallState[] = [];
    const userTurns: Array<{ text: string; turnId?: string }> = [];
    const assistantTurns: Array<{ text: string; turnId?: string }> = [];
    // Audit A20 user bar #2: interim (final: false) transcripts must
    // arrive live, before the turn completes.
    const interimUser: string[] = [];
    const interimAssistant: string[] = [];
    const errors: string[] = [];
    const socketUrls: string[] = [];
    const client = new LiveCallClient(
      {
        onState: (s) => {
          states.push(s);
        },
        onUserTranscript: (text, final, turnId) => {
          if (final) userTurns.push({ text, turnId });
          else interimUser.push(text);
        },
        onAssistantTranscript: (text, final, turnId) => {
          if (final) assistantTurns.push({ text, turnId });
          else interimAssistant.push(text);
        },
        onLevel: () => undefined,
        onError: (message) => {
          errors.push(message);
        },
      },
      {
        audio,
        socketFactory: (url: string) => {
          socketUrls.push(url);
          // The ws client is a real WebSocket on the wire; the DOM
          // WebSocket type is what the client expects.
          return new WsAdapter(url) as unknown as globalThis.WebSocket;
        },
        origin: t.url,
        conversationId: 'chat-e2e',
        sleep: () => Promise.resolve(),
      },
    );

    const started = client.start();
    await waitFor(() => factory.calls.length >= 1, 5000, 'Live backend connect');
    const live = factory.calls[0];
    live.callbacks.onopen?.();
    live.callbacks.onmessage({ setupComplete: true });
    assert.strictEqual(await started, true);
    check('real client reaches listening over the real proxy', () => {
      assert.strictEqual(client.currentState, 'listening');
      assert.ok(states.includes('listening'));
    });
    check('conversationId rides the config frame, not the WS URL (H34 + Pass3 C08-L3); single attempt, no token', () => {
      assert.strictEqual(socketUrls.length, 1, 'one attempt, no token retry anymore');
      assert.ok(!(socketUrls[0] || '').includes('conversationId'), 'C08-L3: conversationId must not ride the URL (access logs)');
      assert.ok(!(socketUrls[0] || '').includes('token='), 'the URL must not carry a token');
    });

    // The model speaks: audio + output transcription + turn complete.
    // (The audio part alone drives `speaking`; the transcription carries
    // the words — a text part here would append to the same pending turn
    // and double the words, so it is deliberately left out.)
    live.callbacks.onmessage({
      serverContent: {
        modelTurn: {
          parts: [
            { inlineData: { mimeType: 'audio/pcm;rate=24000', data: encodePcm16Base64(new Int16Array([10, -10, 20])) } },
          ],
        },
      },
    });
    await waitFor(() => audio.played.length >= 1, 5000, 'model audio played');
    check('model audio drives the client to speaking', () => {
      assert.strictEqual(client.currentState, 'speaking');
      assert.ok(states.includes('speaking'));
    });
    live.callbacks.onmessage({
      serverContent: {
        inputTranscription: { text: 'আমি একটি দোকান বানাতে চাই' },
        outputTranscription: { text: 'অবশ্যই, কী ধরনের দোকান?' },
        turnComplete: true,
      },
    });
    await waitFor(() => userTurns.length >= 1 && assistantTurns.length >= 1, 5000, 'transcripts round-trip');
    check('live interim transcripts arrive before the final turn (bar #2/#3)', () => {
      assert.ok(interimUser.length >= 1, 'user interim arrived live');
      assert.ok(interimUser.some((t) => t.includes('আমি একটি দোকান বানাতে চাই')));
      assert.ok(interimAssistant.length >= 1, 'model interim arrived live');
    });
    check('user transcript round-trips into onUserTranscript (C3)', () => {
      assert.deepStrictEqual(userTurns.map((u) => u.text), ['আমি একটি দোকান বানাতে চাই']);
      assert.ok((userTurns[0]?.turnId || '').startsWith('live-'), 'turnId dedupe key present');
    });
    check('model transcript round-trips into onAssistantTranscript (C3)', () => {
      assert.deepStrictEqual(assistantTurns.map((u) => u.text), ['অবশ্যই, কী ধরনের দোকান?']);
      assert.ok((assistantTurns[0]?.turnId || '').startsWith('live-'), 'turnId dedupe key present');
    });
    check('turn-complete returns the client to listening', () => {
      assert.strictEqual(client.currentState, 'listening');
    });

    // Barge-in: more model audio, then the server interrupts.
    audio.playbackStopped = false;
    live.callbacks.onmessage({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: encodePcm16Base64(new Int16Array([30, -30])) } }] },
      },
    });
    await waitFor(() => client.currentState === 'speaking', 5000, 'speaking again');
    live.callbacks.onmessage({ serverContent: { interrupted: true } });
    await waitFor(() => audio.playbackStopped, 5000, 'interrupted stops playback');
    check('interrupted stops playback (C3)', () => {
      assert.strictEqual(audio.playbackStopped, true);
      assert.strictEqual(client.currentState, 'listening');
    });

    // End the call: the server records the turn into chat-e2e exactly
    // once (H34 — not the fallback conversation).
    client.end();
    await waitFor(() => recorder.saved.length >= 1, 5000, 'saveTurn called');
    await waitFor(() => recorder.recorded.length >= 1, 5000, 'recordTurn called');
    check('turn recorded into the threaded conversation, exactly once', () => {
      assert.strictEqual(recorder.saved.length, 1);
      assert.strictEqual(recorder.saved[0].conversationId, 'chat-e2e');
      assert.strictEqual(recorder.saved[0].userText, 'আমি একটি দোকান বানাতে চাই');
      assert.strictEqual(recorder.saved[0].assistantText, 'অবশ্যই, কী ধরনের দোকান?');
      assert.strictEqual(recorder.recorded.length, 1);
      assert.strictEqual(recorder.recorded[0].conversationId, 'chat-e2e');
    });
    check('no key value reaches the client', () => {
      assert.strictEqual(errors.length, 0);
      assert.ok(!JSON.stringify(userTurns).includes('e2e-key-1'));
      assert.ok(!JSON.stringify(assistantTurns).includes('e2e-key-1'));
    });
    await waitFor(() => activeVoiceLiveCount() === 0, 5000, 'session count back to 0');
  } finally {
    await t.close();
  }

  console.log(`\nvoice-e2e: ${String(checks - failures.length)}/${String(checks)} checks passed`);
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
