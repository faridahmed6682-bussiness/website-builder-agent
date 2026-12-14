/**
 * Media phase 5 tests (front-end only, multi-page gallery + quality):
 *  (a) template wiring — gallery entry has 5 files, no fake phone, no
 *      placeholder markers, photos JSON matches the seeds, skill
 *      bd-media-frontend resolves; section library (8 sections) renders
 *      valid HTML with no placeholders, no invented quotes, real prices,
 *      empty video ID; theme + video-facade snippets are clean.
 *  (b) deploy + sitemap lists the gallery pages (index as root).
 *  (c) pure checks — checkA11yOfHtml / checkPerfOfHtml / checkSeoOfHtml:
 *      good page passes; missing lang, unlabeled input, unnamed button
 *      and low contrast fail a11y (wrapping/<label for>/aria-label pass,
 *      hidden/submit inputs skipped, undeclared colours skipped);
 *      oversized image, sync head script, missing dimensions/loading
 *      and >1 MB weight fail perf (Tailwind CDN exempt, defer exempt).
 *  (d) verify_live_preview checkAllPages on the good gallery pages
 *      passes with a11y/perf empty and real numbers; broken pages fail
 *      with the right finding (img without alt via SEO, unlabeled
 *      input / missing lang / low contrast via a11y — also in
 *      single-page mode, fail-closed — oversized image / sync head
 *      script / missing dimensions / >1 MB via perf).
 *  (e) gallery.js in node:vm with a real window.localStorage stub +
 *      a small DOM stub — grid renders 6 photos, filter to সমুদ্র
 *      shows 2, lightbox opens + ArrowRight/ArrowLeft move + Tab is
 *      trapped + Escape closes and returns focus, theme toggle
 *      persists across a script reload; video facade does nothing with
 *      an empty video ID and swaps in the iframe with a real one;
 *      the theme-toggle snippet toggles data-theme.
 *
 * Repo style: standalone `npx tsx server/agent/__tests__/test-media-phase.ts`,
 * node:assert, temp cwd, stubbed global fetch. Run from the repo root.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

// Env is read at call time by some imported modules — set inert test values
// before the imports (same pattern as test-fresh-session-isolation.ts).
process.env.SERVER_AUTH_TOKEN = 'test-token';
process.env.GITHUB_TOKEN = 'test-token';
process.env.RENDER_API_KEY = 'test-token';
process.env.NODE_ENV = 'test';
// Sitemap must be skipped when no base URL is known.
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;

// Temp cwd with a real projects/ dir. chdir BEFORE importing: deployHtmlFile
// resolves paths from process.cwd() at call time.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-phase-'));
fs.mkdirSync(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

const { deployHtmlFile } = await import('../websiteDeployer.js');
const { executeServerTool, scanForPlaceholderMarkers, checkA11yOfHtml, checkPerfOfHtml, checkSeoOfHtml } = await import('../geminiService.js');
const { STATIC_TEMPLATES } = await import('../../../src/lib/templates.ts');
const { GALLERY_JS, GALLERY_FILES, GALLERY_PHOTOS, GALLERY_PHOTOS_JSON, SECTION_LIBRARY, THEME_TOGGLE_SNIPPET, VIDEO_FACADE_JS } = await import('../../../src/lib/mediaTemplate.ts');
const { getSkillByName, matchSkillsForPrompt } = await import('../skillsRegistry.js');

// ---------------------------------------------------------------- (a)
const gallery = STATIC_TEMPLATES.find((t: { id: string }) => t.id === 'gallery');
assert.ok(gallery, 'gallery template exists');
assert.ok(Array.isArray(gallery.files) && gallery.files.length === 5, `gallery has 5 files, got ${String(gallery.files?.length)}`);
for (const f of gallery.files as Array<{ path: string; html: string }>) {
  assert.ok(!f.html.includes('8801700000000'), `${f.path} has no hardcoded WhatsApp number`);
  assert.ok(!f.html.includes('০১৭০০-০০০০০০'), `${f.path} has no fake phone`);
  assert.deepEqual(scanForPlaceholderMarkers(f.html), [], `${f.path} has no placeholder markers`);
}
const photosJson = JSON.parse(GALLERY_PHOTOS_JSON) as Array<{ id: string }>;
assert.equal(photosJson.length, 6, 'photos JSON carries the 6 seed photos');
assert.deepEqual(
  photosJson.map((p) => p.id),
  (GALLERY_PHOTOS as Array<{ id: string }>).map((p) => p.id),
  'photos JSON ids match the TS seed list',
);
// Every seed photo URL is a real Unsplash URL with an exact 1200x800 crop.
for (const p of GALLERY_PHOTOS as Array<{ src: string; srcset: string; width: number; height: number; alt: string; caption: string }>) {
  assert.ok(p.src.startsWith('https://images.unsplash.com/photo-'), `photo src is a real Unsplash URL: ${p.src}`);
  assert.ok(p.src.includes('fit=crop&w=1200&h=800'), 'photo src is the exact 1200x800 crop');
  assert.ok(p.srcset.includes('400w') && p.srcset.includes('800w') && p.srcset.includes('1200w'), 'photo srcset has 400/800/1200 widths');
  assert.equal(p.width, 1200, 'photo width is 1200');
  assert.equal(p.height, 800, 'photo height is 800');
  assert.ok(p.alt.length > 5, 'photo alt is real Bengali text');
  assert.ok(p.caption.length > 5, 'photo caption is real Bengali text');
}
const skill = getSkillByName('bd-media-frontend');
assert.ok(skill && skill.name === 'bd-media-frontend', 'bd-media-frontend skill resolves');
const matched = matchSkillsForPrompt('ছবির গ্যালারি বানাও');
assert.ok(matched.some((s: { name: string }) => s.name === 'bd-media-frontend'), 'gallery prompt matches the media skill');
// The shipped gallery pages pass the pure a11y + perf checks directly.
for (const f of GALLERY_FILES as Array<{ path: string; html: string }>) {
  if (!f.path.endsWith('.html')) continue;
  assert.deepEqual(checkA11yOfHtml(f.html), [], `${f.path} passes a11y`);
  assert.deepEqual(checkPerfOfHtml(f.html, []).issues, [], `${f.path} passes perf`);
}
// Section library: 8 sections, each clean and rule-compliant.
assert.equal(SECTION_LIBRARY.length, 8, 'section library has 8 sections');
assert.deepEqual(
  (SECTION_LIBRARY as Array<{ id: string }>).map((s) => s.id),
  ['hero', 'features', 'testimonials', 'pricing', 'faq', 'footer', 'cta', 'video'],
  'section library ids in order',
);
for (const s of SECTION_LIBRARY as Array<{ id: string; html: string }>) {
  assert.deepEqual(scanForPlaceholderMarkers(s.html), [], `section ${s.id} has no placeholder markers`);
  assert.ok(!s.html.includes('০১৭০০-০০০০০০') && !s.html.includes('8801700000000'), `section ${s.id} has no fake phone`);
  // Every <img> in a section: alt + dimensions + lazy/eager + decoding + srcset.
  const imgs = s.html.match(/<img\b[^>]*>/gi) || [];
  for (const tag of imgs) {
    assert.ok(/\balt\s*=\s*["'][^"']+["']/i.test(tag), `section ${s.id}: img has alt`);
    assert.ok(/\bwidth\s*=\s*["']\d+["']/i.test(tag) && /\bheight\s*=\s*["']\d+["']/i.test(tag), `section ${s.id}: img has width + height`);
    assert.ok(/\bloading\s*=\s*["'](lazy|eager)["']/i.test(tag), `section ${s.id}: img has loading`);
    assert.ok(/\bdecoding\s*=\s*["']async["']/i.test(tag), `section ${s.id}: img has decoding="async"`);
    assert.ok(/\bsrcset\s*=/i.test(tag), `section ${s.id}: img has srcset`);
  }
}
// Testimonials: NO invented quote is rendered — the only blockquote
// lives inside an HTML comment (the pattern for real owner words).
const testimonials = (SECTION_LIBRARY as Array<{ id: string; html: string }>).find((s) => s.id === 'testimonials');
assert.ok(testimonials, 'testimonials section exists');
const withoutComments = testimonials.html.replace(/<!--[\s\S]*?-->/g, '');
assert.ok(!withoutComments.includes('<blockquote'), 'testimonials render no invented quote');
assert.ok(testimonials.html.includes('বানানো কোনো উক্তি'), 'testimonials say plainly that no quote is invented');
// Pricing uses the salon template's real prices; FAQ needs no JS.
const pricing = (SECTION_LIBRARY as Array<{ id: string; html: string }>).find((s) => s.id === 'pricing');
assert.ok(pricing && pricing.html.includes('৳৩০০') && pricing.html.includes('৳৮০০') && pricing.html.includes('৳৫০০০'), 'pricing uses real salon prices');
const faq = (SECTION_LIBRARY as Array<{ id: string; html: string }>).find((s) => s.id === 'faq');
assert.ok(faq && (faq.html.match(/<details/g) || []).length === 3, 'FAQ has 3 details/summary items');
// R1 S06 F-08: every href="./*.html" in a library section must resolve
// in EVERY composition — sections are dropped into shop/blog/business/
// gallery/single-page sites, and the only page all of them share is
// index.html. (Negative control: the old ./shop.html / ./booking.html
// / ./gallery.html defaults 404'd in most compositions.)
for (const s of SECTION_LIBRARY as Array<{ id: string; html: string }>) {
  const hrefs = [...s.html.matchAll(/href="\.\/([^"#.?]+(?:\.html)?)(?:[?#][^"]*)?"/gi)].map((m) => m[1]);
  for (const target of hrefs) {
    assert.equal(target, 'index.html', `section ${s.id}: link ./${target} must be ./index.html (the only page in every composition)`);
  }
}
// R1 S06 F-09: library hours match the business template — closing is
// 8 PM (19:00 is the last bookable slot start, not closing time).
assert.ok(faq.html.includes('রাত ৮টা'), 'FAQ hours say closing is 8 PM');
const footer = (SECTION_LIBRARY as Array<{ id: string; html: string }>).find((s) => s.id === 'footer');
assert.ok(footer && footer.html.includes('রাত ৮টা'), 'footer hours say closing is 8 PM');
assert.ok(!SECTION_LIBRARY.some((s: { html: string }) => s.html.includes('সন্ধ্যা ৭টা')), 'no library section still says 7 PM');
const video = (SECTION_LIBRARY as Array<{ id: string; html: string }>).find((s) => s.id === 'video');
assert.ok(video && video.html.includes('data-video-id=""'), 'video facade ships with an EMPTY video ID');
// R1 L7: the description must match the rendered honest-empty state.
const videoDesc = (video as { description?: string }).description || '';
assert.ok(!videoDesc.includes('কিছু দেখাবে না'), 'L7 (R1): video description no longer claims the section shows nothing');
assert.ok(videoDesc.includes('ভিডিও ID এখনো দেওয়া হয়নি'), 'L7 (R1): video description matches the honest-empty note');
assert.deepEqual(scanForPlaceholderMarkers(THEME_TOGGLE_SNIPPET.js), [], 'theme toggle snippet has no placeholder markers');
assert.deepEqual(scanForPlaceholderMarkers(VIDEO_FACADE_JS), [], 'video facade JS has no placeholder markers');
console.log('(a) gallery template wiring + skill + section library: OK');

// ---------------------------------------------------------------- (b)
const sessionId = 'sess-media-test';
const sessionDir = path.join(tmpDir, 'projects', sessionId);
fs.mkdirSync(sessionDir, { recursive: true });
const galleryFiles = GALLERY_FILES as Array<{ path: string; html: string }>;
const baseUrl = 'https://example.com';
for (const f of galleryFiles.filter((x) => x.path.endsWith('.html'))) {
  const res = await deployHtmlFile(f.html, sessionId, f.path, { baseUrl });
  assert.ok(res.success, `deploy ${f.path}`);
}
const sitemap = fs.readFileSync(path.join(sessionDir, 'sitemap.xml'), 'utf-8');
// R1 S04 F-05: index.html is listed as the SESSION-scoped root URL, not the site root.
assert.ok(sitemap.includes('<loc>https://example.com/projects/sess-media-test/</loc>'), 'sitemap lists index as session root');
for (const page of ['gallery.html', 'about.html']) {
  assert.ok(sitemap.includes(`<loc>https://example.com/projects/sess-media-test/${page}</loc>`), `sitemap lists ${page} under the session`);
}
assert.ok(fs.existsSync(path.join(sessionDir, 'robots.txt')), 'robots.txt written');
// Negative: no baseUrl -> no sitemap.
const noUrlSession = 'sess-media-nourl';
const noUrlDir = path.join(tmpDir, 'projects', noUrlSession);
fs.mkdirSync(noUrlDir, { recursive: true });
const indexFile = galleryFiles.find((f) => f.path === 'index.html');
assert.ok(indexFile, 'index.html in GALLERY_FILES');
const noUrlRes = await deployHtmlFile(indexFile.html, noUrlSession, 'index.html');
assert.ok(noUrlRes.success, 'no-baseUrl index deploys');
assert.ok(!fs.existsSync(path.join(noUrlDir, 'sitemap.xml')), 'no sitemap without a base URL');
console.log('(b) deploy + sitemap: OK');

// ---------------------------------------------------------------- (c)
// A full valid page (SEO pack, one h1, lang) — the defect is injected
// per case so each failure names exactly one rule.
function validPage(body: string, headExtra = ''): string {
  return `<!DOCTYPE html><html lang="bn"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>পরীক্ষা পেজ</title><meta name="description" content="পরীক্ষার জন্য একটি বৈধ পেজ।"><meta property="og:title" content="পরীক্ষা পেজ"><meta property="og:description" content="পরীক্ষার জন্য একটি বৈধ পেজ।"><meta property="og:type" content="website">${headExtra}</head><body><h1>পরীক্ষা</h1>${body}</body></html>`;
}
const goodBody = `<label for="q">খুঁজুন</label><input type="text" id="q"><button type="button">পাঠান</button><img src="https://images.unsplash.com/photo-1506905925346-21bda4d32df4?auto=format&amp;fit=crop&amp;w=1200&amp;h=800&amp;q=80" srcset="https://images.unsplash.com/photo-1506905925346-21bda4d32df4?auto=format&amp;fit=crop&amp;w=400&amp;h=267&amp;q=80 400w" sizes="400px" width="1200" height="800" loading="lazy" decoding="async" alt="পাহাড়">`;
assert.deepEqual(checkA11yOfHtml(validPage(goodBody)), [], 'good page passes a11y');
assert.deepEqual(checkPerfOfHtml(validPage(goodBody), []).issues, [], 'good page passes perf');
assert.deepEqual(checkSeoOfHtml(validPage(goodBody)), [], 'good page passes SEO');
// a11y negative controls.
assert.ok(checkA11yOfHtml(validPage(goodBody).replace('<html lang="bn">', '<html>')).some((i) => i.includes('lang')), 'missing lang fails a11y');
assert.ok(checkA11yOfHtml(validPage('<input type="text" id="q">')).some((i) => i.includes('no label')), 'unlabeled input fails a11y');
assert.ok(checkA11yOfHtml(validPage('<button type="button"></button>')).some((i) => i.includes('accessible name')), 'unnamed button fails a11y');
assert.ok(checkA11yOfHtml(validPage(goodBody, '').replace('<body>', '<body style="color:#777777;background-color:#ffffff">')).some((i) => i.includes('contrast')), 'low contrast (#777 on #fff, 4.47:1) fails a11y');
assert.ok(checkA11yOfHtml(validPage(goodBody).replace('<body>', '<body style="color:#0f172a;background-color:#f0fdf4">')).length === 0, 'dark text on light green (14+:1) passes a11y');
// a11y passes that must NOT false-positive.
assert.deepEqual(checkA11yOfHtml(validPage('<label>নাম <input type="text"></label>')), [], 'wrapping label passes');
assert.deepEqual(checkA11yOfHtml(validPage('<label for="q">খুঁজুন</label><input type="text" id="q">')), [], 'label for= passes');
assert.deepEqual(checkA11yOfHtml(validPage('<input type="text" aria-label="খুঁজুন">')), [], 'aria-label passes');
assert.deepEqual(checkA11yOfHtml(validPage('<input type="hidden" name="t" value="1"><input type="submit" value="পাঠান">')), [], 'hidden + submit inputs are skipped');
assert.deepEqual(checkA11yOfHtml(validPage('<button type="button" aria-label="বন্ধ করুন"></button>')), [], 'aria-labelled button passes');
assert.deepEqual(checkA11yOfHtml(validPage('<button type="button"><img src="https://example.com/x.png" width="20" height="20" alt="বন্ধ করুন"></button>')), [], 'button with alt image passes');
assert.deepEqual(checkA11yOfHtml(validPage(goodBody).replace('<body>', '<body class="bg-teal-50 text-slate-900">')), [], 'undeclared (Tailwind-class) colours are skipped, never guessed');
// SEO still owns the alt rule: an <img> without alt fails SEO.
assert.ok(checkSeoOfHtml(validPage(goodBody.replace(' alt="পাহাড়"', ''))).some((i) => i.includes('alt')), 'img without alt fails SEO');
// perf negative controls.
const perfGood = checkPerfOfHtml(validPage(goodBody), []);
assert.equal(perfGood.numbers.renderBlockingScripts, 0, 'good page has no render-blocking scripts');
assert.equal(perfGood.numbers.imagesMissingDimensions, 0, 'good page images have dimensions');
assert.equal(perfGood.numbers.imagesMissingLazy, 0, 'good page images lazy-load');
assert.equal(perfGood.numbers.htmlBytes, Buffer.byteLength(validPage(goodBody), 'utf-8'), 'htmlBytes is the real byte length');
assert.equal(perfGood.numbers.totalBytes, perfGood.numbers.htmlBytes, 'totalBytes is HTML + assets (no local assets here)');
const oversized = checkPerfOfHtml(validPage(goodBody), [{ url: 'big.jpg', bytes: 600 * 1024 }]);
assert.ok(oversized.issues.some((i) => i.includes('big.jpg') && i.includes('500 KB')), '600 KB image flagged by name + 500 KB budget');
assert.equal(oversized.numbers.imageBytes, 600 * 1024, 'imageBytes counts the local image');
assert.ok(checkPerfOfHtml(validPage(goodBody), [{ url: 'small.jpg', bytes: 100 * 1024 }]).issues.length === 0, '100 KB image passes');
const syncHead = validPage(goodBody, '<script src="./sync.js"></script>');
assert.ok(checkPerfOfHtml(syncHead, []).issues.some((i) => i.includes('sync.js') && i.includes('render-blocking')), 'sync head script flagged by name');
assert.equal(checkPerfOfHtml(validPage(goodBody, '<script src="https://cdn.tailwindcss.com"></script>'), []).issues.length, 0, 'Tailwind Play CDN is exempt from the render-blocking rule');
assert.equal(checkPerfOfHtml(validPage(goodBody, '<script src="./app.js" defer></script>'), []).issues.length, 0, 'defer script passes');
assert.equal(checkPerfOfHtml(validPage(goodBody, '<script src="./app.js" async></script>'), []).issues.length, 0, 'async script passes');
const noDims = validPage('<img src="https://example.com/x.jpg" alt="ছবি">');
const noDimsRes = checkPerfOfHtml(noDims, []);
assert.ok(noDimsRes.issues.some((i) => i.includes('width and height')), 'img without dimensions flagged');
assert.ok(noDimsRes.issues.some((i) => i.includes('lazy loading')), 'img without loading/decoding flagged');
assert.equal(noDimsRes.numbers.imagesMissingDimensions, 1, 'one image missing dimensions');
assert.equal(noDimsRes.numbers.imagesMissingLazy, 1, 'one image missing lazy loading');
const heavy = validPage(goodBody + `<!-- ${'x'.repeat(1100 * 1024)} -->`);
assert.ok(checkPerfOfHtml(heavy, []).issues.some((i) => i.includes('1 MB budget')), 'page over 1 MB flagged with the budget');
console.log('(c) pure a11y + perf + SEO checks: OK');

// ---------------------------------------------------------------- (d)
// checkPreviewPage uses the GLOBAL fetch, so stub it: serve the temp
// session dir for any /projects/sess-media-test/* URL, 404 otherwise.
// Content-length is set explicitly (real static serving sends it) so
// the performance budget measures real byte sizes.
const originalFetch = globalThis.fetch;
const fetchStub = (url: string | URL): Promise<Response> => {
  const u = new URL(String(url));
  // The site itself serves /icon.svg (the deployer links it on every
  // index page) — mirror the real server instead of 404ing it.
  if (u.pathname === '/icon.svg') {
    return Promise.resolve(new Response('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"></svg>', { status: 200, headers: { 'content-type': 'image/svg+xml', 'content-length': '80' } }));
  }
  const rel = u.pathname.replace(/^\/projects\/sess-media-test\//, '');
  const file = path.join(sessionDir, rel);
  if (rel !== u.pathname && fs.existsSync(file) && fs.statSync(file).isFile()) {
    const buf = fs.readFileSync(file);
    // R4 L5: the deployer links the icon relatively (./icon.svg), so
    // the session copy is fetched — serve it with its real MIME type
    // like the real static server does, not text/plain.
    const ct = rel.endsWith('.html') ? 'text/html' : rel.endsWith('.js') ? 'text/javascript' : rel.endsWith('.css') ? 'text/css' : rel.endsWith('.jpg') ? 'image/jpeg' : rel.endsWith('.svg') ? 'image/svg+xml' : rel.endsWith('.png') ? 'image/png' : 'text/plain';
    return Promise.resolve(new Response(buf, { status: 200, headers: { 'content-type': ct, 'content-length': String(buf.length) } }));
  }
  return Promise.resolve(new Response('Not found', { status: 404 }));
};
(globalThis as { fetch: typeof fetch }).fetch = fetchStub as typeof fetch;
type VerifyResult = {
  ok: boolean; url: string; seoIssues: string[]; a11yIssues: string[]; perfIssues: string[];
  jsSyntaxErrors: Array<{ url: string; error: string }>;
  perfNumbers: { totalBytes: number; htmlBytes: number; assetBytes: number; imageBytes: number; renderBlockingScripts: number; imagesMissingDimensions: number; imagesMissingLazy: number };
  pages: Array<{ url: string; ok: boolean; seoIssues: string[]; a11yIssues: string[]; perfIssues: string[] }>;
};
try {
  // The good gallery: write the real gallery.js/css next to the pages.
  const galleryJs = (GALLERY_FILES as Array<{ path: string; html: string }>).find((f) => f.path === 'gallery.js');
  const galleryCss = (GALLERY_FILES as Array<{ path: string; html: string }>).find((f) => f.path === 'gallery.css');
  assert.ok(galleryJs && galleryCss, 'gallery.js + gallery.css in GALLERY_FILES');
  fs.writeFileSync(path.join(sessionDir, 'gallery.js'), galleryJs.html);
  fs.writeFileSync(path.join(sessionDir, 'gallery.css'), galleryCss.html);
  // Pass3 C17-M2: loopback verify targets must be on THIS server's
  // port — declare 8787 as the server port for the stub base.
  process.env.PORT = '8787';
  const verifyBase = 'http://localhost:8787';
  const goodRes = await executeServerTool(
    'verify_live_preview',
    { targetUrl: `${verifyBase}/projects/${sessionId}/index.html`, checkAllPages: true },
  ) as VerifyResult;
  assert.equal(goodRes.ok, true, `good gallery passes checkAllPages (a11y: ${goodRes.a11yIssues.join('; ')}, perf: ${goodRes.perfIssues.join('; ')})`);
  assert.deepEqual(goodRes.a11yIssues, [], 'good index has no a11y issues');
  assert.deepEqual(goodRes.perfIssues, [], 'good index has no perf issues');
  assert.ok(goodRes.perfNumbers.totalBytes > goodRes.perfNumbers.htmlBytes, 'totalBytes includes local gallery.js + gallery.css');
  // R4 L5: the only local image is the session's own icon.svg (the
  // deployer links it relatively now) — remote Unsplash images do not
  // count. Its size is read from the deployed copy, not hardcoded.
  assert.equal(goodRes.perfNumbers.imageBytes, fs.readFileSync(path.join(sessionDir, 'icon.svg')).length, 'the only local image is the session icon.svg — remote Unsplash images do not count');
  assert.equal(goodRes.perfNumbers.renderBlockingScripts, 0, 'no render-blocking scripts on the good gallery');
  assert.ok(Array.isArray(goodRes.pages) && goodRes.pages.length === 2, `2 sibling pages verified (gallery + about; index is the top-level result), got ${String(goodRes.pages.length)}`);
  for (const p of goodRes.pages) {
    assert.equal(p.ok, true, `${p.url} passes`);
    assert.deepEqual(p.a11yIssues, [], `${p.url} has no a11y issues`);
    assert.deepEqual(p.perfIssues, [], `${p.url} has no perf issues`);
  }
  console.log('(d1) verify_live_preview checkAllPages on good gallery pages: OK');

  // Broken pages: each carries exactly one defect (full SEO pack + one
  // h1 otherwise) and is verified as the main target page.
  fs.writeFileSync(path.join(sessionDir, 'big.jpg'), Buffer.alloc(600 * 1024));
  fs.writeFileSync(path.join(sessionDir, 'sync.js'), "console.log('sync');\n");
  const broken: Array<{ file: string; html: string; where: 'seo' | 'a11y' | 'perf'; needle: string; label: string }> = [
    { file: 'bad-alt.html', html: validPage(goodBody.replace(' alt="পাহাড়"', '')), where: 'seo', needle: 'alt', label: 'img without alt fails SEO' },
    { file: 'bad-label.html', html: validPage('<input type="text" id="q">'), where: 'a11y', needle: 'no label', label: 'unlabeled input fails a11y' },
    { file: 'bad-lang.html', html: validPage(goodBody).replace('<html lang="bn">', '<html>'), where: 'a11y', needle: 'lang', label: 'missing lang fails a11y' },
    { file: 'bad-contrast.html', html: validPage(goodBody).replace('<body>', '<body style="color:#777777;background-color:#ffffff">'), where: 'a11y', needle: 'contrast', label: 'low contrast fails a11y' },
    { file: 'bad-bigimg.html', html: validPage('<img src="./big.jpg" width="1200" height="800" loading="lazy" decoding="async" alt="বড় ছবি">'), where: 'perf', needle: 'big.jpg', label: '600 KB local image fails perf' },
    { file: 'bad-sync.html', html: validPage(goodBody, '<script src="./sync.js"></script>'), where: 'perf', needle: 'sync.js', label: 'sync head script fails perf' },
    { file: 'bad-dims.html', html: validPage('<img src="https://example.com/x.jpg" alt="ছবি">'), where: 'perf', needle: 'width and height', label: 'img without dimensions fails perf' },
    { file: 'bad-weight.html', html: validPage(goodBody + `<!-- ${'x'.repeat(1100 * 1024)} -->`), where: 'perf', needle: '1 MB budget', label: 'page over 1 MB fails perf' },
  ];
  for (const b of broken) {
    fs.writeFileSync(path.join(sessionDir, b.file), b.html);
    const res = await executeServerTool(
      'verify_live_preview',
      { targetUrl: `${verifyBase}/projects/${sessionId}/${b.file}`, checkAllPages: true },
    ) as VerifyResult;
    assert.equal(res.ok, false, `${b.label} (ok must be false)`);
    const issues = b.where === 'seo' ? res.seoIssues : b.where === 'a11y' ? res.a11yIssues : res.perfIssues;
    assert.ok(issues.some((i) => i.includes(b.needle)), `${b.label} — finding names ${b.needle}: ${issues.join('; ')}`);
  }
  // Fail-closed: the unlabeled-input page also fails in single-page mode.
  const singleRes = await executeServerTool(
    'verify_live_preview',
    { targetUrl: `${verifyBase}/projects/${sessionId}/bad-label.html`, checkAllPages: false },
  ) as VerifyResult;
  assert.equal(singleRes.ok, false, 'unlabeled input fails verify in single-page mode too (a11y is fail-closed)');
  assert.ok(singleRes.a11yIssues.some((i) => i.includes('no label')), 'single-page result names the a11y finding');
  // But performance alone does NOT fail single-page mode (like SEO).
  const singlePerf = await executeServerTool(
    'verify_live_preview',
    { targetUrl: `${verifyBase}/projects/${sessionId}/bad-dims.html`, checkAllPages: false },
  ) as VerifyResult;
  assert.equal(singlePerf.ok, true, 'missing dimensions does not fail single-page mode (perf fails only in checkAllPages mode)');
  assert.ok(singlePerf.perfIssues.length > 0, 'single-page mode still REPORTS the perf finding');
  console.log('(d2) verify_live_preview broken pages fail with the right finding: OK');
} finally {
  globalThis.fetch = originalFetch;
}

// ---------------------------------------------------------------- (e)
// A small DOM stub, just enough for gallery.js / the video facade /
// the theme snippet: elements with attributes, classList, listeners,
// querySelectorAll (grid thumbnails parsed out of innerHTML, lightbox
// controls in DOM order), focus tracking, localStorage.
interface VmEvent {
  key?: string;
  shiftKey?: boolean;
  currentTarget?: StubEl;
  target?: StubEl;
  preventDefault: () => void;
}
interface StubEl {
  id: string;
  tag: string;
  innerHTML: string;
  textContent: string;
  style: Record<string, string>;
  src: string;
  srcset: string;
  alt: string;
  title: string;
  width: number;
  height: number;
  attributes: Map<string, string>;
  listeners: Map<string, Array<(e: VmEvent) => void>>;
  classSet: Set<string>;
  classList: { add: (c: string) => void; remove: (c: string) => void; contains: (c: string) => boolean };
  children: StubEl[];
  focused: boolean;
  _thumbCacheHtml?: string;
  _thumbs?: StubEl[];
  _queryOne?: (sel: string) => StubEl | null;
  getAttribute: (k: string) => string | null;
  setAttribute: (k: string, v: string) => void;
  addEventListener: (t: string, h: (e: VmEvent) => void) => void;
  querySelectorAll: (sel: string) => StubEl[];
  querySelector: (sel: string) => StubEl | null;
  appendChild: (c: StubEl) => void;
  focus: () => void;
  click: () => void;
}
function makeDom() {
  const store = new Map<string, string>();
  const localStorageStub = {
    getItem: (k: string) => { const v = store.get(k); return v === undefined ? null : v; },
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  let activeEl: StubEl | null = null;
  const docListeners = new Map<string, Array<(e: VmEvent) => void>>();
  const els = new Map<string, StubEl>();
  const extraQueries = new Map<string, StubEl[]>();
  const filterButtons: StubEl[] = [];

  function dispatchOn(el: StubEl, type: string, extra: Partial<VmEvent>): void {
    const handlers = el.listeners.get(type) || [];
    const e: VmEvent = { preventDefault: () => { /* no-op */ }, ...extra };
    for (const h of handlers) h(e);
  }
  function makeEl(tag: string, id = ''): StubEl {
    const el: StubEl = {
      id, tag, innerHTML: '', textContent: '', style: {},
      src: '', srcset: '', alt: '', title: '', width: 0, height: 0,
      attributes: new Map(), listeners: new Map(), classSet: new Set(), children: [], focused: false,
      classList: {
        add: (c: string) => { el.classSet.add(c); },
        remove: (c: string) => { el.classSet.delete(c); },
        contains: (c: string) => el.classSet.has(c),
      },
      getAttribute: (k: string) => { const v = el.attributes.get(k); return v === undefined ? null : v; },
      setAttribute: (k: string, v: string) => { el.attributes.set(k, v); },
      addEventListener: (t: string, h: (e: VmEvent) => void) => {
        const arr = el.listeners.get(t) || [];
        arr.push(h);
        el.listeners.set(t, arr);
      },
      querySelectorAll: (sel: string) => querySelectorAllOn(el, sel),
      querySelector: (sel: string) => {
        if (el._queryOne) {
          const one = el._queryOne(sel);
          if (one) return one;
        }
        const all = querySelectorAllOn(el, sel);
        return all.length > 0 ? all[0] : null;
      },
      appendChild: (c: StubEl) => { el.children.push(c); },
      focus: () => { activeEl = el; el.focused = true; },
      click: () => { dispatchOn(el, 'click', { currentTarget: el, target: el }); },
    };
    return el;
  }
  function thumbsFor(grid: StubEl): StubEl[] {
    if (grid._thumbCacheHtml === grid.innerHTML && grid._thumbs) return grid._thumbs;
    const thumbs: StubEl[] = [];
    const re = /data-index="(\d+)"/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(grid.innerHTML)) !== null) {
      const t = makeEl('button');
      t.setAttribute('data-index', m[1] || '0');
      thumbs.push(t);
    }
    grid._thumbCacheHtml = grid.innerHTML;
    grid._thumbs = thumbs;
    return thumbs;
  }
  function querySelectorAllOn(el: StubEl, sel: string): StubEl[] {
    if (el.id === 'gallery-grid' && sel === '.thumb') return thumbsFor(el);
    if (el.id === 'lightbox' && sel.includes('button')) {
      // DOM order in the lightbox controls: prev, close, next.
      const out: StubEl[] = [];
      for (const id of ['lb-prev', 'lb-close', 'lb-next']) {
        const c = els.get(id);
        if (c) out.push(c);
      }
      return out;
    }
    return [];
  }
  const docEl = makeEl('html', 'documentElement');
  const bodyEl = makeEl('body', 'body');
  const documentStub = {
    getElementById: (id: string): StubEl => {
      let el = els.get(id);
      if (!el) { el = makeEl('div', id); els.set(id, el); }
      return el;
    },
    querySelectorAll: (sel: string): StubEl[] => {
      if (sel === '[data-filter]') return filterButtons;
      const extra = extraQueries.get(sel);
      return extra || [];
    },
    querySelector: (): StubEl | null => null,
    createElement: (tag: string): StubEl => makeEl(tag),
    addEventListener: (t: string, h: (e: VmEvent) => void): void => {
      const arr = docListeners.get(t) || [];
      arr.push(h);
      docListeners.set(t, arr);
    },
    documentElement: docEl,
    body: bodyEl,
    readyState: 'complete',
    get activeElement(): StubEl | null { return activeEl; },
    set activeElement(v: StubEl | null) { activeEl = v; },
  };
  for (const cat of ['সব', 'পাহাড়', 'বন', 'সমুদ্র', 'প্রকৃতি']) {
    const b = makeEl('button');
    b.setAttribute('data-filter', cat);
    b.setAttribute('aria-pressed', cat === 'সব' ? 'true' : 'false');
    b.textContent = cat;
    filterButtons.push(b);
  }
  const windowStub = { localStorage: localStorageStub, matchMedia: () => ({ matches: false }) };
  return {
    localStorageStub,
    documentStub,
    windowStub,
    filterButtons,
    makeEl,
    mustEl: (id: string): StubEl => documentStub.getElementById(id),
    setQueryResult: (sel: string, list: StubEl[]): void => { extraQueries.set(sel, list); },
    setActive: (el: StubEl): void => { activeEl = el; },
    dispatchKey: (e: { key: string; shiftKey?: boolean }): void => {
      const handlers = docListeners.get('keydown') || [];
      for (const h of handlers) h({ key: e.key, shiftKey: e.shiftKey || false, preventDefault: () => { /* no-op */ } });
    },
  };
}

type GalleryApi = {
  photos: Array<{ id: string; src: string; caption: string }>;
  toggleTheme: () => void;
  openLightbox: (i: number) => void;
  closeLightbox: () => void;
  showPhoto: (i: number) => void;
  renderGrid: () => void;
  currentIndex: () => number;
};
const dom = makeDom();
const sandbox: Record<string, unknown> = {
  localStorage: dom.localStorageStub,
  document: dom.documentStub,
  window: dom.windowStub,
  console,
};
vm.createContext(sandbox);
vm.runInContext(GALLERY_JS, sandbox);
let Gallery = (sandbox as { Gallery?: GalleryApi }).Gallery;
assert.ok(Gallery, 'Gallery global exposed');
assert.equal(Gallery.photos.length, 6, '6 photos load');
assert.deepEqual(
  Gallery.photos.map((p) => p.id),
  (GALLERY_PHOTOS as Array<{ id: string }>).map((p) => p.id),
  'embedded photos match the TS seed list',
);
// Grid renders 6 photos with lazy loading, srcset and alt text.
const grid = dom.mustEl('gallery-grid');
assert.ok(grid.innerHTML.includes('class="gitem"'), 'grid renders figures');
assert.ok(grid.innerHTML.includes('loading="lazy"'), 'grid images lazy-load');
assert.ok(grid.innerHTML.includes('srcset='), 'grid images carry srcset');
assert.ok(grid.innerHTML.includes('alt="'), 'grid images carry alt');
assert.equal(dom.mustEl('photo-count').textContent, '৬টি ছবি', 'count shows 6 photos');
// Category filter: সমুদ্র shows 2, সব restores 6.
const seaBtn = dom.filterButtons.find((b) => b.getAttribute('data-filter') === 'সমুদ্র');
assert.ok(seaBtn, 'sea filter button exists');
seaBtn.click();
assert.equal(dom.mustEl('photo-count').textContent, '২টি ছবি', 'sea filter shows 2 photos');
assert.equal((grid.innerHTML.match(/class="gitem"/g) || []).length, 2, 'grid has 2 figures after filtering');
const allBtn = dom.filterButtons.find((b) => b.getAttribute('data-filter') === 'সব');
assert.ok(allBtn, 'all filter button exists');
allBtn.click();
assert.equal(dom.mustEl('photo-count').textContent, '৬টি ছবি', 'all filter restores 6 photos');
// Lightbox: open from a thumbnail, keyboard nav, focus trap, Esc + focus return.
const thumbs = grid.querySelectorAll('.thumb');
assert.equal(thumbs.length, 6, '6 thumbnails');
const firstThumb = thumbs[0];
assert.ok(firstThumb, 'first thumbnail exists');
firstThumb.click();
const lightbox = dom.mustEl('lightbox');
assert.ok(lightbox.classList.contains('open'), 'lightbox opens on thumbnail click');
assert.equal(dom.mustEl('lb-img').src, Gallery.photos[0].src, 'lightbox shows the first photo');
assert.ok(dom.mustEl('lb-caption').textContent.includes('(1/6)'), 'caption shows position 1/6');
assert.equal(dom.documentStub.activeElement, dom.mustEl('lb-close'), 'focus moves to the close button');
dom.dispatchKey({ key: 'ArrowRight' });
assert.ok(dom.mustEl('lb-caption').textContent.includes('(2/6)'), 'ArrowRight moves to the next photo');
dom.dispatchKey({ key: 'ArrowLeft' });
assert.ok(dom.mustEl('lb-caption').textContent.includes('(1/6)'), 'ArrowLeft moves back');
dom.setActive(dom.mustEl('lb-next'));
dom.dispatchKey({ key: 'Tab', shiftKey: false });
assert.equal(dom.documentStub.activeElement, dom.mustEl('lb-prev'), 'Tab from last control wraps to first (focus trap)');
dom.setActive(dom.mustEl('lb-prev'));
dom.dispatchKey({ key: 'Tab', shiftKey: true });
assert.equal(dom.documentStub.activeElement, dom.mustEl('lb-next'), 'Shift+Tab from first control wraps to last');
dom.dispatchKey({ key: 'Escape' });
assert.ok(!lightbox.classList.contains('open'), 'Escape closes the lightbox');
assert.equal(dom.documentStub.activeElement, firstThumb, 'focus returns to the thumbnail that opened it');
// Theme toggle persists across a script reload (localStorage round-trip).
Gallery.toggleTheme();
assert.equal(dom.documentStub.documentElement.getAttribute('data-theme'), 'dark', 'theme toggles to dark');
assert.equal(dom.localStorageStub.getItem('gallery-theme-v1'), 'dark', 'dark choice saved');
vm.runInContext(GALLERY_JS, sandbox);
const reloadedGallery = (sandbox as { Gallery?: GalleryApi }).Gallery;
assert.ok(reloadedGallery, 'Gallery exposed after reload');
Gallery = reloadedGallery;
assert.equal(dom.documentStub.documentElement.getAttribute('data-theme'), 'dark', 'dark theme survives a script reload');
Gallery.toggleTheme();
assert.equal(dom.documentStub.documentElement.getAttribute('data-theme'), 'light', 'theme toggles back to light');

// Video facade: empty video ID does nothing; a real ID swaps in the iframe.
const dom2 = makeDom();
const facade = dom2.makeEl('div', 'facade');
facade.setAttribute('data-video-id', '');
const playBtn = dom2.makeEl('button', 'play');
facade._queryOne = (sel: string) => (sel === '.video-play' ? playBtn : null);
dom2.setQueryResult('.video-facade', [facade]);
const sandbox2: Record<string, unknown> = {
  localStorage: dom2.localStorageStub,
  document: dom2.documentStub,
  window: dom2.windowStub,
  console,
};
vm.createContext(sandbox2);
vm.runInContext(VIDEO_FACADE_JS, sandbox2);
playBtn.click();
assert.equal(facade.children.length, 0, 'empty video ID does nothing on click');
facade.setAttribute('data-video-id', 'test-video-id');
playBtn.click();
assert.equal(facade.children.length, 1, 'one iframe appended after click with a video ID');
const frame = facade.children[0];
assert.ok(frame, 'iframe exists');
assert.equal(frame.tag, 'iframe', 'appended node is an iframe');
assert.ok(frame.src.includes('youtube-nocookie.com/embed/test-video-id'), 'iframe embeds the video ID via youtube-nocookie');
assert.equal(frame.title, 'ভিডিও', 'iframe has a title (a11y)');

// Theme-toggle snippet: clicking toggles data-theme and persists it.
const dom3 = makeDom();
const sandbox3: Record<string, unknown> = {
  localStorage: dom3.localStorageStub,
  document: dom3.documentStub,
  window: dom3.windowStub,
  console,
};
vm.createContext(sandbox3);
vm.runInContext(THEME_TOGGLE_SNIPPET.js, sandbox3);
const themeBtn = dom3.mustEl('theme-toggle');
themeBtn.click();
assert.equal(dom3.documentStub.documentElement.getAttribute('data-theme'), 'dark', 'theme snippet toggles to dark');
assert.equal(dom3.localStorageStub.getItem('gallery-theme-v1'), 'dark', 'theme snippet persists the choice');
themeBtn.click();
assert.equal(dom3.documentStub.documentElement.getAttribute('data-theme'), 'light', 'theme snippet toggles back to light');
console.log('(e) gallery.js + video facade + theme snippet in node:vm: OK');

console.log('test-media-phase: ALL PASS');
