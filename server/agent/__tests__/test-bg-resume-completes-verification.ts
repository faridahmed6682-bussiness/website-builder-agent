// Slice E — regression test 3 (DIAGNOSIS-turn-timeout-bg-jobs-2026-12-10 §8.2.1 + §8.1.5).
//
// PREVIOUSLY-TIMING-OUT TURN NOW COMPLETES VERIFICATION: a turn shaped
// exactly like live turn session_959bc57c — 4 parallel coders done,
// 19/19 files written, 377.1 s orchestration (turnStartedAtMs 377.1 s
// ago), verification never ran, checkpoint left 'running' — is resumed
// after an interruption, and must complete its verification step with
// a RECORDED verdict in the checkpoint. The resumed model is scripted
// to return plain text only (it never calls compile_applet), modelling
// the live turn where no compile verdict was ever produced: on base,
// verification is model-driven only, so the resumed turn ends with no
// compile step and no verdict at all.
//
// What this file asserts (two seeded resumes, fail + clean fixtures):
//   (3a) FAIL fixture (TS2322 in src/App.tsx): the resumed turn ends
//        terminal with a compile step carrying REAL failure output
//        (TS2322 naming src/App.tsx), a recorded verdict
//        { ok:false, typeErrors:true }, and an honest "still failing"
//        note in the delivered text — never the generic timeout text.
//   (3b) CLEAN fixture: the resumed turn ends terminal with a compile
//        step carrying REAL pass output and a recorded verdict
//        { ok:true, typeErrors:false } — never the generic text.
//   (3c) CLEAN fixture: the checkpoint's verificationDone flag is true
//        — the §8-named persistence of the verdict.
//
// BASE OBSERVATION (measured 2026-12-10, probe of this exact shape):
// on base 518c1cf BOTH resumes end status 'done' with
// verificationDone:false, no compile verdict and no compile step —
// and the clean one even passes the live preview ("Preview OK (HTTP
// 200, 19 assets checked)") while the persisted flag stays false.
// The final check's local verificationDone=true evidently never
// reaches the persisted record (the onSync snapshot runs before the
// final check). So check 3c ALSO fails on base, and slice D must
// ensure its verdict recording actually persists — if slice D records
// the verdict only in-memory (recordCompileVerdict) plus a step, 3a/3b
// still guard the behaviour and 3c names the persistence gap.
//
// ASSUMPTIONS for the integration step (slices A–D land in parallel):
//   A1. Slice D implements §8.2.1/§8.1.5 by re-driving verification
//       deterministically on the resume path (not by asking the model
//       to re-derive the compile step) and calls the existing
//       recordCompileVerdict(sessionId, verdict) from
//       server/agent/geminiService.ts.
//   A2. Slice D surfaces the deterministic verify as an action step
//       (kind 'build', label 'Built project') with the checker's real
//       output, persisted in the checkpoint's actionSteps. If slice D
//       records the verdict without emitting a step, adapt 3a/3b to
//       wherever the verdict surfaces — the verdict assertions still
//       guard the core behaviour.
//   A3. For the FAIL fixture, verificationDone stays false by design
//       (a failed verification is not "done") — 3c is asserted only
//       for the CLEAN fixture.
//
// On base 518c1cf this file FAILS (3a/3b/3c): no compile step, no
// verdict, verificationDone false for both fixtures.
//
// Run: npx tsx server/agent/__tests__/test-bg-resume-completes-verification.ts
// No live services, no network: the model is mocked fetch (plain-text
// rounds only); all file work is inside a temp cwd.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// --- Live-log fixture -----------------------------------------------------
// Live turn session_959bc57c: 4 coders, 303–374 s each, orchestration
// 377.1 s, 19/19 files, compile attempted 11:06:39 +06, generic text.
const LIVE_ORCHESTRATION_MS = 377_100;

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

const ALL_FILES = [...Object.keys(FILE_CONTENTS), 'src/App.tsx'];
const GENERIC_TIMEOUT_TEXT = 'Turn ended or timed out before this step completed.';

// --- Test setup -----------------------------------------------------------
const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-bg-resume-verify-'));
await fs.mkdir(path.join(tmpDir, 'projects'), { recursive: true });
await fs.mkdir(path.join(tmpDir, 'data', 'turn-checkpoints'), { recursive: true });

process.env.SERVER_AUTH_TOKEN = 'test-token';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = 'gsk_bootresumekey1234567890';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';
process.env.NEXUS_TURN_CHECKPOINTS_DIR = path.join(tmpDir, 'data', 'turn-checkpoints');
process.chdir(tmpDir);

const { saveTurnCheckpoint, getTurnRecordForSession } = await import('../turnState.ts');
const { resumeInterruptedChatTurns } = await import('../apiOrchestrator.ts');
const { ownerKeyForPairing, ensureSessionAccess } = await import('../sessionOwnership.ts');
const { registerPairing } = await import('../pairingRegistry.ts');
registerPairing('pair_bg_e3');
const { getLastCompileVerdict } = await import('../geminiService.ts');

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

function sseTextRound(text: string): string {
  return [
    `data: {"choices":[{"delta":{"content":${JSON.stringify(text)}}}]}`,
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":200,"completion_tokens":10}}',
    'data: [DONE]',
    '',
  ].join('\n');
}

// --- Seed live-shaped interrupted checkpoints -----------------------------
async function seedInterruptedCheckpoint(sessionId: string, appSrc: string): Promise<void> {
  // INTEGRATION FIX (2026-12-10): claim the session BEFORE writing
  // its project files. claimSession refuses to claim a session that
  // already has stored data (it reads as legacy-owned), so claiming
  // after the files exist leaves the session legacy-owned and the
  // resuming pairing ('pair_bg_e3', standing in for the owner's
  // browser) is refused by ownedSessionProjectDir — the deterministic
  // compile check then fails with "Access denied" instead of the real
  // verdict. The live session was claimed by the owner's browser at
  // creation, before any file existed; the seed must model that order.
  // (Assertions untouched — only the fixture setup order changed.)
  const ownerKey = ownerKeyForPairing('pair_bg_e3');
  ensureSessionAccess(sessionId, ownerKey);
  const projDir = path.join(tmpDir, 'projects', sessionId);
  for (const [rel, content] of Object.entries(FILE_CONTENTS)) {
    const p = path.join(projDir, rel);
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, content, 'utf-8');
  }
  await fs.writeFile(path.join(projDir, 'src/App.tsx'), appSrc, 'utf-8');
  const now = Date.now();
  const files = ALL_FILES.map((f) => `projects/${sessionId}/${f}`);
  await saveTurnCheckpoint({
    turnId: `turn_live_${sessionId}`,
    sessionId,
    ownerKey,
    mode: 'coding',
    prompt: 'Build NexusGadget shop',
    status: 'running',
    startedAt: now - LIVE_ORCHESTRATION_MS,
    updatedAt: now - 2000,
    actionSteps: [
      { id: 's_omo', kind: 'agent', label: 'Orchestrated OmO Multi-Agent coordination', status: 'done', timestamp: now - 377_000 },
      { id: 's_write', kind: 'edit', label: 'Wrote file', details: 'src/App.tsx', status: 'done', timestamp: now - 5000 },
    ],
    activityLogs: ['4 parallel coders finished — 19 files written.'],
    actionLog: 'Verifying the build...',
    modifiedFiles: files,
    committedText: 'Started building NexusGadget shop — coders finished 19 files, verification pending.',
    teamStatuses: [],
    pendingQuestion: null,
    failedApis: [],
    doneFiles: files,
    pendingFiles: [],
    failedFiles: [],
    checkpoint: {
      roundsCompleted: 1,
      mutatedFiles: files,
      didMutateFiles: true,
      calledAnyTool: true,
      planCompleted: false,
      skillsRead: [],
      repairRounds: 0,
      repairOutputTokens: 0,
      turnStartedAtMs: now - LIVE_ORCHESTRATION_MS,
      verificationDone: false,
      continuationNudges: 0,
      reviewed: false,
    },
  });
}

await seedInterruptedCheckpoint('sess_bg_resume_fail', APP_FAIL);
await seedInterruptedCheckpoint('sess_bg_resume_clean', APP_CLEAN);

// --- Mocked model: plain text only, never calls compile_applet -----------
// (Models the live turn: the model was only *told* to verify, and no
// compile verdict was ever produced.) Preview fetches are served from
// disk; anything else is unexpected.
const unexpectedFetches: string[] = [];
const origFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, _init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
  if (url.includes('/v1/chat/completions')) {
    return new Response(sseTextRound('Resumed after restart and completed verification.'), {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  }
  const projMatch = url.match(/\/projects\/([A-Za-z0-9_-]+)\/(.+)$/);
  if (projMatch) {
    const file = await fs.readFile(path.join(tmpDir, 'projects', projMatch[1], projMatch[2]), 'utf-8').catch(() => null);
    if (file !== null) {
      return new Response(file, { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
  }
  unexpectedFetches.push(url);
  return new Response(JSON.stringify({ error: { message: 'unexpected fetch in bg resume test' } }), {
    status: 404,
    headers: { 'Content-Type': 'application/json' },
  });
}) as typeof fetch;

// --- Resume both interrupted turns ----------------------------------------
const resumedCount = await resumeInterruptedChatTurns();

async function waitSettled(sessionId: string): Promise<Awaited<ReturnType<typeof getTurnRecordForSession>>> {
  const ownerKey = ownerKeyForPairing('pair_bg_e3');
  const deadline = Date.now() + 120_000;
  let rec = await getTurnRecordForSession(sessionId, ownerKey);
  while (rec?.status === 'running' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    rec = await getTurnRecordForSession(sessionId, ownerKey);
  }
  return rec;
}

const failRec = await waitSettled('sess_bg_resume_fail');
const cleanRec = await waitSettled('sess_bg_resume_clean');

function compileSteps(rec: Awaited<ReturnType<typeof getTurnRecordForSession>>): Array<Record<string, unknown>> {
  return (rec?.actionSteps ?? [])
    .map((s) => s as unknown as Record<string, unknown>)
    .filter((s) => s.kind === 'build' || String(s.label ?? '').includes('Built'));
}

function assertNoGenericText(rec: Awaited<ReturnType<typeof getTurnRecordForSession>>, label: string): void {
  for (const s of rec?.actionSteps ?? []) {
    const out = String((s as unknown as Record<string, unknown>).output ?? '');
    assert.ok(
      !out.includes('Turn ended or timed out'),
      `${label}: step "${String(s.label)}" carries the generic timeout text`,
    );
  }
  assert.ok(
    !(rec?.committedText ?? '').includes(GENERIC_TIMEOUT_TEXT),
    `${label}: committed text carries the generic timeout text`,
  );
}

// --- Checks ---------------------------------------------------------------
await check('3a. FAIL fixture: resumed turn completes verification with a REAL fail verdict in the checkpoint', () => {
  assert.strictEqual(resumedCount, 2, 'both live-shaped interrupted checkpoints must be resumed');
  assert.ok(failRec, 'fail checkpoint must still exist after resume');
  assert.notStrictEqual(failRec.status, 'running', 'resumed fail turn must reach a terminal status');
  assert.strictEqual(failRec.status, 'done', 'resumed fail turn must finish (honestly, with the failure noted)');

  const steps = compileSteps(failRec);
  assert.ok(steps.length > 0, 'no compile (Built project) step in the checkpoint — verification never ran to a verdict');
  const failing = steps.filter((s) => s.status === 'error');
  assert.ok(failing.length > 0, 'no failing compile step — the real failure must surface as a failed build step');
  const out = String(failing[0]?.output ?? '');
  assert.ok(out.length > 0, 'failing compile step must carry real output, not an empty step');
  assert.ok(out.includes('TS2322'), `failing compile output must name the real error (TS2322), got: ${out.slice(0, 300)}`);
  assert.ok(out.includes('src/App.tsx'), `failing compile output must name the real file, got: ${out.slice(0, 300)}`);

  const verdict = getLastCompileVerdict('sess_bg_resume_fail');
  assert.ok(verdict !== null, 'no compile verdict was recorded for the resumed fail turn');
  assert.strictEqual(verdict.ok, false, 'verdict must be a real FAIL for the TS2322 fixture');
  assert.strictEqual(verdict.typeErrors, true, 'verdict must flag type errors');

  // Honest delivery: the failure is named in the delivered text.
  assert.ok(
    (failRec.committedText ?? '').includes('still failing') || (failRec.committedText ?? '').includes('TS2322'),
    'resumed fail turn must report the verification failure honestly in the delivered text',
  );
  assertNoGenericText(failRec, 'fail');
});

await check('3b. CLEAN fixture: resumed turn completes verification with a REAL pass verdict in the checkpoint', () => {
  assert.ok(cleanRec, 'clean checkpoint must still exist after resume');
  assert.notStrictEqual(cleanRec.status, 'running', 'resumed clean turn must reach a terminal status');
  assert.strictEqual(cleanRec.status, 'done');

  const steps = compileSteps(cleanRec);
  assert.ok(steps.length > 0, 'no compile (Built project) step in the checkpoint — verification never ran to a verdict');
  const passing = steps.filter((s) => s.status === 'done');
  assert.ok(passing.length > 0, 'no done compile step for the clean project');
  const out = String(passing[0]?.output ?? '');
  assert.ok(out.length > 0, 'passing compile step must carry real output, not an empty step');
  assert.ok(
    out.includes('Build succeeded'),
    `passing compile output must say the build succeeded, got: ${out.slice(0, 300)}`,
  );

  const verdict = getLastCompileVerdict('sess_bg_resume_clean');
  assert.ok(verdict !== null, 'no compile verdict was recorded for the resumed clean turn');
  assert.strictEqual(verdict.ok, true, 'verdict must be a real PASS for the clean fixture');
  assert.strictEqual(verdict.typeErrors, false);
  assertNoGenericText(cleanRec, 'clean');
});

await check('3c. CLEAN fixture: the checkpoint records verificationDone=true', () => {
  assert.ok(cleanRec, 'clean checkpoint must still exist after resume');
  assert.strictEqual(
    cleanRec.checkpoint?.verificationDone,
    true,
    'checkpoint.verificationDone must be true after a passing verification — on base it stays false even when the preview passes (final-check flag never synced), so a re-attach/resume cannot tell verification ran',
  );
});

await check('3d. no unexpected fetches during the resumes', () => {
  assert.strictEqual(unexpectedFetches.length, 0, `unexpected fetches during resume: ${JSON.stringify(unexpectedFetches)}`);
});

globalThis.fetch = origFetch;

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed:\n${failures.join('\n')}`);
  process.exit(1);
}
console.log('\nAll resume-completes-verification checks passed!');
