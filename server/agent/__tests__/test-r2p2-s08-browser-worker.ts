// Audit round 2, Pass 2 — slice 08 (browser worker):
// R2-P2-S08-H1, M1–M4 (M3 also owns deduped S18-M6), L1–L8
// (L5 also owns deduped S27-L6).
//
// Run: npx tsx server/agent/__tests__/test-r2p2-s08-browser-worker.ts
// Exit 0 on pass, non-zero on failure.
//
// No live worker needed: global fetch is stubbed and counts calls, so
// the H1/M1 checks prove a rejected URL never reaches the worker.
// NODE_ENV=test lets fetchUrlRefusal allow *.example hosts without DNS.

import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { createServer, type Server } from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';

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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

let fetchCalls = 0;
globalThis.fetch = (input: unknown, init?: { body?: unknown; method?: string }): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method || 'GET').toUpperCase();
  fetchCalls += 1;
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  if (url.endsWith('/api/browse') && method === 'POST') {
    if (parsed.task === 'huge-body') return Promise.resolve(new Response('x'.repeat(17_000_000), { status: 200 }));
    return Promise.resolve(jsonResponse({ result: 'hello' }));
  }
  if (url.endsWith('/api/job') && method === 'POST') return Promise.resolve(jsonResponse({ jobId: 'job-1' }));
  if (/\/api\/job\/[^/]+$/.test(url) && method === 'GET') {
    return Promise.resolve(jsonResponse({ jobId: 'job-1', status: 'done', result: 'done' }));
  }
  if (url.endsWith('/api/screenshot') && method === 'POST') {
    return Promise.resolve(jsonResponse({ jpegBase64: 'aGVsbG8=', width: 800, height: 600 }));
  }
  if (url.endsWith('/api/live/start') && method === 'POST') {
    return Promise.resolve(jsonResponse({ sessionId: 's-new', url: parsed.url || 'about:blank' }));
  }
  if (/\/api\/live\/[^/]+\/action$/.test(url) && method === 'POST') {
    return Promise.resolve(jsonResponse({ ok: true, sessionId: 's1', url: parsed.url || 'https://a.example/' }));
  }
  if (url.endsWith('/health')) return Promise.resolve(jsonResponse({ ok: true }));
  return Promise.resolve(jsonResponse({ ok: false, error: `unexpected fetch ${method} ${url}` }, 404));
};

const bw = await import('../browserWorker.ts');
const {
  runBrowseTask,
  runBrowseJob,
  getScreenshot,
  startLiveSession,
  liveAction,
  uploadLiveFile,
  base64DecodedByteLength,
  setLiveSessionOwnersFileForTests,
  setLiveSessionOwnerForTests,
  resetLiveSessionOwnersForTests,
} = bw;
const { isPrivateOrReservedIp } = await import('../ssrfFetch.ts');
const { normalizeHistoryUrl } = await import('../../../src/lib/browserHistory.ts');
const { registerLiveTabs, stopAllLiveKeepAlive, LIVE_KEEP_ALIVE_MAX_ENTRIES } = await import('../liveKeepAlive.ts');
const screencast = await import('../liveScreencastProxy.ts');

setLiveSessionOwnersFileForTests(path.join(tmpdir(), `r2p2-s08-owners-${String(process.pid)}.json`));

// ---------------------------------------------------------------------------
// H1 — browse_task / browse_job / browse_vision scheme validation
// ---------------------------------------------------------------------------
await check('H1: runBrowseTask/runBrowseJob/getScreenshot reject file:// etc. before any worker call', async () => {
  for (const bad of ['file:///etc/passwd', 'file:///proc/self/environ', 'javascript:alert(1)', 'data:text/html,x', 'about:blank', 'example.com']) {
    const before = fetchCalls;
    await assert.rejects(() => runBrowseTask('read it', bad), /http/i, `runBrowseTask(${bad}) must reject`);
    await assert.rejects(() => runBrowseJob({ url: bad, type: 'read' }), /http/i, `runBrowseJob(${bad}) must reject`);
    await assert.rejects(() => getScreenshot(bad), /http/i, `getScreenshot(${bad}) must reject`);
    assert.strictEqual(fetchCalls, before, `no worker call may be made for ${bad}`);
  }
  assert.strictEqual(await runBrowseTask('read it', 'https://a.example/page'), 'hello', 'a public https URL still works');
  const shot = await getScreenshot('https://a.example/page');
  assert.ok(shot.jpegBase64.length > 0, 'a public screenshot still works');
});

// ---------------------------------------------------------------------------
// M1 — private/loopback/metadata targets refused on every browser path
// ---------------------------------------------------------------------------
await check('M1: private/loopback/metadata URLs are refused before any worker call', async () => {
  const privates = [
    'http://127.0.0.1:8080/admin',
    'http://169.254.169.254/latest/meta-data/',
    'http://localhost:3000/',
    'http://10.0.0.5/',
    'http://[::1]/',
    'http://100.64.1.1/',
  ];
  for (const bad of privates) {
    const before = fetchCalls;
    await assert.rejects(() => runBrowseTask('read it', bad), /private|loopback|public/i, `runBrowseTask(${bad}) must reject`);
    await assert.rejects(() => runBrowseJob({ url: bad, type: 'read' }), /private|loopback|public/i, `runBrowseJob(${bad}) must reject`);
    await assert.rejects(() => getScreenshot(bad), /private|loopback|public/i, `getScreenshot(${bad}) must reject`);
    await assert.rejects(() => startLiveSession(bad, 'legacy'), /private|loopback|public/i, `startLiveSession(${bad}) must reject`);
    await assert.rejects(() => liveAction('s1', 'goto', { url: bad }), /private|loopback|public/i, `liveAction goto(${bad}) must reject`);
    assert.strictEqual(fetchCalls, before, `no worker call may be made for ${bad}`);
  }
});

// ---------------------------------------------------------------------------
// M2 — malformed WS upgrade must not leak the screencast slot
// ---------------------------------------------------------------------------
await check('M2: a malformed WS upgrade does not leak the stream slot', async () => {
  const pairing = 'dddddddddddddddddddddddddddddddd';
  setLiveSessionOwnerForTests('s-malformed', pairing);
  const server: Server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  screencast.attachLiveScreencast(server, { startKeepAlive: () => () => {} });
  const port = (server.address() as AddressInfo).port;
  const slotsBefore = screencast.activeLiveStreamSlotCount();
  try {
    // Valid pairing + own session, but no Sec-WebSocket-Key/Version:
    // ws aborts the handshake and never invokes the upgrade callback.
    await new Promise<void>((resolve) => {
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.write(
          `GET ${screencast.LIVE_SCREENCAST_WS_PATH}?sessionId=s-malformed HTTP/1.1\r\n`
          + `Host: 127.0.0.1:${String(port)}\r\n`
          + 'Connection: Upgrade\r\nUpgrade: websocket\r\n'
          + `x-nexus-pairing: ${pairing}\r\n\r\n`,
        );
      });
      sock.on('data', () => {});
      sock.on('error', () => resolve());
      sock.on('close', () => resolve());
      setTimeout(() => {
        sock.destroy();
        resolve();
      }, 3000);
    });
    await waitFor(
      () => screencast.activeLiveStreamSlotCount() === slotsBefore,
      3000,
      'the malformed-upgrade slot to be released',
    );
  } finally {
    screencast.closeAllLiveScreencasts();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    resetLiveSessionOwnersForTests();
  }
});

// ---------------------------------------------------------------------------
// M3 — screencast maxPayload + backpressure (WS and SSE)
// ---------------------------------------------------------------------------
await check('M3: screencast relay caps payloads and drops frames under backpressure', () => {
  const proxySrc = readSrc('server/agent/liveScreencastProxy.ts');
  assert.ok(/new WebSocketServer\(\{[^}]*maxPayload/.test(proxySrc), 'browser-facing WS server must set maxPayload');
  assert.ok(/new WebSocket\(workerUrl, \{[^}]*maxPayload/.test(proxySrc), 'worker-facing WS client must set maxPayload');
  assert.ok(proxySrc.includes('bufferedAmount'), 'worker frames must be dropped when the browser socket is backed up');
  const serverSrc = readSrc('server.ts');
  assert.ok(serverSrc.includes('writableLength'), 'SSE relay must skip frames when the response is backed up');
});

// ---------------------------------------------------------------------------
// M4 — per-endpoint body caps + large-transfer concurrency bound
// ---------------------------------------------------------------------------
await check('M4: a 17M-char browse body is rejected (small default cap, PDF-only large cap)', async () => {
  await assert.rejects(() => runBrowseTask('huge-body'), /exceeds.*cap/i, 'an over-cap browse body must be rejected');
  const workerSrc = readSrc('server/agent/browserWorker.ts');
  assert.ok(workerSrc.includes('MAX_WORKER_PDF_JSON_BODY_CHARS'), 'the large cap must be PDF-specific');
});

await check('M4: large live transfers (PDF/download) run one at a time', async () => {
  const withSlot = (bw as Record<string, unknown>).withLargeLiveTransferSlot;
  assert.strictEqual(typeof withSlot, 'function', 'withLargeLiveTransferSlot must be exported');
  const run = withSlot as <T>(fn: () => Promise<T>) => Promise<T>;
  let active = 0;
  let maxActive = 0;
  const task = async (): Promise<number> => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 30));
    active -= 1;
    return maxActive;
  };
  const results = await Promise.all([run(task), run(task), run(task)]);
  assert.strictEqual(results.length, 3, 'all queued transfers complete');
  assert.strictEqual(maxActive, 1, `large transfers must not overlap (saw ${String(maxActive)} at once)`);
});

// ---------------------------------------------------------------------------
// L1 — expanded IPv6 loopback/unspecified + CGNAT and friends
// ---------------------------------------------------------------------------
await check('L1: isPrivateOrReservedIp covers expanded IPv6, CGNAT, doc and special ranges', () => {
  for (const ip of [
    '0:0:0:0:0:0:0:1', '0:0:0:0:0:0:0:0', '::', '::1',
    '100.64.0.1', '100.127.255.254', '192.0.0.1', '192.0.2.1',
    '198.51.100.1', '203.0.113.1', 'fe80::1', 'febf::1', 'fd00::1',
    'ff02::1', '2001:db8::1', '64:ff9b::7f00:1',
  ]) {
    assert.strictEqual(isPrivateOrReservedIp(ip), true, `${ip} must be private/reserved`);
  }
  for (const ip of ['8.8.8.8', '100.63.255.255', '100.128.0.1', '2001:4860:4860::8888', '64:ff9b::808:808']) {
    assert.strictEqual(isPrivateOrReservedIp(ip), false, `${ip} must stay public`);
  }
});

// ---------------------------------------------------------------------------
// L2 — non-ASCII download filename / mime type
// ---------------------------------------------------------------------------
await check('L2: download headers survive a Bengali filename and a bad mime type', () => {
  const disposition = (bw as Record<string, unknown>).contentDispositionAttachment;
  const safeMime = (bw as Record<string, unknown>).safeDownloadMimeType;
  assert.strictEqual(typeof disposition, 'function', 'contentDispositionAttachment must be exported');
  assert.strictEqual(typeof safeMime, 'function', 'safeDownloadMimeType must be exported');
  const header = (disposition as (n: string) => string)('হিসাব.pdf');
  assert.ok(/^[\x20-\x7e]*$/.test(header), `Content-Disposition must be latin1-safe, got: ${header}`);
  assert.ok(header.includes("filename*=UTF-8''"), 'RFC 5987 filename* must carry the real name');
  assert.ok(decodeURIComponent(header.split("filename*=UTF-8''")[1] || '').includes('হিসাব.pdf'), 'filename* must decode to the real name');
  assert.strictEqual((safeMime as (m: string) => string)('application/pdf'), 'application/pdf');
  assert.strictEqual((safeMime as (m: string) => string)('text/html; charset=utf-8'), 'text/html; charset=utf-8');
  assert.strictEqual((safeMime as (m: string) => string)('বাংলা\r\nX-Evil: 1'), 'application/octet-stream');
  const serverSrc = readSrc('server.ts');
  assert.ok(serverSrc.includes('contentDispositionAttachment(file.fileName'), 'download route must use the safe disposition');
  assert.ok(serverSrc.includes('safeDownloadMimeType(file.mimeType'), 'download route must sanitise the mime type');
});

// ---------------------------------------------------------------------------
// L3 — bare hostnames normalised client/tool-side
// ---------------------------------------------------------------------------
await check('L3: bare hostnames gain https:// (panel + agent goto), schemes untouched', async () => {
  const normalize = (bw as Record<string, unknown>).normalizeBrowserUrl;
  assert.strictEqual(typeof normalize, 'function', 'normalizeBrowserUrl must be exported');
  const n = normalize as (u: string) => string;
  assert.strictEqual(n('facebook.com'), 'https://facebook.com');
  assert.strictEqual(n('www.google.com/search?q=x'), 'https://www.google.com/search?q=x');
  assert.strictEqual(n('//example.com/x'), 'https://example.com/x');
  assert.strictEqual(n('https://example.com/'), 'https://example.com/');
  assert.strictEqual(n('file:///etc/passwd'), 'file:///etc/passwd', 'a scheme is never rewritten (validation still rejects it)');
  assert.strictEqual(n('about:blank'), 'about:blank');
  assert.strictEqual(n('not a url'), 'not a url');
  assert.strictEqual(n('example.com:8080/x'), 'https://example.com:8080/x', 'host:port is not a scheme');
  assert.strictEqual(n('localhost:3000'), 'https://localhost:3000');
  const panelSrc = readSrc('src/components/LiveBrowserPanel.tsx');
  assert.ok(panelSrc.includes('normalizeBrowserUrlInput'), 'panel URL bar must normalise bare hosts');
  const toolsSrc = readSrc('server/agent/nexusTools.ts');
  assert.ok(toolsSrc.includes('normalizeBrowserUrl('), 'browser_goto must normalise bare hosts');
});

// ---------------------------------------------------------------------------
// L4 — keepalive reports accepted tabs; one pairing cannot starve another
// ---------------------------------------------------------------------------
await check('L4: registerLiveTabs returns accepted count and caps per owner', () => {
  stopAllLiveKeepAlive();
  try {
    const touch = (): (() => void) => () => {};
    const aIds = Array.from({ length: LIVE_KEEP_ALIVE_MAX_ENTRIES + 5 }, (_v, i) => `a-${String(i)}`);
    assert.strictEqual(
      registerLiveTabs(aIds, { touch, ownerKey: 'owner-a' }),
      LIVE_KEEP_ALIVE_MAX_ENTRIES,
      'only the accepted ids may be reported',
    );
    assert.strictEqual(
      registerLiveTabs(['b-1'], { touch, ownerKey: 'owner-b' }),
      1,
      "another owner's tab must not be starved by owner-a filling its cap",
    );
    assert.strictEqual(registerLiveTabs([], { touch, ownerKey: 'owner-a' }), 0, 'an empty report accepts none');
  } finally {
    stopAllLiveKeepAlive();
  }
  const serverSrc = readSrc('server.ts');
  assert.ok(serverSrc.includes('keptAlive: registerLiveTabs(ownIds'), 'keepalive route must report the accepted count');
});

// ---------------------------------------------------------------------------
// L5 — address history strips credentials and token params
// ---------------------------------------------------------------------------
await check('L5: normalizeHistoryUrl strips credentials and token query params', () => {
  assert.strictEqual(
    normalizeHistoryUrl('https://user:secretpass@example.com/path?token=abc123&v=42#frag'),
    'https://example.com/path?v=42',
  );
  assert.strictEqual(
    normalizeHistoryUrl('https://example.com/reset?access_token=xyz&next=/home'),
    'https://example.com/reset?next=%2Fhome',
  );
  assert.strictEqual(normalizeHistoryUrl('https://example.com/watch?v=abc'), 'https://example.com/watch?v=abc');
});

// ---------------------------------------------------------------------------
// L6 — zero-cookie import is a failure (claim rolled back, inputs kept)
// ---------------------------------------------------------------------------
await check('L6: a zero-cookie import rolls the claim back and keeps panel inputs', () => {
  const serverSrc = readSrc('server.ts');
  const zeroChecks = serverSrc.match(/status\.count === 0/g) || [];
  assert.ok(zeroChecks.length >= 2, 'both cookie import routes must treat count===0 as failure');
  const panelSrc = readSrc('src/components/GoogleCookieImport.tsx');
  const importFn = panelSrc.slice(panelSrc.indexOf('const handleImport'), panelSrc.indexOf('const handleClear'));
  assert.ok(
    importFn.indexOf('s.count > 0') >= 0 && importFn.indexOf('clearInputs()') > importFn.indexOf('s.count > 0'),
    'panel must clear inputs only after a non-empty import',
  );
});

// ---------------------------------------------------------------------------
// L7 — live start route validates input types
// ---------------------------------------------------------------------------
await check('L7: live start route 400s on malformed url/width/height instead of coercing', () => {
  const serverSrc = readSrc('server.ts');
  const startFrom = serverSrc.indexOf("app.post('/api/browser/live/start'");
  const startTo = serverSrc.indexOf("app.post('/api/browser/live/action'", startFrom);
  const handler = serverSrc.slice(startFrom, startTo);
  assert.ok(handler.includes('typeof body.url'), 'start route must type-check url');
  assert.ok(!handler.includes('Number(body.width)'), 'start route must not Number()-coerce width');
  assert.ok(handler.includes('Number.isInteger'), 'start route must require integer width/height');
});

// ---------------------------------------------------------------------------
// L8 — base64 shape validation
// ---------------------------------------------------------------------------
await check('L8: invalid base64 is rejected before the size check / worker call', async () => {
  const isValid = (bw as Record<string, unknown>).isValidBase64;
  assert.strictEqual(typeof isValid, 'function', 'isValidBase64 must be exported');
  const v = isValid as (s: string) => boolean;
  assert.strictEqual(v('aGVsbG8='), true);
  assert.strictEqual(v('aGVsbG8'), false, 'length % 4 must be 0');
  assert.strictEqual(v('=='), false);
  assert.strictEqual(v('===='), false);
  assert.strictEqual(v('aGVs bG8='), false, 'whitespace is not base64');
  assert.strictEqual(v('aGVsbG8$'), false);
  assert.strictEqual(base64DecodedByteLength('=='), -1, 'invalid base64 sizes as -1, never a passing size');
  assert.strictEqual(base64DecodedByteLength('aGVsbG8='), 5);
  const before = fetchCalls;
  await assert.rejects(
    () => uploadLiveFile('s1', { fileName: 'x.bin', base64: '====' }),
    /base64/i,
    'uploadLiveFile must reject invalid base64',
  );
  assert.strictEqual(fetchCalls, before, 'no worker call for invalid base64');
  const serverSrc = readSrc('server.ts');
  assert.ok(serverSrc.includes('isValidBase64(base64)'), 'upload route must validate base64 shape');
});

if (failures.length > 0) {
  console.error(`FAIL (${String(failures.length)}/${String(checks)} checks):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`PASS (${String(checks)} checks) — r2p2-s08 browser worker`);
