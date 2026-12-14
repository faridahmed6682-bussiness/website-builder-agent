/**
 * Tests for BUILD-VERIFY-FAILURES-PLAN §3 steps 2–3: compile fail-fast
 * without package.json + cache invalidation on install (M9/H7).
 * Run: npx tsx server/agent/__tests__/test-compile-after-install-no-pkgjson.ts
 *
 * Fixture mirrors the live Swapnopur session: a React session dir with
 * NO package.json, NO tsconfig.json, NO node_modules, containing
 * src/App.tsx importing react-router-dom, src/components/common/Footer.tsx
 * with the addToast/trim errors, and config.ts.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const origCwd = process.cwd();
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'compile-after-install-test-'));
fs.mkdirSync(path.join(tmpRoot, 'projects'), { recursive: true });
process.chdir(tmpRoot);

process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.FREE_LLM_API_KEY = '';
delete process.env.GEMINI_API_KEY;
delete process.env.GROQ_API_KEY;
delete process.env.OPENROUTER_API_KEY;

// A package.json at the test "repo root": npm must never touch it —
// installs belong in the session dir. Snapshotted before/after the
// real install in step 3.
const ROOT_PKG = JSON.stringify({ name: 'test-root', private: true, version: '0.0.0', dependencies: {} }, null, 2) + '\n';
fs.writeFileSync(path.join(tmpRoot, 'package.json'), ROOT_PKG, 'utf-8');

const { checkProjectImportsAndTypes, clearProjectCheckCache, invalidateProjectCheckCache, projectCheckCacheFingerprintForTests } = await import('../projectTypeCheck.ts');
const { executeServerTool, clearTscRunCache, invalidateTscRunCache } = await import('../geminiService.ts');

// Exact fail-fast texts (plan §3 step 2) — asserted verbatim.
const NO_PKGJSON_COMPILE =
  'Cannot compile — this session project has no package.json. Write package.json first (with a dependencies entry for every npm package the code imports), then install with install_applet_package and compile again.';
const NO_PKGJSON_LINT =
  'Cannot lint — this session project has no package.json. Write package.json first (with a dependencies entry for every npm package the code imports), then install with install_applet_package and lint again.';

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

const SESSION = 'bvf-compile';

try {
  // Step 1: fixture — no package.json, no tsconfig.json, no node_modules.
  const dir = makeSession(SESSION, {
    'src/App.tsx': `import { BrowserRouter, Routes, Route } from 'react-router-dom';\nimport { Footer } from './components/common/Footer';\n\nexport default function App() {\n  return (\n    <BrowserRouter>\n      <Routes>\n        <Route path="/" element={<Footer />} />\n      </Routes>\n    </BrowserRouter>\n  );\n}\n`,
    'src/components/common/Footer.tsx': `export function Footer() {\n  addToast('footer loaded');\n  const count: number = 42;\n  const label = count.trim();\n  return <footer>{label}</footer>;\n}\n`,
    'config.ts': `export const config: Record<string, string> = { port: 3000 };\n`,
  });

  // Step 2: compile_applet + lint_applet fail fast with the exact
  // plan text — no checker run, no TS issue dump.
  await check('compile_applet without package.json fails fast with the exact plan text', async () => {
    const res = await executeServerTool('compile_applet', {}, undefined, { sessionId: SESSION }) as Record<string, unknown>;
    assert.equal(res.success, false, `expected success:false, got ${JSON.stringify(res)}`);
    assert.equal(res.message, NO_PKGJSON_COMPILE, `message must be exactly the plan text, got ${JSON.stringify(res.message)}`);
    assert.equal(String(res.output ?? ''), '', 'output must be empty — no TS issue dump');
    assert.doesNotMatch(JSON.stringify(res), /TS2307/, 'must not contain a TS2307 dump');
  });

  await check('lint_applet without package.json fails fast with the exact plan text', async () => {
    const res = await executeServerTool('lint_applet', {}, undefined, { sessionId: SESSION }) as Record<string, unknown>;
    assert.equal(res.success, false, `expected success:false, got ${JSON.stringify(res)}`);
    assert.equal(res.message, NO_PKGJSON_LINT, `message must be exactly the plan text, got ${JSON.stringify(res.message)}`);
    assert.equal(String(res.output ?? ''), '', 'output must be empty — no TS issue dump');
    assert.doesNotMatch(JSON.stringify(res), /TS2307/, 'must not contain a TS2307 dump');
  });

  await check('verify_live_preview without package.json reports the missing package.json, not a stale TS dump', async () => {
    const res = await executeServerTool('verify_live_preview', {}, undefined, { sessionId: SESSION }) as Record<string, unknown>;
    assert.doesNotMatch(JSON.stringify(res), /TS2307/, 'preview must not re-emit the stale TS2307 dump');
    assert.match(JSON.stringify(res), /no package\.json/, 'preview must name the missing package.json');
  });

  // Step 2b (direct, bypasses the tool-level fail-fast): seed the M9
  // cache with the pre-install verdict, so step 4 proves the install
  // actually invalidated it rather than merely finding an empty cache.
  let preInstallCheck: Awaited<ReturnType<typeof checkProjectImportsAndTypes>> | null = null;
  await check('direct checker run seeds the pre-install verdict (TS2307 for react-router-dom)', async () => {
    clearProjectCheckCache();
    preInstallCheck = await checkProjectImportsAndTypes(dir);
    assert.equal(preInstallCheck.ok, false, `expected the pre-install check to fail, got ${JSON.stringify(preInstallCheck)}`);
    assert.match(JSON.stringify(preInstallCheck.issues), /TS2307.*react-router-dom/, 'pre-install verdict must contain the react-router-dom TS2307');
    const again = await checkProjectImportsAndTypes(dir);
    // S12-L7: cached verdicts are handed out as clones, never by
    // reference — same verdict, distinct object/issues array, and a
    // caller mutating its copy must not corrupt the cached verdict.
    assert.notEqual(again, preInstallCheck, 'cached verdict must be a clone, not the stored object');
    assert.notEqual(again.issues, preInstallCheck.issues, 'cached issues must be a clone, not the stored array');
    assert.deepStrictEqual(again, preInstallCheck, 'second call with unchanged files must return the cached verdict');
    again.issues.push({ file: 'mutated-by-caller', code: 'TS9999', message: 'sentinel', category: 'type-error' });
    const afterMutation = await checkProjectImportsAndTypes(dir);
    assert.deepStrictEqual(afterMutation, preInstallCheck, 'mutating a returned verdict must not corrupt the cached verdict');
  });

  // Step 3: write a minimal package.json, then a real npm install.
  // (Slice B's install-time package.json creation is not in this base,
  // so the test writes it — the install step itself is unchanged.)
  await check('install_applet_package lands react-router-dom in the session dir, not the repo root', async () => {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: SESSION, private: true, version: '0.0.0', dependencies: {} }, null, 2) + '\n',
      'utf-8',
    );
    const before = fs.readFileSync(path.join(tmpRoot, 'package.json'), 'utf-8');
    const res = await executeServerTool('install_applet_package', { PackageNames: ['react-router-dom'] }, undefined, { sessionId: SESSION }) as Record<string, unknown>;
    assert.equal(res.success, true, `install should succeed, got ${JSON.stringify(res)}`);
    const sessionPkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf-8')) as Record<string, unknown>;
    const deps = (sessionPkg.dependencies ?? {}) as Record<string, unknown>;
    assert.ok(typeof deps['react-router-dom'] === 'string', `session package.json must declare react-router-dom, got ${JSON.stringify(sessionPkg)}`);
    assert.equal(fs.existsSync(path.join(dir, 'node_modules', 'react-router-dom', 'package.json')), true, 'node_modules/react-router-dom/package.json must exist in the session dir');
    assert.equal(fs.readFileSync(path.join(tmpRoot, 'package.json'), 'utf-8'), before, 'repo root package.json must be unchanged by the install');
  });

  // Step 4: compile again — a FRESH run, not the step-2 result and not
  // the seeded pre-install verdict: no TS2307 for react-router-dom,
  // the real Footer/config errors still present. A second immediate
  // compile must still return the (new) cached verdict.
  await check('compile_applet after install is a fresh run: no react-router-dom TS2307, real errors still present', async () => {
    const res = await executeServerTool('compile_applet', {}, undefined, { sessionId: SESSION }) as Record<string, unknown>;
    assert.notEqual(res.message, NO_PKGJSON_COMPILE, 'post-install compile must differ from the step-2 fail-fast');
    assert.equal(res.success, false, `compile must still fail on the real Footer/config errors, got ${JSON.stringify(res)}`);
    assert.doesNotMatch(String(res.output ?? ''), /TS2307.*react-router-dom/, 'fresh run must not report TS2307 for react-router-dom');
    assert.match(String(res.output ?? ''), /addToast/, 'the real Footer addToast error must still be present (proves a re-run, not a cached dump)');
    assert.match(String(res.output ?? ''), /trim/, 'the real Footer trim error must still be present');
    assert.match(String(res.output ?? ''), /TS2322/, 'the real config.ts type error must still be present');
    // The seeded M9 verdict must not have been replayed either.
    const fresh = await checkProjectImportsAndTypes(dir);
    assert.notDeepStrictEqual(fresh, preInstallCheck, 'the post-install checker result must not be the seeded pre-install verdict');
    assert.doesNotMatch(JSON.stringify(fresh.issues), /TS2307.*react-router-dom/, 'fresh checker run must not report TS2307 for react-router-dom');
  });

  await check('second immediate compile_applet still returns the (new) cached verdict', async () => {
    const first = await executeServerTool('compile_applet', {}, undefined, { sessionId: SESSION }) as Record<string, unknown>;
    const second = await executeServerTool('compile_applet', {}, undefined, { sessionId: SESSION }) as Record<string, unknown>;
    assert.equal(second.success, first.success);
    assert.equal(second.message, first.message);
    assert.equal(String(second.output ?? ''), String(first.output ?? ''));
  });

  // Step 5: preview verification no longer reports the react-router-dom TS2307.
  await check('verify_live_preview after install no longer reports the react-router-dom TS2307', async () => {
    const res = await executeServerTool('verify_live_preview', {}, undefined, { sessionId: SESSION }) as Record<string, unknown>;
    assert.doesNotMatch(JSON.stringify(res), /TS2307.*react-router-dom/, 'preview must no longer report the react-router-dom TS2307');
  });

  // Audit 06:45: the fail-fast keys on a React signal, not bare .ts —
  // a plain .ts session with no package.json must NOT fail fast; it
  // proceeds to the checker as before.
  await check('compile_applet with bare .ts files and no package.json does NOT fail fast', async () => {
    makeSession('bvf-plain-ts', {
      'src/util.ts': 'export function add(a: number, b: number): number { return a + b; }\n',
      'config.ts': 'export const env: string = "test";\n',
    });
    const res = await executeServerTool('compile_applet', {}, undefined, { sessionId: 'bvf-plain-ts' }) as Record<string, unknown>;
    assert.notEqual(res.message, NO_PKGJSON_COMPILE, 'bare .ts session must not get the no-package.json fail-fast');
    assert.equal(res.success, true, `clean bare .ts session should compile, got ${JSON.stringify(res)}`);
  });

  // Step 3b (direct): a node_modules change with no lockfile change
  // invalidates the M9 fingerprint.
  // C19-L5 pin update: files >1 MiB are now chunk-content-hashed
  // (within the total hash budget) and the unhashed fallback carries
  // ctime/ino, so the old "fingerprint-invisible same-size edit"
  // behavioural proof no longer exists — that edit is now SEEN
  // (stricter, never false-clean). Cache hit vs re-run is proved via
  // the retained fingerprint instead: a cache hit keeps it, a re-run
  // re-caches under the new fingerprint.
  await check('M9 fingerprint invalidates on a node_modules-only change (no lockfile change)', async () => {
    clearProjectCheckCache();
    const appClean = 'import React from "react";\nexport const a: number = 1;\nexport default function App() { return <div>{a}</div>; }\n';
    const appBroken = appClean.replace('const a: number', 'const a: string');
    assert.equal(appBroken.length, appClean.length, 'broken variant must be same-size');
    const d = makeSession('bvf-nm-inv', {
      'package.json': JSON.stringify({ name: 'bvf-nm-inv', dependencies: { react: '^19.0.0' } }),
      'src/App.tsx': appClean,
    });
    const appPath = path.join(d, 'src', 'App.tsx');
    const fixedTime = new Date(1700000000000);
    fs.utimesSync(appPath, fixedTime, fixedTime);
    const first = await checkProjectImportsAndTypes(d);
    assert.equal(first.ok, true);
    const fpClean = projectCheckCacheFingerprintForTests(d);
    assert.ok(fpClean, 'clean verdict must be cached under a fingerprint');
    const second = await checkProjectImportsAndTypes(d);
    assert.notEqual(second, first, 'cached verdict must be a clone, not the stored object');
    assert.deepStrictEqual(second, first, 'unchanged files must return the cached result');
    assert.equal(projectCheckCacheFingerprintForTests(d), fpClean, 'cache hit keeps the retained fingerprint');
    // C19-L5: a same-size/same-mtime type-error edit is now seen by
    // the content hash — the cached clean verdict must NOT replay.
    fs.writeFileSync(appPath, appBroken, 'utf-8');
    fs.utimesSync(appPath, fixedTime, fixedTime);
    const seen = await checkProjectImportsAndTypes(d);
    assert.equal(seen.ok, false, 'same-size edit must invalidate (C19-L5 content hash), never replay clean');
    assert.match(JSON.stringify(seen.issues), /TS2322/, 're-run verdict must carry the real type error');
    // Restore clean, re-cache, then a node_modules-ONLY change (no
    // lockfile, no source edit) must force a re-run: the retained
    // fingerprint moves to the new inventory.
    fs.writeFileSync(appPath, appClean, 'utf-8');
    fs.utimesSync(appPath, fixedTime, fixedTime);
    const reclean = await checkProjectImportsAndTypes(d);
    assert.equal(reclean.ok, true);
    const fpReclean = projectCheckCacheFingerprintForTests(d);
    fs.mkdirSync(path.join(d, 'node_modules', 'fake-pkg'), { recursive: true });
    fs.writeFileSync(path.join(d, 'node_modules', 'fake-pkg', 'package.json'), JSON.stringify({ name: 'fake-pkg', version: '1.0.0' }), 'utf-8');
    const third = await checkProjectImportsAndTypes(d);
    assert.equal(third.ok, true, 'clean sources still pass after the node_modules-only change');
    assert.notEqual(projectCheckCacheFingerprintForTests(d), fpReclean, 'adding a node_modules entry must invalidate the cache even with no lockfile change (re-run re-caches under the new fingerprint)');
  });

  // Step 3a (direct): targeted invalidation drops only that dir's entry.
  await check('invalidateProjectCheckCache drops only the named dir entry', async () => {
    clearProjectCheckCache();
    // C19-L5 pin update (see M9 above): prove targeted invalidation
    // via retained fingerprints + a real re-run verdict, not via a
    // fingerprint-invisible edit (which no longer exists).
    const appClean = 'import React from "react";\nexport const a: number = 1;\nexport default function App() { return <div>{a}</div>; }\n';
    const appBroken = appClean.replace('const a: number', 'const a: string');
    const dX = makeSession('bvf-inv-x', {
      'package.json': JSON.stringify({ name: 'bvf-inv-x', dependencies: { react: '^19.0.0' } }),
      'src/App.tsx': appClean,
    });
    const dY = makeSession('bvf-inv-y', {
      'package.json': JSON.stringify({ name: 'bvf-inv-y', dependencies: { react: '^19.0.0' } }),
      'src/App.tsx': appClean,
    });
    const firstX = await checkProjectImportsAndTypes(dX);
    const firstY = await checkProjectImportsAndTypes(dY);
    assert.equal(firstX.ok, true);
    assert.equal(firstY.ok, true);
    const fpY = projectCheckCacheFingerprintForTests(dY);
    assert.ok(projectCheckCacheFingerprintForTests(dX), 'X verdict cached');
    assert.ok(fpY, 'Y verdict cached');
    invalidateProjectCheckCache(dX);
    assert.equal(projectCheckCacheFingerprintForTests(dX), null, 'named dir entry dropped');
    assert.equal(projectCheckCacheFingerprintForTests(dY), fpY, 'other sessions must keep their cached verdict');
    const stillY = await checkProjectImportsAndTypes(dY);
    assert.notEqual(stillY, firstY, 'cached verdict must be a clone, not the stored object');
    assert.deepStrictEqual(stillY, firstY, 'other sessions must keep their cached verdict');
    assert.equal(projectCheckCacheFingerprintForTests(dY), fpY, 'Y still served from cache');
    fs.writeFileSync(path.join(dX, 'src', 'App.tsx'), appBroken, 'utf-8');
    const thirdX = await checkProjectImportsAndTypes(dX);
    assert.equal(thirdX.ok, false, 'invalidated dir must re-run the check and see the type error');
    assert.match(JSON.stringify(thirdX.issues), /TS2322/, 're-run verdict must carry the real type error');
  });

  // Step 3a (direct, H7 half): same-size edit with a pinned mtime keeps
  // the fingerprint identical, so compile reuses the cached verdict —
  // until invalidateTscRunCache drops it, after which compile re-runs
  // and fails on the type error. R2-P1-S12-L1 superseded the small-file
  // version of this setup: files <= 1 MiB are now content-hashed, so a
  // same-size/same-mtime edit to a small file DOES change the
  // fingerprint (pinned by test-bg-compile-fix L1). Files over 1 MiB
  // still fingerprint by mtime/size only, so pad past that bound to
  // keep distinguishing cache reuse from a re-run.
  await check('invalidateTscRunCache drops the cached tsc verdict so the next compile re-runs', async () => {
    clearTscRunCache();
    const pad = `//${'x'.repeat(1_100_000)}\n`;
    const d = makeSession('bvf-tsc-inv', {
      'package.json': JSON.stringify({ name: 'bvf-tsc-inv', dependencies: {} }),
      'package-lock.json': JSON.stringify({ name: 'bvf-tsc-inv', lockfileVersion: 3, packages: { '': { name: 'bvf-tsc-inv', dependencies: {} } } }),
      'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, target: 'es2020', module: 'esnext', moduleResolution: 'bundler' }, include: ['src'] }),
      'src/index.ts': `${pad}const a: number = 1;\nexport default a;\n`,
      'node_modules/.package-lock.json': '{}',
    });
    const compile = await executeServerTool('compile_applet', {}, undefined, { sessionId: 'bvf-tsc-inv' }) as Record<string, unknown>;
    assert.equal(compile.success, true, `compile should pass on the clean file, got ${JSON.stringify(compile)}`);
    const idxPath = path.join(d, 'src', 'index.ts');
    const fixedTime = new Date(1700000000000);
    fs.utimesSync(idxPath, fixedTime, fixedTime);
    const compile2 = await executeServerTool('compile_applet', {}, undefined, { sessionId: 'bvf-tsc-inv' }) as Record<string, unknown>;
    assert.equal(compile2.success, true, `compile should pass on the clean file, got ${JSON.stringify(compile2)}`);
    fs.writeFileSync(idxPath, `${pad}const a: string = 1;\nexport default a;\n`, 'utf-8');
    fs.utimesSync(idxPath, fixedTime, fixedTime);
    const cached = await executeServerTool('compile_applet', {}, undefined, { sessionId: 'bvf-tsc-inv' }) as Record<string, unknown>;
    assert.equal(cached.success, true, `compile must reuse the cached verdict while the fingerprint is unchanged, got ${JSON.stringify(cached)}`);
    invalidateTscRunCache(d);
    const rerun = await executeServerTool('compile_applet', {}, undefined, { sessionId: 'bvf-tsc-inv' }) as Record<string, unknown>;
    assert.equal(rerun.success, false, `compile must re-run after invalidation and fail on the type error, got ${JSON.stringify(rerun)}`);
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
