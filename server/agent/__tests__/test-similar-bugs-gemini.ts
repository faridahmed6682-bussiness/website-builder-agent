/**
 * Tests for the similar-bugs audit fixes (geminiService + projectTypeCheck).
 * Run: npx tsx server/agent/__tests__/test-similar-bugs-gemini.ts
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const origCwd = process.cwd();
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'similar-bugs-gemini-test-'));
fs.mkdirSync(path.join(tmpRoot, 'projects'), { recursive: true });
process.chdir(tmpRoot);

process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.FREE_LLM_API_KEY = '';
delete process.env.GEMINI_API_KEY;
delete process.env.GROQ_API_KEY;
delete process.env.OPENROUTER_API_KEY;

// Fake pinned `tsc` at tmpRoot/node_modules/@typescript/native/bin/tsc
// (audit pass3: runDebugErrorAnalysis / runLazyCodex run the pinned
// repo tsc, never npx/project-local) so the runs are fast and
// deterministic: it exits 0 and records the cwd it ran in, proving
// which directory was checked.
const tscCwdLog = path.join(tmpRoot, 'tsc-cwd.log');
const fakeTscDir = path.join(tmpRoot, 'node_modules', '@typescript', 'native', 'bin');
fs.mkdirSync(fakeTscDir, { recursive: true });
fs.writeFileSync(
  path.join(fakeTscDir, 'tsc'),
  `#!/bin/sh\npwd > "${tscCwdLog}"\nexit 0\n`,
  'utf-8',
);
fs.chmodSync(path.join(fakeTscDir, 'tsc'), 0o755);

const { checkProjectImportsAndTypes, clearProjectCheckCache } = await import('../projectTypeCheck.ts');
const { executeServerTool, runDebugErrorAnalysis, runLazyCodex, runOmoCoordinate, execTimedOut, installedVersionSatisfies, normalizePackageSpecs, clearTscRunCache } = await import('../geminiService.ts');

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

try {
  // 1. Timeout-vs-error distinction (M12/L9/M13): the discriminator itself.
  await check('execTimedOut separates timeout kills from real errors', () => {
    assert.equal(execTimedOut({ killed: true, signal: 'SIGTERM', code: null }), true);
    assert.equal(execTimedOut({ code: 'ETIMEDOUT' }), true);
    assert.equal(execTimedOut({ killed: true, signal: 'SIGKILL', code: null }), true);
    assert.equal(execTimedOut(new Error('Command failed: tsc --noEmit exited with code 1')), false);
    assert.equal(execTimedOut({ code: 1, stdout: 'src/App.tsx(3,5): error TS2322', stderr: '' }), false);
    assert.equal(execTimedOut({ code: 2, message: 'error TS2307: Cannot find module' }), false);
    assert.equal(execTimedOut(null), false);
    // Audit #14: the timedOut marker stamped by the exec wrappers
    // decides first — a SIGTERM kill that arrived before the timeout
    // window elapsed is an external kill, not a timeout.
    assert.equal(execTimedOut({ killed: true, signal: 'SIGTERM', code: null, timedOut: false }), false);
    assert.equal(execTimedOut({ killed: true, signal: 'SIGTERM', code: null, timedOut: true }), true);
    assert.equal(execTimedOut({ code: 1, timedOut: false }), false);
  });

  // 2. H2: OmO planner failure is reported honestly, nothing fabricated.
  await check('runOmoCoordinate reports planner failure instead of fabricating a design', async () => {
    const steps: Array<Record<string, unknown>> = [];
    const res = await runOmoCoordinate('Build a tea-shop site', undefined, ['Architect', 'Executor', 'Reviewer'], {
      sessionId: 'omo-sess',
      onAgentStep: (s) => { steps.push(s as unknown as Record<string, unknown>); },
    }) as Record<string, unknown>;
    assert.equal(res.consensusStatus, 'planner_failed', `expected planner_failed, got ${String(res.consensusStatus)}`);
    assert.match(String(res.handoffDirective), /Planner call failed/);
    assert.doesNotMatch(String(res.handoffDirective), /aligned on real file edits/);
    const phases = res.coordinationPhases as Array<Record<string, unknown>>;
    const arch = phases.find((p) => p.agent === 'Architect');
    const exec = phases.find((p) => p.agent === 'Executor');
    assert.equal(arch?.status, 'failed');
    assert.equal(exec?.status, 'failed');
    assert.match(String(arch?.output), /Planner call failed/);
    assert.doesNotMatch(String(arch?.output), /inspected/);
    assert.match(String(exec?.output), /Planner call failed/);
    const archSteps = steps.filter((s) => String(s.label).includes('Architect'));
    const execSteps = steps.filter((s) => String(s.label).includes('Executor'));
    const archStep = archSteps[archSteps.length - 1];
    const execStep = execSteps[execSteps.length - 1];
    assert.equal(archStep?.status, 'error');
    assert.equal(execStep?.status, 'error');
    assert.match(String(archStep?.label), /planner call failed/);
  });

  // 3. H3/M7: debug analysis resolves the session file and skips tsc for non-TS errors.
  await check('runDebugErrorAnalysis previews the session file and skips tsc for a runtime error', async () => {
    makeSession('dbg', { 'index.html': '<!doctype html><html><body>SESSION UNIQUE MARKER 7f3a</body></html>' });
    const res = await runDebugErrorAnalysis('The page fails to load', 'index.html', undefined, { sessionId: 'dbg' });
    assert.equal(res.tscStatus, 'skipped');
    assert.match(res.tscOutput, /do not appear to involve TypeScript/);
    assert.match(res.filePreview || '', /SESSION UNIQUE MARKER 7f3a/);
    assert.match(res.recommendation, /skipped/);
  });

  await check('runDebugErrorAnalysis reports a missing session project dir as skipped, not the repo verdict', async () => {
    const res = await runDebugErrorAnalysis('TS2322: Type string is not assignable to type number', 'src/App.tsx', undefined, { sessionId: 'no-such-session' });
    assert.equal(res.tscStatus, 'skipped');
    assert.match(res.tscOutput, /no session project directory/);
  });

  await check('runDebugErrorAnalysis runs tsc in the session project dir for a TS error', async () => {
    makeSession('dbg-ts', { 'src/App.tsx': 'export default function App() { return <div/>; }\n' });
    try { fs.unlinkSync(tscCwdLog); } catch { /* no prior log */ }
    const res = await runDebugErrorAnalysis('TS2322: Type string is not assignable to type number', 'src/App.tsx', undefined, { sessionId: 'dbg-ts' });
    assert.equal(res.tscStatus, 'passed');
    const ranCwd = fs.readFileSync(tscCwdLog, 'utf-8').trim();
    assert.equal(ranCwd, path.join(tmpRoot, 'projects', 'dbg-ts'));
  });

  await check('debug_error_analysis tool case threads the session through', async () => {
    const res = await executeServerTool('debug_error_analysis', { ErrorMessage: 'The page fails to load', TargetFile: 'index.html' }, undefined, { sessionId: 'dbg' }) as Record<string, unknown>;
    assert.equal(res.tscStatus, 'skipped');
    assert.match(String(res.filePreview || ''), /SESSION UNIQUE MARKER 7f3a/);
  });

  // 4. H4/M7/L9: lazycodex baseline runs in the session dir, skips honestly otherwise.
  await check('runLazyCodex skips honestly with no session project', async () => {
    const res = await runLazyCodex('Fix the bug', ['src/App.tsx']);
    assert.equal(res.verificationStatus, 'skipped');
    assert.match(res.compilerDiagnostics.output, /no session project directory/);
    assert.match(res.autonomousLoop[2], /skipped/);
    assert.doesNotMatch(res.autonomousLoop[2], /Diagnostics captured/);
  });

  await check('runLazyCodex skips when the task involves no TypeScript files', async () => {
    makeSession('lazy-html', { 'index.html': '<!doctype html><html><body>hi</body></html>' });
    const res = await runLazyCodex('Fix the layout', ['index.html'], 3, { sessionId: 'lazy-html' });
    assert.equal(res.verificationStatus, 'skipped');
    assert.match(res.compilerDiagnostics.output, /no TypeScript files/);
  });

  await check('runLazyCodex runs the baseline tsc in the session dir for TS targets', async () => {
    makeSession('lazy-ts', { 'src/App.tsx': 'export default function App() { return <div/>; }\n' });
    try { fs.unlinkSync(tscCwdLog); } catch { /* no prior log */ }
    const res = await runLazyCodex('Fix the types', ['src/App.tsx'], 3, { sessionId: 'lazy-ts' });
    assert.equal(res.verificationStatus, 'clean');
    assert.match(res.autonomousLoop[2], /PASSED/);
    const ranCwd = fs.readFileSync(tscCwdLog, 'utf-8').trim();
    assert.equal(ranCwd, path.join(tmpRoot, 'projects', 'lazy-ts'));
  });

  // 5. M11: figma_import fails honestly instead of claiming specs were loaded.
  await check('figma_import returns a not-implemented error and loads nothing', async () => {
    const res = await executeServerTool('figma_import', { componentName: 'Hero', designSpecs: { color: 'red' } }, undefined, { sessionId: 'fig-sess' }) as Record<string, unknown>;
    assert.equal(res.success, false);
    assert.match(String(res.error), /not implemented/i);
    assert.match(String(res.error), /no Figma specifications were loaded/);
  });

  // 6. M10: webFetch direct-fetch branch reports HTTP errors as failure.
  // Jina blocks httpbin.org (403), so the direct fetch runs and gets a 404.
  await check('webFetch reports an HTTP 404 as success:false, not an error page as content', async () => {
    const res = await executeServerTool('webFetch', { url: 'https://httpbin.org/status/404' }, undefined, { sessionId: 'fetch-sess' }) as Record<string, unknown>;
    assert.equal(res.success, false, `expected success:false, got ${JSON.stringify(res)}`);
    assert.equal(res.data, undefined);
    if (typeof res.error === 'string' && res.error.includes('HTTP')) {
      assert.match(res.error, /404/);
    }
  });

  // 7. L8: "verified 0 files cleanly" becomes "nothing to check".
  await check('compile_applet/lint_applet report nothing to check when only config files exist', async () => {
    makeSession('cfg-only', { 'vite.config.ts': 'export default {};\n' });
    const compile = await executeServerTool('compile_applet', {}, undefined, { sessionId: 'cfg-only' }) as Record<string, unknown>;
    assert.equal(compile.success, true);
    assert.match(String(compile.message), /nothing to check/i);
    assert.doesNotMatch(String(compile.message), /verified 0 files/);
    const lint = await executeServerTool('lint_applet', {}, undefined, { sessionId: 'cfg-only' }) as Record<string, unknown>;
    assert.equal(lint.success, true);
    assert.match(String(lint.message), /nothing to (check|lint)/i);
    assert.doesNotMatch(String(lint.message), /verified 0 files/);
  });

  // 8. M9/H7: per-turn type-check cache is shared and invalidated by edits.
  await check('checkProjectImportsAndTypes cache shares one result and invalidates on edit', async () => {
    clearProjectCheckCache();
    const dir = makeSession('cache-proj', {
      'package.json': JSON.stringify({ name: 'cache-proj', dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' } }),
      'src/App.tsx': 'import React from "react";\nexport default function App() { return <div/>; }\n',
    });
    const first = await checkProjectImportsAndTypes(dir);
    assert.equal(first.ok, true);
    const firstSnapshot = structuredClone(first);
    // R2-P2-S12-L7: cached results are handed out as copies, never by
    // reference — identity no longer proves the cache, so pin the new
    // contract: equal verdict, distinct object, and mutating the
    // first result cannot corrupt the cached verdict.
    first.issues.push({ file: 'x', code: 'FAKE', message: 'fake', category: 'type-error' });
    const second = await checkProjectImportsAndTypes(dir);
    assert.notEqual(second, first, 'cached result must be a copy, not the same object');
    assert.deepEqual(second, firstSnapshot, 'second call with unchanged files must return the cached verdict, uncorrupted by caller mutation');
    const lintThenCompile = await executeServerTool('lint_applet', {}, undefined, { sessionId: 'cache-proj' }) as Record<string, unknown>;
    assert.equal(lintThenCompile.success, true);
    // Edit a file to a verdict-changing state (missing import, bumped
    // mtime) — the cache must miss and recompute, not replay ok:true.
    const appPath = path.join(dir, 'src', 'App.tsx');
    fs.writeFileSync(appPath, 'import React from "react";\nimport Missing from "./missing-cache-probe";\nexport default function App() { return <div>{String(Missing)}</div>; }\n', 'utf-8');
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(appPath, later, later);
    const third = await checkProjectImportsAndTypes(dir);
    assert.notEqual(third, first, 'edited files must invalidate the cache');
    assert.equal(third.ok, false, 'edited files must be rechecked: the new missing import fails');
    assert.ok(third.issues.some((i) => i.message.includes('missing-cache-probe')), `recheck must name the missing import, got: ${JSON.stringify(third.issues)}`);
  });

  // 9. M6: installs skip when everything is already installed.
  await check('install_applet_package skips packages already declared and installed', async () => {
    makeSession('pkg-skip', {
      'package.json': JSON.stringify({ name: 'pkg-skip', dependencies: { react: '^19.0.0' } }),
      'node_modules/react/package.json': JSON.stringify({ name: 'react', version: '19.0.0' }),
    });
    const res = await executeServerTool('install_applet_package', { PackageNames: ['react'] }, undefined, { sessionId: 'pkg-skip' }) as Record<string, unknown>;
    assert.equal(res.success, true);
    assert.equal(res.skipped, true);
    assert.match(String(res.message), /skipping npm install/);
  });

  await check('install_applet_dependencies skips when node_modules exists and the lockfile matches', async () => {
    makeSession('deps-skip', {
      'package.json': JSON.stringify({ name: 'deps-skip', dependencies: { react: '^19.0.0' } }),
      'package-lock.json': JSON.stringify({ name: 'deps-skip', lockfileVersion: 3, packages: { '': { name: 'deps-skip', dependencies: { react: '^19.0.0' } } } }),
      'node_modules/react/package.json': JSON.stringify({ name: 'react', version: '19.0.0' }),
    });
    const res = await executeServerTool('install_applet_dependencies', { path: '.' }, undefined, { sessionId: 'deps-skip' }) as Record<string, unknown>;
    assert.equal(res.success, true);
    assert.equal(res.skipped, true);
    assert.match(String(res.message), /skipping npm install/);
  });

  // 10. L10: cloudsql_update_schema names the real path and says "exists", not "verified".
  await check('cloudsql_update_schema reports existence at the real path', async () => {
    const created = await executeServerTool('cloudsql_update_schema', { schemaPath: 'src/db/custom-schema.ts' }, undefined, { sessionId: 'schema-sess' }) as Record<string, unknown>;
    assert.equal(created.success, true);
    assert.match(String(created.message), /Initialized schema boilerplate in src\/db\/custom-schema\.ts/);
    const again = await executeServerTool('cloudsql_update_schema', { schemaPath: 'src/db/custom-schema.ts' }, undefined, { sessionId: 'schema-sess' }) as Record<string, unknown>;
    assert.equal(again.success, true);
    assert.match(String(again.message), /Schema file exists at src\/db\/custom-schema\.ts/);
    assert.doesNotMatch(String(again.message), /verified/);
  });

  // 12. Audit #3: crafted sessionId ('..' / '../..') must not re-point
  // tsc at the repo root — the session dir is rejected, the check is
  // skipped, and the fake tsc on PATH never runs at all.
  await check('crafted sessionId .. / ../.. never runs tsc at the repo root', async () => {
    try { fs.unlinkSync(tscCwdLog); } catch { /* no prior log */ }
    const res = await runDebugErrorAnalysis('TS2322: Type string is not assignable to type number', 'src/App.tsx', undefined, { sessionId: '..' });
    assert.equal(res.tscStatus, 'skipped');
    assert.match(res.tscOutput, /no session project directory/);
    assert.equal(fs.existsSync(tscCwdLog), false, 'tsc must not have run for sessionId ".."');
    const res2 = await runDebugErrorAnalysis('TS2322: Type string is not assignable to type number', 'src/App.tsx', undefined, { sessionId: '../..' });
    assert.equal(res2.tscStatus, 'skipped');
    assert.equal(fs.existsSync(tscCwdLog), false, 'tsc must not have run for sessionId "../.."');
    const lazy = await runLazyCodex('Fix the types', ['src/App.tsx'], 3, { sessionId: '..' });
    assert.equal(lazy.verificationStatus, 'skipped');
    assert.equal(fs.existsSync(tscCwdLog), false, 'tsc must not have run via runLazyCodex for sessionId ".."');
  });

  // 13. Audit #2: version-aware install_applet_package skip.
  await check('installedVersionSatisfies compares the requested range against the installed version', () => {
    assert.equal(installedVersionSatisfies('react@19', '18.3.1'), false);
    assert.equal(installedVersionSatisfies('react@19', '19.3.1'), true);
    assert.equal(installedVersionSatisfies('react@^19.0.0', '19.3.1'), true);
    assert.equal(installedVersionSatisfies('react@^19.0.0', '18.3.1'), false);
    assert.equal(installedVersionSatisfies('react@^18.0.0', '18.3.1'), true);
    assert.equal(installedVersionSatisfies('react@~18.3.0', '18.3.1'), true);
    assert.equal(installedVersionSatisfies('react@~18.3.0', '18.4.0'), false);
    assert.equal(installedVersionSatisfies('react@>=18 <19', '18.3.1'), true);
    assert.equal(installedVersionSatisfies('react@18.3.1', '18.3.1'), true);
    assert.equal(installedVersionSatisfies('react', '18.3.1'), true);
    // A dist-tag is not verifiable locally — it must never skip.
    assert.equal(installedVersionSatisfies('react@latest', '19.3.1'), false);
    // Audit #2 F5: `||` alternatives — any side may satisfy.
    assert.equal(installedVersionSatisfies('react@^18 || ^19', '18.3.1'), true);
    assert.equal(installedVersionSatisfies('react@^18 || ^19', '19.3.1'), true);
    assert.equal(installedVersionSatisfies('react@^18 || ^19', '20.0.0'), false);
    assert.equal(installedVersionSatisfies('react@^18 || ^19', '17.0.2'), false);
    // Audit #2 F5: `*` / `x` wildcards — any installed version satisfies.
    assert.equal(installedVersionSatisfies('react@*', '19.3.1'), true);
    assert.equal(installedVersionSatisfies('react@x', '18.3.1'), true);
    assert.equal(installedVersionSatisfies('react@19.x', '19.3.1'), true);
    assert.equal(installedVersionSatisfies('react@19.x', '18.3.1'), false);
    assert.equal(installedVersionSatisfies('react@19.*', '19.0.0'), true);
    // Caret on 0.0.x only allows the exact patch.
    assert.equal(installedVersionSatisfies('react@^0.0.3', '0.0.3'), true);
    assert.equal(installedVersionSatisfies('react@^0.0.3', '0.0.4'), false);
    // Scoped packages split on the LAST '@'.
    assert.equal(installedVersionSatisfies('@scope/pkg@^2.0.0', '2.1.0'), true);
    assert.equal(installedVersionSatisfies('@scope/pkg@^2.0.0', '1.9.9'), false);
    // Fail-closed: URLs, file:/git: specs, other dist-tags and hyphen
    // ranges are never verifiable locally — they must run a real install.
    assert.equal(installedVersionSatisfies('react@https://example.com/react.tgz', '19.3.1'), false);
    assert.equal(installedVersionSatisfies('react@file:../local-react', '19.3.1'), false);
    assert.equal(installedVersionSatisfies('react@git+https://github.com/facebook/react.git', '19.3.1'), false);
    assert.equal(installedVersionSatisfies('react@beta', '19.3.1'), false);
    assert.equal(installedVersionSatisfies('react@18.0.0 - 19.0.0', '18.3.1'), false);
  });

  await check('install_applet_package react@19 with react@18 installed must NOT skip', async () => {
    makeSession('pkg-ver', {
      'package.json': JSON.stringify({ name: 'pkg-ver', dependencies: { react: '^18.0.0' } }),
      'node_modules/react/package.json': JSON.stringify({ name: 'react', version: '18.3.1' }),
    });
    const res = await executeServerTool('install_applet_package', { PackageNames: ['react@19'] }, undefined, { sessionId: 'pkg-ver' }) as Record<string, unknown>;
    assert.notEqual(res.skipped, true, `react@19 must not be reported already-installed when 18.3.1 is installed, got ${JSON.stringify(res)}`);
    assert.equal(res.success, true, `the real install should land react@19, got ${JSON.stringify(res)}`);
    const installed = JSON.parse(fs.readFileSync(path.join(tmpRoot, 'projects', 'pkg-ver', 'node_modules', 'react', 'package.json'), 'utf-8')) as Record<string, unknown>;
    assert.match(String(installed.version), /^19\./, `installed react must now be 19.x, got ${String(installed.version)}`);
  });

  // 14. Audit #4: install_applet_dependencies must not skip when a
  // declared dependency is missing from node_modules.
  await check('install_applet_dependencies with a declared dep missing from node_modules must NOT skip', async () => {
    makeSession('deps-missing', {
      'package.json': JSON.stringify({ name: 'deps-missing', dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' } }),
      'package-lock.json': JSON.stringify({ name: 'deps-missing', lockfileVersion: 3, packages: { '': { name: 'deps-missing', dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' } } } }),
      'node_modules/react/package.json': JSON.stringify({ name: 'react', version: '19.0.0' }),
    });
    const res = await executeServerTool('install_applet_dependencies', { path: '.' }, undefined, { sessionId: 'deps-missing' }) as Record<string, unknown>;
    assert.notEqual(res.skipped, true, `missing react-dom must not be reported already-installed, got ${JSON.stringify(res)}`);
    assert.equal(res.success, true, `the real install should install the missing dep, got ${JSON.stringify(res)}`);
    assert.equal(fs.existsSync(path.join(tmpRoot, 'projects', 'deps-missing', 'node_modules', 'react-dom', 'package.json')), true);
  });

  // BVF §2: normalizePackageSpecs unit tests — space/comma-joined
  // elements, ranges, scoped names, tags, and the rejection list.
  await check('normalizePackageSpecs splits packed elements and validates ranges', () => {
    // The exact log input: two specs packed into one element.
    assert.deepEqual(
      normalizePackageSpecs(['react-router-dom@6.22.3 lucide-react@^0.344.0']),
      { valid: ['react-router-dom@6.22.3', 'lucide-react@^0.344.0'], invalid: [] },
    );
    assert.deepEqual(normalizePackageSpecs(['react, react-dom']), { valid: ['react', 'react-dom'], invalid: [] });
    assert.deepEqual(normalizePackageSpecs(['react , react-dom@19']), { valid: ['react', 'react-dom@19'], invalid: [] });
    // A single string is wrapped first (string-vs-array ambiguity).
    assert.deepEqual(normalizePackageSpecs('react lucide-react'), { valid: ['react', 'lucide-react'], invalid: [] });
    // Ranges: caret / tilde / comparators / || alternatives / tags /
    // wildcards — the grammar satisfiesComparatorSet understands.
    assert.deepEqual(normalizePackageSpecs(['react@^19.0.0']), { valid: ['react@^19.0.0'], invalid: [] });
    assert.deepEqual(normalizePackageSpecs(['react@~18.3.0']), { valid: ['react@~18.3.0'], invalid: [] });
    assert.deepEqual(normalizePackageSpecs(['react@>=18 <19']), { valid: ['react@>=18 <19'], invalid: [] });
    assert.deepEqual(normalizePackageSpecs(['react@^18 || ^19']), { valid: ['react@^18 || ^19'], invalid: [] });
    assert.deepEqual(normalizePackageSpecs(['react@^18||^19']), { valid: ['react@^18||^19'], invalid: [] });
    assert.deepEqual(normalizePackageSpecs(['react@latest', 'react@beta', 'react@next']), { valid: ['react@latest', 'react@beta', 'react@next'], invalid: [] });
    assert.deepEqual(normalizePackageSpecs(['react@*', 'react@19.x', 'react@19.*']), { valid: ['react@*', 'react@19.x', 'react@19.*'], invalid: [] });
    assert.deepEqual(normalizePackageSpecs(['react@19.0.0-beta.1']), { valid: ['react@19.0.0-beta.1'], invalid: [] });
    // Scoped names (with and without a range) and exact pins.
    assert.deepEqual(normalizePackageSpecs(['@scope/pkg@^2.0.0']), { valid: ['@scope/pkg@^2.0.0'], invalid: [] });
    assert.deepEqual(normalizePackageSpecs(['@scope/pkg']), { valid: ['@scope/pkg'], invalid: [] });
    assert.deepEqual(normalizePackageSpecs(['react@19', 'react-dom']), { valid: ['react@19', 'react-dom'], invalid: [] });
    // Empties are dropped; non-strings and non-arrays are invalid/empty.
    assert.deepEqual(normalizePackageSpecs(['', '  ', 'react']), { valid: ['react'], invalid: [] });
    assert.deepEqual(normalizePackageSpecs(['react', 42 as unknown as string]), { valid: ['react'], invalid: ['42'] });
    assert.deepEqual(normalizePackageSpecs(null), { valid: [], invalid: [] });
    // Rejection list: shell metachars, flags, URLs, file:/git: specs,
    // hyphen ranges. Note 'rm' inside `x; rm -rf /` is a valid name on
    // its own — the call is still rejected by the executor because the
    // token list is mixed (see the still-invalid checks).
    assert.deepEqual(normalizePackageSpecs(['x; rm -rf /']), { valid: ['rm'], invalid: ['x;', '-rf', '/'] });
    assert.deepEqual(normalizePackageSpecs(['--ignore-scripts']), { valid: [], invalid: ['--ignore-scripts'] });
    assert.deepEqual(normalizePackageSpecs(['react@file:../x']), { valid: [], invalid: ['react@file:../x'] });
    assert.deepEqual(normalizePackageSpecs(['react@https://example.com/react.tgz']), { valid: [], invalid: ['react@https://example.com/react.tgz'] });
    assert.deepEqual(normalizePackageSpecs(['react@git+https://github.com/facebook/react.git']), { valid: [], invalid: ['react@git+https://github.com/facebook/react.git'] });
    assert.deepEqual(normalizePackageSpecs(['$(rm -rf /)']), { valid: [], invalid: ['$(rm', '-rf', '/)'] });
    assert.deepEqual(normalizePackageSpecs(['react@18.0.0 - 19.0.0']), { valid: ['react@18.0.0', '19.0.0'], invalid: ['-'] });
    assert.deepEqual(normalizePackageSpecs(['react@^18 | ^19']), { valid: ['react@^18'], invalid: ['|', '^19'] });
    // BVF audit HIGH (2026-12-06 ~06:45): npm flag injection — the base
    // regex ACCEPTED leading-dash strings, so `--global`, `--prefix`
    // etc. reached npm as options (`--global` redirects the install to
    // the global prefix, `--prefix` consumes the next argv element).
    // Every flag form must be rejected by the leading-`-` rule.
    const flags = ['--global', '--prefix', '--foreground-scripts', '--force', '--legacy-peer-deps', '--dry-run', '--save-exact', '--omit', '--no-save', '--audit', '--fund', '--yes'];
    assert.deepEqual(normalizePackageSpecs(flags), { valid: [], invalid: flags });
    // A flag packed with a real package is a mixed call — also rejected.
    assert.deepEqual(normalizePackageSpecs(['react --prefix /tmp/x']), { valid: ['react'], invalid: ['--prefix', '/tmp/x'] });
  });

  // BVF §2 verification 1: regression test with the exact log input.
  await check('install_applet_package accepts the log input packed in one element and preserves ranges', async () => {
    // React 18 (not 19): lucide-react@0.344.0's peer range is
    // ^16.5.1 || ^17.0.0 || ^18.0.0 — it predates React 19, so a
    // React-19 fixture makes npm fail ERESOLVE before any code under
    // test is reached. (The live session's bare-name installs fetched
    // latest lucide-react, which does support React 19.)
    makeSession('pkg-packed', {
      'package.json': JSON.stringify({ name: 'pkg-packed', dependencies: { react: '^18.3.1', 'react-dom': '^18.3.1' } }),
      'src/App.tsx': 'import { BrowserRouter } from "react-router-dom";\nimport { Search } from "lucide-react";\nexport default function App() { return <BrowserRouter><Search /></BrowserRouter>; }\n',
    });
    const res = await executeServerTool('install_applet_package', { PackageNames: ['react-router-dom@6.22.3 lucide-react@^0.344.0'] }, undefined, { sessionId: 'pkg-packed' }) as Record<string, unknown>;
    assert.equal(res.success, true, `packed install must succeed, got ${JSON.stringify(res)}`);
    assert.notEqual(res.skipped, true, 'packed install must run npm, not skip');
    assert.doesNotMatch(String(res.error || ''), /Invalid package name/);
    const rrd = JSON.parse(fs.readFileSync(path.join(tmpRoot, 'projects', 'pkg-packed', 'node_modules', 'react-router-dom', 'package.json'), 'utf-8')) as Record<string, unknown>;
    assert.equal(rrd.version, '6.22.3', `react-router-dom must land at the pinned 6.22.3, got ${String(rrd.version)}`);
    const lucide = JSON.parse(fs.readFileSync(path.join(tmpRoot, 'projects', 'pkg-packed', 'node_modules', 'lucide-react', 'package.json'), 'utf-8')) as Record<string, unknown>;
    assert.match(String(lucide.version), /^0\.344\./, `lucide-react must satisfy ^0.344.0, got ${String(lucide.version)}`);
    const declared = JSON.parse(fs.readFileSync(path.join(tmpRoot, 'projects', 'pkg-packed', 'package.json'), 'utf-8')) as Record<string, unknown>;
    const deps = (declared.dependencies ?? {}) as Record<string, unknown>;
    assert.ok(deps['react-router-dom'], 'package.json must declare react-router-dom');
    assert.ok(deps['lucide-react'], 'package.json must declare lucide-react');
  });

  // BVF §2 verification 1 (step 2): malformed-garbage call falls back
  // to derivation and installs the project's unlisted imports.
  await check('install_applet_package with unsalvageable names derives the unlisted imports instead', async () => {
    makeSession('pkg-derive', {
      'package.json': JSON.stringify({ name: 'pkg-derive', dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' } }),
      'src/App.tsx': 'import { BrowserRouter } from "react-router-dom";\nimport { Search } from "lucide-react";\nexport default function App() { return <BrowserRouter><Search /></BrowserRouter>; }\n',
    });
    const res = await executeServerTool('install_applet_package', { PackageNames: [';;;', '---'] }, undefined, { sessionId: 'pkg-derive' }) as Record<string, unknown>;
    assert.equal(res.success, true, `derivation fallback must succeed, got ${JSON.stringify(res)}`);
    assert.match(String(res.message), /derived from the project's unlisted imports/);
    assert.equal(fs.existsSync(path.join(tmpRoot, 'projects', 'pkg-derive', 'node_modules', 'react-router-dom', 'package.json')), true, 'react-router-dom must be installed by derivation');
    assert.equal(fs.existsSync(path.join(tmpRoot, 'projects', 'pkg-derive', 'node_modules', 'lucide-react', 'package.json')), true, 'lucide-react must be installed by derivation');
  });

  // BVF re-audit blocking fix #1: the unsalvageable-call derivation
  // fallback assigned derived values to stringPackages WITHOUT
  // re-validation, so a planted `import "--global"` reached npm's argv
  // as a flag (global install, session confinement broken). Derived
  // values must go through normalizePackageSpecs first, and a
  // flag-like derived token must fail the call closed — npm never runs.
  await check('install_applet_package derivation fallback rejects a planted flag import', async () => {
    makeSession('pkg-derive-flag', {
      'package.json': JSON.stringify({ name: 'pkg-derive-flag', dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' } }),
      'src/App.tsx': 'import "--global";\nimport { Search } from "lucide-react";\nexport default function App() { return <Search />; }\n',
    });
    const dir = path.join(tmpRoot, 'projects', 'pkg-derive-flag');
    const res = await executeServerTool('install_applet_package', { PackageNames: ['--global'] }, undefined, { sessionId: 'pkg-derive-flag' }) as Record<string, unknown>;
    assert.equal(res.success, undefined, `expected no success, got ${JSON.stringify(res)}`);
    assert.match(String(res.error), /Invalid package name '--global'/);
    assert.match(String(res.error), /one package per PackageNames element/);
    assert.equal(fs.existsSync(path.join(dir, 'node_modules')), false, 'node_modules must not exist — npm must not have run');
    assert.equal(fs.existsSync(path.join(dir, 'package-lock.json')), false, 'package-lock.json must not exist — npm must not have run');
  });

  // Same fallback, all-invalid derivation: every derived token is a
  // flag, so there is nothing salvageable — the call must still fail
  // closed naming the derived flag, not fall through to npm.
  await check('install_applet_package derivation fallback rejects an all-flag derivation', async () => {
    makeSession('pkg-derive-allflag', {
      'package.json': JSON.stringify({ name: 'pkg-derive-allflag', dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' } }),
      'src/App.tsx': 'import "--global";\nimport "--prefix";\nexport default function App() { return <div/>; }\n',
    });
    const dir = path.join(tmpRoot, 'projects', 'pkg-derive-allflag');
    const res = await executeServerTool('install_applet_package', { PackageNames: [';;;'] }, undefined, { sessionId: 'pkg-derive-allflag' }) as Record<string, unknown>;
    assert.equal(res.success, undefined, `expected no success, got ${JSON.stringify(res)}`);
    assert.match(String(res.error), /Invalid package name '--(global|prefix)'/);
    assert.equal(fs.existsSync(path.join(dir, 'node_modules')), false, 'node_modules must not exist — npm must not have run');
    assert.equal(fs.existsSync(path.join(dir, 'package-lock.json')), false, 'package-lock.json must not exist — npm must not have run');
  });

  // BVF §2 verification 1 (step 3): still-invalid calls are rejected
  // without npm running. The session has no unlisted imports, so the
  // step-2 derivation is empty and the improved error is returned.
  // Includes the audit flag-injection list (BVF audit HIGH ~06:45):
  // every leading-dash flag must be rejected, npm never runs.
  for (const badInput of ['x; rm -rf /', '--ignore-scripts', 'react@file:../x', '--global', '--prefix', '--foreground-scripts', '--force', '--legacy-peer-deps', '--dry-run', '--save-exact', '--omit', '--no-save', '--audit', '--fund', '--yes']) {
    await check(`install_applet_package rejects '${badInput}' without running npm`, async () => {
      const sessionId = `pkg-bad-${badInput.replace(/[^a-z0-9]+/gi, '-')}`;
      const pkgJson = JSON.stringify({ name: sessionId, dependencies: { react: '^19.0.0' } });
      makeSession(sessionId, {
        'package.json': pkgJson,
        'src/App.tsx': 'import React from "react";\nexport default function App() { return <div/>; }\n',
      });
      const dir = path.join(tmpRoot, 'projects', sessionId);
      const res = await executeServerTool('install_applet_package', { PackageNames: [badInput] }, undefined, { sessionId }) as Record<string, unknown>;
      assert.equal(res.success, undefined, `expected no success for '${badInput}', got ${JSON.stringify(res)}`);
      assert.match(String(res.error), /Invalid package name/);
      assert.match(String(res.error), /one package per PackageNames element/);
      assert.equal(fs.readFileSync(path.join(dir, 'package.json'), 'utf-8'), pkgJson, 'package.json must be untouched — npm must not have run');
      assert.equal(fs.existsSync(path.join(dir, 'node_modules')), false, 'node_modules must not exist — npm must not have run');
      assert.equal(fs.existsSync(path.join(dir, 'package-lock.json')), false, 'package-lock.json must not exist — npm must not have run');
    });
  }

  // 15. Audit #11a: tscRunCache compile↔lint sharing. A same-size edit
  // with the mtime restored keeps the fingerprint identical — lint must
  // reuse compile's cached verdict (success) even though the file now
  // has a type error. R2-P1-S12-L1 superseded the small-file version of
  // this setup: files <= 1 MiB are now content-hashed, so such an edit
  // DOES change the fingerprint (pinned by test-bg-compile-fix L1).
  // Files over 1 MiB still fingerprint by mtime/size only, so pad past
  // that bound to keep distinguishing cache reuse from a re-run.
  await check('lint_applet reuses compile_applet cached tsc verdict when nothing changed', async () => {
    clearTscRunCache();
    const pad = `//${'x'.repeat(1_100_000)}\n`;
    const dir = makeSession('tsc-cache', {
      'package.json': JSON.stringify({ name: 'tsc-cache', dependencies: {} }),
      'package-lock.json': JSON.stringify({ name: 'tsc-cache', lockfileVersion: 3, packages: { '': { name: 'tsc-cache', dependencies: {} } } }),
      'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, target: 'es2020', module: 'esnext', moduleResolution: 'bundler' }, include: ['src'] }),
      'src/index.ts': `${pad}const a: number = 1;\nexport default a;\n`,
      'node_modules/.package-lock.json': '{}',
    });
    const compile = await executeServerTool('compile_applet', {}, undefined, { sessionId: 'tsc-cache' }) as Record<string, unknown>;
    assert.equal(compile.success, true, `compile should pass on the clean file, got ${JSON.stringify(compile)}`);
    // Same-size type error ('number' -> 'string', 6 chars each) with
    // the mtime pinned to the same round value it had at compile time:
    // the padded file is over the 1 MiB content-hash bound, so its
    // fingerprint is mtime/size, unchanged, and the cached verdict must
    // be reused. (Pinning to a round ms value matters — restoring the
    // original sub-ms mtime would drift by <1ms and change the
    // fingerprint.)
    const idxPath = path.join(dir, 'src', 'index.ts');
    const fixedTime = new Date(1700000000000);
    fs.utimesSync(idxPath, fixedTime, fixedTime);
    // Re-run compile so the cached fingerprint is the pinned one.
    const compile2 = await executeServerTool('compile_applet', {}, undefined, { sessionId: 'tsc-cache' }) as Record<string, unknown>;
    assert.equal(compile2.success, true, `compile should pass on the clean file, got ${JSON.stringify(compile2)}`);
    fs.writeFileSync(idxPath, `${pad}const a: string = 1;\nexport default a;\n`, 'utf-8');
    fs.utimesSync(idxPath, fixedTime, fixedTime);
    const lint = await executeServerTool('lint_applet', {}, undefined, { sessionId: 'tsc-cache' }) as Record<string, unknown>;
    assert.equal(lint.success, true, `lint must reuse the cached compile verdict when the fingerprint is unchanged, got ${JSON.stringify(lint)}`);
  });

  // 16. Audit #5: a dependency change between compile and lint must
  // invalidate the cached verdict. Same setup as #15, but the lockfile
  // fingerprint is bumped too — lint must re-run tsc and fail on the
  // type error instead of returning the cached success.
  await check('install between compile and lint invalidates the cached tsc verdict', async () => {
    clearTscRunCache();
    const dir = makeSession('tsc-cache-inval', {
      'package.json': JSON.stringify({ name: 'tsc-cache-inval', dependencies: {} }),
      'package-lock.json': JSON.stringify({ name: 'tsc-cache-inval', lockfileVersion: 3, packages: { '': { name: 'tsc-cache-inval', dependencies: {} } } }),
      'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, target: 'es2020', module: 'esnext', moduleResolution: 'bundler' }, include: ['src'] }),
      'src/index.ts': 'const a: number = 1;\nexport default a;\n',
      'node_modules/.package-lock.json': '{}',
    });
    const compile = await executeServerTool('compile_applet', {}, undefined, { sessionId: 'tsc-cache-inval' }) as Record<string, unknown>;
    assert.equal(compile.success, true, `compile should pass on the clean file, got ${JSON.stringify(compile)}`);
    const idxPath = path.join(dir, 'src', 'index.ts');
    const st = fs.statSync(idxPath);
    fs.writeFileSync(idxPath, 'const a: string = 1;\nexport default a;\n', 'utf-8');
    fs.utimesSync(idxPath, st.atime, st.mtime);
    // Simulate an install: the lockfile fingerprint changes.
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(dir, 'package-lock.json'), later, later);
    fs.utimesSync(path.join(dir, 'node_modules', '.package-lock.json'), later, later);
    const lint = await executeServerTool('lint_applet', {}, undefined, { sessionId: 'tsc-cache-inval' }) as Record<string, unknown>;
    assert.equal(lint.success, false, `lint must re-run tsc after the dependency fingerprint changed and fail on the type error, got ${JSON.stringify(lint)}`);
  });

  // 17. Audit #5 (projectTypeCheck half): a lockfile-only change
  // invalidates the in-process check cache too.
  await check('checkProjectImportsAndTypes cache invalidates on a lockfile-only change', async () => {
    clearProjectCheckCache();
    const dir = makeSession('cache-inval', {
      'package.json': JSON.stringify({ name: 'cache-inval', dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' } }),
      'package-lock.json': JSON.stringify({ name: 'cache-inval', lockfileVersion: 3, packages: { '': { name: 'cache-inval', dependencies: { react: '^19.0.0' } }, 'node_modules/react': { version: '19.0.0' } } }),
      'src/App.tsx': 'import React from "react";\nexport default function App() { return <div/>; }\n',
    });
    const first = await checkProjectImportsAndTypes(dir);
    assert.equal(first.ok, true);
    const firstSnapshot = structuredClone(first);
    // R2-P2-S12-L7 copy contract (see the cache-shares check above).
    first.issues.push({ file: 'x', code: 'FAKE', message: 'fake', category: 'type-error' });
    const second = await checkProjectImportsAndTypes(dir);
    assert.notEqual(second, first, 'cached result must be a copy, not the same object');
    assert.deepEqual(second, firstSnapshot, 'unchanged files must return the cached verdict, uncorrupted by caller mutation');
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(dir, 'package-lock.json'), later, later);
    const third = await checkProjectImportsAndTypes(dir);
    assert.notEqual(third, first, 'a lockfile change must invalidate the cache');
    assert.deepEqual(third, firstSnapshot, 'recheck after a lockfile-only change returns the same verdict for the same files');
    assert.equal(third.ok, true);
  });

  // 18. Audit #1 (M18, geminiService half): focus_mode is an
  // instruction to the model only — no mode locked, no edit made.
  await check('focus_mode says it is an instruction only, no mode locked, no edit made', async () => {
    const res = await executeServerTool('focus_mode', { cssSelector: '.hero', editInstruction: 'make it red' }, undefined, { sessionId: 'focus-sess' }) as Record<string, unknown>;
    assert.equal(res.success, true);
    assert.match(String(res.message), /instruction.*to the model only/i);
    assert.match(String(res.message), /no focus mode was locked/i);
    assert.match(String(res.message), /no edit was made/i);
    assert.doesNotMatch(String(res.message), /locked onto selector/);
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
