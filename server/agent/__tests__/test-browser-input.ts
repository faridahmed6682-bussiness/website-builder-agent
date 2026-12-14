// Browser-parity Phase 3 — input parity: hover / find / copy-text tools,
// find + copy + upload + download helpers, panel wiring, matrix count.
//
// Run: npx tsx server/agent/__tests__/test-browser-input.ts
// Exit 0 on pass, non-zero on failure.
//
// No live worker needed: global fetch is stubbed for the worker's
// /api/live/:id/action (evaluate + hover), /upload, /downloads and
// /downloads/:id endpoints.
//
// Cases:
//   buildFindExpression — the query is embedded only via JSON.stringify
//     (a quote/backslash in the query cannot break out of the string);
//     the expression caps matches at 500 and scrolls the match into view.
//   liveFindText — posts an evaluate, returns count/index/found; empty
//     or >200-char query throws before any fetch.
//   liveClearFind — posts the removeAllRanges evaluate, returns true.
//   livePageText — returns the page's visible text; text past 8000 chars
//     is truncated (truncated:true, length 8000).
//   uploadLiveFile — posts base64 to /upload, returns fileName/size/
//     selector; empty or >500 KB base64 throws before any fetch.
//   listLiveDownloads — maps the worker list, drops entries with no id.
//   getLiveDownload — list first (for the file name), then the bytes;
//     an unknown id throws 404.
//   Tool definitions + CORE_TOOL_NAMES — browser_hover / browser_find /
//     browser_copy_text exist, each with a `tab` param; CORE is 100.
//   executeNexusTool hover/find/copy_text — hover by x/y and by selector;
//     find reports "match 2 of 3" and a miss is a plain success; copy
//     returns the page text; missing x/y/selector is a clear error.
//   Static — BROWSER_DRIVE_TOOLS includes the three tools; server.ts has
//     the /find, /find-clear, /text, /upload, /downloads routes; the
//     panel has the find bar, shortcuts, upload picker, downloads list;
//     the matrix names the three tools and says 102 core tools.

import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

// Fake keys (obviously not real) — env is read at import time by the
// model-chain modules, so set it before the imports below.
process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYONE';
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;
delete process.env.GEMINI_API_KEY;
process.env.FREE_LLM_API_ROUTING = 'off';
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;
process.env.BROWSER_WORKER_URL = 'http://127.0.0.1:1';
process.env.BROWSER_WORKER_KEY = 'fake-worker-key-for-tests-only';

const {
  buildFindExpression,
  liveFindText,
  liveClearFind,
  livePageText,
  uploadLiveFile,
  listLiveDownloads,
  getLiveDownload,
  validateLiveInput,
  liveInput,
  MAX_LIVE_UPLOAD_BYTES,
} = await import('../browserWorker.ts');
const { nexusTools, executeNexusTool } = await import('../nexusTools.ts');
const { CORE_TOOL_NAMES } = await import('../geminiService.ts');
const { getNexusSystemInstruction } = await import('../websiteDeployer.ts');

// ---------------------------------------------------------------------------
// Fetch stub (worker /api/live/:id/action + /upload + /downloads)
// ---------------------------------------------------------------------------
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

// R1 M5: the last event body posted to the worker's /input endpoint.
let lastInputBody: Record<string, unknown> | null = null;

globalThis.fetch = (input: unknown, init?: { body?: unknown; method?: string }): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method || 'GET').toUpperCase();
  const actionMatch = url.match(/\/api\/live\/([^/]+)\/action$/);
  const inputMatch = url.match(/\/api\/live\/([^/]+)\/input$/);
  const uploadMatch = url.match(/\/api\/live\/([^/]+)\/upload$/);
  const downloadsMatch = url.match(/\/api\/live\/([^/]+)\/downloads$/);
  const downloadOneMatch = url.match(/\/api\/live\/([^/]+)\/downloads\/([^/]+)$/);
  let parsed: Record<string, unknown> = {};
  try {
    const bodyText = typeof init?.body === 'string' ? init.body : '{}';
    parsed = JSON.parse(bodyText) as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  if (actionMatch && method === 'POST') {
    const action = typeof parsed.action === 'string' ? parsed.action : '';
    if (action === 'hover') {
      return Promise.resolve(jsonResponse({ ok: true, sessionId: decodeURIComponent(actionMatch[1]), url: 'https://a.example/page' }));
    }
    if (action === 'evaluate') {
      const expression = typeof parsed.expression === 'string' ? parsed.expression : '';
      if (expression.includes('scrollIntoView')) {
        // Find: a miss for the 'zzz-no-match' query, 3 matches otherwise.
        if (expression.includes('"zzz-no-match"')) {
          return Promise.resolve(jsonResponse({ ok: true, result: { count: 0, index: -1, found: false } }));
        }
        return Promise.resolve(jsonResponse({ ok: true, result: { count: 3, index: 1, found: true } }));
      }
      if (expression.includes('removeAllRanges')) {
        return Promise.resolve(jsonResponse({ ok: true, result: true }));
      }
      if (expression.includes('createTreeWalker') || expression.includes('innerText')) {
        const sessionId = decodeURIComponent(actionMatch[1]);
        const text = sessionId === 'long' ? 'x'.repeat(9000) : 'hello world';
        return Promise.resolve(jsonResponse({ ok: true, result: text }));
      }
      return Promise.resolve(jsonResponse({ ok: true, result: null }));
    }
    return Promise.resolve(jsonResponse({ ok: false, error: `unknown action: ${action}` }, 500));
  }
  if (inputMatch && method === 'POST') {
    lastInputBody = parsed;
    return Promise.resolve(jsonResponse({ ok: true }));
  }
  if (uploadMatch && method === 'POST') {
    return Promise.resolve(jsonResponse({
      ok: true,
      fileName: typeof parsed.fileName === 'string' ? parsed.fileName : 'file',
      size: 6,
      selector: 'input[type=file]',
    }));
  }
  if (downloadsMatch && method === 'GET') {
    return Promise.resolve(jsonResponse({
      ok: true,
      downloads: [
        { id: 'd1', fileName: 'report.pdf', size: 1234, mimeType: 'application/pdf', savedAt: '2026-12-02T00:00:00Z' },
        { fileName: 'no-id.txt', size: 1 },
      ],
    }));
  }
  if (downloadOneMatch && method === 'GET') {
    return Promise.resolve(new Response('BYTES', { status: 200 }));
  }
  return Promise.resolve(new Response('not found (test stub)', { status: 404 }));
};

// ---------------------------------------------------------------------------
// buildFindExpression
// ---------------------------------------------------------------------------
await check('buildFindExpression: query embedded only via JSON.stringify', () => {
  const query = 'a"b\\c';
  const expr = buildFindExpression(query, 0);
  assert.ok(expr.includes(JSON.stringify(query)), 'the expression must embed the query JSON-escaped');
  assert.ok(!expr.includes('"a"b"'), 'a raw quote in the query must not appear unescaped');
  assert.ok(expr.includes('ranges.length < 500'), 'matches must be capped at 500');
  assert.ok(expr.includes('scrollIntoView'), 'the selected match must scroll into view');
  assert.ok(expr.includes('getSelection'), 'the selected match must be highlighted');
});

await check('buildFindExpression: index is truncated into the expression', () => {
  const expr = buildFindExpression('hello', 2.9);
  assert.ok(expr.includes('const target = 2;'), 'a fractional index must be truncated');
});

// ---------------------------------------------------------------------------
// liveFindText / liveClearFind
// ---------------------------------------------------------------------------
await check('liveFindText: returns count/index/found from the evaluate', async () => {
  const found = await liveFindText('s1', 'hello', 1);
  assert.deepStrictEqual(found, { count: 3, index: 1, found: true });
});

await check('liveFindText: a miss returns count 0, found false (not an error)', async () => {
  const found = await liveFindText('s1', 'zzz-no-match', 0);
  assert.deepStrictEqual(found, { count: 0, index: -1, found: false });
});

await check('liveFindText: empty query throws before any fetch', async () => {
  let caught: unknown = null;
  try {
    await liveFindText('s1', '   ', 0);
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error && /needs a query/.test(caught.message), 'an empty query must throw');
});

await check('liveFindText: >200-char query throws before any fetch', async () => {
  let caught: unknown = null;
  try {
    await liveFindText('s1', 'x'.repeat(201), 0);
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error && /too long/.test(caught.message), 'an over-long query must throw');
});

await check('liveClearFind: posts the removeAllRanges evaluate, returns true', async () => {
  assert.strictEqual(await liveClearFind('s1'), true);
});

// ---------------------------------------------------------------------------
// livePageText
// ---------------------------------------------------------------------------
await check('livePageText: returns the page text untruncated', async () => {
  const page = await livePageText('s1');
  assert.strictEqual(page.text, 'hello world');
  assert.strictEqual(page.length, 11);
  assert.strictEqual(page.truncated, false);
});

await check('livePageText: text past 8000 chars is truncated', async () => {
  const page = await livePageText('long');
  assert.strictEqual(page.length, 8000);
  assert.strictEqual(page.truncated, true);
  assert.strictEqual(page.text, 'x'.repeat(8000));
});

// ---------------------------------------------------------------------------
// uploadLiveFile / downloads
// ---------------------------------------------------------------------------
await check('uploadLiveFile: posts base64, returns fileName/size/selector', async () => {
  const base64 = Buffer.from('hello!').toString('base64');
  const result = await uploadLiveFile('s1', { fileName: 'a.txt', base64 });
  assert.strictEqual(result.fileName, 'a.txt');
  assert.strictEqual(result.size, 6);
  assert.strictEqual(result.selector, 'input[type=file]');
});

await check('uploadLiveFile: empty base64 throws before any fetch', async () => {
  let caught: unknown = null;
  try {
    await uploadLiveFile('s1', { fileName: 'a.txt', base64: '' });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error && /needs base64/.test(caught.message), 'empty base64 must throw');
});

await check('uploadLiveFile: >500 KB base64 throws before any fetch', async () => {
  const big = Buffer.alloc(MAX_LIVE_UPLOAD_BYTES + 1).toString('base64');
  let caught: unknown = null;
  try {
    await uploadLiveFile('s1', { fileName: 'big.bin', base64: big });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error && /too large/.test(caught.message), 'an oversize file must throw');
});

await check('listLiveDownloads: maps the worker list, drops entries with no id', async () => {
  const list = await listLiveDownloads('s1');
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].id, 'd1');
  assert.strictEqual(list[0].fileName, 'report.pdf');
  assert.strictEqual(list[0].size, 1234);
  assert.strictEqual(list[0].mimeType, 'application/pdf');
});

await check('getLiveDownload: list first for the name, then the bytes', async () => {
  const file = await getLiveDownload('s1', 'd1');
  assert.strictEqual(file.fileName, 'report.pdf');
  assert.strictEqual(file.mimeType, 'application/pdf');
  assert.strictEqual(file.bytes.toString(), 'BYTES');
});

await check('getLiveDownload: unknown id throws 404', async () => {
  let caught: unknown = null;
  try {
    await getLiveDownload('s1', 'nope');
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'an unknown download id must throw');
  assert.strictEqual((caught as { status?: number }).status, 404, 'the error must carry status 404');
  assert.ok(caught instanceof Error && /Download not found/.test(caught.message), `the error must name the missing download, got: ${caught instanceof Error ? caught.message : 'unknown error'}`);
});

// ---------------------------------------------------------------------------
// R1 M5 — liveInput allowlist (same pattern as validateLiveAction)
// ---------------------------------------------------------------------------
await check('validateLiveInput: each known type normalises to the worker shape', () => {
  const click = validateLiveInput({ type: 'click', x: 10, y: 20, button: 'right', clickCount: 2, evil: 1 });
  assert.ok(!('error' in click), 'click must validate');
  assert.deepStrictEqual(click.event, { type: 'mouse', kind: 'click', x: 10, y: 20, button: 'right', clickCount: 2 });
  // BRW-M4: a point-less scroll is now an error (the old 683,384
  // desktop-centre default is off-viewport on mobile tabs) — a scroll
  // with an explicit point, including x=0, still validates.
  const scrollNoPoint = validateLiveInput({ type: 'scroll', deltaX: 0, deltaY: -120 });
  assert.ok('error' in scrollNoPoint && /scroll requires x and y/.test(scrollNoPoint.error), `a point-less scroll must error, got: ${JSON.stringify(scrollNoPoint)}`);
  const scroll = validateLiveInput({ type: 'scroll', x: 100, y: 200, deltaX: 0, deltaY: -120 });
  assert.ok(!('error' in scroll), 'scroll with a point must validate');
  assert.deepStrictEqual(scroll.event, { type: 'mouse', kind: 'wheel', x: 100, y: 200, deltaX: 0, deltaY: -120 });
  const scrollEdge = validateLiveInput({ type: 'scroll', x: 0, y: 0, deltaX: 5, deltaY: 5 });
  assert.ok(!('error' in scrollEdge), 'scroll at x=0 must validate');
  assert.deepStrictEqual(scrollEdge.event, { type: 'mouse', kind: 'wheel', x: 0, y: 0, deltaX: 5, deltaY: 5 });
  const key = validateLiveInput({ type: 'key', key: 'Enter' });
  assert.ok(!('error' in key), 'key must validate');
  assert.deepStrictEqual(key.event, { type: 'key', key: 'Enter' });
  const type = validateLiveInput({ type: 'type', text: 'hello' });
  assert.ok(!('error' in type), 'type must validate');
  assert.deepStrictEqual(type.event, { type: 'type', text: 'hello' });
  const move = validateLiveInput({ type: 'move', x: 1, y: 2 });
  assert.ok(!('error' in move), 'move must validate');
  assert.deepStrictEqual(move.event, { type: 'mouse', kind: 'move', x: 1, y: 2 });
  const mouse = validateLiveInput({ type: 'mouse', kind: 'wheel', x: 3, y: 4, deltaY: 9, injected: 'no' });
  assert.ok(!('error' in mouse), 'mouse must validate');
  assert.deepStrictEqual(mouse.event, { type: 'mouse', kind: 'wheel', x: 3, y: 4, deltaY: 9 });
});

await check('validateLiveInput: unknown types and malformed fields are errors', () => {
  const unknown = validateLiveInput({ type: 'teleport', x: 1, y: 2 });
  assert.ok('error' in unknown && /Unknown live browser input event type: teleport/.test(unknown.error), `unknown types must error, got: ${JSON.stringify(unknown)}`);
  const noType = validateLiveInput({ x: 1 });
  assert.ok('error' in noType && /type is required/.test(noType.error), 'a missing type must error');
  const badClick = validateLiveInput({ type: 'click', x: '10', y: 20 });
  assert.ok('error' in badClick && /click requires x and y/.test(badClick.error), 'a string coordinate must error');
  const badKey = validateLiveInput({ type: 'key', key: '' });
  assert.ok('error' in badKey && /key requires key/.test(badKey.error), 'an empty key must error');
  const badMouse = validateLiveInput({ type: 'mouse', kind: 'explode', x: 1, y: 1 });
  assert.ok('error' in badMouse && /mouse requires kind/.test(badMouse.error), 'an unknown mouse kind must error');
});

await check('liveInput: posts the cleaned worker-shape event; unknown types throw before any fetch', async () => {
  lastInputBody = null;
  await liveInput('s1', { type: 'click', x: 10, y: 20, button: 'left', injected: 'drop-me' });
  assert.deepStrictEqual(lastInputBody, { type: 'mouse', kind: 'click', x: 10, y: 20, button: 'left' });
  await assert.rejects(
    () => liveInput('s1', { type: 'teleport', x: 1, y: 2 }),
    /Unknown live browser input event type: teleport/,
    'an unknown input type must throw before the worker is touched',
  );
});

await check('server.ts: /input route allowlists the event and answers 400 (R1 M5)', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const src = readFileSync(path.join(repoRoot, 'server.ts'), 'utf8');
  const from = src.indexOf("app.post('/api/browser/live/input'");
  const to = src.indexOf("app.post('/api/browser/live/close'", from);
  assert.ok(from >= 0 && to > from, 'cannot slice the /input handler');
  const handler = src.slice(from, to);
  assert.ok(handler.includes('validateLiveInput(event)'), 'the /input route must validate the event');
  assert.ok(handler.includes("return res.status(400).json({ success: false, error: validatedInput.error })"), 'an invalid event must answer 400');
});

// ---------------------------------------------------------------------------
// Tool definitions + CORE_TOOL_NAMES
// ---------------------------------------------------------------------------
await check('nexusTools: browser_hover/find/copy_text exist, each with a tab param', () => {
  for (const name of ['browser_hover', 'browser_find', 'browser_copy_text']) {
    const tool = nexusTools.find((t) => t.name === name);
    assert.ok(tool, `nexusTools must define ${name}`);
    const props = tool.parameters?.properties as Record<string, unknown> | undefined;
    assert.ok(props && 'tab' in props, `${name} must accept a tab argument`);
  }
  const find = nexusTools.find((t) => t.name === 'browser_find');
  const findProps = find?.parameters?.properties as Record<string, unknown> | undefined;
  assert.ok(findProps && 'query' in findProps, 'browser_find must require a query');
  assert.ok(Array.isArray(find?.parameters?.required) && find.parameters.required.includes('query'), 'browser_find query must be required');
});

await check('CORE_TOOL_NAMES: contains the three input tools; size is 102', () => {
  for (const name of ['browser_hover', 'browser_find', 'browser_copy_text']) {
    assert.ok(CORE_TOOL_NAMES.has(name), `CORE_TOOL_NAMES must include ${name}`);
  }
  // R1 merge: the precise-edit tools were re-registered (R1 H4), so the
  // live core count is 100 again — the 96-pin was the free-models
  // merge's count before the re-registration.
  assert.strictEqual(CORE_TOOL_NAMES.size, 102, `CORE_TOOL_NAMES must be 102, got ${String(CORE_TOOL_NAMES.size)}`);
});

// ---------------------------------------------------------------------------
// executeNexusTool hover / find / copy_text
// ---------------------------------------------------------------------------
function inputCtx(): { liveSessions: { id: string; url?: string }[]; liveSessionId: string; liveSessionUrl: string } {
  return {
    liveSessions: [{ id: 's1', url: 'https://a.example/page' }],
    liveSessionId: 's1',
    liveSessionUrl: 'https://a.example/page',
  };
}

await check('browser_hover by x/y: success, names the point', async () => {
  const result = await executeNexusTool('browser_hover', { x: 100, y: 200 }, inputCtx());
  assert.strictEqual(result.error, undefined, `browser_hover must not error, got: ${String(result.error)}`);
  assert.strictEqual(result.success, true);
  assert.ok(typeof result.message === 'string' && /Hovered \(100, 200\)/.test(result.message), `message must name the point, got: ${String(result.message)}`);
});

await check('browser_hover by selector: success, names the selector', async () => {
  const result = await executeNexusTool('browser_hover', { selector: 'text=Menu' }, inputCtx());
  assert.strictEqual(result.error, undefined);
  assert.strictEqual(result.success, true);
  assert.ok(typeof result.message === 'string' && /Hovered text=Menu/.test(result.message), `message must name the selector, got: ${String(result.message)}`);
});

await check('browser_hover with no x/y or selector: clear error', async () => {
  const result = await executeNexusTool('browser_hover', {}, inputCtx());
  assert.ok(typeof result.error === 'string' && /needs x \+ y/.test(result.error), `must name the missing coordinates, got: ${String(result.error)}`);
});

await check('browser_find: success, "match 2 of 3"', async () => {
  const result = await executeNexusTool('browser_find', { query: 'hello' }, inputCtx());
  assert.strictEqual(result.error, undefined, `browser_find must not error, got: ${String(result.error)}`);
  assert.strictEqual(result.success, true);
  assert.ok(typeof result.message === 'string' && /match 2 of 3/.test(result.message), `message must name the match, got: ${String(result.message)}`);
});

await check('browser_find with no match: plain success, not an error', async () => {
  const result = await executeNexusTool('browser_find', { query: 'zzz-no-match' }, inputCtx());
  assert.strictEqual(result.error, undefined);
  assert.strictEqual(result.success, true);
  assert.ok(typeof result.message === 'string' && /No match/.test(result.message), `message must say No match, got: ${String(result.message)}`);
});

await check('browser_find with no query: clear error', async () => {
  const result = await executeNexusTool('browser_find', {}, inputCtx());
  assert.ok(typeof result.error === 'string' && /needs a query/.test(result.error), `must name the missing query, got: ${String(result.error)}`);
});

await check('browser_copy_text: success, returns the page text', async () => {
  const result = await executeNexusTool('browser_copy_text', {}, inputCtx());
  assert.strictEqual(result.error, undefined, `browser_copy_text must not error, got: ${String(result.error)}`);
  assert.strictEqual(result.success, true);
  assert.ok(typeof result.message === 'string' && /hello world/.test(result.message), `message must carry the page text, got: ${String(result.message)}`);
});

await check('browser_hover with no tabs: clear "no live browser session" error', async () => {
  const result = await executeNexusTool('browser_hover', { x: 1, y: 1 }, { liveSessions: [] });
  assert.ok(typeof result.error === 'string' && /No live browser session/.test(result.error), `must name the missing session, got: ${String(result.error)}`);
});

// ---------------------------------------------------------------------------
// Static wiring checks
// ---------------------------------------------------------------------------
const HERE = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(HERE, '..', '..', '..');

await check('BROWSER_DRIVE_TOOLS includes the three input tools (drive cap applies)', () => {
  const src = readFileSync(path.join(repoRoot, 'server', 'agent', 'apiOrchestrator.ts'), 'utf8');
  const match = src.match(/const BROWSER_DRIVE_TOOLS = new Set\(\[([^\]]+)\]\)/);
  assert.ok(match, 'BROWSER_DRIVE_TOOLS set not found in apiOrchestrator.ts');
  for (const name of ['browser_hover', 'browser_find', 'browser_copy_text']) {
    assert.ok(match[1].includes(`'${name}'`), `BROWSER_DRIVE_TOOLS must include ${name}`);
  }
});

await check('server.ts: Phase 3 routes exist (find, find-clear, text, upload, downloads)', () => {
  const src = readFileSync(path.join(repoRoot, 'server.ts'), 'utf8');
  const routes = [
    "app.post('/api/browser/live/find'",
    "app.post('/api/browser/live/find-clear'",
    "app.get('/api/browser/live/text'",
    "app.post('/api/browser/live/upload'",
    "app.get('/api/browser/live/downloads'",
    "app.get('/api/browser/live/downloads/:downloadId'",
  ];
  for (const route of routes) {
    assert.ok(src.includes(route), `missing route: ${route}`);
  }
  for (const helper of ['liveFindText', 'liveClearFind', 'livePageText', 'uploadLiveFile', 'listLiveDownloads', 'getLiveDownload']) {
    assert.ok(src.includes(helper), `server.ts must use ${helper}`);
  }
  // S18-H8: every Phase 3 route must refuse a foreign pairing's session
  // before touching the worker — slice each handler out of server.ts
  // and assert the owner check sits inside it.
  const guards: [string, string][] = [
    ["app.post('/api/browser/live/find'", "app.post('/api/browser/live/find-clear'"],
    ["app.post('/api/browser/live/find-clear'", "app.get('/api/browser/live/text'"],
    ["app.get('/api/browser/live/text'", "app.post('/api/browser/live/upload'"],
    ["app.post('/api/browser/live/upload'", "app.get('/api/browser/live/downloads'"],
    ["app.get('/api/browser/live/downloads'", "app.get('/api/browser/live/downloads/:downloadId'"],
    // R1 M2: the slice must end at the NEXT route, not at the SSE
    // comment — the old end marker let the slice span the cookie /
    // popup / permission / polish / stream handlers, so the check
    // passed when ANY route in that span had it.
    ["app.get('/api/browser/live/downloads/:downloadId'", "app.get('/api/browser/live/:sessionId/cookies'"],
  ];
  for (const [start, end] of guards) {
    const from = src.indexOf(start);
    const to = src.indexOf(end, from + start.length);
    assert.ok(from >= 0 && to > from, `cannot slice the ${start} handler`);
    const handler = src.slice(from, to);
    assert.ok(handler.includes('canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))'), `${start} must check the session owner (S18-H8)`);
    assert.ok(handler.includes('অন্য ব্রাউজারের'), `${start} must refuse a foreign session with 403`);
  }
});

await check('LiveBrowserPanel: find bar, shortcuts, copy, upload, downloads', () => {
  const src = readFileSync(path.join(repoRoot, 'src', 'components', 'LiveBrowserPanel.tsx'), 'utf8');
  for (const marker of [
    'findOpen',
    'handlePanelShortcut',
    'handleFind',
    'handleCopyText',
    'handleUploadPicked',
    'uploadInputRef',
    'downloadsOpen',
    'fetchDownloads',
    'MAX_LIVE_UPLOAD_BYTES',
    "action: 'hover'",
    "postLive('find'",
    "postLive('upload'",
    '/api/browser/live/text',
    '/api/browser/live/downloads',
  ]) {
    assert.ok(src.includes(marker), `LiveBrowserPanel.tsx must contain ${marker}`);
  }
  assert.ok(src.includes('Ctrl+F') || src.includes('Ctrl+L'), 'the panel must name its shortcuts in titles');
});

await check('LiveBrowserPanel: Phase 3 toolbar fits 360px (code + test proof)', () => {
  const src = readFileSync(path.join(repoRoot, 'src', 'components', 'LiveBrowserPanel.tsx'), 'utf8');
  // R1 S05 M6: the toolbar is now a single horizontally scrollable row
  // (flex-nowrap overflow-x-auto), not a wrapping row — the old flex-wrap
  // row grew to 3–4 rows at 360px and squeezed the screencast. The URL
  // bar keeps a smaller 120px min-width so the row still fits. The find
  // bar still wraps, and every new button is flex-shrink-0 so none of
  // them is squeezed.
  assert.ok(src.includes('flex-shrink-0 flex-wrap'), 'the find bar row must wrap at 360px');
  assert.ok(src.includes('min-w-[120px]'), 'the URL bar must keep its 360px minimum width (120px under the single-row toolbar)');
  const findBar = src.slice(src.indexOf('Phase 3 — find bar.'));
  assert.ok(findBar.includes('flex-wrap'), 'the find bar row must wrap at 360px');
  for (const title of ['Find on page (Ctrl+F)', "Copy the page's text", 'Upload a file to this page (max 500 KB)', 'Downloads from this tab']) {
    const at = src.indexOf(`title="${title}"`);
    assert.ok(at >= 0, `missing toolbar button: ${title}`);
    const button = src.slice(Math.max(0, at - 400), at);
    assert.ok(button.includes('flex-shrink-0'), `the ${title} button must be flex-shrink-0`);
  }
});

await check('matrix: names the three input tools and says 102 core tools', () => {
  const instruction = getNexusSystemInstruction('general');
  for (const name of ['browser_hover', 'browser_find', 'browser_copy_text']) {
    assert.ok(instruction.includes(`\`${name}\``), `the matrix must name ${name}`);
  }
  assert.ok(instruction.includes('102 core tools'), 'the matrix must say 102 core tools');
});

// ---------------------------------------------------------------------------
if (failures.length > 0) {
  console.error(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`FAIL ${f}`);
  process.exit(1);
}
console.log(`${String(checks)}/${String(checks)} checks passed`);
