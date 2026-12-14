// Round 5 templates fixes — M1 (legacy no-session SW cache family),
// M2 (WhatsApp number normalization on all six send paths + contact
// buttons), L1 (share fallback with ?t=), L2 (late-day message uses
// the service duration), L3 (copy settles before it claims success),
// L4 (blog paragraphs), L5 (checkpoint restore keeps + reports
// post-checkpoint files), L6 (dead checkout waNote removed), L7
// (mosque notice labelled as an example), L8 (no invented "order
// tracking"), L9 (gallery count in Bengali digits), L10 (CV
// education labelled as an example).
//
// Run: npx tsx server/agent/__tests__/test-r5-templates-fixes.ts
// Exit 0 on pass, non-zero on failure.
//
// Grounding: the R5 audit probes (r5/templates.md) — the legacy
// deploy probe (no-session sw.js ships CACHE_PREFIX 'nexus-pwa-'
// and its activate deletes session keys), the WhatsApp probe
// (017… / +880… / spaced 880… all produce dead wa.me links), the
// share probe (fallback + ?t= returns the placeholder URL), the
// bridal 17:45 probe, the copyPageLink unhandled-rejection probe,
// and the multi-paragraph blog probe.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

process.env.SERVER_AUTH_TOKEN = 'r5-test-token';
process.env.GITHUB_TOKEN = 'r5-test-token';
process.env.RENDER_API_KEY = 'r5-test-token';
process.env.NODE_ENV = 'test';
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;

const repoRoot = process.cwd();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r5-templates-'));
fs.mkdirSync(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

const { deployHtmlFile } = await import('../websiteDeployer.js');
const { STATIC_TEMPLATES } = await import('../../../src/lib/templates.ts');
const { SHOP_JS, SHOP_CHECKOUT_HTML } = await import('../../../src/lib/shopTemplate.ts');
const { BLOG_JS } = await import('../../../src/lib/blogTemplate.ts');
const { BUSINESS_JS, BIZ_BOOKING_HTML } = await import('../../../src/lib/businessTemplate.ts');
const { GALLERY_JS, GALLERY_PAGE_HTML } = await import('../../../src/lib/mediaTemplate.ts');
const { checkpointExtraFiles } = await import('../../../src/lib/db.ts');
const { buildPreviewShareUrl } = await import('../../../src/lib/share.ts');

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

type BizBooking = { id: string; serviceName: string; date: string; slot: string; price: number; name: string; phone: string; note: string };
type BizApi = {
  config: { whatsappNumber: string; email: string };
  addBooking: (f: Record<string, unknown>) => { ok: boolean; errors?: string[]; booking?: BizBooking };
  buildBookingWhatsAppMessage: (b: BizBooking) => string;
  bookingWhatsAppUrl: (b: BizBooking) => string;
  enquiryWhatsAppUrl: (e: Record<string, unknown>) => string;
  normalizeWhatsAppNumber: (n: string) => string;
  renderSlots: (boxId: string, dateStr: string, serviceId?: string) => void;
  renderContact: () => void;
  sharePage: (title: string, text: string, url: string) => { method: string };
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

// --- Deploy setup (shared by the M1 checks) ------------------------------
const sessionId = 'r5-m1-sess';
const sessionDir = path.join(tmpDir, 'projects', sessionId);
const indexHtml = '<!DOCTYPE html><html><head><title>T</title></head><body><h1>Shop</h1></body></html>';
const baseUrl = 'https://example.com';
const deployed = await deployHtmlFile(indexHtml, sessionId, 'index.html', { baseUrl }) as { success: boolean };
assert.ok(deployed.success, 'setup: the session deploy must succeed');
const sessionSwJs = fs.readFileSync(path.join(sessionDir, 'sw.js'), 'utf-8');
const legacyDeployed = await deployHtmlFile(indexHtml) as { success: boolean };
assert.ok(legacyDeployed.success, 'setup: the legacy no-session deploy must succeed');
const legacySwJs = fs.readFileSync(path.join(tmpDir, 'projects', 'sw.js'), 'utf-8');

// --- M1: legacy no-session SW gets its own cache family -------------------
await check('M1: legacy no-session SW uses nexus-pwa-legacy-, never the bare prefix', () => {
  const prefix = /CACHE_PREFIX = '([^']+)'/.exec(legacySwJs)?.[1];
  assert.equal(prefix, 'nexus-pwa-legacy-', `legacy CACHE_PREFIX must be the legacy family, got ${String(prefix)}`);
  const name = /CACHE_NAME = '([^']+)'/.exec(legacySwJs)?.[1];
  assert.ok(name?.startsWith('nexus-pwa-legacy-'), `legacy CACHE_NAME must start with the legacy family, got ${String(name)}`);
  assert.ok(!legacySwJs.includes("CACHE_PREFIX = 'nexus-pwa-';"), 'the bare nexus-pwa- prefix must be gone entirely');
  // The legacy activate predicate must not match session keys.
  const legacyPrefix = 'nexus-pwa-legacy-';
  const keys = [
    `nexus-pwa-${sessionId}-abcdef123456`,
    'nexus-pwa-other-999999999999',
    'nexus-pwa-legacy-aaaaaaaabbbb',
  ];
  const deleted = keys.filter((k) => k !== name && k.indexOf(legacyPrefix) === 0);
  assert.deepEqual(deleted, ['nexus-pwa-legacy-aaaaaaaabbbb'], `legacy activate must delete only legacy keys, would delete ${JSON.stringify(deleted)}`);
});

await check('M1: session deploy still uses its own per-session family', () => {
  assert.ok(sessionSwJs.includes(`nexus-pwa-${sessionId}-`), 'session SW keeps the per-session family');
  assert.ok(!sessionSwJs.includes('nexus-pwa-legacy-'), 'session SW must not carry the legacy family');
});

// --- M2: WhatsApp normalization (business + shop) --------------------------
const bizSampleBooking: BizBooking = { id: 'BK-20261203-1234', serviceName: 'ফেসিয়াল', date: '2026-12-04', slot: '10:00', price: 800, name: 'ফরিদ', phone: '01712345678', note: '' };
const bizSampleEnquiry = { subject: 'সাধারণ জিজ্ঞাসা', name: 'ফরিদ', phone: '01712345678', message: 'দাম কত?' };

await check('M2: Biz normalizes 017… / +880… / spaced 880… to wa.me/880…', () => {
  const { Biz } = runBiz(BUSINESS_JS);
  for (const raw of ['01712345678', '+8801712345678', '8801 7123 45678', '8801712345678']) {
    assert.equal(Biz.normalizeWhatsAppNumber(raw), '8801712345678', `normalize(${raw})`);
    Biz.config.whatsappNumber = raw;
    assert.ok(Biz.bookingWhatsAppUrl(bizSampleBooking).startsWith('https://wa.me/8801712345678?text='), `booking URL for ${raw} must target 8801712345678, got ${Biz.bookingWhatsAppUrl(bizSampleBooking)}`);
    assert.ok(Biz.enquiryWhatsAppUrl(bizSampleEnquiry).startsWith('https://wa.me/8801712345678?text='), `enquiry URL for ${raw} must target 8801712345678`);
  }
  for (const bad of ['', '12345', '8801234567890', '0171234567', 'abc']) {
    assert.equal(Biz.normalizeWhatsAppNumber(bad), '', `normalize(${JSON.stringify(bad)}) must be empty`);
    Biz.config.whatsappNumber = bad;
    assert.equal(Biz.bookingWhatsAppUrl(bizSampleBooking), '', `booking URL for ${JSON.stringify(bad)} must be empty, not a dead link`);
    assert.equal(Biz.enquiryWhatsAppUrl(bizSampleEnquiry), '', `enquiry URL for ${JSON.stringify(bad)} must be empty`);
  }
});

await check('M2: Biz contact button uses the normalized number, invalid degrades to the note', () => {
  const { Biz, elements } = runBiz(BUSINESS_JS);
  Biz.config.whatsappNumber = '01712345678';
  Biz.renderContact();
  const waHtml = elements.get('contactWhatsApp')?.innerHTML ?? '';
  assert.ok(waHtml.includes('wa.me/8801712345678'), `contact button must link the normalized number, got ${waHtml}`);
  assert.ok(!waHtml.includes('wa.me/017'), 'contact button must not link the raw local number');
  assert.ok((elements.get('footerContact')?.textContent ?? '').includes('হোয়াটসঅ্যাপ: 8801712345678'), 'footer must show the normalized number');
  Biz.config.whatsappNumber = '12345';
  Biz.renderContact();
  const badHtml = elements.get('contactWhatsApp')?.innerHTML ?? '';
  assert.ok(!badHtml.includes('wa.me/'), 'an unusable number must not render a WhatsApp link');
  assert.ok(badHtml.includes('WhatsApp নম্বর বসান'), 'an unusable number must degrade to the setup note');
});

type ShopApi = {
  config: { whatsappNumber: string };
  addToCart: (id: string, qty?: number) => unknown;
  buildOrder: (f: Record<string, unknown>) => { id: string };
  saveOrder: (o: unknown) => unknown;
  orderWhatsAppUrl: (o: { id: string }) => string;
  normalizeWhatsAppNumber: (n: string) => string;
  renderContact: () => void;
  initOrderSuccess: () => void;
};
function runShop(js: string): { Shop: ShopApi; elements: Map<string, FakeEl> } {
  const ls = makeLsStore();
  const doc = makeDocStub();
  const sandbox: Record<string, unknown> = {
    localStorage: ls.stub,
    document: doc.stub,
    window: { localStorage: ls.stub },
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(js, sandbox);
  const Shop = (sandbox as { Shop?: ShopApi }).Shop;
  assert.ok(Shop, 'Shop global exposed');
  return { Shop, elements: doc.elements };
}

await check('M2: Shop normalizes the order URL and contact button the same way', () => {
  const { Shop, elements } = runShop(SHOP_JS);
  Shop.addToCart('razor-12', 1);
  const order = Shop.buildOrder({ name: 'ফরিদ', phone: '01712345678', address: 'রংপুর সদর', area: 'dhaka', payment: 'cod', txnId: '' });
  for (const raw of ['01712345678', '+8801712345678', '8801 7123 45678']) {
    Shop.config.whatsappNumber = raw;
    assert.ok(Shop.orderWhatsAppUrl(order).startsWith('https://wa.me/8801712345678?text='), `order URL for ${raw} must target 8801712345678, got ${Shop.orderWhatsAppUrl(order)}`);
  }
  Shop.config.whatsappNumber = '12345';
  assert.equal(Shop.orderWhatsAppUrl(order), '', 'order URL for an unusable number must be empty');
  Shop.config.whatsappNumber = '01712345678';
  Shop.renderContact();
  assert.ok((elements.get('contactWhatsApp')?.innerHTML ?? '').includes('wa.me/8801712345678'), 'shop contact button must link the normalized number');
  Shop.config.whatsappNumber = 'not-a-number';
  Shop.renderContact();
  assert.ok(!(elements.get('contactWhatsApp')?.innerHTML ?? '').includes('wa.me/'), 'shop contact must not link an unusable number');
  // Order-success: invalid number says so plainly, no dead retry.
  Shop.saveOrder(order);
  Shop.initOrderSuccess();
  const detail = elements.get('orderDetail')?.innerHTML ?? '';
  assert.ok(detail.includes('সঠিক ফরম্যাটে বসানো হয়নি'), 'order-success must say the number format is wrong');
  assert.ok(!detail.includes('wa.me/'), 'order-success must not offer a dead retry for an unusable number');
});

// --- M2: the three single-file starters (salon / tuition / event) ---------
function templateScript(id: string, fnName: string): string {
  const tpl = (STATIC_TEMPLATES as Array<{ id: string; html: string }>).find((t) => t.id === id);
  assert.ok(tpl, `${id} template exists`);
  const scripts = [...tpl.html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const script = scripts.find((s) => s.includes(fnName));
  assert.ok(script, `${id} script with ${fnName} exists`);
  return script;
}
const fakeEvent = { preventDefault: () => { /* no-op */ }, target: { reset: () => { /* no-op */ } } };

await check('M2: salon bookNow normalizes the owner number', () => {
  const script = templateScript('salon', 'bookNow');
  const runSalon = (configured: string): FakeEl => {
    const ls = makeLsStore();
    const doc = makeDocStub();
    const sandbox: Record<string, unknown> = { localStorage: ls.stub, document: doc.stub, window: { localStorage: ls.stub }, console };
    vm.createContext(sandbox);
    vm.runInContext(configured, sandbox);
    const getEl = doc.stub.getElementById as (id: string) => FakeEl;
    getEl('salonPhone').value = '01712345678';
    getEl('salonName').value = 'ফাতেমা খাতুন';
    getEl('salonService').value = 'ফেসিয়াল — ৳৮০০';
    getEl('salonDate').value = openDayIso();
    (sandbox as { bookNow: (e: unknown) => boolean }).bookNow(fakeEvent);
    return getEl('bookSend');
  };
  for (const raw of ['01712345678', '+8801712345678', '8801 7123 45678']) {
    const configured = script.replace("var SALON_WHATSAPP='';", `var SALON_WHATSAPP='${raw}';`);
    const send = runSalon(configured);
    assert.ok(send.innerHTML.includes('wa.me/8801712345678'), `salon send link for ${raw} must target 8801712345678, got ${send.innerHTML}`);
  }
  const bad = runSalon(script.replace("var SALON_WHATSAPP='';", "var SALON_WHATSAPP='12345';"));
  assert.ok(!bad.innerHTML.includes('wa.me/'), 'salon must not link an unusable number');
  assert.ok(bad.innerHTML.includes('সংরক্ষিত হয়েছে'), 'salon must degrade to the on-device note');
});

await check('M2: tuition admitNow and event rsvpNow normalize the owner number', () => {
  for (const [id, varName, fnName, sendId, values] of [
    ['tuition', 'TUITION_WHATSAPP', 'admitNow', 'admitSend', { tuitionPhone: '01712345678', tuitionName: 'ফাতেমা', tuitionClass: 'অষ্টম' }],
    ['event', 'EVENT_WHATSAPP', 'rsvpNow', 'rsvpSend', { rsvpName: 'ফরিদ', rsvpGuests: '২ জন' }],
  ] as Array<[string, string, string, string, Record<string, string>]>) {
    const script = templateScript(id, fnName);
    const configured = script.replace(`var ${varName}='';`, `var ${varName}='01712345678';`);
    const ls = makeLsStore();
    const doc = makeDocStub();
    const sandbox: Record<string, unknown> = {
      localStorage: ls.stub,
      document: doc.stub,
      window: { localStorage: ls.stub },
      console,
      setInterval: () => 0,
      clearInterval: () => { /* no-op */ },
      setTimeout: () => 0,
      clearTimeout: () => { /* no-op */ },
    };
    vm.createContext(sandbox);
    vm.runInContext(configured, sandbox);
    const getEl = doc.stub.getElementById as (id: string) => FakeEl;
    for (const [k, v] of Object.entries(values)) getEl(k).value = v;
    (sandbox as Record<string, (e: unknown) => boolean>)[fnName](fakeEvent);
    assert.ok(getEl(sendId).innerHTML.includes('wa.me/8801712345678'), `${id} send link must target 8801712345678, got ${getEl(sendId).innerHTML}`);
  }
});

// --- L1: share fallback with ?t= --------------------------------------------
await check('L1: buildPreviewShareUrl returns the session index for the fallback, even with ?t=', () => {
  const origin = 'https://example.com';
  assert.equal(buildPreviewShareUrl(origin, '/projects/index.html?t=1796000000000', 'sess1'), `${origin}/projects/sess1/index.html`, 'relative fallback with ?t=');
  assert.equal(buildPreviewShareUrl(origin, 'https://example.com/projects/index.html?t=1796000000000', 'sess1'), `${origin}/projects/sess1/index.html`, 'absolute fallback with ?t=');
  assert.equal(buildPreviewShareUrl(origin, '/projects/index.html', 'sess1'), `${origin}/projects/sess1/index.html`, 'bare fallback still maps to the session index');
  assert.equal(buildPreviewShareUrl(origin, '/projects/sess1/index.html?t=1764690000000', 'sess1'), `${origin}/projects/sess1/index.html`, 'a real session preview with ?t= is canonicalised, not treated as fallback');
  assert.equal(buildPreviewShareUrl(origin, '/projects/index.html?t=1', null), null, 'no session still returns null');
});

// --- L2: late-day message uses the service duration -------------------------
await check('L2: bridal at 17:45 says the time has passed, facial still offers 19:00', () => {
  const day = new Date();
  while (day.getDay() === 5) day.setDate(day.getDate() + 1);
  day.setHours(17, 45, 0, 0);
  const dayIso = isoOf(day);
  const fakeNowMs = day.getTime();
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
  Biz.renderSlots('slotBox', dayIso, 'bridal');
  const bridalHtml = doc.elements.get('slotBox')?.innerHTML ?? '';
  assert.ok(bridalHtml.includes('সময় পেরিয়ে গেছে'), `bridal at 17:45 must say the time has passed, got ${bridalHtml}`);
  assert.ok(!bridalHtml.includes('বুক হয়ে গেছে'), 'bridal at 17:45 must not claim the day is fully booked');
  Biz.renderSlots('slotBox', dayIso, 'facial');
  const facialHtml = doc.elements.get('slotBox')?.innerHTML ?? '';
  assert.ok(facialHtml.includes('19:00'), `facial at 17:45 must still offer 19:00, got ${facialHtml}`);
});

// --- L3: copy settles before it claims success ------------------------------
const unhandled: Array<unknown> = [];
process.on('unhandledRejection', (reason) => { unhandled.push(reason); });
async function tick(): Promise<void> {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
}
function copyPageLinkScript(): string {
  const scripts = [...BIZ_BOOKING_HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const script = scripts.find((s) => s.includes('function copyPageLink'));
  assert.ok(script, 'booking page script with copyPageLink exists');
  return script;
}
function runCopyPage(reject: boolean): { alertCalls: string[]; promptCalls: Array<[string, string]>; copyPageLink: () => void } {
  const alertCalls: string[] = [];
  const promptCalls: Array<[string, string]> = [];
  const ls = makeLsStore();
  const doc = makeDocStub();
  const sandbox: Record<string, unknown> = {
    localStorage: ls.stub,
    document: doc.stub,
    window: {
      localStorage: ls.stub,
      location: { href: 'https://example.com/booking.html' },
      prompt: (msg: string, def: string) => { promptCalls.push([msg, def]); return null; },
    },
    navigator: {
      clipboard: {
        writeText: () => (reject ? Promise.reject(new Error('denied')) : Promise.resolve()),
      },
    },
    alert: (msg: string) => { alertCalls.push(msg); },
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(copyPageLinkScript(), sandbox);
  const copyPageLink = (sandbox as { copyPageLink?: () => void }).copyPageLink;
  assert.ok(copyPageLink, 'copyPageLink exposed');
  return { alertCalls, promptCalls, copyPageLink };
}

await check('L3: copyPageLink alerts only after a successful write; on rejection it prompts instead', async () => {
  const ok = runCopyPage(false);
  ok.copyPageLink();
  assert.equal(ok.alertCalls.length, 0, 'alert must not fire synchronously, before the write settles');
  await tick();
  assert.equal(ok.alertCalls.length, 1, 'alert fires once the write resolves');
  assert.ok(ok.alertCalls[0].includes('কপি হয়েছে'), 'success alert text kept');
  assert.equal(ok.promptCalls.length, 0, 'no prompt on success');

  const bad = runCopyPage(true);
  bad.copyPageLink();
  assert.equal(bad.alertCalls.length, 0, 'alert must not fire synchronously on the rejecting path either');
  await tick();
  assert.equal(bad.alertCalls.length, 0, 'a rejected copy must never claim success');
  assert.equal(bad.promptCalls.length, 1, 'a rejected copy falls back to the copy prompt');
  assert.equal(bad.promptCalls[0][1], 'https://example.com/booking.html', 'the prompt carries the page URL');
});

await check('L3: sharePage falls back to the copy prompt when the clipboard write rejects', async () => {
  const promptCalls: Array<[string, string]> = [];
  const ls = makeLsStore();
  const doc = makeDocStub();
  const sandbox: Record<string, unknown> = {
    localStorage: ls.stub,
    document: doc.stub,
    window: {
      localStorage: ls.stub,
      prompt: (msg: string, def: string) => { promptCalls.push([msg, def]); return null; },
    },
    navigator: { clipboard: { writeText: () => Promise.reject(new Error('denied')) } },
    location: { search: '', href: 'https://example.com/index.html' },
    URL,
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(BUSINESS_JS, sandbox);
  const Biz2 = (sandbox as { Biz?: BizApi }).Biz;
  assert.ok(Biz2, 'Biz global exposed in the sharePage sandbox');
  const res = Biz2.sharePage('t', 'x', 'https://example.com/index.html');
  assert.equal(res.method, 'clipboard', 'sharePage still attempts the clipboard path');
  await tick();
  assert.equal(promptCalls.length, 1, 'a rejected clipboard write falls back to the copy prompt');
  assert.equal(promptCalls[0][1], 'https://example.com/index.html', 'the prompt carries the shared URL');
  assert.equal(unhandled.length, 0, `no unhandled rejections may escape, got ${String(unhandled.length)}`);
});

// --- L4: blog paragraphs ------------------------------------------------------
await check('L4: a multi-paragraph post renders as separate <p> blocks', () => {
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
    getPosts: () => Array<{ slug: string; cat: string }>;
    addPost: (p: Record<string, unknown>) => { ok: boolean; post?: { slug: string } };
    renderPostDetail: (slug: string) => void;
  };
  const Blog = (sandbox as { Blog?: BlogApi }).Blog;
  assert.ok(Blog, 'Blog global exposed');
  const cat = Blog.getPosts()[0]?.cat ?? 'general';
  const added = Blog.addPost({ title: 'অনুচ্ছেদ পরীক্ষা', body: 'প্রথম অনুচ্ছেদের কথা।\n\nদ্বিতীয় অনুচ্ছেদের কথা।\nতৃতীয় লাইন।', cat });
  assert.equal(added.ok, true, 'setup post must be added');
  Blog.renderPostDetail(added.post?.slug ?? '');
  const html = doc.elements.get('postBody')?.innerHTML ?? '';
  assert.ok(html.includes('<p>প্রথম অনুচ্ছেদের কথা।</p>'), `first paragraph must be its own <p>, got ${html}`);
  assert.ok(html.includes('<p>দ্বিতীয় অনুচ্ছেদের কথা।<br>তৃতীয় লাইন।</p>'), `second paragraph keeps its line break, got ${html}`);
  assert.equal((html.match(/<p>/g) || []).length, 2, 'exactly two <p> blocks for a two-paragraph body');
  assert.ok(!html.includes('প্রথম অনুচ্ছেদের কথা।\n\nদ্বিতীয়'), 'the body must not stay one unbroken block');
});

// --- L5: post-checkpoint files are kept tracked and reported -----------------
await check('L5: checkpointExtraFiles finds files added after the checkpoint', () => {
  const cp = {
    files: { 'booking.html': '<html>old</html>' },
    modifiedFiles: ['projects/sess1/index.html', 'projects/sess1/booking.html'],
  };
  assert.deepEqual(
    checkpointExtraFiles(['projects/sess1/index.html', 'projects/sess1/booking.html', 'projects/sess1/newpage.html'], cp),
    ['newpage.html'],
    'a file added after the checkpoint is extra',
  );
  assert.deepEqual(
    checkpointExtraFiles(['projects/sess1/index.html', 'projects/sess1/booking.html'], cp),
    [],
    'no extra files when nothing was added',
  );
  assert.deepEqual(
    checkpointExtraFiles(['projects/sess1/index.html', 'projects/sess1/booking.html', 'index.html'], cp),
    [],
    'the entry page itself is never extra',
  );
  assert.deepEqual(
    checkpointExtraFiles(['projects/sess1/newpage.html', 'projects/sess1/../evil.html'], cp),
    ['newpage.html'],
    'unsafe entries are ignored, the real extra still reported',
  );
});

await check('L5: App.tsx wires extraFiles into the restore result and the toast', () => {
  const appSrc = fs.readFileSync(path.join(repoRoot, 'src/App.tsx'), 'utf-8');
  assert.ok(appSrc.includes('checkpointExtraFiles(liveFiles, { ...cp, modifiedFiles: cpModifiedFiles })'), 'restore must compute extra files from the live list');
  assert.ok(appSrc.includes('return { written: true, restoredFiles, skippedFiles, extraFiles }'), 'restore result must carry extraFiles');
  assert.ok(appSrc.includes('modifiedFilesRef.current = mergedModifiedFiles'), 'restore must keep the extra files tracked in the ref too');
  assert.ok(!appSrc.includes('setModifiedFiles(cp.modifiedFiles);'), 'restore must not replace tracking with the checkpoint list alone');
  const coderSrc = fs.readFileSync(path.join(repoRoot, 'src/components/GoogleAIStudioCoderView.tsx'), 'utf-8');
  assert.ok(coderSrc.includes('চেকপয়েন্টের পরে যোগ করা ফাইল ডিস্কে রয়ে গেছে'), 'the toast must surface the leftover files');
});

// --- L6: dead checkout waNote is gone, order-success keeps the note ---------
await check('L6: checkout has no waNote branch; order-success still shows the note', () => {
  assert.ok(!SHOP_CHECKOUT_HTML.includes('id="waNote"'), 'checkout HTML must not carry the waNote element');
  assert.ok(!SHOP_CHECKOUT_HTML.includes("getElementById('waNote')"), 'placeOrder must not touch waNote');
  const { Shop, elements } = runShop(SHOP_JS);
  Shop.addToCart('razor-12', 1);
  const order = Shop.buildOrder({ name: 'ফরিদ', phone: '01712345678', address: 'রংপুর সদর', area: 'dhaka', payment: 'cod', txnId: '' });
  Shop.saveOrder(order);
  Shop.initOrderSuccess();
  const detail = elements.get('orderDetail')?.innerHTML ?? '';
  assert.ok(detail.includes('WhatsApp নম্বর এখনো বসানো হয়নি'), 'order-success keeps the honest not-set note');
  assert.ok(detail.includes(order.id), 'order-success still shows the order id');
});

// --- L7: mosque notice labelled as an example --------------------------------
await check('L7: mosque notice carries the example label, like the prayer table', () => {
  const mosque = (STATIC_TEMPLATES as Array<{ id: string; html: string }>).find((t) => t.id === 'mosque');
  assert.ok(mosque, 'mosque template exists');
  assert.ok(mosque.html.includes('জরুরি নোটিশ (উদাহরণ)'), 'the notice must be labelled as sample text');
  assert.ok(mosque.html.includes('উদাহরণ সময়সূচি'), 'the prayer-table label is untouched');
});

// --- L8: no invented "order tracking" -----------------------------------------
await check('L8: portfolio and CV no longer claim order tracking', () => {
  const portfolio = (STATIC_TEMPLATES as Array<{ id: string; html: string }>).find((t) => t.id === 'portfolio');
  const cv = (STATIC_TEMPLATES as Array<{ id: string; html: string }>).find((t) => t.id === 'cv');
  assert.ok(portfolio?.html && cv?.html, 'portfolio and CV templates exist');
  assert.ok(!portfolio.html.includes('order tracking'), 'portfolio must not claim order tracking');
  assert.ok(!cv.html.includes('order tracking'), 'CV must not claim order tracking');
  assert.ok(portfolio.html.includes('WhatsApp orders'), 'portfolio keeps the honest feature list');
  assert.ok(cv.html.includes('WhatsApp orders'), 'CV keeps the honest feature list');
  assert.ok(!JSON.stringify(STATIC_TEMPLATES).includes('order tracking'), 'no template anywhere may claim order tracking');
});

// --- L9: gallery count in Bengali digits --------------------------------------
await check('L9: gallery count renders in Bengali digits, static and live', () => {
  assert.ok(GALLERY_PAGE_HTML.includes('৬টি ছবি'), `static gallery page must count in Bengali digits, got ${GALLERY_PAGE_HTML.match(/<p class="count"[^<]*<[^>]*>[^<]*/)?.[0] ?? 'no count line'}`);
  assert.ok(!GALLERY_PAGE_HTML.includes('6টি ছবি'), 'static gallery page must not use Western digits for the count');
  const ls = makeLsStore();
  class MiniEl {
    innerHTML = '';
    textContent = '';
    src = '';
    style: Record<string, string> = {};
    private attrs = new Map<string, string>();
    classList = { add: () => { /* no-op */ }, remove: () => { /* no-op */ }, contains: () => false };
    getAttribute(k: string): string | null { return this.attrs.get(k) ?? null; }
    setAttribute(k: string, v: string): void { this.attrs.set(k, v); }
    addEventListener(): void { /* no-op */ }
    querySelectorAll(): MiniEl[] { return []; }
    focus(): void { /* no-op */ }
  }
  const els = new Map<string, MiniEl>();
  const getEl = (id: string): MiniEl => {
    let el = els.get(id);
    if (!el) { el = new MiniEl(); els.set(id, el); }
    return el;
  };
  const docEl = new MiniEl();
  const sandbox: Record<string, unknown> = {
    localStorage: ls.stub,
    document: {
      getElementById: getEl,
      querySelectorAll: () => [],
      querySelector: () => null,
      createElement: () => new MiniEl(),
      addEventListener: () => { /* no-op */ },
      documentElement: docEl,
      body: new MiniEl(),
      readyState: 'complete',
      activeElement: null,
    },
    window: { localStorage: ls.stub, matchMedia: () => ({ matches: false }) },
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(GALLERY_JS, sandbox);
  assert.equal(getEl('photo-count').textContent, '৬টি ছবি', 'live gallery count must read ৬টি ছবি');
});

// --- L10: CV education labelled as an example ---------------------------------
await check('L10: CV education lines are labelled as examples, not bare facts', () => {
  const cv = (STATIC_TEMPLATES as Array<{ id: string; html: string }>).find((t) => t.id === 'cv');
  assert.ok(cv?.html, 'CV template exists');
  assert.ok(cv.html.includes('Example education'), 'CV must label the education block as an example');
  assert.ok(cv.html.indexOf('Example education') < cv.html.indexOf('Rangpur Govt. College'), 'the label must come before the school lines it covers');
  assert.ok(cv.html.includes('replace with your own schools and years'), 'the label must tell the owner to replace it');
});

// --- Cleanup ------------------------------------------------------------------
fs.rmSync(tmpDir, { recursive: true, force: true });

if (failures.length > 0) {
  console.error(`r5-templates-fixes: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`r5-templates-fixes: all ${String(checks)} checks passed`);
