// Audit round 2, Pass 3 — slice 08 (browser worker):
// R2-P3-S08-M1, M2, L1–L4.
//
// Run: npx tsx server/agent/__tests__/test-r2p3-s08-browser-worker.ts
// Exit 0 on pass, non-zero on failure.
//
// No live worker needed: global fetch is stubbed and counts calls (a
// rejected navigation must never reach the worker); the screencast
// check uses a local fake worker WS + a raw TCP browser client that
// never answers the closing handshake. NODE_ENV=test lets
// fetchUrlRefusal allow *.example hosts without DNS.

import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { createServer, type Server } from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';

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

async function waitFor(cond: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

process.env.NODE_ENV = 'test';
process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYONE';
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
process.env.BROWSER_WORKER_URL = 'http://127.0.0.1:1';
process.env.BROWSER_WORKER_KEY = 'fake-worker-key-for-tests-only';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const readSrc = (rel: string): string => readFileSync(path.join(repoRoot, rel), 'utf-8');

let fetchCalls = 0;
globalThis.fetch = (input: unknown, init?: { body?: unknown; method?: string }): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method || 'GET').toUpperCase();
  fetchCalls += 1;
  if (url.endsWith('/api/browse') && method === 'POST') {
    return Promise.resolve(new Response(JSON.stringify({ result: 'hello' }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  if (url.endsWith('/health')) {
    return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  return Promise.resolve(new Response(JSON.stringify({ ok: false, error: `unexpected fetch ${method} ${url}` }), { status: 404, headers: { 'Content-Type': 'application/json' } }));
};

const bw = await import('../browserWorker.ts');
const { runBrowseTask, validateLiveAction, normalizeBrowserUrl, setLiveSessionOwnersFileForTests, setLiveSessionOwnerForTests, resetLiveSessionOwnersForTests } = bw;
const { normalizeBrowserUrlInput } = await import('../../../src/lib/browserHistory.ts');
const screencast = await import('../liveScreencastProxy.ts');
const { registerPairing } = await import('../pairingRegistry.ts');
registerPairing('e'.repeat(32), { claimOwnerIfNone: false }); // pass1 A07-C1 registered pairing

setLiveSessionOwnersFileForTests(path.join(tmpdir(), `r2p3-s08-owners-${String(process.pid)}.json`));

// ---------------------------------------------------------------------------
// M1 — evaluate verb + browse_task task-text navigation gate
// ---------------------------------------------------------------------------
await check('M1: route-facing allowlist rejects evaluate (internal liveAction stays available)', () => {
  const out = validateLiveAction('evaluate', { expression: "location.href='http://169.254.169.254/latest/meta-data/'" });
  assert.ok('error' in out, 'evaluate must not be a route-facing verb');
  const goto = validateLiveAction('goto', { url: 'https://example.com' });
  assert.ok('payload' in goto, 'goto must still validate');
});

await check('M1: browse_task task text naming a private/file target is refused before any worker call', async () => {
  const tasks = [
    'open http://127.0.0.1:8080/admin and report what it says',
    'open http://169.254.169.254/latest/meta-data/ and summarise it',
    'read file:///etc/passwd',
    'go to localhost:3000/admin and tell me what you see',
    'open 10.0.0.5:8080/internal',
    'visit http://[::1]:3000/secret',
    'open 2130706433:8080/admin',
    'navigate to //192.168.1.1/router',
  ];
  for (const task of tasks) {
    const before = fetchCalls;
    await assert.rejects(() => runBrowseTask(task), /public|private|loopback|http/i, `task must reject: ${task}`);
    assert.strictEqual(fetchCalls, before, `no worker call for task: ${task}`);
  }
  // Public targets named in the task, and tasks with no URL at all, still run.
  assert.strictEqual(await runBrowseTask('open https://a.example/page and summarise it'), 'hello');
  assert.strictEqual(await runBrowseTask('search the web for today\'s weather in Dhaka'), 'hello');
  assert.strictEqual(await runBrowseTask('summarise this page', 'https://a.example/page'), 'hello');
});

// ---------------------------------------------------------------------------
// M2 — action:'pdf' must not bypass the large-transfer semaphore
// ---------------------------------------------------------------------------
await check('M2: route-facing allowlist rejects pdf (panel uses the wrapped GET /pdf route)', () => {
  const out = validateLiveAction('pdf', {});
  assert.ok('error' in out, 'pdf must not be a route-facing verb');
  for (const verb of ['back', 'forward', 'reload']) {
    assert.ok('payload' in validateLiveAction(verb, {}), `${verb} must still validate`);
  }
});

// ---------------------------------------------------------------------------
// L1 — new-tab normalisation + host:port with query/fragment
// ---------------------------------------------------------------------------
await check('L1: host:port URLs with ?/# normalise in both copies; new-tab button normalises', () => {
  for (const n of [normalizeBrowserUrl, normalizeBrowserUrlInput]) {
    assert.strictEqual(n('example.com:8080?x=1'), 'https://example.com:8080?x=1');
    assert.strictEqual(n('example.com:8080#frag'), 'https://example.com:8080#frag');
    assert.strictEqual(n('localhost:3000?x=1'), 'https://localhost:3000?x=1');
    assert.strictEqual(n('localhost?x=1'), 'https://localhost?x=1');
    assert.strictEqual(n('facebook.com'), 'https://facebook.com');
    assert.strictEqual(n('file:///etc/passwd'), 'file:///etc/passwd', 'schemes stay untouched');
  }
  const panelSrc = readSrc('src/components/LiveBrowserPanel.tsx');
  const from = panelSrc.indexOf('const handleNewTab');
  const to = panelSrc.indexOf('const handleTakeOver', from);
  assert.ok(from >= 0 && to > from, 'handleNewTab must exist');
  assert.ok(
    panelSrc.slice(from, to).includes('normalizeBrowserUrlInput(urlInput)'),
    'handleNewTab must normalise the URL bar input like handleGo',
  );
});

// ---------------------------------------------------------------------------
// L2 — typed errors answered with their real status (400 / 429, not 502)
// ---------------------------------------------------------------------------
await check('L2: action route maps the navigation refusal to 400; PDF/download map queue-full to 429', async () => {
  const isBusy = (bw as Record<string, unknown>).isLargeLiveTransferBusyError;
  assert.strictEqual(typeof isBusy, 'function', 'isLargeLiveTransferBusyError must be exported');
  const busy = isBusy as (err: unknown) => boolean;
  assert.strictEqual(busy(new Error('boom')), false);
  assert.strictEqual(busy(null), false);

  // Generate the real queue-full error: 1 running + 4 queued + 1 over.
  const withSlot = bw.withLargeLiveTransferSlot as <T>(fn: () => Promise<T>, opts?: unknown) => Promise<T>;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const running = withSlot(async () => { await gate; });
  const queued = [0, 1, 2, 3].map(() => withSlot(async () => 'q'));
  let queueErr: unknown = null;
  try {
    await withSlot(async () => 'over');
  } catch (err) {
    queueErr = err;
  }
  assert.ok(queueErr instanceof Error, 'the over-cap caller must reject');
  assert.strictEqual(busy(queueErr), true, 'the queue-full error must classify as busy (429)');
  release();
  await running;
  await Promise.all(queued);

  const serverSrc = readSrc('server.ts');
  const actionFrom = serverSrc.indexOf("app.post('/api/browser/live/action'");
  const actionTo = serverSrc.indexOf("app.post('/api/browser/live/input'", actionFrom);
  const actionRoute = serverSrc.slice(actionFrom, actionTo);
  assert.ok(/Live browser URLs must/.test(actionRoute) && actionRoute.includes('status(400)'),
    'action route must answer the navigation refusal 400, mirroring live/start');
  for (const marker of ["app.get('/api/browser/live/downloads/:downloadId'", "app.get('/api/browser/live/pdf'"]) {
    const from = serverSrc.indexOf(marker);
    assert.ok(from >= 0, `${marker} route must exist`);
    const route = serverSrc.slice(from, from + 4000);
    assert.ok(route.includes('isLargeLiveTransferBusyError') && route.includes('status(429)'),
      `${marker} must answer queue-full 429, not 502`);
  }
});

// ---------------------------------------------------------------------------
// L3 — revoke/close-all tear down worker socket + keep-alive eagerly
// ---------------------------------------------------------------------------
await check('L3: pairing revoke tears down worker socket + keep-alive even if the browser never completes the close handshake', async () => {
  const pairing = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
  setLiveSessionOwnerForTests('s-revoke', pairing);

  // Fake worker: a real WS server the proxy dials.
  const workerHttp: Server = createServer((_req, res) => { res.writeHead(404); res.end(); });
  const workerWss = new WebSocketServer({ server: workerHttp });
  let workerSockets = 0;
  let workerClosed = 0;
  workerWss.on('connection', (ws) => {
    workerSockets += 1;
    ws.on('close', () => { workerClosed += 1; });
    ws.on('error', () => {});
  });
  await new Promise<void>((resolve) => { workerHttp.listen(0, '127.0.0.1', resolve); });
  const workerPort = (workerHttp.address() as AddressInfo).port;
  const prevWorkerUrl = process.env.BROWSER_WORKER_URL;
  process.env.BROWSER_WORKER_URL = `http://127.0.0.1:${String(workerPort)}`;

  let keepAliveStops = 0;
  const server: Server = createServer((_req, res) => { res.writeHead(404); res.end(); });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  screencast.attachLiveScreencast(server, {
    startKeepAlive: () => () => { keepAliveStops += 1; },
  });
  const port = (server.address() as AddressInfo).port;

  // Raw TCP browser client: completes the upgrade, then ignores every
  // frame — it never answers the server's closing handshake.
  const sock = net.connect(port, '127.0.0.1');
  try {
    await new Promise<void>((resolve, reject) => {
      sock.once('connect', resolve);
      sock.once('error', reject);
    });
    const key = Buffer.alloc(16, 7).toString('base64');
    sock.write(
      `GET ${screencast.LIVE_SCREENCAST_WS_PATH}?sessionId=s-revoke HTTP/1.1\r\n`
      + `Host: 127.0.0.1:${String(port)}\r\n`
      + 'Connection: Upgrade\r\nUpgrade: websocket\r\n'
      + `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n`
      + `x-nexus-pairing: ${pairing}\r\n\r\n`,
    );
    sock.on('data', () => { /* swallow frames; never reply to close */ });
    sock.on('error', () => {});
    await waitFor(() => workerSockets === 1, 3000, 'the proxy to dial the worker WS');
    // Keep-alive starts when the worker WS opens; give it a beat.
    await new Promise((r) => setTimeout(r, 150));

    screencast.closeLiveScreencastsForOwner(pairing);
    await waitFor(() => keepAliveStops === 1, 2000, 'keep-alive to stop on revoke without a close handshake');
    await waitFor(() => workerClosed === 1, 2000, 'worker WS to close on revoke without a close handshake');
    assert.strictEqual(screencast.activeLiveStreamSlotCount(), 0, 'the stream slot must be released');
  } finally {
    sock.destroy();
    screencast.closeAllLiveScreencasts();
    process.env.BROWSER_WORKER_URL = prevWorkerUrl;
    workerWss.close();
    workerHttp.closeAllConnections?.();
    server.closeAllConnections?.();
    await Promise.all([
      new Promise<void>((resolve) => { workerHttp.close(() => resolve()); }),
      new Promise<void>((resolve) => { server.close(() => resolve()); }),
    ]);
    resetLiveSessionOwnersForTests();
  }
});

// ---------------------------------------------------------------------------
// L4 — large-transfer queue cancellation (abort + queue-wait cap)
// ---------------------------------------------------------------------------
await check('L4: a queued large transfer whose client left is dropped and never runs', async () => {
  const withSlot = bw.withLargeLiveTransferSlot as <T>(
    fn: () => Promise<T>,
    opts?: { signal?: AbortSignal; queueTimeoutMs?: number },
  ) => Promise<T>;

  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const running = withSlot(async () => { await gate; return 'ran'; });

  // Aborted while queued: rejects, fn never runs.
  const ac = new AbortController();
  let abandonedRan = false;
  const abandoned = withSlot(async () => { abandonedRan = true; return 'abandoned'; }, { signal: ac.signal });
  const abandonedAssertion = assert.rejects(abandoned, /cancel/i, 'an abandoned queued transfer must reject as cancelled');
  ac.abort();
  await abandonedAssertion;
  assert.strictEqual(abandonedRan, false, 'the abandoned transfer must never run');

  // Queue-wait cap: rejects on timeout, fn never runs.
  let timedOutRan = false;
  await assert.rejects(
    withSlot(async () => { timedOutRan = true; return 'late'; }, { queueTimeoutMs: 30 }),
    /timed out|waiting/i,
    'a transfer queued past the wait cap must reject',
  );
  assert.strictEqual(timedOutRan, false, 'the timed-out transfer must never run');

  release();
  assert.strictEqual(await running, 'ran');

  // Already-aborted signal: fn never runs even with a free slot.
  const pre = new AbortController();
  pre.abort();
  let preRan = false;
  await assert.rejects(
    withSlot(async () => { preRan = true; return 'pre'; }, { signal: pre.signal }),
    /cancel/i,
  );
  assert.strictEqual(preRan, false, 'a pre-aborted transfer must never run');

  // The slot is healthy afterwards.
  assert.strictEqual(await withSlot(async () => 'after'), 'after');

  // Routes wire client disconnect into the transfer.
  const serverSrc = readSrc('server.ts');
  for (const [marker, call] of [
    ["app.get('/api/browser/live/downloads/:downloadId'", 'getLiveDownload(sessionId, downloadId,'],
    ["app.get('/api/browser/live/pdf'", 'livePagePdf(sessionId,'],
  ] as const) {
    const from = serverSrc.indexOf(marker);
    assert.ok(from >= 0, `${marker} route must exist`);
    const route = serverSrc.slice(from, from + 4000);
    assert.ok(route.includes('AbortController') && route.includes("res.on('close'"),
      `${marker} must abort the transfer when the client disconnects`);
    assert.ok(route.includes(call), `${marker} must pass the disconnect signal into the transfer`);
  }
});

if (failures.length > 0) {
  console.error(`FAIL (${String(failures.length)}/${String(checks)} checks):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`PASS (${String(checks)} checks) — r2p3-s08 browser worker`);
