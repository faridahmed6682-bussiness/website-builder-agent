// Slice E — regression test 1 (DIAGNOSIS-turn-timeout-bg-jobs-2026-12-10 §8.2).
//
// EXACT-LOG-INPUT REPRODUCTION of live turn session_959bc57c (2026-12-10
// 11:00–11:06 +06, NexusGadget & Style shop build): 4 parallel coders
// finishing at ~11:05:26–11:06:36 (303–374 s each, 377.1 s orchestration,
// 19/19 files written) and then compile_applet dying with the generic
// client text "Turn ended or timed out before this step completed" —
// no compile verdict was ever produced.
//
// What this file asserts (through the exact hook point §8.2.1 names —
// executeToolWithLiveEvents' omo_coordinate branch, after
// tryRunParallelBuild + ensureScaffold return):
//   (1b) the slow-coder phase itself completes and writes all 19 files;
//   (1c) a REAL compile verdict is recorded after the coders finish
//        (getLastCompileVerdict — the §8-named recording), timed AFTER
//        the last coder finished, never before/during;
//   (1d) the compile step carries REAL failure output (TS2322 naming
//        src/App.tsx) — never the generic "Turn ended or timed out" text;
//   (1e) the same shape with clean files records a REAL pass verdict.
//
// Wall-clock is scaled 1000:1 (coder latencies 303/347/374/320 ms stand
// in for the live 303–374 s) — the behaviour under test is ordering +
// verdict, not the absolute duration; waiting 6 real minutes per drive
// would make the suite unusable. The live timeline is recorded in the
// timeline assertions below (coder start/finish, verdict timestamp).
//
// ASSUMPTIONS for the integration step (slices A–D land in parallel):
//   A1. Slice D implements §8.2.1 by invoking the compile checker
//       server-side directly after the parallel build returns, and calls
//       the existing recordCompileVerdict(sessionId, verdict) from
//       server/agent/geminiService.ts (already exported on base).
//   A2. Slice D surfaces that deterministic verify as an action step
//       (kind 'build', label 'Built project', the compile_applet step
//       shape) emitted through sendEvent with the checker's real output.
//       If slice D records the verdict without emitting a step, adapt
//       check 1d to wherever the verdict surfaces — checks 1c/1e still
//       guard the core behaviour.
//   A3. The fix does NOT change the coder/planner path: the mocked
//       planner + coder fetches below exercise the base code paths.
//
// On base 518c1cf this file FAILS (1c/1d/1e): no deterministic compile
// runs after the coders — the model is only *told* to call
// compile_applet, so with a model that never calls it no verdict is
// ever recorded.
//
// Run: npx tsx server/agent/__tests__/test-bg-slow-coders-compile-verdict.ts
// No live services, no network: all LLM calls are mocked fetch; all
// file work is inside a temp cwd.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// --- Live-log fixture -----------------------------------------------------
// Live turn: session_959bc57c, NexusGadget & Style shop, 4 Antigravity
// coders, 303–374 s each, orchestration 377.1 s, 19/19 files, compile
// attempted 11:06:39 +06 and stamped with the generic text.
const LIVE_CODER_SECONDS = [303, 347, 374, 320];
const LIVE_ORCHESTRATION_SECONDS = 377.1;
const LIVE_FILES_WRITTEN = 19;
// Wall-clock scale for the test (1000:1): coder latencies in ms.
const CODER_DELAYS_MS = LIVE_CODER_SECONDS; // 1000:1 scale: 303 s live -> 303 ms in-test

const PARTS: Array<{ title: string; files: string[] }> = [
  {
    title: 'Scaffold',
    files: ['package.json', 'vite.config.ts', 'tsconfig.json', 'index.html', 'src/main.tsx', 'src/index.css'],
  },
  { title: 'Core', files: ['src/App.tsx', 'src/types.ts', 'src/data/products.ts'] },
  {
    title: 'Components',
    files: [
      'src/components/Header.tsx',
      'src/components/Hero.tsx',
      'src/components/ProductCard.tsx',
      'src/components/ProductGrid.tsx',
      'src/components/CartDrawer.tsx',
      'src/components/Footer.tsx',
    ],
  },
  {
    title: 'Pages',
    files: ['src/context/ShopContext.tsx', 'src/pages/Shop.tsx', 'src/pages/Checkout.tsx', 'src/utils/format.ts'],
  },
];
const ALL_FILES = PARTS.flatMap((p) => p.files);

const PLANNER_TEXT = [
  'ARCHITECTURE: NexusGadget shop — React + TypeScript + Vite. App shell with ShopContext, product grid, cart drawer, shop and checkout pages.',
  'FILE OPERATIONS: Create all 19 files listed in PARTS below (scaffold, core types/data, components, pages).',
  'PARTS:',
  ...PARTS.map((p, i) => `${String(i + 1)}. ${p.title} — files: ${p.files.join(', ')}`),
].join('\n');

const FILE_CONTENTS: Record<string, string> = {
  'package.json': JSON.stringify(
    {
      name: 'nexus-gadget-shop',
      private: true,
      version: '1.0.0',
      type: 'module',
      dependencies: {
        react: '19.0.0',
        'react-dom': '19.0.0',
        vite: '6.0.0',
        '@vitejs/plugin-react': '4.0.0',
        typescript: '5.7.0',
      },
    },
    null,
    2,
  ),
  'vite.config.ts': `import { defineConfig } from 'vite';\nimport react from '@vitejs/plugin-react';\n\nexport default defineConfig({ plugins: [react()] });\n`,
  'tsconfig.json': JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2020',
        module: 'ESNext',
        moduleResolution: 'bundler',
        jsx: 'react-jsx',
        strict: true,
        skipLibCheck: true,
      },
      include: ['src'],
    },
    null,
    2,
  ),
  'index.html': `<!DOCTYPE html>\n<html lang="en">\n<head><meta charset="UTF-8" /><title>NexusGadget</title></head>\n<body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body>\n</html>\n`,
  'src/main.tsx': `import { StrictMode } from 'react';\nimport { createRoot } from 'react-dom/client';\nimport App from './App';\n\ncreateRoot(document.getElementById('root')!).render(\n  <StrictMode>\n    <App />\n  </StrictMode>,\n);\n`,
  'src/index.css': `body { margin: 0; font-family: sans-serif; }\n`,
  'src/types.ts': `export interface Product {\n  id: string;\n  name: string;\n  price: number;\n}\n`,
  'src/data/products.ts': `import type { Product } from '../types';\n\nexport const products: Product[] = [\n  { id: 'p1', name: 'Gadget One', price: 199 },\n  { id: 'p2', name: 'Gadget Two', price: 299 },\n];\n`,
  'src/context/ShopContext.tsx': `import { createContext, useContext } from 'react';\nimport type { Product } from '../types';\n\nexport interface ShopContextValue {\n  products: Product[];\n  cart: Product[];\n  addToCart: (p: Product) => void;\n}\n\nexport const ShopContext = createContext<ShopContextValue | null>(null);\n\nexport function useShop(): ShopContextValue {\n  const ctx = useContext(ShopContext);\n  if (!ctx) throw new Error('useShop must be used inside ShopProvider');\n  return ctx;\n}\n`,
  'src/components/Header.tsx': `export default function Header() {\n  return <header>NexusGadget</header>;\n}\n`,
  'src/components/Hero.tsx': `export default function Hero() {\n  return <section>Welcome to NexusGadget</section>;\n}\n`,
  'src/components/ProductCard.tsx': `import type { Product } from '../types';\n\nexport default function ProductCard({ product }: { product: Product }) {\n  return (\n    <article>\n      <h3>{product.name}</h3>\n      <p>{product.price}</p>\n    </article>\n  );\n}\n`,
  'src/components/ProductGrid.tsx': `import { useShop } from '../context/ShopContext';\nimport ProductCard from './ProductCard';\n\nexport default function ProductGrid() {\n  const { products } = useShop();\n  return (\n    <div>\n      {products.map((p) => (\n        <ProductCard key={p.id} product={p} />\n      ))}\n    </div>\n  );\n}\n`,
  'src/components/CartDrawer.tsx': `import { useShop } from '../context/ShopContext';\n\nexport default function CartDrawer() {\n  const { cart } = useShop();\n  return <aside>Cart items: {cart.length}</aside>;\n}\n`,
  'src/components/Footer.tsx': `export default function Footer() {\n  return <footer>NexusGadget Store</footer>;\n}\n`,
  'src/pages/Shop.tsx': `import ProductGrid from '../components/ProductGrid';\n\nexport default function Shop() {\n  return (\n    <main>\n      <ProductGrid />\n    </main>\n  );\n}\n`,
  'src/pages/Checkout.tsx': `import { useShop } from '../context/ShopContext';\n\nexport default function Checkout() {\n  const { cart } = useShop();\n  return <main>Checkout — {cart.length} items</main>;\n}\n`,
  'src/utils/format.ts': `export function formatPrice(n: number): string {\n  return 'Tk ' + String(n);\n}\n`,
};

const APP_FAIL = `import Header from './components/Header';\nimport Hero from './components/Hero';\nimport ProductGrid from './components/ProductGrid';\nimport CartDrawer from './components/CartDrawer';\nimport Footer from './components/Footer';\nimport { ShopContext } from './context/ShopContext';\nimport { products } from './data/products';\n\nexport default function App() {\n  const broken: number = 'oops';\n  return (\n    <ShopContext.Provider value={{ products, cart: [], addToCart: () => {} }}>\n      <Header />\n      <Hero />\n      <ProductGrid />\n      <CartDrawer />\n      <Footer />\n      <span>{broken}</span>\n    </ShopContext.Provider>\n  );\n}\n`;

const APP_CLEAN = `import Header from './components/Header';\nimport Hero from './components/Hero';\nimport ProductGrid from './components/ProductGrid';\nimport CartDrawer from './components/CartDrawer';\nimport Footer from './components/Footer';\nimport { ShopContext } from './context/ShopContext';\nimport { products } from './data/products';\n\nexport default function App() {\n  return (\n    <ShopContext.Provider value={{ products, cart: [], addToCart: () => {} }}>\n      <Header />\n      <Hero />\n      <ProductGrid />\n      <CartDrawer />\n      <Footer />\n    </ShopContext.Provider>\n  );\n}\n`;

const GENERIC_TIMEOUT_TEXT = 'Turn ended or timed out before this step completed.';

// --- Test setup -----------------------------------------------------------
const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-bg-slow-coders-'));
await fs.mkdir(path.join(tmpDir, 'projects'), { recursive: true });
await fs.mkdir(path.join(tmpDir, 'data', 'turn-checkpoints'), { recursive: true });

process.env.SERVER_AUTH_TOKEN = 'test-token';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = 'gsk_testcoder1,gsk_testcoder2,gsk_testcoder3,gsk_testcoder4';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';
process.env.NEXUS_TURN_CHECKPOINTS_DIR = path.join(tmpDir, 'data', 'turn-checkpoints');
process.chdir(tmpDir);

const { executeToolWithLiveEvents } = await import('../apiOrchestrator.ts');
const { getLastCompileVerdict, clearCompileVerdicts } = await import('../geminiService.ts');
const { parsePlanParts } = await import('../planFile.ts');
const { ownerKeyForPairing, ensureSessionAccess } = await import('../sessionOwnership.ts');
const { registerPairing } = await import('../pairingRegistry.ts');
registerPairing('pair_bg_e1');

const failures: string[] = [];
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    const msg = err instanceof Error ? err.stack || err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL: ${name}: ${msg}`);
  }
}

// --- Mocked LLM fetch: planner + 4 slow coders ---------------------------
type LlmCall = { kind: 'planner' | 'coder' | 'unexpected'; url: string; startedAt: number; endedAt: number };
const llmCalls: LlmCall[] = [];
const unexpectedCalls: Array<{ url: string; bodySnippet: string }> = [];
let activeVariant: 'fail' | 'clean' = 'fail';
let coderCallIndex = 0;

function coderFileBlocks(): string {
  const contents: Record<string, string> = { ...FILE_CONTENTS, 'src/App.tsx': activeVariant === 'fail' ? APP_FAIL : APP_CLEAN };
  return ALL_FILES.map((f) => `--- FILE: ${f} ---\n${contents[f]}--- END FILE ---`).join('\n');
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((p) => (typeof p === 'object' && p !== null && 'text' in p ? String((p as { text: unknown }).text) : '')).join('\n');
  return '';
}

const origFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
  const rawBody = typeof init?.body === 'string' ? init.body : '';
  let system = '';
  let user = '';
  try {
    const body = JSON.parse(rawBody) as Record<string, unknown>;
    if (Array.isArray(body.messages)) {
      for (const m of body.messages as Array<Record<string, unknown>>) {
        if (m.role === 'system') system += textOf(m.content);
        if (m.role === 'user') user = textOf(m.content);
      }
    } else if (Array.isArray(body.contents)) {
      user = (body.contents as Array<Record<string, unknown>>)
        .map((c) => textOf(c.parts))
        .join('\n');
      if (body.systemInstruction) system = textOf((body.systemInstruction as Record<string, unknown>).parts);
    }
  } catch {
    // Non-JSON body: not an LLM chat call.
  }
  const startedAt = Date.now();
  const finish = (kind: LlmCall['kind'], content: string, delayMs: number): Promise<Response> =>
    new Promise((resolve) => {
      setTimeout(() => {
        llmCalls.push({ kind, url, startedAt, endedAt: Date.now() });
        const payload = url.includes('generativelanguage.googleapis.com')
          ? { candidates: [{ content: { parts: [{ text: content }] } }] }
          : { choices: [{ message: { content } }] };
        resolve(new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }, delayMs);
    });
  if (user.includes('Respond in exactly three sections')) {
    return finish('planner', PLANNER_TEXT, 50);
  }
  if (system.includes('background Coder worker')) {
    const delay = CODER_DELAYS_MS[coderCallIndex % CODER_DELAYS_MS.length] ?? 300;
    coderCallIndex += 1;
    return finish('coder', coderFileBlocks(), delay);
  }
  unexpectedCalls.push({ url, bodySnippet: rawBody.slice(0, 200) });
  llmCalls.push({ kind: 'unexpected', url, startedAt, endedAt: Date.now() });
  return new Response(JSON.stringify({ error: { message: 'unexpected fetch in bg slow-coders test' } }), {
    status: 404,
    headers: { 'Content-Type': 'application/json' },
  });
}) as typeof fetch;

// --- Drive one omo_coordinate call ---------------------------------------
interface DriveResult {
  toolResult: Record<string, unknown>;
  events: Array<Record<string, unknown>>;
  coderCalls: LlmCall[];
  omoStartedAt: number;
  omoEndedAt: number;
}

async function driveOmo(sessionId: string, variant: 'fail' | 'clean'): Promise<DriveResult> {
  activeVariant = variant;
  coderCallIndex = 0;
  llmCalls.length = 0;
  unexpectedCalls.length = 0;
  clearCompileVerdicts(sessionId);
  const ownerKey = ownerKeyForPairing('pair_bg_e1');
  ensureSessionAccess(sessionId, ownerKey);
  const events: Array<Record<string, unknown>> = [];
  const sendEvent = (data: Record<string, unknown>): void => {
    events.push(data);
  };
  const omoStartedAt = Date.now();
  const toolResult = await executeToolWithLiveEvents(
    'omo_coordinate',
    { task: 'Build NexusGadget shop', context: 'Style shop build, React + TypeScript' },
    sendEvent,
    {
      sessionId,
      pairingId: 'pair_bg_e1',
      googleSub: null,
      coderEngine: 'chat',
      onAgentStep: () => {},
    },
  );
  const omoEndedAt = Date.now();
  return { toolResult, events, coderCalls: [...llmCalls.filter((c) => c.kind === 'coder')], omoStartedAt, omoEndedAt };
}

function compileSteps(events: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return events
    .filter((e) => e.type === 'action_step')
    .map((e) => e.step as Record<string, unknown>)
    .filter((s) => s && (s.kind === 'build' || String(s.label ?? '').includes('Built')));
}

// --- Checks ---------------------------------------------------------------
await check('1a. live-log-shaped plan parses into 4 parallel parts / 19 files', () => {
  const parts = parsePlanParts(PLANNER_TEXT);
  assert.strictEqual(parts.length, 4, 'plan must split into 4 parts like the live 4 coders');
  const parsedFiles = parts.flatMap((p) => p.files);
  assert.strictEqual(new Set(parsedFiles).size, parsedFiles.length, 'no file in two parts');
  // The plan normaliser drops bare scaffold names by design (the
  // scaffold guarantee covers them — see the omo branch comment), so
  // the parse yields 16 files; the 3 dropped names are exactly the
  // scaffold set, and the full 19 land on disk (check 1b).
  assert.strictEqual(parsedFiles.length, 16, 'parse must cover 16 files after the scaffold-name drop');
  const dropped = ALL_FILES.filter((f) => !parsedFiles.includes(f));
  assert.deepStrictEqual(dropped.sort(), ['package.json', 'tsconfig.json', 'vite.config.ts']);
});

const failDrive = await driveOmo('sess_bg_e_fail', 'fail');

await check('1b. slow parallel coders write all 19 files (live: 19/19)', async () => {
  assert.strictEqual(unexpectedCalls.length, 0, `unexpected LLM fetches: ${JSON.stringify(unexpectedCalls)}`);
  assert.strictEqual(failDrive.coderCalls.length, 4, 'exactly 4 coder calls (live: 4 coders)');
  const latencies = failDrive.coderCalls.map((c) => c.endedAt - c.startedAt);
  const maxLatency = Math.max(...latencies);
  assert.ok(maxLatency >= 300, `slowest coder must take >=300ms (scaled live 303–374s), got ${String(maxLatency)}ms`);
  assert.ok(
    failDrive.omoEndedAt - failDrive.omoStartedAt >= maxLatency,
    'omo call must span the whole coder phase',
  );
  const summary = failDrive.toolResult.parallelBuild as Record<string, unknown> | undefined;
  assert.ok(summary && summary.ran === true, 'parallel build must have run');
  const written = summary.writtenFiles as string[];
  // 19 plan files + src/vite-env.d.ts, which the scaffold guarantee
  // now creates from the template (R2-P2-S13-L14) when it completes
  // the dropped bare scaffold names. Exact set, no duplicates.
  const writtenRel = written.map((f) => f.replace(/^projects\/sess_bg_e_fail\//, ''));
  assert.strictEqual(written.length, LIVE_FILES_WRITTEN + 1, `must write 19 plan files + scaffold vite-env.d.ts, got ${String(written.length)}: ${JSON.stringify(written)}`);
  assert.deepStrictEqual(
    [...writtenRel].sort(),
    [...ALL_FILES, 'src/vite-env.d.ts'].sort(),
    'written set must be exactly the 19 plan files plus the scaffold template file',
  );
  for (const f of [...ALL_FILES, 'src/vite-env.d.ts']) {
    const onDisk = await fs.readFile(path.join(tmpDir, 'projects', 'sess_bg_e_fail', f), 'utf-8').catch(() => null);
    assert.ok(onDisk !== null, `file must exist on disk: ${f}`);
  }
});

await check('1c. FAIL fixture: a REAL compile verdict is recorded AFTER the coders finish', () => {
  const verdict = getLastCompileVerdict('sess_bg_e_fail');
  assert.ok(verdict !== null, 'no compile verdict was ever recorded — the turn ends with no verdict, exactly the live failure');
  assert.strictEqual(verdict.ok, false, 'verdict must be a real FAIL for the TS2322 fixture');
  assert.strictEqual(verdict.typeErrors, true, 'verdict must flag type errors');
  const lastCoderEnd = Math.max(...failDrive.coderCalls.map((c) => c.endedAt));
  assert.ok(
    verdict.atMs >= lastCoderEnd,
    `verdict at ${String(verdict.atMs)} must be recorded after the last coder finished at ${String(lastCoderEnd)} (live: compile ran at 11:06:39, after the 374s coder ended 11:06:36)`,
  );
});

await check('1d. FAIL fixture: the compile step carries REAL failure output, never the generic text', () => {
  const steps = compileSteps(failDrive.events);
  assert.ok(steps.length > 0, 'no compile (Built project) step was emitted at all');
  const failing = steps.filter((s) => s.status === 'error');
  assert.ok(failing.length > 0, 'no failing compile step — the verdict must surface as a failed build step');
  for (const s of steps) {
    assert.notStrictEqual(
      s.output,
      GENERIC_TIMEOUT_TEXT,
      'compile step must never carry the generic "Turn ended or timed out" filler',
    );
    assert.ok(
      !String(s.output ?? '').includes('Turn ended or timed out'),
      'compile step output must not contain the generic timeout text',
    );
  }
  const out = String(failing[0]?.output ?? '');
  assert.ok(out.includes('TS2322'), `failing compile output must name the real error (TS2322), got: ${out.slice(0, 300)}`);
  assert.ok(out.includes('src/App.tsx'), `failing compile output must name the real file, got: ${out.slice(0, 300)}`);
});

const cleanDrive = await driveOmo('sess_bg_e_clean', 'clean');

await check('1e. CLEAN fixture: a REAL pass verdict is recorded after the coders finish', () => {
  assert.strictEqual(unexpectedCalls.length, 0, `unexpected LLM fetches: ${JSON.stringify(unexpectedCalls)}`);
  const verdict = getLastCompileVerdict('sess_bg_e_clean');
  assert.ok(verdict !== null, 'no compile verdict was recorded for the clean project either');
  assert.strictEqual(verdict.ok, true, 'verdict must be a real PASS for the clean fixture');
  assert.strictEqual(verdict.typeErrors, false);
  const lastCoderEnd = Math.max(...cleanDrive.coderCalls.map((c) => c.endedAt));
  assert.ok(verdict.atMs >= lastCoderEnd, 'pass verdict must also be recorded after the coders finish');
  const steps = compileSteps(cleanDrive.events);
  assert.ok(steps.length > 0, 'no compile step emitted for the clean project');
  const passing = steps.filter((s) => s.status === 'done');
  assert.ok(passing.length > 0, 'no done compile step for the clean project');
  const out = String(passing[0]?.output ?? '');
  assert.ok(out.length > 0, 'passing compile step must carry real output, not an empty step');
  assert.ok(!out.includes('Turn ended or timed out'), 'passing compile output must not contain the generic text');
});

globalThis.fetch = origFetch;

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed:\n${failures.join('\n')}`);
  process.exit(1);
}
console.log('\nAll slow-coders compile-verdict checks passed!');
