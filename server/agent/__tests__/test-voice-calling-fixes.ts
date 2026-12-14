// Regression tests for Live Calling & Voice bug fixes:
//   - Model error classification (1008 / 404 model-not-found vs key/quota errors) & key scrubbing
//   - Model failover without penalizing healthy API keys, plus 'model-unavailable' when all models fail
//   - googleSub threading from VoiceLiveSession -> executeTurn & voiceTaskBridge
//   - Pre-setup error scrubbing and v1beta/User-Agent Live API configuration
//   - Local session pairing cookie endpoint + TTS/Transcribe googleSub scoping

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import {
  attachVoiceLive,
  classifyLiveError,
  closeAllVoiceLiveSessions,
  type LiveConnectFn,
  type LiveKeyStore,
  type LiveRecorder,
  type VoiceLiveOptions,
  type VoiceTurnRequest,
} from '../voiceLive.ts';
import { registerPairing } from '../pairingRegistry.ts';
import { ensureSessionAccess } from '../sessionOwnership.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..', '..');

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

async function waitFor(cond: () => boolean, timeoutMs = 4000, label = 'condition'): Promise<void> {
  const started = Date.now();
  while (!cond()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

class TestKeyStore implements LiveKeyStore {
  usableKeys: Set<string>;
  failures: Array<{ key: string; status?: number; message?: string | null }> = [];
  successes: string[] = [];
  leased = new Map<string, string>();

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

const noopRecorder: LiveRecorder = {
  saveTurn: async () => undefined,
  recordTurn: async () => undefined,
};

const TEST_PAIR_COOKIE = 'nexus_pair_id=cccccccccccccccccccccccccccccccc';

async function startWsHost(
  opts: VoiceLiveOptions,
): Promise<{ server: Server; url: string; close: () => Promise<void> }> {
  const server = createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  attachVoiceLive(server, opts);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  return {
    server,
    url: `ws://127.0.0.1:${String(addr.port)}/api/voice/live?conversationId=conv-fix`,
    close: async () => {
      await closeAllVoiceLiveSessions();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function run(): Promise<void> {
  registerPairing('cccccccccccccccccccccccccccccccc', { claimOwnerIfNone: false }); // pass1 A08-03
  ensureSessionAccess('conv-fix', 'cccccccccccccccccccccccccccccccc');
  // 1. classifyLiveError model-error detection & key scrubbing
  check('classifyLiveError marks WS 1008 model-not-found as isModelError', () => {
    const err = Object.assign(
      new Error('WS 1008: models/gemini-4-live is not found for api version v1beta or not supported for bidiGenerateContent'),
      { code: 1008 },
    );
    const out = classifyLiveError(err);
    assert.strictEqual(out.status, 1008);
    assert.strictEqual(out.isModelError, true);
  });

  check('classifyLiveError marks 404 as isModelError and scrubs API keys', () => {
    const fakeKey = 'AIzaSyTestSecretKeyValue1234567890abcd';
    const out = classifyLiveError({
      status: 404,
      message: `Requested entity not found using key=${fakeKey}`,
    });
    assert.strictEqual(out.status, 404);
    assert.strictEqual(out.isModelError, true);
    assert.ok(!out.message.includes('AIzaSy'), 'scrubKeyMaterial must redact key');
  });

  check('classifyLiveError does NOT mark 1008 API key / quota errors as isModelError', () => {
    const err = Object.assign(new Error('API key not valid / permission denied'), { code: 1008 });
    const out = classifyLiveError(err);
    assert.strictEqual(out.isModelError, undefined);
  });

  // 2. Model failover preserves healthy keys when primary model returns 1008 model error
  {
    const keyStore = new TestKeyStore(['AIzaFakeKeyA', 'AIzaFakeKeyB']);
    const tried: Array<{ model: string; key: string }> = [];
    const connectLive: LiveConnectFn = async ({ model, apiKey, callbacks }) => {
      tried.push({ model, key: apiKey });
      if (model === 'gemini-4-live') {
        const err = Object.assign(
          new Error('WS 1008: models/gemini-4-live is not found for api version v1beta'),
          { code: 1008 },
        );
        setTimeout(() => {
          callbacks.onerror?.(err);
          callbacks.onclose?.();
        }, 5);
        return {
          sendRealtimeInput: () => undefined,
          sendClientContent: () => undefined,
          close: () => undefined,
        };
      }
      setTimeout(() => {
        callbacks.onmessage({ setupComplete: true });
      }, 5);
      return {
        sendRealtimeInput: () => undefined,
        sendClientContent: () => undefined,
        close: () => undefined,
      };
    };

    const host = await startWsHost({
      models: ['gemini-4-live', 'gemini-3.8-live'],
      listKeys: async () => ['AIzaFakeKeyA', 'AIzaFakeKeyB'],
      keyStore,
      connectLive,
      recorder: noopRecorder,
      watchdogMs: 5000,
      retryDelaysMs: [0],
    });

    const ws = new WebSocket(host.url, { headers: { Cookie: TEST_PAIR_COOKIE } });
    const messages: Array<{ type: string; [k: string]: unknown }> = [];
    ws.on('message', (raw) => {
      messages.push(JSON.parse(raw.toString()) as { type: string });
    });
    await waitFor(() => messages.some((m) => m.type === 'ready'), 3000, 'ready');
    check('model failover skips dead model without penalizing healthy API key', () => {
      assert.deepStrictEqual(tried, [
        { model: 'gemini-4-live', key: 'AIzaFakeKeyA' },
        { model: 'gemini-3.8-live', key: 'AIzaFakeKeyA' },
      ]);
      assert.strictEqual(keyStore.failures.length, 0);
      assert.ok(keyStore.successes.includes('AIzaFakeKeyA'));
    });
    ws.close();
    await host.close();
  }

  // 3. All models returning 1008 model errors emit code: 'model-unavailable'
  {
    const keyStore = new TestKeyStore(['AIzaFakeKeyOnly']);
    const connectLive: LiveConnectFn = async ({ model, callbacks }) => {
      const err = Object.assign(
        new Error(`WS 1008: models/${model} is not supported for bidiGenerateContent`),
        { code: 1008 },
      );
      setTimeout(() => {
        callbacks.onerror?.(err);
        callbacks.onclose?.();
      }, 5);
      return {
        sendRealtimeInput: () => undefined,
        sendClientContent: () => undefined,
        close: () => undefined,
      };
    };

    const host = await startWsHost({
      models: ['gemini-4-live', 'gemini-3.8-live'],
      listKeys: async () => ['AIzaFakeKeyOnly'],
      keyStore,
      connectLive,
      recorder: noopRecorder,
      watchdogMs: 5000,
      retryDelaysMs: [0],
    });

    const ws = new WebSocket(host.url, { headers: { Cookie: TEST_PAIR_COOKIE } });
    const messages: Array<{ type: string; code?: string; message?: string }> = [];
    ws.on('message', (raw) => {
      messages.push(JSON.parse(raw.toString()) as { type: string; code?: string; message?: string });
    });
    await waitFor(() => messages.some((m) => m.type === 'error'), 3000, 'error');
    check('all-models-unavailable emits code model-unavailable and keeps key healthy', () => {
      const errMsg = messages.find((m) => m.type === 'error');
      assert.ok(errMsg);
      assert.strictEqual(errMsg.code, 'model-unavailable');
      assert.strictEqual(keyStore.failures.length, 0);
    });
    ws.close();
    await host.close();
  }

  // 4. googleSub is forwarded to executeTurn when spoken turns complete
  {
    const capturedTurns: VoiceTurnRequest[] = [];
    let emitMsg: ((msg: Record<string, unknown>) => void) | null = null;
    const host = await startWsHost({
      models: ['gemini-3.8-live'],
      listKeys: async () => ['AIzaFakeKeyTurn'],
      keyStore: new TestKeyStore(['AIzaFakeKeyTurn']),
      googleSub: 'google-uid-42',
      connectLive: async ({ callbacks }) => {
        emitMsg = callbacks.onmessage as (msg: Record<string, unknown>) => void;
        setTimeout(() => callbacks.onmessage({ setupComplete: true }), 5);
        return {
          sendRealtimeInput: () => undefined,
          sendClientContent: () => undefined,
          close: () => undefined,
        };
      },
      recorder: noopRecorder,
      executeTurn: async (req) => {
        capturedTurns.push(req);
        return { handled: false };
      },
      watchdogMs: 5000,
      retryDelaysMs: [0],
    });

    const ws = new WebSocket(host.url, { headers: { Cookie: TEST_PAIR_COOKIE } });
    let isReady = false;
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString()) as { type: string };
      if (m.type === 'ready') isReady = true;
    });
    await waitFor(() => isReady, 3000, 'ready');
    emitMsg!({
      serverContent: {
        inputTranscription: { text: 'Build me a landing page' },
        turnComplete: true,
      },
    });
    await waitFor(() => capturedTurns.length > 0, 3000, 'executeTurn called');
    check('VoiceLiveSession threads googleSub into VoiceTurnRequest', () => {
      assert.strictEqual(capturedTurns[0]?.googleSub, 'google-uid-42');
      assert.strictEqual(capturedTurns[0]?.text, 'Build me a landing page');
    });
    ws.close();
    await host.close();
  }

  // 5. Structural wiring checks across voiceLive, voiceTaskBridge, voiceTts, server.ts
  const voiceLiveSrc = fs.readFileSync(path.join(ROOT, 'server', 'agent', 'voiceLive.ts'), 'utf8');
  const bridgeSrc = fs.readFileSync(path.join(ROOT, 'server', 'agent', 'voiceTaskBridge.ts'), 'utf8');
  const ttsSrc = fs.readFileSync(path.join(ROOT, 'server', 'agent', 'voiceTts.ts'), 'utf8');
  const serverSrc = fs.readFileSync(path.join(ROOT, 'server.ts'), 'utf8');

  check('voiceLive uses v1beta apiVersion and User-Agent header for Live API connect', () => {
    assert.ok(voiceLiveSrc.includes("apiVersion: 'v1beta'"));
    assert.ok(voiceLiveSrc.includes("'User-Agent': 'aistudio-build'"));
  });

  check('voiceTaskBridge passes googleSub to decideIntent and runTurn', () => {
    assert.ok(bridgeSrc.includes('req.googleSub'));
  });

  check('voiceTts scopes keyStore and key reads by googleSub', () => {
    assert.ok(!ttsSrc.includes('createScopedTtsKeyStore')); // Pass2 B08-L9: dead export removed; lease/release are scoped inline by keyOwner
    assert.ok(ttsSrc.includes('googleSub?: string | null'));
  });

  check('server.ts exposes POST /api/auth/local-session and passes googleSub in /api/voice/transcribe', () => {
    assert.ok(serverSrc.includes("app.post('/api/auth/local-session'"));
    // R2-P2-S05-M4: descriptors (visibility-filtered, per-key owner
    // namespace) replaced the plain key list — googleSub still scoped.
    assert.ok(serverSrc.includes("listProviderKeyDescriptors('groq', owner, { googleSub })"));
  });

  console.log(`\nvoice-calling-fixes: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  if (failures.length > 0) {
    console.log('failures:');
    for (const f of failures) console.log(`  - ${f}`);
    process.exitCode = 1;
  }
}

run().catch((err: unknown) => {
  console.log(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
