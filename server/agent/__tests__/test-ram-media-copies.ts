// RAM Wave 2 S12 — media slot / copies (R10 P0 1-4).
//
// Run: npx tsx server/agent/__tests__/test-ram-media-copies.ts
// Exit 0 on pass, non-zero on failure.
//
// Pins, with a stubbed worker fetch (no live worker/model):
//   (1) the large-transfer slot is held through the route's send
//       (getLiveDownload/livePagePdf `consume`), so a slow client
//       cannot pin its up-to-50 MB copy beside the next transfer —
//       but the send has a deadline (S12-F1): a stalled client is
//       destroyed at the cap so it cannot hold the sole slot forever;
//   (2) per-endpoint screenshot/snapshot body caps in the worker
//       client — oversize is a 413 cut off mid-stream, never retried
//       on the secondary worker (no retry storm), and the callers map
//       it to their existing too-large skip (source pins);
//   (3) the data-URL vision image is stripped from the chat send copy
//       (trimMessagesToWindow + the server-side twin), so the image
//       travels once in imageBase64; local/display copies untouched;
//   (4) the TTS provider response is read through the capped reader
//       (no unbounded res.json()), oversize fails non-retryably
//       without burning the key pool, and the 5000-char chunk pin
//       is unchanged. The 50 MB PDF/download caps stay pinned too.

import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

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

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const readSrc = (rel: string): string => readFileSync(path.join(repoRoot, rel), 'utf-8');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

process.env.NODE_ENV = 'test';
process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYONE';
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;
process.env.BROWSER_WORKER_URL = 'http://worker-primary.test';
process.env.BROWSER_WORKER_URL2 = 'http://worker-secondary.test';
process.env.BROWSER_WORKER_KEY = 'fake-worker-key-for-tests-only';

// Isolated cwd so key-state / owner files never touch the repo.
const TMP_DIR = path.join(tmpdir(), `ram-media-copies-${String(process.pid)}`);
mkdirSync(TMP_DIR, { recursive: true });
process.chdir(TMP_DIR);

// ---------------------------------------------------------------------------
// Worker fetch stub
// ---------------------------------------------------------------------------
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

let screenshotB64 = 'aGVsbG8=';
let snapshotChars = 100;
const fetchLog: string[] = [];

globalThis.fetch = ((input: unknown, init?: { body?: unknown; method?: string }): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method || 'GET').toUpperCase();
  fetchLog.push(`${method} ${url}`);
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  if (url.endsWith('/api/screenshot') && method === 'POST') {
    return Promise.resolve(jsonResponse({ jpegBase64: screenshotB64, width: 800, height: 600 }));
  }
  if (/\/api\/live\/[^/]+\/snapshot$/.test(url)) {
    return Promise.resolve(jsonResponse({
      ok: true,
      sessionId: 's1',
      url: 'https://a.example/',
      title: 'A',
      ariaSnapshot: 'x'.repeat(snapshotChars),
    }));
  }
  if (/\/api\/live\/[^/]+\/downloads$/.test(url) && method === 'GET') {
    return Promise.resolve(jsonResponse({
      downloads: [
        { id: 'd2', fileName: 'small.bin', size: 100, mimeType: 'application/octet-stream', savedAt: '2026-12-02T00:00:00Z' },
      ],
    }));
  }
  if (/\/api\/live\/[^/]+\/downloads\/[^/]+$/.test(url) && method === 'GET') {
    return Promise.resolve(new Response('hello-bytes', { status: 200 }));
  }
  if (/\/api\/live\/[^/]+\/action$/.test(url) && method === 'POST') {
    if (parsed.action === 'pdf') {
      return Promise.resolve(jsonResponse({
        pdfBase64: Buffer.from('%PDF-1.4 fake').toString('base64'),
        url: 'https://example.com/page',
      }));
    }
    return Promise.resolve(jsonResponse({ ok: true }));
  }
  if (url.endsWith('/health')) return Promise.resolve(jsonResponse({ ok: true }));
  return Promise.resolve(new Response('not found (test stub)', { status: 404 }));
}) as typeof fetch;

const bw = await import('../browserWorker.ts');
bw.setLiveSessionOwnersFileForTests(path.join(TMP_DIR, 'live-owners.json'));
const {
  getScreenshot,
  getLiveSnapshot,
  getLiveDownload,
  livePagePdf,
  withLargeLiveTransferSlot,
  isWorkerBodyTooLargeError,
  screenshotBodyCapChars,
  MAX_SCREENSHOT_JPEG_BYTES,
  MAX_LIVE_SNAPSHOT_BODY_CHARS,
  MAX_LIVE_DOWNLOAD_BYTES,
  MAX_LIVE_PDF_BYTES,
} = bw;

// ---------------------------------------------------------------------------
// (2) Screenshot / snapshot per-endpoint caps
// ---------------------------------------------------------------------------
await check('caps: screenshot/snapshot constants are the small per-endpoint values; 50 MB caps stay', () => {
  assert.strictEqual(MAX_SCREENSHOT_JPEG_BYTES, 150 * 1024);
  assert.strictEqual(MAX_LIVE_SNAPSHOT_BODY_CHARS, 256_000);
  assert.strictEqual(MAX_LIVE_DOWNLOAD_BYTES, 50 * 1024 * 1024, 'download cap unchanged');
  assert.strictEqual(MAX_LIVE_PDF_BYTES, 50 * 1024 * 1024, 'PDF cap unchanged');
  // Body cap admits a shot exactly at the byte cap (b64 + wrapper).
  assert.ok(screenshotBodyCapChars(150 * 1024) > Math.ceil((150 * 1024) / 3) * 4);
  assert.ok(screenshotBodyCapChars(150 * 1024) < 300_000, 'far below the old 16M default');
});

await check('screenshot: small shot still works', async () => {
  screenshotB64 = 'aGVsbG8=';
  const shot = await getScreenshot('https://a.example/page');
  assert.strictEqual(shot.jpegBase64, 'aGVsbG8=');
  assert.strictEqual(shot.width, 800);
});

await check('screenshot: oversize body is a 413, fetched once, never retried on the secondary', async () => {
  screenshotB64 = 'A'.repeat(400_000); // ~300 KB JPEG — over every caller's cap
  fetchLog.length = 0;
  await assert.rejects(
    () => getScreenshot('https://a.example/page'),
    (err: unknown) => isWorkerBodyTooLargeError(err),
    'oversize screenshot must surface as the too-large 413',
  );
  const shots = fetchLog.filter((l) => l.includes('/api/screenshot'));
  assert.strictEqual(shots.length, 1, `exactly one worker fetch, got ${shots.join(', ')}`);
  assert.ok(!shots[0].includes('worker-secondary'), '413 must not fail over to the secondary');
});

await check('screenshot: a tighter caller cap (browse_vision 120 KB) cuts a 150 KB-class shot', async () => {
  screenshotB64 = 'A'.repeat(200_000); // ~150 KB JPEG
  await assert.rejects(
    () => getScreenshot('https://a.example/page', undefined, undefined, null, { maxJpegBytes: 120 * 1024 }),
    (err: unknown) => isWorkerBodyTooLargeError(err),
  );
  // The same body fits the default 150 KB cap and returns.
  const shot = await getScreenshot('https://a.example/page');
  assert.strictEqual(shot.jpegBase64.length, 200_000);
});

await check('snapshot: small snapshot still works; oversize body is a 413', async () => {
  snapshotChars = 100;
  const snap = await getLiveSnapshot('s1');
  assert.strictEqual(snap.ariaSnapshot.length, 100);
  snapshotChars = 300_000;
  try {
    await assert.rejects(
      () => getLiveSnapshot('s1'),
      (err: unknown) => isWorkerBodyTooLargeError(err),
      'oversize snapshot must surface as the too-large 413',
    );
  } finally {
    snapshotChars = 100;
  }
});

await check('callers map 413 to the existing skip with no retry (source pins)', () => {
  const orch = readSrc('server/agent/apiOrchestrator.ts');
  assert.ok(orch.includes('isWorkerBodyTooLargeError(err)'), 'visual QA must branch on the 413');
  assert.ok(orch.includes('screenshot too large for vision (>'), 'visual QA keeps the too-large skip wording');
  assert.ok(orch.includes('{ maxJpegBytes: LIVE_VIEW_MAX_FRAME_BYTES }'), 'visual QA passes its cap');
  const tools = readSrc('server/agent/nexusTools.ts');
  assert.ok(tools.includes('isWorkerBodyTooLargeError(err)'), 'browse_vision must branch on the 413');
  assert.ok(tools.includes('The screenshot is too large for vision (> 120 KB cap)'), 'browse_vision keeps the too-large message');
  assert.ok(tools.includes('{ maxJpegBytes: 120 * 1024 }'), 'browse_vision passes its cap');
});

// ---------------------------------------------------------------------------
// (1) Large-transfer slot held through the send (consume)
// ---------------------------------------------------------------------------
await check('download: slot is held while consume (the send) is still running', async () => {
  let releaseSend!: () => void;
  const sendGate = new Promise<void>((r) => { releaseSend = r; });
  let consumeSawBytes = '';
  const download = getLiveDownload('s1', 'd2', undefined, async (file) => {
    consumeSawBytes = file.bytes.toString('utf-8');
    await sendGate; // a slow client draining res.send
  });
  await sleep(50);
  assert.strictEqual(consumeSawBytes, 'hello-bytes', 'consume runs with the fetched file');
  let secondRan = false;
  const second = withLargeLiveTransferSlot(async () => { secondRan = true; return 'second'; });
  await sleep(50);
  assert.strictEqual(secondRan, false, 'the next transfer must queue behind the in-flight send');
  releaseSend();
  const file = await download;
  assert.strictEqual(file.fileName, 'small.bin');
  assert.strictEqual(await second, 'second');
  assert.strictEqual(secondRan, true, 'the queued transfer runs once the send finished');
});

await check('pdf: slot is held while consume (the send) is still running', async () => {
  let releaseSend!: () => void;
  const sendGate = new Promise<void>((r) => { releaseSend = r; });
  const pdfPromise = livePagePdf('s1', undefined, async () => { await sendGate; });
  await sleep(50);
  let secondRan = false;
  const second = withLargeLiveTransferSlot(async () => { secondRan = true; return 'second'; });
  await sleep(50);
  assert.strictEqual(secondRan, false, 'the next transfer must queue behind the in-flight PDF send');
  releaseSend();
  const pdf = await pdfPromise;
  assert.ok(pdf.bytes.toString('utf-8').startsWith('%PDF-1.4'));
  assert.strictEqual(await second, 'second');
});

await check('download/pdf without consume still work (slot released after fetch)', async () => {
  const file = await getLiveDownload('s1', 'd2');
  assert.strictEqual(file.bytes.toString('utf-8'), 'hello-bytes');
  const pdf = await livePagePdf('s1');
  assert.ok(pdf.size > 0);
});

await check('routes send inside the slot, awaited to finish/close (source pins)', () => {
  const server = readSrc('server.ts');
  for (const marker of ["app.get('/api/browser/live/downloads/:downloadId'", "app.get('/api/browser/live/pdf'"]) {
    const from = server.indexOf(marker);
    assert.ok(from >= 0, `${marker} route must exist`);
    const route = server.slice(from, from + 4000);
    assert.ok(route.includes('sendBytesAndWaitForDone(res,'), `${marker} must await the send inside the slot`);
    assert.ok(!route.includes('res.send(file.bytes)') && !route.includes('res.send(pdf.bytes)'),
      `${marker} must not res.send after the slot is released`);
  }
  assert.ok(server.includes("res.once('finish', done)") && server.includes("res.once('close', done)"),
    'the send waiter resolves on finish AND close (slow or gone client)');
  assert.ok(server.includes('res.destroyed || res.writableEnded'),
    'an already-gone response must not hold the slot waiting for a close that already fired');
});

await check('send deadline (S12-F1): a stalled client is destroyed and releases the slot', async () => {
  const server = await import('../../../server.ts');
  assert.strictEqual(server.SEND_BYTES_DEADLINE_MS, 120_000,
    'send deadline matches the 120 s large-transfer queue wait');
  type FakeRes = EventEmitter & {
    destroyed: boolean;
    writableEnded: boolean;
    send: (bytes: Buffer) => FakeRes;
    destroy: () => FakeRes;
  };
  const makeFakeRes = (behaviour: 'stall' | 'finish'): { res: FakeRes; destroyCalls: () => number } => {
    const res = new EventEmitter() as FakeRes;
    res.destroyed = false;
    res.writableEnded = false;
    let destroys = 0;
    res.send = () => {
      if (behaviour === 'finish') queueMicrotask(() => { res.writableEnded = true; res.emit('finish'); });
      return res; // 'stall': never finishes, never closes on its own
    };
    res.destroy = () => {
      destroys += 1;
      res.destroyed = true;
      res.emit('close');
      return res;
    };
    return { res, destroyCalls: () => destroys };
  };
  const asResponse = (res: FakeRes): Parameters<typeof server.sendBytesAndWaitForDone>[0] =>
    res as unknown as Parameters<typeof server.sendBytesAndWaitForDone>[0];

  // Stalled send inside the slot: the queued transfer waits, then the
  // deadline destroys the response and the slot frees for it.
  const stalled = makeFakeRes('stall');
  const first = withLargeLiveTransferSlot(async () => {
    await server.sendBytesAndWaitForDone(asResponse(stalled.res), Buffer.from('hello-bytes'), 40);
    return 'first';
  });
  let secondRan = false;
  const second = withLargeLiveTransferSlot(async () => { secondRan = true; return 'second'; });
  await sleep(15);
  assert.strictEqual(secondRan, false, 'queued transfer still waits behind the stalled send');
  assert.strictEqual(await first, 'first', 'the deadline resolves the stalled send instead of hanging');
  assert.strictEqual(stalled.destroyCalls(), 1, 'the stalled response is destroyed at the deadline');
  assert.strictEqual(await second, 'second', 'the queued transfer runs once the deadline frees the slot');
  assert.strictEqual(secondRan, true);

  // A send that finishes in time is never destroyed.
  const healthy = makeFakeRes('finish');
  await server.sendBytesAndWaitForDone(asResponse(healthy.res), Buffer.from('ok'), 5_000);
  assert.strictEqual(healthy.destroyCalls(), 0, 'a finished send must not be destroyed');
});

// ---------------------------------------------------------------------------
// (3) Data-URL image stripped from the send copy
// ---------------------------------------------------------------------------
const { trimMessagesToWindow, stripDataUrlImageForSend, ATTACHED_IMAGE_SEND_MARKER } =
  await import('../../../src/lib/gemini.ts');

await check('trim: data-URL imageUrl becomes the short marker; originals untouched', () => {
  const dataUrl = `data:image/jpeg;base64,${'A'.repeat(100_000)}`;
  const messages = [
    { role: 'user', parts: [{ text: 'look at this' }], imageUrl: dataUrl },
    { role: 'model', parts: [{ text: 'nice' }], imageUrl: '/generated/cat.png' },
    { role: 'user', parts: [{ text: 'and now?' }] },
  ];
  const sent = trimMessagesToWindow(messages) as typeof messages;
  assert.strictEqual(sent[0].imageUrl, ATTACHED_IMAGE_SEND_MARKER, 'vision bytes travel once (imageBase64), not again in messages');
  assert.strictEqual(sent[1].imageUrl, '/generated/cat.png', 'generated-image paths are kept');
  assert.strictEqual(sent[2].imageUrl, undefined);
  assert.strictEqual(messages[0].imageUrl, dataUrl, 'local/display copy keeps the real data-URL');
  assert.notStrictEqual(sent[0], messages[0], 'stripped message is a copy, never a mutation');
  assert.deepStrictEqual(sent[1], messages[1], 'untouched messages keep content (projected copy)');
  assert.ok(JSON.stringify(sent).length < 1000, 'send payload no longer carries the image bytes');
});

await check('trim: window slicing still applies and strips inside the window', () => {
  const dataUrl = 'data:image/png;base64,AAAA';
  const messages = Array.from({ length: 30 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'model',
    parts: [{ text: `m${String(i)}` }],
    ...(i === 28 ? { imageUrl: dataUrl } : {}),
  }));
  const sent = trimMessagesToWindow(messages, 2) as typeof messages;
  assert.strictEqual(sent.length, 4, 'last 2 turns kept');
  assert.strictEqual(sent[0].parts[0].text, 'm26');
  const withImage = sent.find((m) => 'imageUrl' in m);
  assert.strictEqual(withImage?.imageUrl, ATTACHED_IMAGE_SEND_MARKER);
  assert.strictEqual(stripDataUrlImageForSend({ role: 'user', imageUrl: ' DATA:image/png;base64,AA' }).imageUrl,
    ATTACHED_IMAGE_SEND_MARKER, 'case/space variants of data: are stripped too');
});

await check('server twin: parseOrchestratedChatRequest strips data-URL imageUrls', async () => {
  const server = await import('../../../server.ts');
  const dataUrl = `data:image/jpeg;base64,${'B'.repeat(50_000)}`;
  const parsed = server.parseOrchestratedChatRequest({
    messages: [
      { role: 'user', parts: [{ text: 'hi' }], imageUrl: dataUrl },
      { role: 'model', parts: [{ text: 'yo' }], imageUrl: '/generated/x.png' },
    ],
    imageBase64: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AvwH/2Q==',
    imageMime: 'image/jpeg',
  });
  const msgs = parsed.messages as Array<Record<string, unknown>>;
  assert.strictEqual(msgs[0].imageUrl, 'attached-image', 'old clients cannot pin the duplicate either');
  assert.strictEqual(msgs[1].imageUrl, '/generated/x.png');
  assert.ok(typeof parsed.imageBase64 === 'string' && parsed.imageBase64.startsWith('/9j/'), 'the one real vision copy still arrives (Pass2 B16-M6: magic-checked)');
});

// ---------------------------------------------------------------------------
// (4) TTS capped response read
// ---------------------------------------------------------------------------
const { speakText, TtsUpstreamError, MAX_TTS_CHARS, TTS_MAX_RESPONSE_BYTES, ttsResponseCapBytes } =
  await import('../voiceTts.ts');

const RUN_ID = `${String(process.pid)}-${Date.now().toString(36)}`;
const ttsKeyStore = {
  lease: () => Promise.resolve(true),
  release: () => Promise.resolve(),
};

function ttsAudioResponse(audioB64: string): Response {
  return new Response(JSON.stringify({
    candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: audioB64 } }] } }],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

await check('tts: 5000-char chunk pin unchanged; response cap is bounded and text-derived', () => {
  assert.strictEqual(MAX_TTS_CHARS, 5000, 'quota-pinned chunk size must not shrink');
  assert.strictEqual(ttsResponseCapBytes(5), 1024 * 1024, 'short replies keep a 1 MB floor');
  // S12-F2: 13,000 body chars per input char (2x headroom over the
  // original 6,500) so slow/expanded speech fits mid-length replies…
  assert.strictEqual(ttsResponseCapBytes(1000), 13_000_000, 'per-char allowance is 13,000 (5 chars/s of speech)');
  // …while the 32 MB hard ceiling is unchanged and still binds.
  assert.strictEqual(TTS_MAX_RESPONSE_BYTES, 32 * 1024 * 1024, 'hard ceiling unchanged');
  assert.strictEqual(ttsResponseCapBytes(5000), TTS_MAX_RESPONSE_BYTES, 'full chunk is hard-ceilinged');
  assert.ok(ttsResponseCapBytes(5000) > 19 * 1024 * 1024, 'a legitimate max-size reply still fits');
  const src = readSrc('server/agent/voiceTts.ts');
  assert.ok(!src.includes('await res.json()'), 'no unbounded res.json() read remains');
  assert.ok(src.includes('readCappedBodyText(res, ttsResponseCapBytes(text.length))'),
    'the provider body goes through the capped reader');
});

await check('tts: normal audio still succeeds through the capped read', async () => {
  const audioB64 = Buffer.from(new Int16Array([0, 1000, -1000, 0]).buffer).toString('base64');
  let calls = 0;
  const fetchImpl = (() => { calls += 1; return Promise.resolve(ttsAudioResponse(audioB64)); }) as unknown as typeof fetch;
  const result = await speakText('hello', {
    keys: [`ram-tts-ok-${RUN_ID}`],
    fetchImpl,
    keyStore: ttsKeyStore,
  });
  assert.strictEqual(result.audioBase64, audioB64);
  assert.strictEqual(calls, 1);
});

await check('tts: oversize body fails once, non-retryably, without burning the pool', async () => {
  // 'hello' (5 chars) caps at the 1 MB floor; answer with ~2 MB of b64.
  const hugeB64 = 'A'.repeat(2_000_000);
  let calls = 0;
  const fetchImpl = (() => { calls += 1; return Promise.resolve(ttsAudioResponse(hugeB64)); }) as unknown as typeof fetch;
  await assert.rejects(
    speakText('hello', {
      keys: [`ram-tts-huge-a-${RUN_ID}`, `ram-tts-huge-b-${RUN_ID}`],
      fetchImpl,
      keyStore: ttsKeyStore,
    }),
    (err: unknown) => err instanceof TtsUpstreamError && /oversize/i.test(err.message),
    'oversize TTS body must fail honestly',
  );
  assert.strictEqual(calls, 1, 'no failover re-ask: every key/model would answer the same oversize audio');
});

await check('tts: upstream error status still maps through the capped read (429 + retry-after)', async () => {
  let calls = 0;
  const fetchImpl = (() => {
    calls += 1;
    return Promise.resolve(new Response(
      JSON.stringify({ error: { message: 'quota exhausted' } }),
      { status: 429, headers: { 'Content-Type': 'application/json', 'retry-after': '7' } },
    ));
  }) as unknown as typeof fetch;
  await assert.rejects(
    speakText('hello', {
      keys: [`ram-tts-429-${RUN_ID}`],
      fetchImpl,
      keyStore: ttsKeyStore,
    }),
    (err: unknown) => err instanceof TtsUpstreamError && err.status === 429,
  );
  assert.ok(calls >= 1);
});

bw.resetLiveSessionOwnersForTests();

if (failures.length > 0) {
  console.error(`FAIL (${String(failures.length)}/${String(checks)} checks):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`PASS (${String(checks)} checks) — ram media copies (S12)`);
