// Round 4 voice fixes — pins for audit R4 findings R4-1–R4-3 (voice /
// live-call / TTS slice, base df23827).
//
// Run: npx tsx server/agent/__tests__/test-r4-voice-fixes.ts
// Exit 0 on pass, non-zero on failure.
//
//   R4-1 — a stale attempt's setupComplete / handle must be ignored:
//          onLiveMessage accepts setupComplete only when the firing
//          attempt's settle IS the current setupWaiter, and the
//          connectLive .then stores a handle only when its attempt
//          epoch is still current. Behavioural pins below drive a fake
//          Live factory whose first attempt errors pre-setup while its
//          socket stays open, then delivers the stale setupComplete
//          (scenario A) / resolves its handle (scenario B) during the
//          second attempt.
//   R4-2 — VoiceInput.transcribeBlob guards a non-JSON transcribe
//          answer like the TTS slice already does, with a distinct
//          message for the 10 MB cap's HTML 413 (source pins; the
//          component has no headless runtime).
//   R4-3 — docs/voice-phone-check.md carries a phone step for the
//          R3-1 flow (New Chat -> live call -> turns in the NEW chat)
//          and no longer quotes the stale full-suite line (source pins).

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
const VOICE_INPUT_SRC = fs.readFileSync(
  path.join(HERE, '../../../src/components/VoiceInput.tsx'),
  'utf8',
);
const PHONE_CHECK_DOC = fs.readFileSync(
  path.join(HERE, '../../../docs/voice-phone-check.md'),
  'utf8',
);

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
// Fakes (same shape as test-voice-live.ts)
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

const TEST_TOKEN = 'test-server-token-0123456789abcdef0123456789';
const KEYS = ['key-A-111111'];

async function main(): Promise<void> {
  process.env.SERVER_AUTH_TOKEN = TEST_TOKEN;
  await initServerAuth();
  registerPairing('eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee', { claimOwnerIfNone: false }); // pass1 A08-03 registered pairing

  // --- R4-1 source pins -------------------------------------------------
  check('R4-1: onLiveMessage accepts setupComplete only from the current attempt (settle identity)', () => {
    assertPresent(
      VOICE_LIVE_SRC,
      'if (msg.setupComplete && setupSettle === this.setupWaiter) {',
      'onLiveMessage must compare the firing attempt settle with the current waiter',
    );
  });

  check('R4-1: attemptConnect tracks an attempt epoch', () => {
    assertPresent(VOICE_LIVE_SRC, 'private setupEpoch = 0;', 'VoiceLiveSession must track a setup epoch');
    assertPresent(VOICE_LIVE_SRC, 'const epoch = ++this.setupEpoch;', 'attemptConnect must capture its epoch');
  });

  check('R4-1: a handle resolving after a later attempt started is closed, not stored', () => {
    const thenSpan = VOICE_LIVE_SRC.slice(
      VOICE_LIVE_SRC.indexOf('.then((handle) => {'),
      VOICE_LIVE_SRC.indexOf('.catch((err: unknown) => {'),
    );
    assert.ok(thenSpan.length > 0, 'attemptConnect .then block must exist');
    assertPresent(thenSpan, 'if (epoch !== this.setupEpoch) {', 'the .then must check the handle epoch');
    assertPresent(thenSpan, 'handle.close();', 'a stale-epoch handle must be closed at once');
  });

  // --- R4-2 source pins -------------------------------------------------
  check('R4-2: VoiceInput guards a non-JSON transcribe answer like the TTS slice', () => {
    assertPresent(
      VOICE_INPUT_SRC,
      'await res.json().catch(() => null)',
      'transcribeBlob must guard res.json() like voiceTtsPlayer.ts',
    );
    assert.ok(
      !VOICE_INPUT_SRC.includes('await res.json();'),
      'transcribeBlob must not keep the bare unguarded res.json() call',
    );
  });

  check('R4-2: VoiceInput names the 10 MB cap (HTML 413) before parsing', () => {
    assertPresent(VOICE_INPUT_SRC, "if (res.status === 413)", 'transcribeBlob must check for 413');
    assertPresent(
      VOICE_INPUT_SRC,
      "throw new Error('Recording too long — try a shorter hold.');",
      'a 413 must surface a friendly recording-too-long message',
    );
    assert.ok(
      VOICE_INPUT_SRC.indexOf('res.status === 413') < VOICE_INPUT_SRC.indexOf('res.json()'),
      'the 413 check must come before any parse is attempted',
    );
    assertPresent(
      VOICE_INPUT_SRC,
      "throw new Error('Transcription failed — try again.');",
      'a non-JSON body must fall back to a plain failure message, not a SyntaxError',
    );
  });

  // --- R4-3 source pins -------------------------------------------------
  check('R4-3: phone doc has a phone step for the R3-1 new-chat flow', () => {
    assertPresent(PHONE_CHECK_DOC, 'R3-1', 'the phone doc must name the R3-1 flow');
    assertPresent(PHONE_CHECK_DOC, 'New Chat', 'the R3-1 step must start from New Chat');
    assertPresent(
      PHONE_CHECK_DOC,
      'সেই নতুন চ্যাটেই',
      'the R3-1 step must require the turns to land in the new chat',
    );
  });

  check('R4-3: phone doc no longer quotes the stale full-suite line', () => {
    assert.ok(
      !PHONE_CHECK_DOC.includes('95 PASS / 8 FAIL'),
      'the stale "95 PASS / 8 FAIL" suite line must be gone',
    );
    assertPresent(
      PHONE_CHECK_DOC,
      'No full-suite PASS/FAIL',
      'the doc must say plainly that no full-suite total is quoted',
    );
  });

  // --- R4-1 scenario A: stale setupComplete during attempt 2 -----------
  // Attempt 1 errors pre-setup (onerror, socket stays open — its connect
  // promise never resolves). During attempt 2 the stale socket delivers
  // setupComplete: it must NOT mark the session ready. Only attempt 2's
  // own setupComplete may do that.
  {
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
    try {
      const client = await connectClient(t.url, '?token=' + TEST_TOKEN);
      await waitFor(() => factory.calls.length >= 2, 5000, 'second connect attempt started');
      // The stale socket delivers setupComplete during attempt 2.
      factory.calls[0].callbacks.onmessage({ setupComplete: true });
      await sleep(100);
      check('R4-1: a stale attempt setupComplete never sends ready (scenario A)', () => {
        assert.strictEqual(readyCount(client), 0, 'no ready must reach the browser from the stale attempt');
        assert.strictEqual(store.successes.length, 0, 'no key success must be recorded for a session that never opened');
      });
      // The real attempt's own setupComplete still opens the call.
      factory.calls[1].callbacks.onmessage({ setupComplete: true });
      await waitFor(() => readyCount(client) >= 1, 5000, 'ready from the current attempt');
      check('R4-1: the current attempt setupComplete still sends exactly one ready (scenario A)', () => {
        assert.strictEqual(readyCount(client), 1);
        assert.strictEqual(store.successes.length, 1);
      });
      client.ws.close();
      await waitFor(() => activeVoiceLiveCount() === 0, 5000, 'session closed');
    } finally {
      await t.close();
    }
  }

  // --- R4-1 scenario B: stale handle resolving during attempt 2 --------
  // Attempt 1 errors pre-setup while its connect promise is gated.
  // Attempt 2 opens normally; only then does attempt 1's connect
  // resolve. The stale handle must be closed at once and must NOT
  // overwrite the live handle — mic audio sent after that must still
  // reach attempt 2's session, never the stale one.
  {
    const store = new FakeKeyStore(KEYS);
    const recorder = new FakeRecorder();
    let releaseGate: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const factory = new FakeLiveFactory((call) => {
      if (factory.calls.length === 1) {
        call.callbacks.onerror?.(new Error('stale socket error'));
        return gate;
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
    try {
      const client = await connectClient(t.url, '?token=' + TEST_TOKEN);
      await waitFor(() => factory.calls.length >= 2, 5000, 'second connect attempt started');
      factory.calls[1].callbacks.onmessage({ setupComplete: true });
      await waitFor(() => readyCount(client) >= 1, 5000, 'ready from the current attempt');
      // NOW the stale attempt's connect resolves — after the live
      // session is already open.
      releaseGate();
      await waitFor(() => factory.calls[0].closed, 5000, 'stale Live handle closed');
      check('R4-1: a handle resolving after a later attempt started is closed, not stored (scenario B)', () => {
        assert.strictEqual(factory.calls[0].closed, true, 'the stale handle must be closed at once');
        assert.strictEqual(factory.calls[1].closed, false, 'the current handle must stay open');
        assert.strictEqual(readyCount(client), 1, 'no second ready must be sent');
        assert.strictEqual(client.closeCode, null, 'the browser socket must stay open');
      });
      client.ws.send(JSON.stringify({ type: 'audio', data: Buffer.from([0, 1, 2, 3]).toString('base64') }));
      await waitFor(() => factory.calls[1].sentAudio.length >= 1, 5000, 'mic audio relayed to the live session');
      check('R4-1: mic audio still reaches the current session after the stale handle resolves (scenario B)', () => {
        assert.strictEqual(factory.calls[1].sentAudio.length, 1);
        assert.strictEqual(factory.calls[0].sentAudio.length, 0, 'no audio must leak to the stale session');
      });
      client.ws.close();
      await waitFor(() => activeVoiceLiveCount() === 0, 5000, 'session closed');
    } finally {
      await t.close();
    }
  }

  console.log(`\nr4-voice-fixes: ${String(checks - failures.length)}/${String(checks)} checks passed`);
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
