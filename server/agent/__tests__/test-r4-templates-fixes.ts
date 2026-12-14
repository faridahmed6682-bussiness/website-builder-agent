// Round 4 templates fixes — M1 (per-session SW cache family), M2
// (business booking send path), M3 (lightbox follows the filter),
// M4 (checkpoint restores every page), L1–L12 (landing claims,
// salon Friday, order WhatsApp retry, session robots, relative
// icons, RSS pubDate, blog empty state, late-day slots message,
// gallery home copy, maps skill keyless-first, manifest
// orientation, per-file precache).
//
// Run: npx tsx server/agent/__tests__/test-r4-templates-fixes.ts
// Exit 0 on pass, non-zero on failure.
//
// Grounding: the R4 audit probes (r4/templates.md) — the lightbox
// probe (filter "বন" → ArrowRight left the filtered set), the salon
// Friday probe (2026-12-04 booked), the RSS probe (dateless post
// stamped with generation time), the deploy probe (session
// robots.txt with host-root Disallow lines, /icon.svg links).
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

process.env.SERVER_AUTH_TOKEN = 'r4-test-token';
process.env.GITHUB_TOKEN = 'r4-test-token';
process.env.RENDER_API_KEY = 'r4-test-token';
process.env.NODE_ENV = 'test';
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r4-templates-'));
fs.mkdirSync(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

const { deployHtmlFile, generateBlogRssFeed } = await import('../websiteDeployer.js');
const { STATIC_TEMPLATES } = await import('../../../src/lib/templates.ts');
const { SHOP_JS } = await import('../../../src/lib/shopTemplate.ts');
const { BLOG_JS } = await import('../../../src/lib/blogTemplate.ts');
const { BUSINESS_JS } = await import('../../../src/lib/businessTemplate.ts');
const { GALLERY_JS, GALLERY_PHOTOS, GALLERY_INDEX_HTML, GALLERY_ABOUT_HTML } = await import('../../../src/lib/mediaTemplate.ts');
const { checkpointFileName, checkpointSubPages } = await import('../../../src/lib/db.ts');
const { getSkillByName } = await import('../skillsRegistry.js');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL: ${name}: ${msg}`);
  }
}

function isoOf(d: Date): string {
  return String(d.getFullYear()) + '-' + ('0' + String(d.getMonth() + 1)).slice(-2) + '-' + ('0' + String(d.getDate())).slice(-2);
}

type FakeEl = {
  innerHTML: string;
  textContent: string;
  style: Record<string, string>;
  value: string;
  disabled: boolean;
  min: string;
  src: string;
};
function makeFakeEl(): FakeEl {
  return { innerHTML: '', textContent: '', style: {}, value: '', disabled: false, min: '', src: '' };
}
function makeLsStore(): { store: Map<string, string>; stub: { getItem: (k: string) => string | null; setItem: (k: string, v: string) => void; removeItem: (k: string) => void } } {
  const store = new Map<string, string>();
  return {
    store,
    stub: {
      getItem: (k: string) => { const v = store.get(k); return v === undefined ? null : v; },
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    },
  };
}
function makeDocStub(): { elements: Map<string, FakeEl>; stub: Record<string, unknown> } {
  const elements = new Map<string, FakeEl>();
  const stub: Record<string, unknown> = {
    querySelectorAll: () => [],
    querySelector: () => null,
    getElementById: (id: string) => {
      let el = elements.get(id);
      if (!el) { el = makeFakeEl(); elements.set(id, el); }
      return el;
    },
    addEventListener: () => { /* no-op */ },
    documentElement: { lang: 'bn' },
    readyState: 'complete',
  };
  return { elements, stub };
}

// --- Deploy setup (shared by the deployer checks) -------------------------
const sessionId = 'r4-templates-test';
const sessionDir = path.join(tmpDir, 'projects', sessionId);
const indexHtml = '<!DOCTYPE html><html><head><title>T</title></head><body><h1>Shop</h1></body></html>';
const baseUrl = 'https://example.com';
const deployed = await deployHtmlFile(indexHtml, sessionId, 'index.html', { baseUrl }) as { success: boolean };
assert.ok(deployed.success, 'setup: the index deploy must succeed');
const swJs = fs.readFileSync(path.join(sessionDir, 'sw.js'), 'utf-8');
const manifest = JSON.parse(fs.readFileSync(path.join(sessionDir, 'manifest.webmanifest'), 'utf-8')) as Record<string, unknown>;
const robots = fs.readFileSync(path.join(sessionDir, 'robots.txt'), 'utf-8');
const deployedIndex = fs.readFileSync(path.join(sessionDir, 'index.html'), 'utf-8');

// --- M1: per-session SW cache family ---------------------------------------
await check('M1: deployed SW uses a per-session cache family and deletes only that family', () => {
  assert.ok(swJs.includes(`nexus-pwa-${sessionId}-`), `CACHE_NAME must carry the session id, got: ${swJs.split('\n').find((l) => l.includes('CACHE_NAME')) ?? 'none'}`);
  assert.ok(swJs.includes('CACHE_PREFIX'), 'the SW must define CACHE_PREFIX');
  assert.ok(swJs.includes('key.indexOf(CACHE_PREFIX) === 0'), 'activate must delete only keys starting with this deployment family prefix');
  assert.ok(!swJs.includes('if (key !== CACHE_NAME) return caches.delete(key);'), 'the wholesale activate wipe must be gone');
});

// --- M2: business booking send path ----------------------------------------
type BizBooking = { id: string; serviceName: string; date: string; slot: string; price: number; name: string; phone: string; note: string };
type BizApi = {
  addBooking: (f: Record<string, unknown>) => { ok: boolean; errors?: string[]; booking?: BizBooking };
  getLastBooking: () => BizBooking | null;
  buildBookingWhatsAppMessage: (b: BizBooking) => string;
  bookingWhatsAppUrl: (b: BizBooking) => string;
  bookingMailto: (b: BizBooking) => string;
  renderBookingDetail: (boxId: string) => void;
  renderSlots: (boxId: string, dateStr: string, serviceId?: string) => void;
};
function runBiz(js: string): { Biz: BizApi; elements: Map<string, FakeEl> } {
  const ls = makeLsStore();
  const doc = makeDocStub();
  const sandbox: Record<string, unknown> = {
    localStorage: ls.stub,
    document: doc.stub,
    window: { localStorage: ls.stub },
    location: { search: '', href: 'https://example.com/index.html' },
    URL,
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(js, sandbox);
  const Biz = (sandbox as { Biz?: BizApi }).Biz;
  assert.ok(Biz, 'Biz global exposed');
  return { Biz, elements: doc.elements };
}
function openDayIso(offset = 1): string {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  while (d.getDay() === 5) d.setDate(d.getDate() + 1);
  return isoOf(d);
}
const bizConfiguredJs = BUSINESS_JS
  .replace("whatsappNumber: '',", "whatsappNumber: '8801712345678',")
  .replace("email: '',", "email: 'shop@example.com',");
assert.ok(bizConfiguredJs.includes("whatsappNumber: '8801712345678'"), 'setup: the configured Biz copy must carry the test number');

await check('M2: booking send URLs carry the booking to WhatsApp and mailto', () => {
  const { Biz } = runBiz(bizConfiguredJs);
  const day = openDayIso();
  const added = Biz.addBooking({ serviceId: 'facial', date: day, slot: '10:00', name: 'ফরিদ', phone: '01712345678', note: 'test' });
  assert.equal(added.ok, true, `setup booking must succeed, got ${JSON.stringify(added.errors ?? [])}`);
  const booking = added.booking as BizBooking;
  const wa = Biz.bookingWhatsAppUrl(booking);
  assert.ok(wa.startsWith('https://wa.me/8801712345678?text='), `WhatsApp URL must target the configured number, got ${wa}`);
  const waText = decodeURIComponent(wa.split('text=')[1]);
  assert.ok(waText.includes(`বুকিং আইডি: ${booking.id}`), 'WhatsApp message must carry the booking id');
  assert.ok(waText.includes(day) && waText.includes('10:00'), 'WhatsApp message must carry date + slot');
  const mail = Biz.bookingMailto(booking);
  assert.ok(mail.startsWith('mailto:shop@example.com?subject='), `mailto must target the configured email, got ${mail}`);
  assert.ok(decodeURIComponent(mail).includes(booking.id), 'mailto body must carry the booking id');
  assert.ok(Biz.buildBookingWhatsAppMessage(booking).includes('৳'), 'WhatsApp message must carry the price');
  // Empty config: no send path, no dead link.
  const { Biz: BizEmpty } = runBiz(BUSINESS_JS);
  assert.equal(BizEmpty.bookingWhatsAppUrl(booking), '', 'unconfigured WhatsApp must be empty, not a dead link');
  assert.equal(BizEmpty.bookingMailto(booking), '', 'unconfigured email must be empty, not a dead link');
});

await check('M2: booking-success shows send links when configured, honest note when not', () => {
  const day = openDayIso();
  const { Biz, elements } = runBiz(bizConfiguredJs);
  const added = Biz.addBooking({ serviceId: 'facial', date: day, slot: '10:00', name: 'ফরিদ', phone: '01712345678' });
  assert.equal(added.ok, true, 'setup booking must succeed');
  Biz.renderBookingDetail('detailBox');
  const html = elements.get('detailBox')?.innerHTML ?? '';
  assert.ok(html.includes('হোয়াটসঅ্যাপে বুকিং পাঠান'), 'success page must offer the WhatsApp send button');
  assert.ok(html.includes('wa.me/8801712345678'), 'success page WhatsApp link must target the configured number');
  assert.ok(html.includes('mailto:shop@example.com'), 'success page must offer the mailto send link');
  const { Biz: BizEmpty, elements: emptyEls } = runBiz(BUSINESS_JS);
  const addedEmpty = BizEmpty.addBooking({ serviceId: 'facial', date: day, slot: '11:00', name: 'ফরিদ', phone: '01712345678' });
  assert.equal(addedEmpty.ok, true, 'setup booking must succeed in the empty-config run');
  BizEmpty.renderBookingDetail('detailBox');
  const emptyHtml = emptyEls.get('detailBox')?.innerHTML ?? '';
  assert.ok(emptyHtml.includes('এই ডিভাইসে সংরক্ষিত'), 'without a number/email the page must say plainly the booking lives on this device');
  assert.ok(!emptyHtml.includes('wa.me/'), 'without a number the page must not render a WhatsApp link');
});

// --- M3: lightbox follows the filter ---------------------------------------
type VmEvent = { currentTarget: GalleryEl; target: GalleryEl; key?: string; shiftKey?: boolean; preventDefault: () => void };
class GalleryEl {
  id: string;
  tag: string;
  innerHTML = '';
  textContent = '';
  src = '';
  style: Record<string, string> = {};
  private attrs = new Map<string, string>();
  private listeners = new Map<string, Array<(ev: VmEvent) => void>>();
  private classes = new Set<string>();
  private thumbsCache: { html: string; thumbs: GalleryEl[] } | null = null;
  classList: { add: (c: string) => void; remove: (c: string) => void; contains: (c: string) => boolean };
  constructor(tag: string, id = '') {
    this.tag = tag;
    this.id = id;
    this.classList = {
      add: (c: string) => { this.classes.add(c); },
      remove: (c: string) => { this.classes.delete(c); },
      contains: (c: string) => this.classes.has(c),
    };
  }
  getAttribute(k: string): string | null { return this.attrs.get(k) ?? null; }
  setAttribute(k: string, v: string): void { this.attrs.set(k, v); }
  addEventListener(t: string, h: (ev: VmEvent) => void): void {
    const arr = this.listeners.get(t) ?? [];
    arr.push(h);
    this.listeners.set(t, arr);
  }
  click(): void {
    const hs = this.listeners.get('click') ?? [];
    for (const h of hs) h({ currentTarget: this, target: this, preventDefault: () => { /* no-op */ } });
  }
  focus(): void { /* no-op for the stub */ }
  querySelectorAll(sel: string): GalleryEl[] {
    if (sel !== '.thumb') return [];
    if (this.thumbsCache && this.thumbsCache.html === this.innerHTML) return this.thumbsCache.thumbs;
    const out: GalleryEl[] = [];
    const re = /<button class="thumb"[^>]*data-index="(\d+)"[^>]*>/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(this.innerHTML)) !== null) {
      const t = new GalleryEl('button');
      t.setAttribute('data-index', m[1]);
      out.push(t);
    }
    this.thumbsCache = { html: this.innerHTML, thumbs: out };
    return out;
  }
}
function makeGalleryDom(): {
  localStorageStub: { getItem: (k: string) => string | null; setItem: (k: string, v: string) => void; removeItem: (k: string) => void };
  documentStub: Record<string, unknown>;
  windowStub: Record<string, unknown>;
  filterButtons: GalleryEl[];
  mustEl: (id: string) => GalleryEl;
  dispatchKey: (key: string) => void;
} {
  const ls = makeLsStore();
  const els = new Map<string, GalleryEl>();
  const keyHandlers: Array<(ev: VmEvent) => void> = [];
  const getEl = (id: string): GalleryEl => {
    let el = els.get(id);
    if (!el) { el = new GalleryEl('div', id); els.set(id, el); }
    return el;
  };
  const filterButtons: GalleryEl[] = [];
  for (const cat of ['সব', 'পাহাড়', 'বন', 'সমুদ্র', 'প্রকৃতি']) {
    const b = new GalleryEl('button');
    b.setAttribute('data-filter', cat);
    b.setAttribute('aria-pressed', cat === 'সব' ? 'true' : 'false');
    b.textContent = cat;
    filterButtons.push(b);
  }
  const docEl = new GalleryEl('html', 'documentElement');
  const bodyEl = new GalleryEl('body', 'body');
  const documentStub: Record<string, unknown> = {
    getElementById: getEl,
    querySelectorAll: (sel: string) => (sel === '[data-filter]' ? filterButtons : []),
    querySelector: () => null,
    createElement: (tag: string) => new GalleryEl(tag),
    addEventListener: (t: string, h: (ev: VmEvent) => void) => { if (t === 'keydown') keyHandlers.push(h); },
    documentElement: docEl,
    body: bodyEl,
    readyState: 'complete',
    activeElement: null,
  };
  return {
    localStorageStub: ls.stub,
    documentStub,
    windowStub: { localStorage: ls.stub, matchMedia: () => ({ matches: false }) },
    filterButtons,
    mustEl: getEl,
    dispatchKey: (key: string) => {
      for (const h of keyHandlers) h({ currentTarget: docEl, target: docEl, key, shiftKey: false, preventDefault: () => { /* no-op */ } });
    },
  };
}

await check('M3: lightbox navigates the filtered set, not all photos', () => {
  const dom = makeGalleryDom();
  const sandbox: Record<string, unknown> = {
    localStorage: dom.localStorageStub,
    document: dom.documentStub,
    window: dom.windowStub,
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(GALLERY_JS, sandbox);
  type GalleryApi = {
    photos: Array<{ id: string; src: string; cat: string; caption: string }>;
    openLightbox: (i: number) => void;
    showPhoto: (i: number) => void;
  };
  const Gallery = (sandbox as { Gallery?: GalleryApi }).Gallery;
  assert.ok(Gallery, 'Gallery global exposed');
  const forest = (GALLERY_PHOTOS as Array<{ id: string; src: string; cat: string }>).find((p) => p.cat === 'বন');
  assert.ok(forest, 'a forest (বন) photo exists in the seed list');
  const forestBtn = dom.filterButtons.find((b) => b.getAttribute('data-filter') === 'বন');
  assert.ok(forestBtn, 'forest filter button exists');
  forestBtn.click();
  assert.equal(dom.mustEl('photo-count').textContent, '১টি ছবি'  /* R5 L9: Bengali digits */, 'forest filter shows 1 photo');
  const thumbs = dom.mustEl('gallery-grid').querySelectorAll('.thumb');
  assert.equal(thumbs.length, 1, 'grid has 1 thumbnail after filtering');
  thumbs[0].click();
  const caption = dom.mustEl('lb-caption').textContent;
  assert.ok(caption.includes('(1/1)'), `caption must read (1/1) on the filtered set, got ${caption}`);
  const firstSrc = dom.mustEl('lb-img').src;
  assert.equal(firstSrc, forest.src, 'lightbox opens on the forest photo');
  dom.dispatchKey('ArrowRight');
  assert.equal(dom.mustEl('lb-img').src, firstSrc, 'ArrowRight stays on the only filtered photo');
  assert.ok(dom.mustEl('lb-caption').textContent.includes('(1/1)'), 'caption still (1/1) after ArrowRight');
  Gallery.showPhoto(1);
  assert.equal(dom.mustEl('lb-img').src, firstSrc, 'showPhoto past the end wraps inside the filtered set');
});

// --- M4: checkpoint sub-page helpers ---------------------------------------
await check('M4: checkpointSubPages / checkpointFileName resolve sub-page names', () => {
  assert.deepEqual(
    checkpointSubPages(['/projects/sess1/booking.html', 'projects/sess1/business.js', 'booking.html', 'index.html', '/projects/sess1/index.html', 'projects/sess1/booking.html']),
    ['booking.html', 'business.js'],
    'mixed entry shapes resolve, index excluded, duplicates dropped',
  );
  assert.equal(checkpointFileName('/projects/sess1/booking.html'), 'booking.html', 'absolute session path resolves');
  assert.equal(checkpointFileName('projects/sess1/business.js'), 'business.js', 'relative session path resolves');
  assert.equal(checkpointFileName('booking.html'), 'booking.html', 'bare name passes through');
  assert.equal(checkpointFileName('index.html'), 'index.html', 'index resolves (callers exclude it)');
  assert.equal(checkpointFileName('../evil.html'), '', 'path escape rejected');
  assert.equal(checkpointFileName('projects/sess1/../evil.html'), '', 'embedded escape rejected');
  assert.equal(checkpointFileName(''), '', 'empty entry rejected');
  assert.deepEqual(checkpointSubPages([]), [], 'empty modifiedFiles yields no sub-pages');
});

// --- L1: landing claims -----------------------------------------------------
await check('L1: landing template carries no unsourced return/delivery/support claims', () => {
  const landing = (STATIC_TEMPLATES as Array<{ id: string }>).find((t) => t.id === 'landing');
  assert.ok(landing, 'landing template exists');
  const text = JSON.stringify(landing);
  for (const banned of ['সহজ রিটার্ন', '২৪ ঘণ্টা', '৪৮–৭২', '৭ দিনের মধ্যে', 'সকাল ৯টা']) {
    assert.ok(!text.includes(banned), `landing must not claim ${banned}`);
  }
});

// --- L2: salon refuses Friday ----------------------------------------------
await check('L2: salon bookNow refuses Friday', () => {
  const salon = (STATIC_TEMPLATES as Array<{ id: string; html?: string }>).find((t) => t.id === 'salon');
  assert.ok(salon?.html, 'salon template exists');
  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(salon.html);
  assert.ok(scriptMatch, 'salon script exists');
  assert.ok(scriptMatch[1].includes('bookNow'), 'salon script carries bookNow');
  const ls = makeLsStore();
  const doc = makeDocStub();
  const sandbox: Record<string, unknown> = {
    localStorage: ls.stub,
    document: doc.stub,
    window: { localStorage: ls.stub },
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(scriptMatch[1], sandbox);
  const bookNow = (sandbox as { bookNow?: (e: unknown) => boolean }).bookNow;
  assert.ok(bookNow, 'bookNow exposed');
  const fakeEvent = { preventDefault: () => { /* no-op */ }, target: { reset: () => { /* no-op */ } } };
  const friday = new Date();
  while (friday.getDay() !== 5) friday.setDate(friday.getDate() + 1);
  const saturday = new Date(friday);
  saturday.setDate(saturday.getDate() + 1);
  // Fill the form via the stub's getElementById (creates elements on demand).
  const getEl = doc.stub.getElementById as (id: string) => FakeEl;
  const fill = (dateIso: string): void => {
    getEl('salonPhone').value = '01712345678';
    getEl('salonName').value = 'ফাতেমা খাতুন';
    getEl('salonService').value = 'ফেসিয়াল — ৳৮০০';
    getEl('salonDate').value = dateIso;
  };
  fill(isoOf(friday));
  bookNow(fakeEvent);
  assert.ok(getEl('bookError').textContent.includes('শুক্রবার বন্ধ থাকে'), `Friday must be refused with the closed-day message, got ${getEl('bookError').textContent}`);
  assert.equal(ls.stub.getItem('salon-bookings-v1'), null, 'a refused Friday booking must not be stored');
  fill(isoOf(saturday));
  bookNow(fakeEvent);
  assert.equal(getEl('done').style.display, 'block', 'a Saturday booking shows the done message');
  const stored = JSON.parse(ls.stub.getItem('salon-bookings-v1') ?? '[]') as Array<{ date: string }>;
  assert.equal(stored.length, 1, 'one Saturday booking stored');
  assert.equal(stored[0]?.date, isoOf(saturday), 'stored booking carries the Saturday date');
});

// --- L3: order WhatsApp retry ----------------------------------------------
await check('L3: order-success offers a WhatsApp retry', () => {
  const ls = makeLsStore();
  const doc = makeDocStub();
  const randomQueue: number[] = [];
  const sandbox: Record<string, unknown> = {
    localStorage: ls.stub,
    document: doc.stub,
    window: { localStorage: ls.stub },
    Math: { floor: Math.floor, ceil: Math.ceil, random: () => (randomQueue.length ? (randomQueue.shift() as number) : 0.5), pow: Math.pow },
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(SHOP_JS, sandbox);
  type ShopApi = {
    config: { deliveryDhaka: number; freeDeliveryOver: number; whatsappNumber: string };
    products: Array<{ id: string; name: string; price: number }>;
    addToCart: (id: string, qty?: number) => unknown;
    buildOrder: (f: Record<string, unknown>) => { id: string };
    saveOrder: (o: unknown) => unknown;
    initOrderSuccess: () => void;
  };
  const Shop = (sandbox as { Shop?: ShopApi }).Shop;
  assert.ok(Shop, 'Shop global exposed');
  Shop.config.whatsappNumber = '8801712345678';
  Shop.addToCart('razor-12', 1);
  const order = Shop.buildOrder({ name: 'ফরিদ', phone: '01712345678', address: 'রংপুর সদর', area: 'dhaka', payment: 'cod', txnId: '' });
  Shop.saveOrder(order);
  Shop.initOrderSuccess();
  const detail = doc.elements.get('orderDetail')?.innerHTML ?? '';
  assert.ok(detail.includes('হোয়াটসঅ্যাপে অর্ডার পাঠান'), 'order-success must offer the WhatsApp retry button');
  assert.ok(detail.includes('wa.me/8801712345678'), 'retry button must target the configured number');
  assert.ok(detail.includes(order.id), 'order-success still shows the order id');
});

// --- L4: session robots.txt -------------------------------------------------
await check('L4: session robots.txt Disallow lines are session-scoped', () => {
  for (const page of ['admin.html', 'booking.html', 'search.html']) {
    assert.ok(robots.includes(`Disallow: /projects/${sessionId}/${page}`), `robots must disallow the session-scoped ${page}`);
  }
  assert.ok(!robots.includes('Disallow: /admin.html'), 'no host-root Disallow line may remain');
  assert.ok(robots.includes(`/projects/${sessionId}/sitemap.xml`), 'sitemap line stays session-scoped');
});

// --- L5: relative icon links ------------------------------------------------
await check('L5: injected favicon links are relative, like the manifest', () => {
  assert.ok(deployedIndex.includes('href="./icon.svg"'), 'injected icon links must be relative');
  assert.ok(!deployedIndex.includes('href="/icon.svg"'), 'no host-root-absolute icon link may remain');
});

// --- L6: RSS pubDate ---------------------------------------------------------
await check('L6: RSS omits pubDate for undated posts', async () => {
  const posts = [
    { slug: 'dated-post', title: 'Dated', date: '2026-11-20', excerpt: 'x', body: 'y' },
    { slug: 'dateless-post', title: 'Dateless', excerpt: 'x', body: 'y' },
  ];
  fs.writeFileSync(path.join(sessionDir, 'posts.json'), JSON.stringify(posts), 'utf-8');
  await generateBlogRssFeed(sessionDir, baseUrl);
  const rss = fs.readFileSync(path.join(sessionDir, 'rss.xml'), 'utf-8');
  const items = rss.split('<item>').slice(1);
  assert.equal(items.length, 2, 'two items in the feed');
  const dated = items.find((i) => i.includes('dated-post')) ?? '';
  const dateless = items.find((i) => i.includes('dateless-post')) ?? '';
  assert.ok(dated.includes('<pubDate>') && dated.includes('20 Nov 2026'), 'dated post keeps its real pubDate');
  assert.ok(!dateless.includes('<pubDate>'), 'undated post must omit pubDate instead of claiming now');
});

// --- L7: blog editor empty state -------------------------------------------
await check('L7: blog editor empty list shows the no-posts state', () => {
  const ls = makeLsStore();
  const doc = makeDocStub();
  const sandbox: Record<string, unknown> = {
    localStorage: ls.stub,
    document: doc.stub,
    window: { localStorage: ls.stub },
    location: { search: '' },
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(BLOG_JS, sandbox);
  type BlogApi = {
    getPosts: () => Array<{ slug: string }>;
    deletePost: (slug: string) => Array<{ slug: string }>;
    renderEditorList: () => void;
  };
  const Blog = (sandbox as { Blog?: BlogApi }).Blog;
  assert.ok(Blog, 'Blog global exposed');
  for (const p of Blog.getPosts()) Blog.deletePost(p.slug);
  assert.equal(Blog.getPosts().length, 0, 'all seed posts deleted');
  Blog.renderEditorList();
  const html = doc.elements.get('editorList')?.innerHTML ?? '';
  assert.ok(html.includes('এখনো কোনো লেখা নেই।'), `empty editor list must show the no-posts state, got ${html}`);
  assert.ok(!html.includes('এই খোঁজে'), 'empty editor list must not show the no-results string');
});

// --- L8: late-day slots message ---------------------------------------------
await check('L8: late-day empty slots say the time has passed, not that slots are booked', () => {
  const lateDay = new Date();
  while (lateDay.getDay() === 5) lateDay.setDate(lateDay.getDate() + 1);
  lateDay.setHours(19, 45, 0, 0);
  const lateDayIso = isoOf(lateDay);
  const fakeNowMs = lateDay.getTime();
  class FakeDate extends Date {
    constructor(value?: number | string) {
      super(value === undefined ? fakeNowMs : value);
    }
    static now(): number {
      return fakeNowMs;
    }
  }
  const ls = makeLsStore();
  const doc = makeDocStub();
  const sandbox: Record<string, unknown> = {
    localStorage: ls.stub,
    document: doc.stub,
    window: { localStorage: ls.stub },
    location: { search: '', href: 'https://example.com/index.html' },
    URL,
    console,
    Date: FakeDate,
  };
  vm.createContext(sandbox);
  vm.runInContext(BUSINESS_JS, sandbox);
  const Biz = (sandbox as { Biz?: BizApi }).Biz;
  assert.ok(Biz, 'Biz global exposed in the fake-clock sandbox');
  Biz.renderSlots('slotBox', lateDayIso, 'facial');
  const html = doc.elements.get('slotBox')?.innerHTML ?? '';
  assert.ok(html.includes('সময় পেরিয়ে গেছে'), `late-day empty slots must say the time has passed, got ${html}`);
  assert.ok(!html.includes('বুক হয়ে গেছে'), 'late-day empty slots must not claim the day is fully booked');
});

// --- L9: gallery home copy ---------------------------------------------------
await check('L9: gallery home copy points at the gallery page for enlarge/keyboard', () => {
  assert.ok(GALLERY_INDEX_HTML.includes('"সব ছবি দেখুন"-এ গেলে ছবিতে চাপ দিয়ে বড় করে দেখা যায়'), 'home hero must point at the gallery page for enlarging');
  assert.ok(!GALLERY_INDEX_HTML.includes('ছবিতে চাপ দিলে বড় করে দেখা যায়'), 'home hero must not promise click-to-enlarge on the home page itself');
  assert.ok(GALLERY_ABOUT_HTML.includes('গ্যালারি পাতায় ছবিতে চাপ দিলে বড় করে দেখা যায়'), 'about page must point at the gallery page too');
});

// --- L10: maps skill ---------------------------------------------------------
await check('L10: google-maps-platform skill is keyless-embed-first', () => {
  const skill = getSkillByName('google-maps-platform') as { instructions?: string } | undefined;
  assert.ok(skill, 'google-maps-platform skill exists');
  const text = skill.instructions ?? '';
  assert.ok(text.includes('KEYLESS EMBEDS FIRST'), 'skill must lead with the keyless-embed-first rule');
  assert.ok(text.includes('never require an API key'), 'skill must never require an API key');
  assert.ok(text.includes('ONLY when the owner explicitly provides'), 'Maps JS API must be an explicitly-keyed opt-in only');
});

// --- L11 + L12: manifest orientation + per-file precache ---------------------
await check('L11+L12: manifest has no orientation lock; SW precaches per file', () => {
  assert.ok(!('orientation' in manifest), 'generated manifest must not lock orientation');
  assert.ok(swJs.includes('Promise.allSettled'), 'SW install must precache per file');
  assert.ok(!swJs.includes('cache.addAll('), 'SW must not use all-or-nothing cache.addAll');
});

// --- Cleanup -----------------------------------------------------------------
fs.rmSync(tmpDir, { recursive: true, force: true });

if (failures.length > 0) {
  console.error(`r4-templates-fixes: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`r4-templates-fixes: all ${String(checks)} checks passed`);
