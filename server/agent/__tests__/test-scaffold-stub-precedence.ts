/**
 * Tests for GAP-B (Swapnopur review change #2): a minimal/stub
 * package.json counts as still-missing for the scaffold check.
 *
 * The shadowing bug: in the serial path the model can call
 * install_applet_package BEFORE writing any .tsx file, so
 * ensureScaffoldForInstall falls through to ensureMinimalPackageJson
 * and writes the minimal stub. The model then writes .tsx files, and
 * the turn-end serial scaffold check saw package.json present and
 * SKIPPED — the session never got vite.config.ts / tsconfig.json /
 * scripts, and run_build failed with "no build script".
 *
 * Run: npx tsx server/agent/__tests__/test-scaffold-stub-precedence.ts
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const origCwd = process.cwd();
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'scaffold-stub-test-'));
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
  minimalPackageJson,
  isMinimalPackageJson,
  isScriptOnlyStub,
  isInstallGrownStub,
  mergeTemplatePackageJson,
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

/** The exact object the minimal writer produces, for a given session. */
function stubPkg(sessionId: string): Record<string, unknown> {
  return JSON.parse(minimalPackageJson(sessionId)) as Record<string, unknown>;
}

try {
  // --- (c) Stub detector unit tests -------------------------------------
  await check('isMinimalPackageJson: the exact writer output is a stub', () => {
    assert.equal(isMinimalPackageJson(stubPkg('sess-a'), 'sess-a'), true);
    assert.equal(isMinimalPackageJson(JSON.parse(minimalPackageJson('sess-a')) as unknown, 'sess-a'), true);
  });

  await check('isMinimalPackageJson: package.json with dependencies is NOT a stub', () => {
    assert.equal(isMinimalPackageJson({ ...stubPkg('sess-a'), dependencies: { react: '^19.0.0' } }, 'sess-a'), false);
  });

  await check('isMinimalPackageJson: package.json with scripts is NOT a stub', () => {
    assert.equal(isMinimalPackageJson({ ...stubPkg('sess-a'), scripts: { build: 'vite build' } }, 'sess-a'), false);
  });

  await check('isMinimalPackageJson: package.json with devDependencies is NOT a stub', () => {
    assert.equal(isMinimalPackageJson({ ...stubPkg('sess-a'), devDependencies: { vite: '^8.0.0' } }, 'sess-a'), false);
  });

  await check('isMinimalPackageJson: non-0.0.0 version is NOT a stub', () => {
    assert.equal(isMinimalPackageJson({ ...stubPkg('sess-a'), version: '1.0.0' }, 'sess-a'), false);
  });

  await check('isMinimalPackageJson: name other than the session id is NOT a stub', () => {
    assert.equal(isMinimalPackageJson(stubPkg('sess-a'), 'sess-b'), false);
    assert.equal(isMinimalPackageJson({ ...stubPkg('sess-a'), name: 'other' }, 'sess-a'), false);
  });

  await check('isMinimalPackageJson: private !== true is NOT a stub', () => {
    const { private: _p, ...noPrivate } = stubPkg('sess-a');
    assert.equal(isMinimalPackageJson(noPrivate, 'sess-a'), false);
    assert.equal(isMinimalPackageJson({ ...stubPkg('sess-a'), private: false }, 'sess-a'), false);
  });

  await check('isMinimalPackageJson: non-object / null / unparseable input is NOT a stub', () => {
    assert.equal(isMinimalPackageJson(null, 'sess-a'), false);
    assert.equal(isMinimalPackageJson(undefined, 'sess-a'), false);
    assert.equal(isMinimalPackageJson('not json', 'sess-a'), false);
    assert.equal(isMinimalPackageJson(['name'], 'sess-a'), false);
  });

  // --- Grown-stub detector ----------------------------------------------
  await check('isInstallGrownStub: stub + installed dep + matching lockfile IS a grown stub', async () => {
    const dir = makeSession('grown-yes', {
      'package.json': JSON.stringify({ ...stubPkg('grown-yes'), dependencies: { 'is-odd': '^3.0.1' } }),
      'package-lock.json': JSON.stringify({
        name: 'grown-yes',
        version: '0.0.0',
        lockfileVersion: 3,
        packages: { '': { name: 'grown-yes', version: '0.0.0', dependencies: { 'is-odd': '^3.0.1' } } },
      }),
    });
    assert.equal(await isInstallGrownStub(dir, readJson(path.join(dir, 'package.json')), 'grown-yes'), true);
  });

  await check('isInstallGrownStub: stub + deps but NO lockfile is NOT a grown stub (hand-written)', async () => {
    const dir = makeSession('grown-no-lock', {
      'package.json': JSON.stringify({ ...stubPkg('grown-no-lock'), dependencies: { react: '^19.0.0' } }),
    });
    assert.equal(await isInstallGrownStub(dir, readJson(path.join(dir, 'package.json')), 'grown-no-lock'), false);
  });

  await check('isInstallGrownStub: lockfile root naming another session is NOT a grown stub', async () => {
    const dir = makeSession('grown-wrong-lock', {
      'package.json': JSON.stringify({ ...stubPkg('grown-wrong-lock'), dependencies: { 'is-odd': '^3.0.1' } }),
      'package-lock.json': JSON.stringify({
        name: 'someone-else',
        version: '0.0.0',
        lockfileVersion: 3,
        packages: { '': { name: 'someone-else', version: '0.0.0' } },
      }),
    });
    assert.equal(await isInstallGrownStub(dir, readJson(path.join(dir, 'package.json')), 'grown-wrong-lock'), false);
  });

  await check('isInstallGrownStub: grown stub with scripts is NOT a stub (real content wins)', async () => {
    const dir = makeSession('grown-scripts', {
      'package.json': JSON.stringify({ ...stubPkg('grown-scripts'), dependencies: { 'is-odd': '^3.0.1' }, scripts: { build: 'vite build' } }),
      'package-lock.json': JSON.stringify({
        name: 'grown-scripts',
        version: '0.0.0',
        lockfileVersion: 3,
        packages: { '': { name: 'grown-scripts', version: '0.0.0' } },
      }),
    });
    assert.equal(await isInstallGrownStub(dir, readJson(path.join(dir, 'package.json')), 'grown-scripts'), false);
  });

  await check('isInstallGrownStub: stub grown via devDependencies (-D install) + matching lockfile IS a grown stub', async () => {
    const dir = makeSession('grown-devonly', {
      'package.json': JSON.stringify({ ...stubPkg('grown-devonly'), devDependencies: { vite: '^5.0.0' } }),
      'package-lock.json': JSON.stringify({
        name: 'grown-devonly',
        version: '0.0.0',
        lockfileVersion: 3,
        packages: { '': { name: 'grown-devonly', version: '0.0.0', devDependencies: { vite: '^5.0.0' } } },
      }),
    });
    assert.equal(await isInstallGrownStub(dir, readJson(path.join(dir, 'package.json')), 'grown-devonly'), true);
  });

  await check('isInstallGrownStub: stub with devDeps but NO lockfile is NOT a grown stub (hand-written)', async () => {
    const dir = makeSession('grown-dev-no-lock', {
      'package.json': JSON.stringify({ ...stubPkg('grown-dev-no-lock'), devDependencies: { vite: '^5.0.0' } }),
    });
    assert.equal(await isInstallGrownStub(dir, readJson(path.join(dir, 'package.json')), 'grown-dev-no-lock'), false);
  });

  await check('isInstallGrownStub: v1-style lockfile (top-level name/version, no packages map) IS a grown stub', async () => {
    const dir = makeSession('grown-v1-lock', {
      'package.json': JSON.stringify({ ...stubPkg('grown-v1-lock'), dependencies: { 'is-odd': '^3.0.1' } }),
      'package-lock.json': JSON.stringify({
        name: 'grown-v1-lock',
        version: '0.0.0',
        lockfileVersion: 1,
        dependencies: { 'is-odd': { version: '3.0.1', resolved: 'https://registry.npmjs.org/is-odd/-/is-odd-3.0.1.tgz' } },
      }),
    });
    assert.equal(await isInstallGrownStub(dir, readJson(path.join(dir, 'package.json')), 'grown-v1-lock'), true);
  });

  // --- Audit fix L1: v2/v3 lockfile root is authoritative -----------------
  await check('L1: lockfile packages[""] naming another session is NOT a grown stub even when top-level name/version match', async () => {
    // Pre-fix the detector fell through to the top-level name/version
    // after the root check failed, so this shape returned true.
    const dir = makeSession('grown-l1-root', {
      'package.json': JSON.stringify({ ...stubPkg('grown-l1-root'), dependencies: { 'is-odd': '^3.0.1' } }),
      'package-lock.json': JSON.stringify({
        name: 'grown-l1-root',
        version: '0.0.0',
        lockfileVersion: 3,
        packages: { '': { name: 'someone-else', version: '0.0.0' } },
      }),
    });
    assert.equal(await isInstallGrownStub(dir, readJson(path.join(dir, 'package.json')), 'grown-l1-root'), false);
  });

  // --- Audit fix M1(a): script-only stub ----------------------------------
  await check('M1(a): stub + a non-build script is a script-only stub (isMinimal stays strict)', async () => {
    const dir = makeSession('script-only-yes', {
      'package.json': JSON.stringify({ ...stubPkg('script-only-yes'), scripts: { dev: 'vite' } }),
      'src/App.tsx': "import isOdd from 'is-odd';\nexport default function App() { return <div>{String(isOdd(3))}</div>; }\n",
    });
    const pkg = readJson(path.join(dir, 'package.json'));
    assert.equal(isMinimalPackageJson(pkg, 'script-only-yes'), false, 'the pure detector still rejects any script');
    assert.equal(await isScriptOnlyStub(dir, pkg, 'script-only-yes'), true);
  });

  await check('M1(a): stub + a build script is NOT a script-only stub', async () => {
    const dir = makeSession('script-only-build', {
      'package.json': JSON.stringify({ ...stubPkg('script-only-build'), scripts: { build: 'vite build' } }),
    });
    assert.equal(await isScriptOnlyStub(dir, readJson(path.join(dir, 'package.json')), 'script-only-build'), false);
  });

  await check('M1(a): stub + a non-build script but a vite.config.ts on disk is NOT a script-only stub', async () => {
    const dir = makeSession('script-only-viteconfig', {
      'package.json': JSON.stringify({ ...stubPkg('script-only-viteconfig'), scripts: { dev: 'vite' } }),
      'vite.config.ts': '// hand-written vite config\n',
    });
    assert.equal(await isScriptOnlyStub(dir, readJson(path.join(dir, 'package.json')), 'script-only-viteconfig'), false);
  });

  await check('M1(a): grown stub + a non-build script + matching lockfile IS a grown stub', async () => {
    const dir = makeSession('grown-script-dev', {
      'package.json': JSON.stringify({ ...stubPkg('grown-script-dev'), dependencies: { 'is-odd': '^3.0.1' }, scripts: { dev: 'vite' } }),
      'package-lock.json': JSON.stringify({
        name: 'grown-script-dev',
        version: '0.0.0',
        lockfileVersion: 3,
        packages: { '': { name: 'grown-script-dev', version: '0.0.0', dependencies: { 'is-odd': '^3.0.1' } } },
      }),
    });
    assert.equal(await isInstallGrownStub(dir, readJson(path.join(dir, 'package.json')), 'grown-script-dev'), true);
  });

  // --- Audit fix M1(b): grown stub without a lockfile ----------------------
  await check('M1(b): grown stub with NO lockfile but the dep installed under node_modules IS a grown stub', async () => {
    const dir = makeSession('grown-nolock-nm', {
      'package.json': JSON.stringify({ ...stubPkg('grown-nolock-nm'), dependencies: { 'is-odd': '^3.0.1' } }),
      'node_modules/is-odd/package.json': JSON.stringify({ name: 'is-odd', version: '3.0.1' }),
    });
    assert.equal(await isInstallGrownStub(dir, readJson(path.join(dir, 'package.json')), 'grown-nolock-nm'), true);
  });

  await check('M1(b): grown stub with NO lockfile and NO installed dep is still NOT a grown stub (hand-written)', async () => {
    // Same shape as the pre-existing check above, but with the
    // node_modules evidence absent the lockfile-less fallback must not
    // fire — otherwise test-scaffold-generation test 5 would merge.
    const dir = makeSession('grown-nolock-nonm', {
      'package.json': JSON.stringify({ ...stubPkg('grown-nolock-nonm'), dependencies: { react: '^19.0.0' } }),
    });
    assert.equal(await isInstallGrownStub(dir, readJson(path.join(dir, 'package.json')), 'grown-nolock-nonm'), false);
  });

  // --- Audit fix M1(c): renamed stub stays unmerged (documented) ---------
  await check('M1(c): renamed stub (name changed, deps + matching lockfile) is NOT a grown stub', async () => {
    // The name conjunct is the only writer fingerprint: after a rename
    // the file is indistinguishable from a hand-written package.json
    // that was npm-installed, so it stays unmerged by design.
    const dir = makeSession('renamed-stub', {
      'package.json': JSON.stringify({ name: 'my-renamed-app', private: true, version: '0.0.0', dependencies: { 'is-odd': '^3.0.1' } }),
      'package-lock.json': JSON.stringify({
        name: 'my-renamed-app',
        version: '0.0.0',
        lockfileVersion: 3,
        packages: { '': { name: 'my-renamed-app', version: '0.0.0', dependencies: { 'is-odd': '^3.0.1' } } },
      }),
      'src/App.tsx': "import isOdd from 'is-odd';\nexport default function App() { return <div>{String(isOdd(3))}</div>; }\n",
    });
    assert.equal(await isInstallGrownStub(dir, readJson(path.join(dir, 'package.json')), 'renamed-stub'), false);
    const res = await ensureScaffold({ sessionDir: dir, sessionId: 'renamed-stub', planText: REACT_PLAN });
    assert.deepEqual(res.created, [], 'a renamed stub must not gain the template bundle');
  });

  // --- Merge rules (pure) -------------------------------------------------
  await check('mergeTemplatePackageJson: preserves installed deps, adds template fields only where absent', () => {
    const template = {
      name: 'tmpl',
      private: true,
      version: '0.0.0',
      type: 'module',
      scripts: { build: 'tsc --noEmit && vite build', dev: 'vite', preview: 'vite preview' },
      dependencies: { react: '^19.0.1', 'react-dom': '^19.0.1' },
      devDependencies: { vite: '^8.3.0', typescript: '^5.9.2' },
    };
    const existing = {
      name: 'sess-m',
      private: true,
      version: '0.0.0',
      dependencies: { 'is-odd': '^3.0.1' },
      customField: 'keep-me',
    };
    const merged = mergeTemplatePackageJson(existing, template);
    assert.equal(merged.name, 'sess-m', 'existing name wins');
    assert.equal(merged.customField, 'keep-me', 'unknown existing fields survive');
    assert.equal(merged.type, 'module', 'absent template field is added');
    const deps = merged.dependencies as Record<string, string>;
    assert.equal(deps['is-odd'], '^3.0.1', 'installed dep preserved');
    assert.equal(deps.react, '^19.0.1', 'template dep added');
    const scripts = merged.scripts as Record<string, string>;
    assert.equal(scripts.build, 'tsc --noEmit && vite build', 'template scripts added');
    const devDeps = merged.devDependencies as Record<string, string>;
    assert.equal(devDeps.vite, '^8.3.0', 'template devDeps added');
  });

  await check('mergeTemplatePackageJson: existing dep/script values are never clobbered', () => {
    const template = {
      scripts: { build: 'tsc --noEmit && vite build', dev: 'vite' },
      dependencies: { react: '^19.0.1' },
      devDependencies: { vite: '^8.3.0' },
    };
    const existing = {
      name: 'sess-m2',
      dependencies: { react: '^18.3.1' },
      devDependencies: { vite: '^5.0.0' },
      scripts: { dev: 'vite --port 4000' },
      type: 'commonjs',
    };
    const merged = mergeTemplatePackageJson(existing, template);
    assert.equal((merged.dependencies as Record<string, string>).react, '^18.3.1', 'existing dep version wins');
    assert.equal((merged.devDependencies as Record<string, string>).vite, '^5.0.0', 'existing devDep version wins');
    assert.equal((merged.scripts as Record<string, string>).dev, 'vite --port 4000', 'existing script wins');
    assert.equal((merged.scripts as Record<string, string>).build, 'tsc --noEmit && vite build', 'absent script still added');
    assert.equal(merged.type, 'commonjs', 'existing scalar field wins');
  });

  // --- ensureScaffold on a pristine stub ----------------------------------
  await check('ensureScaffold merges the template into a pristine stub (React session)', async () => {
    const dir = makeSession('stub-pristine', {
      'package.json': minimalPackageJson('stub-pristine'),
      'src/App.tsx': 'export default function App() { return <div/>; }\n',
      'vite.config.ts': '// HAND-WRITTEN vite config — must survive\n',
    });
    const res = await ensureScaffold({ sessionDir: dir, sessionId: 'stub-pristine', planText: REACT_PLAN });
    assert.equal(res.isReact, true);
    assert.ok(res.created.includes('package.json'), 'stub package.json is merged, not skipped');
    assert.ok(res.created.includes('tsconfig.json'), 'missing tsconfig.json is created');
    assert.ok(res.created.includes('src/main.tsx'), 'missing src/main.tsx is created');
    assert.ok(res.created.includes('src/index.css'), 'missing src/index.css is created');
    assert.ok(!res.created.includes('vite.config.ts'), 'existing vite.config.ts is not recreated');
    assert.match(fs.readFileSync(path.join(dir, 'vite.config.ts'), 'utf-8'), /HAND-WRITTEN vite config/);
    const pkg = readJson(path.join(dir, 'package.json'));
    assert.equal(pkg.name, 'stub-pristine');
    const scripts = pkg.scripts as Record<string, string>;
    assert.ok(scripts.build, 'build script added by the merge');
    assert.match(scripts.build, /vite build/);
    const deps = pkg.dependencies as Record<string, string>;
    assert.ok(deps.react, 'template react dep added');
    const devDeps = pkg.devDependencies as Record<string, string>;
    assert.ok(devDeps.vite, 'template vite devDep added');
  });

  // --- (b) A real package.json is never upgraded ---------------------------
  await check('ensureScaffold merges the template into a devDeps-grown stub, preserving the installed devDep version', async () => {
    // Audit fix H2: a stub merges only with an npm signal EXCLUDING
    // package.json-exists, so this fixture's App.tsx imports is-odd
    // (declared in dependencies) — a react-only App.tsx would no
    // longer merge, and the stub would stay shadowed by design.
    const dir = makeSession('stub-dev-grown', {
      'package.json': JSON.stringify({ ...stubPkg('stub-dev-grown'), dependencies: { 'is-odd': '^3.0.1' }, devDependencies: { vite: '^5.0.0' } }),
      'package-lock.json': JSON.stringify({
        name: 'stub-dev-grown',
        version: '0.0.0',
        lockfileVersion: 3,
        packages: { '': { name: 'stub-dev-grown', version: '0.0.0', dependencies: { 'is-odd': '^3.0.1' }, devDependencies: { vite: '^5.0.0' } } },
      }),
      'src/App.tsx': "import isOdd from 'is-odd';\n\nexport default function App() { return <div>{isOdd(3) ? 'odd' : 'even'}</div>; }\n",
    });
    const res = await ensureScaffold({ sessionDir: dir, sessionId: 'stub-dev-grown', planText: REACT_PLAN });
    assert.equal(res.isReact, true);
    assert.ok(res.created.includes('package.json'), 'devDeps-grown stub package.json must be merged');
    assert.ok(res.created.includes('vite.config.ts'), 'vite.config.ts must now exist');
    assert.ok(res.created.includes('tsconfig.json'), 'tsconfig.json must now exist');
    const pkg = readJson(path.join(dir, 'package.json'));
    assert.equal((pkg.devDependencies as Record<string, string>).vite, '^5.0.0', 'installed devDep version wins over the template');
    assert.ok((pkg.scripts as Record<string, string>).build, 'build script added by the merge');
    assert.ok((pkg.dependencies as Record<string, string>).react, 'template react dep added');
  });

  // --- Audit fix H2: a Sandpack install stub must NOT merge ---------------
  await check('H2: Sandpack session + grown stub of an UNIMPORTED package -> ensureScaffold creates nothing, preview stays Sandpack', async () => {
    // The install stub grew (is-odd declared + matching lockfile) but
    // the code imports only react/react-dom, so there is no npm signal
    // EXCLUDING package.json-exists. Pre-fix this merged the full
    // template: the template tsconfig (strict:true) flipped Sandpack
    // compile/lint to strict mode and the merged build script tripped
    // VER-H1, abandoning Sandpack verification.
    const sessionId = 'sandpack-unimported';
    const dir = makeSession(sessionId, {
      'package.json': JSON.stringify({ ...stubPkg(sessionId), dependencies: { 'is-odd': '^3.0.1' } }),
      'package-lock.json': JSON.stringify({
        name: sessionId,
        version: '0.0.0',
        lockfileVersion: 3,
        packages: { '': { name: sessionId, version: '0.0.0', dependencies: { 'is-odd': '^3.0.1' } } },
      }),
      'src/App.tsx': "import React from 'react';\nexport default function App() { return <h1>Shop</h1>; }\n",
      'src/main.tsx': "import React from 'react';\nimport { createRoot } from 'react-dom/client';\nimport App from './App';\ncreateRoot(document.getElementById('root')!).render(<App />);\n",
      'src/index.css': 'h1 { color: navy; }\n',
    });
    const before = fs.readFileSync(path.join(dir, 'package.json'), 'utf-8');
    const res = await ensureScaffold({ sessionDir: dir, sessionId, planText: REACT_PLAN });
    assert.equal(res.isReact, true);
    assert.deepEqual(res.created, [], 'no template file may be merged into a Sandpack install stub');
    assert.equal(fs.readFileSync(path.join(dir, 'package.json'), 'utf-8'), before, 'stub package.json must be byte-identical');
    assert.equal(fs.existsSync(path.join(dir, 'vite.config.ts')), false, 'no vite.config.ts may appear');
    assert.equal(fs.existsSync(path.join(dir, 'tsconfig.json')), false, 'no tsconfig.json may appear');
    const preview = await executeServerTool('verify_live_preview', {}, undefined, { sessionId }) as Record<string, unknown>;
    assert.equal(preview.isSandpackReact, true, `preview must stay on the Sandpack path, got ${JSON.stringify(preview)}`);
    assert.equal(preview.ok, true, `Sandpack preview must verify clean, got ${JSON.stringify(preview)}`);
    assert.doesNotMatch(JSON.stringify(preview.jsSyntaxErrors ?? []), /no package\.json/, 'preview must not report the no-package.json error');
  });

  // --- Audit fix M1(a)/(b) at the ensureScaffold level --------------------
  await check('M1(a): ensureScaffold merges a script-only stub (existing dev script wins, build added)', async () => {
    const dir = makeSession('stub-script-merge', {
      'package.json': JSON.stringify({ ...stubPkg('stub-script-merge'), scripts: { dev: 'vite --port 4000' } }),
      'src/App.tsx': "import isOdd from 'is-odd';\n\nexport default function App() { return <div>{String(isOdd(3))}</div>; }\n",
    });
    const res = await ensureScaffold({ sessionDir: dir, sessionId: 'stub-script-merge', planText: REACT_PLAN });
    assert.ok(res.created.includes('package.json'), 'script-only stub package.json must be merged');
    assert.ok(res.created.includes('vite.config.ts'), 'vite.config.ts must now exist');
    assert.ok(res.created.includes('tsconfig.json'), 'tsconfig.json must now exist');
    const pkg = readJson(path.join(dir, 'package.json'));
    assert.equal((pkg.scripts as Record<string, string>).dev, 'vite --port 4000', 'existing dev script wins per-key');
    assert.ok((pkg.scripts as Record<string, string>).build, 'build script added by the merge');
  });

  await check('M1(b): ensureScaffold merges a lockfile-less grown stub when the dep is installed under node_modules', async () => {
    const dir = makeSession('stub-nolock-merge', {
      'package.json': JSON.stringify({ ...stubPkg('stub-nolock-merge'), dependencies: { 'is-odd': '^3.0.1' } }),
      'node_modules/is-odd/package.json': JSON.stringify({ name: 'is-odd', version: '3.0.1' }),
      'src/App.tsx': "import isOdd from 'is-odd';\n\nexport default function App() { return <div>{String(isOdd(3))}</div>; }\n",
    });
    const res = await ensureScaffold({ sessionDir: dir, sessionId: 'stub-nolock-merge', planText: REACT_PLAN });
    assert.ok(res.created.includes('package.json'), 'lockfile-less grown stub package.json must be merged');
    assert.ok(res.created.includes('vite.config.ts'), 'vite.config.ts must now exist');
    assert.ok(res.created.includes('tsconfig.json'), 'tsconfig.json must now exist');
    const pkg = readJson(path.join(dir, 'package.json'));
    assert.equal((pkg.dependencies as Record<string, string>)['is-odd'], '^3.0.1', 'installed dep preserved by the merge');
  });

  await check('ensureScaffold never upgrades a real package.json with deps + scripts', async () => {
    const before = JSON.stringify({
      name: 'real-pkg',
      private: true,
      version: '1.0.0',
      dependencies: { react: '^19.0.0' },
      scripts: { build: 'echo custom-build' },
    });
    const dir = makeSession('real-pkg', {
      'package.json': before,
      'src/App.tsx': 'export default function App() { return <div/>; }\n',
    });
    const res = await ensureScaffold({ sessionDir: dir, sessionId: 'real-pkg', planText: REACT_PLAN });
    assert.equal(res.isReact, true);
    assert.deepEqual(res.created, []);
    assert.equal(fs.readFileSync(path.join(dir, 'package.json'), 'utf-8'), before, 'real package.json must be byte-identical');
    assert.equal(fs.existsSync(path.join(dir, 'vite.config.ts')), false, 'no scaffold file is added to a real package.json session');
  });

  await check('ensureScaffold never upgrades a hand-written package.json with deps and no lockfile', async () => {
    // Same shape as the pre-existing test-scaffold-generation test 5
    // fixture: deps, no scripts, no lockfile — must stay a no-op.
    const before = JSON.stringify({ name: 'real-deps-only', private: true, version: '0.0.0', dependencies: { react: '^19.0.0' } });
    const dir = makeSession('real-deps-only', {
      'package.json': before,
      'src/App.tsx': 'export default function App() { return <div/>; }\n',
    });
    const res = await ensureScaffold({ sessionDir: dir, sessionId: 'real-deps-only', planText: REACT_PLAN });
    assert.equal(res.isReact, true);
    assert.deepEqual(res.created, []);
    assert.equal(fs.readFileSync(path.join(dir, 'package.json'), 'utf-8'), before, 'hand-written package.json must be untouched');
    assert.equal(fs.existsSync(path.join(dir, 'vite.config.ts')), false);
  });

  // --- Install path still only anchors npm ----------------------------------
  await check('ensureScaffoldForInstall returns exists for a stub (upgrade is the scaffold check\'s job)', async () => {
    const dir = makeSession('inst-stub', {
      'package.json': minimalPackageJson('inst-stub'),
    });
    assert.equal(await ensureScaffoldForInstall(dir, 'inst-stub'), 'exists');
    assert.equal(fs.readFileSync(path.join(dir, 'package.json'), 'utf-8'), minimalPackageJson('inst-stub'), 'install path must not rewrite the stub');
  });

  // --- (a) Serial-path shadowing scenario, end to end ----------------------
  await check('serial path: install before any .tsx, then .tsx, then ensureScaffold un-shadows and run_build succeeds', async () => {
    const sessionId = 'serial-shadow';
    makeSession(sessionId, { 'index.html': '<!doctype html><html></html>\n' });
    // Step 1: the model installs BEFORE any .tsx exists — the install
    // path cannot prove React, so it writes the minimal stub.
    const installRes = await executeServerTool('install_applet_package', { PackageNames: ['is-odd'] }, undefined, { sessionId }) as Record<string, unknown>;
    assert.equal(installRes.success, true, `install must succeed, got ${JSON.stringify(installRes)}`);
    const dir = path.join(tmpRoot, 'projects', sessionId);
    const stubBefore = readJson(path.join(dir, 'package.json'));
    assert.equal(stubBefore.name, sessionId);
    assert.equal((stubBefore.scripts as Record<string, string> | undefined)?.build, undefined, 'stub must have no build script yet');
    assert.ok((stubBefore.dependencies as Record<string, string>)['is-odd'], 'installed dep must be declared in the stub');
    assert.equal(fs.existsSync(path.join(dir, 'package-lock.json')), true, 'npm install must have left the lockfile fingerprint');
    assert.equal(fs.existsSync(path.join(dir, 'vite.config.ts')), false, 'no scaffold file yet — the shadow');
    assert.equal(fs.readFileSync(rootPkgPath, 'utf-8'), rootPkgBefore, 'repo-root package.json must be unchanged');
    assert.equal(fs.existsSync(path.join(tmpRoot, 'node_modules', 'is-odd')), false, 'repo-root node_modules must not gain is-odd');

    // Step 2: the model writes the .tsx file (and the entry index.html)
    // importing the installed package. is-odd ships no types, so the
    // session carries a declaration shim — the same thing a coder
    // would add; the point under test is the scaffold, not the types.
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'App.tsx'), "import isOdd from 'is-odd';\n\nexport default function App() {\n  return <div>{isOdd(3) ? 'odd' : 'even'}</div>;\n}\n", 'utf-8');
    fs.writeFileSync(path.join(dir, 'src', 'is-odd.d.ts'), "declare module 'is-odd';\n", 'utf-8');
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html>\n<html><head><meta charset="utf-8"><title>Shadow</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>\n', 'utf-8');

    // Step 3: the serial turn-end scaffold check. Before GAP-B this
    // returned created: [] (package.json present) and the session
    // stayed shadowed; now the grown stub counts as still-missing.
    const res = await ensureScaffold({ sessionDir: dir, sessionId, planText: REACT_PLAN });
    assert.equal(res.isReact, true);
    assert.ok(res.created.includes('package.json'), 'grown stub package.json must be merged');
    assert.ok(res.created.includes('vite.config.ts'), 'vite.config.ts must now exist');
    assert.ok(res.created.includes('tsconfig.json'), 'tsconfig.json must now exist');
    assert.ok(res.created.includes('src/main.tsx'), 'src/main.tsx must now exist');
    assert.ok(res.created.includes('src/index.css'), 'src/index.css must now exist');
    const pkg = readJson(path.join(dir, 'package.json'));
    const scripts = pkg.scripts as Record<string, string>;
    assert.ok(scripts.build, 'build script must now exist');
    assert.match(scripts.build, /vite build/);
    const deps = pkg.dependencies as Record<string, string>;
    assert.ok(deps['is-odd'], 'installed dependency must still be declared after the merge');
    assert.ok(deps.react, 'template react dep must be present after the merge');
    assert.ok((pkg.devDependencies as Record<string, string>).vite, 'template vite devDep must be present after the merge');

    // Step 4: run_build no longer fails with "no build script". The
    // merge declared the template deps (react / vite / typescript);
    // they still need installing first — the real turn flow is
    // install_applet_dependencies, then run_build. (Before GAP-B the
    // build never got this far: the runner reported "No build script
    // in this session project's package.json and vite is not a
    // devDependency — nothing to build.")
    // The dep install runs here as a plain `npm install` (600 s cap)
    // rather than through install_applet_dependencies: the tool caps
    // its install at 120 s, and a cold react+vite+typescript install
    // measured ~118 s even with a warm cache under this sandbox's
    // load, so the tool call flakes on timing alone. The tool's own
    // install path is already covered by the install checks above and
    // by test-scaffold-generation.ts; what this step must prove is
    // that the merged scaffold BUILDS.
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const execFileAsync = promisify(execFile);
    // The template declares react / react-dom but no @types/react /
    // @types/react-dom, so `tsc --noEmit` fails on the template's own
    // main.tsx until the coder installs the types — a pre-existing
    // template gap (out of GAP-B scope), handled here the way a coder
    // would: install the types as devDependencies before building.
    await execFileAsync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', dir, '--save-dev', '@types/react', '@types/react-dom'], { cwd: dir, timeout: 600_000 });
    assert.equal(fs.existsSync(path.join(dir, 'node_modules', 'vite', 'package.json')), true, 'template vite dep must be installed');
    assert.equal(fs.existsSync(path.join(dir, 'node_modules', 'react', 'package.json')), true, 'template react dep must be installed');
    assert.equal(fs.existsSync(path.join(dir, 'node_modules', '@types', 'react', 'package.json')), true, 'react types must be installed');
    const buildRes = await executeServerTool('run_build', {}, undefined, { sessionId }) as Record<string, unknown>;
    assert.equal(buildRes.success, true, `run_build must succeed, got ${JSON.stringify(buildRes)}`);
    assert.equal(buildRes.error, undefined, JSON.stringify(buildRes));
    assert.doesNotMatch(String(buildRes.message ?? ''), /No build script/, 'run_build must not report "no build script"');
    assert.equal(fs.existsSync(path.join(dir, 'dist', 'index.html')), true, 'vite build must have produced dist/index.html');
    assert.equal(fs.readFileSync(rootPkgPath, 'utf-8'), rootPkgBefore, 'repo-root package.json must still be unchanged');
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
