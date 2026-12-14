/**
 * F5 (shop-fix) — verify_live_preview is gated on the in-process type
 * check, so it can never pass on broken TS.
 *
 * Run: TMPDIR=~/tmp-shop-fix-preview npx tsx server/agent/__tests__/test-shop-preview-gate.ts
 * Repo style: standalone, node:assert, temp cwd, stubbed global fetch.
 * Run from the repo root. TMPDIR must point under home, never /tmp.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Env is read at call time by some imported modules — set inert test values
// before the imports.
process.env.SERVER_AUTH_TOKEN = 'test-token-for-shop-preview-gate-only';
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
// TMPDIR under home, never /tmp (os.tmpdir() honours TMPDIR; the
// home fallback covers a runner that never set it).
const tmpBase = process.env.TMPDIR || path.join(os.homedir(), 'tmp-shop-preview-gate');
fs.mkdirSync(tmpBase, { recursive: true });
const tmpDir = fs.mkdtempSync(path.join(tmpBase, 'shop-preview-gate-'));
fs.mkdirSync(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

const {
  checkPreviewPage,
  executeServerTool,
  gatePreviewOnTypeCheck,
  resolvePreviewSessionDir,
} = await import('../geminiService.js');
const { clearProjectCheckCache } = await import('../projectTypeCheck.js');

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

const realFetch = globalThis.fetch;

/** Fetch stub serving files from a session dir on disk, with realistic
 * static-serving content-types (mirrors test-a20-verify.ts). */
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
        : rel.endsWith('.json') ? 'application/json'
        : /\.(png|jpe?g)$/i.test(rel) ? 'image/png'
        : rel.endsWith('.svg') ? 'image/svg+xml'
        : 'text/plain';
      return Promise.resolve(new Response(buf, { status: 200, headers: { 'content-type': ct, 'content-length': String(buf.length) } }));
    }
    return Promise.resolve(new Response('Not found', { status: 404 }));
  }) as typeof fetch;
}

/** A full valid page (SEO pack, one h1, lang, alt, lazy image). */
function goodPage(body: string, headExtra = ''): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Test page</title><meta name="description" content="A test page."><meta property="og:title" content="Test page">${headExtra}</head><body><h1>Test page</h1><p>This is a real page with real visible text for testing.</p>${body}</body></html>`;
}

function writeShopFixture(sessionDir: string, opts: { broken: boolean; extraBrokenFile?: boolean }): void {
  fs.mkdirSync(path.join(sessionDir, 'src', 'context'), { recursive: true });
  fs.mkdirSync(path.join(sessionDir, 'src', 'components'), { recursive: true });
  // A build script is what sends this project down the HTTP-shape-check
  // fall-through (VER-H1: verifySandpackReactProject returns null) —
  // the exact live-shop shape.
  fs.writeFileSync(path.join(sessionDir, 'package.json'), JSON.stringify({
    name: 'shop',
    private: true,
    version: '0.0.0',
    type: 'module',
    scripts: { build: 'tsc --noEmit && vite build', dev: 'vite' },
    dependencies: { react: '^18.3.1', 'react-dom': '^18.3.1' },
    devDependencies: { '@types/react': '^18.3.0', '@types/react-dom': '^18.3.0', typescript: '^5.0.0', vite: '^5.0.0' },
  }, null, 2), 'utf-8');
  fs.writeFileSync(path.join(sessionDir, 'tsconfig.json'), JSON.stringify({
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'bundler',
      jsx: 'react-jsx',
      strict: true,
      skipLibCheck: true,
      esModuleInterop: true,
      isolatedModules: true,
    },
    include: ['src'],
  }, null, 2), 'utf-8');
  // The page itself is a real page: the HTTP shape-check passes it on
  // its own, so only the type gate can fail it. The entry script is
  // relative (./src/main.tsx) so the static preview serves it from the
  // session dir, like the generated projects it models.
  fs.writeFileSync(path.join(sessionDir, 'index.html'), goodPage('<div id="root"></div><script type="module" src="./src/main.tsx"></script>'), 'utf-8');
  fs.writeFileSync(path.join(sessionDir, 'src', 'main.tsx'), `import React from 'react';
import App from './App';

export const rootEl = <App />;
`, 'utf-8');
  fs.writeFileSync(path.join(sessionDir, 'src', 'App.tsx'), `import { ShopProvider } from './context/ShopContext';
import ProductList from './components/ProductList';
import CartSummary from './components/CartSummary';

export default function App() {
  return (
    <ShopProvider>
      <main>
        <h2>Shop</h2>
        <ProductList />
        <CartSummary />
      </main>
    </ShopProvider>
  );
}
`, 'utf-8');
  // Live-shop error class (session_f9d47627): a product value typed {}
  // and promoCode / cartDiscount missing from ShopContextValue. The
  // broken fixture reproduces it; the clean fixture types everything.
  // NOTE (checker lib scope): the in-process checker runs effectively
  // lib-less in this repo (TS6: node_modules/typescript/lib holds no
  // lib.*.d.ts; the ts-morph bundled lib does not cover the listed
  // libs), so fixtures must avoid lib-dependent constructs (no
  // document, no new Error, no Array methods) — like the valid-react
  // fixture in test-coding-power-upgrades.ts. The shop class is kept
  // with scalar product/property access, which needs no lib.
  const contextValue = opts.broken
    ? `export interface ShopContextValue {
  featuredProduct: {};
  cartCount: number;
  addToCart: (p: Product) => void;
}`
    : `export interface ShopContextValue {
  featuredProduct: Product;
  cartCount: number;
  promoCode: string;
  cartDiscount: number;
  addToCart: (p: Product) => void;
}`;
  const providerValue = opts.broken
    ? `const featuredProduct: {} = { id: 1, name: 'T-Shirt', price: 499 };
  return <ShopContext.Provider value={{ featuredProduct, cartCount: 1, addToCart: () => {} }}>{children}</ShopContext.Provider>;`
    : `const featuredProduct: Product = { id: 1, name: 'T-Shirt', price: 499 };
  return <ShopContext.Provider value={{ featuredProduct, cartCount: 1, promoCode: 'WELCOME10', cartDiscount: 10, addToCart: () => {} }}>{children}</ShopContext.Provider>;`;
  fs.writeFileSync(path.join(sessionDir, 'src', 'context', 'ShopContext.tsx'), `import { createContext, useContext, type ReactNode } from 'react';

export interface Product {
  id: number;
  name: string;
  price: number;
}

${contextValue}

const ShopContext = createContext<ShopContextValue | null>(null);

export function ShopProvider({ children }: { children: ReactNode }) {
  ${providerValue}
}

export function useShop(): ShopContextValue {
  const ctx = useContext(ShopContext);
  if (!ctx) throw 'useShop must be used inside ShopProvider';
  return ctx;
}
`, 'utf-8');
  fs.writeFileSync(path.join(sessionDir, 'src', 'components', 'ProductList.tsx'), `import { useShop } from '../context/ShopContext';

export default function ProductList() {
  const { featuredProduct, addToCart } = useShop();
  return (
    <section>
      <p>
        {featuredProduct.name} — ৳{featuredProduct.price}
        <button type="button" onClick={() => addToCart(featuredProduct)}>Add</button>
      </p>
    </section>
  );
}
`, 'utf-8');
  fs.writeFileSync(path.join(sessionDir, 'src', 'components', 'CartSummary.tsx'), `import { useShop } from '../context/ShopContext';

export default function CartSummary() {
  const { cartCount, promoCode, cartDiscount } = useShop();
  return (
    <section>
      <p>Items in cart: {cartCount}</p>
      <p>Promo code: {promoCode}</p>
      <p>Discount: {cartDiscount}%</p>
    </section>
  );
}
`, 'utf-8');
  if (opts.extraBrokenFile) {
    // Type error in a file nothing imports and no page references —
    // the gate checks the whole project, not just fetched assets.
    fs.writeFileSync(path.join(sessionDir, 'src', 'broken-unused.tsx'), `export function broken(): number {
  const x: number = 'not a number';
  return x;
}
`, 'utf-8');
  }
}

type PreviewResult = {
  ok: boolean;
  jsSyntaxErrors: Array<{ url: string; error: string }>;
  hasVisibleText?: boolean;
  status: number;
};

async function runPreview(sessionId: string): Promise<PreviewResult> {
  return await executeServerTool(
    'verify_live_preview',
    { targetUrl: `http://127.0.0.1:3000/projects/${sessionId}/index.html` },
    () => {},
    { sessionId },
  ) as PreviewResult;
}

// ---------------------------------------------------------------- gate
console.log('F5 — preview gated on the type check:');
await check('broken shop TS fails verify_live_preview (gate, not HTTP)', async () => {
  const sessionId = 'sess-shop-broken';
  const sessionDir = path.join(tmpDir, 'projects', sessionId);
  writeShopFixture(sessionDir, { broken: true });
  clearProjectCheckCache();
  (globalThis as { fetch: typeof fetch }).fetch = makeDiskStub(sessionId, sessionDir);
  try {
    // Control: the HTTP shape-check alone passes this page — the page
    // is real, the assets load, the .tsx is never syntax-checked.
    const httpOnly = await checkPreviewPage(`http://127.0.0.1:3000/projects/${sessionId}/index.html`, `/projects/${sessionId}/index.html`, true);
    assert.equal(httpOnly.ok, true, `HTTP check alone must pass the broken shop page (else the gate proves nothing): ${JSON.stringify(httpOnly)}`);
    const res = await runPreview(sessionId);
    assert.equal(res.ok, false, `preview must FAIL on the shop TS errors: ${JSON.stringify(res)}`);
    const text = JSON.stringify(res.jsSyntaxErrors);
    assert.ok(text.includes('ShopContext'), `errors must name the shop context file: ${text}`);
    assert.ok(text.includes('TS2339') || text.includes('TS2322'), `errors must carry the TS codes for the missing fields / {} products: ${text}`);
    assert.ok(/promoCode|cartDiscount/.test(text), `errors must name the missing context fields: ${text}`);
  } finally {
    globalThis.fetch = realFetch;
  }
});
await check('clean shop TS passes verify_live_preview', async () => {
  const sessionId = 'sess-shop-clean';
  const sessionDir = path.join(tmpDir, 'projects', sessionId);
  writeShopFixture(sessionDir, { broken: false });
  clearProjectCheckCache();
  (globalThis as { fetch: typeof fetch }).fetch = makeDiskStub(sessionId, sessionDir);
  try {
    const res = await runPreview(sessionId);
    assert.equal(res.ok, true, `clean shop must pass: ${JSON.stringify(res)}`);
    assert.deepEqual(res.jsSyntaxErrors, [], `clean shop must have no type errors: ${JSON.stringify(res.jsSyntaxErrors)}`);
  } finally {
    globalThis.fetch = realFetch;
  }
});
await check('.tsx type error in an unreferenced file still fails the preview', async () => {
  const sessionId = 'sess-shop-unref';
  const sessionDir = path.join(tmpDir, 'projects', sessionId);
  writeShopFixture(sessionDir, { broken: false, extraBrokenFile: true });
  clearProjectCheckCache();
  (globalThis as { fetch: typeof fetch }).fetch = makeDiskStub(sessionId, sessionDir);
  try {
    const res = await runPreview(sessionId);
    assert.equal(res.ok, false, `unreferenced broken .tsx must fail: ${JSON.stringify(res)}`);
    assert.ok(JSON.stringify(res.jsSyntaxErrors).includes('broken-unused.tsx'), `errors must name the unreferenced file: ${JSON.stringify(res.jsSyntaxErrors)}`);
  } finally {
    globalThis.fetch = realFetch;
  }
});
await check('gate helper: does not run without .tsx/.ts sources', async () => {
  const sessionId = 'sess-shop-plain';
  const sessionDir = path.join(tmpDir, 'projects', sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'index.html'), goodPage(''), 'utf-8');
  const dir = resolvePreviewSessionDir(`/projects/${sessionId}/index.html`, { sessionId });
  assert.ok(dir !== null, 'session dir must resolve');
  const gate = await gatePreviewOnTypeCheck(dir);
  assert.equal(gate.ran, false, 'no TS sources means the gate does not run');
  assert.deepEqual(gate.typeErrors, []);
});
await check('gate helper: resolves the session dir from target or session id', () => {
  const fromTarget = resolvePreviewSessionDir('http://127.0.0.1:3000/projects/abc-123/index.html', { sessionId: 'other' });
  assert.equal(fromTarget?.rel, 'projects/abc-123');
  const fromCtx = resolvePreviewSessionDir('/projects/index.html', { sessionId: 'my-session' });
  assert.equal(fromCtx?.rel, 'projects/my-session');
  assert.equal(resolvePreviewSessionDir('/projects/index.html'), null, 'no session anywhere means no dir');
});

// ------------------------------------------------------- stale build
console.log('F5 secondary — stale dist fails the preview:');
await check('source newer than dist/index.html fails; fresh dist passes', async () => {
  const sessionId = 'sess-shop-stale';
  const sessionDir = path.join(tmpDir, 'projects', sessionId);
  writeShopFixture(sessionDir, { broken: false });
  clearProjectCheckCache();
  const distDir = path.join(sessionDir, 'dist');
  fs.mkdirSync(distDir, { recursive: true });
  fs.writeFileSync(path.join(distDir, 'index.html'), goodPage(''), 'utf-8');
  // Pin mtimes so the comparison is deterministic: sources at T,
  // dist 60 s older → stale; then dist 60 s newer → fresh.
  const now = new Date();
  const older = new Date(now.getTime() - 60_000);
  const newer = new Date(now.getTime() + 60_000);
  const sourceFiles = ['src/main.tsx', 'src/App.tsx', 'src/context/ShopContext.tsx', 'src/components/ProductList.tsx', 'src/components/CartSummary.tsx'];
  for (const f of sourceFiles) fs.utimesSync(path.join(sessionDir, f), now, now);
  fs.utimesSync(path.join(distDir, 'index.html'), older, older);
  (globalThis as { fetch: typeof fetch }).fetch = makeDiskStub(sessionId, sessionDir);
  try {
    const stale = await runPreview(sessionId);
    assert.equal(stale.ok, false, `stale dist must fail: ${JSON.stringify(stale)}`);
    assert.ok(JSON.stringify(stale.jsSyntaxErrors).includes('Stale build'), `stale failure must say so: ${JSON.stringify(stale.jsSyntaxErrors)}`);
    fs.utimesSync(path.join(distDir, 'index.html'), newer, newer);
    const fresh = await runPreview(sessionId);
    assert.equal(fresh.ok, true, `fresh dist must pass: ${JSON.stringify(fresh)}`);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ------------------------------------------------------- no regression
console.log('F5 — plain HTML sessions unchanged:');
await check('good plain page still passes; broken .js still fails', async () => {
  const sessionId = 'sess-shop-plain2';
  const sessionDir = path.join(tmpDir, 'projects', sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'index.html'), goodPage(''), 'utf-8');
  (globalThis as { fetch: typeof fetch }).fetch = makeDiskStub(sessionId, sessionDir);
  try {
    const good = await runPreview(sessionId);
    assert.equal(good.ok, true, `good plain page must pass: ${JSON.stringify(good)}`);
    fs.writeFileSync(path.join(sessionDir, 'app.js'), 'const x = ;', 'utf-8');
    fs.writeFileSync(path.join(sessionDir, 'index.html'), goodPage('<script src="./app.js"></script>'), 'utf-8');
    const broken = await runPreview(sessionId);
    assert.equal(broken.ok, false, 'broken classic .js must still fail the preview');
    assert.ok(JSON.stringify(broken.jsSyntaxErrors).includes('app.js'), `broken .js must be named: ${JSON.stringify(broken.jsSyntaxErrors)}`);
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
console.log('\nAll shop-preview-gate checks passed.');
