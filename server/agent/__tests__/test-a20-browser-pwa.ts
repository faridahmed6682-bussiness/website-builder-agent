// 20-agent audit Phase 2 — cluster BROWSER-PWA (H20/M43/M44/M45/M47/M48,
// H31/H32/M70/M71/M72/M73, L45-L50, L80-L86).
//
// Run: npx tsx server/agent/__tests__/test-a20-browser-pwa.ts
// Exit 0 on pass, non-zero on failure.
//
// No live worker or model needed: global fetch is stubbed for the
// worker's /health, /api/live/* and the free-model chat completions.
// Deploy tests run in a temp cwd (chdir before importing the deployer,
// like test-builder-polish-phase) so no real projects/ dir is touched.
//
// Carried (NOT fixed — asserted as still present so a later fix knows):
//   (M46 was carried here until the SEC-H1 close landed — see the M46
//   section below: the deferred condition (Bearer client presents
//   x-nexus-pairing, R4 S01 F8) is met by the close itself, so the
//   fallback is now fixed, not carried.)
//   L45 — the worker key as ?key= on the WS URL (accepted risk: the
//     worker WS only accepts the query param).
//   L50 — NOT applied: a blind recorded-count fast-path would break the
//     R2 M1 restore path (dead records must be probed to free cap
//     slots); test-r2-browser-server.ts M1 checks pin that behaviour.
//   M73 — verified, not a bug: the production build's dist/sw.js DOES
//     contain a NavigationRoute bound to index.html (VitePWA default),
//     so no navigateFallback was added.

import assert from 'node:assert';
import { existsSync, readFileSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const failures: string[] = [];
let checks = 0;
// L2 (audit slice 29): checks that SKIP (M73 when the build never
// ran) are recorded here and printed in the summary — a PASS with a
// skip must not read as full coverage.
const skipped: string[] = [];

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function skip(note: string): void {
  skipped.push(note);
  console.log(`  (SKIP: ${note})`);
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const readSrc = (rel: string): string => readFileSync(path.join(repoRoot, rel), 'utf-8');

// Fake keys (obviously not real) — env is read at import time by the
// model-chain modules, so set it before the imports below.
process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYONE';
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.OPENROUTER_API_KEY;
process.env.FREE_LLM_API_URL = 'https://llm.example.test';
process.env.FREE_LLM_API_KEY = 'fake-free-llm-key-for-tests-only';
process.env.FREE_LLM_API_ROUTING = 'off';
delete process.env.GEMINI_API_KEY;
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;
process.env.BROWSER_WORKER_URL = 'http://127.0.0.1:1';
process.env.BROWSER_WORKER_KEY = 'fake-worker-key-for-tests-only';

// Deploy tests need a temp cwd with a real projects/ dir — chdir BEFORE
// importing the deployer (same pattern as test-builder-polish-phase).
const TMP_DIR = path.join(tmpdir(), `a20-browser-pwa-${String(process.pid)}`);
mkdirSync(path.join(TMP_DIR, 'projects'), { recursive: true });
process.chdir(TMP_DIR);

const {
  getLiveDownload,
  livePagePdf,
  liveSetViewport,
  startLiveSession,
  validateLiveAction,
  isWorkerHttpError,
  clientSafeErrorMessage,
  MAX_LIVE_DOWNLOAD_BYTES,
  MAX_LIVE_PDF_BYTES,
  setLiveSessionOwnersFileForTests,
  resetLiveSessionOwnersForTests,
} = await import('../browserWorker.ts');
const { translateText, MAX_TRANSLATE_OVERALL_TIMEOUT_MS } = await import('../liveTranslate.ts');
const {
  acquireLiveStreamSlot,
  releaseLiveStreamSlot,
  activeLiveStreamSlotCount,
} = await import('../liveScreencastProxy.ts');
const { buildPreviewShareUrl } = await import('../../../src/lib/share.ts');
const { checkpointHistoryKey } = await import('../../../src/lib/db.ts');
const { deployHtmlFile, extractPrecacheUrls } = await import('../websiteDeployer.js');

setLiveSessionOwnersFileForTests(path.join(TMP_DIR, 'live-owners.json'));

// ---------------------------------------------------------------------------
// Fetch stub (worker health / live status / start / action / downloads +
// free-model chat completions for translate)
// ---------------------------------------------------------------------------
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const fetchLog: string[] = [];
let pdfHuge = false;
let llmMode: 'ok' | 'fail-after-first' | 'slow' = 'ok';
let llmCalls = 0;
const LLM_DELAY_MS = 600;

globalThis.fetch = (input: unknown, init?: { body?: unknown; method?: string; signal?: unknown }): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method || 'GET').toUpperCase();
  fetchLog.push(`${method} ${url}`);
  let parsed: Record<string, unknown> = {};
  try {
    const bodyText = typeof init?.body === 'string' ? init.body : '{}';
    parsed = JSON.parse(bodyText) as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  // Free-model chat completions (translate).
  if (url.startsWith('https://llm.example.test/chat/completions') && method === 'POST') {
    llmCalls += 1;
    if (llmMode === 'fail-after-first' && llmCalls > 1) {
      return Promise.reject(new Error('model down (test stub)'));
    }
    const reply = jsonResponse({
      choices: [{ message: { content: 'অনুবাদিত অংশ।' } }],
      usage: { prompt_tokens: 10, completion_tokens: 12, total_tokens: 22 },
    });
    if (llmMode === 'slow') {
      return new Promise((resolve) => setTimeout(() => { resolve(reply); }, LLM_DELAY_MS));
    }
    return Promise.resolve(reply);
  }
  if (url.endsWith('/health')) return Promise.resolve(jsonResponse({ ok: true }));
  const startMatch = url.endsWith('/api/live/start') && method === 'POST';
  if (startMatch) {
    return Promise.resolve(jsonResponse({ sessionId: 'new-1', url: 'https://example.com' }));
  }
  const actionMatch = url.match(/\/api\/live\/([^/]+)\/action$/);
  if (actionMatch && method === 'POST') {
    const action = typeof parsed.action === 'string' ? parsed.action : '';
    if (action === 'pdf') {
      if (pdfHuge) {
        // ~52.5 MB decoded — over the 50 MB cap, built as one string
        // so the test proves the pre-decode rejection (no Buffer is
        // ever allocated for it by livePagePdf).
        return Promise.resolve(jsonResponse({ pdfBase64: 'A'.repeat(70_000_000) }));
      }
      return Promise.resolve(jsonResponse({ pdfBase64: Buffer.from('%PDF-1.4 fake').toString('base64'), url: 'https://example.com/page' }));
    }
    if (action === 'viewport') {
      return Promise.resolve(jsonResponse({
        width: typeof parsed.width === 'number' ? parsed.width : 1366,
        height: typeof parsed.height === 'number' ? parsed.height : 768,
      }));
    }
    if (action === 'evaluate') {
      return Promise.resolve(jsonResponse({ ok: true, result: 'Hello world. This is a test page.' }));
    }
    return Promise.resolve(jsonResponse({ ok: true }));
  }
  const downloadsMatch = url.match(/\/api\/live\/([^/]+)\/downloads$/);
  if (downloadsMatch && method === 'GET') {
    return Promise.resolve(jsonResponse({
      downloads: [
        { id: 'd1', fileName: 'big.bin', size: 60 * 1024 * 1024, mimeType: 'application/octet-stream', savedAt: '2026-12-02T00:00:00Z' },
        { id: 'd2', fileName: 'small.bin', size: 100, mimeType: 'application/octet-stream', savedAt: '2026-12-02T00:00:00Z' },
        { id: 'd3', fileName: 'lying.bin', size: 100, mimeType: 'application/octet-stream', savedAt: '2026-12-02T00:00:00Z' },
      ],
    }));
  }
  const downloadOneMatch = url.match(/\/api\/live\/([^/]+)\/downloads\/([^/]+)$/);
  if (downloadOneMatch && method === 'GET') {
    const id = decodeURIComponent(downloadOneMatch[2]);
    if (id === 'd2') return Promise.resolve(new Response('hello-bytes', { status: 200 }));
    if (id === 'd3') {
      // Listed as 100 bytes but streams 60 MB: the incremental cap
      // must abort it mid-stream, never buffering the whole body.
      let sent = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= 60) { controller.close(); return; }
          sent += 1;
          controller.enqueue(new Uint8Array(1024 * 1024));
        },
      });
      return Promise.resolve(new Response(stream, { status: 200 }));
    }
    return Promise.resolve(new Response('not found', { status: 404 }));
  }
  const statusMatch = url.match(/\/api\/live\/([^/]+)$/);
  if (statusMatch && method === 'GET') return Promise.resolve(jsonResponse({ ok: true, sessionId: decodeURIComponent(statusMatch[1]) }));
  return Promise.resolve(new Response('not found (test stub)', { status: 404 }));
};

// ---------------------------------------------------------------------------
// H20 — download / PDF caps
// ---------------------------------------------------------------------------
await check('H20: caps are 50 MB', () => {
  assert.strictEqual(MAX_LIVE_DOWNLOAD_BYTES, 50 * 1024 * 1024);
  assert.strictEqual(MAX_LIVE_PDF_BYTES, 50 * 1024 * 1024);
});

await check('H20: over-cap listed download is refused before any bytes are fetched', async () => {
  fetchLog.length = 0;
  await assert.rejects(() => getLiveDownload('s1', 'd1'), /exceeds the 50 MB cap/);
  assert.ok(!fetchLog.some((l) => l.includes('/downloads/d1')), 'the bytes route must never be fetched for an over-cap file');
  assert.ok(fetchLog.some((l) => l.includes('/downloads') && !l.includes('/downloads/')), 'the list must still be consulted for the size');
});

await check('H20: small download still works', async () => {
  const file = await getLiveDownload('s1', 'd2');
  assert.strictEqual(file.fileName, 'small.bin');
  assert.strictEqual(file.bytes.toString('utf-8'), 'hello-bytes');
});

await check('H20: a body that lies about its size is aborted incrementally over the cap', async () => {
  await assert.rejects(() => getLiveDownload('s1', 'd3'), /exceeds the 50 MB cap/);
});

await check('H20: small PDF still decodes', async () => {
  pdfHuge = false;
  const pdf = await livePagePdf('s1');
  assert.ok(pdf.bytes.toString('utf-8').startsWith('%PDF-1.4'));
});

await check('H20: oversize PDF is rejected from its base64 length, before decoding', async () => {
  pdfHuge = true;
  try {
    await assert.rejects(() => livePagePdf('s1'), /exceeds the 50 MB cap/);
  } finally {
    pdfHuge = false;
  }
});

// ---------------------------------------------------------------------------
// M48 — start viewport validation
// ---------------------------------------------------------------------------
await check('M48: absurd start viewport is rejected before any wake/probe', async () => {
  fetchLog.length = 0;
  await assert.rejects(
    () => startLiveSession('https://example.com', 'legacy', { width: 100000, height: 100 }),
    /Viewport must be 200–2000 px/,
  );
  assert.ok(!fetchLog.some((l) => l.includes('/health')), 'a rejected size must not wake the worker');
  await assert.rejects(
    () => startLiveSession('https://example.com', 'legacy', { width: 100, height: 100 }),
    /Viewport must be 200–2000 px/,
  );
  await assert.rejects(
    () => startLiveSession('https://example.com', 'legacy', { width: 800, height: -5 }),
    /Viewport must be 200–2000 px/,
  );
  await assert.rejects(
    () => startLiveSession('https://example.com', 'legacy', { width: 800 }),
    /Viewport must be 200–2000 px/,
    'a half-specified size is rejected, like the viewport route',
  );
});

await check('M48: a valid start viewport still opens a session', async () => {
  resetLiveSessionOwnersForTests();
  const session = await startLiveSession('https://example.com', 'legacy', { width: 800, height: 600 });
  assert.strictEqual(session.id, 'new-1');
  resetLiveSessionOwnersForTests();
  // Negative control: the existing viewport path still enforces the
  // same bounds (liveSetViewport, already covered by polish tests —
  // re-checked here so the two bounds cannot drift apart).
  await assert.rejects(() => liveSetViewport('s1', 100000, 100), /Viewport must be 200–2000 px/);
});

// ---------------------------------------------------------------------------
// M43 — action allowlist + per-verb payload shape
// ---------------------------------------------------------------------------
await check('M43: unknown verbs are rejected', () => {
  for (const verb of ['screenshot', 'eval', 'pause', 'resume', 'delete', '']) {
    const out = validateLiveAction(verb, {});
    assert.ok('error' in out, `${verb || '(empty)'} must be rejected`);
  }
});

await check('M43: per-verb payload shapes are validated and unknown fields stripped', () => {
  const bad: Array<[string, Record<string, unknown>, RegExp]> = [
    ['goto', {}, /goto requires url/],
    ['goto', { url: 42 }, /goto requires url/],
    ['hover', {}, /hover requires/],
    ['hover', { selector: '' }, /hover selector/],
    ['click', {}, /click requires selector/],
    ['type', { selector: '#a' }, /type requires text/],
    ['evaluate', { expression: '1+1' }, /Unknown live browser action/], // R2-P3-S08-M1: evaluate is internal-only, never route-facing
    ['pdf', {}, /Unknown live browser action/], // R2-P3-S08-M2: pdf goes through the wrapped GET /pdf route only
    ['viewport', { width: 100000, height: 100 }, /Viewport must be/],
    ['adblock', { enabled: 'yes' }, /adblock requires enabled/],
  ];
  for (const [verb, body, re] of bad) {
    const out = validateLiveAction(verb, body);
    assert.ok('error' in out && re.test(out.error), `${verb} ${JSON.stringify(body)} must fail (${String(re)})`);
  }
  const good = validateLiveAction('goto', { url: 'https://example.com', injected: 'x', sessionId: 's1' });
  assert.ok('payload' in good, 'goto with a url must validate');
  assert.deepStrictEqual(good.payload, { url: 'https://example.com' }, 'only the verb’s known fields reach the worker');
  const hover = validateLiveAction('hover', { x: 10, y: 20 });
  assert.ok('payload' in hover && hover.payload.x === 10 && hover.payload.y === 20);
  for (const verb of ['back', 'forward', 'reload']) {
    const out = validateLiveAction(verb, {});
    assert.ok('payload' in out, `${verb} takes no payload and must validate`);
  }
});

await check('M43 static: the /action route validates before forwarding', () => {
  const serverSrc = readSrc('server.ts');
  const routeAt = serverSrc.indexOf("app.post('/api/browser/live/action'");
  assert.ok(routeAt >= 0, 'the /action route must exist');
  const route = serverSrc.slice(routeAt, routeAt + 3000);
  assert.ok(route.includes('validateLiveAction(action, body)'), 'the route must call the validator');
  assert.ok(route.includes("status(400).json({ success: false, error: validated.error })"), 'a bad verb/payload must answer 400');
  assert.ok(!route.includes('const rest: Record<string, unknown>'), 'the old verbatim rest-forwarding must be gone');
});

// ---------------------------------------------------------------------------
// L49 — worker error text must not reach the client
// ---------------------------------------------------------------------------
await check('L49: worker HTTP errors map to the fixed fallback; plain errors keep their message', () => {
  const workerErr = Object.assign(new Error('Browser worker HTTP 502: {"error":"secret-marker-xyz"}'), { status: 502 });
  assert.strictEqual(isWorkerHttpError(workerErr), true);
  assert.strictEqual(clientSafeErrorMessage(workerErr, 'Live browser action failed'), 'Live browser action failed');
  assert.ok(!clientSafeErrorMessage(workerErr, 'Live browser action failed').includes('secret-marker-xyz'));
  assert.strictEqual(isWorkerHttpError(new Error('plain failure')), false);
  assert.strictEqual(clientSafeErrorMessage(new Error('plain failure'), 'fallback'), 'plain failure');
  assert.strictEqual(isWorkerHttpError(Object.assign(new Error('Browser worker HTTP 404: x'), { status: 'nope' })), false, 'a status that is not a number is not a worker HTTP error');
});

await check('L49 static: server errMsg uses the sanitizer, workerFetch logs detail server-side', () => {
  const serverSrc = readSrc('server.ts');
  assert.ok(serverSrc.includes('clientSafeErrorMessage(err, fallback)'), 'errMsg must map through the sanitizer');
  const workerSrc = readSrc('server/agent/browserWorker.ts');
  // Pass1 A07-M12: status+path logged server-side, worker BODY never
  // logged or thrown (it can echo cookie/key material).
  assert.ok(workerSrc.includes('console.warn(`Browser worker HTTP ${String(res.status)} on ${path}`)'), 'worker failures must be logged server-side (status+path only)');
});

// ---------------------------------------------------------------------------
// L46 — one SSE stream + one WS proxy per (pairing, session)
// ---------------------------------------------------------------------------
await check('L46: stream slots are one per (pairing, session, kind)', () => {
  assert.strictEqual(activeLiveStreamSlotCount(), 0);
  assert.strictEqual(acquireLiveStreamSlot('pair-a', 's1', 'sse'), true);
  assert.strictEqual(acquireLiveStreamSlot('pair-a', 's1', 'sse'), false, 'a second SSE stream for the same tab is refused');
  assert.strictEqual(acquireLiveStreamSlot('pair-a', 's1', 'ws'), true, 'the WS proxy is a separate kind');
  assert.strictEqual(acquireLiveStreamSlot('pair-a', 's2', 'sse'), true, 'another session is fine');
  assert.strictEqual(acquireLiveStreamSlot('pair-b', 's1', 'sse'), true, 'another pairing is fine');
  releaseLiveStreamSlot('pair-a', 's1', 'sse');
  assert.strictEqual(acquireLiveStreamSlot('pair-a', 's1', 'sse'), true, 'releasing frees the slot');
  releaseLiveStreamSlot('pair-a', 's1', 'sse');
  releaseLiveStreamSlot('pair-a', 's1', 'ws');
  releaseLiveStreamSlot('pair-a', 's2', 'sse');
  releaseLiveStreamSlot('pair-b', 's1', 'sse');
  assert.strictEqual(activeLiveStreamSlotCount(), 0);
});

await check('L46 static: SSE route and WS proxy enforce the cap', () => {
  const serverSrc = readSrc('server.ts');
  const streamAt = serverSrc.indexOf("app.get('/api/browser/live/stream'");
  const streamRoute = serverSrc.slice(streamAt, streamAt + 2500);
  assert.ok(streamRoute.includes("acquireLiveStreamSlot(streamOwner, sessionId, 'sse')"), 'the SSE route must take a slot');
  assert.ok(streamRoute.includes('status(429)'), 'a second SSE stream must answer 429');
  assert.ok(streamRoute.includes("releaseLiveStreamSlot(streamOwner, sessionId, 'sse')"), 'the slot must be released on close');
  const proxySrc = readSrc('server/agent/liveScreencastProxy.ts');
  assert.ok(proxySrc.includes("acquireLiveStreamSlot(ownerKey, sessionId, 'ws')"), 'the WS proxy must take a slot');
  assert.ok(proxySrc.includes("releaseLiveStreamSlot(ownerKey, sessionId, 'ws')"), 'the WS slot must be released on close');
  assert.ok(proxySrc.includes('429'), 'an extra WS socket must be refused with 429');
});

// ---------------------------------------------------------------------------
// L45 — accepted risk (recorded, not fixed)
// ---------------------------------------------------------------------------
await check('L45 carried: ?key= is documented as accepted risk; the URL format is unchanged', () => {
  const proxySrc = readSrc('server/agent/liveScreencastProxy.ts');
  assert.ok(proxySrc.includes('ACCEPTED RISK'), 'the ?key= query param must be recorded as accepted risk');
  assert.ok(proxySrc.includes('?key=${encodeURIComponent(apiKey)}'), 'the worker WS URL keeps the ?key= param (the worker only accepts it)');
});

// ---------------------------------------------------------------------------
// M46 — FIXED by the SEC-H1 close (full-code audit, Phase 2). The old
// strict-legacy fallback (`if (!rec) return ownerKey === 'legacy'`) was
// the carried revocation hole (R4 S01 F6): a revoked browser dropping
// its pairing cookie passed as 'legacy' and reached unrecorded live
// sessions. The close requires a pairing id on every path, and
// canAccessLiveSession now uses ownerMatches — an owner pairing claims
// the legacy slot (R3 S01 C-1), so the owner keeps reaching their
// pre-tracking sessions while a non-owner pairing cannot. The deferred
// condition (Bearer client presents x-nexus-pairing, R4 S01 F8) is met
// by the close itself.
// ---------------------------------------------------------------------------
await check('M46 fixed: canAccessLiveSession uses ownerMatches, not a strict legacy fallback', () => {
  const workerSrc = readSrc('server/agent/browserWorker.ts');
  assert.ok(!workerSrc.includes("if (!rec) return ownerKey === 'legacy'"), 'the strict legacy fallback must be gone');
  assert.ok(workerSrc.includes('ownerMatches(LEGACY_OWNER, ownerKey)'), 'unrecorded sessions must use ownerMatches (owner claims legacy)');
  assert.ok(workerSrc.includes('ownerMatches(rec.owner, ownerKey)'), 'recorded sessions must use ownerMatches');
});

// ---------------------------------------------------------------------------
// M47 — translate: keep translated chunks, overall timeout (server)
// ---------------------------------------------------------------------------
await check('M47: a failed later chunk keeps the translated ones (failedChunks counted)', async () => {
  llmMode = 'fail-after-first';
  llmCalls = 0;
  try {
    const text = `${'First passage. '.repeat(200)}${'Second passage. '.repeat(200)}`;
    assert.ok(text.length > 6000, 'the test text must split into at least two chunks');
    const out = await translateText(text, 'bn');
    assert.ok(out.translatedText.includes('অনুবাদিত অংশ।'), 'the translated first chunk must survive');
    assert.ok(out.failedChunks >= 1, 'the failed chunk must be counted');
    assert.ok(out.skippedEmptyChunks === 0, 'nothing was skipped as empty');
  } finally {
    llmMode = 'ok';
    llmCalls = 0;
  }
});

await check('M47: the overall deadline bounds a multi-chunk run (later chunks fail by deadline, earlier ones survive)', async () => {
  llmMode = 'slow';
  llmCalls = 0;
  const text = `${'Passage one. '.repeat(250)}${'Passage two. '.repeat(250)}${'Passage three. '.repeat(250)}${'Passage four. '.repeat(250)}`;
  const startedAt = Date.now();
  try {
    const out = await translateText(text, 'bn', { overallTimeoutMs: 1000 });
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 8000, `the run must be bounded by the deadline, took ${String(elapsed)}ms`);
    assert.ok(out.translatedText.length > 0, 'the chunks translated before the deadline must survive');
    assert.ok(out.failedChunks >= 1, 'chunks past the deadline must be counted as failed');
  } finally {
    llmMode = 'ok';
    llmCalls = 0;
  }
});

await check('M47: the default overall timeout is ~90 s', () => {
  assert.strictEqual(MAX_TRANSLATE_OVERALL_TIMEOUT_MS, 90_000);
});

await check('M47 static: the panel tags translate requests and disables the language select while busy', () => {
  const panelSrc = readSrc('src/components/LiveBrowserPanel.tsx');
  assert.ok(panelSrc.includes('translateReqIdRef'), 'the panel must tag translate requests with an incrementing id');
  assert.ok(panelSrc.includes('if (myId !== translateReqIdRef.current) return;'), 'superseded responses must be ignored');
  assert.ok(panelSrc.includes('disabled={translateBusy}'), 'the language select must be disabled while translateBusy');
});

// ---------------------------------------------------------------------------
// M44 / M45 / L47 / L48 — panel statics
// ---------------------------------------------------------------------------
await check('M44 static: navigation handlers are locked while the agent drives', () => {
  const panelSrc = readSrc('src/components/LiveBrowserPanel.tsx');
  for (const fn of ['handleGo', 'handleTabAction', 'handleNewTab', 'handleCloseTab']) {
    const at = panelSrc.indexOf(`const ${fn} = `);
    assert.ok(at >= 0, `${fn} must exist`);
    const body = panelSrc.slice(at, at + 900);
    assert.ok(body.includes('userInputLocked'), `${fn} must check userInputLocked`);
  }
  assert.ok(panelSrc.includes('disabled={starting || userInputLocked || !urlInput.trim()}'), 'the Go button must be disabled while locked');
  assert.ok(panelSrc.includes('disabled={starting || userInputLocked || tabs.length >= MAX_LIVE_TABS}'), 'the new-tab button must be disabled while locked');
  assert.ok(panelSrc.includes('disabled={navBusy || userInputLocked || !activeTab.canGoBack}'), 'mini back must be disabled while locked');
  assert.ok(panelSrc.includes('disabled={navBusy || userInputLocked || !activeTab.canGoForward}'), 'mini forward must be disabled while locked');
  // Restore never goes through the locked handlers.
  const restoreAt = panelSrc.indexOf('const handleRestoreTab = ');
  const restoreBody = panelSrc.slice(restoreAt, restoreAt + 600);
  assert.ok(!restoreBody.includes('userInputLocked'), 'Restore must stay exempt from the lock');
});

await check('M45 static: view mode shows a compact floating prompt for permissions/popups', () => {
  const panelSrc = readSrc('src/components/LiveBrowserPanel.tsx');
  assert.ok(panelSrc.includes('const viewModePrompt = isViewMode'), 'a view-mode prompt must be defined');
  assert.ok(panelSrc.includes('{viewModePrompt}'), 'the view-mode prompt must be rendered');
  const at = panelSrc.indexOf('const viewModePrompt = ');
  const body = panelSrc.slice(at, at + 3500);
  assert.ok(body.includes('Allow') && body.includes('Deny'), 'the prompt must offer Allow/Deny for permissions');
  assert.ok(body.includes('Open'), 'the prompt must offer Open for popups');
});

await check('L47 static: repeated input failures show one transient notice', () => {
  const panelSrc = readSrc('src/components/LiveBrowserPanel.tsx');
  assert.ok(panelSrc.includes('noteInputFailure'), 'sendInput/hover must count failures');
  assert.ok(panelSrc.includes('Live browser input failed — take over to drive, or retry.'), 'the notice text must exist');
  assert.ok(panelSrc.includes('inputFailCountRef.current >= 3'), 'the notice must fire after repeated failures, not one');
});

await check('L48 static: handleCloseTab reads the live tab list, not the stale prop', () => {
  const panelSrc = readSrc('src/components/LiveBrowserPanel.tsx');
  const at = panelSrc.indexOf('const handleCloseTab = ');
  // Pass3 C07-L6 lengthened the close handler (gone-only removal);
  // slice to the next handler instead of a fixed window.
  const body = panelSrc.slice(at, panelSrc.indexOf('const handleType = ', at));
  assert.ok(body.includes('tabsRef.current'), 'the next active tab must come from tabsRef');
  assert.ok(body.includes('activeTabIdRef.current'), 'the active-tab check must use the live ref');
  assert.ok(!body.includes('const remaining = tabs.filter'), 'the stale-prop computation must be gone');
});

// ---------------------------------------------------------------------------
// M71 / M72 — share URL
// ---------------------------------------------------------------------------
await check('M71: non-http(s) preview URLs are not shareable', () => {
  const origin = 'https://site.example';
  for (const bad of [
    'blob:https://site.example/uuid-1',
    'data:text/html,<h1>x</h1>',
    'javascript:alert(1)',
    'ftp://files.example/x.html',
  ]) {
    assert.strictEqual(buildPreviewShareUrl(origin, bad, 'sess-1'), null, `${bad} must return null`);
  }
  assert.ok(buildPreviewShareUrl(origin, 'https://deployed.example/site/', 'sess-1')?.startsWith('https://deployed.example/'), 'a real deployed URL still shares');
});

await check('M72: /projects/ share URLs lose the ?t= cache-buster; other URLs keep their query', () => {
  const origin = 'https://site.example';
  assert.strictEqual(
    buildPreviewShareUrl(origin, '/projects/sess-1/index.html?t=1764690000000', 'sess-1'),
    'https://site.example/projects/sess-1/index.html',
  );
  assert.strictEqual(
    buildPreviewShareUrl(origin, 'https://site.example/projects/sess-1/index.html?t=1764690000000', 'sess-1'),
    'https://site.example/projects/sess-1/index.html',
  );
  assert.strictEqual(
    buildPreviewShareUrl(origin, 'https://deployed.example/site/?v=3', 'sess-1'),
    'https://deployed.example/site/?v=3',
    'a non-/projects/ URL keeps its query',
  );
});

// ---------------------------------------------------------------------------
// H31 — committed fallback preview page's PWA is real now
// ---------------------------------------------------------------------------
await check('H31: the empty manifest + empty SW are gone; the page links the real manifest', () => {
  assert.ok(!existsSync(path.join(repoRoot, 'projects', 'manifest.webmanifest')), 'the empty manifest.webmanifest must be deleted');
  assert.ok(!existsSync(path.join(repoRoot, 'projects', 'sw.js')) || readFileSync(path.join(repoRoot, 'projects', 'sw.js'), 'utf-8').length > 500, 'projects/sw.js must be a real worker, not the 0-byte file');
  const indexHtml = readSrc('projects/index.html');
  assert.ok(indexHtml.includes('<link rel="manifest" href="manifest.json" />'), 'the fallback page must link manifest.json');
  assert.ok(!indexHtml.includes('manifest.webmanifest'), 'no reference to the deleted empty manifest may remain');
  const sw = readFileSync(path.join(repoRoot, 'projects', 'sw.js'), 'utf-8');
  assert.ok(sw.includes('caches.open(CACHE_NAME)') && sw.includes("caches.match('./index.html')"), 'the fallback SW must precache + serve the page offline');
  const manifest = JSON.parse(readFileSync(path.join(repoRoot, 'projects', 'manifest.json'), 'utf-8')) as Record<string, unknown>;
  assert.strictEqual(manifest.theme_color, '#090d16', 'manifest theme_color must match the page (#090d16)');
  const icons = manifest.icons as Array<Record<string, string>>;
  assert.strictEqual(icons.find((i) => i.type === 'image/svg+xml')?.sizes, 'any', 'the SVG icon entry must use sizes "any" (L80)');
});

// ---------------------------------------------------------------------------
// H32 — checkpoint restore writes back to disk (static: the write + the
// toast ordering; the live round-trip needs a browser + IndexedDB)
// ---------------------------------------------------------------------------
await check('H32 static: restore writes the HTML to disk before the toast', () => {
  const appSrc = readSrc('src/App.tsx');
  const at = appSrc.indexOf('const handleRestoreCheckpoint = ');
  assert.ok(at >= 0, 'handleRestoreCheckpoint must exist');
  const body = appSrc.slice(at, at + 7000); // P3-M2 guards precede the write
  assert.ok(body.includes("fetch('/api/tools/file-write'"), 'restore must POST to /api/tools/file-write');
  // Pass3 F1/F7a pin update: restore writes the stem-rooted session
  // index (projectDirStem(cp.id)); safe ids are their own stem.
  assert.ok(body.includes('filePath: `projects/${projectDirStem(cp.id)}/index.html`'), 'restore must write the session index');
  assert.ok(body.includes('content: cp.currentSessionHtml'), 'restore must write the restored HTML');
  // R1 M5: the falsy guard is the correct code (it covers null) — the
  // old literal 'cp.currentSessionHtml === null' was test drift.
  assert.ok(body.includes('!cp.currentSessionHtml'), 'a null/empty HTML must write nothing');
  assert.ok(body.includes('written: false'), 'the caller must learn when nothing was written');
  const viewSrc = readSrc('src/components/GoogleAIStudioCoderView.tsx');
  const restoreAt = viewSrc.indexOf('const handleRestoreHistoryEntry = ');
  const restoreBody = viewSrc.slice(restoreAt, restoreAt + 1200);
  assert.ok(restoreBody.includes('await onRestoreCheckpoint'), 'the toast must wait for the disk write');
  // Pass3 pin update: the busy guard toasts BEFORE the write on
  // purpose (refusing the restore); the write-result toast is the
  // one that must wait for the disk write.
  assert.ok(restoreBody.indexOf('await onRestoreCheckpoint') < restoreBody.indexOf('setCheckpointToast(historyRestoreToast'), 'the toast must come after the write');
  assert.ok(restoreBody.includes('historyRestoreToast'), 'the toast must come from the write-aware helper');
  assert.ok(viewSrc.includes('ডিস্কে লেখা যায়নি'), 'a failed write must say so in the toast');
  // R2 H1 (R1 M5 regression): the break was in the App.tsx PROP
  // WIRING, not the CoderView handlers — the voice fix wrapped the
  // callback as `(cp) => { void handleRestoreCheckpoint(cp); }`,
  // which returns undefined, so `await onRestoreCheckpoint(cp)` in
  // CoderView resolved immediately with res === undefined and every
  // restore toasted failure. The prop must be passed through
  // unwrapped so the { written, reason } promise reaches the await.
  assert.ok(/onRestoreCheckpoint=\{handleRestoreCheckpoint\}/.test(appSrc), 'App must pass handleRestoreCheckpoint through unwrapped');
  assert.ok(!appSrc.includes('void handleRestoreCheckpoint'), 'App must not void-wrap the restore callback');
});

// ---------------------------------------------------------------------------
// M70 / L80 / L83 / L84 — deployer SW + manifest
// ---------------------------------------------------------------------------
await check('M70: an asset change rewrites sw.js with a new content-hashed cache name', async () => {
  const session = 'a20-m70';
  const dir = path.join(TMP_DIR, 'projects', session);
  const indexHtml = '<!DOCTYPE html><html><head><title>Shop</title></head><body><h1>Shop</h1><script src="shop.js"></script></body></html>';
  const first = await deployHtmlFile(indexHtml, session, 'index.html');
  assert.ok(first.success, 'the index deploy must succeed');
  const sw1 = readFileSync(path.join(dir, 'sw.js'), 'utf-8');
  const hash1 = /CACHE_NAME = 'nexus-pwa-(?:[A-Za-z0-9_-]+-)?([0-9a-f]+)'/.exec(sw1)?.[1];
  assert.ok(hash1, 'the SW cache name must be a content hash');
  assert.ok(!sw1.includes('Date.now()'), 'the cache name must not be time-based');
  // Asset-only change: a new shared asset appears, sub-page deploys.
  writeFileSync(path.join(dir, 'shop.js'), 'console.log("v1");', 'utf-8');
  const second = await deployHtmlFile(indexHtml.replace('Shop</h1>', 'Shop v2</h1>'), session, 'shop.html');
  assert.ok(second.success, 'the sub-page deploy must succeed');
  const sw2 = readFileSync(path.join(dir, 'sw.js'), 'utf-8');
  const hash2 = /CACHE_NAME = 'nexus-pwa-(?:[A-Za-z0-9_-]+-)?([0-9a-f]+)'/.exec(sw2)?.[1];
  assert.ok(hash2 && hash2 !== hash1, 'adding a shared asset must change the cache name');
  // Same asset edited in place (size changes): another deploy must
  // change the hash again — the old SW would have served it stale.
  writeFileSync(path.join(dir, 'shop.js'), 'console.log("v2 — much longer script body");', 'utf-8');
  await deployHtmlFile(indexHtml, session, 'index.html');
  const sw3 = readFileSync(path.join(dir, 'sw.js'), 'utf-8');
  const hash3 = /CACHE_NAME = 'nexus-pwa-(?:[A-Za-z0-9_-]+-)?([0-9a-f]+)'/.exec(sw3)?.[1];
  assert.ok(hash3 && hash3 !== hash2, 'editing a shared asset must change the cache name');
  assert.ok(sw3.includes("event.request.destination === 'script'"), 'JS/CSS must be stale-while-revalidate');
});

await check('L83: a page merely mentioning serviceWorker.register still gets the SW injected', async () => {
  const session = 'a20-l83';
  const html = '<!DOCTYPE html><html><head><title>Docs</title></head><body><pre>navigator.serviceWorker.register("./sw.js")</pre><p>A tutorial about serviceWorker.register</p></body></html>';
  const res = await deployHtmlFile(html, session, 'index.html');
  assert.ok(res.success && res.html, 'the deploy must succeed');
  assert.ok(res.html.includes('PWA Service Worker Registration & Install Prompt'), 'the SW registration must be injected despite the mention');
  // Negative control: a page that already carries the injected marker
  // must not get the registration twice.
  const again = await deployHtmlFile(res.html, session, 'index.html');
  assert.ok(again.success && again.html, 'the re-deploy must succeed');
  assert.strictEqual(
    again.html.split('PWA Service Worker Registration & Install Prompt').length - 1,
    1,
    'the marker must appear exactly once',
  );
});

await check('L84: precache covers ALL pages (no 20-page cap)', async () => {
  const session = 'a20-l84';
  const page = (n: number): string => `<!DOCTYPE html><html><head><title>P${String(n)}</title></head><body><h1>Page ${String(n)}</h1></body></html>`;
  await deployHtmlFile(page(0), session, 'index.html');
  for (let i = 1; i <= 25; i++) {
    const res = await deployHtmlFile(page(i), session, `p${String(i).padStart(2, '0')}.html`);
    assert.ok(res.success, `page ${String(i)} must deploy`);
  }
  const sw = readFileSync(path.join(TMP_DIR, 'projects', session, 'sw.js'), 'utf-8');
  const urls = extractPrecacheUrls(sw);
  assert.ok(urls, 'the SW must carry a precache list');
  assert.ok(urls.length >= 27, `all 26 pages + ./ + manifest must be precached, got ${String(urls.length)}`);
  assert.ok(!readSrc('server/agent/websiteDeployer.ts').includes('.slice(0, 20)'), 'the 20-page slice must be gone from the deployer');
});

await check('L80 static: the deployer manifest SVG entry uses sizes "any"', () => {
  const deployerSrc = readSrc('server/agent/websiteDeployer.ts');
  assert.ok(!deployerSrc.includes("sizes: '192x192 512x512'"), 'no bitmap sizes may remain on the SVG entry');
  assert.ok(deployerSrc.includes("sizes: 'any'"), 'the SVG entry must use sizes "any"');
});

// ---------------------------------------------------------------------------
// L81 / L82 / L85 / L86
// ---------------------------------------------------------------------------
await check('L81: two checkpoints in the same millisecond get different keys', () => {
  const k1 = checkpointHistoryKey('sess-1', 1764690000000);
  const k2 = checkpointHistoryKey('sess-1', 1764690000000);
  const k3 = checkpointHistoryKey('sess-1', 1764690000000);
  assert.notStrictEqual(k1, k2);
  assert.notStrictEqual(k2, k3);
  assert.ok(k1 < k2 && k2 < k3, 'keys must stay time-ordered');
  assert.notStrictEqual(
    checkpointHistoryKey('sess-2', 1764690000000),
    checkpointHistoryKey('sess-1', 1764690000000),
    'different sessions still get different keys',
  );
});

await check('L82/L85 static: QR failure has its own message; PWA Ready needs a project', () => {
  const viewSrc = readSrc('src/components/GoogleAIStudioCoderView.tsx');
  assert.ok(viewSrc.includes('shareQrError'), 'a shareQrError state must exist');
  assert.ok(viewSrc.includes('QR তৈরি হয়নি — লিংক কপি করুন'), 'a failed QR must say so instead of "generating…" forever');
  const badgeAt = viewSrc.indexOf('PWA Ready');
  const badgeBefore = viewSrc.slice(Math.max(0, badgeAt - 400), badgeAt);
  assert.ok(badgeBefore.includes('!noProjectYet'), 'the PWA Ready badge must render only when !noProjectYet');
});

await check('L86 static: history prune resolves on transaction.oncomplete', () => {
  const dbSrc = readSrc('src/lib/db.ts');
  const at = dbSrc.indexOf('export async function saveCheckpointHistoryEntry');
  const body = dbSrc.slice(at, at + 2200);
  assert.ok(body.includes('transaction.oncomplete'), 'the save must resolve on transaction.oncomplete');
  assert.ok(body.includes('transaction.onerror'), 'the save must reject on transaction.onerror');
  assert.ok(!/allRequest\.onsuccess = \(\) => \{[^}]*resolve\(\)/.test(body), 'the save must not resolve inside allRequest.onsuccess');
});

// ---------------------------------------------------------------------------
// M73 — verified present in the production build (not a bug)
// ---------------------------------------------------------------------------
await check('M73: the production build emits a navigation fallback (verified, no fix needed)', () => {
  const swPath = path.join(repoRoot, 'dist', 'sw.js');
  if (!existsSync(swPath)) {
    // L2: the skip is honest ONLY when the build never ran (no
    // dist/ at all). If dist/index.html exists, the build DID run
    // and a missing sw.js is a real defect — failing, not skipping.
    assert.ok(!existsSync(path.join(repoRoot, 'dist', 'index.html')), 'dist/index.html exists but dist/sw.js does not — the build ran without emitting a service worker, which is a real failure, not a skip');
    skip('M73: dist/sw.js not built in this checkout — run npm run build to verify');
    return;
  }
  const sw = readFileSync(swPath, 'utf-8');
  assert.ok(sw.includes('NavigationRoute'), 'dist/sw.js must register a NavigationRoute');
  assert.ok(sw.includes('createHandlerBoundToURL("index.html")'), 'the navigation fallback must serve index.html');
  assert.ok(sw.includes('/^\\/projects\\//'), 'the denylist must still exclude /projects/');
});

// ---------------------------------------------------------------------------
rmSync(TMP_DIR, { recursive: true, force: true });
if (failures.length > 0) {
  console.error(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`FAIL ${f}`);
  process.exit(1);
}
console.log(`${String(checks)}/${String(checks)} checks passed`);
if (skipped.length > 0) {
  console.log(`${String(skipped.length)} skipped (not verified in this run — see SKIP lines above):`);
  for (const note of skipped) console.log(`  - ${note}`);
}
