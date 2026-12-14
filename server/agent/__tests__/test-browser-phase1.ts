// Browser-parity Phase 1 — wake + smooth stream + keep-alive.
//
// Run: npx tsx server/agent/__tests__/test-browser-phase1.ts
// Exit 0 on pass, non-zero on failure.
//
// No live worker needed: global fetch is stubbed for /health + /frame,
// and the screencast proxy is tested against a fake worker WebSocket
// server on localhost (real HTTP server + real `ws` clients, same
// pattern as test-voice-live.ts). No key value ever reaches a browser
// client — the fake worker key is asserted absent from every message.
//
// Cases:
//   waitForWorkerReady — answers on the 3rd ping -> true; never answers
//     -> false within the timeout; unconfigured -> false immediately.
//   startLiveKeepAlive — touches /frame on an interval; stop() stops it;
//     3 consecutive failures stop it by itself.
//   buildWorkerStreamUrl — http -> ws, https -> wss, session id encoded.
//   liveScreencastProxy — hello + frame forwarded to the browser;
//     upgrade without a token opens (server lock removed 2026-12-05);
//     worker WS down -> browser socket closes (the panel falls back to
//     SSE); no worker key in any browser message; keep-alive starts on
//     open and stops on close.

import assert from 'node:assert';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import { initServerAuth } from '../../auth.ts';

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

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// Fake credentials — never real values.
const TEST_SERVER_TOKEN = 'test-server-token-0123456789abcdef0123456789';
const TEST_WORKER_KEY = 'fake-worker-key-for-tests-only';
const TEST_SESSION_ID = 'test-session-abc123';

// Env is read at call time by browserWorker (getWorkerConfig) and once
// by initServerAuth (server token) — set it before the imports.
process.env.BROWSER_WORKER_URL = 'http://127.0.0.1:1';
process.env.BROWSER_WORKER_KEY = TEST_WORKER_KEY;
process.env.SERVER_AUTH_TOKEN = TEST_SERVER_TOKEN;

const {
  waitForWorkerReady,
  startLiveKeepAlive,
  setLiveSessionOwnerForTests,
  resetLiveSessionOwnersForTests,
  setLiveSessionOwnersFileForTests,
  workerFetchWithFallback,
  getLiveSessionWorkerUrl,
  startLiveSession,
  getLiveSessionStatus,
  pingWorker,
  resetWorkerWakeCacheForTests,
} = await import('../browserWorker.ts');
const { registerPairing } = await import('../pairingRegistry.ts');
registerPairing('c'.repeat(32), { claimOwnerIfNone: false }); // pass1 A07-C1
const {
  attachLiveScreencast,
  closeAllLiveScreencasts,
  activeLiveStreamSlotCount,
  buildWorkerStreamUrl,
  LIVE_SCREENCAST_WS_PATH,
} = await import('../liveScreencastProxy.ts');

await initServerAuth();

// ---------------------------------------------------------------------------
// Fetch stub (worker /health + /frame)
// ---------------------------------------------------------------------------
const realFetch = globalThis.fetch;
let healthCalls = 0;
let healthSucceedAfter = 0; // 0 = never
let frameCalls = 0;
let frameShouldFail = false;

globalThis.fetch = (input: unknown): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  if (url.endsWith('/health')) {
    healthCalls += 1;
    if (healthSucceedAfter > 0 && healthCalls >= healthSucceedAfter) {
      return Promise.resolve(new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    return Promise.reject(new Error('connect ECONNREFUSED'));
  }
  if (url.includes('/api/live/') && url.endsWith('/frame')) {
    frameCalls += 1;
    if (frameShouldFail) return Promise.reject(new Error('connect ECONNREFUSED'));
    return Promise.resolve(new Response('fake-jpeg-bytes', { status: 200, headers: { 'Content-Type': 'image/jpeg' } }));
  }
  return Promise.resolve(new Response('not found (test stub)', { status: 404 }));
};

// ---------------------------------------------------------------------------
// waitForWorkerReady
// ---------------------------------------------------------------------------
await check('waitForWorkerReady: worker answers on 3rd ping -> true', async () => {
  resetWorkerWakeCacheForTests();
  healthCalls = 0;
  healthSucceedAfter = 3;
  assert.strictEqual(await waitForWorkerReady(5000, 10), true);
  assert.strictEqual(healthCalls, 3);
});

await check('waitForWorkerReady: worker never answers -> false within timeout', async () => {
  resetWorkerWakeCacheForTests();
  healthCalls = 0;
  healthSucceedAfter = 0;
  const started = Date.now();
  assert.strictEqual(await waitForWorkerReady(120, 10), false);
  assert.ok(Date.now() - started < 2000, 'should return promptly after the timeout');
  assert.ok(healthCalls >= 3, 'should have polled more than once');
});

await check('waitForWorkerReady: unconfigured worker -> false immediately', async () => {
  const savedUrl = process.env.BROWSER_WORKER_URL || '';
  process.env.BROWSER_WORKER_URL = '';
  healthCalls = 0;
  assert.strictEqual(await waitForWorkerReady(5000, 10), false);
  assert.strictEqual(healthCalls, 0);
  process.env.BROWSER_WORKER_URL = savedUrl;
});

// ---------------------------------------------------------------------------
// startLiveKeepAlive
// ---------------------------------------------------------------------------
await check('startLiveKeepAlive: touches /frame on an interval until stopped', async () => {
  frameCalls = 0;
  frameShouldFail = false;
  const stop = startLiveKeepAlive(TEST_SESSION_ID, 50);
  await sleep(180);
  const during = frameCalls;
  assert.ok(during >= 2, `expected >=2 frame touches, got ${String(during)}`);
  stop();
  await sleep(150);
  assert.strictEqual(frameCalls, during, 'no touches after stop()');
});

await check('startLiveKeepAlive: 3 consecutive failures stop it by itself', async () => {
  frameCalls = 0;
  frameShouldFail = true;
  const stop = startLiveKeepAlive(TEST_SESSION_ID, 30);
  await sleep(400);
  const total = frameCalls;
  assert.ok(total >= 3 && total <= 5, `expected 3-5 touches before auto-stop, got ${String(total)}`);
  stop();
  frameShouldFail = false;
});

// ---------------------------------------------------------------------------
// buildWorkerStreamUrl
// ---------------------------------------------------------------------------
await check('buildWorkerStreamUrl: http -> ws, session id + key encoded', () => {
  const url = buildWorkerStreamUrl('http://worker.example:8080/', 'sess/abc?x=1', 'k3y!');
  assert.strictEqual(url, 'ws://worker.example:8080/api/live/sess%2Fabc%3Fx%3D1/stream?key=k3y!');
});

await check('buildWorkerStreamUrl: https -> wss', () => {
  const url = buildWorkerStreamUrl('https://worker.example', 's1', 'k');
  assert.strictEqual(url, 'wss://worker.example/api/live/s1/stream?key=k');
});

// S18 H1: a schemeless or non-http(s) worker URL must fail loudly at
// build time — it used to sail through the string replace and make
// `new WebSocket()` throw inside the upgrade callback, which floated
// up as an unhandled rejection and exited the whole server.
await check('buildWorkerStreamUrl: schemeless URL throws (S18 H1)', () => {
  assert.throws(() => buildWorkerStreamUrl('localhost:8080', 's1', 'k'), /Invalid browser worker URL/);
});

await check('buildWorkerStreamUrl: non-http(s) scheme throws (S18 H1)', () => {
  assert.throws(() => buildWorkerStreamUrl('ftp://worker.example', 's1', 'k'), /Invalid browser worker URL/);
});

// ---------------------------------------------------------------------------
// Screencast proxy (fake worker WS + real HTTP server + real ws client)
// ---------------------------------------------------------------------------
function rawDataToString(d: WebSocket.RawData): string {
  if (typeof d === 'string') return d;
  if (Buffer.isBuffer(d)) return d.toString('utf-8');
  if (Array.isArray(d)) return Buffer.concat(d).toString('utf-8');
  return Buffer.from(d).toString('utf-8');
}

interface FakeWorker {
  wss: WebSocketServer;
  url: string;
  connections: number;
  close: () => Promise<void>;
}

async function startFakeWorker(): Promise<FakeWorker> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => {
    wss.on('listening', resolve);
  });
  const port = (wss.address() as AddressInfo).port;
  const fake: FakeWorker = {
    wss,
    url: `http://127.0.0.1:${String(port)}`,
    connections: 0,
    close: async () => {
      await new Promise<void>((resolve) => {
        wss.close(() => {
          resolve();
        });
      });
    },
  };
  wss.on('connection', (ws, req) => {
    fake.connections += 1;
    // The worker key must arrive as ?key= (server-side only).
    const key = new URL(req.url || '', 'http://localhost').searchParams.get('key') || '';
    assert.strictEqual(key, TEST_WORKER_KEY, 'proxy must pass the worker key to the worker');
    ws.send(JSON.stringify({ type: 'hello', sessionId: TEST_SESSION_ID, width: 1366, height: 768, paused: false }));
    ws.send(JSON.stringify({ type: 'frame', data: Buffer.from('fake-frame').toString('base64'), ts: Date.now() }));
    ws.on('message', (d) => {
      try {
        const msg = JSON.parse(rawDataToString(d)) as { type?: string };
        if (msg.type === 'ping' && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
        }
      } catch {
        /* ignore */
      }
    });
  });
  return fake;
}

interface TestServer {
  server: Server;
  url: string;
  close: () => Promise<void>;
}

async function startTestServer(keepAliveStarts: string[], keepAliveStops: string[]): Promise<TestServer> {
  const server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  attachLiveScreencast(server, {
    workerOpenTimeoutMs: 2000,
    startKeepAlive: (sessionId: string) => {
      keepAliveStarts.push(sessionId);
      return () => {
        keepAliveStops.push(sessionId);
      };
    },
  });
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    url: `http://127.0.0.1:${String(port)}`,
    close: async () => {
      closeAllLiveScreencasts();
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
}

// SEC-H1 (Phase 2): the screencast upgrade now requires a pairing id.
// The harness presents one by default (a caller may override it via
// extraHeaders) so the checks below exercise proxy behaviour, not the
// gate; the gate itself is covered by test-sec-h1-close.ts.
const TEST_PAIRING = 'cccccccccccccccccccccccccccccccc';
async function connectClient(url: string, query: string, extraHeaders: Record<string, string> = {}): Promise<ClientCapture> {
  const ws = new WebSocket(`${url}${LIVE_SCREENCAST_WS_PATH}${query}`, {
    headers: { 'x-nexus-pairing': TEST_PAIRING, ...extraHeaders },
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
    ws.once('open', resolve);
    ws.once('unexpected-response', (_req, res) => {
      reject(new Error(`HTTP ${String(res.statusCode)}`));
    });
    ws.once('error', reject);
  });
  return cap;
}

const fakeWorker = await startFakeWorker();
process.env.BROWSER_WORKER_URL = fakeWorker.url;
const keepAliveStarts: string[] = [];
const keepAliveStops: string[] = [];
const testServer = await startTestServer(keepAliveStarts, keepAliveStops);

// SEC-H1: the session must be owned by the caller's pairing
// (canAccessLiveSession). Point the owners file at tmp (never data/)
// and record this session under the test pairing — the
// unrecorded-legacy path is covered by test-sec-h1-close.ts.
setLiveSessionOwnersFileForTests(path.join(tmpdir(), `phase1-live-owners-${String(process.pid)}.json`));
setLiveSessionOwnerForTests(TEST_SESSION_ID, TEST_PAIRING);

await check('proxy: hello + frame forwarded to the browser; keep-alive starts', async () => {
  const client = await connectClient(testServer.url, `?sessionId=${TEST_SESSION_ID}&token=${TEST_SERVER_TOKEN}`);
  await waitFor(() => client.messages.length >= 2, 5000, 'hello + frame');
  const hello = client.messages[0] as { type?: string; sessionId?: string };
  const frame = client.messages[1] as { type?: string; data?: string };
  assert.strictEqual(hello.type, 'hello');
  assert.strictEqual(hello.sessionId, TEST_SESSION_ID);
  assert.strictEqual(frame.type, 'frame');
  assert.strictEqual(Buffer.from(frame.data || '', 'base64').toString('utf-8'), 'fake-frame');
  assert.ok(keepAliveStarts.includes(TEST_SESSION_ID), 'keep-alive must start while the proxy is open');
  const blob = JSON.stringify(client.messages);
  assert.ok(!blob.includes(TEST_WORKER_KEY), 'a browser message leaked the worker key');
  client.ws.close();
  await waitFor(() => client.closeCode !== null, 3000, 'client close');
  assert.ok(keepAliveStops.includes(TEST_SESSION_ID), 'keep-alive must stop when the socket closes');
});

await check('proxy: upgrade without a token opens (lock removed 2026-12-05)', async () => {
  const client = await connectClient(testServer.url, `?sessionId=${TEST_SESSION_ID}`);
  await waitFor(() => client.messages.length >= 2, 5000, 'hello + frame');
  const hello = client.messages[0] as { type?: string; sessionId?: string };
  assert.strictEqual(hello.type, 'hello');
  assert.strictEqual(hello.sessionId, TEST_SESSION_ID);
  client.ws.close();
  await waitFor(() => client.closeCode !== null, 3000, 'client close');
});

await check('proxy: worker WS down -> browser socket closes (SSE fallback signal)', async () => {
  // Point the proxy at a dead worker: the upgrade must not hang.
  process.env.BROWSER_WORKER_URL = 'http://127.0.0.1:1';
  const client = await connectClient(testServer.url, `?sessionId=${TEST_SESSION_ID}&token=${TEST_SERVER_TOKEN}`);
  await waitFor(() => client.closeCode !== null, 5000, 'browser socket close');
  assert.strictEqual(client.closeCode, 1011);
  process.env.BROWSER_WORKER_URL = fakeWorker.url;
});

// S18 H1: a malformed worker URL (no scheme — the exact typo that used
// to throw inside the upgrade callback, float up as an unhandled
// rejection and exit the whole server) must close the browser socket
// with 1011 so the panel falls back to SSE polling, release the
// stream slot, and leave the server process alive (this test file
// still running is the proof of that last part).
await check('proxy: malformed worker URL -> upgrade refused 503, slot released, server alive (S18 H1, pass1 A07-M7)', async () => {
  process.env.BROWSER_WORKER_URL = 'localhost:8080';
  const slotsBefore = activeLiveStreamSlotCount();
  // Pass1 A07-M7: malformed URL rejected at config read — upgrade
  // refused (503) instead of dialling and closing 1011.
  await assert.rejects(
    connectClient(testServer.url, `?sessionId=${TEST_SESSION_ID}`),
    /HTTP 503/,
  );
  assert.strictEqual(activeLiveStreamSlotCount(), slotsBefore, 'the stream slot must be released on worker-URL failure');
  process.env.BROWSER_WORKER_URL = fakeWorker.url;
});

await check('proxy: foreign pairing upgrade -> 403 (R1 M2)', async () => {
  // The session belongs to another pairing: a caller that does not
  // own the session must be refused before the slot or the worker is
  // touched.
  // The owners file goes to tmp so this never touches data/.
  setLiveSessionOwnersFileForTests(path.join(tmpdir(), `phase1-live-owners-${String(process.pid)}.json`));
  setLiveSessionOwnerForTests(TEST_SESSION_ID, 'pair-other');
  let err: unknown = null;
  try {
    await connectClient(testServer.url, `?sessionId=${TEST_SESSION_ID}&token=${TEST_SERVER_TOKEN}`);
  } catch (e: unknown) {
    err = e;
  }
  assert.ok(err instanceof Error && /HTTP 403/.test(err.message), `expected HTTP 403, got ${String(err)}`);
  resetLiveSessionOwnersForTests();
});

// ---------------------------------------------------------------------------
// R1 H2 — primary→secondary failover (URL-routed fetch stub: the
// primary refuses every connection, the secondary answers)
// ---------------------------------------------------------------------------
const H2_PRIMARY = 'http://primary.example.test';
const H2_SECONDARY = 'http://secondary.example.test';
let h2PrimaryBehaviour: 'refuse' | '404' | '500' = 'refuse';
const h2Calls: string[] = [];

function h2Json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function h2Fetch(input: unknown): Promise<Response> {
  const url = input instanceof Request ? input.url : String(input);
  h2Calls.push(url);
  if (url.startsWith(H2_SECONDARY)) {
    if (url.endsWith('/health')) return Promise.resolve(h2Json({ ok: true }));
    if (url.endsWith('/api/live/start')) return Promise.resolve(h2Json({ sessionId: 'sec-1', url: 'https://a.example/page' }));
    if (url.includes('/api/live/sec-1')) return Promise.resolve(h2Json({ sessionId: 'sec-1', url: 'https://a.example/page' }));
    return Promise.resolve(h2Json({ ok: false, error: 'not found' }, 404));
  }
  if (url.startsWith(H2_PRIMARY)) {
    if (h2PrimaryBehaviour === '404') return Promise.resolve(h2Json({ ok: false, error: 'not found' }, 404));
    if (h2PrimaryBehaviour === '500') return Promise.resolve(h2Json({ ok: false, error: 'bad gateway' }, 500));
    return Promise.reject(new Error('connect ECONNREFUSED'));
  }
  return Promise.resolve(new Response('not found (test stub)', { status: 404 }));
}

await check('H2: primary transport failure falls back to the secondary (and reports which worker answered)', async () => {
  const savedFetch = globalThis.fetch;
  globalThis.fetch = h2Fetch;
  try {
    h2PrimaryBehaviour = 'refuse';
    h2Calls.length = 0;
    const outcome = await workerFetchWithFallback(
      { primaryUrl: H2_PRIMARY, secondaryUrl: H2_SECONDARY, apiKey: TEST_WORKER_KEY },
      '/health',
      {},
      5000,
    );
    assert.strictEqual(outcome.baseUrl, H2_SECONDARY, 'the fallback must report the secondary as the answering worker');
    assert.deepStrictEqual(outcome.body, { ok: true });
    assert.ok(h2Calls.some((u) => u.startsWith(H2_PRIMARY)), 'the primary must be tried first');
    assert.ok(h2Calls.some((u) => u.startsWith(H2_SECONDARY)), 'the secondary must be tried after the primary fails');
  } finally {
    globalThis.fetch = savedFetch;
  }
});

await check('H2: a primary 5xx falls back; a primary 4xx never retries', async () => {
  const savedFetch = globalThis.fetch;
  globalThis.fetch = h2Fetch;
  try {
    h2PrimaryBehaviour = '500';
    h2Calls.length = 0;
    const outcome = await workerFetchWithFallback(
      { primaryUrl: H2_PRIMARY, secondaryUrl: H2_SECONDARY, apiKey: TEST_WORKER_KEY },
      '/health',
      {},
      5000,
    );
    assert.strictEqual(outcome.baseUrl, H2_SECONDARY, 'a 500 must fall back to the secondary');
    h2PrimaryBehaviour = '404';
    h2Calls.length = 0;
    await assert.rejects(
      () => workerFetchWithFallback(
        { primaryUrl: H2_PRIMARY, secondaryUrl: H2_SECONDARY, apiKey: TEST_WORKER_KEY },
        '/api/live/nope',
        {},
        5000,
      ),
      (err: unknown) => err instanceof Error && (err as { status?: number }).status === 404,
      'a primary 404 must surface as-is',
    );
    assert.ok(!h2Calls.some((u) => u.startsWith(H2_SECONDARY)), 'a 4xx must never touch the secondary');
  } finally {
    globalThis.fetch = savedFetch;
  }
});

await check('H2: a secondary 404 after a primary transport failure rethrows the primary error', async () => {
  const savedFetch = globalThis.fetch;
  globalThis.fetch = h2Fetch;
  try {
    // The secondary has no such session: its 404 is "not here", not
    // "gone" — the caller must see the primary's failure instead.
    h2PrimaryBehaviour = 'refuse';
    h2Calls.length = 0;
    let caught: unknown = null;
    try {
      await workerFetchWithFallback(
        { primaryUrl: H2_PRIMARY, secondaryUrl: H2_SECONDARY, apiKey: TEST_WORKER_KEY },
        '/api/live/ghost',
        {},
        5000,
      );
    } catch (err: unknown) {
      caught = err;
    }
    assert.ok(caught instanceof Error && /ECONNREFUSED/.test(caught.message), `the primary transport error must win, got: ${String(caught)}`);
    assert.strictEqual((caught as { status?: number }).status, undefined, 'the rethrown error must carry no HTTP status (it is not a 404)');
  } finally {
    globalThis.fetch = savedFetch;
  }
});

await check('H2: pingWorker reads reachable off the secondary when the primary is down', async () => {
  const savedFetch = globalThis.fetch;
  const savedUrl = process.env.BROWSER_WORKER_URL || '';
  const savedUrl2 = process.env.BROWSER_WORKER_URL2 || '';
  globalThis.fetch = h2Fetch;
  process.env.BROWSER_WORKER_URL = H2_PRIMARY;
  process.env.BROWSER_WORKER_URL2 = H2_SECONDARY;
  try {
    h2PrimaryBehaviour = 'refuse';
    assert.strictEqual(await pingWorker(), true, 'a healthy secondary must read as reachable');
    process.env.BROWSER_WORKER_URL2 = '';
    assert.strictEqual(await pingWorker(), false, 'with no secondary, a dead primary must read as unreachable');
  } finally {
    globalThis.fetch = savedFetch;
    process.env.BROWSER_WORKER_URL = savedUrl;
    if (savedUrl2) process.env.BROWSER_WORKER_URL2 = savedUrl2;
    else delete process.env.BROWSER_WORKER_URL2;
  }
});

await check('H2: startLiveSession creates on the secondary when the primary is down, and remembers it', async () => {
  const savedFetch = globalThis.fetch;
  const savedUrl = process.env.BROWSER_WORKER_URL || '';
  const savedUrl2 = process.env.BROWSER_WORKER_URL2 || '';
  globalThis.fetch = h2Fetch;
  process.env.BROWSER_WORKER_URL = H2_PRIMARY;
  process.env.BROWSER_WORKER_URL2 = H2_SECONDARY;
  setLiveSessionOwnersFileForTests(path.join(tmpdir(), `phase1-h2-owners-${String(process.pid)}.json`));
  resetLiveSessionOwnersForTests();
  try {
    h2PrimaryBehaviour = 'refuse';
    h2Calls.length = 0;
    const session = await startLiveSession('https://a.example/page', 'legacy');
    assert.strictEqual(session.id, 'sec-1', 'the session must come from the secondary');
    assert.strictEqual(getLiveSessionWorkerUrl('sec-1'), H2_SECONDARY, 'the session must be remembered on the secondary');
    // Later calls go straight to the secondary — the primary is never
    // asked about this session again.
    h2Calls.length = 0;
    const status = await getLiveSessionStatus('sec-1');
    assert.strictEqual(status.id, 'sec-1');
    assert.ok(h2Calls.some((u) => u === `${H2_SECONDARY}/api/live/sec-1`), 'the status check must hit the secondary');
    assert.ok(!h2Calls.some((u) => u.startsWith(H2_PRIMARY)), 'the status check must not touch the primary');
  } finally {
    resetLiveSessionOwnersForTests();
    globalThis.fetch = savedFetch;
    process.env.BROWSER_WORKER_URL = savedUrl;
    if (savedUrl2) process.env.BROWSER_WORKER_URL2 = savedUrl2;
    else delete process.env.BROWSER_WORKER_URL2;
  }
});

// ---------------------------------------------------------------------------
// R1 M2 / L3 / L5 / L6 — static route checks (sliced tight)
// ---------------------------------------------------------------------------
const HERE = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(HERE, '..', '..', '..');
const serverSrc = readFileSync(path.join(repoRoot, 'server.ts'), 'utf8');

await check('M2: start/action/input/close/frame routes are owner-checked (sliced at the next route)', () => {
  // /start has no session yet: ownership-by-creation (the caller's
  // pairing key goes into startLiveSession, which enforces the cap).
  const guards: Array<[string, string, string, string?]> = [
    // Pass3: start resolves the pairing once (identity + owner key
    // from the same id) — pin that wiring, checked below too.
    ["app.post('/api/browser/live/start'", "app.post('/api/browser/live/action'", 'ownerKeyForPairing(startPairingId)', 'startLiveSession('],
    ["app.post('/api/browser/live/action'", "app.post('/api/browser/live/input'", 'canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))', 'অন্য ব্রাউজারের'],
    ["app.post('/api/browser/live/input'", "app.post('/api/browser/live/close'", 'canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))', 'অন্য ব্রাউজারের'],
    ["app.post('/api/browser/live/close'", "app.get('/api/browser/live/frame'", 'canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))', 'অন্য ব্রাউজারের'],
    ["app.get('/api/browser/live/frame'", "app.get('/api/browser/live/history'", 'canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))', 'অন্য ব্রাউজারের'],
  ];
  for (const [start, end, mustHave, alsoHave] of guards) {
    const from = serverSrc.indexOf(start);
    const to = serverSrc.indexOf(end, from + start.length);
    assert.ok(from >= 0 && to > from, `cannot slice the ${start} handler`);
    const handler = serverSrc.slice(from, to);
    assert.ok(handler.includes(mustHave), `${start} must contain ${mustHave}`);
    if (alsoHave) assert.ok(handler.includes(alsoHave), `${start} must contain ${alsoHave}`);
  }
  const startHandler = serverSrc.slice(serverSrc.indexOf("app.post('/api/browser/live/start'"), serverSrc.indexOf("app.post('/api/browser/live/action'"));
  assert.ok(startHandler.includes('const startPairingId = resolvePairingId(req);'), 'start owner key must derive from the resolved pairing id');
});

await check('M2: the SSE stream route is owner-checked (sliced at the next route)', () => {
  const from = serverSrc.indexOf("app.get('/api/browser/live/stream'");
  const to = serverSrc.indexOf("app.get('/api/browser/live/google-cookies'", from);
  assert.ok(from >= 0 && to > from, 'cannot slice the /stream handler');
  const handler = serverSrc.slice(from, to);
  assert.ok(handler.includes('canAccessLiveSession(sessionId, streamOwner)'), '/stream must check the session owner (S18-H8)');
  assert.ok(handler.includes('অন্য ব্রাউজারের'), '/stream must refuse a foreign session with 403');
});

await check('L6: GET /api/browser/live/status exists, is owner-scoped, and reuses pingWorker', () => {
  const from = serverSrc.indexOf("app.get('/api/browser/live/status'");
  assert.ok(from >= 0, 'GET /api/browser/live/status route missing');
  const to = serverSrc.indexOf("app.post('/api/browser/live/start'", from);
  assert.ok(to > from, 'cannot slice the /status handler');
  const handler = serverSrc.slice(from, to);
  assert.ok(handler.includes('isOwnerRequest(req)'), '/status must be owner-scoped');
  assert.ok(handler.includes('OWNER_PAIRING_REQUIRED_CODE'), '/status must 403 a non-owner with the owner-pairing code');
  assert.ok(handler.includes('isWorkerConfigured()'), '/status must report whether the worker is configured');
  assert.ok(handler.includes('await pingWorker()'), '/status must reuse pingWorker for reachability');
});

await check('L3: the SSE stream slot is taken AFTER the wake wait', () => {
  const from = serverSrc.indexOf("app.get('/api/browser/live/stream'");
  const to = serverSrc.indexOf("app.get('/api/browser/live/google-cookies'", from);
  assert.ok(from >= 0 && to > from, 'cannot slice the /stream handler');
  const handler = serverSrc.slice(from, to);
  const wakeAt = handler.indexOf('waitForWorkerReady(60000)');
  const slotAt = handler.indexOf("acquireLiveStreamSlot(streamOwner, sessionId, 'sse')");
  assert.ok(wakeAt >= 0 && slotAt >= 0, 'the stream handler must wait for the worker and take a slot');
  assert.ok(wakeAt < slotAt, 'the slot must be taken after the wake wait, not held through it');
});

await check('L5: the frame route and the SSE frame event no longer promise width/height', () => {
  const frameFrom = serverSrc.indexOf("app.get('/api/browser/live/frame'");
  const frameTo = serverSrc.indexOf("app.get('/api/browser/live/history'", frameFrom);
  assert.ok(frameFrom >= 0 && frameTo > frameFrom, 'cannot slice the /frame handler');
  const frameHandler = serverSrc.slice(frameFrom, frameTo);
  assert.ok(!frameHandler.includes('frame.width') && !frameHandler.includes('frame.height'), 'the /frame response must not promise dimensions the worker never returns');
  const streamFrom = serverSrc.indexOf("app.get('/api/browser/live/stream'");
  const streamTo = serverSrc.indexOf("app.get('/api/browser/live/google-cookies'", streamFrom);
  const streamHandler = serverSrc.slice(streamFrom, streamTo);
  assert.ok(!streamHandler.includes('width: frame.width') && !streamHandler.includes('height: frame.height'), 'the SSE frame event must not promise dimensions either');
});

closeAllLiveScreencasts();
await testServer.close();
await fakeWorker.close();
globalThis.fetch = realFetch;

if (failures.length > 0) {
  console.error(`browser-phase1: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`browser-phase1: all ${String(checks)} checks passed`);
