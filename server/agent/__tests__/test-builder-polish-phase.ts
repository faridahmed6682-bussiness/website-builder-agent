/**
 * Builder-polish phase 6 tests (front-end only):
 *  (a) starters — news + gym exist in STATIC_TEMPLATES, are complete
 *      HTML docs, carry no fake phone, no placeholder markers, no
 *      lorem/TODO; older starters are untouched.
 *  (b) starters pass verify as-is — checkSeoOfHtml / checkA11yOfHtml /
 *      checkPerfOfHtml all empty on EVERY starter's every shipped
 *      .html page; negative controls (no description fails SEO, img
 *      without alt fails SEO, unlabeled input fails a11y, oversized
 *      image fails perf).
 *  (c) checkpoint history pure helpers — key shape, label from the last
 *      user message (40-char truncate, fallback, model/empty skipped),
 *      prune newest-first capped at 10 without mutating the input.
 *  (d) share URL — session-scoped absolute URL; the shared
 *      /projects/index.html fallback and no-session both yield null
 *      (honest empty state, never a QR for a placeholder).
 *  (e) QR — qrcode.toDataURL returns a real PNG data URL (PNG magic
 *      bytes present) and differs per URL.
 *  (f) deploy smoke — the news starter deploys through deployHtmlFile
 *      and lands on disk as a complete page.
 *
 * Repo style: standalone `npx tsx server/agent/__tests__/test-builder-polish-phase.ts`,
 * node:assert, temp cwd, stubbed global fetch. Run from the repo root.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import QRCode from 'qrcode';

// Env is read at call time by some imported modules — set inert test values
// before the imports (same pattern as test-media-phase.ts).
process.env.SERVER_AUTH_TOKEN = 'test-server-token';
process.env.GITHUB_TOKEN = 'test-github-token';
process.env.RENDER_API_KEY = 'test-render-key';
process.env.NODE_ENV = 'test';
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;

// Temp cwd with a real projects/ dir. chdir BEFORE importing: deployHtmlFile
// resolves paths from process.cwd() at call time.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'polish-phase-'));
fs.mkdirSync(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

const { deployHtmlFile } = await import('../websiteDeployer.js');
const { scanForPlaceholderMarkers, checkA11yOfHtml, checkPerfOfHtml, checkSeoOfHtml } = await import('../geminiService.js');
const { STATIC_TEMPLATES, getTemplateById, isCompleteHtml } = await import('../../../src/lib/templates.ts');
const {
  checkpointHistoryKey,
  checkpointLabelFor,
  pruneCheckpointHistory,
  CHECKPOINT_HISTORY_CAP,
} = await import('../../../src/lib/db.ts');
const { buildPreviewShareUrl } = await import('../../../src/lib/share.ts');

const FAKE_PHONE_PATTERNS = ['01700-000000', '01700000000', 'wa.me/8801700000000'];

// ---------------------------------------------------------------- (a)
const news = getTemplateById('news');
const gym = getTemplateById('gym');
assert.ok(news, 'news starter must exist');
assert.ok(gym, 'gym starter must exist');
assert.equal(news.kind, 'News');
assert.equal(gym.kind, 'Gym');
// Older starters are untouched.
for (const id of ['landing', 'portfolio', 'shop', 'restaurant', 'salon', 'blog', 'business', 'gallery']) {
  assert.ok(getTemplateById(id), `${id} starter must still exist`);
}
assert.ok(STATIC_TEMPLATES.length >= 16, `expected at least 16 starters, got ${String(STATIC_TEMPLATES.length)}`);

for (const [name, tpl] of [['news', news], ['gym', gym]] as const) {
  assert.ok(isCompleteHtml(tpl.html), `${name} must be a complete HTML document`);
  assert.ok(tpl.html.includes('<html lang="bn">'), `${name} must declare lang="bn"`);
  assert.ok(tpl.html.includes('<meta name="description"'), `${name} must carry a meta description`);
  assert.ok(tpl.html.includes('og:title'), `${name} must carry og:title`);
  assert.equal((tpl.html.match(/<h1/g) || []).length, 1, `${name} must have exactly one h1`);
  assert.deepEqual(scanForPlaceholderMarkers(tpl.html), [], `${name} must have no placeholder markers`);
  assert.ok(!/lorem ipsum/i.test(tpl.html), `${name} must have no lorem ipsum`);
  assert.ok(!/TODO|FIXME/.test(tpl.html), `${name} must have no TODO/FIXME`);
  for (const fake of FAKE_PHONE_PATTERNS) {
    assert.ok(!tpl.html.includes(fake), `${name} must not contain fake phone ${fake}`);
  }
  assert.ok(!tpl.html.includes('<img'), `${name} uses no images (no alt/dimension risk)`);
  assert.ok(!tpl.html.includes('<input'), `${name} uses no inputs (no label risk)`);
}

// Fake-number cleanup (2026-12-02): EVERY starter ships without the fake
// number — not just the new ones. Regression guard for the cleanup pass.
for (const tpl of STATIC_TEMPLATES) {
  for (const fake of FAKE_PHONE_PATTERNS) {
    assert.ok(!tpl.html.includes(fake), `${tpl.id} must not contain fake phone ${fake}`);
  }
  assert.ok(!tpl.html.includes('০১৭০০-০০০০০০'), `${tpl.id} must not contain fake phone ০১৭০০-০০০০০০`);
}

// ---------------------------------------------------------------- (b)
// R1 S06 F-03: EVERY shipped starter passes verify as-is — not just
// news/gym (the 10 legacy single-page starters used to fail SEO, and
// salon/tuition/event/coming-soon also failed a11y). Multi-page
// starters check every shipped .html page; non-HTML files are not
// pages and are skipped.
for (const tpl of STATIC_TEMPLATES) {
  const pages = (tpl.files ?? [{ path: 'index.html', html: tpl.html }]).filter((f) => f.path.endsWith('.html'));
  assert.ok(pages.length >= 1, `${tpl.id} must ship at least one .html page`);
  for (const page of pages) {
    assert.deepEqual(checkSeoOfHtml(page.html), [], `${tpl.id}/${page.path} must pass SEO as-is`);
    assert.deepEqual(checkA11yOfHtml(page.html), [], `${tpl.id}/${page.path} must pass a11y as-is`);
    assert.deepEqual(checkPerfOfHtml(page.html, []).issues, [], `${tpl.id}/${page.path} must pass perf as-is`);
  }
}
// Negative controls — the checks really catch the problems.
const noDescription = '<!DOCTYPE html><html lang="bn"><head><title>T</title></head><body><h1>T</h1><p>x</p></body></html>';
assert.ok(checkSeoOfHtml(noDescription).length > 0, 'missing description must fail SEO');
const imgNoAlt = '<!DOCTYPE html><html lang="bn"><head><title>T</title><meta name="description" content="d"><meta property="og:title" content="T"></head><body><h1>T</h1><img src="a.png"></body></html>';
assert.ok(checkSeoOfHtml(imgNoAlt).length > 0, 'img without alt must fail SEO');
const unlabeledInput = '<!DOCTYPE html><html lang="bn"><head><title>T</title></head><body><h1>T</h1><input type="text"></body></html>';
assert.ok(checkA11yOfHtml(unlabeledInput).length > 0, 'unlabeled input must fail a11y');
const oversizedImage = '<!DOCTYPE html><html lang="bn"><head><title>T</title></head><body><h1>T</h1></body></html>';
assert.ok(
  checkPerfOfHtml(oversizedImage, [{ url: 'big.jpg', bytes: 600 * 1024 }]).issues.length > 0,
  '600 KB image must fail perf',
);

// ---------------------------------------------------------------- (c)
assert.match(checkpointHistoryKey('sess-1', 123), /^sess-1::123::[a-z0-9]+$/, 'B20-L2 random suffix');
assert.equal(CHECKPOINT_HISTORY_CAP, 10);
const labelMsgs = (texts: Array<{ role: string; text: string }>) =>
  texts.map((m) => ({ role: m.role, parts: [{ text: m.text }] }));
assert.equal(
  checkpointLabelFor(labelMsgs([{ role: 'user', text: 'আমার দোকানের ওয়েবসাইট বানাও' }])),
  'আমার দোকানের ওয়েবসাইট বানাও',
);
assert.equal(
  checkpointLabelFor(labelMsgs([
    { role: 'user', text: 'প্রথমে দোকান বানাও তারপর ব্লগ যোগ করো এবং রং বদলে দাও' },
    { role: 'model', text: 'হয়ে গেছে' },
  ])),
  'প্রথমে দোকান বানাও তারপর ব্লগ যোগ করো এব…',
);
assert.equal(
  checkpointLabelFor(labelMsgs([{ role: 'model', text: 'only a model message' }])),
  'চেকপয়েন্ট',
);
assert.equal(checkpointLabelFor([]), 'চেকপয়েন্ট');
assert.equal(
  checkpointLabelFor(labelMsgs([{ role: 'user', text: '   ' }, { role: 'user', text: 'ব্লগ বানাও' }])),
  'ব্লগ বানাও',
);
const mkEntry = (savedAt: number) => ({
  key: checkpointHistoryKey('s', savedAt),
  sessionId: 's',
  savedAt,
  label: `entry ${String(savedAt)}`,
  messages: [],
  currentSessionHtml: null,
  modifiedFiles: [],
  actionSteps: [],
});
const twelve = Array.from({ length: 12 }, (_, i) => mkEntry(1000 + i));
const pruned = pruneCheckpointHistory(twelve);
assert.equal(pruned.length, 10, 'history caps at 10');
assert.equal(pruned[0].savedAt, 1011, 'newest first');
assert.equal(pruned[9].savedAt, 1002, 'oldest kept is the 10th newest');
assert.equal(twelve.length, 12, 'prune must not mutate the input');
assert.deepEqual(pruneCheckpointHistory([], 5), [], 'empty history stays empty');
assert.equal(pruneCheckpointHistory(twelve, 3).length, 3, 'explicit cap respected');

// ---------------------------------------------------------------- (d)
const origin = 'https://website-builder-agent-1vp3.onrender.com';
assert.equal(
  buildPreviewShareUrl(origin, '/projects/sess-9/index.html', 'sess-9'),
  `${origin}/projects/sess-9/index.html`,
);
assert.equal(
  buildPreviewShareUrl(origin, '/projects/index.html', 'sess-9'),
  `${origin}/projects/sess-9/index.html`,
  'shared fallback resolves to the session URL',
);
assert.equal(
  buildPreviewShareUrl(origin, '', 'sess-9'),
  `${origin}/projects/sess-9/index.html`,
  'empty preview path resolves to the session URL',
);
assert.equal(
  buildPreviewShareUrl(origin, 'https://example.com/deployed/', 'sess-9'),
  'https://example.com/deployed/',
  'absolute deployed URL passes through',
);
assert.equal(
  buildPreviewShareUrl(`${origin}/`, '/projects/sess-9/index.html', 'sess-9'),
  `${origin}/projects/sess-9/index.html`,
  'trailing-slash origin must not double the slash',
);
assert.equal(buildPreviewShareUrl(origin, '/projects/sess-9/index.html', null), null, 'no session → null');
assert.equal(buildPreviewShareUrl(origin, '/projects/index.html', null), null, 'no session + fallback → null');

// ---------------------------------------------------------------- (e)
const qrA = await QRCode.toDataURL('https://website-builder-agent-1vp3.onrender.com/projects/sess-9/index.html', { width: 200, margin: 1 });
assert.ok(qrA.startsWith('data:image/png;base64,iVBORw0KGgo'), 'QR must be a real PNG data URL');
assert.ok(qrA.length > 1000, 'QR data URL must carry real image bytes');
const qrB = await QRCode.toDataURL('https://website-builder-agent-1vp3.onrender.com/projects/other/index.html', { width: 200, margin: 1 });
assert.notEqual(qrA, qrB, 'different URLs must give different QR codes');

// ---------------------------------------------------------------- (f)
const deployed = await deployHtmlFile(news.html, 'news-starter-test');
assert.ok(deployed.success, 'news starter must deploy');
assert.equal(deployed.path, 'projects/news-starter-test/index.html');
const indexOnDisk = fs.readFileSync(path.join(tmpDir, 'projects', 'news-starter-test', 'index.html'), 'utf8');
assert.ok(indexOnDisk.includes('রংপুর বার্তা'), 'deployed news starter must keep its content');
assert.ok(isCompleteHtml(indexOnDisk), 'deployed news starter must stay a complete document');

console.log('test-builder-polish-phase: ALL PASS');
