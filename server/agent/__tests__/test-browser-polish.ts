// Browser-parity Phase 6 — polish: reader / translate / print-PDF /
// ad-block toggle / mobile viewport / address history.
//
// Run: npx tsx server/agent/__tests__/test-browser-polish.ts
// Exit 0 on pass, non-zero on failure.
//
// No live worker or model needed: global fetch is stubbed for the
// worker's /api/live/:id/action (evaluate / viewport / pdf / adblock)
// and for the free-model chat completions behind translate.
//
// Cases:
//   buildReaderExpression — under the worker's 4000-char evaluate cap;
//     picks <article>, strips chrome, caps text at 8001 chars.
//   liveReaderText — returns title + article text from the evaluate.
//   liveSetViewport — posts the 'viewport' action; out-of-range sizes
//     throw before any fetch.
//   livePagePdf — posts 'pdf', decodes the base64 into PDF bytes.
//   liveSetAdBlock — posts 'adblock' {enabled}, returns the state.
//   translate — normalizeTranslateLang (case-insensitive, unknown ->
//     Bengali), splitTranslateChunks (capped, never empty), and
//     translateText / translateLivePage through the stubbed free model.
//   Address history (src/lib/browserHistory) — http(s) only, dedupes,
//     most-recent first, capped at 10, corrupt store reads as empty.
//   Tool definitions + CORE_TOOL_NAMES — browser_reader /
//     browser_translate / browser_viewport exist, each with a `tab`
//     param; CORE is 102, serverTools 120.
//   executeNexusTool reader/translate/viewport — reader names the
//     article, translate returns Bengali by default, viewport reports
//     the new size; bad preset / no tabs are clear errors.
//   Static — BROWSER_DRIVE_TOOLS includes the three tools; server.ts
//     has the reader/translate/pdf/viewport/adblock routes, each with
//     the S18-H8 owner check sliced out of its handler; the panel has
//     the reader overlay, translate, PDF/print, ad-block toggle,
//     viewport switch and history dropdown, and the toolbar still
//     fits 360px; the matrix names the three tools and says 100.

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
process.env.FREE_LLM_API_URL = 'https://llm.example.test';
process.env.FREE_LLM_API_KEY = 'fake-llm-key-for-tests-only';
process.env.FREE_LLM_API_ROUTING = 'off';
delete process.env.GEMINI_API_KEY;
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;
process.env.BROWSER_WORKER_URL = 'http://127.0.0.1:1';
process.env.BROWSER_WORKER_KEY = 'fake-worker-key-for-tests-only';

const {
  buildReaderExpression,
  liveReaderText,
  liveSetViewport,
  livePagePdf,
  liveSetAdBlock,
  MOBILE_VIEWPORT,
  DESKTOP_VIEWPORT,
} = await import('../browserWorker.ts');
const {
  translateText,
  translateLivePage,
  splitTranslateChunks,
  splitTranslateChunksDetailed,
  normalizeTranslateLang,
} = await import('../liveTranslate.ts');
const {
  loadAddressHistory,
  recordAddress,
  MAX_ADDRESS_HISTORY,
} = await import('../../../src/lib/browserHistory.ts');
const { nexusTools, executeNexusTool } = await import('../nexusTools.ts');
const { CORE_TOOL_NAMES, serverTools } = await import('../geminiService.ts');
const { getNexusSystemInstruction } = await import('../websiteDeployer.ts');

// ---------------------------------------------------------------------------
// Fetch stub (worker /api/live/:id/action + free-model chat completions)
// ---------------------------------------------------------------------------
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const FAKE_PDF_BASE64 = Buffer.from('%PDF-1.4 fake').toString('base64');

globalThis.fetch = (input: unknown, init?: { body?: unknown; method?: string }): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method || 'GET').toUpperCase();
  let parsed: Record<string, unknown> = {};
  try {
    const bodyText = typeof init?.body === 'string' ? init.body : '{}';
    parsed = JSON.parse(bodyText) as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  // Free-model chat completions (translate): one canned Bengali reply.
  if (url.startsWith('https://llm.example.test/chat/completions') && method === 'POST') {
    return Promise.resolve(jsonResponse({
      choices: [{ message: { content: 'হ্যালো বিশ্ব। এটি একটি পরীক্ষার পৃষ্ঠা।' } }],
      usage: { prompt_tokens: 10, completion_tokens: 12, total_tokens: 22 },
    }));
  }
  const actionMatch = url.match(/\/api\/live\/([^/]+)\/action$/);
  if (actionMatch && method === 'POST') {
    const sessionId = decodeURIComponent(actionMatch[1]);
    const action = typeof parsed.action === 'string' ? parsed.action : '';
    if (action === 'evaluate') {
      const expression = typeof parsed.expression === 'string' ? parsed.expression : '';
      if (expression.includes("querySelector('article')")) {
        return Promise.resolve(jsonResponse({ ok: true, result: { title: 'Test Article', text: 'Article body text.' } }));
      }
      if (expression.includes('innerText') || expression.includes('createTreeWalker')) { // Pass2 B07-M8: capped walk
        // livePageText: a long page for the 'long' session.
        if (sessionId === 'long') {
          return Promise.resolve(jsonResponse({ ok: true, result: 'x'.repeat(8001) }));
        }
        return Promise.resolve(jsonResponse({ ok: true, result: 'Hello world. This is a test page.' }));
      }
      return Promise.resolve(jsonResponse({ ok: true, result: null }));
    }
    if (action === 'viewport') {
      const width = typeof parsed.width === 'number' ? parsed.width : 1366;
      const height = typeof parsed.height === 'number' ? parsed.height : 768;
      return Promise.resolve(jsonResponse({ ok: true, sessionId, url: 'https://a.example/page', width, height }));
    }
    if (action === 'pdf') {
      return Promise.resolve(jsonResponse({ ok: true, sessionId, url: 'https://a.example/page', pdfBase64: FAKE_PDF_BASE64 }));
    }
    if (action === 'adblock') {
      return Promise.resolve(jsonResponse({ ok: true, sessionId, url: 'https://a.example/page', adblockEnabled: parsed.enabled === true }));
    }
    return Promise.resolve(jsonResponse({ ok: true, sessionId }));
  }
  return Promise.resolve(jsonResponse({ error: `unexpected fetch: ${method} ${url}` }, 404));
};

// ---------------------------------------------------------------------------
// Reader expression + liveReaderText
// ---------------------------------------------------------------------------
await check('buildReaderExpression: under the 4000-char evaluate cap', () => {
  const expr = buildReaderExpression();
  assert.ok(expr.length < 4000, `reader expression must fit the evaluate cap, got ${String(expr.length)} chars`);
  assert.ok(expr.includes("querySelector('article')"), 'the expression must prefer <article>');
  assert.ok(expr.includes("querySelector('main')"), 'the expression must fall back to <main>');
  assert.ok(expr.includes('NAV'), 'the expression must strip navigation');
  // Pass3 C07-M5: cap is a named const in the expression now.
  assert.ok(expr.includes('const cap = 8001;'), 'the expression must cap text at 8001 chars');
  assert.ok(expr.includes('slice(0, cap)'), 'the expression must slice text to the cap');
});

await check('liveReaderText: returns title + article text', async () => {
  const reader = await liveReaderText('s1');
  assert.strictEqual(reader.title, 'Test Article');
  assert.strictEqual(reader.text, 'Article body text.');
  assert.strictEqual(reader.length, 18);
  assert.strictEqual(reader.truncated, false);
});

await check('liveReaderText: needs a session id', async () => {
  let caught: unknown = null;
  try {
    await liveReaderText('');
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error && /needs a session id/.test(caught.message), 'an empty session id must throw');
});

// ---------------------------------------------------------------------------
// Viewport / PDF / ad-block
// ---------------------------------------------------------------------------
await check('liveSetViewport: posts the viewport action, returns the size', async () => {
  const applied = await liveSetViewport('s1', 360, 800);
  assert.strictEqual(applied.width, 360);
  assert.strictEqual(applied.height, 800);
  assert.deepStrictEqual(MOBILE_VIEWPORT, { width: 360, height: 800 });
  assert.deepStrictEqual(DESKTOP_VIEWPORT, { width: 1366, height: 768 });
});

await check('liveSetViewport: out-of-range sizes throw before any fetch', async () => {
  for (const [w, h] of [[100, 800], [360, 5000], [1366.5, 768]] as Array<[number, number]>) {
    let caught: unknown = null;
    try {
      await liveSetViewport('s1', w, h);
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof Error && /Viewport must be/.test(caught.message), `viewport ${String(w)}x${String(h)} must throw, got: ${String(caught)}`);
  }
});

await check('livePagePdf: decodes the base64 into PDF bytes', async () => {
  const pdf = await livePagePdf('s1');
  assert.ok(pdf.bytes.toString().startsWith('%PDF-1.4'), `the bytes must be a PDF, got: ${pdf.bytes.toString().slice(0, 20)}`);
  assert.strictEqual(pdf.size, Buffer.from('%PDF-1.4 fake').length);
  assert.strictEqual(pdf.url, 'https://a.example/page');
});

await check('liveSetAdBlock: posts the toggle, returns the state', async () => {
  assert.deepStrictEqual(await liveSetAdBlock('s1', true), { enabled: true });
  assert.deepStrictEqual(await liveSetAdBlock('s1', false), { enabled: false });
});

// ---------------------------------------------------------------------------
// Translate (pure helpers + stubbed free model)
// ---------------------------------------------------------------------------
await check('normalizeTranslateLang: case-insensitive, unknown -> Bengali', () => {
  assert.strictEqual(normalizeTranslateLang('bn'), 'bn');
  assert.strictEqual(normalizeTranslateLang('BN'), 'bn');
  assert.strictEqual(normalizeTranslateLang('en'), 'en');
  assert.strictEqual(normalizeTranslateLang('xx'), 'bn');
  assert.strictEqual(normalizeTranslateLang(''), 'bn');
  assert.strictEqual(normalizeTranslateLang(undefined), 'bn');
});

await check('splitTranslateChunks: short text stays whole, long text splits capped', () => {
  assert.deepStrictEqual(splitTranslateChunks('Hello world.'), ['Hello world.']);
  assert.deepStrictEqual(splitTranslateChunks('  '), []);
  const long = Array.from({ length: 130 }, () => 'word '.repeat(10)).join('\n\n');
  const chunks = splitTranslateChunks(long);
  assert.ok(chunks.length >= 3, `a ~6500-char text must split into 3+ chunks, got ${String(chunks.length)}`);
  for (const c of chunks) {
    assert.ok(c.length > 0 && c.length <= 3000, `every chunk must be 1-3000 chars, got ${String(c.length)}`);
  }
});

await check('R2-P2-S11-L7: non-positive / NaN chunk cap clamps instead of hanging or ignoring the cap', () => {
  assert.ok(splitTranslateChunks('hello world this is text', 0).length >= 1, 'cap 0 must terminate');
  assert.ok(splitTranslateChunks('hello world', -5).length >= 1, 'negative cap must terminate');
  const nanChunks = splitTranslateChunks('x'.repeat(7000), Number.NaN);
  assert.ok(nanChunks.length >= 3 && nanChunks.every((c) => c.length <= 3000), 'NaN cap must fall back to the default cap');
});

await check('translateText: returns the model translation in Bengali by default', async () => {
  const out = await translateText('Hello world. This is a test page.', undefined);
  assert.strictEqual(out.targetLang, 'bn');
  assert.strictEqual(out.targetName, 'Bengali');
  assert.ok(out.translatedText.includes('হ্যালো বিশ্ব'), `translation must carry the stubbed Bengali text, got: ${out.translatedText}`);
  assert.strictEqual(out.chunks, 1);
  assert.strictEqual(out.truncated, false);
});

await check('translateText: empty text throws before any model call', async () => {
  let caught: unknown = null;
  try {
    await translateText('   ', 'en');
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error && /Nothing to translate/.test(caught.message), 'empty text must throw');
});

await check('translateLivePage: reads the page, then translates it', async () => {
  const out = await translateLivePage('s1', 'en');
  assert.strictEqual(out.targetLang, 'en');
  assert.strictEqual(out.targetName, 'English');
  assert.ok(out.translatedText.includes('হ্যালো বিশ্ব'), 'the translation must come back');
  assert.strictEqual(out.sourceChars, 'Hello world. This is a test page.'.length);
});

await check('R2-P1-S11-L4: sentence-end cuts rejoin with a space, not a blank line', async () => {
  // Many sentences, no paragraph breaks: every cut lands on ". ".
  const text = Array.from({ length: 120 }, (_, i) => `This is sentence number ${String(i)} of the page.`).join(' ');
  const detailed = splitTranslateChunksDetailed(text);
  assert.ok(detailed.length >= 2, `must split into 2+ chunks, got ${String(detailed.length)}`);
  assert.ok(detailed.slice(0, -1).every((c) => c.sep === ' '), `every cut but the last must be a sentence-end space, got: ${JSON.stringify(detailed.map((c) => c.sep))}`);
  const out = await translateText(text, 'en');
  assert.ok(!out.translatedText.includes('\n\n'), `no spurious paragraph break may appear mid-sentence, got: ${JSON.stringify(out.translatedText.slice(0, 200))}`);
});

await check('R2-P1-S11-L4: paragraph-break cuts keep the blank line, hard cuts stay glued', async () => {
  const para = 'This is a paragraph of the page with several words in it, describing the content in detail for the reader. ';
  const text = Array.from({ length: 8 }, () => para.repeat(6).trim()).join('\n\n');
  const detailed = splitTranslateChunksDetailed(text);
  assert.ok(detailed.length >= 2, `must split into 2+ chunks, got ${String(detailed.length)}`);
  assert.ok(detailed.slice(0, -1).some((c) => c.sep === '\n\n'), 'at least one cut must be a paragraph break');
  const out = await translateText(text, 'en');
  assert.ok(out.translatedText.includes('\n\n'), 'a real paragraph break must survive the rejoin');
  // The long session is one unbroken run: hard cuts rejoin glued.
  const long = await translateLivePage('long', 'en');
  assert.strictEqual(long.truncated, true);
  assert.ok(!long.translatedText.includes('\n\n'), 'a hard mid-word cut must not gain a blank line');
});

// ---------------------------------------------------------------------------
// Address history (pure helpers, fake store)
// ---------------------------------------------------------------------------
function fakeStore(): { data: Record<string, string>; getItem(key: string): string | null; setItem(key: string, value: string): void } {
  const store = {
    data: {} as Record<string, string>,
    getItem(key: string): string | null {
      return Object.prototype.hasOwnProperty.call(store.data, key) ? store.data[key] : null;
    },
    setItem(key: string, value: string): void {
      store.data[key] = value;
    },
  };
  return store;
}

await check('address history: records http(s) only, most-recent first, dedupes', () => {
  const store = fakeStore();
  assert.deepStrictEqual(recordAddress(store, 'https://example.com/a'), ['https://example.com/a']);
  assert.deepStrictEqual(recordAddress(store, 'https://example.com/b'), ['https://example.com/b', 'https://example.com/a']);
  assert.deepStrictEqual(recordAddress(store, 'https://example.com/a'), ['https://example.com/a', 'https://example.com/b']);
  assert.deepStrictEqual(recordAddress(store, 'about:blank'), ['https://example.com/a', 'https://example.com/b']);
  assert.deepStrictEqual(recordAddress(store, ''), ['https://example.com/a', 'https://example.com/b']);
  assert.deepStrictEqual(loadAddressHistory(store), ['https://example.com/a', 'https://example.com/b']);
});

await check('address history: caps at 10, drops fragments, corrupt store reads empty', () => {
  const store = fakeStore();
  for (let i = 0; i < 12; i++) recordAddress(store, `https://example.com/${String(i)}`);
  const list = loadAddressHistory(store);
  assert.strictEqual(list.length, MAX_ADDRESS_HISTORY);
  assert.strictEqual(list[0], 'https://example.com/11');
  assert.ok(!list.includes('https://example.com/0'), 'the oldest entries must fall off');
  const frag = fakeStore();
  recordAddress(frag, 'https://example.com/page#section');
  assert.deepStrictEqual(loadAddressHistory(frag), ['https://example.com/page']);
  const corrupt = fakeStore();
  corrupt.setItem('nexus-live-browser-history', 'not json{{{');
  assert.deepStrictEqual(loadAddressHistory(corrupt), []);
  assert.deepStrictEqual(loadAddressHistory(null), []);
});

// ---------------------------------------------------------------------------
// Tool definitions + CORE_TOOL_NAMES
// ---------------------------------------------------------------------------
await check('nexusTools: browser_reader/translate/viewport exist, each with a tab param', () => {
  for (const name of ['browser_reader', 'browser_translate', 'browser_viewport']) {
    const tool = nexusTools.find((t) => t.name === name);
    assert.ok(tool, `nexusTools must define ${name}`);
    const props = tool.parameters?.properties as Record<string, unknown> | undefined;
    assert.ok(props && 'tab' in props, `${name} must accept a tab argument`);
  }
  const translate = nexusTools.find((t) => t.name === 'browser_translate');
  const translateProps = translate?.parameters?.properties as Record<string, unknown> | undefined;
  assert.ok(translateProps && 'target_lang' in translateProps, 'browser_translate must accept target_lang');
  const viewport = nexusTools.find((t) => t.name === 'browser_viewport');
  const viewportProps = viewport?.parameters?.properties as Record<string, unknown> | undefined;
  assert.ok(viewportProps && 'preset' in viewportProps, 'browser_viewport must accept a preset');
});

await check('CORE_TOOL_NAMES: contains the three polish tools; size is 102', () => {
  for (const name of ['browser_reader', 'browser_translate', 'browser_viewport']) {
    assert.ok(CORE_TOOL_NAMES.has(name), `CORE_TOOL_NAMES must include ${name}`);
  }
  assert.strictEqual(CORE_TOOL_NAMES.size, 102, `CORE_TOOL_NAMES must be 102, got ${String(CORE_TOOL_NAMES.size)}`);
  // R1 merge: 120 server tools (102 core) — the precise-edit tools were
  // re-registered (R1 H4); the 96/114 pins were the free-models merge's
  // counts before the re-registration.
  assert.strictEqual(serverTools.length, 120, `serverTools must be 120, got ${String(serverTools.length)}`);
});

// ---------------------------------------------------------------------------
// executeNexusTool reader / translate / viewport
// ---------------------------------------------------------------------------
function polishCtx(): { liveSessions: { id: string; url?: string }[]; liveSessionId: string; liveSessionUrl: string } {
  return {
    liveSessions: [{ id: 's1', url: 'https://a.example/page' }],
    liveSessionId: 's1',
    liveSessionUrl: 'https://a.example/page',
  };
}

await check('browser_reader: success, names the article title + text', async () => {
  const result = await executeNexusTool('browser_reader', {}, polishCtx());
  assert.strictEqual(result.error, undefined, `browser_reader must not error, got: ${String(result.error)}`);
  assert.strictEqual(result.success, true);
  assert.ok(typeof result.message === 'string' && /Test Article/.test(result.message), `message must name the article title, got: ${String(result.message)}`);
  assert.ok(typeof result.message === 'string' && /Article body text/.test(result.message), 'message must carry the article text');
});

await check('browser_translate: success, Bengali by default', async () => {
  const result = await executeNexusTool('browser_translate', {}, polishCtx());
  assert.strictEqual(result.error, undefined, `browser_translate must not error, got: ${String(result.error)}`);
  assert.strictEqual(result.success, true);
  assert.ok(typeof result.message === 'string' && /Bengali/.test(result.message), `message must name the target language, got: ${String(result.message)}`);
  assert.ok(typeof result.message === 'string' && /হ্যালো বিশ্ব/.test(result.message), 'message must carry the translation');
});

await check('browser_translate: unknown target_lang falls back to Bengali', async () => {
  const result = await executeNexusTool('browser_translate', { target_lang: 'xx' }, polishCtx());
  assert.strictEqual(result.error, undefined);
  assert.ok(typeof result.message === 'string' && /Bengali/.test(result.message), 'an unknown language must fall back to Bengali');
});

await check('R2-P1-S11-M4: a complete translation carries no missing-passage warning', async () => {
  const result = await executeNexusTool('browser_translate', {}, polishCtx());
  assert.strictEqual(result.success, true);
  assert.ok(typeof result.message === 'string' && !/could not be translated|only the first part/.test(result.message), `a complete translation must not warn, got: ${String(result.message)}`);
});

await check('R2-P1-S11-M4: a truncated page warns that only the first part was translated', async () => {
  const longCtx = {
    liveSessions: [{ id: 'long', url: 'https://a.example/page' }],
    liveSessionId: 'long',
    liveSessionUrl: 'https://a.example/page',
  };
  const result = await executeNexusTool('browser_translate', {}, longCtx);
  assert.strictEqual(result.error, undefined, `truncated translate must not error, got: ${String(result.error)}`);
  assert.strictEqual(result.success, true, 'the translated chunks are still usable');
  assert.ok(typeof result.message === 'string' && /only the first part of the page was translated/.test(result.message), `message must warn about truncation, got: ${String(result.message)}`);
  assert.ok(typeof result.message === 'string' && /8000/.test(result.message), 'message must name the cap');
});

await check('browser_viewport: mobile preset reports 360x800', async () => {
  const result = await executeNexusTool('browser_viewport', { preset: 'mobile' }, polishCtx());
  assert.strictEqual(result.error, undefined, `browser_viewport must not error, got: ${String(result.error)}`);
  assert.strictEqual(result.success, true);
  assert.ok(typeof result.message === 'string' && /360x800/.test(result.message), `message must name the new size, got: ${String(result.message)}`);
  assert.ok(typeof result.message === 'string' && /layout width only/.test(result.message), 'message must carry the honest mobile limit');
});

await check('browser_viewport: custom width/height, and a bad preset errors', async () => {
  const custom = await executeNexusTool('browser_viewport', { width: 500, height: 900 }, polishCtx());
  assert.strictEqual(custom.error, undefined);
  assert.ok(typeof custom.message === 'string' && /500x900/.test(custom.message), 'a custom size must be reported');
  const bad = await executeNexusTool('browser_viewport', { preset: 'tablet' }, polishCtx());
  assert.ok(typeof bad.error === 'string' && /must be "mobile" or "desktop"/.test(bad.error), `a bad preset must error clearly, got: ${String(bad.error)}`);
});

await check('browser_reader with no tabs: clear "no live browser session" error', async () => {
  const result = await executeNexusTool('browser_reader', {}, { liveSessions: [] });
  assert.ok(typeof result.error === 'string' && /No live browser session/.test(result.error), `must name the missing session, got: ${String(result.error)}`);
});

// ---------------------------------------------------------------------------
// Static wiring checks
// ---------------------------------------------------------------------------
const HERE = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(HERE, '..', '..', '..');

await check('BROWSER_DRIVE_TOOLS includes the three polish tools (drive budget applies)', () => {
  const src = readFileSync(path.join(repoRoot, 'server', 'agent', 'apiOrchestrator.ts'), 'utf8');
  const match = src.match(/const BROWSER_DRIVE_TOOLS = new Set\(\[([^\]]+)\]\)/);
  assert.ok(match, 'BROWSER_DRIVE_TOOLS set not found in apiOrchestrator.ts');
  for (const name of ['browser_reader', 'browser_translate', 'browser_viewport']) {
    assert.ok(match[1].includes(`'${name}'`), `BROWSER_DRIVE_TOOLS must include ${name}`);
  }
});

await check('server.ts: Phase 6 routes exist (reader, translate, pdf, viewport, adblock)', () => {
  const src = readFileSync(path.join(repoRoot, 'server.ts'), 'utf8');
  const routes = [
    "app.get('/api/browser/live/reader'",
    "app.post('/api/browser/live/translate'",
    "app.get('/api/browser/live/pdf'",
    "app.post('/api/browser/live/viewport'",
    "app.post('/api/browser/live/adblock'",
  ];
  for (const route of routes) {
    assert.ok(src.includes(route), `missing route: ${route}`);
  }
  for (const helper of ['liveReaderText', 'translateLivePage', 'livePagePdf', 'liveSetViewport', 'liveSetAdBlock']) {
    assert.ok(src.includes(helper), `server.ts must use ${helper}`);
  }
  // S18-H8: every Phase 6 route must refuse a foreign pairing's session
  // before touching the worker — slice each handler out of server.ts
  // and assert the owner check sits inside it.
  const guards: [string, string][] = [
    ["app.get('/api/browser/live/reader'", "app.post('/api/browser/live/translate'"],
    ["app.post('/api/browser/live/translate'", "app.get('/api/browser/live/pdf'"],
    ["app.get('/api/browser/live/pdf'", "app.post('/api/browser/live/viewport'"],
    ["app.post('/api/browser/live/viewport'", "app.post('/api/browser/live/adblock'"],
    // R1 M2: end at the NEXT route (the SSE stream), not at its
    // comment — the old end marker let the slice span the stream
    // handler, so the check passed when ANY route in that span had it.
    ["app.post('/api/browser/live/adblock'", "app.get('/api/browser/live/stream'"],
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

await check('LiveBrowserPanel: reader, translate, PDF/print, ad-block, viewport, history', () => {
  const src = readFileSync(path.join(repoRoot, 'src', 'components', 'LiveBrowserPanel.tsx'), 'utf8');
  for (const marker of [
    'handleReader',
    'handleTranslate',
    'handlePdfDownload',
    'handlePrint',
    'handleAdblockToggle',
    'handleViewportToggle',
    'readerOpen',
    'translatedText',
    // R2-P2-S11-M4: partial-translation counters must reach the overlay.
    'translateWarning',
    'json.failedChunks',
    'json.skippedEmptyChunks',
    'json.truncated',
    'translateLang',
    'adblockById',
    'viewportMobileById',
    'historyOpen',
    'addressHistory',
    'TRANSLATE_LANG_OPTIONS',
    'loadAddressHistory',
    'recordAddress',
    "postLive('translate'",
    "postLive('adblock'",
    "postLive('viewport'",
    '/api/browser/live/reader',
    '/api/browser/live/pdf',
    'handleGo(u)',
    'Recent addresses',
    'Reader — clean article text',
    'Translate this page (Bengali)',
    'Save this page as PDF',
    'Print this page',
    'Block ads and trackers',
    'Mobile width (360px)',
  ]) {
    assert.ok(src.includes(marker), `LiveBrowserPanel.tsx must contain ${marker}`);
  }
  // The reader overlay scrolls (long articles stay inside the panel).
  assert.ok(src.includes('max-h-80 overflow-y-auto'), 'the reader overlay must scroll');
  // Translate defaults to Bengali (the user's language).
  assert.ok(src.includes("useState('bn')"), 'translate must default to Bengali');
});

await check('LiveBrowserPanel: Phase 6 toolbar fits 360px (code + test proof)', () => {
  const src = readFileSync(path.join(repoRoot, 'src', 'components', 'LiveBrowserPanel.tsx'), 'utf8');
  // R1 S05 M6: the toolbar is now a single horizontally scrollable row
  // (flex-nowrap overflow-x-auto), not a wrapping row — the old flex-wrap
  // row grew to 3–4 rows at 360px and squeezed the screencast. The URL
  // bar keeps a smaller 120px min-width so the row still fits. Every new
  // button is flex-shrink-0.
  assert.ok(src.includes('flex-shrink-0 flex-wrap'), 'the find bar row must wrap at 360px');
  assert.ok(src.includes('min-w-[120px]'), 'the URL bar must keep its 360px minimum width (120px under the single-row toolbar)');
  for (const title of ['Reader — clean article text', 'Translate this page (Bengali)', 'Save this page as PDF', 'Print this page', 'Block ads and trackers']) {
    const at = src.indexOf(title);
    assert.ok(at >= 0, `missing toolbar button: ${title}`);
    const button = src.slice(Math.max(0, at - 600), at);
    assert.ok(button.includes('flex-shrink-0'), `the ${title} button must be flex-shrink-0`);
  }
  // The viewport button's title is dynamic — anchor on the title
  // expression itself (the same words also appear in its notice).
  const viewportAt = src.indexOf("title={viewportMobileById[activeTab.id] ? 'Mobile width (360px)");
  assert.ok(viewportAt >= 0, 'missing toolbar button: Mobile width (360px)');
  const viewportButton = src.slice(Math.max(0, viewportAt - 600), viewportAt);
  assert.ok(viewportButton.includes('flex-shrink-0'), 'the Mobile width (360px) button must be flex-shrink-0');
});

await check('matrix: names the three polish tools and says 102 core tools', () => {
  const instruction = getNexusSystemInstruction('general');
  for (const name of ['browser_reader', 'browser_translate', 'browser_viewport']) {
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
