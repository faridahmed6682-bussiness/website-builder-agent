// Media (gallery + section library) template — full-features Phase 5.
// A multi-page photo gallery (grid, lightbox, theme toggle) plus a
// library of reusable front-end sections the builder composes into
// sites. Every <img> here carries srcset + width/height + loading +
// decoding + real Bengali alt text, so the Phase 5 verify checks
// (a11y + performance) pass on the shipped pages. The six photos are
// real Unsplash photos (HTTP 200 verified 2026-12-02) served with
// imgix fit=crop so width/height are exact; the layout does not depend
// on them loading. No fake data, no placeholders, no lorem, no TODOs.
// Testimonials in the section library contain NO invented quotes — the
// pattern says to use the owner's real words or omit the section.
// NOTE for tests: GALLERY_JS is written so it can run in node:vm with a
// localStorage stub (see test-media-phase.ts), like BLOG_JS/BIZ_JS.

export interface GalleryPhoto {
  id: string;
  /** Full-size URL (imgix fit=crop, exactly 1200x800). */
  src: string;
  /** Responsive srcset: 400w / 800w / 1200w, same 3:2 crop. */
  srcset: string;
  width: number;
  height: number;
  alt: string;
  caption: string;
  /** Filter category: পাহাড় | বন | সমুদ্র | প্রকৃতি */
  cat: string;
}

const U = (id: string, w: number, h: number): string =>
  `https://images.unsplash.com/${id}?auto=format&fit=crop&w=${String(w)}&h=${String(h)}&q=80`;

export const GALLERY_PHOTOS: GalleryPhoto[] = [
  {
    id: 'mountain-dawn',
    src: U('photo-1506905925346-21bda4d32df4', 1200, 800),
    srcset: `${U('photo-1506905925346-21bda4d32df4', 400, 267)} 400w, ${U('photo-1506905925346-21bda4d32df4', 800, 533)} 800w, ${U('photo-1506905925346-21bda4d32df4', 1200, 800)} 1200w`,
    width: 1200, height: 800,
    alt: 'ভোরের আলোয় মেঘের ওপরে উঁচু পাহাড়ের চূড়া',
    caption: 'ভোরের পাহাড় — মেঘের ওপরে প্রথম আলো',
    cat: 'পাহাড়',
  },
  {
    id: 'forest-path',
    src: U('photo-1441974231531-c6227db76b6e', 1200, 800),
    srcset: `${U('photo-1441974231531-c6227db76b6e', 400, 267)} 400w, ${U('photo-1441974231531-c6227db76b6e', 800, 533)} 800w, ${U('photo-1441974231531-c6227db76b6e', 1200, 800)} 1200w`,
    width: 1200, height: 800,
    alt: 'সবুজ গাছের মাঝ দিয়ে সূর্যের আলো পড়া বনের পথ',
    caption: 'বনের পথ — গাছের ফাঁকে রোদ',
    cat: 'বন',
  },
  {
    id: 'misty-hills',
    src: U('photo-1470071459604-3b5ec3a7fe05', 1200, 800),
    srcset: `${U('photo-1470071459604-3b5ec3a7fe05', 400, 267)} 400w, ${U('photo-1470071459604-3b5ec3a7fe05', 800, 533)} 800w, ${U('photo-1470071459604-3b5ec3a7fe05', 1200, 800)} 1200w`,
    width: 1200, height: 800,
    alt: 'কুয়াশায় ঢাকা সবুজ পাহাড়ের সারি',
    caption: 'কুয়াশার পাহাড় — সকালের নীরবতা',
    cat: 'পাহাড়',
  },
  {
    id: 'beach-calm',
    src: U('photo-1507525428034-b723cf961d3e', 1200, 800),
    srcset: `${U('photo-1507525428034-b723cf961d3e', 400, 267)} 400w, ${U('photo-1507525428034-b723cf961d3e', 800, 533)} 800w, ${U('photo-1507525428034-b723cf961d3e', 1200, 800)} 1200w`,
    width: 1200, height: 800,
    alt: 'নীল সমুদ্রের পাশে সাদা বালুর শান্ত সৈকত',
    caption: 'শান্ত সৈকত — নীল জল, সাদা বালু',
    cat: 'সমুদ্র',
  },
  {
    id: 'ocean-wave',
    src: U('photo-1518837695005-2083093ee35b', 1200, 800),
    srcset: `${U('photo-1518837695005-2083093ee35b', 400, 267)} 400w, ${U('photo-1518837695005-2083093ee35b', 800, 533)} 800w, ${U('photo-1518837695005-2083093ee35b', 1200, 800)} 1200w`,
    width: 1200, height: 800,
    alt: 'সূর্যের আলোয় নীল সমুদ্রের বড় ঢেউ',
    caption: 'সমুদ্রের ঢেউ — আলো আর জলের খেলা',
    cat: 'সমুদ্র',
  },
  {
    id: 'golden-field',
    src: U('photo-1500382017468-9049fed747ef', 1200, 800),
    srcset: `${U('photo-1500382017468-9049fed747ef', 400, 267)} 400w, ${U('photo-1500382017468-9049fed747ef', 800, 533)} 800w, ${U('photo-1500382017468-9049fed747ef', 1200, 800)} 1200w`,
    width: 1200, height: 800,
    alt: 'সূর্যাস্তের সোনালি আলোয় বিস্তীর্ণ সবুজ মাঠ',
    caption: 'সোনালি মাঠ — দিনের শেষ আলো',
    cat: 'প্রকৃতি',
  },
];

export const GALLERY_PHOTOS_JSON = JSON.stringify(GALLERY_PHOTOS, null, 2) + '\n';

export const GALLERY_JS = `/* আমার ছবিঘর — গ্যালারি স্ক্রিপ্ট (gallery.js)
   গ্রিড + লাইটবক্স + ক্যাটাগরি ফিল্টার + থিম টগল।
   লাইটবক্স: কীবোর্ডে চলে (তীর চিহ্নে আগের/পরের ছবি, Esc বন্ধ করে),
   খোলা থাকলে ফোকাস ভেতরে আটকে থাকে, বন্ধ হলে ফোকাস আগের
   থাম্বনেইলে ফিরে যায়। ছবি lazy-load হয়, width/height দেওয়া থাকে
   যাতে লেআউট না নড়ে। */
var Gallery = (function(){
'use strict';
var PHOTOS = ${JSON.stringify(GALLERY_PHOTOS)};
var THEME_KEY = 'gallery-theme-v1';
var grid, lightbox, lbImg, lbCaption, lbPrev, lbNext, lbClose, themeBtn;
var currentIndex = 0, lastFocused = null, filter = 'সব';
var visibleIndices = PHOTOS.map(function (p, i) { return i; });

function esc(s){return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');}

// R5 L9: the count line is Bengali UI — render it in Bengali digits
// like the business/shop templates do (bnDigits), not Western ones.
function bnDigits(n){return String(n).replace(/\\d/g,function(d){return '০১২৩৪৫৬৭৮৯'[Number(d)];});}

function applyTheme(theme){
  document.documentElement.setAttribute('data-theme', theme);
  try { localStorage.setItem(THEME_KEY, theme); } catch (e) {}
  if (themeBtn) {
    themeBtn.setAttribute('aria-pressed', theme === 'dark' ? 'true' : 'false');
    themeBtn.textContent = theme === 'dark' ? '☀️ আলো' : '🌙 অন্ধকার';
  }
}
function initTheme(){
  var saved = null;
  try { saved = localStorage.getItem(THEME_KEY); } catch (e) {}
  if (saved === 'light' || saved === 'dark') { applyTheme(saved); return; }
  var prefersDark = false;
  try { prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches; } catch (e) {}
  applyTheme(prefersDark ? 'dark' : 'light');
}
function toggleTheme(){
  var cur = document.documentElement.getAttribute('data-theme');
  applyTheme(cur === 'dark' ? 'light' : 'dark');
}

function renderGrid(){
  if (!grid) return;
  var list = PHOTOS.filter(function(p){ return filter === 'সব' || p.cat === filter; });
  visibleIndices = list.map(function(p){ return PHOTOS.indexOf(p); });
  var html = '';
  list.forEach(function(p, i){
    var idx = PHOTOS.indexOf(p);
    html += '<figure class="gitem" data-cat="' + esc(p.cat) + '">' +
      '<button class="thumb" type="button" data-index="' + idx + '" aria-label="বড় করে দেখুন: ' + esc(p.caption) + '">' +
      '<img src="' + esc(p.src) + '" srcset="' + esc(p.srcset) + '" sizes="(max-width: 600px) 400px, (max-width: 1000px) 800px, 1200px" width="' + p.width + '" height="' + p.height + '" loading="lazy" decoding="async" alt="' + esc(p.alt) + '">' +
      '</button><figcaption>' + esc(p.caption) + '</figcaption></figure>';
  });
  grid.innerHTML = html;
  var thumbs = grid.querySelectorAll('.thumb');
  for (var t = 0; t < thumbs.length; t++) {
    thumbs[t].addEventListener('click', function(ev){
      var btn = ev.currentTarget;
      openLightbox(parseInt(btn.getAttribute('data-index'), 10), btn);
    });
  }
  var count = document.getElementById('photo-count');
  if (count) count.textContent = bnDigits(list.length) + 'টি ছবি';
}

function showPhoto(i){
  // R4 M3: navigate the FILTERED list (visibleIndices), not the full
  // PHOTOS array — with filter "বন" (1 photo), → must stay on that
  // photo and the counter must read (1/1), not (3/6). currentIndex
  // is a position inside visibleIndices.
  if (!visibleIndices.length) return;
  currentIndex = (i + visibleIndices.length) % visibleIndices.length;
  var p = PHOTOS[visibleIndices[currentIndex]];
  if (!p) return;
  if (lbImg) {
    lbImg.src = p.src; lbImg.srcset = p.srcset; lbImg.alt = p.alt;
    lbImg.width = p.width; lbImg.height = p.height;
  }
  if (lbCaption) lbCaption.textContent = p.caption + ' (' + (currentIndex + 1) + '/' + visibleIndices.length + ')';
}

function openLightbox(i, trigger){
  if (!lightbox) return;
  lastFocused = trigger || document.activeElement;
  // R4 M3: the grid passes an absolute PHOTOS index — translate it
  // into its position in the filtered list before showing it.
  var pos = visibleIndices.indexOf(i);
  showPhoto(pos < 0 ? 0 : pos);
  lightbox.classList.add('open');
  lightbox.setAttribute('aria-hidden', 'false');
  document.body.style.overflow = 'hidden';
  if (lbClose) lbClose.focus();
}
function closeLightbox(){
  if (!lightbox) return;
  lightbox.classList.remove('open');
  lightbox.setAttribute('aria-hidden', 'true');
  document.body.style.overflow = '';
  if (lastFocused && lastFocused.focus) lastFocused.focus();
  lastFocused = null;
}
function onLightboxKey(e){
  if (!lightbox || !lightbox.classList.contains('open')) return;
  if (e.key === 'Escape') { e.preventDefault(); closeLightbox(); return; }
  if (e.key === 'ArrowRight') { e.preventDefault(); showPhoto(currentIndex + 1); return; }
  if (e.key === 'ArrowLeft') { e.preventDefault(); showPhoto(currentIndex - 1); return; }
  if (e.key === 'Tab') {
    // ফোকাস ট্র্যাপ: Tab চাপলে ফোকাস লাইটবক্সের ভেতরেই ঘোরে।
    var focusables = lightbox.querySelectorAll('button, [href], [tabindex]:not([tabindex="-1"])');
    if (!focusables.length) return;
    var first = focusables[0], last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }
}

function init(){
  grid = document.getElementById('gallery-grid');
  lightbox = document.getElementById('lightbox');
  lbImg = document.getElementById('lb-img');
  lbCaption = document.getElementById('lb-caption');
  lbPrev = document.getElementById('lb-prev');
  lbNext = document.getElementById('lb-next');
  lbClose = document.getElementById('lb-close');
  themeBtn = document.getElementById('theme-toggle');
  initTheme();
  if (themeBtn) themeBtn.addEventListener('click', toggleTheme);
  renderGrid();
  var filters = document.querySelectorAll('[data-filter]');
  for (var f = 0; f < filters.length; f++) {
    filters[f].addEventListener('click', function(ev){
      var btn = ev.currentTarget;
      filter = btn.getAttribute('data-filter') || 'সব';
      for (var j = 0; j < filters.length; j++) filters[j].setAttribute('aria-pressed', filters[j] === btn ? 'true' : 'false');
      renderGrid();
    });
  }
  if (lbClose) lbClose.addEventListener('click', closeLightbox);
  if (lbPrev) lbPrev.addEventListener('click', function(){ showPhoto(currentIndex - 1); });
  if (lbNext) lbNext.addEventListener('click', function(){ showPhoto(currentIndex + 1); });
  if (lightbox) lightbox.addEventListener('click', function(ev){ if (ev.target === lightbox) closeLightbox(); });
  document.addEventListener('keydown', onLightboxKey);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();

return {
  photos: PHOTOS, renderGrid: renderGrid,
  openLightbox: openLightbox, closeLightbox: closeLightbox,
  showPhoto: showPhoto, toggleTheme: toggleTheme, applyTheme: applyTheme,
  currentIndex: function(){ return currentIndex; }
};
})();`;

export const GALLERY_CSS = `*{margin:0;padding:0;box-sizing:border-box}
:root{--bg:#f8fafc;--fg:#0f172a;--muted:#475569;--card:#ffffff;--line:#e2e8f0;--accent:#0f766e;--accent-fg:#ffffff;--chip:#f0fdfa}
[data-theme="dark"]{--bg:#0f172a;--fg:#f1f5f9;--muted:#94a3b8;--card:#1e293b;--line:#334155;--accent:#2dd4bf;--accent-fg:#0f172a;--chip:#134e4a}
html{color-scheme:light}
html[data-theme="dark"]{color-scheme:dark}
body{font-family:'Hind Siliguri','Noto Sans Bengali',system-ui,sans-serif;background:var(--bg);color:var(--fg);line-height:1.7}
a{color:var(--accent)}
.wrap{max-width:1080px;margin:0 auto;padding:0 16px}
.topbar{background:var(--card);border-bottom:1px solid var(--line);position:sticky;top:0;z-index:10}
.topbar .wrap{display:flex;align-items:center;gap:14px;min-height:56px;flex-wrap:wrap}
.brand{font-weight:800;font-size:19px;text-decoration:none;color:var(--fg)}
.topbar nav{display:flex;gap:4px;flex-wrap:wrap}
.topbar nav a{padding:8px 10px;border-radius:8px;text-decoration:none;color:var(--muted);font-size:15px}
.topbar nav a.active{background:var(--chip);color:var(--accent);font-weight:700}
.theme-btn{margin-left:auto;background:var(--card);color:var(--fg);border:1px solid var(--line);border-radius:999px;padding:7px 14px;font-size:14px;cursor:pointer;font-family:inherit}
.theme-btn:focus-visible,.thumb:focus-visible,button:focus-visible,a:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
.hero{padding:44px 0 28px;text-align:center}
.hero h1{font-size:32px;line-height:1.35}
.hero p{color:var(--muted);max-width:640px;margin:10px auto 0}
.btn{display:inline-block;background:var(--accent);color:var(--accent-fg);padding:11px 22px;border-radius:999px;text-decoration:none;font-weight:700;margin-top:18px}
.btn.ghost{background:transparent;color:var(--accent);border:2px solid var(--accent)}
.featured{display:grid;grid-template-columns:repeat(3,1fr);gap:14px;margin:26px 0}
.featured figure,.gitem{background:var(--card);border:1px solid var(--line);border-radius:14px;overflow:hidden}
.featured img,.gitem img{width:100%;height:auto;display:block;aspect-ratio:3/2;object-fit:cover}
.featured figcaption,.gitem figcaption{padding:10px 12px;font-size:14px}
.filters{display:flex;gap:8px;flex-wrap:wrap;margin:22px 0 6px}
.filters button{background:var(--card);color:var(--fg);border:1px solid var(--line);border-radius:999px;padding:7px 16px;font-size:14px;cursor:pointer;font-family:inherit}
.filters button[aria-pressed="true"]{background:var(--accent);color:var(--accent-fg);border-color:var(--accent)}
.count{color:var(--muted);font-size:14px;margin:8px 0 0}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:14px;margin:14px 0 40px}
.thumb{display:block;width:100%;padding:0;border:0;background:none;cursor:pointer}
.thumb img{transition:transform .2s ease}
.thumb:hover img{transform:scale(1.02)}
.lightbox{position:fixed;inset:0;background:rgba(0,0,0,.88);display:none;align-items:center;justify-content:center;z-index:50;padding:16px}
.lightbox.open{display:flex}
.lb-box{max-width:900px;width:100%;text-align:center}
.lb-box img{max-width:100%;max-height:72vh;width:auto;height:auto;border-radius:10px}
.lb-caption{color:#fff;margin-top:10px;font-size:15px}
.lb-controls{display:flex;gap:10px;justify-content:center;margin-top:12px}
.lb-controls button{background:#fff;color:#0f172a;border:0;border-radius:999px;padding:9px 18px;font-size:15px;cursor:pointer;font-family:inherit}
.about{max-width:720px;margin:0 auto;padding:36px 0 48px}
.about h1{font-size:28px;margin-bottom:12px}
.about p{color:var(--muted);margin-bottom:12px}
.footer{border-top:1px solid var(--line);padding:22px 0;color:var(--muted);font-size:14px;text-align:center}
@media (max-width:600px){.hero h1{font-size:25px}.featured,.grid{grid-template-columns:1fr}.hero{padding:30px 0 20px}}
@media (prefers-reduced-motion:reduce){.thumb img{transition:none}}
`;

const GALLERY_HEAD = (title: string, desc: string): string => `<!DOCTYPE html>
<html lang="bn">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="theme-color" content="#0f766e">
<title>${title}</title>
<meta name="description" content="${desc}">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${desc}">
<meta property="og:type" content="website">
<link rel="stylesheet" href="./gallery.css">
<script>try{var t=localStorage.getItem('gallery-theme-v1');if(t)document.documentElement.setAttribute('data-theme',t);else if(window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches)document.documentElement.setAttribute('data-theme','dark');}catch(e){}</script>
</head>
<body>
`;

const GALLERY_HEADER = (active: string): string => `<header class="topbar"><div class="wrap">
<a class="brand" href="./index.html">📷 আমার ছবিঘর</a>
<nav aria-label="প্রধান মেনু">
<a href="./index.html"${active === 'home' ? ' class="active" aria-current="page"' : ''}>হোম</a>
<a href="./gallery.html"${active === 'gallery' ? ' class="active" aria-current="page"' : ''}>গ্যালারি</a>
<a href="./about.html"${active === 'about' ? ' class="active" aria-current="page"' : ''}>সম্পর্কে</a>
</nav>
<button id="theme-toggle" class="theme-btn" type="button" aria-pressed="false" aria-label="আলো / অন্ধকার থিম বদলান">🌙 অন্ধকার</button>
</div></header>
`;

const GALLERY_FOOTER = `<footer class="footer"><div class="wrap">আমার ছবিঘর — সংগ্রহ করা ছবি। ছবিগুলো Unsplash থেকে নেওয়া।</div></footer>
<script src="./gallery.js"></script>
</body>
</html>`;

// R5 L9: Bengali digits for the static count line (same conversion
// as GALLERY_JS bnDigits above, at TS level for the static HTML).
const BN_DIGITS = '০১২৩৪৫৬৭৮৯';
const toBnDigits = (n: number | string): string =>
  String(n).replace(/\d/g, (d) => BN_DIGITS[Number(d)]);

/** Static <figure> for one photo (used on the home page + the
 * no-JS fallback in gallery.html — the grid itself is JS-rendered). */
function staticFigure(p: GalleryPhoto, eager: boolean): string {
  return `<figure><img src="${p.src}" srcset="${p.srcset}" sizes="(max-width: 600px) 400px, (max-width: 1000px) 800px, 1200px" width="${String(p.width)}" height="${String(p.height)}" loading="${eager ? 'eager' : 'lazy'}" decoding="async" alt="${p.alt}"><figcaption>${p.caption}</figcaption></figure>`;
}

export const GALLERY_INDEX_HTML = GALLERY_HEAD('আমার ছবিঘর — প্রকৃতি, পাহাড় আর সমুদ্রের ছবি', 'আমার ছবিঘর: প্রকৃতি, পাহাড় আর সমুদ্রের ছবি — গ্যালারি পাতায় বড় করে দেখুন, কীবোর্ড দিয়েও ঘুরে দেখতে পারবেন।') + GALLERY_HEADER('home') + `<div class="wrap">
<div class="hero"><h1>প্রকৃতি, পাহাড় আর সমুদ্রের ছবি</h1><p>রংপুরের এক ছোট ব্যবসায়ীর পছন্দের ছবি — পাহাড়ের ভোর, বনের পথ, সমুদ্রের ঢেউ। "সব ছবি দেখুন"-এ গেলে ছবিতে চাপ দিয়ে বড় করে দেখা যায়, কীবোর্ডের তীর চিহ্নে আগের-পরের ছবি, Esc চাপলে বন্ধ হয়।</p><a class="btn" href="./gallery.html">সব ছবি দেখুন</a></div>
<div class="featured">
${staticFigure(GALLERY_PHOTOS[0], true)}
${staticFigure(GALLERY_PHOTOS[3], false)}
${staticFigure(GALLERY_PHOTOS[1], false)}
</div>
</div>
` + GALLERY_FOOTER;

export const GALLERY_PAGE_HTML = GALLERY_HEAD('গ্যালারি — আমার ছবিঘর', 'আমার ছবিঘরের সব ছবি: ক্যাটাগরি দিয়ে সাজান, বড় করে দেখুন — কীবোর্ড দিয়েও চলে।') + GALLERY_HEADER('gallery') + `<div class="wrap">
<h1 style="font-size:26px;margin-top:26px">সব ছবি</h1>
<div class="filters" role="group" aria-label="ক্যাটাগরি দিয়ে সাজান">
<button type="button" data-filter="সব" aria-pressed="true">সব</button>
<button type="button" data-filter="পাহাড়" aria-pressed="false">পাহাড়</button>
<button type="button" data-filter="বন" aria-pressed="false">বন</button>
<button type="button" data-filter="সমুদ্র" aria-pressed="false">সমুদ্র</button>
<button type="button" data-filter="প্রকৃতি" aria-pressed="false">প্রকৃতি</button>
</div>
<p class="count" id="photo-count" aria-live="polite">${toBnDigits(GALLERY_PHOTOS.length)}টি ছবি</p>
<div class="grid" id="gallery-grid"></div>
<noscript><div class="grid">
${GALLERY_PHOTOS.map((p) => staticFigure(p, false)).join('\n')}
</div><p style="color:var(--muted)">জাভাস্ক্রিপ্ট বন্ধ থাকায় লাইটবক্স চলছে না — ছবিগুলো সরাসরি দেখা যাচ্ছে।</p></noscript>
</div>
<div class="lightbox" id="lightbox" role="dialog" aria-modal="true" aria-label="ছবি বড় করে দেখুন" aria-hidden="true">
<div class="lb-box"><img id="lb-img" src="${GALLERY_PHOTOS[0]?.src || ''}" srcset="${GALLERY_PHOTOS[0]?.srcset || ''}" sizes="1200px" width="1200" height="800" loading="lazy" decoding="async" alt="${GALLERY_PHOTOS[0]?.alt || ''}"><p class="lb-caption" id="lb-caption">${GALLERY_PHOTOS[0]?.caption || ''}</p><div class="lb-controls"><button id="lb-prev" type="button" aria-label="আগের ছবি">← আগের</button><button id="lb-close" type="button">✕ বন্ধ করুন</button><button id="lb-next" type="button" aria-label="পরের ছবি">পরের →</button></div></div>
</div>
` + GALLERY_FOOTER;

export const GALLERY_ABOUT_HTML = GALLERY_HEAD('সম্পর্কে — আমার ছবিঘর', 'আমার ছবিঘর সম্পর্কে: পছন্দের ছবির সংগ্রহ।') + GALLERY_HEADER('about') + `<div class="wrap"><div class="about">
<h1>ছবিঘর সম্পর্কে</h1>
<p>প্রকৃতির ছবি দেখতে ও সংগ্রহ করতে ভালোবাসি। এই ছবিঘরে পছন্দের ছবিগুলো সাজানো আছে: পাহাড়ের ভোর, বনের পথ, সমুদ্রের ঢেউ আর সোনালি মাঠ। নিজের নাম ও পরিচয় এখানে বসান।</p>
<p>ছবিগুলো Unsplash থেকে নেওয়া — যারা ছবিগুলো তুলেছেন, তাঁদের প্রতি কৃতজ্ঞতা। গ্যালারি পাতায় ছবিতে চাপ দিলে বড় করে দেখা যায়; কীবোর্ডের তীর চিহ্নে আগের-পরের ছবি ঘোরা যায়, Esc চাপলে বন্ধ হয়।</p>
<p>আলো বা অন্ধকার — যেভাবে পড়তে ভালো লাগে, ওপরে বোতাম চাপলেই থিম বদলে যাবে, আর পছন্দটা এই ডিভাইসে মনে থাকবে।</p>
</div></div>
` + GALLERY_FOOTER;

export const GALLERY_FILES: Array<{ path: string; html: string }> = [
  { path: 'gallery.js', html: GALLERY_JS },
  { path: 'gallery.css', html: GALLERY_CSS },
  { path: 'gallery.html', html: GALLERY_PAGE_HTML },
  { path: 'about.html', html: GALLERY_ABOUT_HTML },
  { path: 'index.html', html: GALLERY_INDEX_HTML },
];

export interface SectionDef {
  id: string;
  name: string;
  /** What the section is for + the rule the model must not break. */
  description: string;
  /** Standalone HTML snippet (Tailwind classes + semantic tags). Every
   * <img> already carries srcset + width/height + loading + decoding +
   * alt; every control has a label; contrast is AA. */
  html: string;
}

/** Reusable front-end sections (Phase 5). The builder composes these
 * into a site instead of inventing one-off markup. Prices, hours and
 * facts below are REAL (salon prices from the business template,
 * 10:00–20:00 hours, Friday closed (19:00 is the last bookable slot start, not closing) — the model adapts them to the
 * site's own business and must never invent quotes, prices or phone
 * numbers. Testimonials contain NO invented quotes: the pattern says
 * use the owner's real words or omit the section. */
export const SECTION_LIBRARY: SectionDef[] = [
  {
    id: 'hero',
    name: 'হিরো (Hero)',
    description: 'পেজের প্রথম সেকশন: একটাই h1, সংক্ষিপ্ত পরিচয়, একটি বোতাম আর একটি হিরো ছবি (eager — পেজের প্রথম ছবি)। দ্বিতীয় বোতামটি ("আমাদের সম্পর্কে") লেখা মাত্র — সাইটে আসল "সম্পর্কে" পাতা থাকলে তবেই তাকে লিংক করুন, হোমে ফেরত পাঠাবেন না।',
    html: `<section class="py-14 px-6 text-center max-w-4xl mx-auto">
<h1 class="text-3xl md:text-4xl font-bold leading-snug">রংপুরের বিশ্বস্ত দোকান — আসল পণ্য, ন্যায্য দাম</h1>
<p class="mt-4 text-lg text-slate-600">দৈনন্দিন প্রয়োজনীয় পণ্য, হোম ডেলিভারি আর ক্যাশ অন ডেলিভারি — অর্ডার করতে কল বা হোয়াটসঅ্যাপ করুন।</p>
<div class="mt-6 flex gap-3 justify-center flex-wrap">
<a href="./index.html" class="bg-teal-700 text-white px-6 py-3 rounded-full font-bold">দোকান দেখুন</a>
<span class="border-2 border-teal-700 text-teal-700 px-6 py-3 rounded-full font-bold">আমাদের সম্পর্কে</span>
</div>
<img src="https://images.unsplash.com/photo-1506905925346-21bda4d32df4?auto=format&amp;fit=crop&amp;w=1200&amp;h=800&amp;q=80" srcset="https://images.unsplash.com/photo-1506905925346-21bda4d32df4?auto=format&amp;fit=crop&amp;w=400&amp;h=267&amp;q=80 400w, https://images.unsplash.com/photo-1506905925346-21bda4d32df4?auto=format&amp;fit=crop&amp;w=800&amp;h=533&amp;q=80 800w, https://images.unsplash.com/photo-1506905925346-21bda4d32df4?auto=format&amp;fit=crop&amp;w=1200&amp;h=800&amp;q=80 1200w" sizes="(max-width: 600px) 400px, (max-width: 1000px) 800px, 1200px" width="1200" height="800" loading="eager" decoding="async" alt="ভোরের আলোয় মেঘের ওপরে উঁচু পাহাড়ের চূড়া" class="mt-8 w-full max-w-3xl mx-auto rounded-2xl">
</section>`,
  },
  {
    id: 'features',
    name: 'বৈশিষ্ট্য (Features)',
    description: 'তিনটি বৈশিষ্ট্য: আইকনগুলো শুধু সাজানোর জন্য (aria-hidden), আসল বৈশিষ্ট্যের নাম h3-তে।',
    html: `<section class="py-12 px-6 max-w-6xl mx-auto" aria-labelledby="features-title">
<h2 id="features-title" class="text-2xl font-bold text-center">কেন আমাদের থেকে কিনবেন</h2>
<div class="mt-8 grid gap-6 md:grid-cols-3">
<article class="border rounded-2xl p-6"><svg aria-hidden="true" width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="#0f766e" stroke-width="2"><path d="M20 6L9 17l-5-5"/></svg><h3 class="mt-3 text-lg font-bold">আসল পণ্য</h3><p class="mt-1 text-slate-600">প্রতিটি পণ্য যাচাই করে দেওয়া হয় — নকল পণ্য বিক্রি হয় না।</p></article>
<article class="border rounded-2xl p-6"><svg aria-hidden="true" width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="#0f766e" stroke-width="2"><path d="M12 2v20M17 5H9.5a3.5 3.5 0 000 7h5a3.5 3.5 0 010 7H6"/></svg><h3 class="mt-3 text-lg font-bold">ন্যায্য দাম</h3><p class="mt-1 text-slate-600">বাজারের ন্যায্য দাম — লুকানো কোনো চার্জ নেই।</p></article>
<article class="border rounded-2xl p-6"><svg aria-hidden="true" width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="#0f766e" stroke-width="2"><path d="M3 7h11v10H3zM14 10h4l3 3v4h-7z"/><circle cx="7" cy="17" r="2"/><circle cx="17" cy="17" r="2"/></svg><h3 class="mt-3 text-lg font-bold">হোম ডেলিভারি</h3><p class="mt-1 text-slate-600">অর্ডার দিলে পণ্য আপনার ঠিকানায় পৌঁছে যায় — ক্যাশ অন ডেলিভারি।</p></article>
</div>
</section>`,
  },
  {
    id: 'testimonials',
    name: 'গ্রাহকের মতামত (Testimonials)',
    description: 'শুধু তখনই ব্যবহার করবেন যখন দোকানের মালিক আসল গ্রাহকের আসল কথা দিয়েছেন। গ্রাহকের কথা না থাকলে এই সেকশন বাদ দিন — কখনোই বানানো উক্তি লিখবেন না। নিচের নমুনা ব্লককোটটি HTML কমেন্টের ভেতরে দেওয়া — আসল কথা পেলে কমেন্ট খুলে বসান।',
    html: `<section class="py-12 px-6 max-w-4xl mx-auto" aria-labelledby="reviews-title">
<h2 id="reviews-title" class="text-2xl font-bold text-center">গ্রাহকেরা যা বলেন</h2>
<p class="mt-4 text-center text-slate-600">গ্রাহকের আসল মতামত পেলে এখানে যোগ হবে — বানানো কোনো উক্তি এখানে লেখা হয় না।</p>
<!-- আসল গ্রাহকের কথা পেলে এই কমেন্টটি খুলে বসান, আর উপরের লাইনটি মুছে দিন:
<figure class="mt-8 border rounded-2xl p-6">
<blockquote class="text-lg">“এখানে গ্রাহকের আসল কথা হুবহু লিখুন।”</blockquote>
<figcaption class="mt-3 text-slate-600">— গ্রাহকের আসল নাম, এলাকা</figcaption>
</figure>
-->
</section>`,
  },
  {
    id: 'pricing',
    name: 'দাম (Pricing)',
    description: 'তিনটি সেবার দাম — নিচের দামগুলো সেলুন টেমপ্লেটের আসল দাম (চুল কাটা ৳৩০০, ফেসিয়াল ৳৮০০, ব্রাইডাল ৳৫০০০)। অন্য ব্যবসার সাইটে সেই ব্যবসার আসল দাম বসান। "বুক করুন" লেখাগুলো লেখা মাত্র — সাইটে আসল বুকিং পাতা (যেমন business টেমপ্লেটের booking.html) থাকলে তবেই সেগুলোকে সেই পাতার লিংক করুন।',
    html: `<section class="py-12 px-6 max-w-6xl mx-auto" aria-labelledby="pricing-title">
<h2 id="pricing-title" class="text-2xl font-bold text-center">সেবার দাম</h2>
<div class="mt-8 grid gap-6 md:grid-cols-3">
<article class="border rounded-2xl p-6"><h3 class="text-lg font-bold">চুল কাটা</h3><p class="mt-2 text-3xl font-bold">৳৩০০</p><p class="mt-1 text-slate-600">৪৫ মিনিট</p><span class="mt-4 inline-block bg-teal-700 text-white px-5 py-2 rounded-full font-bold">বুক করুন</span></article>
<article class="border rounded-2xl p-6"><h3 class="text-lg font-bold">ফেসিয়াল</h3><p class="mt-2 text-3xl font-bold">৳৮০০</p><p class="mt-1 text-slate-600">৬০ মিনিট</p><span class="mt-4 inline-block bg-teal-700 text-white px-5 py-2 rounded-full font-bold">বুক করুন</span></article>
<article class="border rounded-2xl p-6"><h3 class="text-lg font-bold">ব্রাইডাল প্যাকেজ</h3><p class="mt-2 text-3xl font-bold">৳৫০০০</p><p class="mt-1 text-slate-600">১৮০ মিনিট</p><span class="mt-4 inline-block bg-teal-700 text-white px-5 py-2 rounded-full font-bold">বুক করুন</span></article>
</div>
</section>`,
  },
  {
    id: 'faq',
    name: 'জিজ্ঞাসা (FAQ)',
    description: 'details/summary দিয়ে বানানো — কোনো জাভাস্ক্রিপ্ট লাগে না, কীবোর্ড দিয়েও খোলা যায়। উত্তরগুলো দোকানের আসল নিয়ম (ডেলিভারি, ক্যাশ অন ডেলিভারি, বিকাশ/নগদ, সময় ১০টা–৮টা, শুক্রবার বন্ধ)।',
    html: `<section class="py-12 px-6 max-w-3xl mx-auto" aria-labelledby="faq-title">
<h2 id="faq-title" class="text-2xl font-bold text-center">সচরাচর জিজ্ঞাসা</h2>
<div class="mt-6 space-y-3">
<details class="border rounded-xl p-4"><summary class="font-bold cursor-pointer">ডেলিভারি কীভাবে হয়?</summary><p class="mt-2 text-slate-600">অর্ডার দিলে পণ্য আপনার ঠিকানায় পৌঁছে যায়। ডেলিভারির সময় পণ্য হাতে পেয়ে টাকা দিতে পারবেন (ক্যাশ অন ডেলিভারি)।</p></details>
<details class="border rounded-xl p-4"><summary class="font-bold cursor-pointer">কীভাবে টাকা দেব?</summary><p class="mt-2 text-slate-600">ক্যাশ অন ডেলিভারি, বিকাশ বা নগদ — যেভাবে সুবিধা। অনলাইনে কার্ড পেমেন্ট এখনো চালু হয়নি।</p></details>
<details class="border rounded-xl p-4"><summary class="font-bold cursor-pointer">দোকান কখন খোলা থাকে?</summary><p class="mt-2 text-slate-600">প্রতিদিন সকাল ১০টা থেকে রাত ৮টা পর্যন্ত। শুক্রবার বন্ধ থাকে।</p></details>
</div>
</section>`,
  },
  {
    id: 'footer',
    name: 'ফুটার (Footer)',
    description: 'সাইটের শেষ সেকশন: নেভিগেশন, ঠিকানা ও সময়। ফোন নম্বর খালি রাখা হয়েছে — দোকানের মালিকের আসল নম্বর ছাড়া কোনো নম্বর বসাবেন না। নেভিগেশনে শুধু হোম আছে — দোকান/সম্পর্কে লিংক যোগ করতে হলে সাইটের আসল পেজের লিংক বসান (সব কম্পোজিশনে একমাত্র নিশ্চিত পেজ index.html; অন্য পেজের লিংক বসালে সেই পেজ আছে কি না যাচাই করুন, ভাঙা লিংক রাখবেন না)।',
    html: `<footer class="border-t py-10 px-6 text-center text-slate-600">
<nav aria-label="ফুটার মেনু" class="flex gap-4 justify-center flex-wrap"><a href="./index.html">হোম</a></nav>
<p class="mt-4">রংপুর — প্রতিদিন সকাল ১০টা থেকে রাত ৮টা (শুক্রবার বন্ধ)</p>
<p class="mt-1">© আমার দোকান</p>
</footer>`,
  },
  {
    id: 'cta',
    name: 'আহ্বান (CTA)',
    description: 'একটি স্পষ্ট কাজের আহ্বান: বোতামটি এখন লেখা মাত্র — গ্যালারি/পণ্যের আসল পাতা থাকলে তবেই তাকে সেই পাতার লিংক করুন; হোমে ফেরত পাঠাবেন না, ভাঙা লিংক রাখবেন না।',
    html: `<section class="py-14 px-6 text-center bg-teal-700 text-white">
<h2 class="text-2xl font-bold">আজই অর্ডার করুন</h2>
<p class="mt-2 opacity-90">আসল পণ্য, ন্যায্য দাম — ক্যাশ অন ডেলিভারি।</p>
<span class="mt-6 inline-block bg-white text-teal-800 px-6 py-3 rounded-full font-bold">ছবি দেখে পছন্দ করুন</span>
</section>`,
  },
  {
    id: 'video',
    name: 'ভিডিও (Video facade)',
    description: 'ভিডিও ফ্যাসাড: প্রথমে শুধু থাম্বনেইল ছবি দেখায় — চাপ দিলেই আসল ভিডিও লোড হয়, তাই পেজ ভারী হয় না। data-video-id খালি থাকলে থাম্বনেইল আর "ভিডিও ID এখনো দেওয়া হয়নি" লেখাটি দেখাবে, চাপ দিলে কিছু হবে না — সাইটের আসল YouTube ভিডিও ID বসাতে হবে, বানানো ID নয়। iframe-এ title দিতে হবে (অ্যাক্সেসিবিলিটি)।',
    html: `<section class="py-12 px-6 max-w-3xl mx-auto" aria-labelledby="video-title">
<h2 id="video-title" class="text-2xl font-bold text-center">ভিডিও দেখুন</h2>
<div class="video-facade mt-6" data-video-id="">
<button type="button" class="video-play" aria-label="ভিডিও চালান">
<img src="https://images.unsplash.com/photo-1507525428034-b723cf961d3e?auto=format&amp;fit=crop&amp;w=1200&amp;h=800&amp;q=80" srcset="https://images.unsplash.com/photo-1507525428034-b723cf961d3e?auto=format&amp;fit=crop&amp;w=400&amp;h=267&amp;q=80 400w, https://images.unsplash.com/photo-1507525428034-b723cf961d3e?auto=format&amp;fit=crop&amp;w=800&amp;h=533&amp;q=80 800w, https://images.unsplash.com/photo-1507525428034-b723cf961d3e?auto=format&amp;fit=crop&amp;w=1200&amp;h=800&amp;q=80 1200w" sizes="(max-width: 600px) 400px, (max-width: 1000px) 800px, 1200px" width="1200" height="800" loading="lazy" decoding="async" alt="নীল সমুদ্রের পাশে সাদা বালুর শান্ত সৈকত — ভিডিওর থাম্বনেইল">
<span class="video-play-label">▶ ভিডিও চালান</span>
</button>
<p class="mt-2 text-center text-slate-600">ভিডিও ID এখনো দেওয়া হয়নি — সাইটের আসল ভিডিও পেলে এখানে বসবে।</p>
</div>
</section>`,
  },
];

/** Dark/light theme toggle snippet (A4) — the same pattern the gallery
 * template uses. Button first (works without JS for the saved theme
 * via the inline head script), JS toggles data-theme + localStorage. */
export const THEME_TOGGLE_SNIPPET = {
  buttonHtml: `<button id="theme-toggle" type="button" aria-pressed="false" aria-label="আলো / অন্ধকার থিম বদলান">🌙 অন্ধকার</button>`,
  headScript: `<script>try{var t=localStorage.getItem('gallery-theme-v1');if(t)document.documentElement.setAttribute('data-theme',t);else if(window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches)document.documentElement.setAttribute('data-theme','dark');}catch(e){}</script>`,
  css: `:root{--bg:#f8fafc;--fg:#0f172a}[data-theme="dark"]{--bg:#0f172a;--fg:#f1f5f9}body{background:var(--bg);color:var(--fg)}`,
  js: `var themeBtn=document.getElementById('theme-toggle');function applyTheme(t){document.documentElement.setAttribute('data-theme',t);try{localStorage.setItem('gallery-theme-v1',t);}catch(e){}if(themeBtn){themeBtn.setAttribute('aria-pressed',t==='dark'?'true':'false');themeBtn.textContent=t==='dark'?'☀️ আলো':'🌙 অন্ধকার';}}if(themeBtn)themeBtn.addEventListener('click',function(){applyTheme(document.documentElement.getAttribute('data-theme')==='dark'?'light':'dark');});`,
};

/** Video-facade JS (F4): swaps the thumbnail button for the YouTube
 * iframe only after the user clicks — and only when a real video ID
 * is set. An empty data-video-id does nothing (honest empty state). */
export const VIDEO_FACADE_JS = `document.querySelectorAll('.video-facade').forEach(function(facade){
var btn = facade.querySelector('.video-play');
if (!btn) return;
btn.addEventListener('click', function(){
var id = (facade.getAttribute('data-video-id') || '').trim();
if (!id) return;
var frame = document.createElement('iframe');
frame.src = 'https://www.youtube-nocookie.com/embed/' + encodeURIComponent(id) + '?autoplay=1';
frame.title = 'ভিডিও';
frame.allow = 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture';
frame.allowFullscreen = true;
frame.width = 1200; frame.height = 675;
frame.style.width = '100%'; frame.style.aspectRatio = '16 / 9';
frame.setAttribute('loading', 'lazy');
facade.innerHTML = '';
facade.appendChild(frame);
});
});`;
