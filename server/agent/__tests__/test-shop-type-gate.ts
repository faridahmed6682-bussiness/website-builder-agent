// F4 shop post-merge type gate (2026-12-06): automatic deterministic
// type gate right after code generation, before preview.
//
// Covers (live shop session session_f9d47627: 25 TS errors — `products`
// typed `{}`, `promoCode` / `cartDiscount` consumed by CartDrawer.tsx
// but missing from ShopContextValue — yet preview reported OK):
//   A. runPostMergeTypeGate fires on a fixture whose ShopContextValue
//      lacks a field the consumer reads (TS2339), naming the field.
//   B. The same fixture with the fields added passes the gate.
//   C. A malformed tsconfig.json is a gate FAILURE (never a silent
//      fallback to non-strict defaults).
//   D. Hook point: verifyBuiltSite returns the type-gate failure BEFORE
//      verify_live_preview runs — the brief names the type error and
//      contains no preview/fetch failure, proving preview never ran.
//   E. A session with no code files at all passes (plain-HTML sites
//      are not blocked by the gate).
//   F. (F4 audit fix 2) A plain-JS session whose .js file imports a bare
//      package provided via CDN/importmap (not in package.json) AND has
//      a dangling relative import passes the gate — the gate is scoped
//      to .ts/.tsx sessions. Non-vacuity: the same fixture DOES produce
//      issues from checkProjectImportsAndTypes directly, so it would
//      have failed the gate before the fix.
//   G. (F4 audit fix 2) A plain-JS session with a malformed tsconfig.json
//      still passes — the skip covers the tsconfig check too, since
//      nothing reads tsconfig.json when there are no .ts/.tsx files.
//
// Repo style: standalone `npx tsx server/agent/__tests__/test-shop-type-gate.ts`,
// node:assert, temp cwd, env before import. Run from the repo root.
// No live services, no real npm: fixtures are tiny session dirs; the
// gate uses the dependency-free in-process checker, so nothing here
// touches the network. TMPDIR under home — never /tmp.
import assert from 'node:assert';
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Env is read at call time by some imported modules — set inert test values
// before the imports (same pattern as test-fresh-session-isolation.ts).
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = 'test-token';
process.env.RENDER_API_KEY = 'test-token';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;

// Temp cwd under home (TMPDIR under home — never /tmp).
const tmpBase = process.env.TMPDIR && path.isAbsolute(process.env.TMPDIR) ? process.env.TMPDIR : os.homedir();
const tmp = await fsp.mkdtemp(path.join(tmpBase, 'shop-type-gate-'));
await fsp.mkdir(path.join(tmp, 'projects'), { recursive: true });
process.chdir(tmp);

const { runPostMergeTypeGate, typeGateResultFromCheck } = await import('../typeGate.ts');
const { verifyBuiltSite } = await import('../apiOrchestrator.ts');
const { checkProjectImportsAndTypes, clearProjectCheckCache } = await import('../projectTypeCheck.ts');

const failures: string[] = [];
let total = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  total++;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (e) {
    failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    console.log(`  FAIL: ${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
function summary(): void {
  if (failures.length) {
    console.error(`\nFAIL (${String(failures.length)}/${String(total)}):\n${failures.join('\n')}`);
    process.exit(1);
  }
  console.log(`\nPASS: ${String(total)} checks`);
}

const PKG_JSON = JSON.stringify(
  {
    name: 'shop-fixture',
    private: true,
    type: 'module',
    dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' },
  },
  null,
  2,
);

// Scaffold-shaped tsconfig (strict:true, like ensureScaffold's template).
const TSCONFIG_JSON = JSON.stringify(
  {
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'bundler',
      jsx: 'react-jsx',
      strict: true,
      esModuleInterop: true,
      skipLibCheck: true,
      noEmit: true,
      isolatedModules: true,
    },
    include: ['src'],
  },
  null,
  2,
);

// Live-failure shape: ShopContextValue declares products + addToCart
// only; the consumer reads promoCode + cartDiscount too.
const SHOP_CONTEXT_BROKEN = `import { createContext, useContext, type ReactNode } from 'react';

export interface ShopContextValue {
  products: { id: string; name: string; price: number }[];
  addToCart: (id: string) => void;
}

const ShopContext = createContext<ShopContextValue | null>(null);

export function ShopProvider({ children }: { children: ReactNode }) {
  const value: ShopContextValue = { products: [], addToCart: () => {} };
  return <ShopContext.Provider value={value}>{children}</ShopContext.Provider>;
}

export function useShop(): ShopContextValue {
  const ctx = useContext(ShopContext);
  if (!ctx) throw new Error('useShop must be used within ShopProvider');
  return ctx;
}
`;

const SHOP_CONTEXT_FIXED = SHOP_CONTEXT_BROKEN.replace(
  `export interface ShopContextValue {
  products: { id: string; name: string; price: number }[];
  addToCart: (id: string) => void;
}`,
  `export interface ShopContextValue {
  products: { id: string; name: string; price: number }[];
  addToCart: (id: string) => void;
  promoCode: string;
  cartDiscount: number;
}`,
).replace(
  'const value: ShopContextValue = { products: [], addToCart: () => {} };',
  "const value: ShopContextValue = { products: [], addToCart: () => {}, promoCode: '', cartDiscount: 0 };",
);

const CART_DRAWER = `import { useShop } from '../context/ShopContext';

export function CartDrawer() {
  const { promoCode, cartDiscount } = useShop();
  return <div>{promoCode} {cartDiscount}</div>;
}
`;

const MAIN_TSX = `import { ShopProvider } from './context/ShopContext';
import { CartDrawer } from './components/CartDrawer';

export function App() {
  return (
    <ShopProvider>
      <CartDrawer />
    </ShopProvider>
  );
}
`;

async function writeShopFixture(sessionId: string, contextSrc: string): Promise<string> {
  const dir = path.join(tmp, 'projects', sessionId);
  await fsp.mkdir(path.join(dir, 'src', 'context'), { recursive: true });
  await fsp.mkdir(path.join(dir, 'src', 'components'), { recursive: true });
  await fsp.writeFile(path.join(dir, 'package.json'), PKG_JSON);
  await fsp.writeFile(path.join(dir, 'tsconfig.json'), TSCONFIG_JSON);
  await fsp.writeFile(path.join(dir, 'src', 'context', 'ShopContext.tsx'), contextSrc);
  await fsp.writeFile(path.join(dir, 'src', 'components', 'CartDrawer.tsx'), CART_DRAWER);
  await fsp.writeFile(path.join(dir, 'src', 'main.tsx'), MAIN_TSX);
  return dir;
}

// ---------------------------------------------------------------- (A)
const brokenDir = await writeShopFixture('sess-type-gate-broken', SHOP_CONTEXT_BROKEN);
await check('gate fires on ShopContextValue missing a consumed field', async () => {
  clearProjectCheckCache();
  const res = await runPostMergeTypeGate(brokenDir);
  assert.equal(res.ok, false, 'broken fixture must fail the gate');
  assert.ok(res.filesChecked >= 3, `expected >=3 files checked, got ${String(res.filesChecked)}`);
  assert.ok(res.brief.includes('promoCode'), `brief must name the missing field promoCode: ${res.brief}`);
  assert.ok(res.brief.includes('Type gate failed'), `brief must carry the gate marker: ${res.brief}`);
  assert.ok(
    res.issues.some((i) => i.code === 'TS2339' && i.message.includes('promoCode')),
    `expected a TS2339 issue naming promoCode, got: ${JSON.stringify(res.issues)}`,
  );
});

// ---------------------------------------------------------------- (B)
const fixedDir = await writeShopFixture('sess-type-gate-fixed', SHOP_CONTEXT_FIXED);
await check('gate passes on consistent types', async () => {
  clearProjectCheckCache();
  const res = await runPostMergeTypeGate(fixedDir);
  assert.equal(res.ok, true, `fixed fixture must pass the gate: ${res.brief}`);
  assert.ok(res.filesChecked >= 3, `expected >=3 files checked, got ${String(res.filesChecked)}`);
  assert.deepEqual(res.issues, []);
});

// ---------------------------------------------------------------- (C)
await check('malformed tsconfig.json is a gate failure', async () => {
  clearProjectCheckCache();
  await fsp.writeFile(path.join(fixedDir, 'tsconfig.json'), '{ "compilerOptions": { "strict": true, ');
  const res = await runPostMergeTypeGate(fixedDir);
  assert.equal(res.ok, false, 'malformed tsconfig must fail the gate');
  assert.ok(res.tsconfigError, 'tsconfigError must be set');
  assert.ok(res.brief.includes('tsconfig.json'), `brief must name tsconfig.json: ${res.brief}`);
  assert.ok(!res.brief.includes('promoCode'), 'tsconfig failure must not be confused with a type error');
});

// ---------------------------------------------------------------- (D)
await check('verifyBuiltSite fails at the type gate BEFORE preview', async () => {
  clearProjectCheckCache();
  const sessionId = 'sess-type-gate-hook';
  await writeShopFixture(sessionId, SHOP_CONTEXT_BROKEN);
  const verification = await verifyBuiltSite(
    `/projects/${sessionId}/index.html`,
    () => {},
    { sessionId },
  );
  assert.equal(verification.ok, false, 'verifyBuiltSite must fail on the broken fixture');
  assert.equal(verification.deterministicFailure, true, 'type-gate failure is deterministic (a repair round may be spent on it)');
  assert.ok(verification.brief.includes('Type gate failed'), `brief must be the type-gate brief: ${verification.brief}`);
  assert.ok(verification.brief.includes('promoCode'), `brief must name promoCode: ${verification.brief}`);
  // Preview never ran: no fetch/preview failure wording in the brief.
  assert.ok(!verification.brief.toLowerCase().includes('fetch error'), `preview must not have run: ${verification.brief}`);
  assert.ok(!verification.brief.includes('Preview OK'), `preview must not have run: ${verification.brief}`);
});

// ---------------------------------------------------------------- (E)
await check('session with no code files passes the gate', async () => {
  clearProjectCheckCache();
  const dir = path.join(tmp, 'projects', 'sess-type-gate-html');
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'index.html'), '<!DOCTYPE html><html><head><title>Hi</title></head><body>Hi</body></html>');
  const res = await runPostMergeTypeGate(dir);
  assert.equal(res.ok, true, `plain-HTML session must pass the gate: ${res.brief}`);
  assert.equal(res.filesChecked, 0);
});

// ---------------------------------------------------------------- (F)
// Plain-JS session: a .js file importing a bare package provided via
// CDN/importmap (canvas-confetti, not in package.json) AND a dangling
// relative import. Before fix 2 this hard-failed the gate; now it skips.
const JS_MAIN = `import confetti from 'canvas-confetti';
import { helper } from './missing.js';
import { greet } from './util.js';

export function init() {
  confetti();
  greet(helper);
}
`;

const JS_UTIL = `export function greet(x) {
  console.log('hi', x);
}
`;

async function writeJsFixture(sessionId: string): Promise<string> {
  const dir = path.join(tmp, 'projects', sessionId);
  await fsp.mkdir(path.join(dir, 'src'), { recursive: true });
  await fsp.writeFile(path.join(dir, 'package.json'), PKG_JSON);
  await fsp.writeFile(path.join(dir, 'index.html'), '<!DOCTYPE html><html><head><title>JS shop</title></head><body><script type="module" src="/src/main.js"></script></body></html>');
  await fsp.writeFile(path.join(dir, 'src', 'main.js'), JS_MAIN);
  await fsp.writeFile(path.join(dir, 'src', 'util.js'), JS_UTIL);
  return dir;
}

const jsDir = await writeJsFixture('sess-type-gate-js-imports');
await check('plain-JS session with CDN bare import + dangling import passes the gate', async () => {
  clearProjectCheckCache();
  // Non-vacuity: the checker itself DOES flag this fixture — the
  // unlisted-dependency (canvas-confetti) and the missing relative
  // import (./missing.js) — so the gate would have failed it pre-fix.
  const direct = await checkProjectImportsAndTypes(jsDir);
  assert.equal(direct.ok, false, 'checker must flag the JS fixture directly (else the test is vacuous)');
  assert.ok(
    direct.issues.some((i) => i.category === 'unlisted-dependency' && i.message.includes('canvas-confetti')),
    `expected an unlisted-dependency issue for canvas-confetti, got: ${JSON.stringify(direct.issues)}`,
  );
  assert.ok(
    direct.issues.some((i) => i.category === 'missing-import' && i.message.includes('./missing.js')),
    `expected a missing-import issue for ./missing.js, got: ${JSON.stringify(direct.issues)}`,
  );
  clearProjectCheckCache();
  const res = await runPostMergeTypeGate(jsDir);
  assert.equal(res.ok, true, `plain-JS session must pass the gate: ${res.brief}`);
  assert.equal(res.filesChecked, 0, 'skipped gate checks no files');
  assert.ok(res.brief.includes('skipped'), `brief must say the gate was skipped: ${res.brief}`);
  assert.deepEqual(res.issues, []);
});

// ---------------------------------------------------------------- (G)
await check('plain-JS session with malformed tsconfig.json still passes the gate', async () => {
  clearProjectCheckCache();
  await fsp.writeFile(path.join(jsDir, 'tsconfig.json'), '{ "compilerOptions": { "strict": true, ');
  const res = await runPostMergeTypeGate(jsDir);
  assert.equal(res.ok, true, `plain-JS session must pass despite a malformed tsconfig: ${res.brief}`);
  assert.equal(res.tsconfigError, undefined, 'no tsconfig error on a skipped gate');
});

// ---------------------------------------------------------------- (H)
// R2-P1-S12-M1: 85 code files, with the broken import in the
// alphabetically-LAST file. The old 80-file cap silently skipped it
// and the gate passed as "verified"; now every file is checked.
const MANY_DIR = path.join(tmp, 'projects', 'sess-type-gate-many-files');
await fsp.mkdir(path.join(MANY_DIR, 'src'), { recursive: true });
await fsp.writeFile(path.join(MANY_DIR, 'package.json'), PKG_JSON);
await fsp.writeFile(path.join(MANY_DIR, 'tsconfig.json'), TSCONFIG_JSON);
for (let i = 0; i < 84; i++) {
  await fsp.writeFile(path.join(MANY_DIR, 'src', `f${String(i).padStart(3, '0')}.ts`), `export const v${i} = ${i};\n`);
}
await fsp.writeFile(
  path.join(MANY_DIR, 'src', 'zzz-late.ts'),
  "import { nope } from './also-missing';\nexport const z = nope;\n",
);
await check('M1: broken import in the 85th (alphabetically-late) file fails the gate', async () => {
  clearProjectCheckCache();
  const res = await runPostMergeTypeGate(MANY_DIR);
  assert.equal(res.ok, false, `85-file fixture with a late broken import must fail the gate: ${res.brief}`);
  assert.equal(res.filesChecked, 85, `all 85 code files must be checked, got ${String(res.filesChecked)}`);
  assert.ok(
    res.issues.some((issue) => issue.code === 'MISSING_IMPORT' && issue.message.includes('./also-missing')),
    `expected a MISSING_IMPORT issue for ./also-missing, got: ${JSON.stringify(res.issues)}`,
  );
});

// ---------------------------------------------------------------- (I)
// R2-P1-S12-M2: tsconfig `extends` — `paths` and `strict` living in
// the extended base must be honoured. The base carries strict:true
// and an @lib/* alias; main.ts uses the alias AND has a strict-only
// error (possibly-undefined dereference, TS18048).
const TSCONFIG_BASE_JSON = JSON.stringify(
  {
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'bundler',
      strict: true,
      esModuleInterop: true,
      skipLibCheck: true,
      noEmit: true,
      isolatedModules: true,
      baseUrl: '.',
      paths: { '@lib/*': ['src/lib/*'] },
    },
  },
  null,
  2,
);
const TSCONFIG_EXTENDS_JSON = JSON.stringify(
  {
    extends: './tsconfig.base.json',
    compilerOptions: { jsx: 'react-jsx' },
    include: ['src'],
  },
  null,
  2,
);
async function writeExtendsFixture(sessionId: string, mainSrc: string): Promise<string> {
  const dir = path.join(tmp, 'projects', sessionId);
  await fsp.mkdir(path.join(dir, 'src', 'lib'), { recursive: true });
  await fsp.writeFile(path.join(dir, 'package.json'), PKG_JSON);
  await fsp.writeFile(path.join(dir, 'tsconfig.json'), TSCONFIG_EXTENDS_JSON);
  await fsp.writeFile(path.join(dir, 'tsconfig.base.json'), TSCONFIG_BASE_JSON);
  await fsp.writeFile(path.join(dir, 'src', 'lib', 'util.ts'), 'export const u = 1;\n');
  await fsp.writeFile(path.join(dir, 'src', 'main.ts'), mainSrc);
  return dir;
}
const EXTENDS_BROKEN_MAIN = `import { u } from '@lib/util';

export function len(s: string | undefined): number {
  return s.length;
}

export const total = u + len('x');
`;
const extendsDir = await writeExtendsFixture('sess-type-gate-extends', EXTENDS_BROKEN_MAIN);
await check('M2: extends base strict:true + paths are honoured (TS18048 fires, no false alias error)', async () => {
  clearProjectCheckCache();
  const res = await runPostMergeTypeGate(extendsDir);
  assert.equal(res.ok, false, `strict-only error must fail the gate: ${res.brief}`);
  assert.ok(
    res.issues.some((issue) => issue.code === 'TS18048'),
    `expected a TS18048 issue (strict from the base), got: ${JSON.stringify(res.issues)}`,
  );
  assert.ok(
    !res.issues.some((issue) => issue.message.includes('@lib/util')),
    `the @lib/util alias must resolve via the base paths, got: ${JSON.stringify(res.issues)}`,
  );
});
const extendsCleanDir = await writeExtendsFixture(
  'sess-type-gate-extends-clean',
  "import { u } from '@lib/util';\n\nexport const total = u + 1;\n",
);
await check('M2: extends base paths resolve a clean alias import (gate passes)', async () => {
  clearProjectCheckCache();
  const res = await runPostMergeTypeGate(extendsCleanDir);
  assert.equal(res.ok, true, `clean alias import via the base paths must pass the gate: ${res.brief}`);
});

// ---------------------------------------------------------------- (J)
// R2-P1-S12-M2: a missing `extends` base fails the gate naming the base.
const MISSING_BASE_DIR = path.join(tmp, 'projects', 'sess-type-gate-extends-missing');
await fsp.mkdir(path.join(MISSING_BASE_DIR, 'src'), { recursive: true });
await fsp.writeFile(path.join(MISSING_BASE_DIR, 'package.json'), PKG_JSON);
await fsp.writeFile(
  path.join(MISSING_BASE_DIR, 'tsconfig.json'),
  JSON.stringify(
    {
      extends: './tsconfig.missing.json',
      compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true },
      include: ['src'],
    },
    null,
    2,
  ),
);
await fsp.writeFile(path.join(MISSING_BASE_DIR, 'src', 'main.ts'), 'export const x = 1;\n');
await check('M2: missing extends base is a gate failure naming the base', async () => {
  clearProjectCheckCache();
  const res = await runPostMergeTypeGate(MISSING_BASE_DIR);
  assert.equal(res.ok, false, 'missing extends base must fail the gate');
  assert.ok(res.tsconfigError, 'tsconfigError must be set');
  assert.ok(res.tsconfigError.includes('tsconfig.missing.json'), `tsconfig error must name the missing base: ${String(res.tsconfigError)}`);
});

// ---------------------------------------------------------------- (K)
// R2-P1-S12-M3: bare-package deep subpaths — an installed package's
// real subpath passes, a nonexistent one is flagged MISSING_IMPORT.
const FAKE_PKG_JSON = JSON.stringify(
  {
    name: 'm3-fixture',
    private: true,
    type: 'module',
    dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0', 'fake-pkg': '^1.0.0' },
  },
  null,
  2,
);
const M3_DIR = path.join(tmp, 'projects', 'sess-type-gate-deep-subpath');
await fsp.mkdir(path.join(M3_DIR, 'src'), { recursive: true });
await fsp.mkdir(path.join(M3_DIR, 'node_modules', 'fake-pkg'), { recursive: true });
await fsp.writeFile(path.join(M3_DIR, 'package.json'), FAKE_PKG_JSON);
await fsp.writeFile(path.join(M3_DIR, 'tsconfig.json'), TSCONFIG_JSON);
await fsp.writeFile(
  path.join(M3_DIR, 'node_modules', 'fake-pkg', 'package.json'),
  JSON.stringify({ name: 'fake-pkg', version: '1.0.0' }, null, 2),
);
await fsp.writeFile(path.join(M3_DIR, 'node_modules', 'fake-pkg', 'real.js'), 'export const real = 1;\n');
await fsp.writeFile(path.join(M3_DIR, 'node_modules', 'fake-pkg', 'real.d.ts'), 'export declare const real: number;\n');
await fsp.writeFile(path.join(M3_DIR, 'src', 'good.ts'), "import { real } from 'fake-pkg/real.js';\nexport const g = real;\n");
await fsp.writeFile(path.join(M3_DIR, 'src', 'bad.ts'), "import { nope } from 'fake-pkg/nonexistent';\nexport const b = nope;\n");
await check('M3: nonexistent deep subpath of an installed package is flagged; the real one passes', async () => {
  clearProjectCheckCache();
  const direct = await checkProjectImportsAndTypes(M3_DIR);
  assert.equal(direct.ok, false, 'fixture with a nonexistent subpath must fail the checker');
  assert.ok(
    direct.issues.some((issue) => issue.code === 'MISSING_IMPORT' && issue.message.includes('fake-pkg/nonexistent')),
    `expected a MISSING_IMPORT issue for fake-pkg/nonexistent, got: ${JSON.stringify(direct.issues)}`,
  );
  assert.ok(
    !direct.issues.some((issue) => issue.message.includes('fake-pkg/real.js')),
    `the real subpath must not be flagged, got: ${JSON.stringify(direct.issues)}`,
  );
});

// ---------------------------------------------------------------- (L)
// R2-P1-S12-M4: the gate verdict mapping is a pure function — a
// timeout (or a crash with no issues) is "no verdict", never a
// "failed with 0 issues, fix these" brief.
await check('M4: timeout maps to a no-verdict brief with timedOut set', () => {
  const res = typeGateResultFromCheck({
    ok: false,
    filesChecked: 12,
    issues: [],
    typeCheckRan: false,
    typeCheckError: 'TypeScript check timed out after 30s',
    timedOut: true,
    unlistedDependencies: [],
  });
  assert.equal(res.ok, false);
  assert.equal(res.timedOut, true, 'timeout verdict must carry timedOut');
  assert.match(res.brief, /did not complete/i, `brief must say the check did not complete: ${res.brief}`);
  assert.match(res.brief, /timed out/, `brief must name the timeout: ${res.brief}`);
  assert.ok(!res.brief.includes('fix these'), 'timeout brief must not tell the model to fix source files');
});
await check('M4: crash with no issues maps to a no-verdict brief', () => {
  const res = typeGateResultFromCheck({
    ok: false,
    filesChecked: 5,
    issues: [],
    typeCheckRan: false,
    typeCheckError: 'boom',
    unlistedDependencies: [],
  });
  assert.equal(res.ok, false);
  assert.match(res.brief, /did not complete/i, `brief must say the check did not complete: ${res.brief}`);
  assert.ok(!res.brief.includes('0 type/import issue'), 'crash-only brief must not claim "0 issues"');
});
await check('M4: real issues still map to the "failed — fix these" brief', () => {
  const res = typeGateResultFromCheck({
    ok: false,
    filesChecked: 3,
    issues: [{ file: 'src/a.ts', line: 1, code: 'TS2322', message: 'x', category: 'type-error' }],
    typeCheckRan: true,
    unlistedDependencies: [],
  });
  assert.equal(res.ok, false);
  assert.match(res.brief, /Type gate failed — 1 type\/import issue/, `brief must be the failure brief: ${res.brief}`);
});

// ---------------------------------------------------------------- (M)
// R2-P1-S12-L2: a malformed REFERENCED tsconfig fails the gate naming
// the file, instead of silently dropping its aliases.
const L2_DIR = path.join(tmp, 'projects', 'sess-type-gate-bad-ref');
await fsp.mkdir(path.join(L2_DIR, 'src'), { recursive: true });
await fsp.writeFile(path.join(L2_DIR, 'package.json'), PKG_JSON);
await fsp.writeFile(
  path.join(L2_DIR, 'tsconfig.json'),
  JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'bundler',
        jsx: 'react-jsx',
        strict: true,
        esModuleInterop: true,
        skipLibCheck: true,
        noEmit: true,
        isolatedModules: true,
      },
      include: ['src'],
      references: [{ path: './tsconfig.app.json' }],
    },
    null,
    2,
  ),
);
await fsp.writeFile(path.join(L2_DIR, 'tsconfig.app.json'), '{ "compilerOptions": { "strict": true, ');
await fsp.writeFile(path.join(L2_DIR, 'src', 'main.ts'), 'export const x = 1;\n');
await check('L2: malformed referenced tsconfig.app.json is a gate failure naming the file', async () => {
  clearProjectCheckCache();
  const res = await runPostMergeTypeGate(L2_DIR);
  assert.equal(res.ok, false, 'malformed referenced tsconfig must fail the gate');
  assert.ok(res.tsconfigError, 'tsconfigError must be set');
  assert.ok(res.tsconfigError.includes('tsconfig.app.json'), `tsconfig error must name tsconfig.app.json: ${String(res.tsconfigError)}`);
});

// ---------------------------------------------------------------- (N)
// R2-P1-S12-L4: `export *` re-exports named bindings but never a
// default — a default import of a star-only module must fail, while a
// named import through the same star must not.
const L4_DIR = path.join(tmp, 'projects', 'sess-type-gate-star-default');
await fsp.mkdir(path.join(L4_DIR, 'src'), { recursive: true });
await fsp.writeFile(path.join(L4_DIR, 'package.json'), PKG_JSON);
await fsp.writeFile(path.join(L4_DIR, 'tsconfig.json'), TSCONFIG_JSON);
await fsp.writeFile(path.join(L4_DIR, 'src', 'main.ts'), 'export const entry = 1;\n');
await fsp.writeFile(path.join(L4_DIR, 'src', 'real.js'), 'export const foo = 1;\n');
await fsp.writeFile(path.join(L4_DIR, 'src', 'star.js'), "export * from './real.js';\n");
await fsp.writeFile(
  path.join(L4_DIR, 'src', 'consumer.js'),
  "import def from './star.js';\nimport { foo } from './star.js';\n\nexport const c = [def, foo];\n",
);
await check('L4: default import of a star-only module fails; named import through the star passes', async () => {
  clearProjectCheckCache();
  const direct = await checkProjectImportsAndTypes(L4_DIR);
  assert.equal(direct.ok, false, 'default import of a star-only module must fail the checker');
  assert.ok(
    direct.issues.some((issue) => issue.code === 'MISSING_DEFAULT_EXPORT' && issue.file.endsWith('consumer.js')),
    `expected a MISSING_DEFAULT_EXPORT issue for consumer.js, got: ${JSON.stringify(direct.issues)}`,
  );
  assert.ok(
    !direct.issues.some((issue) => issue.code === 'MISSING_NAMED_EXPORT' && issue.message.includes("'foo'")),
    `the named import through the star must not be flagged, got: ${JSON.stringify(direct.issues)}`,
  );
});

// ---------------------------------------------------------------- (O)
// R2-P1-S12-L3: the walk itself respects the deadline — on a 1 ms
// budget over 4000 files the check times out with a PARTIAL walked
// count, proving the walk aborted instead of running to completion
// (pre-fix the walk finished first, so filesChecked was all 4000).
const L3_DIR = path.join(tmp, 'projects', 'sess-type-gate-walk-timeout');
await fsp.mkdir(path.join(L3_DIR, 'src'), { recursive: true });
await fsp.writeFile(path.join(L3_DIR, 'package.json'), PKG_JSON);
await fsp.writeFile(path.join(L3_DIR, 'tsconfig.json'), TSCONFIG_JSON);
for (let d = 0; d < 40; d++) {
  const sub = path.join(L3_DIR, 'src', `d${String(d).padStart(2, '0')}`);
  await fsp.mkdir(sub, { recursive: true });
  for (let i = 0; i < 100; i++) {
    await fsp.writeFile(path.join(sub, `f${String(i).padStart(3, '0')}.ts`), `export const v${d}_${i} = ${i};\n`);
  }
}
await check('L3: walk aborts on the deadline (partial filesChecked, not all 4000)', async () => {
  clearProjectCheckCache();
  const res = await checkProjectImportsAndTypes(L3_DIR, { timeoutMs: 1 });
  assert.equal(res.ok, false, 'over-budget check must not pass');
  assert.equal(res.timedOut, true, 'over-budget check must carry timedOut');
  assert.ok(res.filesChecked < 4000, `walk must abort early (partial count), got filesChecked=${String(res.filesChecked)}`);
});

// ---------------------------------------------------------------- (P)
// R2-P1-S12-L1: a same-size rewrite with an identical mtime still
// invalidates the cached verdict (content hash, not mtime/size).
const L1_DIR = path.join(tmp, 'projects', 'sess-type-gate-fingerprint-hash');
await fsp.mkdir(path.join(L1_DIR, 'src'), { recursive: true });
await fsp.writeFile(path.join(L1_DIR, 'package.json'), PKG_JSON);
await fsp.writeFile(path.join(L1_DIR, 'tsconfig.json'), TSCONFIG_JSON);
const L1_FILE = path.join(L1_DIR, 'src', 'a.ts');
const L1_FIXED_T = new Date('2026-01-01T00:00:00.000Z');
const L1_BROKEN = 'export const v: string = 421;\n';
const L1_FIXED = "export const v: string = '7';\n";
assert.equal(L1_BROKEN.length, L1_FIXED.length, 'broken/fixed variants must be the same byte length');
await fsp.writeFile(L1_FILE, L1_BROKEN);
await fsp.utimes(L1_FILE, L1_FIXED_T, L1_FIXED_T);
await check('L1: same-size rewrite with identical mtime still invalidates the cached verdict', async () => {
  clearProjectCheckCache();
  const first = await checkProjectImportsAndTypes(L1_DIR);
  assert.equal(first.ok, false, `broken fixture must fail first, got ${JSON.stringify(first)}`);
  await fsp.writeFile(L1_FILE, L1_FIXED);
  await fsp.utimes(L1_FILE, L1_FIXED_T, L1_FIXED_T);
  const second = await checkProjectImportsAndTypes(L1_DIR);
  assert.equal(second.ok, true, `same-size fix with identical mtime must re-run and pass, got ${JSON.stringify(second)}`);
});

summary();
