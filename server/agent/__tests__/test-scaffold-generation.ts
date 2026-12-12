/**
 * Tests for the scaffold guarantee (BUILD-VERIFY-FAILURES-PLAN §1 step 3
 * + §3 step 1): one shared ensure-scaffold helper, wired into the
 * post-coder path, the serial path, and both install cases.
 * Run: npx tsx server/agent/__tests__/test-scaffold-generation.ts
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const origCwd = process.cwd();
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'scaffold-generation-test-'));
fs.mkdirSync(path.join(tmpRoot, 'projects'), { recursive: true });
process.chdir(tmpRoot);

process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.FREE_LLM_API_KEY = '';
delete process.env.GEMINI_API_KEY;
delete process.env.GROQ_API_KEY;
delete process.env.OPENROUTER_API_KEY;

// A "repo root" package.json standing in for the site repo: the escape
// bug wrote installs HERE. Snapshot it before every real install and
// assert it is byte-identical afterwards.
const rootPkgPath = path.join(tmpRoot, 'package.json');
fs.writeFileSync(rootPkgPath, JSON.stringify({ name: 'test-root', private: true, version: '0.0.0', dependencies: {} }, null, 2), 'utf-8');
const rootPkgBefore = fs.readFileSync(rootPkgPath, 'utf-8');

const {
  ensureScaffold,
  ensureScaffoldForInstall,
  ensureMinimalPackageJson,
  verifyInstalledPackages,
  sessionDirFor,
  noteSerialScaffoldPlan,
  takeSerialScaffoldPlan,
  clearSerialScaffoldPlan,
} = await import('../ensureScaffold.ts');
const { executeServerTool } = await import('../geminiService.ts');

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks++;
  try {
    await fn();
    console.log(`  PASS ${name}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL ${name}: ${msg}`);
  }
}

function makeSession(sessionId: string, files: Record<string, string>): string {
  const dir = path.join(tmpRoot, 'projects', sessionId);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf-8');
  }
  return dir;
}

function readJson(abs: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(abs, 'utf-8')) as Record<string, unknown>;
}

const REACT_PLAN = 'ARCHITECTURE: React + TypeScript e-commerce app with Vite.\nPARTS:\n1. Scaffold & Core Types — files: package.json, vite.config.ts, tsconfig.json, index.html, src/main.tsx, src/index.css, src/types/index.ts';
const HTML_PLAN = 'ARCHITECTURE: Single-page landing site, plain HTML + JS, no framework.\nPARTS:\n1. Page — files: index.html, style.css, app.js';

try {
  // 1. Post-coder scaffold step: real-npm React session, no package.json.
  // Gap A: the fixture must show an npm signal — App.tsx imports
  // lucide-react (beyond react/react-dom). A react-only .tsx session is
  // a Sandpack session and gets no template bundle (covered in
  // test-sandpack-discriminator.ts).
  await check('ensureScaffold creates the full bundle for a real-npm React session with no package.json', async () => {
    const dir = makeSession('react-missing', {
      'src/App.tsx': 'import { ShoppingCart } from \'lucide-react\';\nexport default function App() { return <div><ShoppingCart />Shop</div>; }\n',
    });
    const res = await ensureScaffold({ sessionDir: dir, sessionId: 'react-missing', planText: REACT_PLAN });
    assert.equal(res.isReact, true);
    // M1: the bundle now includes index.html (Vite entry point); the
    // fixture already has src/App.tsx, so it is skipped, not created.
    assert.deepEqual([...res.created].sort(), ['index.html', 'package.json', 'src/index.css', 'src/main.tsx', 'src/vite-env.d.ts', 'tsconfig.json', 'vite.config.ts']); // + vite-env.d.ts (R2-P2-S13-L14)
    const pkg = readJson(path.join(dir, 'package.json'));
    assert.equal(pkg.name, 'react-missing');
    assert.equal(pkg.private, true);
    const deps = pkg.dependencies as Record<string, string>;
    const devDeps = pkg.devDependencies as Record<string, string>;
    assert.ok(deps.react, 'react dependency present');
    assert.ok(deps['react-dom'], 'react-dom dependency present');
    assert.ok(devDeps.vite, 'vite devDependency present');
    assert.ok(devDeps['@vitejs/plugin-react'], '@vitejs/plugin-react devDependency present');
    assert.ok(devDeps.typescript, 'typescript devDependency present');
    // P13: toolchain ranges must match the worker/repo majors, else the
    // remote-verify range gate fail-closes to a cold install every time.
    // typescript stays declared (standalone `tsc` build needs it) as the
    // same TS6 alias the repo uses.
    assert.equal(devDeps.typescript, 'npm:@typescript/typescript6@^6.0.2');
    assert.equal(devDeps.vite, '^8.3.0');
    assert.equal(devDeps['@vitejs/plugin-react'], '^6.1.1');
    // R2-P3-S30-M1: react/react-dom ship no TS declarations, so the
    // scaffold's own `tsc --noEmit` build fails standalone (outside this
    // repo's node_modules) without the React type packages.
    assert.match(devDeps['@types/react'] ?? '', /^\^19\./, '@types/react devDependency present at react-19 major');
    assert.match(devDeps['@types/react-dom'] ?? '', /^\^19\./, '@types/react-dom devDependency present at react-19 major');
    const scripts = pkg.scripts as Record<string, string>;
    assert.ok(scripts.build, 'build script present');
    assert.ok(scripts.dev, 'dev script present');
    assert.match(scripts.build, /vite build/, 'build script runs vite build');
    const tsconfig = readJson(path.join(dir, 'tsconfig.json'));
    const compilerOptions = tsconfig.compilerOptions as Record<string, unknown>;
    assert.equal(compilerOptions.jsx, 'react-jsx');
    const viteConfig = fs.readFileSync(path.join(dir, 'vite.config.ts'), 'utf-8');
    assert.match(viteConfig, /@vitejs\/plugin-react/, 'vite.config.ts wires the react plugin');
    const main = fs.readFileSync(path.join(dir, 'src', 'main.tsx'), 'utf-8');
    assert.match(main, /App/, 'src/main.tsx renders App');
    assert.match(main, /createRoot/, 'src/main.tsx uses createRoot');
    assert.ok(fs.readFileSync(path.join(dir, 'src', 'index.css'), 'utf-8').length > 0, 'src/index.css is non-empty');
  });

  // 2. React signal from disk alone (no plan text — the install path relies on this).
  // Gap A: the fixture must ALSO show an npm signal (lucide-react import)
  // — a react-only .tsx file is a Sandpack session and gets no scaffold.
  await check('ensureScaffold fires on a real-npm .tsx file on disk with no plan text', async () => {
    const dir = makeSession('react-disk-only', {
      'src/App.tsx': 'import { ShoppingCart } from \'lucide-react\';\nexport default function App() { return <div><ShoppingCart /></div>; }\n',
    });
    const res = await ensureScaffold({ sessionDir: dir, sessionId: 'react-disk-only' });
    assert.equal(res.isReact, true);
    assert.ok(res.created.includes('package.json'));
  });

  // 3. Existing files are never overwritten. (Gap A note: this session
  // still scaffolds despite a react-only App.tsx, because the
  // hand-written vite.config.ts on disk IS the npm signal.)
  await check('ensureScaffold never overwrites existing files', async () => {
    const dir = makeSession('react-partial', {
      'src/App.tsx': 'export default function App() { return <div/>; }\n',
      'src/main.tsx': '// HAND-WRITTEN main — must survive\n',
      'src/index.css': '/* HAND-WRITTEN css — must survive */\n',
      'vite.config.ts': '// HAND-WRITTEN vite config — must survive\n',
    });
    const res = await ensureScaffold({ sessionDir: dir, sessionId: 'react-partial', planText: REACT_PLAN });
    assert.equal(res.isReact, true);
    assert.ok(!res.created.includes('src/main.tsx'), 'existing main.tsx must not be recreated');
    assert.ok(!res.created.includes('src/index.css'), 'existing index.css must not be recreated');
    assert.ok(!res.created.includes('vite.config.ts'), 'existing vite.config.ts must not be recreated');
    assert.ok(res.created.includes('package.json'), 'missing package.json is still created');
    assert.ok(res.created.includes('tsconfig.json'), 'missing tsconfig.json is still created');
    assert.match(fs.readFileSync(path.join(dir, 'src', 'main.tsx'), 'utf-8'), /HAND-WRITTEN main/);
    assert.match(fs.readFileSync(path.join(dir, 'src', 'index.css'), 'utf-8'), /HAND-WRITTEN css/);
    assert.match(fs.readFileSync(path.join(dir, 'vite.config.ts'), 'utf-8'), /HAND-WRITTEN vite config/);
  });

  // 4. No-op for a plain-HTML plan.
  await check('ensureScaffold is a no-op for a plain-HTML plan', async () => {
    const dir = makeSession('plain-html', {
      'index.html': '<!doctype html><html><body>hi</body></html>\n',
      'app.js': 'console.log("hi");\n',
    });
    const res = await ensureScaffold({ sessionDir: dir, sessionId: 'plain-html', planText: HTML_PLAN });
    assert.equal(res.isReact, false);
    assert.deepEqual(res.created, []);
    assert.equal(fs.existsSync(path.join(dir, 'package.json')), false, 'a plain-HTML build must not gain a package.json');
  });

  // 5. No-op when the session already has a package.json (the gate is its absence).
  await check('ensureScaffold is a no-op for a session that already has a package.json', async () => {
    const dir = makeSession('react-has-pkg', {
      'package.json': JSON.stringify({ name: 'react-has-pkg', private: true, version: '0.0.0', dependencies: { react: '^19.0.0' } }),
      'src/App.tsx': 'export default function App() { return <div/>; }\n',
    });
    const before = fs.readFileSync(path.join(dir, 'package.json'), 'utf-8');
    const res = await ensureScaffold({ sessionDir: dir, sessionId: 'react-has-pkg', planText: REACT_PLAN });
    assert.equal(res.isReact, true);
    assert.deepEqual(res.created, []);
    assert.equal(fs.readFileSync(path.join(dir, 'package.json'), 'utf-8'), before, 'existing package.json must be untouched');
    assert.equal(fs.existsSync(path.join(dir, 'vite.config.ts')), false, 'no other scaffold file is added once package.json exists');
  });

  // 6. Install-path entry: template / minimal / exists.
  // Gap A: the template case must be a real-npm React session
  // (lucide-react import); a react-only .tsx session takes the minimal
  // path instead (covered in test-sandpack-discriminator.ts).
  await check('ensureScaffoldForInstall returns template for real-npm React, minimal otherwise, exists when present', async () => {
    const reactDir = makeSession('inst-react', {
      'src/App.tsx': 'import { ShoppingCart } from \'lucide-react\';\nexport default function App() { return <div><ShoppingCart /></div>; }\n',
    });
    assert.equal(await ensureScaffoldForInstall(reactDir, 'inst-react'), 'template');
    assert.equal(fs.existsSync(path.join(reactDir, 'vite.config.ts')), true, 'template path creates the full bundle');
    assert.equal(await ensureScaffoldForInstall(reactDir, 'inst-react'), 'exists');

    const plainDir = makeSession('inst-plain', { 'index.html': '<!doctype html><html></html>\n' });
    assert.equal(await ensureScaffoldForInstall(plainDir, 'inst-plain'), 'minimal');
    assert.deepEqual(readJson(path.join(plainDir, 'package.json')), { name: 'inst-plain', private: true, version: '0.0.0', dependencies: {} });
    assert.equal(fs.existsSync(path.join(plainDir, 'vite.config.ts')), false, 'minimal fallback adds no other scaffold file');

    assert.equal(await ensureMinimalPackageJson(plainDir, 'inst-plain'), false, 'minimal writer does not overwrite');
  });

  // 7. Post-install verifier, unit-level.
  await check('verifyInstalledPackages reports present/declared per package', async () => {
    const dir = makeSession('verify-unit', {
      'package.json': JSON.stringify({ name: 'verify-unit', dependencies: { 'is-odd': '^3.0.1' } }),
    });
    const checks = await verifyInstalledPackages(dir, ['is-odd', 'is-even']);
    const odd = checks.find((c) => c.name === 'is-odd');
    const even = checks.find((c) => c.name === 'is-even');
    assert.equal(odd?.declared, true);
    assert.equal(odd?.present, false, 'declared but not installed is not present');
    assert.equal(even?.declared, false);
    assert.equal(even?.present, false);
  });

  // 8. sessionDirFor validation.
  await check('sessionDirFor accepts safe ids and rejects unsafe ones', () => {
    assert.equal(sessionDirFor('session_abc-123'), path.join(tmpRoot, 'projects', 'session_abc-123'));
    assert.equal(sessionDirFor('..'), null);
    assert.equal(sessionDirFor('../..'), null);
    assert.equal(sessionDirFor('a/b'), null);
    assert.equal(sessionDirFor(undefined), null);
  });

  // 9. Serial-path stash round-trip.
  await check('serial scaffold plan stash notes, takes once, and clears', () => {
    noteSerialScaffoldPlan('serial-sess', REACT_PLAN);
    assert.equal(takeSerialScaffoldPlan('serial-sess'), REACT_PLAN);
    assert.equal(takeSerialScaffoldPlan('serial-sess'), null, 'take clears the stash');
    noteSerialScaffoldPlan('serial-sess', REACT_PLAN);
    clearSerialScaffoldPlan('serial-sess');
    assert.equal(takeSerialScaffoldPlan('serial-sess'), null);
    noteSerialScaffoldPlan('serial-sess', '   ');
    assert.equal(takeSerialScaffoldPlan('serial-sess'), null, 'blank plan text is not stashed');
  });

  // 10. REAL INSTALL, minimal path: a plain session with no package.json.
  // The escape bug installed into the repo root (here: tmpRoot) — the
  // fixed path must land the package in the session dir only.
  await check('install_applet_package (minimal path) lands in the session dir, not the repo root', async () => {
    makeSession('inst-minimal-live', { 'index.html': '<!doctype html><html></html>\n' });
    const res = await executeServerTool('install_applet_package', { PackageNames: ['is-odd'] }, undefined, { sessionId: 'inst-minimal-live' }) as Record<string, unknown>;
    assert.equal(res.success, true, `install must succeed, got ${JSON.stringify(res)}`);
    assert.notEqual(res.skipped, true);
    const dir = path.join(tmpRoot, 'projects', 'inst-minimal-live');
    assert.equal(fs.existsSync(path.join(dir, 'node_modules', 'is-odd', 'package.json')), true, 'is-odd must exist under the session node_modules');
    const declared = (readJson(path.join(dir, 'package.json')).dependencies ?? {}) as Record<string, string>;
    assert.ok(declared['is-odd'], 'session package.json must declare is-odd');
    assert.equal(fs.readFileSync(rootPkgPath, 'utf-8'), rootPkgBefore, 'repo-root package.json must be unchanged');
    assert.equal(fs.existsSync(path.join(tmpRoot, 'node_modules', 'is-odd')), false, 'repo-root node_modules must not gain is-odd');
  });

  // 11. REAL INSTALL, dependencies path: declared dep, no node_modules.
  await check('install_applet_dependencies lands in the session dir, not the repo root', async () => {
    makeSession('inst-deps-live', {
      'package.json': JSON.stringify({ name: 'inst-deps-live', dependencies: { 'is-odd': '^3.0.1' } }),
    });
    const res = await executeServerTool('install_applet_dependencies', { path: '.' }, undefined, { sessionId: 'inst-deps-live' }) as Record<string, unknown>;
    assert.equal(res.success, true, `install must succeed, got ${JSON.stringify(res)}`);
    assert.notEqual(res.skipped, true);
    assert.equal(fs.existsSync(path.join(tmpRoot, 'projects', 'inst-deps-live', 'node_modules', 'is-odd', 'package.json')), true);
    assert.equal(fs.readFileSync(rootPkgPath, 'utf-8'), rootPkgBefore, 'repo-root package.json must be unchanged');
    assert.equal(fs.existsSync(path.join(tmpRoot, 'node_modules', 'is-odd')), false, 'repo-root node_modules must not gain is-odd');
  });

  // 12. REAL INSTALL, template path: real-npm React session with no
  // package.json — the template is generated first, then the install
  // lands in the session. (Gap A: App.tsx imports lucide-react, the npm
  // signal; a react-only session takes the minimal path instead.)
  await check('install_applet_package (template path) generates the scaffold and lands in the session dir', async () => {
    makeSession('inst-template-live', {
      'src/App.tsx': 'import { ShoppingCart } from \'lucide-react\';\nexport default function App() { return <div><ShoppingCart /></div>; }\n',
    });
    const res = await executeServerTool('install_applet_package', { PackageNames: ['is-odd'] }, undefined, { sessionId: 'inst-template-live' }) as Record<string, unknown>;
    assert.equal(res.success, true, `install must succeed, got ${JSON.stringify(res)}`);
    const dir = path.join(tmpRoot, 'projects', 'inst-template-live');
    for (const rel of ['package.json', 'vite.config.ts', 'tsconfig.json', 'src/main.tsx', 'src/index.css']) {
      assert.equal(fs.existsSync(path.join(dir, rel)), true, `template file ${rel} must exist after the install path`);
    }
    assert.equal(fs.existsSync(path.join(dir, 'node_modules', 'is-odd', 'package.json')), true, 'is-odd must exist under the session node_modules');
    const declared = (readJson(path.join(dir, 'package.json')).dependencies ?? {}) as Record<string, string>;
    assert.ok(declared['is-odd'], 'session package.json must declare is-odd');
    assert.equal(fs.readFileSync(rootPkgPath, 'utf-8'), rootPkgBefore, 'repo-root package.json must be unchanged');
    assert.equal(fs.existsSync(path.join(tmpRoot, 'node_modules', 'is-odd')), false, 'repo-root node_modules must not gain is-odd');
  });
} finally {
  process.chdir(origCwd);
}

console.log(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length > 0) {
  console.log('FAILURES:');
  for (const f of failures) console.log(` - ${f}`);
  process.exit(1);
}
