// F2 — run_build / run_tests auto-install before running (2026-12-06).
//
// Run: npx tsx server/agent/__tests__/test-shop-install-before-build.ts (exit 0 = pass)
// No live services: fixture projects use tiny node stub scripts and
// `file:` stub packages (no real registry install, no network); the
// model endpoint is stubbed (env is blanked below).
//
// Covers:
//   A. run_build auto-installs on missing node_modules and succeeds.
//   B. run_tests auto-installs on the vitest noRunner path (missing
//      local vitest binary -> install once -> re-resolve -> run).
//   C. A second run on the same project M6-skips the reinstall (no
//      second auto-install note).
//   D. A failing install still surfaces honestly (success:false,
//      message names the automatic install failure).
//   E. Resumed-session fixture: package.json present, node_modules
//      absent -> run_build succeeds via auto-install.
//   F. ensureDepsInstalled directly: first call installs, second call
//      M6-skips (skipped:true).
import assert from 'node:assert';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;
// Repo convention: TMPDIR under home, never /tmp — child `npm install`
// processes inherit this.
const homeTmp = await fsp.mkdtemp(path.join(os.homedir(), 'tmp-wba-shop-install-'));
process.env.TMPDIR = homeTmp;

const tmp = await fsp.mkdtemp(path.join(os.homedir(), 'tmp-wba-shop-install-tests-'));
await fsp.mkdir(path.join(tmp, 'projects'), { recursive: true });
process.chdir(tmp);

const {
  executeServerTool,
  ensureDepsInstalled,
} = await import('../geminiService.ts');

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

type ToolResult = Record<string, unknown>;
async function tool(
  name: string,
  execCtx: Record<string, unknown>,
): Promise<ToolResult> {
  const out: unknown = await executeServerTool(name, {}, () => {}, execCtx);
  if (!out || typeof out !== 'object') throw new Error(`${name} returned non-object`);
  return out as ToolResult;
}

async function makeProject(
  sessionId: string,
  pkg: Record<string, unknown>,
  files: Record<string, string> = {},
): Promise<string> {
  const dir = path.join(tmp, 'projects', sessionId);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2), 'utf-8');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, content, 'utf-8');
  }
  return dir;
}

const BUILD_SCRIPT = `console.log('built dist/index.html');\n`;
const PASS_SCRIPT = `console.log('tests running');\nconsole.log('3 passed (3)');\n`;

// A local `file:` stub for the vitest package: npm installs it from
// disk (no registry, no network) and links its bin into
// node_modules/.bin/vitest, which is exactly what the noRunner path
// needs to re-resolve after the install.
async function makeVitestStub(): Promise<void> {
  const dir = path.join(tmp, 'projects', 'shop_vitest_no_nm', 'local-pkgs', 'vitest-stub');
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'package.json'), JSON.stringify({
    name: 'vitest', version: '1.0.0', bin: { vitest: './vitest.mjs' },
  }, null, 2), 'utf-8');
  await fsp.writeFile(path.join(dir, 'vitest.mjs'), '#!/usr/bin/env node\nconsole.log("Test Files  1 passed (1)");\nconsole.log("     Tests  3 passed (3)");\n', 'utf-8');
  await fsp.chmod(path.join(dir, 'vitest.mjs'), 0o755);
}

// ---------------------------------------------------------------- A. run_build
console.log('A — run_build auto-installs on missing node_modules:');
await check('run_build with no node_modules succeeds via auto-install', async () => {
  const dir = await makeProject('shop_build_no_nm', { scripts: { build: 'node ./build.mjs' } }, { 'build.mjs': BUILD_SCRIPT });
  assert.ok(!fs.existsSync(path.join(dir, 'node_modules')), 'fixture must start with no node_modules');
  const r = await tool('run_build', { sessionId: 'shop_build_no_nm' });
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(r.success, true, JSON.stringify(r));
  assert.equal(r.exitCode, 0);
  assert.ok(String(r.message).includes('auto-installed'), `message must say deps were auto-installed: ${String(r.message)}`);
  // A zero-dep `npm install` writes package-lock.json but creates NO
  // node_modules (there is nothing to put in it) — the lockfile is
  // the proof the install ran, not the dir.
  assert.ok(fs.existsSync(path.join(dir, 'package-lock.json')), 'auto-install must have written package-lock.json');
});

// ---------------------------------------------------------------- B. vitest noRunner
console.log('B — run_tests auto-installs on the vitest noRunner path:');
await check('vitest script + no node_modules installs the stub, re-resolves, and passes', async () => {
  await makeVitestStub();
  const dir = await makeProject('shop_vitest_no_nm', {
    scripts: { test: 'vitest' },
    devDependencies: { vitest: 'file:./local-pkgs/vitest-stub' },
  });
  assert.ok(!fs.existsSync(path.join(dir, 'node_modules')), 'fixture must start with no node_modules');
  const r = await tool('run_tests', { sessionId: 'shop_vitest_no_nm' });
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(r.success, true, JSON.stringify(r));
  assert.equal(r.passed, 3, JSON.stringify(r));
  assert.ok(String(r.command).includes('vitest'), `must run the local vitest, got ${String(r.command)}`);
  assert.ok(String(r.message).includes('auto-installed'), `message must say deps were auto-installed: ${String(r.message)}`);
});

// ---------------------------------------------------------------- C. M6 skip on 2nd run
console.log('C — second run M6-skips the reinstall:');
await check('second run_build on the same project does not auto-install again', async () => {
  const r = await tool('run_build', { sessionId: 'shop_build_no_nm' });
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(r.success, true, JSON.stringify(r));
  assert.ok(!String(r.message).includes('auto-installed'), `second run must M6-skip (no fresh install): ${String(r.message)}`);
});

// ---------------------------------------------------------------- D. failing install
console.log('D — failing install surfaces honestly:');
await check('run_build with an uninstallable dependency fails honestly naming the install', async () => {
  // A `file:` dep pointing at a path that does not exist fails `npm
  // install` immediately, offline — no registry round-trip.
  await makeProject('shop_install_fail', {
    scripts: { build: 'node ./build.mjs' },
    dependencies: { 'left-pad': 'file:./no-such-package-dir' },
  }, { 'build.mjs': BUILD_SCRIPT });
  const r = await tool('run_build', { sessionId: 'shop_install_fail' });
  assert.equal(r.success, false, JSON.stringify(r));
  assert.ok(String(r.message).includes('automatic install'), `message must name the automatic install failure: ${String(r.message)}`);
  assert.ok(String(r.message).toLowerCase().includes('failed'), `message must say the install failed: ${String(r.message)}`);
  assert.ok(!fs.existsSync(path.join(tmp, 'projects', 'shop_install_fail', 'node_modules', 'left-pad')), 'the bad dep must not be present');
});

// ---------------------------------------------------------------- E. resumed session
console.log('E — resumed-session fixture:');
await check('resumed session (package.json present, node_modules absent) builds via auto-install', async () => {
  // Resume restores files + budgets only — node_modules is ephemeral
  // by design (gitignored, excluded from zips/imports, disk wiped).
  // This fixture is exactly that shape: the shop project files are
  // all present, node_modules is gone, and run_build must still work.
  const dir = await makeProject('shop_resumed', {
    name: 'shop',
    scripts: { build: 'node ./build.mjs', test: 'node ./run-tests.mjs' },
  }, { 'build.mjs': BUILD_SCRIPT, 'run-tests.mjs': PASS_SCRIPT });
  assert.ok(fs.existsSync(path.join(dir, 'package.json')), 'resumed fixture must have package.json');
  assert.ok(!fs.existsSync(path.join(dir, 'node_modules')), 'resumed fixture must have no node_modules');
  const build = await tool('run_build', { sessionId: 'shop_resumed' });
  assert.equal(build.error, undefined, JSON.stringify(build));
  assert.equal(build.success, true, JSON.stringify(build));
  assert.ok(String(build.message).includes('auto-installed'), `build message must say deps were auto-installed: ${String(build.message)}`);
  const tests = await tool('run_tests', { sessionId: 'shop_resumed' });
  assert.equal(tests.error, undefined, JSON.stringify(tests));
  assert.equal(tests.success, true, JSON.stringify(tests));
  assert.equal(tests.passed, 3, JSON.stringify(tests));
});

// ---------------------------------------------------------------- F. helper directly
console.log('F — ensureDepsInstalled directly (M6 skip):');
await check('first call installs, second call M6-skips', async () => {
  const dir = await makeProject('shop_helper_m6', { scripts: { build: 'node ./build.mjs' } }, { 'build.mjs': BUILD_SCRIPT });
  const first = await ensureDepsInstalled(dir, 'shop_helper_m6');
  assert.equal(first.success, true, JSON.stringify(first));
  if (first.success) assert.equal(first.skipped, undefined, `first call must do a real install, got ${JSON.stringify(first)}`);
  const second = await ensureDepsInstalled(dir, 'shop_helper_m6');
  assert.equal(second.success, true, JSON.stringify(second));
  if (second.success) assert.equal(second.skipped, true, `second call must M6-skip, got ${JSON.stringify(second)}`);
});

summary();
