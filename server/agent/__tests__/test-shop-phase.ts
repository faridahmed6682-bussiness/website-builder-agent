/**
 * Shop phase tests (front-end only, multi-page shop):
 *  (a) deployHtmlFile writes a sub-page to its own file and does NOT
 *      overwrite index.html; manifest + sw written, sw precache lists
 *      the sub-page.
 *  (b) verify_live_preview checkAllPages catches a broken sub-page
 *      (JS syntax error in the shared shop.js) and a page missing
 *      OG/description, reports per-page; single-page mode still
 *      passes/fails on the index page only.
 *  (c) shop.js cart localStorage round-trip (node vm + localStorage
 *      stub) + COD form builds the correct WhatsApp message (order-id
 *      format, totals, delivery rule).
 *
 * Repo style: standalone `npx tsx server/agent/__tests__/test-shop-phase.ts`,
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
// Pass3 C17-M2 fixture update: verify_live_preview only accepts
// loopback targets on THIS server's port (any-port loopback was a
// blind GET oracle). The stubbed preview below is served as
// localhost:8787, so declare that as the server port — the check
// itself (per-page results) is unchanged.
process.env.PORT = '8787';

// Temp cwd with a real projects/ dir. chdir BEFORE importing: deployHtmlFile
// resolves paths from process.cwd() at call time.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shop-phase-'));
fs.mkdirSync(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

const { deployHtmlFile } = await import('../websiteDeployer.js');
const { executeServerTool } = await import('../geminiService.js');
const { STATIC_TEMPLATES } = await import('../../../src/lib/templates.ts');

const shop = STATIC_TEMPLATES.find((t: { id: string }) => t.id === 'shop');
assert.ok(shop, 'shop template exists');
assert.ok(Array.isArray(shop.files) && shop.files.length === 8, 'shop has 8 files');
const shopJs = shop.files.find((f: { path: string }) => f.path === 'shop.js')?.html;
assert.ok(shopJs && shopJs.includes("'shop-cart-'") && shopJs.includes("slug: 'amar-dokan'"), 'shop.js carries the cart schema');
assert.ok(!shop.html.includes('8801700000000'), 'shop index has no hardcoded WhatsApp number');
assert.ok(!shop.html.includes('০১৭০০-০০০০০০'), 'shop index has no fake phone');

// ---------------------------------------------------------------- (a)
const sessionId = 'sess-shop-test';
const indexHtml = '<!DOCTYPE html><html><head><title>Shop</title></head><body>HOME</body></html>';
const subHtml = '<!DOCTYPE html><html><head><title>Products</title><script src="./shop.js"></script></head><body>PRODUCTS</body></html>';
const indexRes = await deployHtmlFile(indexHtml, sessionId);
assert.equal(indexRes.path, `projects/${sessionId}/index.html`);
const subRes = await deployHtmlFile(subHtml, sessionId, 'products.html');
assert.equal(subRes.path, `projects/${sessionId}/products.html`);
const sessionDir = path.join(tmpDir, 'projects', sessionId);
const indexOnDisk = fs.readFileSync(path.join(sessionDir, 'index.html'), 'utf-8');
const subOnDisk = fs.readFileSync(path.join(sessionDir, 'products.html'), 'utf-8');
assert.ok(indexOnDisk.includes('HOME'), 'index.html still holds the home page');
assert.ok(!indexOnDisk.includes('PRODUCTS'), 'index.html was NOT overwritten by the sub-page');
assert.ok(subOnDisk.includes('PRODUCTS'), 'products.html holds the sub-page');
assert.ok(fs.existsSync(path.join(sessionDir, 'manifest.webmanifest')), 'manifest written');
const swContent = fs.readFileSync(path.join(sessionDir, 'sw.js'), 'utf-8');
assert.ok(swContent.includes('products.html'), 'sw precache lists the sub-page');
assert.ok(swContent.includes('index.html'), 'sw precache lists the index page');
console.log('(a) deployHtmlFile multi-page: OK');

// ---------------------------------------------------------------- (b)
// checkPreviewPage uses the GLOBAL fetch, so stub it: serve the temp
// session dir for any /projects/sess-shop-test/* URL, 404 otherwise.
const originalFetch = globalThis.fetch;
const fetchStub = (url: string | URL): Promise<Response> => {
  const u = new URL(String(url));
  const rel = u.pathname.replace(/^\/projects\/sess-shop-test\//, '');
  const file = path.join(sessionDir, rel);
  if (rel !== u.pathname && fs.existsSync(file) && fs.statSync(file).isFile()) {
    // H18: realistic content-types (real static serving sends these).
    const ct = rel.endsWith('.html') ? 'text/html' : rel.endsWith('.js') ? 'text/javascript' : rel.endsWith('.css') ? 'text/css' : /\.(png|jpe?g)$/i.test(rel) ? 'image/png' : 'text/plain';
    return Promise.resolve(new Response(fs.readFileSync(file), { status: 200, headers: { 'content-type': ct } }));
  }
  return Promise.resolve(new Response('Not found', { status: 404 }));
};
(globalThis as { fetch: typeof fetch }).fetch = fetchStub as typeof fetch;
try {
  const badJs = 'var x = ;\n';
  fs.writeFileSync(path.join(sessionDir, 'shop.js'), badJs);
  const noSeoHtml = '<!DOCTYPE html><html><head></head><body><h1>One</h1><h1>Two</h1></body></html>';
  fs.writeFileSync(path.join(sessionDir, 'cart.html'), noSeoHtml);
  const goodHtml = '<!DOCTYPE html><html lang="bn"><head><title>Good</title><meta name="description" content="A good page."><meta property="og:title" content="Good"></head><body><h1>Good</h1></body></html>';
  fs.writeFileSync(path.join(sessionDir, 'index.html'), goodHtml);
  const baseUrl = 'http://localhost:8787';
  const allRes = await executeServerTool(
    'verify_live_preview',
    { targetUrl: `${baseUrl}/projects/${sessionId}/index.html`, checkAllPages: true },
  ) as { ok: boolean; url: string; seoIssues: string[]; jsSyntaxErrors: Array<{ url: string; error: string }>; pages: Array<{ url: string; ok: boolean; seoIssues: string[]; jsSyntaxErrors: Array<{ url: string; error: string }> }> };
  assert.equal(allRes.ok, false, 'checkAllPages must fail on the broken sub-page');
  assert.ok(Array.isArray(allRes.pages) && allRes.pages.length === 2, `2 per-page results returned, got ${String(allRes.pages.length)}`);
  const byUrl = new Map<string, { ok: boolean; seoIssues: string[]; jsSyntaxErrors: Array<{ url: string; error: string }> }>(allRes.pages.map((p) => [p.url, p]));
  const productsPage = byUrl.get(`/projects/${sessionId}/products.html`);
  assert.ok(productsPage && !productsPage.ok, 'products.html fails (bad shop.js)');
  assert.ok(productsPage.jsSyntaxErrors.some((e) => e.url.includes('shop.js')), 'failure names the bad local JS asset');
  const cartPage = byUrl.get(`/projects/${sessionId}/cart.html`);
  assert.ok(cartPage && !cartPage.ok, 'cart.html fails SEO');
  assert.ok(cartPage.seoIssues.some((i) => i.includes('description') || i.includes('og:title') || i.includes('<h1>')), `SEO issues listed: ${cartPage.seoIssues.join('; ')}`);
  // The main page is the top-level result itself (pages holds only siblings).
  assert.equal(allRes.url, `${baseUrl}/projects/${sessionId}/index.html`, 'main page url');
  assert.deepEqual(allRes.seoIssues, [], 'index.html has no SEO issues');
  assert.deepEqual(allRes.jsSyntaxErrors, [], 'index.html has no JS syntax errors');
  const singleRes = await executeServerTool(
    'verify_live_preview',
    { targetUrl: `${baseUrl}/projects/${sessionId}/index.html` },
  ) as { ok: boolean; pages: unknown[] };
  assert.equal(singleRes.ok, true, 'single-page mode passes on the index page only');
  assert.equal(singleRes.pages.length, 0, 'single-page mode returns no per-page results');
  console.log('(b) verify_live_preview checkAllPages: OK');
} finally {
  globalThis.fetch = originalFetch;
}

// ---------------------------------------------------------------- (c)
const store = new Map<string, string>();
const localStorageStub = {
  getItem: (k: string) => { const v = store.get(k); return v === undefined ? null : v; },
  setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); },
};
const elements = new Map<string, { innerHTML: string; textContent: string; style: Record<string, string>; value: string; disabled: boolean }>();
const documentStub = {
  querySelectorAll: () => [],
  querySelector: () => null,
  getElementById: (id: string) => {
    let el = elements.get(id);
    if (!el) {
      el = { innerHTML: '', textContent: '', style: {}, value: '', disabled: false };
      elements.set(id, el);
    }
    return el;
  },
  addEventListener: () => { /* DOMContentLoaded not fired here */ },
};
const sandbox: Record<string, unknown> = {
  localStorage: localStorageStub,
  document: documentStub,
  window: {},
  console,
};
vm.createContext(sandbox);
vm.runInContext(shopJs, sandbox);
const Shop = (sandbox as { Shop?: Record<string, (...args: unknown[]) => unknown> }).Shop;
assert.ok(Shop, 'Shop global exposed');
// Cart round-trip: add, reload (re-run the script), items survive.
Shop.addToCart('razor-12', 2);
assert.equal(Shop.cartCount(), 2, 'cart holds 2 Guard');
Shop.addToCart('crochet-bag', 1);
assert.equal(Shop.cartCount(), 3, 'cart holds 3 items');
assert.equal(Shop.cartSubtotal(), 180 * 2 + 850, 'subtotal 180x2 + 850');
vm.runInContext(shopJs, sandbox); // reload: re-reads localStorage
assert.equal(Shop.cartCount(), 3, 'cart survives reload (localStorage round-trip)');
assert.equal(Shop.cartSubtotal(), 180 * 2 + 850, 'subtotal survives reload');
// Delivery rule: Dhaka 60 / outside 120 / free at >= 1000.
assert.equal(Shop.deliveryCharge(100, 'dhaka'), 60, 'Dhaka delivery 60');
assert.equal(Shop.deliveryCharge(100, 'outside'), 120, 'outside delivery 120');
assert.equal(Shop.deliveryCharge(1000, 'dhaka'), 0, 'free delivery at 1000');
assert.equal(Shop.cartTotal('dhaka'), 180 * 2 + 850, 'total is free-delivery at subtotal >= 1000');
// COD validation: bad phone rejected, good order builds.
const badOrder = Shop.validateOrder({ name: 'ক', phone: '123', address: 'রংপুর', area: 'dhaka', payment: 'cod', txnId: '' });
assert.ok(Array.isArray(badOrder) && badOrder.length > 0, 'bad phone rejected');
const goodForm = { name: 'ফরিদ', phone: '01712345678', address: 'রংপুর সদর', area: 'dhaka', payment: 'cod', txnId: '' };
assert.deepEqual(Shop.validateOrder(goodForm), [], 'good COD form validates');
const order = Shop.buildOrder(goodForm) as { id: string; total: number; subtotal: number; delivery: number; payment: string; items: Array<{ qty: number }> };
assert.match(order.id, /^ORD-\d{8}-\d{4}$/, 'order id format ORD-YYYYMMDD-XXXX');
assert.equal(order.subtotal, 180 * 2 + 850, 'order subtotal');
assert.equal(order.delivery, 0, 'order delivery free at subtotal >= 1000');
assert.equal(order.total, 180 * 2 + 850, 'order total');
assert.equal(order.payment, 'cod', 'order payment cod');
const msg = Shop.buildWhatsAppMessage(order) as string;
assert.ok(msg.includes(order.id), 'message carries the order id');
assert.ok(msg.includes('ফরিদ'), 'message carries the customer name');
assert.ok(msg.includes('1210'), 'message carries the total');
const bkashForm = { name: 'ফরিদ', phone: '01712345678', address: 'রংপুর সদর', area: 'outside', payment: 'bkash', txnId: '' };
const bkashErrors = Shop.validateOrder(bkashForm) as string[];
assert.ok(bkashErrors.some((e: string) => e.includes('লেনদেন')), 'bKash without txn id rejected');
assert.equal(Shop.orderWhatsAppUrl(order), '', 'no WhatsApp URL while the owner number is empty');
console.log('(c) shop cart + COD WhatsApp message: OK');

console.log('test-shop-phase: ALL PASS');
