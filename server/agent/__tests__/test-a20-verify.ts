/**
 * 20-agent audit Phase 2 — VERIFY fixes (H16/H18/H19, M35–M42, L39–L44).
 *
 * Run: npx tsx server/agent/__tests__/test-a20-verify.ts
 * Repo style: standalone, node:assert, temp cwd, stubbed global fetch.
 * Run from the repo root.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Env is read at call time by some imported modules — set inert test values
// before the imports.
process.env.SERVER_AUTH_TOKEN = 'test-token-for-a20-verify-only';
process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYONE';
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.OPENROUTER_API_KEY;
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;
delete process.env.BROWSER_WORKER_URL;
delete process.env.BROWSER_WORKER_KEY;
process.env.NODE_ENV = 'test';

// Temp cwd with a real projects/ dir. chdir BEFORE importing: the
// verify_live_preview executor resolves session dirs from process.cwd().
const repoRoot = process.cwd();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'a20-verify-'));
fs.mkdirSync(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

const {
  checkPreviewPage,
  executeServerTool,
  scanForPlaceholderMarkers,
  extractVisibleText,
  hasHeadingOrParagraphText,
  checkSeoOfHtml,
  checkA11yOfHtml,
  a11yContrastNote,
  checkPerfOfHtml,
  assetContentTypeMismatch,
  hasTopLevelEsmSyntax,
  collectJsImportSpecifiers,
  verifyPreviewTargetRefusal,
  listSessionHtmlFiles,
} = await import('../geminiService.js');
const { parseVisualQAVerdict, describeLiveView, visualQACheck } = await import('../vision.js');
const { runVisualQA, truncateFindingsAtBullet, verifyBuiltSite } = await import('../apiOrchestrator.js');
const { registerPairing } = await import('../pairingRegistry.ts');
registerPairing('a20-verify-owner');

const failures: string[] = [];
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`  PASS ${name}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL ${name}: ${msg}`);
  }
}

/** A full valid page (SEO pack, one h1, lang, alt, lazy image). */
function goodPage(body: string, headExtra = ''): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Test page</title><meta name="description" content="A test page."><meta property="og:title" content="Test page">${headExtra}</head><body><h1>Test page</h1><p>This is a real page with real visible text for testing.</p>${body}</body></html>`;
}

const realFetch = globalThis.fetch;

/** Fetch stub serving files from a session dir on disk, with realistic
 * static-serving content-types (mirrors test-media-phase.ts). */
function makeDiskStub(sessionId: string, sessionDir: string): typeof fetch {
  return ((url: string | URL): Promise<Response> => {
    const u = new URL(String(url));
    const rel = u.pathname.replace(new RegExp(`^/projects/${sessionId}/`), '');
    const file = path.join(sessionDir, rel);
    if (rel !== u.pathname && fs.existsSync(file) && fs.statSync(file).isFile()) {
      const buf = fs.readFileSync(file);
      const ct = rel.endsWith('.html') ? 'text/html'
        : rel.endsWith('.js') ? 'text/javascript'
        : rel.endsWith('.mjs') ? 'text/javascript'
        : rel.endsWith('.css') ? 'text/css'
        : /\.(png|jpe?g)$/i.test(rel) ? 'image/png'
        : rel.endsWith('.svg') ? 'image/svg+xml'
        : 'text/plain';
      return Promise.resolve(new Response(buf, { status: 200, headers: { 'content-type': ct, 'content-length': String(buf.length) } }));
    }
    return Promise.resolve(new Response('Not found', { status: 404 }));
  }) as typeof fetch;
}

// ---------------------------------------------------------------- H16
console.log('H16 — visible-text gate:');
await check('empty body has no visible text', () => {
  assert.equal(extractVisibleText('<!DOCTYPE html><html><body><div id="root"></div><script src="app.js"></script></body></html>'), '');
  assert.equal(hasHeadingOrParagraphText('<!DOCTYPE html><html><body><div id="root"></div></body></html>'), false);
});
await check('heading/paragraph with text counts as visible', () => {
  assert.equal(hasHeadingOrParagraphText('<h1>Hi</h1><p>Yo.</p>'), true);
  assert.equal(hasHeadingOrParagraphText('<h1></h1><p>   </p>'), false);
  assert.ok(extractVisibleText(goodPage('')).length >= 20, 'good page has >= 20 visible chars');
});
await check('JS-rendered shell fails checkPreviewPage (negative control)', async () => {
  const sessionId = 'sess-a20-h16';
  const sessionDir = path.join(tmpDir, 'projects', sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'app.js'), 'console.log("ok");', 'utf-8');
  const shell = '<!DOCTYPE html><html lang="en"><head><title>App</title><meta name="description" content="d"><meta property="og:title" content="App"></head><body><div id="root"></div><script src="./app.js"></script></body></html>';
  fs.writeFileSync(path.join(sessionDir, 'index.html'), shell, 'utf-8');
  (globalThis as { fetch: typeof fetch }).fetch = makeDiskStub(sessionId, sessionDir);
  try {
    const r = await checkPreviewPage(`http://127.0.0.1:3000/projects/${sessionId}/index.html`, `/projects/${sessionId}/index.html`, true);
    assert.equal(r.ok, false, 'shell must fail');
    assert.equal(r.hasVisibleText, false, 'shell has no visible text');
  } finally {
    globalThis.fetch = realFetch;
  }
});
await check('real page passes checkPreviewPage (positive control)', async () => {
  const sessionId = 'sess-a20-h16b';
  const sessionDir = path.join(tmpDir, 'projects', sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'index.html'), goodPage(''), 'utf-8');
  (globalThis as { fetch: typeof fetch }).fetch = makeDiskStub(sessionId, sessionDir);
  try {
    const r = await checkPreviewPage(`http://127.0.0.1:3000/projects/${sessionId}/index.html`, `/projects/${sessionId}/index.html`, true);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.hasVisibleText, true);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---------------------------------------------------------------- H18
console.log('H18 — asset content-type check:');
await check('image/js/css content-type rules', () => {
  assert.equal(assetContentTypeMismatch('hero.png', 'image/png'), null);
  assert.ok((assetContentTypeMismatch('hero.png', 'text/html') || '').includes('image'), 'png served as text/html must mismatch');
  assert.equal(assetContentTypeMismatch('app.js', 'text/javascript'), null);
  assert.equal(assetContentTypeMismatch('app.js', 'application/javascript'), null);
  assert.ok((assetContentTypeMismatch('app.js', 'text/html') || '').includes('JavaScript'), 'js served as text/html must mismatch');
  assert.equal(assetContentTypeMismatch('site.css', 'text/css'), null);
  assert.ok(assetContentTypeMismatch('site.css', 'text/html') !== null, 'css served as text/html must mismatch');
  assert.equal(assetContentTypeMismatch('hero.png', null), null, 'missing content-type is not a failure');
  assert.equal(assetContentTypeMismatch('data.json', 'text/html'), null, 'unchecked extensions are not flagged');
});
await check('image returning an HTML 200 is a broken asset (negative control)', async () => {
  const prevFetch = globalThis.fetch;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = ((url: unknown) => {
    const u = String(url);
    if (u.endsWith('/hero.png')) return Promise.resolve(new Response('<html><body>not found page</body></html>', { status: 200, headers: { 'content-type': 'text/html' } }));
    return Promise.resolve(new Response(goodPage('<img src="./hero.png" alt="hero" width="100" height="100" loading="lazy">')));
  });
  try {
    const r = await checkPreviewPage('http://127.0.0.1:3000/projects/x/index.html', '/projects/x/index.html', true);
    assert.equal(r.ok, false, 'HTML fallback for an image must fail');
    assert.ok(r.brokenAssets.some((b) => b.url.includes('hero.png') && String(b.status).includes('content-type mismatch')), `brokenAssets must name the mismatch: ${JSON.stringify(r.brokenAssets)}`);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

// ---------------------------------------------------------------- H19
console.log('H19 — visual-QA verdict parsing:');
await check('tolerant pass forms pass', () => {
  assert.deepEqual(parseVisualQAVerdict('PASS'), { passed: true, findings: '' });
  assert.deepEqual(parseVisualQAVerdict('PASSED'), { passed: true, findings: '' });
  assert.deepEqual(parseVisualQAVerdict('Pass: looks good'), { passed: true, findings: '' });
  assert.deepEqual(parseVisualQAVerdict('No defects found'), { passed: true, findings: '' });
  assert.deepEqual(parseVisualQAVerdict('No issues.'), { passed: true, findings: '' });
});
await check('PASS with a defect caveat fails with the finding', () => {
  const v = parseVisualQAVerdict('PASS, but the footer text is clipped');
  assert.equal(v.passed, false, 'caveat naming a defect must fail');
  assert.ok(v.findings.includes('clipped'), `finding kept: ${v.findings}`);
});
await check('ISSUES: fails with the marker stripped', () => {
  const v = parseVisualQAVerdict('ISSUES:\n- hero heading overlaps the nav button');
  assert.equal(v.passed, false);
  assert.ok(v.findings.includes('overlaps'));
  assert.ok(!v.findings.startsWith('ISSUES:'), 'ISSUES: marker must be stripped');
});
await check('empty verdict fails', () => {
  assert.equal(parseVisualQAVerdict('').passed, false);
});
await check('R2-P1-S11-M1: one negation governing two defect words still passes', () => {
  for (const v of [
    'PASS, no issues or problems',
    'PASS, no scrolling issues',
    'PASS, no defects or clipping',
    'PASS, nothing is broken',
    'PASS, free of defects',
    'PASS, no broken images or missing text',
  ]) {
    assert.deepEqual(parseVisualQAVerdict(v), { passed: true, findings: '' }, v);
  }
});
await check('R2-P1-S11-M1: a real defect after a negation still fails', () => {
  const v = parseVisualQAVerdict('PASS, no issues, but the footer is clipped');
  assert.equal(v.passed, false, 'caveat naming a defect must fail');
  assert.ok(v.findings.includes('clipped'), `finding kept: ${v.findings}`);
});
await check('R2-P2-S11-M1: comma-less contrast caveat after a negation still fails', () => {
  for (const v of [
    'PASS, no issues and footer clipped',
    'PASS, not clipped but broken',
    'PASS, no defects but hero broken',
    'PASS, not perfect but clipped',
  ]) {
    assert.equal(parseVisualQAVerdict(v).passed, false, v);
  }
});
await check('R2-P2-S11-L1: invisible / -free / isn\'t / never negations pass', () => {
  for (const v of [
    'PASS, no invisible text',
    'PASS, defect-free',
    'PASS, issue-free',
    "PASS, isn't broken",
    'PASS, never clipped',
  ]) {
    assert.deepEqual(parseVisualQAVerdict(v), { passed: true, findings: '' }, v);
  }
});
await check('R2-P1-S11-L1/L2: describeLiveView / visualQACheck throw on an empty image', async () => {
  for (const fn of [describeLiveView, visualQACheck]) {
    for (const bad of ['', '   ']) {
      let caught: unknown = null;
      try {
        await fn(bad, 'test task');
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof Error && /No image provided/.test(caught.message), `empty image must throw, got: ${String(caught)}`);
    }
  }
});

// ---------------------------------------------------------------- M35
console.log('M35 — placeholder scan:');
await check('extended markers fail', () => {
  for (const [label, html] of [
    ['TBD', '<p>Price TBD.</p>'],
    ['sample data', '<p>Sample data shown.</p>'],
    ['mock text', '<p>Mock text here.</p>'],
    ['example data', '<p>Example data only.</p>'],
    ['fake', '<p>Fake review text.</p>'],
    ['demo content', '<p>Demo content for now.</p>'],
    ['your text here', '<p>Your text here.</p>'],
    ['add your …', '<p>Add your …</p>'],
    ['John Doe', '<p>John Doe, manager.</p>'],
    ['123 Main St', '<p>123 Main St, Rangpur.</p>'],
    ['555 number', '<p>Call 555-123-4567.</p>'],
    ['$0.00 price', '<p>Price: $0.00</p>'],
  ] as Array<[string, string]>) {
    assert.ok(scanForPlaceholderMarkers(html).includes(label), `${label} must be flagged in ${html}`);
  }
});
await check('rendered undefined/NaN/[object Object] fail; code tokens do not', () => {
  assert.ok(scanForPlaceholderMarkers(goodPage('<p>Price: undefined</p>')).includes('undefined'), 'rendered undefined must fail');
  assert.ok(scanForPlaceholderMarkers(goodPage('<p>Total: NaN</p>')).includes('NaN'), 'rendered NaN must fail');
  assert.ok(scanForPlaceholderMarkers(goodPage('<p>[object Object]</p>')).includes('[object Object]'), 'rendered [object Object] must fail');
  assert.deepEqual(scanForPlaceholderMarkers('if (x === undefined) return;', { includeRendered: false }), [], 'undefined inside JS code must not fail');
  assert.deepEqual(scanForPlaceholderMarkers('var t = NaN;', { includeRendered: false }), [], 'NaN inside JS code must not fail');
  assert.deepEqual(scanForPlaceholderMarkers("if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;\n// never a fake map, only keyless embeds"), [], 'JS tokens + JS comments must not fail');
});
await check('HTML comments are stripped; TODO LIST heading is not a TODO', () => {
  assert.deepEqual(scanForPlaceholderMarkers('<!-- TODO: add pricing here -->'), [], 'invisible comment TODO must not fail');
  assert.deepEqual(scanForPlaceholderMarkers('<h1>TODO LIST</h1><p>Buy milk, call supplier.</p>'), [], 'legit TODO LIST heading must not fail');
  assert.ok(scanForPlaceholderMarkers('<p>TODO: finish the checkout</p>').includes('TODO'), 'visible TODO still fails');
  assert.deepEqual(scanForPlaceholderMarkers('<input placeholder="Search products...">'), [], 'placeholder attribute still does not fail');
});
await check('placeholders in a fetched .js body are flagged', async () => {
  const prevFetch = globalThis.fetch;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = ((url: unknown) => {
    const u = String(url);
    if (u.endsWith('/app.js')) return Promise.resolve(new Response('// TODO: finish this\nconsole.log("ok");', { status: 200, headers: { 'content-type': 'text/javascript' } }));
    return Promise.resolve(new Response(goodPage('<script src="./app.js"></script>')));
  });
  try {
    const r = await checkPreviewPage('http://127.0.0.1:3000/projects/x/index.html', '/projects/x/index.html', true);
    assert.equal(r.ok, false, 'TODO in a fetched .js body must fail the page');
    assert.ok(r.placeholderMarkers.includes('TODO'), `markers must include TODO: ${JSON.stringify(r.placeholderMarkers)}`);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

// ---------------------------------------------------------------- M36
console.log('M36 — a11y: img alt + inline-style contrast + skip note:');
await check('img without alt fails a11y (fail-closed)', () => {
  const issues = checkA11yOfHtml(goodPage('<img src="a.png">'));
  assert.ok(issues.some((i) => i.includes('without alt text')), `expected alt issue: ${JSON.stringify(issues)}`);
  assert.deepEqual(checkA11yOfHtml(goodPage('<img src="a.png" alt="A">')), [], 'img with alt passes a11y');
});
await check('inline style color on any element is contrast-checked', () => {
  const low = checkA11yOfHtml(goodPage('<p style="color:#777777">Faint text</p>', '').replace('<body>', '<body style="background-color:#ffffff">'));
  assert.ok(low.some((i) => i.includes('contrast') && i.includes('<p>')), `low-contrast <p> must fail: ${JSON.stringify(low)}`);
  const fine = checkA11yOfHtml(goodPage('<p style="color:#0f172a">Dark text</p>').replace('<body>', '<body style="background-color:#ffffff">'));
  assert.deepEqual(fine, [], 'dark-on-white inline color passes');
});
await check('white inline color inside a dark class-rule section is NOT a failure', () => {
  const html = '<!DOCTYPE html><html lang="en"><head><title>T</title><style>.cta-band{background:#0f172a;color:#fff}</style></head><body style="background-color:#f8fafc;color:#0f172a"><div class="cta-band"><h2 style="color:#fff">Order now</h2></div></body></html>';
  assert.deepEqual(checkA11yOfHtml(html), [], `white-on-dark section must pass: ${JSON.stringify(checkA11yOfHtml(html))}`);
  const bad = '<!DOCTYPE html><html lang="en"><head><title>T</title><style>.band{background:#f8fafc}</style></head><body style="background-color:#f8fafc;color:#0f172a"><div class="band"><h2 style="color:#fff">Order now</h2></div></body></html>';
  assert.ok(checkA11yOfHtml(bad).some((i) => i.includes('contrast')), 'white on a light class-rule section must still fail');
});
await check('contrast skip is recorded, not implied as passed', () => {
  assert.ok(a11yContrastNote(goodPage('')) !== null, 'Tailwind-class page must record a contrast skip');
  assert.equal(a11yContrastNote(goodPage('').replace('<body>', '<body style="color:#0f172a;background-color:#ffffff">')), null, 'declared colours mean contrast was checked');
});

// ---------------------------------------------------------------- M37
console.log('M37 — SEO gaps:');
await check('empty og:title fails; h1 in comment/script/template not counted', () => {
  const noOg = checkSeoOfHtml('<!DOCTYPE html><html><head><title>T</title><meta name="description" content="d"><meta property="og:title" content=""></head><body><h1>T</h1></body></html>');
  assert.ok(noOg.some((i) => i.includes('og:title')), `empty og:title must fail: ${JSON.stringify(noOg)}`);
  const hiddenH1 = checkSeoOfHtml('<!DOCTYPE html><html><head><title>T</title><meta name="description" content="d"><meta property="og:title" content="T"><script>var s = "<h1>fake</h1>";</script></head><body><!-- <h1>commented</h1> --><template><h1>template</h1></template><h1>Real</h1></body></html>');
  assert.deepEqual(hiddenH1, [], `comment/script/template h1 must not count: ${JSON.stringify(hiddenH1)}`);
});
await check('title with attributes is parsed by checkPreviewPage', async () => {
  const prevFetch = globalThis.fetch;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = (() =>
    Promise.resolve(new Response(goodPage('').replace('<title>Test page</title>', '<title lang="en">Test page</title>'))));
  try {
    const r = await checkPreviewPage('http://127.0.0.1:3000/projects/x/index.html', '/projects/x/index.html', false);
    assert.equal(r.title, 'Test page', `attributed title must parse, got ${JSON.stringify(r.title)}`);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

// ---------------------------------------------------------------- M38
console.log('M38 — multi-page coverage (recursive walk + counts):');
await check('nested pages are discovered; totals reported', async () => {
  const sessionId = 'sess-a20-m38';
  const sessionDir = path.join(tmpDir, 'projects', sessionId);
  fs.mkdirSync(path.join(sessionDir, 'sub', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'index.html'), goodPage(''), 'utf-8');
  fs.writeFileSync(path.join(sessionDir, 'about.html'), goodPage(''), 'utf-8');
  fs.writeFileSync(path.join(sessionDir, 'sub', 'nested.html'), goodPage(''), 'utf-8');
  fs.writeFileSync(path.join(sessionDir, 'sub', 'deep', 'more.html'), goodPage(''), 'utf-8');
  const found = await listSessionHtmlFiles(sessionDir);
  assert.deepEqual(found, ['index.html', 'about.html', 'sub/deep/more.html', 'sub/nested.html']);
  (globalThis as { fetch: typeof fetch }).fetch = makeDiskStub(sessionId, sessionDir);
  try {
    const res = await executeServerTool('verify_live_preview', { targetUrl: `http://127.0.0.1:3000/projects/${sessionId}/index.html`, checkAllPages: true }, () => {}, { sessionId }) as {
      ok: boolean; pages: Array<{ url: string; ok: boolean }>; pagesChecked: number; pagesTotal: number; uncheckedPages: string[];
    };
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.pagesTotal, 4, `4 pages total, got ${String(res.pagesTotal)}`);
    assert.equal(res.pagesChecked, 4, `all 4 checked, got ${String(res.pagesChecked)}`);
    assert.deepEqual(res.uncheckedPages, []);
    assert.ok(res.pages.some((p) => p.url === `/projects/${sessionId}/sub/nested.html`), 'nested page must be checked');
    assert.ok(res.pages.some((p) => p.url === `/projects/${sessionId}/sub/deep/more.html`), 'deeply nested page must be checked');
  } finally {
    globalThis.fetch = realFetch;
  }
});
await check('past the 25-page cap, unchecked pages are listed', async () => {
  const sessionId = 'sess-a20-m38cap';
  const sessionDir = path.join(tmpDir, 'projects', sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  for (let i = 0; i < 27; i++) {
    fs.writeFileSync(path.join(sessionDir, i === 0 ? 'index.html' : `p${String(i)}.html`), goodPage(''), 'utf-8');
  }
  (globalThis as { fetch: typeof fetch }).fetch = makeDiskStub(sessionId, sessionDir);
  try {
    const res = await executeServerTool('verify_live_preview', { targetUrl: `http://127.0.0.1:3000/projects/${sessionId}/index.html`, checkAllPages: true }, () => {}, { sessionId }) as {
      ok: boolean; pages: Array<{ url: string }>; pagesChecked: number; pagesTotal: number; uncheckedPages: string[];
    };
    assert.equal(res.pagesTotal, 27);
    assert.equal(res.pagesChecked, 26, `1 main + 25 capped, got ${String(res.pagesChecked)}`);
    assert.equal(res.uncheckedPages.length, 1, `1 unchecked page listed, got ${JSON.stringify(res.uncheckedPages)}`);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---------------------------------------------------------------- M39
console.log('M39 — verify session ownership:');
await check('cross-session target refused; own session allowed', () => {
  assert.ok(verifyPreviewTargetRefusal('/projects/victim-session/index.html', { sessionId: 'my-session' }) !== null, 'victim session must be refused');
  assert.equal(verifyPreviewTargetRefusal('/projects/my-session/index.html', { sessionId: 'my-session' }), null);
  assert.equal(verifyPreviewTargetRefusal('/projects/my-session/sub/page.html', { sessionId: 'my-session' }), null);
  assert.equal(verifyPreviewTargetRefusal('/projects/victim-session/index.html'), null, 'no session id means legacy (no check)');
  assert.ok(verifyPreviewTargetRefusal('/projects/index.html', { sessionId: 'my-session' }) !== null, 'session-less target refused when a session is present');
  assert.ok(verifyPreviewTargetRefusal('http://127.0.0.1:3000/projects/victim-session/index.html', { sessionId: 'my-session' }) !== null, 'absolute cross-session URL refused');
});

// ---------------------------------------------------------------- L39
console.log('L39 — htmlBytes is bytes, not chars:');
await check('Bengali page reports byte length', async () => {
  const prevFetch = globalThis.fetch;
  const bn = goodPage('<p>আমি একজন ছোট ব্যবসায়ী। রংপুর থেকে কাজ করি।</p>');
  (globalThis as unknown as { fetch: typeof fetch }).fetch = (() => Promise.resolve(new Response(bn)));
  try {
    const r = await checkPreviewPage('http://127.0.0.1:3000/projects/x/index.html', '/projects/x/index.html', false);
    assert.equal(r.htmlBytes, Buffer.byteLength(bn, 'utf-8'), `htmlBytes must be byte length, got ${String(r.htmlBytes)}`);
    assert.ok(r.htmlBytes > bn.length, 'byte length must exceed char length for Bengali text');
  } finally {
    globalThis.fetch = prevFetch;
  }
});

// ---------------------------------------------------------------- L41
console.log('L41 — Live Canvas Ready marker:');
await check('server comment marker flags; bare string in text does not', async () => {
  const prevFetch = globalThis.fetch;
  const withMarker = goodPage('<!-- nexus-built-in-ready-page -->');
  const bareString = goodPage('<p>The nexus-built-in-ready-page string appears here.</p>');
  (globalThis as unknown as { fetch: typeof fetch }).fetch = ((url: unknown) =>
    Promise.resolve(new Response(String(url).includes('marker') ? withMarker : bareString)));
  try {
    const flagged = await checkPreviewPage('http://127.0.0.1:3000/projects/x/marker.html', '/projects/x/marker.html', false);
    assert.equal(flagged.isBuiltInReadyPage, true, 'server comment marker must flag');
    assert.equal(flagged.ok, false, 'placeholder page must fail');
    const notFlagged = await checkPreviewPage('http://127.0.0.1:3000/projects/x/text.html', '/projects/x/text.html', false);
    assert.equal(notFlagged.isBuiltInReadyPage, false, 'bare string in text must not flag');
  } finally {
    globalThis.fetch = prevFetch;
  }
});
await check('server-side marker string is pinned to this check', () => {
  // Fails if the server-side marker changes without updating the check.
  const serverSrc = fs.readFileSync(path.join(repoRoot, 'server.ts'), 'utf-8');
  assert.ok(serverSrc.includes('<!-- nexus-built-in-ready-page -->'), 'server.ts must still emit the exact marker comment this check matches');
});

// ---------------------------------------------------------------- L42
console.log('L42 — page-body size cap:');
await check('page body past 5 MB fails instead of buffering unbounded', async () => {
  const prevFetch = globalThis.fetch;
  const huge = `<!DOCTYPE html><html><head><title>Big</title></head><body><p>${'x'.repeat(6 * 1024 * 1024)}</p></body></html>`;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = (() => Promise.resolve(new Response(huge)));
  try {
    await assert.rejects(checkPreviewPage('http://127.0.0.1:3000/projects/x/index.html', '/projects/x/index.html', false), /size cap/);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

// ---------------------------------------------------------------- L43
console.log('L43 — CSS-sized images in perf:');
await check('aspect-ratio / class sizing counts as dimensioned', () => {
  const aspectClass = checkPerfOfHtml(goodPage('<img src="a.png" alt="a" class="w-full aspect-[16/9]" loading="lazy">'), []);
  assert.equal(aspectClass.numbers.imagesMissingDimensions, 0, 'Tailwind aspect-* class must count as sized');
  const aspectStyle = checkPerfOfHtml(goodPage('<img src="a.png" alt="a" style="aspect-ratio: 16/9" loading="lazy">'), []);
  assert.equal(aspectStyle.numbers.imagesMissingDimensions, 0, 'inline aspect-ratio must count as sized');
  const bare = checkPerfOfHtml(goodPage('<img src="a.png" alt="a" loading="lazy">'), []);
  assert.equal(bare.numbers.imagesMissingDimensions, 1, 'unsized img is still flagged');
});

// ---------------------------------------------------------------- L44
console.log('L44 — ESM import in a classic script + import targets:');
await check('top-level import/export detection', () => {
  assert.equal(hasTopLevelEsmSyntax("import { x } from './helper.js';\nconsole.log(x);"), true);
  assert.equal(hasTopLevelEsmSyntax("import './side.js';"), true);
  assert.equal(hasTopLevelEsmSyntax('export const x = 1;'), true);
  assert.equal(hasTopLevelEsmSyntax("import('./lazy.js').then(m => m.go());"), false, 'dynamic import() is valid in classic scripts');
  assert.equal(hasTopLevelEsmSyntax('console.log(import.meta.url);'), false, 'import.meta is valid in classic scripts');
  assert.equal(hasTopLevelEsmSyntax('const s = "import x from y";'), false, 'import inside a string must not match');
  assert.equal(hasTopLevelEsmSyntax("console.log('ok');"), false);
});
await check('import specifier collection', () => {
  assert.deepEqual(collectJsImportSpecifiers("import { a } from './a.js';\nimport b from '../b.js';\nimport('x');\nimport def from 'react';\nexport * from '/c.js';").sort(), ['../b.js', './a.js', '/c.js']);
});
await check('classic .js with a top-level import fails; module .js does not', async () => {
  const prevFetch = globalThis.fetch;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = ((url: unknown) => {
    const u = String(url);
    if (u.endsWith('/app.js')) return Promise.resolve(new Response("import { x } from './helper.js';\nconsole.log(x);", { status: 200, headers: { 'content-type': 'text/javascript' } }));
    if (u.endsWith('/helper.js')) return Promise.resolve(new Response('export const x = 1;', { status: 200, headers: { 'content-type': 'text/javascript' } }));
    if (u.includes('module')) return Promise.resolve(new Response(goodPage('<script type="module" src="./app.js"></script>')));
    return Promise.resolve(new Response(goodPage('<script src="./app.js"></script>')));
  });
  try {
    const classic = await checkPreviewPage('http://127.0.0.1:3000/projects/x/index.html', '/projects/x/index.html', true);
    assert.equal(classic.ok, false, 'classic script with import must fail');
    assert.ok(classic.jsSyntaxErrors.some((e) => e.url.includes('app.js')), `classic import must be named: ${JSON.stringify(classic.jsSyntaxErrors)}`);
    const mod = await checkPreviewPage('http://127.0.0.1:3000/projects/x/module.html', '/projects/x/module.html', true);
    assert.equal(mod.ok, true, `module script with import must pass: ${JSON.stringify(mod)}`);
  } finally {
    globalThis.fetch = prevFetch;
  }
});
await check('missing import target is a broken asset', async () => {
  const prevFetch = globalThis.fetch;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = ((url: unknown) => {
    const u = String(url);
    if (u.endsWith('/app.js')) return Promise.resolve(new Response("import { x } from './missing.js';\nconsole.log(x);", { status: 200, headers: { 'content-type': 'text/javascript' } }));
    if (u.endsWith('/missing.js')) return Promise.resolve(new Response('Not found', { status: 404 }));
    return Promise.resolve(new Response(goodPage('<script type="module" src="./app.js"></script>')));
  });
  try {
    const r = await checkPreviewPage('http://127.0.0.1:3000/projects/x/index.html', '/projects/x/index.html', true);
    assert.equal(r.ok, false, 'missing import target must fail');
    assert.ok(r.brokenAssets.some((b) => b.url.includes('missing.js')), `brokenAssets must name missing.js: ${JSON.stringify(r.brokenAssets)}`);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

// ---------------------------------------------------------------- M42
console.log('M42 — SEO/perf advisory in the single-page success brief:');
const noEvent = () => {};
await check('single-page success brief carries SEO/perf issues as advisory', async () => {
  const sessionId = 'sess-a20-m42';
  const sessionDir = path.join(tmpDir, 'projects', sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  // Good page except: no meta description, no og:title, one oversized
  // local image (perf issue) — all report-only in single-page mode.
  const page = '<!DOCTYPE html><html lang="en"><head><title>Shop</title></head><body><h1>Shop</h1><p>Real shop page with real visible text for testing.</p><img src="./big.png" alt="Big" width="100" height="100" loading="lazy"></body></html>';
  fs.writeFileSync(path.join(sessionDir, 'index.html'), page, 'utf-8');
  fs.writeFileSync(path.join(sessionDir, 'big.png'), Buffer.alloc(600 * 1024, 0));
  (globalThis as { fetch: typeof fetch }).fetch = makeDiskStub(sessionId, sessionDir);
  try {
    const r = await verifyBuiltSite(`/projects/${sessionId}/index.html`, noEvent, { sessionId });
    assert.equal(r.ok, true, `single-page mode stays report-only: ${r.brief}`);
    assert.ok(r.brief.includes('Advisory'), `success brief must carry the advisory: ${r.brief}`);
    assert.ok(r.brief.includes('missing meta description'), `advisory must name the SEO issue: ${r.brief}`);
    assert.ok(r.brief.includes('oversized image'), `advisory must name the perf issue: ${r.brief}`);
    // Negative control: a fully clean page has no advisory. It declares
    // body colours so the contrast-skip note does not fire either.
    fs.writeFileSync(path.join(sessionDir, 'index.html'), goodPage('').replace('<body>', '<body style="color:#0f172a;background-color:#ffffff">'), 'utf-8');
    const clean = await verifyBuiltSite(`/projects/${sessionId}/index.html`, noEvent, { sessionId });
    assert.equal(clean.ok, true, clean.brief);
    assert.ok(!clean.brief.includes('missing meta description') && !clean.brief.includes('oversized image'), `clean page must have no SEO/perf advisory: ${clean.brief}`);
  } finally {
    globalThis.fetch = realFetch;
  }
});
await check('visual-QA skip is reported on the verify result (M41 channel)', async () => {
  const sessionId = 'sess-a20-m41b';
  const sessionDir = path.join(tmpDir, 'projects', sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'index.html'), goodPage(''), 'utf-8');
  (globalThis as { fetch: typeof fetch }).fetch = makeDiskStub(sessionId, sessionDir);
  try {
    // No origin / no worker env here: visual QA cannot run.
    const r = await verifyBuiltSite(`/projects/${sessionId}/index.html`, noEvent, { sessionId });
    // R1 H2, NARROWED (2026-12-03 audit, refined by F-03): a skipped
    // visual QA fails verification only when a public URL exists but QA
    // still did not run. Here there is NO public URL at all, so visual
    // QA is structurally unavailable — the deterministic checks are the
    // verification and the turn passes, BUT the skip is still reported,
    // not hidden: the reason travels on its own channel
    // (visualQaSkipped) and the brief names it. (The absolute H2
    // reading — skip always fails — made every no-URL verification
    // fail forever, so the loop never reached its reviewer; see
    // test-r1-verify-deploy F-03. Production always has a public URL,
    // so the H2 failure still applies where it matters.)
    assert.equal(r.ok, true, r.brief);
    assert.ok(r.visualQaSkipped !== undefined && r.visualQaSkipped.includes('no public URL'), `skip reason must be reported: ${JSON.stringify(r.visualQaSkipped)}`);
    assert.ok(r.brief.includes('visual QA skipped'), `failure brief must name the skip: ${r.brief}`);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ------------------------------------------------------- M41 + L40
console.log('M41/L40 — visual QA independence, retry, bullet-boundary truncation:');
await check('findings truncate at a bullet boundary, not mid-bullet', () => {
  const bullets = Array.from({ length: 30 }, (_, i) => `- defect number ${String(i)} in the hero section is badly clipped and overlapping`).join('\n');
  const cut = truncateFindingsAtBullet(bullets, 500);
  assert.ok(cut.length <= 520, `truncated length ${String(cut.length)}`);
  assert.ok(!cut.endsWith('clipped and overlapping'.slice(0, 5)) || cut.includes('\n…[truncated]'), 'must end at a boundary + marker');
  const lastLine = cut.split('\n').at(-2) || '';
  assert.ok(lastLine.startsWith('- ') || lastLine === '…[truncated]', `last full line must be a complete bullet: ${lastLine}`);
  assert.ok(cut.endsWith('…[truncated]'), 'truncation marker present');
});

const FAKE_JPEG_B64 =
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AvwH/2Q==';

// Stub fetch for runVisualQA: worker screenshot endpoint (desktop vs
// mobile by the viewport in the posted body) + the Gemini vision
// endpoint. Screenshot behaviour is scripted per test.
function makeVisualStub(opts: {
  desktop: 'ok' | 'fail' | 'fail-once';
  mobile: 'ok' | 'fail';
  visionText: string;
  counts: { screenshot: { desktop: number; mobile: number }; vision: number };
}): typeof fetch {
  let desktopFailsLeft = opts.desktop === 'fail-once' ? 1 : 0;
  return ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('https://worker.test/api/screenshot')) {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
      const isMobile = body.viewport !== undefined;
      if (isMobile) {
        opts.counts.screenshot.mobile++;
        if (opts.mobile === 'fail') return Promise.resolve(new Response('worker exploded', { status: 500 }));
        return Promise.resolve(new Response(JSON.stringify({ jpegBase64: FAKE_JPEG_B64, width: 360, height: 800 }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      opts.counts.screenshot.desktop++;
      if (opts.desktop === 'fail') return Promise.resolve(new Response('worker exploded', { status: 500 }));
      if (desktopFailsLeft > 0) {
        desktopFailsLeft--;
        return Promise.resolve(new Response('worker exploded', { status: 500 }));
      }
      return Promise.resolve(new Response(JSON.stringify({ jpegBase64: FAKE_JPEG_B64, width: 1280, height: 800 }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    if (url.startsWith('https://generativelanguage.googleapis.com/v1beta/openai/')) {
      if (url.includes('/models')) {
        return Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      opts.counts.vision++;
      return Promise.resolve(new Response(JSON.stringify({
        choices: [{ message: { content: opts.visionText }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1100, completion_tokens: 25, total_tokens: 1125 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    return Promise.reject(new Error(`Unexpected fetch: ${url}`));
  });
}

process.env.BROWSER_WORKER_URL = 'https://worker.test';
process.env.BROWSER_WORKER_KEY = 'fake-key-for-a20-verify-only';

await check('desktop fails but mobile still runs (independent passes)', async () => {
  const counts = { screenshot: { desktop: 0, mobile: 0 }, vision: 0 };
  (globalThis as { fetch: typeof fetch }).fetch = makeVisualStub({ desktop: 'fail', mobile: 'ok', visionText: 'PASS', counts });
  try {
    const r = await runVisualQA('/projects/proof/index.html', noEvent, { sessionId: 'proof', pairingId: 'a20-verify-owner', origin: 'https://site.test' });
    assert.equal(r.ran, true, 'mobile ran, so QA ran');
    assert.equal(r.passed, true, 'mobile passed');
    assert.equal(counts.screenshot.mobile, 1, 'mobile pass must run even when desktop fails');
    assert.ok(r.skippedReasons.some((s) => s.includes('desktop')), `desktop skip recorded: ${JSON.stringify(r.skippedReasons)}`);
  } finally {
    globalThis.fetch = realFetch;
  }
});
await check('a failed pass is retried once', async () => {
  const counts = { screenshot: { desktop: 0, mobile: 0 }, vision: 0 };
  (globalThis as { fetch: typeof fetch }).fetch = makeVisualStub({ desktop: 'fail-once', mobile: 'ok', visionText: 'PASS', counts });
  try {
    const r = await runVisualQA('/projects/proof/index.html', noEvent, { sessionId: 'proof', pairingId: 'a20-verify-owner', origin: 'https://site.test' });
    assert.equal(r.ran, true);
    assert.equal(r.passed, true, 'retry must recover the desktop pass');
    assert.equal(counts.screenshot.desktop, 2, `desktop screenshot attempted twice, got ${String(counts.screenshot.desktop)}`);
    assert.equal(counts.vision, 2, 'both passes vision-checked');
    assert.deepEqual(r.skippedReasons, []);
  } finally {
    globalThis.fetch = realFetch;
  }
});
await check('both passes failing is an honest skip, not a pass', async () => {
  const counts = { screenshot: { desktop: 0, mobile: 0 }, vision: 0 };
  (globalThis as { fetch: typeof fetch }).fetch = makeVisualStub({ desktop: 'fail', mobile: 'fail', visionText: 'PASS', counts });
  try {
    const r = await runVisualQA('/projects/proof/index.html', noEvent, { sessionId: 'proof', pairingId: 'a20-verify-owner', origin: 'https://site.test' });
    assert.equal(r.ran, false);
    assert.equal(r.passed, false, 'a skip is never a pass');
    assert.ok(r.brief.includes('visual QA skipped'), `brief names the skip: ${r.brief}`);
    assert.equal(r.skippedReasons.length, 2, 'both pass reasons recorded');
    assert.equal(counts.vision, 0, 'no vision call when no screenshot ran');
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---------------------------------------------------------------- done
if (failures.length > 0) {
  console.error(`\n${String(failures.length)} check(s) failed:`);
  for (const f of failures) console.error(` - ${f}`);
  process.exit(1);
}
console.log('\nAll a20-verify checks passed.');
