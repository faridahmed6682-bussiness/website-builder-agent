// Voice-task execution test — live call like Muse AI (2026-12-03).
//
// Run: npx tsx server/agent/__tests__/test-voice-task-exec.ts
// Exit 0 on pass, non-zero on failure.
//
// Proves, with a FAKE Google Live backend and a FAKE turn runner (no
// real key, no real Google call, no file writes), that a spoken command
// reaches the SAME execution path as a typed message:
//   - a spoken task ("একটা ওয়েবসাইট বানাও") is handed to the REAL
//     voice-task bridge (createVoiceTurnExecutor), which classifies it
//     with the same decideIntent the typed path uses and calls the turn
//     runner with the request a typed message would produce
//     (messages: [{ role: 'user', parts: [{ text }] }], sessionId =
//     the call's conversation, pairingId = the caller's owner key)
//   - the runner's progress events reach the browser over the voice WS
//     (live_browser opens the tab, action shows as status), exactly
//     like a typed turn's SSE events
//   - the result is injected back into the Live session via
//     sendClientContent, so the model SPEAKS it (and its transcription
//     lands in chat like any other model reply)
//   - a spoken casual turn ("হ্যালো, কেমন আছো?") is NOT executed —
//     the Live model already answered it by voice
//   - the close-time transcript save does not double-record executed
//     turns (the orchestrator already saved them): the executed user
//     text and the spoken delivery of its result are absent from the
//     save, while the casual turn is present.

import assert from 'node:assert';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { initServerAuth } from '../../auth.ts';
import { registerPairing } from '../pairingRegistry.ts';
import { ensureSessionAccess } from '../sessionOwnership.ts';
import {
  attachVoiceLive,
  closeAllVoiceLiveSessions,
  type LiveConnectCallbacks,
  type LiveConnectFn,
  type LiveKeyStore,
  type LiveRecorder,
  type LiveSessionHandle,
  type VoiceLiveOptions,
} from '../voiceLive.ts';
import { createVoiceTurnExecutor } from '../voiceTaskBridge.ts';
import type { OrchestratedChatRequest } from '../apiOrchestrator.ts';
import type { VoiceTurnRunner } from '../voiceTaskBridge.ts';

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
  /** sendClientContent payloads, in order — the spoken results. */
  injections: Array<{ text: string }>;
}

/** Fake Google Live backend: records the live call; the test drives its
 * callbacks and reads what the server injects back. */
class FakeLiveFactory {
  calls: FakeLiveCall[] = [];

  connect: LiveConnectFn = (input) => {
    const call: FakeLiveCall = { callbacks: input.callbacks, closed: false, injections: [] };
    this.calls.push(call);
    const handle: LiveSessionHandle = {
      sendRealtimeInput: () => undefined,
      sendClientContent: (params) => {
        const turns = (params as { turns?: Array<{ parts?: Array<{ text?: string }> }> }).turns ?? [];
        for (const turn of turns) {
          for (const part of turn.parts ?? []) {
            if (typeof part.text === 'string') call.injections.push({ text: part.text });
          }
        }
      },
      close: () => {
        call.closed = true;
      },
    };
    return Promise.resolve(handle);
  };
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
  ensureSessionAccess('chat-task', 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'); // pass1 A08-08 pre-owned chat

  const store = new FakeKeyStore();
  const recorder = new FakeRecorder();
  const factory = new FakeLiveFactory();

  // The REAL bridge, with a FAKE turn runner: it records the exact
  // request the typed-message path would receive and returns canned
  // text, firing one live_browser + one action event like a real turn.
  const runnerRequests: OrchestratedChatRequest[] = [];
  const runner: VoiceTurnRunner = (req, options) => {
    runnerRequests.push(req);
    options?.onEvent?.({ type: 'action', action: 'Building the website…' });
    options?.onEvent?.({
      type: 'live_browser',
      sessionId: 'browser-tab-1',
      url: 'https://ai.studio/apps',
    });
    options?.onEvent?.({ type: 'preview_ready', url: '/projects/chat-task/index.html' });
    return Promise.resolve({ text: 'সাইট বানানো শেষ। প্রিভিউ খুলে দেখো।', previewUrl: '/projects/chat-task/index.html' });
  };
  const executeTurn = createVoiceTurnExecutor({ runTurn: runner });

  const t = await startTestServer({
    watchdogMs: 5000,
    retryDelaysMs: [50],
    listKeys: () => Promise.resolve(['task-key-1']),
    keyStore: store,
    connectLive: factory.connect,
    recorder,
    executeTurn,
  });

  try {
    // Raw browser socket: observe exactly what the server sends.
    const wsUrl = `${t.url.replace(/^http/, 'ws')}/api/voice/live?conversationId=chat-task&token=${TEST_TOKEN}`;
    // SEC-H1 (Phase 2): the voice upgrade now requires a pairing id.
    const ws = new WebSocket(wsUrl, { headers: { 'x-nexus-pairing': 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' } });
    const frames: Array<Record<string, unknown>> = [];
    ws.on('message', (d: WebSocket.RawData) => {
      try {
        const text =
          typeof d === 'string'
            ? d
            : Buffer.isBuffer(d)
              ? d.toString('utf-8')
              : Array.isArray(d)
                ? Buffer.concat(d).toString('utf-8')
                : Buffer.from(d).toString('utf-8');
        frames.push(JSON.parse(text) as Record<string, unknown>);
      } catch {
        /* ignore non-JSON frames */
      }
    });
    await waitFor(() => factory.calls.length >= 1, 5000, 'Live backend connect');
    const live = factory.calls[0];
    live.callbacks.onopen?.();
    live.callbacks.onmessage({ setupComplete: true });
    await waitFor(() => frames.some((f) => f.type === 'ready'), 5000, 'ready frame');

    // --- Turn 1: a spoken TASK -------------------------------------------
    live.callbacks.onmessage({
      serverContent: {
        inputTranscription: { text: 'একটা ওয়েবসাইট বানাও' },
        turnComplete: true,
      },
    });
    await waitFor(() => runnerRequests.length >= 1, 5000, 'runner called for the task turn');
    check('spoken task reaches the typed-message path (same request shape)', () => {
      assert.strictEqual(runnerRequests.length, 1);
      const req = runnerRequests[0];
      assert.deepStrictEqual(req.messages, [{ role: 'user', parts: [{ text: 'একটা ওয়েবসাইট বানাও' }] }]);
      assert.strictEqual(req.sessionId, 'chat-task');
      // SEC-H1 (Phase 2): the spoken turn runs the typed-message path
      // with the caller's pairing id, so the turn's self-fetches and
      // live-tab access pass the pairing gate exactly like a typed
      // turn from the same browser.
      assert.strictEqual(req.pairingId, 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee');
    });
    check('turn progress reaches the browser (live_browser + status + preview)', () => {
      const browser = frames.find((f) => f.type === 'live_browser');
      assert.ok(browser, 'live_browser frame forwarded');
      assert.strictEqual(browser.sessionId, 'browser-tab-1');
      assert.strictEqual(browser.url, 'https://ai.studio/apps');
      const status = frames.find((f) => f.type === 'status');
      assert.ok(status, 'action forwarded as status');
      assert.strictEqual(status.message, 'Building the website…');
      const preview = frames.find((f) => f.type === 'preview_ready');
      assert.ok(preview, 'preview_ready frame forwarded');
      assert.strictEqual(preview.url, '/projects/chat-task/index.html');
    });
    check('final user transcript arrives in chat', () => {
      const final = frames.find((f) => f.type === 'transcript' && f.role === 'user' && f.final === true);
      assert.ok(final, 'final user transcript forwarded');
      assert.strictEqual(final.text, 'একটা ওয়েবসাইট বানাও');
    });
    await waitFor(() => live.injections.length >= 1, 5000, 'result injected into the Live session');
    check('result is injected back so the model SPEAKS it', () => {
      assert.strictEqual(live.injections.length, 1);
      assert.ok((live.injections[0]?.text || '').includes('সাইট বানানো শেষ। প্রিভিউ খুলে দেখো।'));
    });

    // The model speaks the injected result: its transcription lands in
    // chat like any other model reply (no second transcript is sent by
    // the server — one copy only).
    live.callbacks.onmessage({
      serverContent: {
        outputTranscription: { text: 'সাইট বানানো শেষ। প্রিভিউ খুলে দেখো।' },
        turnComplete: true,
      },
    });
    await waitFor(
      () => frames.some((f) => f.type === 'transcript' && f.role === 'model' && f.final === true),
      5000,
      'delivery transcript',
    );
    check('spoken delivery appears in chat exactly once', () => {
      const finals = frames.filter((f) => f.type === 'transcript' && f.role === 'model' && f.final === true);
      assert.strictEqual(finals.length, 1);
      assert.strictEqual(finals[0]?.text, 'সাইট বানানো শেষ। প্রিভিউ খুলে দেখো।');
    });

    // --- Turn 2: a spoken CASUAL turn ------------------------------------
    live.callbacks.onmessage({
      serverContent: {
        inputTranscription: { text: 'হ্যালো, কেমন আছো?' },
        outputTranscription: { text: 'ভালো আছি।' },
        turnComplete: true,
      },
    });
    await waitFor(
      () => frames.filter((f) => f.type === 'transcript' && f.role === 'user' && f.final === true).length >= 2,
      5000,
      'casual user transcript',
    );
    // Give the queue a moment: a casual turn must NOT reach the runner.
    await new Promise((r) => setTimeout(r, 200));
    check('spoken casual turn is NOT executed (Live model already answered)', () => {
      assert.strictEqual(runnerRequests.length, 1, 'runner must not be called again');
      assert.strictEqual(live.injections.length, 1, 'nothing injected for a casual turn');
    });

    // --- End the call: no double record ----------------------------------
    ws.close();
    await waitFor(() => recorder.saved.length >= 1, 5000, 'saveTurn called');
    check('close-time save skips executed turns, keeps the casual turn', () => {
      assert.strictEqual(recorder.saved.length, 1);
      assert.strictEqual(recorder.saved[0].conversationId, 'chat-task');
      assert.strictEqual(recorder.saved[0].userText, 'হ্যালো, কেমন আছো?');
      assert.strictEqual(recorder.saved[0].assistantText, 'ভালো আছি।');
      assert.ok(!recorder.saved[0].userText.includes('একটা ওয়েবসাইট বানাও'));
      assert.ok(!recorder.saved[0].assistantText.includes('সাইট বানানো শেষ'));
    });
    check('no key value reaches the client', () => {
      assert.ok(!JSON.stringify(frames).includes('task-key-1'));
    });
  } finally {
    await t.close();
  }

  console.log(`\nvoice-task-exec: ${String(checks - failures.length)}/${String(checks)} checks passed`);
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
