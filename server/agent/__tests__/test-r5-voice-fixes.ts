// Round 5 voice fixes — pins for audit R5 finding R5-1 (voice /
// live-call / TTS slice, base 8353595).
//
// Run: npx tsx server/agent/__tests__/test-r5-voice-fixes.ts
// Exit 0 on pass, non-zero on failure.
//
//   R5-1 — the R4-1 epoch guard was incomplete: a stale attempt's
//          onerror / onclose / onmessage callbacks had no epoch
//          check, so after the current attempt went ready a stale
//          socket could kill the live call (onerror / onclose) or
//          inject a phantom final model transcript into the live
//          call and, via flushTurn, into the durable chat record
//          (onmessage serverContent). The fix captures the attempt
//          epoch in attemptConnect's callbacks the same way the
//          .then already does, and each callback ignores the event
//          when its epoch is no longer current. Behavioural pins
//          below extend the R4-1 scenario-A pin: attempt 1 errors
//          pre-setup while its connect promise never resolves, so
//          no handle is ever stored for the failover loop to close;
//          attempt 2 opens normally and sends ready; then the stale
//          attempt-1 callbacks are fired and must have no effect,
//          while the current attempt's own callbacks still work.

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { initServerAuth } from '../../auth.ts';
import { registerPairing } from '../pairingRegistry.ts';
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

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VOICE_LIVE_SRC = fs.readFileSync(path.join(HERE, '../voiceLive.ts'), 'utf8');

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
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(
  cond: () => boolean,
  timeoutMs = 5000,
  label = 'condition',
): Promise<void> {
  const started = Date.now();
  while (!cond()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await sleep(10);
  }
}

function assertPresent(haystack: string, needle: string, where: string): void {
  assert.ok(haystack.includes(needle), `${where} is missing ${JSON.stringify(needle)}`);
}

// ---------------------------------------------------------------------------
// Fakes (same shape as test-r4-voice-fixes.ts)
// ---------------------------------------------------------------------------
class FakeKeyStore implements LiveKeyStore {
  leased = new Map<string, string>();
  successes: string[] = [];
  failures: Array<{ key: string; status?: number; message?: string | null }> = [];
  usableKeys: Set<string>;

  constructor(keys: string[]) {
    this.usableKeys = new Set(keys);
  }

  isUsable(key: string): Promise<boolean> {
    return Promise.resolve(this.usableKeys.has(key));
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

function rawDataToString(d: WebSocket.RawData): string {
  if (typeof d === 'string') return d;
  if (Buffer.isBuffer(d)) return d.toString('utf-8');
  if (Array.isArray(d)) return Buffer.concat(d).toString('utf-8');
  return Buffer.from(d).toString('utf-8');
}

interface ClientCapture {
  ws: WebSocket;
  messages: unknown[];
  closeCode: number | null;
}

async function connectClient(url: string, query: string, extraHeaders: Record<string, string> = {}): Promise<ClientCapture> {
  // SEC-H1 (Phase 2): the voice upgrade now requires a pairing id — a
  // token alone no longer opens a live call. The harness presents one
  // by default (a caller may override it via extraHeaders) so the
  // checks below exercise session behaviour, not the gate.
  const ws = new WebSocket(`${url}/api/voice/live${query}`, {
    headers: { 'x-nexus-pairing': 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', ...extraHeaders },
  });
  const cap: ClientCapture = { ws, messages: [], closeCode: null };
  ws.on('message', (d) => {
    const text = rawDataToString(d);
    try {
      cap.messages.push(JSON.parse(text));
    } catch {
      cap.messages.push(text);
    }
  });
  ws.on('close', (code) => {
    cap.closeCode = code;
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

function readyCount(client: ClientCapture): number {
  return client.messages.filter((m) => (m as { type?: string }).type === 'ready').length;
}

function messagesOf(client: ClientCapture, type: string): Array<Record<string, unknown>> {
  return client.messages.filter((m) => (m as { type?: string }).type === type) as Array<
    Record<string, unknown>
  >;
}

const TEST_TOKEN = 'test-server-token-0123456789abcdef0123456789';
const KEYS = ['key-A-111111'];

/** A live session whose first attempt errored pre-setup with its connect
 * promise never resolving (the R4-1 scenario-A shape), and whose second
 * attempt is ready. Returns the server, factory, recorder and client. */
async function startStaleAttemptSession(): Promise<{
  t: TestServer;
  factory: FakeLiveFactory;
  recorder: FakeRecorder;
  client: ClientCapture;
}> {
  const store = new FakeKeyStore(KEYS);
  const recorder = new FakeRecorder();
  const factory = new FakeLiveFactory((call) => {
    if (factory.calls.length === 1) {
      call.callbacks.onerror?.(new Error('stale socket error'));
      return new Promise<void>(() => undefined);
    }
    return undefined;
  });
  const t = await startTestServer({
    watchdogMs: 5000,
    retryDelaysMs: [10],
    listKeys: () => Promise.resolve([...KEYS]),
    keyStore: store,
    connectLive: factory.connect,
    recorder,
  });
  const client = await connectClient(t.url, '?token=' + TEST_TOKEN);
  await waitFor(() => factory.calls.length >= 2, 5000, 'second connect attempt started');
  factory.calls[1].callbacks.onmessage({ setupComplete: true });
  await waitFor(() => readyCount(client) >= 1, 5000, 'ready from the current attempt');
  return { t, factory, recorder, client };
}

async function main(): Promise<void> {
  process.env.SERVER_AUTH_TOKEN = TEST_TOKEN;
  await initServerAuth();
  registerPairing('eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', { claimOwnerIfNone: false }); // pass1 A08-03 registered pairing

  // --- R5-1 source pins -------------------------------------------------
  check('R5-1: onerror ignores a stale attempt (epoch check)', () => {
    // Anchor inside attemptConnect (an earlier onerror/onclose pair
    // exists in the real-SDK adapter above it).
    const attemptStart = VOICE_LIVE_SRC.indexOf('onmessage: (msg) => {');
    const span = VOICE_LIVE_SRC.slice(
      VOICE_LIVE_SRC.indexOf('onerror: (err) => {', attemptStart),
      VOICE_LIVE_SRC.indexOf('onclose: () => {', attemptStart),
    );
    assert.ok(span.length > 0, 'attemptConnect onerror callback must exist');
    assertPresent(span, 'if (epoch !== this.setupEpoch) return;', 'onerror must ignore a stale attempt epoch');
  });

  check('R5-1: onclose ignores a stale attempt (epoch check)', () => {
    const attemptStart = VOICE_LIVE_SRC.indexOf('onmessage: (msg) => {');
    const span = VOICE_LIVE_SRC.slice(
      VOICE_LIVE_SRC.indexOf('onclose: () => {', attemptStart),
      VOICE_LIVE_SRC.indexOf('.then((handle) => {'),
    );
    assert.ok(span.length > 0, 'attemptConnect onclose callback must exist');
    assertPresent(span, 'if (epoch !== this.setupEpoch) return;', 'onclose must ignore a stale attempt epoch');
  });

  check('R5-1: onLiveMessage takes the firing attempt epoch and drops stale messages', () => {
    assertPresent(
      VOICE_LIVE_SRC,
      'this.onLiveMessage(msg, settle, epoch);',
      'onmessage must pass its attempt epoch to onLiveMessage',
    );
    assertPresent(
      VOICE_LIVE_SRC,
      'if (epoch !== undefined && epoch !== this.setupEpoch) return;',
      'onLiveMessage must drop a message from a stale attempt epoch',
    );
  });

  check('R5-1: the R4-1 setupComplete settle-identity guard is still in place', () => {
    assertPresent(
      VOICE_LIVE_SRC,
      'if (msg.setupComplete && setupSettle === this.setupWaiter) {',
      'onLiveMessage must still accept setupComplete only from the current attempt',
    );
  });

  // --- R5-1 S1: stale onerror after ready must not kill the call -------
  {
    const { t, factory, client } = await startStaleAttemptSession();
    try {
      factory.calls[0].callbacks.onerror?.(new Error('late stale socket error'));
      await sleep(150);
      check('R5-1 S1: a stale onerror after ready does not kill the live call', () => {
        assert.strictEqual(activeVoiceLiveCount(), 1, 'the session must stay live');
        assert.strictEqual(client.closeCode, null, 'the browser socket must stay open');
        assert.strictEqual(messagesOf(client, 'error').length, 0, 'no live-error must reach the browser');
        assert.strictEqual(messagesOf(client, 'ended').length, 0, 'no ended must reach the browser');
        assert.strictEqual(factory.calls[1].closed, false, 'the current Live handle must stay open');
      });
      // The live session is genuinely still working: the current
      // attempt's own model turn still reaches the browser.
      factory.calls[1].callbacks.onmessage({
        serverContent: { modelTurn: { parts: [{ text: 'REAL-REPLY' }] }, turnComplete: true },
      });
      await waitFor(
        () =>
          messagesOf(client, 'transcript').some(
            (m) => m.final === true && m.text === 'REAL-REPLY',
          ),
        5000,
        'real model turn from the current attempt',
      );
      check('R5-1 S1: the current attempt still delivers model turns after a stale onerror', () => {
        assert.ok(
          messagesOf(client, 'transcript').some((m) => m.final === true && m.text === 'REAL-REPLY'),
          'the real final transcript must arrive',
        );
      });
      client.ws.close();
      await waitFor(() => activeVoiceLiveCount() === 0, 5000, 'session closed');
    } finally {
      await t.close();
    }
  }

  // --- R5-1 S2: stale onclose after ready must not end the call --------
  {
    const { t, factory, client } = await startStaleAttemptSession();
    try {
      factory.calls[0].callbacks.onclose?.();
      await sleep(150);
      check('R5-1 S2: a stale onclose after ready does not end the live call', () => {
        assert.strictEqual(activeVoiceLiveCount(), 1, 'the session must stay live');
        assert.strictEqual(client.closeCode, null, 'the browser socket must stay open');
        assert.strictEqual(messagesOf(client, 'ended').length, 0, 'no ended must reach the browser');
        assert.strictEqual(factory.calls[1].closed, false, 'the current Live handle must stay open');
      });
      client.ws.close();
      await waitFor(() => activeVoiceLiveCount() === 0, 5000, 'session closed');
    } finally {
      await t.close();
    }
  }

  // --- R5-1 S3: stale onmessage after ready must not inject a turn -----
  {
    const { t, factory, recorder, client } = await startStaleAttemptSession();
    try {
      factory.calls[0].callbacks.onmessage({
        serverContent: { modelTurn: { parts: [{ text: 'STALE-INJECTED' }] }, turnComplete: true },
      });
      await sleep(150);
      check('R5-1 S3: a stale modelTurn after ready emits no transcript', () => {
        assert.strictEqual(activeVoiceLiveCount(), 1, 'the session must stay live');
        assert.ok(
          !messagesOf(client, 'transcript').some((m) => m.text === 'STALE-INJECTED'),
          'no transcript carrying the stale text must reach the browser',
        );
        assert.strictEqual(messagesOf(client, 'turn-complete').length, 0, 'no turn-complete must be emitted');
      });
      // Close the call: the close-time saveTurn/recordTurn must not
      // carry the phantom turn into the durable chat record either.
      client.ws.close();
      await waitFor(() => activeVoiceLiveCount() === 0, 5000, 'session closed');
      check('R5-1 S3: the phantom turn is not recorded into the durable chat record', () => {
        const savedText = [...recorder.saved, ...recorder.recorded]
          .map((r) => `${r.userText}\n${r.assistantText}`)
          .join('\n');
        assert.ok(!savedText.includes('STALE-INJECTED'), 'the recorded transcript must not contain the stale text');
      });
    } finally {
      await t.close();
    }
  }

  // --- Positive control: the CURRENT attempt's callbacks still act ------
  // The epoch guard must be selective, not a blanket suppression: a
  // live error from the current socket still ends the call, and a
  // live model turn from it still arrives.
  {
    const store = new FakeKeyStore(KEYS);
    const recorder = new FakeRecorder();
    const factory = new FakeLiveFactory(() => undefined);
    const t = await startTestServer({
      watchdogMs: 5000,
      retryDelaysMs: [10],
      listKeys: () => Promise.resolve([...KEYS]),
      keyStore: store,
      connectLive: factory.connect,
      recorder,
    });
    try {
      const client = await connectClient(t.url, '?token=' + TEST_TOKEN);
      await waitFor(() => factory.calls.length >= 1, 5000, 'first connect attempt started');
      factory.calls[0].callbacks.onmessage({ setupComplete: true });
      await waitFor(() => readyCount(client) >= 1, 5000, 'ready from the current attempt');
      factory.calls[0].callbacks.onmessage({
        serverContent: { modelTurn: { parts: [{ text: 'LIVE-REPLY' }] }, turnComplete: true },
      });
      await waitFor(
        () =>
          messagesOf(client, 'transcript').some(
            (m) => m.final === true && m.text === 'LIVE-REPLY',
          ),
        5000,
        'live model turn from the current attempt',
      );
      check('R5-1 control: the current attempt model turn still arrives', () => {
        assert.ok(
          messagesOf(client, 'transcript').some((m) => m.final === true && m.text === 'LIVE-REPLY'),
          'the live final transcript must arrive',
        );
      });
      factory.calls[0].callbacks.onerror?.(new Error('live socket error'));
      await waitFor(() => activeVoiceLiveCount() === 0, 5000, 'session ended by the live error');
      check('R5-1 control: the current attempt onerror still ends the call', () => {
        assert.strictEqual(messagesOf(client, 'error').length, 1, 'one live-error must reach the browser');
        assert.strictEqual(messagesOf(client, 'ended').length, 1, 'one ended must reach the browser');
      });
    } finally {
      await t.close();
    }
  }

  console.log(`\nr5-voice-fixes: ${String(checks - failures.length)}/${String(checks)} checks passed`);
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
