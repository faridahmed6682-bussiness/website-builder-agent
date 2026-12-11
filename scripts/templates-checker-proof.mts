/**
 * Pinning proof for the step11 template checker (R2-P2-S28-M1/L1).
 *
 * The checker used to flag local sibling assets (./shop.js) as external,
 * scan only the index page of multi-file templates, double-count the
 * shop index length, and miss whole external-load vectors (CSS url(),
 * @import, iframe/video/source, og:image, dynamic import, .src = 'https…',
 * case variants). These synthetic templates pin the fixed behaviour,
 * including that the gallery Unsplash allowlist is narrow: images only,
 * that host only, that template only.
 */
import assert from 'node:assert/strict';
import { auditTemplate } from './verify-templates-step11.ts';

type Tpl = { id: string; html: string; files?: Array<{ path: string; html: string }> };

const pad = 'x'.repeat(2100);
function page(body: string, extraHead = ''): string {
  return `<!DOCTYPE html>\n<html lang="bn">\n<head>\n<title>t</title>${extraHead}</head>\n<body>${body}<!-- ${pad} --></body>\n</html>`;
}
function failures(t: Tpl): string[] {
  return auditTemplate(t).filter((c) => !c.ok).map((c) => c.label);
}
function expectClean(t: Tpl, why: string) {
  assert.deepEqual(failures(t), [], `${why}: expected no failures, got ${failures(t).join('; ')}`);
}
function expectFail(t: Tpl, needle: string, why: string) {
  const f = failures(t);
  assert.ok(
    f.some((label) => label.includes(needle)),
    `${why}: expected a failure containing ${JSON.stringify(needle)}, got [${f.join('; ')}]`,
  );
}

// 1. Clean single-file template passes everything.
expectClean({ id: 'clean', html: page('<p>hi</p>') }, 'clean single-file');

// 2. External <script src> spelling variants all fail (L1).
for (const tag of [
  '<script  src="https://evil.example/x.js"></script>',
  '<script src = "https://evil.example/x.js"></script>',
  '<script async src="https://evil.example/x.js"></script>',
  '<SCRIPT SRC="https://evil.example/x.js"></SCRIPT>',
  '<script\nsrc="//evil.example/x.js"></script>',
  "<script src='https://evil.example/x.js'></script>",
]) {
  expectFail({ id: 's', html: page(tag) }, 'external <script> src', `script variant ${tag}`);
}

// 3. A single-file template may not reference even a local script/stylesheet:
//    standalone means inline only.
expectFail(
  { id: 's', html: page('<script src="./x.js"></script>') },
  'sibling',
  'single-file local script src',
);
expectFail(
  { id: 's', html: page('<p>x</p>', '<link rel="stylesheet" href="./x.css">') },
  'sibling',
  'single-file local stylesheet',
);

// 4. Multi-file: existing sibling script/stylesheet/page links pass;
//    a reference to a file that is not shipped fails.
const multiIndex = `<!DOCTYPE html>\n<html><head><title>t</title><link rel="stylesheet" href="./a.css"></head><body><a href="./page.html">p</a><script src="./a.js"></script></body></html>`;
const multi: Tpl = {
  id: 'multi',
  html: multiIndex,
  files: [
    { path: 'a.js', html: `var a = "${pad}";` },
    { path: 'a.css', html: 'body{color:#000}' },
    { path: 'page.html', html: page('<p>page</p>') },
    { path: 'index.html', html: multiIndex },
  ],
};
// Short index (<2000) is fine for multi-file: content lives in siblings,
// and length is counted once, over all files (M1 double-count fix).
assert.ok(multiIndex.length < 2000, 'fixture index must be short');
expectClean(multi, 'multi-file with existing siblings');

const missingSibling: Tpl = {
  ...multi,
  html: multiIndex.replace('./a.js', './nope.js'),
  files: multi.files?.map((f) =>
    f.path === 'index.html' ? { ...f, html: multiIndex.replace('./a.js', './nope.js') } : f,
  ),
};
expectFail(missingSibling, 'sibling', 'multi-file missing sibling script');

const missingPage: Tpl = {
  ...multi,
  html: multiIndex.replace('./page.html', './gone.html'),
  files: multi.files?.map((f) =>
    f.path === 'index.html' ? { ...f, html: multiIndex.replace('./page.html', './gone.html') } : f,
  ),
};
expectFail(missingPage, 'page link', 'multi-file link to unshipped page');

// 5. External assets hiding in a sibling file are caught (M1: scan all files).
const dirtySibling: Tpl = {
  ...multi,
  files: multi.files?.map((f) =>
    f.path === 'page.html' ? { ...f, html: page('<img src="https://evil.example/x.png">') } : f,
  ),
};
expectFail(dirtySibling, 'external <img> src', 'external img in sibling page');

// 6. Gallery Unsplash allowlist is narrow (M1 policy): that template,
//    that host, <img>/srcset only.
const unsplash = 'https://images.unsplash.com/photo-1?auto=format&w=400';
expectClean(
  { id: 'gallery', html: page(`<img src="${unsplash}" srcset="${unsplash} 400w">`) },
  'gallery Unsplash img+srcset allowlisted',
);
expectFail(
  { id: 'gallery', html: page('<img src="https://evil.example/x.png">') },
  'external <img> src',
  'gallery other-host img still banned',
);
expectFail(
  { id: 'other', html: page(`<img src="${unsplash}">`) },
  'external <img> src',
  'Unsplash img outside gallery still banned',
);
expectFail(
  { id: 'gallery', html: page(`<script src="${unsplash}"></script>`) },
  'external <script> src',
  'Unsplash as script still banned',
);
expectFail(
  { id: 'gallery', html: page(`<img src="${unsplash}" srcset="${unsplash} 400w, https://evil.example/x.png 800w">`) },
  'external srcset',
  'evil srcset entry beside allowlisted one still banned',
);

// 7. Remaining external-load vectors (L1).
const vectors: Array<[string, string]> = [
  ['<style>body{background:url(https://evil.example/x.png)}</style>', 'CSS url()'],
  ['<style>@import "https://evil.example/x.css";</style>', '@import'],
  ['<iframe src="https://evil.example/embed"></iframe>', 'iframe'],
  ['<video src="https://evil.example/v.mp4"></video>', 'media src'],
  ['<video><source src="//evil.example/v.mp4"></video>', 'media src'],
  ['<audio src="https://evil.example/a.mp3"></audio>', 'media src'],
  ["<script>import('https://evil.example/x.js')</script>", 'dynamic import'],
  ["<script>var i = new Image(); i.src = 'https://evil.example/x.png';</script>", 'src assignment'],
  ['<script>FETCH("/api")</script>', 'fetch('],
  ['<script>var x = new xmlhttprequest();</script>', 'XMLHttpRequest'],
  ['<p>HTTPS://API.OPENAI.COM/v1</p>', 'api.openai.com'],
];
for (const [body, needle] of vectors) {
  expectFail({ id: 'v', html: page(body) }, needle, `vector ${body.slice(0, 50)}`);
}
expectFail(
  { id: 'v', html: page('<p>x</p>', '<meta property="og:image" content="https://evil.example/x.png">') },
  'og:image',
  'og:image external',
);
expectFail(
  { id: 'v', html: page('<p>x</p>', '<link rel="preconnect" href="https://evil.example">') },
  'external <link> href',
  'preconnect external',
);
// An external host literal in JS data (no markup vector) is still caught.
expectFail(
  { id: 'v', html: page("<script>var u = 'https://evil.example/data.json';</script>") },
  'external host',
  'external host literal in script data',
);
// User-click links stay allowed (wa.me is the templates' contact route).
expectClean(
  { id: 'v', html: page('<a href="https://wa.me/8801000000000">chat</a>') },
  'wa.me click link allowed',
);

console.log('templates-checker-proof: all assertions passed');
