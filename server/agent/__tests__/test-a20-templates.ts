/**
 * Audit-20 templates cluster tests (Phase 2 fixes):
 *  H26 invented testimonial/CV numbers, H27 sitemap/robots denylist,
 *  H28 duration-aware booking slots, M59 shop cart XSS shape,
 *  M60 blog no-posts message, M61 impossible blog dates, M62 config
 *  -rendered prices/hours, M64 RSS refresh on posts.json write,
 *  M65 section-library buttons, M66 invented mosque/tuition facts,
 *  M67 hashed admin passcode + lockout, M68 empty-cart orders,
 *  L65 unique ids, L66 cart qty/price, L67 case-insensitive search,
 *  L68 WhatsApp note on the success page, L69 per-post title/meta,
 *  L70 orphaned comments + name cap, L71 deployer PWA/SEO edges,
 *  L72 map/mailto validation, L73 salon price parity, L74 event
 *  placeholders, L76 multi-document auto-deploy.
 *  M63 is CONTESTED (manifest on sub-pages) and is NOT fixed here.
 *
 * Repo style: standalone `npx tsx server/agent/__tests__/test-a20-templates.ts`,
 * node:assert, temp cwd, stubbed global fetch. Run from the repo root.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

process.env.SERVER_AUTH_TOKEN = 'test-token';
process.env.GITHUB_TOKEN = 'test-token';
process.env.RENDER_API_KEY = 'test-token';
process.env.NODE_ENV = 'test';
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'a20-templates-'));
fs.mkdirSync(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

const { deployHtmlFile, generateSiteSeoFiles, generateBlogRssFeed, refreshBlogRssForSessionDir, autoDeployWebsiteFromText, PWA_ICON_FILES } = await import('../websiteDeployer.js');
const { STATIC_TEMPLATES } = await import('../../../src/lib/templates.ts');
const { SHOP_JS, SHOP_FILES } = await import('../../../src/lib/shopTemplate.ts');
const { BLOG_JS, BLOG_POSTS_JSON, BLOG_FILES } = await import('../../../src/lib/blogTemplate.ts');
const { BUSINESS_JS, BUSINESS_FILES } = await import('../../../src/lib/businessTemplate.ts');
const { SECTION_LIBRARY } = await import('../../../src/lib/mediaTemplate.ts');

const baseUrl = 'https://example.com';
function isoOf(d: Date): string {
  return String(d.getFullYear()) + '-' + ('0' + String(d.getMonth() + 1)).slice(-2) + '-' + ('0' + String(d.getDate())).slice(-2);
}
function nextOpenDay(offset = 1): string {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  while (d.getDay() === 5) d.setDate(d.getDate() + 1);
  return isoOf(d);
}
const template = (id: string): { html: string } => {
  const t = (STATIC_TEMPLATES as Array<{ id: string; html: string }>).find((x) => x.id === id);
  assert.ok(t, `template ${id} exists`);
  return t;
};

// ---------------------------------------------------------------- (a) invented content
const portfolio = template('portfolio');
assert.ok(!portfolio.html.includes('Rahim Uddin'), 'H26: no invented testimonial name');
assert.ok(!portfolio.html.includes('sales doubled'), 'H26: no invented sales claim');
assert.ok(portfolio.html.includes('Real client words go here'), 'H26: honest-empty testimonial pattern');
const cv = template('cv');
assert.ok(!cv.html.includes('40%'), 'H26: CV has no unverifiable revenue number');
assert.ok(!cv.html.includes('10+ websites'), 'H26: CV has no unverifiable site count');
assert.ok(!cv.html.includes('hello@example.com'), 'L74: CV has no dead example.com email');
assert.ok(!cv.html.includes('facebook.com/mehedihasan'), 'L74: CV has no unverified handle');
const salon = template('salon');
assert.ok(salon.html.includes('৳১,২০০'), 'L73: salon hair colour is the canonical 1200');
assert.ok(!salon.html.includes('হেয়ার কালার — ৳১,৫০০'), 'L73: salon no longer charges 1500');
const mosque = template('mosque');
assert.ok(mosque.html.includes('উদাহরণ সময়সূচি'), 'M66: prayer timetable labelled as an example');
assert.ok(!mosque.html.includes('৳৮৫,৪০০'), 'M66: no invented donation total');
const tuition = template('tuition');
assert.ok(!tuition.html.includes('৪৫০+'), 'M66: no invented student count');
assert.ok(!tuition.html.includes('৯৮%'), 'M66: no invented pass rate');
assert.ok(!tuition.html.includes('রফিকুল ইসলাম'), 'M66: no invented teacher name');
const event = template('event');
assert.ok(!event.html.includes('মেহেদী ❤️ ফাতেমা'), 'L74: no invented partner names');
assert.ok(!event.html.includes('১২ ডিসেম্বর ২০২৬'), 'L74: no invented wedding date');
assert.ok(event.html.includes('তারিখ শীঘ্রই জানানো হবে'), 'L74/B29-M3: no visible fill-in placeholder');
const soon = template('coming-soon');
assert.ok(soon.html.includes('var target=null;'), 'L2 (R1): coming-soon countdown is a null placeholder, not a hardcoded date');
assert.ok(!soon.html.includes('var target=new Date'), 'L2 (R1): no hardcoded launch date drives the countdown');
const news = template('news');
assert.ok(!news.html.includes('পুরো লেখা পড়ুন'), 'L3 (R1): news has no circular read-full-article link');
assert.ok(!news.html.includes('পড়ুন →'), 'L3 (R1): news has no read links to nowhere');
// R2-P3-S30-L1: the gallery picker description must disclose, BEFORE the
// template is applied, that its photos load from Unsplash over the internet.
{
  const gallery = (STATIC_TEMPLATES as Array<{ id: string; description: string }>).find((x) => x.id === 'gallery');
  assert.ok(gallery, 'gallery template exists');
  assert.ok(gallery.description.includes('Unsplash'), 'gallery picker description names the Unsplash photo source');
  assert.ok(gallery.description.includes('ইন্টারনেট'), 'gallery picker description discloses the internet dependency');
}
assert.ok(!news.html.includes('পড়তে সময় লাগবে'), 'L3 (R1): news has no invented reading times');
const linkInBio = template('link-in-bio');
assert.ok(!linkInBio.html.includes('facebook.com/mehedihasan'), 'L74: no unverified handle');
assert.ok(!linkInBio.html.includes('hello@example.com'), 'L74: no dead example.com email');
// R2 L1: no dead placeholder links — the labels render as plain text
// until the owner fills in real URLs (same pattern as the R1 L3 fix).
assert.ok(!linkInBio.html.includes('href="#"'), 'R2 L1: link-in-bio has no dead # links');
assert.ok(!linkInBio.html.includes('href="mailto:"'), 'R2 L1: link-in-bio has no empty mailto:');
assert.ok(linkInBio.html.includes('ফেসবুক পেজ'), 'R2 L1: link-in-bio still lists the destinations as text');
assert.ok(!soon.html.includes('href="#"'), 'R2 L1: coming-soon has no dead # link');
assert.ok(!soon.html.includes('href="mailto:"'), 'R2 L1: coming-soon has no empty mailto:');
// R2 L2: the invented portfolio items live in the 'portfolio'
// template (the audit cited them as "CV" — the CV template itself
// is already clean: plain skill tags, no fake project, no mailto:).
// No fake project, no reply-time promise.
assert.ok(!portfolio.html.includes('Task Manager PWA'), 'R2 L2: portfolio no longer invents a Task Manager project');
assert.ok(!portfolio.html.includes('reply within 24 hours'), 'R2 L2: portfolio makes no 24-hour reply promise');
assert.ok(!portfolio.html.includes('href="mailto:"'), 'R2 L1: portfolio has no empty mailto:');
assert.ok(portfolio.html.includes('নিজের মূল্যায়ন'), 'R2 L2: portfolio skill bars are labelled as the owner\u2019s own self-rating');
assert.ok(!cv.html.includes('href="mailto:"'), 'R2 L1: CV has no empty mailto:');
// R3 L2: the shop hero promises no return the shop cannot honour, and
// the contact page states no unverified hours (both dropped — the
// owner never confirmed return terms or 9–9 hours).
const shopIndex = (SHOP_FILES as Array<{ path: string; html: string }>).find((f) => f.path === 'index.html');
assert.ok(shopIndex, 'R3 L2: shop index.html in SHOP_FILES');
assert.ok(!shopIndex.html.includes('সহজ রিটার্ন'), 'L2 (R3): shop hero promises no return');
const shopContact = (SHOP_FILES as Array<{ path: string; html: string }>).find((f) => f.path === 'contact.html');
assert.ok(shopContact, 'R3 L2: shop contact.html in SHOP_FILES');
assert.ok(!shopContact.html.includes('সকাল ৯টা'), 'L2 (R3): shop contact states no unverified hours');
console.log('(a) invented content removed: OK');

// ---------------------------------------------------------------- fake DOM for vm
interface FakeEl {
  innerHTML: string;
  textContent: string;
  style: Record<string, string>;
  value: string;
  querySelectorAll: (sel: string) => FakeEl[];
  addEventListener: () => void;
  getAttribute: (n: string) => string | null;
  setAttribute: (n: string, v: string) => void;
}
function fakeEl(): FakeEl {
  return {
    innerHTML: '', textContent: '', style: {}, value: '',
    querySelectorAll: () => [], addEventListener: () => {},
    getAttribute: () => null, setAttribute: () => {},
  };
}
function lsStub(store: Map<string, string>): { getItem: (k: string) => string | null; setItem: (k: string, v: string) => void; removeItem: (k: string) => void } {
  return {
    getItem: (k: string) => { const v = store.get(k); return v === undefined ? null : v; },
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
}
function docStub(elements: Map<string, FakeEl>, meta: Map<string, string>): Record<string, unknown> {
  return {
    title: '',
    querySelectorAll: () => [],
    querySelector: (sel: string) => {
      const el = fakeEl();
      el.setAttribute = (n: string, v: string) => { if (n === 'content') meta.set(sel, v); };
      return el;
    },
    getElementById: (id: string) => {
      let el = elements.get(id);
      if (!el) { el = fakeEl(); elements.set(id, el); }
      return el;
    },
    addEventListener: () => {},
  };
}

// ---------------------------------------------------------------- (b) H27 sitemap/robots
{
  const sessionId = 'sess-a20-shop';
  const sessionDir = path.join(tmpDir, 'projects', sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  for (const f of (SHOP_FILES as Array<{ path: string; html: string }>).filter((x) => x.path.endsWith('.html'))) {
    const res = await deployHtmlFile(f.html, sessionId, f.path, { baseUrl });
    assert.ok(res.success, `deploy ${f.path}`);
  }
  const sitemap = fs.readFileSync(path.join(sessionDir, 'sitemap.xml'), 'utf-8');
  assert.ok(sitemap.includes(`<loc>https://example.com/projects/${sessionId}/</loc>`), 'H27: sitemap lists index as the session root');
  for (const page of ['products.html', 'contact.html']) {
    assert.ok(sitemap.includes(page), `H27: sitemap lists public ${page}`);
  }
  for (const page of ['cart.html', 'checkout.html', 'order-success.html']) {
    assert.ok(!sitemap.includes(page), `H27: sitemap must NOT list ${page}`);
  }
  const robots = fs.readFileSync(path.join(sessionDir, 'robots.txt'), 'utf-8');
  for (const page of ['cart.html', 'checkout.html', 'order-success.html', 'admin.html', 'editor.html', 'booking.html', 'booking-success.html', 'search.html']) {
    // R4 L4: the session robots.txt Disallow lines are session-scoped
    // (the file lives under /projects/<session>/, not the host root).
    assert.ok(robots.includes(`Disallow: /projects/${sessionId}/${page}`), `H27: robots disallows ${page}`);
  }
  console.log('(b) H27 sitemap/robots denylist: OK');
}

// ---------------------------------------------------------------- (c) business: H28/M67/L65/L72/M62
{
  const store = new Map<string, string>();
  const elements = new Map<string, FakeEl>();
  const randomQueue: number[] = [];
  const sandbox: Record<string, unknown> = {
    localStorage: lsStub(store),
    document: docStub(elements, new Map()),
    window: { localStorage: lsStub(store) },
    Math: { floor: Math.floor, ceil: Math.ceil, random: () => (randomQueue.length ? (randomQueue.shift() as number) : 0.5), pow: Math.pow },
    URL,
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(BUSINESS_JS, sandbox);
  type BizApi = {
    config: { closeHour: number; email: string };
    slotsFor: (date: string, serviceId?: string) => string[];
    slotEndTime: (slot: string, durationMin: number) => string;
    validateBooking: (f: Record<string, unknown>) => string[];
    addBooking: (f: Record<string, unknown>) => { ok: boolean; errors?: string[]; booking?: { id: string; date: string; slot: string } };
    getLastBooking: () => { id: string } | null;
    renderBookingDetail: (boxId: string) => void;
    renderHours: () => void;
    isAdminSetup: () => boolean;
    setAdminPasscode: (c: string) => { ok: boolean; errors?: string[] };
    checkAdminPasscode: (c: string) => boolean;
    isAdminLocked: () => boolean;
    isAllowedMapUrl: (u: string) => boolean;
    enquiryMailto: (e: { subject: string; name: string; phone: string; message: string }) => string;
  };
  const Biz = (sandbox as { Biz?: BizApi }).Biz;
  assert.ok(Biz, 'Biz global exposed');
  const day = nextOpenDay(1);
  // H28: bridal (180 min) must end by 20:00; haircut (45 min) may start at 19:00.
  assert.deepEqual(Biz.slotsFor(day, 'bridal'), ['10:00', '11:00', '12:00', '13:00', '14:00', '15:00', '16:00', '17:00'], 'H28: bridal slots end by closing');
  assert.equal(Biz.slotsFor(day, 'haircut').length, 10, 'H28: haircut keeps the 19:00 slot');
  assert.equal(Biz.slotsFor(day).length, 10, 'H28: no-service call keeps legacy hours');
  assert.equal(Biz.slotEndTime('19:00', 180), '22:00', 'H28: slot end time');
  assert.ok(Biz.validateBooking({ serviceId: 'bridal', date: day, slot: '19:00', name: 'x', phone: '01712345678' }).length > 0, 'H28: 19:00 bridal rejected');
  const bk = Biz.addBooking({ serviceId: 'bridal', date: day, slot: '17:00', name: 'ফরিদ', phone: '01712345678' });
  assert.equal(bk.ok, true, 'H28: 17:00 bridal books (ends 20:00)');
  Biz.renderBookingDetail('bookingDetail');
  assert.ok((elements.get('bookingDetail')?.innerHTML || '').includes('17:00 – 20:00'), 'H28: booking detail shows the end time');
  // M67: hashed passcode + lockout.
  assert.equal(Biz.isAdminSetup(), false, 'M67: admin not set up at first');
  assert.equal(Biz.setAdminPasscode('1234').ok, true, 'M67: passcode accepted');
  const rawStored = JSON.parse(store.get('biz-admin-pass-ruposhi-salon-v1') as string) as string;
  assert.ok(rawStored.startsWith('sha256:'), 'M67: passcode stored as a hash, not plaintext');
  assert.ok(!rawStored.includes('1234'), 'M67: plaintext passcode not in storage');
  assert.equal(Biz.checkAdminPasscode('1234'), true, 'M67: correct passcode accepted');
  for (let i = 0; i < 5; i++) assert.equal(Biz.checkAdminPasscode('9999'), false, 'M67: wrong passcode rejected');
  assert.equal(Biz.isAdminLocked(), true, 'M67: locked after 5 failures');
  assert.equal(Biz.checkAdminPasscode('1234'), false, 'M67: correct passcode refused while locked');
  // L65: colliding id is skipped (Math.random stub: 0 -> collides, 0.5 -> free).
  store.delete('biz-admin-fail-ruposhi-salon-v1');
  const ymd = isoOf(new Date()).replace(/-/g, '');
  store.set('biz-bookings-ruposhi-salon-v1', JSON.stringify([{ id: `BK-${ymd}-1000`, date: day, slot: '10:00', status: 'new' }]));
  randomQueue.push(0, 0.5);
  const bk2 = Biz.addBooking({ serviceId: 'haircut', date: day, slot: '11:00', name: 'অন্য', phone: '01812345678' });
  assert.equal(bk2.ok, true, 'L65: booking saved despite a colliding id existing');
  assert.notEqual(bk2.booking?.id, `BK-${ymd}-1000`, 'L65: colliding booking id skipped');
  // L72: non-embed Maps URL rejected; embed accepted; mailto validated.
  assert.equal(Biz.isAllowedMapUrl('https://maps.google.com/maps?q=rangpur'), false, 'L72: plain maps.google.com link rejected');
  assert.equal(Biz.isAllowedMapUrl('https://maps.google.com/maps?q=rangpur&output=embed'), true, 'L72: output=embed accepted');
  assert.equal(Biz.isAllowedMapUrl('https://maps.google.com/maps/embed?pb=x'), true, 'L72: maps embed accepted');
  Biz.config.email = 'not-an-email';
  assert.equal(Biz.enquiryMailto({ subject: 's', name: 'n', phone: '', message: 'm' }), '', 'L72: invalid owner email gives no mailto');
  Biz.config.email = 'owner@example.com';
  assert.ok(Biz.enquiryMailto({ subject: 's', name: 'n', phone: '', message: 'm' }).startsWith('mailto:owner@example.com'), 'L72: valid email gives a mailto');
  // M62: hours render from the config.
  Biz.config.closeHour = 18;
  Biz.renderHours();
  assert.equal(elements.get('hoursOpenTime')?.textContent, 'সকাল ১০টা — বিকেল ৬টা', 'M62: hours follow closeHour 18');
  assert.equal(elements.get('hoursClosedDay')?.textContent, 'শুক্রবার', 'M62: closed day from config');
  console.log('(c) H28/M67/L65/L72/M62 business: OK');
}

// ---------------------------------------------------------------- (d) shop: M59/M68/L65/L66/L67/L68/M62
{
  const store = new Map<string, string>();
  const elements = new Map<string, FakeEl>();
  const randomQueue: number[] = [];
  const sandbox: Record<string, unknown> = {
    localStorage: lsStub(store),
    document: docStub(elements, new Map()),
    window: { localStorage: lsStub(store) },
    Math: { floor: Math.floor, ceil: Math.ceil, random: () => (randomQueue.length ? (randomQueue.shift() as number) : 0.5), pow: Math.pow },
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(SHOP_JS, sandbox);
  type ShopApi = {
    config: { deliveryDhaka: number; freeDeliveryOver: number; whatsappNumber: string };
    products: Array<{ id: string; name: string; price: number }>;
    addToCart: (id: string, qty?: number) => unknown;
    setQty: (id: string, qty: number) => unknown;
    cartItems: () => Array<{ id: string; price: number; qty: number }>;
    cartCount: () => number;
    cartSubtotal: () => number;
    validateOrder: (f: Record<string, unknown>) => string[];
    buildOrder: (f: Record<string, unknown>) => { id: string; subtotal: number };
    saveOrder: (o: unknown) => unknown;
    getLastOrder: () => { id: string } | null;
    renderProducts: (gridId: string, opts: Record<string, unknown>) => void;
    renderCartPage: () => void;
    renderDeliveryInfo: () => void;
    initOrderSuccess: () => void;
  };
  const Shop = (sandbox as { Shop?: ShopApi }).Shop;
  assert.ok(Shop, 'Shop global exposed');
  const goodForm = { name: 'ফরিদ', phone: '01712345678', address: 'রংপুর সদর', area: 'dhaka', payment: 'cod', txnId: '' };
  // M68: empty cart is rejected by validateOrder and by buildOrder.
  assert.ok(Shop.validateOrder(goodForm).some((e) => e.includes('কার্ট খালি')), 'M68: validateOrder rejects an empty cart');
  assert.throws(() => Shop.buildOrder(goodForm), /কার্ট খালি/, 'M68: buildOrder throws on an empty cart');
  // L66: qty clamping + re-pricing from PRODUCTS.
  Shop.addToCart('razor-12', -3);
  assert.equal(Shop.cartCount(), 1, 'L66: negative qty clamps to 1');
  Shop.addToCart('razor-12', 2.7);
  assert.equal(Shop.cartCount(), 3, 'L66: fractional qty floors to 2');
  Shop.setQty('razor-12', 1.9);
  assert.equal(Shop.cartCount(), 1, 'L66: setQty floors fractional qty');
  Shop.products[0].price = 999;
  assert.equal(Shop.cartSubtotal(), 999, 'L66: cart re-prices from PRODUCTS');
  Shop.products[0].price = 240;
  // L65: colliding order id is skipped.
  const ymd = isoOf(new Date()).replace(/-/g, '');
  store.set('shop-orders-amar-dokan-v1', JSON.stringify([{ id: `ORD-${ymd}-1000` }]));
  randomQueue.push(0, 0.5);
  const order = Shop.buildOrder(goodForm);
  assert.notEqual(order.id, `ORD-${ymd}-1000`, 'L65: colliding order id skipped');
  // L67: case-insensitive search (Latin test product added for the check).
  Shop.products.push({ id: 'test-latin', name: 'Test Razor', price: 1 });
  Shop.renderProducts('grid', { q: 'test razor', cat: 'all', sort: '' });
  assert.ok((elements.get('grid')?.innerHTML || '').includes('Test Razor'), 'L67: lowercase query finds the product');
  Shop.renderProducts('grid', { q: 'TEST RAZOR', cat: 'all', sort: '' });
  assert.ok((elements.get('grid')?.innerHTML || '').includes('Test Razor'), 'L67: uppercase query finds the product');
  // M59: no inline onclick anywhere in rendered shop HTML; ids ride data-shop-id.
  const gridHtml = elements.get('grid')?.innerHTML || '';
  assert.ok(!gridHtml.includes('onclick'), 'M59: product cards have no inline onclick');
  assert.ok(gridHtml.includes('data-shop-id="test-latin"'), 'M59: card button carries data-shop-id');
  store.set('shop-cart-amar-dokan-v1', JSON.stringify({ "x');alert(1);//": { id: "x');alert(1);//", name: 'Evil', price: 1, qty: 1 } }));
  Shop.renderCartPage();
  const cartHtml = elements.get('cartItems')?.innerHTML || '';
  assert.ok(!cartHtml.includes('onclick'), 'M59: cart rows have no inline onclick');
  // R2 L4: the unknown id is dropped, so nothing tampered renders at
  // all — the cart shows its empty state instead of an escaped row.
  assert.ok(!cartHtml.includes("x');alert(1);//"), 'M59/R2 L4: tampered cart id never lands raw in HTML');
  assert.ok(!cartHtml.includes('data-shop-id="x'), 'R2 L4: tampered id is dropped, not rendered as a row');
  assert.ok(cartHtml.includes('কার্ট এখনো খালি'), 'R2 L4: a cart of only unknown ids renders the empty state');
  // M62: delivery line renders from the config.
  Shop.config.deliveryDhaka = 70;
  Shop.config.freeDeliveryOver = 2000;
  Shop.renderDeliveryInfo();
  assert.ok((elements.get('deliveryNote')?.textContent || '').includes('৳৭০'), 'M62: delivery note follows deliveryDhaka');
  assert.ok((elements.get('deliveryNote')?.textContent || '').includes('২,০০০'), 'M62: delivery note follows freeDeliveryOver');
  // L68: success page carries the WhatsApp-not-set note.
  store.set('shop-cart-amar-dokan-v1', JSON.stringify({}));
  Shop.addToCart('razor-12', 1);
  const order2 = Shop.buildOrder(goodForm);
  Shop.saveOrder(order2);
  Shop.initOrderSuccess();
  assert.ok((elements.get('orderDetail')?.innerHTML || '').includes('WhatsApp নম্বর এখনো বসানো হয়নি'), 'L68: success page carries the WhatsApp note');
  // R2 L4: a tampered cart entry for an unknown product id is dropped
  // — its stored name/price never reach the order or WhatsApp text.
  store.set('shop-cart-amar-dokan-v1', JSON.stringify({ evil: { id: 'evil', name: '<script>alert(1)</script>', price: 1, qty: 5 } }));
  assert.deepEqual(Shop.cartItems(), [], 'R2 L4: unknown product id is dropped from cartItems');
  assert.equal(Shop.cartSubtotal(), 0, 'R2 L4: tampered entry adds nothing to the subtotal');
  assert.throws(() => Shop.buildOrder(goodForm), /কার্ট খালি/, 'R2 L4: an order of only tampered items is rejected');
  // A tampered price on a REAL product is still corrected from the catalog.
  store.set('shop-cart-amar-dokan-v1', JSON.stringify({ 'razor-12': { id: 'razor-12', name: 'জিলেট গার্ড রেজার (১২ পিস)', price: 1, qty: 2 } }));
  assert.equal(Shop.cartSubtotal(), 480, 'R2 L4: known product re-prices from the catalog, not the stored price');
  store.set('shop-cart-amar-dokan-v1', JSON.stringify({}));
  // R2 L5: no unverified strikethrough "old" prices anywhere.
  assert.ok(Shop.products.every((p) => !('old' in p)), 'R2 L5: no product carries an unverified old price');
  Shop.renderProducts('grid', { q: '', cat: 'all', sort: '' });
  assert.ok(!(elements.get('grid')?.innerHTML || '').includes('class="old"'), 'R2 L5: product cards render no strikethrough old price');
  console.log('(d) M59/M68/L65/L66/L67/L68/M62 shop: OK');
}

// ---------------------------------------------------------------- (e) blog: M60/M61/L69/L70
{
  const store = new Map<string, string>();
  const elements = new Map<string, FakeEl>();
  const meta = new Map<string, string>();
  const sandbox: Record<string, unknown> = {
    localStorage: lsStub(store),
    document: docStub(elements, meta),
    window: { localStorage: lsStub(store) },
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(BLOG_JS, sandbox);
  type BlogApi = {
    getPosts: () => Array<{ slug: string; title: string }>;
    getPost: (slug: string) => { slug: string; title: string; excerpt: string; body: string } | null;
    validatePost: (p: Record<string, unknown>) => string[];
    deletePost: (slug: string) => unknown;
    getComments: (slug: string) => Array<{ name: string }>;
    addComment: (slug: string, name: string, text: string) => { ok: boolean; errors?: string[] };
    renderPostList: (listId: string, opts: Record<string, unknown>) => void;
    renderPostDetail: (slug: string) => void;
  };
  const Blog = (sandbox as { Blog?: BlogApi }).Blog;
  assert.ok(Blog, 'Blog global exposed');
  // M61: impossible dates rejected, real dates accepted.
  assert.ok(Blog.validatePost({ title: 't', body: 'b', cat: 'life', date: '2026-02-30' }).length > 0, 'M61: 2026-02-30 rejected');
  assert.ok(Blog.validatePost({ title: 't', body: 'b', cat: 'life', date: '2026-13-40' }).length > 0, 'M61: 2026-13-40 rejected');
  assert.deepEqual(Blog.validatePost({ title: 't', body: 'b', cat: 'life', date: '2026-02-28' }), [], 'M61: 2026-02-28 accepted');
  // L70: name cap + orphaned comments deleted with the post.
  const slug = 'choto-dokan-online-shop';
  assert.equal(Blog.addComment(slug, 'x'.repeat(51), 'hi').ok, false, 'L70: 51-char name rejected');
  assert.equal(Blog.addComment(slug, 'ফরিদ', 'সুন্দর লেখা').ok, true, 'L70: comment saved');
  assert.equal(Blog.getComments(slug).length, 1, 'L70: one comment stored');
  Blog.deletePost(slug);
  assert.equal(Blog.getComments(slug).length, 0, 'L70: comments deleted with the post');
  // L69: per-post title + meta.
  const other = Blog.getPost('coding-na-jene-website');
  assert.ok(other, 'seed post exists');
  Blog.renderPostDetail('coding-na-jene-website');
  const doc = sandbox.document as { title: string };
  assert.ok(doc.title.startsWith('কোডিং না জেনেও নিজের ওয়েবসাইট বানালাম'), 'L69: document.title is the post title');
  assert.ok((meta.get('meta[name="description"]') || '').length > 0, 'L69: meta description set from the post');
  // M60: zero posts says "no posts", never "no comments yet".
  for (const p of Blog.getPosts()) Blog.deletePost(p.slug);
  Blog.renderPostList('postsGrid', { q: '', cat: 'all' });
  const listHtml = elements.get('postsGrid')?.innerHTML || '';
  assert.ok(listHtml.includes('এখনো কোনো লেখা নেই'), 'M60: empty list says no posts yet');
  assert.ok(!listHtml.includes('মন্তব্য'), 'M60: empty list never mentions comments');
  console.log('(e) M60/M61/L69/L70 blog: OK');
}

// ---------------------------------------------------------------- (f) deployer: M61/M64/L71/L76 + M65
{
  // M61 (server side): an impossible post date falls back to today in RSS.
  const sessionId = 'sess-a20-rss';
  const sessionDir = path.join(tmpDir, 'projects', sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  const badDatePosts = JSON.parse(BLOG_POSTS_JSON) as Array<Record<string, unknown>>;
  badDatePosts[0].date = '2026-02-30';
  fs.writeFileSync(path.join(sessionDir, 'posts.json'), JSON.stringify(badDatePosts), 'utf-8');
  const rssRes = await generateBlogRssFeed(sessionDir, baseUrl);
  assert.deepEqual(rssRes, { written: true, items: 6 }, 'M61: RSS still generates with a bad date');
  const rss = fs.readFileSync(path.join(sessionDir, 'rss.xml'), 'utf-8');
  assert.ok(!rss.includes('Mon, 02 Mar 2026'), 'M61: impossible date never rolls over into pubDate');
  // M64: feed refreshes when posts.json itself is written.
  const sessionId2 = 'sess-a20-rss2';
  const sessionDir2 = path.join(tmpDir, 'projects', sessionId2);
  fs.mkdirSync(sessionDir2, { recursive: true });
  await deployHtmlFile('<!DOCTYPE html><html><head><title>Blog</title></head><body>HOME</body></html>', sessionId2, 'index.html', { baseUrl });
  assert.ok(!fs.existsSync(path.join(sessionDir2, 'rss.xml')), 'M64: no feed before posts.json exists');
  fs.writeFileSync(path.join(sessionDir2, 'posts.json'), BLOG_POSTS_JSON, 'utf-8');
  assert.ok(!fs.existsSync(path.join(sessionDir2, 'rss.xml')), 'M64 negative: writing posts.json alone does not refresh the feed');
  const refreshRes = await refreshBlogRssForSessionDir(sessionDir2, baseUrl);
  assert.deepEqual(refreshRes, { written: true, items: 6 }, 'M64: refresh regenerates the feed');
  const rss2 = fs.readFileSync(path.join(sessionDir2, 'rss.xml'), 'utf-8');
  assert.ok(rss2.includes(`https://example.com/projects/${sessionId2}/post.html?slug=`), 'M64: refreshed feed has absolute links');
  // L71(a+b): content-first theme-color + hyphen kept in the manifest title.
  const sessionId3 = 'sess-a20-pwa';
  const sessionDir3 = path.join(tmpDir, 'projects', sessionId3);
  fs.mkdirSync(sessionDir3, { recursive: true });
  await deployHtmlFile('<!DOCTYPE html><html><head><meta content="#123456" name="theme-color"><title>My Shop - Home</title></head><body>HOME</body></html>', sessionId3, 'index.html', { baseUrl });
  const manifest = JSON.parse(fs.readFileSync(path.join(sessionDir3, 'manifest.webmanifest'), 'utf-8')) as { theme_color: string; name: string };
  assert.equal(manifest.theme_color, '#123456', 'L71(a): content-first theme-color is read');
  assert.equal(manifest.name, 'My Shop - Home', 'L71(b): hyphen is kept in the manifest name');
  // R2 M1: the manifest's icons are relative AND shipped in the
  // session dir (copied from public/ at deploy time), so a static
  // deploy serves them instead of 404ing.
  const manifestFull = JSON.parse(fs.readFileSync(path.join(sessionDir3, 'manifest.webmanifest'), 'utf-8')) as { icons: Array<{ src: string }> };
  assert.deepEqual([...PWA_ICON_FILES].sort(), ['icon.svg', 'pwa-192x192.png', 'pwa-512x512.png'], 'R2 M1: the three shipped icons');
  for (const icon of manifestFull.icons) {
    assert.ok(icon.src.startsWith('./'), `R2 M1: manifest icon ${icon.src} is relative`);
    const iconPath = path.join(sessionDir3, icon.src.replace(/^\.\//, ''));
    assert.ok(fs.existsSync(iconPath), `R2 M1: manifest icon ${icon.src} exists in the session dir`);
  }
  const sw3 = fs.readFileSync(path.join(sessionDir3, 'sw.js'), 'utf-8');
  assert.ok(sw3.includes('"./pwa-192x192.png"'), 'R2 M1: the SW precaches the icons');
  // The copied icon bytes match the repo's public/ icons.
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  for (const name of PWA_ICON_FILES) {
    assert.deepEqual(
      fs.readFileSync(path.join(sessionDir3, name)),
      fs.readFileSync(path.join(repoRoot, 'public', name)),
      `R2 M1: ${name} copied byte-for-byte from public/`,
    );
  }
  // R2 L7: a root robots.txt is served from public/ — the same 8
  // private pages, scoped under /projects/*/, without blocking the
  // public pages of built sites.
  const robots = fs.readFileSync(path.join(repoRoot, 'public', 'robots.txt'), 'utf-8');
  for (const p of ['admin.html', 'editor.html', 'cart.html', 'checkout.html', 'order-success.html', 'booking.html', 'booking-success.html', 'search.html']) {
    assert.ok(robots.includes(`Disallow: /projects/*/${p}`), `R2 L7: root robots.txt disallows ${p}`);
  }
  assert.ok(!/^Disallow: \/projects\/$/m.test(robots), 'R2 L7: root robots.txt does not block all built sites');
  // L71(d): identical deploys keep the same cache name.
  const sw1 = fs.readFileSync(path.join(sessionDir3, 'sw.js'), 'utf-8');
  await deployHtmlFile('<!DOCTYPE html><html><head><meta content="#123456" name="theme-color"><title>My Shop - Home</title></head><body>HOME</body></html>', sessionId3, 'index.html', { baseUrl });
  const sw2 = fs.readFileSync(path.join(sessionDir3, 'sw.js'), 'utf-8');
  const cacheName = (sw: string): string => (sw.match(/const CACHE_NAME = '([^']+)'/) || [])[1] || '';
  assert.ok(cacheName(sw1).length > 0 && cacheName(sw1) === cacheName(sw2), 'L71(d): cache name is stable across identical deploys');
  // L71(c+e): 25 pages all precached; lastmod is the file mtime.
  const sessionId4 = 'sess-a20-precache';
  const sessionDir4 = path.join(tmpDir, 'projects', sessionId4);
  fs.mkdirSync(sessionDir4, { recursive: true });
  for (let i = 1; i <= 25; i++) {
    const name = i === 1 ? 'index.html' : `page-${String(i).padStart(2, '0')}.html`;
    await deployHtmlFile(`<!DOCTYPE html><html><head><title>Page ${String(i)}</title></head><body>PAGE ${String(i)}</body></html>`, sessionId4, name, { baseUrl });
  }
  const sw4 = fs.readFileSync(path.join(sessionDir4, 'sw.js'), 'utf-8');
  assert.ok(sw4.includes('"./page-21.html"'), 'L71(c): page 21 is precached (cap raised past 20)');
  fs.utimesSync(path.join(sessionDir4, 'page-02.html'), new Date('2020-01-02T00:00:00Z'), new Date('2020-01-02T00:00:00Z'));
  await generateSiteSeoFiles(sessionDir4, baseUrl);
  const sitemap4 = fs.readFileSync(path.join(sessionDir4, 'sitemap.xml'), 'utf-8');
  assert.ok(sitemap4.includes('<lastmod>2020-01-02</lastmod>'), 'L71(e): lastmod is the file mtime');
  // L76: two documents in one text deploy both pages.
  const sessionId5 = 'sess-a20-multi';
  const multi = await autoDeployWebsiteFromText(
    '```html\n<!DOCTYPE html><html><head><title>First Page</title></head><body>FIRST</body></html>\n```\n```html\n<!DOCTYPE html><html><head><title>Second Page</title></head><body>SECOND</body></html>\n```',
    sessionId5,
  );
  assert.equal(multi.success, true, 'L76: multi-document text deploys');
  assert.ok(fs.existsSync(path.join(tmpDir, 'projects', sessionId5, 'index.html')), 'L76: first document is index.html');
  assert.ok(fs.existsSync(path.join(tmpDir, 'projects', sessionId5, 'second-page.html')), 'L76: second document is deployed as its own page');
  assert.ok(fs.readFileSync(path.join(tmpDir, 'projects', sessionId5, 'second-page.html'), 'utf-8').includes('SECOND'), 'L76: second page holds the second document');
  // M65: section buttons promise no missing destination.
  const pricing = (SECTION_LIBRARY as Array<{ id: string; html: string }>).find((s) => s.id === 'pricing');
  assert.ok(pricing && !pricing.html.includes('<a '), 'M65: pricing has no fake book-now links');
  assert.ok(pricing.html.includes('বুক করুন'), 'M65: pricing still shows the book label as text');
  const hero = (SECTION_LIBRARY as Array<{ id: string; html: string }>).find((s) => s.id === 'hero');
  assert.ok(hero && (hero.html.match(/<a /g) || []).length === 1, 'M65: hero keeps only the real shop link');
  const cta = (SECTION_LIBRARY as Array<{ id: string; html: string }>).find((s) => s.id === 'cta');
  assert.ok(cta && !cta.html.includes('<a '), 'M65: CTA has no fake destination link');
  console.log('(f) M61/M64/L71/L76/M65 deployer + library: OK');
}

// ---------------------------------------------------------------- (f2) S10-L3: title-derived slugs are deduped — duplicate titles
// and an "Index"-titled extra page must not overwrite each other or
// the entry page.
// ---------------------------------------------------------------------------
{
  const sessionId6 = 'sess-a20-dup-slugs';
  const multi2 = await autoDeployWebsiteFromText(
    '```html\n<!DOCTYPE html><html><head><title>Home</title></head><body>HOME</body></html>\n```\n'
    + '```html\n<!DOCTYPE html><html><head><title>About</title></head><body>ABOUT-ONE</body></html>\n```\n'
    + '```html\n<!DOCTYPE html><html><head><title>About</title></head><body>ABOUT-TWO</body></html>\n```\n'
    + '```html\n<!DOCTYPE html><html><head><title>Index</title></head><body>INDEX-PAGE</body></html>\n```',
    sessionId6,
  );
  assert.equal(multi2.success, true, 'S10-L3: multi-document text with duplicate titles deploys');
  const read6 = (name: string): string => fs.readFileSync(path.join(tmpDir, 'projects', sessionId6, name), 'utf-8');
  assert.ok(read6('index.html').includes('HOME'), 'S10-L3: an "Index"-titled extra page must not overwrite the entry page');
  assert.ok(read6('about.html').includes('ABOUT-ONE'), 'S10-L3: first "About" keeps about.html');
  assert.ok(read6('about-2.html').includes('ABOUT-TWO'), 'S10-L3: second "About" goes to about-2.html, not over the first');
  assert.ok(read6('index-2.html').includes('INDEX-PAGE'), 'S10-L3: the "Index"-titled page goes to index-2.html');
  console.log('(f2) S10-L3 duplicate-title slugs deduped: OK');
}

// ---------------------------------------------------------------- (g) R1 M4: private pages carry noindex; public pages do not
{
  const NOINDEX = '<meta name="robots" content="noindex">';
  const PRIVATE = new Set(['admin.html', 'editor.html', 'cart.html', 'checkout.html', 'order-success.html', 'booking.html', 'booking-success.html', 'search.html']);
  const allFiles = [
    ...(SHOP_FILES as Array<{ path: string; html: string }>),
    ...(BUSINESS_FILES as Array<{ path: string; html: string }>),
    ...(BLOG_FILES as Array<{ path: string; html: string }>),
  ];
  let privateCount = 0;
  for (const f of allFiles.filter((x) => x.path.endsWith('.html'))) {
    if (PRIVATE.has(f.path)) {
      assert.ok(f.html.includes(NOINDEX), `M4: ${f.path} carries noindex`);
      privateCount++;
    } else {
      assert.ok(!f.html.includes(NOINDEX), `M4: public ${f.path} has no noindex`);
    }
  }
  assert.equal(privateCount, 8, 'M4: all 8 private pages carry noindex');
  console.log('(g) R1 M4 noindex on private pages: OK');
}

// ---------------------------------------------------------------- (h) R1 M6: starter forms persist + validate + offer a send link
{
  const scriptOf = (html: string): string => {
    const m = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(m, 'starter template has an inline script');
    return m[1];
  };
  const fakeEvent = { preventDefault: () => {}, target: { reset: () => {} } };
  const runStarter = (id: string): { store: Map<string, string>; elements: Map<string, FakeEl>; sb: Record<string, unknown> } => {
    const store = new Map<string, string>();
    const elements = new Map<string, FakeEl>();
    const sb: Record<string, unknown> = {
      localStorage: lsStub(store),
      document: docStub(elements, new Map()),
      setInterval: () => 0,
      console,
    };
    vm.createContext(sb);
    vm.runInContext(scriptOf(template(id).html), sb);
    return { store, elements, sb };
  };
  const setVal = (elements: Map<string, FakeEl>, id: string, value: string): void => {
    const el = elements.get(id) || fakeEl();
    el.value = value;
    elements.set(id, el);
  };
  const elText = (elements: Map<string, FakeEl>, id: string): string => elements.get(id)?.textContent || '';
  const elHtml = (elements: Map<string, FakeEl>, id: string): string => elements.get(id)?.innerHTML || '';
  const elStyle = (elements: Map<string, FakeEl>, id: string): string => elements.get(id)?.style.display || '';

  // Salon: a bad phone is rejected and nothing is saved; a good phone persists + shows the send area.
  {
    const { store, elements, sb } = runStarter('salon');
    setVal(elements, 'salonName', 'ফাতেমা খাতুন');
    setVal(elements, 'salonPhone', '12345');
    setVal(elements, 'salonService', 'ফেসিয়াল — ৳৮০০');
    setVal(elements, 'salonDate', '2027-01-04');
    (sb as { bookNow: (e: unknown) => boolean }).bookNow(fakeEvent);
    assert.ok(elText(elements, 'bookError').includes('সঠিক মোবাইল নম্বর'), 'M6: salon rejects a bad phone');
    assert.equal(store.get('salon-bookings-v1'), undefined, 'M6: rejected salon booking is not saved');
    assert.equal(elStyle(elements, 'done'), '', 'M6: rejected salon booking shows no confirmation');
    setVal(elements, 'salonPhone', '01712345678');
    (sb as { bookNow: (e: unknown) => boolean }).bookNow(fakeEvent);
    const saved = JSON.parse(store.get('salon-bookings-v1') || '[]') as Array<{ phone: string }>;
    assert.equal(saved.length, 1, 'M6: salon booking persists to localStorage');
    assert.equal(saved[0].phone, '01712345678', 'M6: saved salon booking keeps the phone');
    assert.equal(elStyle(elements, 'done'), 'block', 'M6: salon shows the confirmation after saving');
    assert.ok(elHtml(elements, 'bookSend').includes('এই ডিভাইসে সংরক্ষিত'), 'M6: salon explains the on-device save (no owner number set)');
    // R2 L6: a past date is rejected and nothing is saved.
    setVal(elements, 'salonDate', '2020-01-02');
    (sb as { bookNow: (e: unknown) => boolean }).bookNow(fakeEvent);
    assert.ok(elText(elements, 'bookError').includes('আগের তারিখে'), 'R2 L6: salon rejects a past date');
    const savedAfterPast = JSON.parse(store.get('salon-bookings-v1') || '[]') as Array<unknown>;
    assert.equal(savedAfterPast.length, 1, 'R2 L6: rejected past-date booking is not saved');
    // ...and the date input's min is today (local date).
    const nowD = new Date();
    const todayStr = `${String(nowD.getFullYear())}-${String(nowD.getMonth() + 1).padStart(2, '0')}-${String(nowD.getDate()).padStart(2, '0')}`;
    assert.equal((elements.get('salonDate') as unknown as { min?: string } | undefined)?.min, todayStr, 'R2 L6: salon date input min is today');
  }
  // Tuition: same shape — bad phone rejected, good phone persisted.
  {
    const { store, elements, sb } = runStarter('tuition');
    setVal(elements, 'tuitionName', 'রহিম');
    setVal(elements, 'tuitionClass', '৯ম শ্রেণি');
    setVal(elements, 'tuitionPhone', '01812');
    (sb as { admitNow: (e: unknown) => boolean }).admitNow(fakeEvent);
    assert.ok(elText(elements, 'admitError').includes('সঠিক মোবাইল নম্বর'), 'M6: tuition rejects a bad phone');
    assert.equal(store.get('tuition-admissions-v1'), undefined, 'M6: rejected admission is not saved');
    setVal(elements, 'tuitionPhone', '01812345678');
    (sb as { admitNow: (e: unknown) => boolean }).admitNow(fakeEvent);
    const saved = JSON.parse(store.get('tuition-admissions-v1') || '[]') as Array<{ phone: string }>;
    assert.equal(saved.length, 1, 'M6: admission persists to localStorage');
    assert.ok(elHtml(elements, 'admitSend').includes('এই ডিভাইসে সংরক্ষিত'), 'M6: tuition explains the on-device save');
  }
  // Event RSVP: persists without a phone field.
  {
    const { store, elements, sb } = runStarter('event');
    setVal(elements, 'rsvpName', 'করিম');
    setVal(elements, 'rsvpGuests', '২ জন');
    (sb as { rsvpNow: (e: unknown) => boolean }).rsvpNow(fakeEvent);
    const saved = JSON.parse(store.get('event-rsvps-v1') || '[]') as Array<{ name: string; guests: string }>;
    assert.equal(saved.length, 1, 'M6: RSVP persists to localStorage');
    assert.equal(saved[0].name, 'করিম', 'M6: saved RSVP keeps the name');
    assert.ok(elHtml(elements, 'rsvpSend').includes('এই ডিভাইসে সংরক্ষিত'), 'M6: RSVP explains the on-device save');
  }
  // Coming-soon: the notify-me email persists; the null target shows a dash.
  {
    const { store, elements, sb } = runStarter('coming-soon');
    assert.equal(elText(elements, 'd'), '—', 'L2 (R1): null launch target shows a dash, not 00:00:00:00');
    setVal(elements, 'notifyEmail', 'buyer@example.com');
    (sb as { notifyMe: (e: unknown) => boolean }).notifyMe(fakeEvent);
    const saved = JSON.parse(store.get('coming-soon-notify-v1') || '[]') as Array<{ email: string }>;
    assert.equal(saved.length, 1, 'M6: notify-me email persists to localStorage');
    assert.equal(saved[0].email, 'buyer@example.com', 'M6: saved notify-me keeps the email');
    assert.ok(elHtml(elements, 'notifySend').includes('এই ডিভাইসে সংরক্ষিত'), 'M6: notify-me explains the on-device save');
  }
  console.log('(h) R1 M6 starter forms persist + L2 null countdown: OK');
}

console.log('test-a20-templates: ALL PASS');
