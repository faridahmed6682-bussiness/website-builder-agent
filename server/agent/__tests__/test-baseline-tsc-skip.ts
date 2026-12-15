// Reviewer baseline tsc skip (2026-12-05) — OmO Phase 3 in geminiService.ts.
//
// Before the fix the baseline ran UNCONDITIONALLY with `cwd: process.cwd()`
// (the site repo, not the session project) and reported ANY failure —
// including the 15s timeout — as "ISSUES FOUND". Covers:
//  (a) fresh/empty project dir skips the baseline (no tsc invocation,
//      status `skipped`, output names the skip);
//  (b) a project with only .html/.css/.js files skips the baseline;
//  (c) a project with .ts/.tsx files runs the baseline in the project
//      directory (assert the `cwd` passed to exec is the project dir,
//      not the server cwd);
//  (d) a timed-out tsc run reports a timeout, not "ISSUES FOUND";
//  (e) a missing tsc binary reports unavailable, not "ISSUES FOUND";
//  (f) real type errors still report "ISSUES FOUND" with a baseline;
//  (g) the local tsc binary is preferred over `npx tsc` (project-local
//      first, then the repo's own; `npx` only when neither exists);
//  (h) the session project dir is resolved safely — `..`, absolute
//      paths and other unsafe session ids resolve to null (skip), never
//      to a path outside `projects/`;
//  (i) a REAL local-tsc run (no mock) on a temp project: clean file
//      reports clean, broken file reports issues.
//  (j) H1: a NON-executable project-local tsc binary is never run — the
//      real exec falls through to the repo binary (clean, no
//      "ISSUES FOUND"), and the genuine exit-126 / "Permission denied"
//      error from a real exec classifies as unavailable (no baseline);
//  (k) L2: a symlinked session dir escaping `projects/` resolves to
//      null, while a symlink to a dir inside `projects/` resolves to
//      its real path;
//  (l) L6: a project dir that is a file skips, never throws;
//  (m) uppercase-only extensions (`.TS`/`.Tsx`) DO count as
//      TypeScript (R2-P3-S12-L5: extension matching is
//      case-insensitive — a `.TSX` file was invisible to every
//      walk). The baseline then follows the normal path (here:
//      no tsconfig, so unavailable, tsc never runs).
//  (n) H2: a project with `.ts` files but NO `tsconfig.json` reports
//      `unavailable` with no baseline and never runs tsc — the repo's
//      local tsc (TypeScript Native 7.x) prints its help text and
//      exits non-zero in such a dir, which the old code reported as
//      a polluted "ISSUES FOUND" baseline (clean AND broken files
//      alike). Real exec, no mock.
//
// Repo style: standalone `npx tsx server/agent/__tests__/test-baseline-tsc-skip.ts`,
// node:assert. Run from the repo root. No live services, no network:
// all file work happens in temp dirs, exec is mocked except for (i),
// which runs the repo's own local tsc binary.
import assert from 'node:assert';
import { exec } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

// Real exec (no mock) for the H1 exit-126 probe below.
const execReal = promisify(exec);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

process.env.SERVER_AUTH_TOKEN = 'test-token';
process.env.GITHUB_TOKEN = 'test-token';
process.env.RENDER_API_KEY = 'test-key';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';

// Chdir BEFORE importing — the agent modules resolve data paths at load.
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-baseline-tsc-'));
process.chdir(TMP_DIR);

const {
  resolveBaselineProjectDir,
  projectHasTypeScript,
  resolveLocalTscBin,
  runReviewerBaselineTsc,
  isBaselineTscTimeout,
  isBaselineTscUnavailable,
  BASELINE_TSC_TIMEOUT_MS,
} = await import('../geminiService.ts');

// Same shape as the exported BaselineTscExecFn (kept local: a `type`
// modifier is not allowed in a destructured dynamic import).
type MockExecFn = (command: string, opts: { cwd: string; timeout: number }) => Promise<{ stdout: string; stderr: string }>;

// --- Fixtures ---------------------------------------------------------------
async function makeProject(name: string, files: Record<string, string>): Promise<string> {
  const dir = path.join(TMP_DIR, 'projects', name);
  await fs.mkdir(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf-8');
  }
  return dir;
}

const EMPTY_DIR = await makeProject('empty_session', {});
const HTML_ONLY_DIR = await makeProject('html_only', {
  'index.html': '<html><body>shop</body></html>\n',
  'style.css': 'body{}\n',
  'app.js': 'console.log("hi");\n',
});
const TS_DIR = await makeProject('ts_project', {
  // A tsconfig is required: without one the baseline reports
  // unavailable (H2) and the mock exec below would never run.
  'tsconfig.json': '{"compilerOptions":{"strict":true,"noEmit":true,"target":"es2020","module":"esnext","moduleResolution":"bundler"},"include":["src"]}\n',
  'src/app.ts': 'export const greeting: string = "hello";\n',
  'index.html': '<html></html>\n',
});
const TSX_DIR = await makeProject('tsx_project', {
  'tsconfig.json': '{"compilerOptions":{"strict":true,"noEmit":true,"target":"es2020","module":"esnext","moduleResolution":"bundler","jsx":"react-jsx"},"include":["src"]}\n',
  'src/App.tsx': 'export default function App() { return null; }\n',
});
// (n) H2 fixtures: `.ts` files but deliberately NO tsconfig.json.
const NO_TSCONFIG_CLEAN_DIR = await makeProject('no_tsconfig_clean', {
  'src/app.ts': 'export const greeting: string = "hello";\n',
});
const NO_TSCONFIG_BROKEN_DIR = await makeProject('no_tsconfig_broken', {
  'src/app.ts': 'export const greeting: string = 42;\n',
});
const NO_TSC_ROOT = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-baseline-no-tsc-'));

// --- Mock exec ---------------------------------------------------------------
interface ExecCall { command: string; cwd: string; timeout: number }
function makeMockExec(outcome: { stdout?: string; stderr?: string } | { error: unknown }): { calls: ExecCall[]; fn: MockExecFn } {
  const calls: ExecCall[] = [];
  const fn: MockExecFn = async (command, opts) => {
    await Promise.resolve();
    calls.push({ command, cwd: opts.cwd, timeout: opts.timeout });
    if ('error' in outcome) throw outcome.error;
    return { stdout: outcome.stdout ?? '', stderr: outcome.stderr ?? '' };
  };
  return { calls, fn };
}

function timeoutError(): Error {
  return Object.assign(new Error('Command failed: npx tsc --noEmit'), { killed: true, signal: 'SIGTERM', code: null });
}

// --- Checks ------------------------------------------------------------------
let checks = 0;
const failures: string[] = [];
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks++;
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (e) {
    failures.push(name);
    console.error(`FAIL - ${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

// (h) safe project-dir resolution ---------------------------------------------
await check('unsafe session ids resolve to null (no path escape)', async () => {
  for (const bad of ['..', '../..', '../../etc', '/etc/passwd', 'a/b', 'a b', 'a;b', '', 'sess/../../etc']) {
    assert.strictEqual(await resolveBaselineProjectDir(bad, TMP_DIR), null, `must reject ${JSON.stringify(bad)}`);
  }
  assert.strictEqual(await resolveBaselineProjectDir(undefined, TMP_DIR), null, 'undefined session id must resolve to null');
});

await check('safe session id resolves inside projects/', async () => {
  const dir = await makeProject('sess_1-ABC', {});
  assert.strictEqual(
    await resolveBaselineProjectDir('sess_1-ABC', TMP_DIR),
    dir,
  );
});

// (k) symlinked session dir ----------------------------------------------------
await check('symlinked session dir escaping projects/ resolves to null', async () => {
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-baseline-outside-'));
  await fs.writeFile(path.join(outside, 'app.ts'), 'export const x: number = 1;\n', 'utf-8');
  await fs.symlink(outside, path.join(TMP_DIR, 'projects', 'link_escape'));
  assert.strictEqual(await resolveBaselineProjectDir('link_escape', TMP_DIR), null);
});

await check('symlinked session dir inside projects/ resolves to its real path', async () => {
  const real = await makeProject('real_session', { 'src/app.ts': 'export const x: number = 1;\n' });
  await fs.symlink(real, path.join(TMP_DIR, 'projects', 'link_inside'));
  assert.strictEqual(await resolveBaselineProjectDir('link_inside', TMP_DIR), real);
});

// projectHasTypeScript ---------------------------------------------------------
await check('empty project dir has no TypeScript', async () => {
  assert.strictEqual(await projectHasTypeScript(EMPTY_DIR), false);
});

await check('html/css/js-only project has no TypeScript', async () => {
  assert.strictEqual(await projectHasTypeScript(HTML_ONLY_DIR), false);
});

await check('.ts file in a subdir counts as TypeScript', async () => {
  assert.strictEqual(await projectHasTypeScript(TS_DIR), true);
});

await check('.tsx file counts as TypeScript', async () => {
  assert.strictEqual(await projectHasTypeScript(TSX_DIR), true);
});

// (m) uppercase extensions count as TypeScript (R2-P3-S12-L5
// case-insensitive matching); with no tsconfig the baseline is
// unavailable and tsc still never runs.
await check('uppercase extensions only (.TS/.Tsx) count as TypeScript', async () => {
  const dir = await makeProject('upper_only', {
    'src/app.TS': 'export const x: number = 1;\n',
    'src/App.Tsx': 'export default function App() { return null; }\n',
  });
  assert.strictEqual(await projectHasTypeScript(dir), true);
  const mock = makeMockExec({});
  const result = await runReviewerBaselineTsc(dir, { execFn: mock.fn, repoRoot: NO_TSC_ROOT });
  assert.strictEqual(mock.calls.length, 0, 'tsc must not run without a tsconfig');
  assert.strictEqual(result.status, 'unavailable');
  assert.strictEqual(result.hasBaseline, false);
});

await check('.ts under node_modules does NOT count as TypeScript', async () => {
  const dir = await makeProject('nm_only', { 'node_modules/some-pkg/index.ts': 'export {};\n' });
  assert.strictEqual(await projectHasTypeScript(dir), false);
});

await check('missing project dir has no TypeScript', async () => {
  assert.strictEqual(await projectHasTypeScript(path.join(TMP_DIR, 'projects', 'does_not_exist')), false);
});

// (a) fresh/empty skips, no tsc invocation ------------------------------------
await check('fresh/empty project skips the baseline (no tsc invocation)', async () => {
  const mock = makeMockExec({});
  const result = await runReviewerBaselineTsc(EMPTY_DIR, { execFn: mock.fn, repoRoot: NO_TSC_ROOT });
  assert.strictEqual(mock.calls.length, 0, 'tsc must not run on a fresh project');
  assert.strictEqual(result.status, 'skipped');
  assert.strictEqual(result.hasBaseline, false);
  assert.strictEqual(result.command, null);
  assert.strictEqual(result.cwd, null);
  assert.ok(result.label.includes('skipped'), `label must name the skip: ${result.label}`);
  assert.ok(result.output.includes('no TypeScript in this project'), `output must name the skip: ${result.output}`);
});

await check('null project dir (no session) skips the baseline', async () => {
  const mock = makeMockExec({});
  const result = await runReviewerBaselineTsc(null, { execFn: mock.fn, repoRoot: NO_TSC_ROOT });
  assert.strictEqual(mock.calls.length, 0);
  assert.strictEqual(result.status, 'skipped');
  assert.ok(result.output.includes('no TypeScript in this project'));
});

// (l) a project dir that is a file skips, never throws -------------------------
await check('project dir that is a file skips the baseline, never throws', async () => {
  const filePath = path.join(TMP_DIR, 'projects', 'not_a_dir');
  await fs.writeFile(filePath, 'export const x: number = 1;\n', 'utf-8');
  const mock = makeMockExec({});
  const result = await runReviewerBaselineTsc(filePath, { execFn: mock.fn, repoRoot: NO_TSC_ROOT });
  assert.strictEqual(mock.calls.length, 0, 'tsc must not run when the project dir is a file');
  assert.strictEqual(result.status, 'skipped');
  assert.strictEqual(result.hasBaseline, false);
});

// (b) html/css/js-only skips ----------------------------------------------------
await check('html/css/js-only project skips the baseline (no tsc invocation)', async () => {
  const mock = makeMockExec({});
  const result = await runReviewerBaselineTsc(HTML_ONLY_DIR, { execFn: mock.fn, repoRoot: NO_TSC_ROOT });
  assert.strictEqual(mock.calls.length, 0, 'tsc must not run on a TypeScript-free project');
  assert.strictEqual(result.status, 'skipped');
  assert.strictEqual(result.hasBaseline, false);
  assert.ok(result.output.includes('no TypeScript in this project'));
});

// (c) .ts/.tsx present runs the baseline in the project dir ---------------------
await check('.ts project runs the baseline with cwd = the project dir', async () => {
  const mock = makeMockExec({});
  const result = await runReviewerBaselineTsc(TS_DIR, { execFn: mock.fn, repoRoot: NO_TSC_ROOT });
  assert.strictEqual(mock.calls.length, 1, 'tsc must run exactly once');
  assert.strictEqual(mock.calls[0].cwd, TS_DIR, 'cwd must be the session project dir');
  assert.notStrictEqual(mock.calls[0].cwd, process.cwd(), 'cwd must NOT be the server cwd');
  assert.ok(mock.calls[0].command.includes('tsc'), `command must invoke tsc: ${mock.calls[0].command}`);
  assert.strictEqual(mock.calls[0].timeout, BASELINE_TSC_TIMEOUT_MS, 'timeout stays at the 15s upper bound');
  assert.strictEqual(result.status, 'clean');
  assert.strictEqual(result.clean, true);
  assert.strictEqual(result.hasBaseline, true);
  assert.ok(result.output.includes('CLEAN'), `clean run must report CLEAN: ${result.output}`);
});

await check('.tsx project runs the baseline in the project dir', async () => {
  const mock = makeMockExec({});
  const result = await runReviewerBaselineTsc(TSX_DIR, { execFn: mock.fn, repoRoot: NO_TSC_ROOT });
  assert.strictEqual(mock.calls.length, 1);
  assert.strictEqual(mock.calls[0].cwd, TSX_DIR);
  assert.strictEqual(result.status, 'clean');
});

// (d) timeout is reported honestly ----------------------------------------------
await check('timed-out tsc reports a timeout, not ISSUES FOUND', async () => {
  const mock = makeMockExec({ error: timeoutError() });
  const result = await runReviewerBaselineTsc(TS_DIR, { execFn: mock.fn, repoRoot: NO_TSC_ROOT });
  assert.strictEqual(mock.calls.length, 1);
  assert.strictEqual(result.status, 'timeout');
  assert.strictEqual(result.hasBaseline, false, 'a timeout records no baseline');
  assert.ok(result.output.includes('timed out'), `output must name the timeout: ${result.output}`);
  assert.ok(!result.output.includes('ISSUES FOUND'), 'a timeout must never be labelled ISSUES FOUND');
  assert.ok(!result.label.includes('ISSUES FOUND'));
});

await check('message-only timeout is classified as a timeout', async () => {
  const mock = makeMockExec({ error: new Error('Command timed out after 15000ms') });
  const result = await runReviewerBaselineTsc(TS_DIR, { execFn: mock.fn, repoRoot: NO_TSC_ROOT });
  assert.strictEqual(result.status, 'timeout');
  assert.ok(!result.output.includes('ISSUES FOUND'));
});

await check('timeout predicate matches killed/SIGTERM/message, not plain errors', () => {
  assert.strictEqual(isBaselineTscTimeout(timeoutError()), true);
  assert.strictEqual(isBaselineTscTimeout(Object.assign(new Error('x'), { signal: 'SIGTERM' })), true);
  assert.strictEqual(isBaselineTscTimeout(new Error('Command timed out')), true);
  assert.strictEqual(isBaselineTscTimeout(new Error('Command failed: tsc exit 2')), false);
  assert.strictEqual(isBaselineTscTimeout({ code: 2, stdout: '', stderr: 'error TS2322' }), false);
});

// (e) tsc unavailable ------------------------------------------------------------
await check('missing tsc binary reports unavailable, not ISSUES FOUND', async () => {
  const mock = makeMockExec({ error: Object.assign(new Error('spawn tsc ENOENT'), { code: 'ENOENT' }) });
  const result = await runReviewerBaselineTsc(TS_DIR, { execFn: mock.fn, repoRoot: NO_TSC_ROOT });
  assert.strictEqual(result.status, 'unavailable');
  assert.strictEqual(result.hasBaseline, false);
  assert.ok(result.output.includes('unavailable'), `output must name the missing binary: ${result.output}`);
  assert.ok(!result.output.includes('ISSUES FOUND'));
});

await check('unavailable predicate matches ENOENT / exit 127 / exit 126 / Permission denied, not type errors', () => {
  assert.strictEqual(isBaselineTscUnavailable(Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })), true);
  assert.strictEqual(isBaselineTscUnavailable(Object.assign(new Error('Command failed'), { code: 127 })), true);
  assert.strictEqual(isBaselineTscUnavailable(Object.assign(new Error('Command failed: ".../tsc" --noEmit\n/bin/sh: 1: ".../tsc": Permission denied\n'), { code: 126, stderr: '/bin/sh: 1: ".../tsc": Permission denied\n' })), true);
  assert.strictEqual(isBaselineTscUnavailable(Object.assign(new Error('x'), { code: '126' })), true);
  assert.strictEqual(isBaselineTscUnavailable(Object.assign(new Error('open: EACCES: permission denied'), { code: 1 })), true);
  assert.strictEqual(isBaselineTscUnavailable(Object.assign(new Error('x'), { code: 2, stderr: 'error TS2322' })), false);
});

// (f) real type errors still report ISSUES FOUND ----------------------------------
await check('real type errors still report ISSUES FOUND with a baseline', async () => {
  const mock = makeMockExec({
    error: Object.assign(new Error('Command failed: npx tsc --noEmit'), {
      code: 2,
      stdout: '',
      stderr: 'src/app.ts(1,5): error TS2322: Type \'number\' is not assignable to type \'string\'.',
    }),
  });
  const result = await runReviewerBaselineTsc(TS_DIR, { execFn: mock.fn, repoRoot: NO_TSC_ROOT });
  assert.strictEqual(result.status, 'issues');
  assert.strictEqual(result.hasBaseline, true, 'real errors record a baseline for the post-edit comparison');
  assert.ok(result.output.includes('ISSUES FOUND'), `real errors must still report ISSUES FOUND: ${result.output}`);
  assert.ok(result.output.includes('TS2322'), 'the diagnostic must be carried into the output');
});

// (g) local binary preference -------------------------------------------------------
await check('OWNER turn: project-local tsc binary is preferred (audit pass3: owner only)', async () => {
  const dir = await makeProject('local_bin', {
    'tsconfig.json': '{"compilerOptions":{"strict":true,"noEmit":true,"target":"es2020","module":"esnext","moduleResolution":"bundler"},"include":["src"]}\n',
    'src/app.ts': 'export const x: number = 1;\n',
    'node_modules/.bin/tsc': '#!/bin/sh\necho fake-tsc\n',
  });
  // The fake binary must be executable to be a valid candidate: an
  // earlier version of this test wrote it mode 0644 (non-executable)
  // and, with a mocked exec, silently masked the H1 bug.
  await fs.chmod(path.join(dir, 'node_modules', '.bin', 'tsc'), 0o755);
  const mock = makeMockExec({});
  const result = await runReviewerBaselineTsc(dir, { execFn: mock.fn, repoRoot: NO_TSC_ROOT, allowProjectLocalTsc: true });
  assert.strictEqual(mock.calls.length, 1);
  assert.ok(mock.calls[0].command.startsWith(`"${path.join(dir, 'node_modules', '.bin', 'tsc')}"`), `must run the project-local binary: ${mock.calls[0].command}`);
  assert.ok(!mock.calls[0].command.startsWith('npx'), 'must not use npx when a local binary exists');
  assert.strictEqual(result.status, 'clean');
});

await check('pinned repo tsc binary is used when the project has none', async () => {
  const pinned = path.join(REPO_ROOT, 'node_modules', '@typescript', 'native', 'bin', 'tsc');
  const bin = await resolveLocalTscBin(TS_DIR, REPO_ROOT);
  assert.strictEqual(bin, pinned);
  const mock = makeMockExec({});
  await runReviewerBaselineTsc(TS_DIR, { execFn: mock.fn, repoRoot: REPO_ROOT });
  assert.ok(mock.calls[0].command.startsWith(`"${pinned}"`), `must run the pinned repo binary: ${mock.calls[0].command}`);
});

await check('NO npx fallback when no tsc exists anywhere (audit pass3: pinned path, honest unavailable)', async () => {
  assert.strictEqual(await resolveLocalTscBin(TS_DIR, NO_TSC_ROOT), null);
  const mock = makeMockExec({});
  await runReviewerBaselineTsc(TS_DIR, { execFn: mock.fn, repoRoot: NO_TSC_ROOT });
  assert.strictEqual(mock.calls[0].command, `"${path.join(NO_TSC_ROOT, 'node_modules', '@typescript', 'native', 'bin', 'tsc')}" --noEmit`);
  assert.ok(!mock.calls[0].command.startsWith('npx'), 'npx must never resolve a project-local tsc');
});

await check('non-executable project-local tsc is skipped by resolveLocalTscBin', async () => {
  const dir = await makeProject('nonexec_bin_resolve', {
    'src/app.ts': 'export const x: number = 1;\n',
    'node_modules/.bin/tsc': '#!/bin/sh\necho fake-tsc\n',
  });
  await fs.chmod(path.join(dir, 'node_modules', '.bin', 'tsc'), 0o644);
  assert.strictEqual(await resolveLocalTscBin(dir, NO_TSC_ROOT, { allowProjectLocal: true }), null, 'a non-executable binary must not be selected');
  assert.strictEqual(await resolveLocalTscBin(dir, REPO_ROOT, { allowProjectLocal: true }), path.join(REPO_ROOT, 'node_modules', '@typescript', 'native', 'bin', 'tsc'), 'must fall through to the pinned repo binary');
});

// (j) H1, real exec — the non-executable project-local binary is never
// run: the real exec falls through to the repo binary and reports a
// genuine clean baseline, never "ISSUES FOUND" from a permission
// failure. (hasBaseline is true here, correctly: the repo tsc really
// ran clean. The buggy outcome — a permission-denied failure recorded
// as a baseline — is covered by the exit-126 check below.)
await check('real exec: non-executable project-local tsc falls through to the repo binary (no ISSUES FOUND)', async () => {
  const dir = await makeProject('nonexec_bin', {
    // A tsconfig is required: the repo's local tsc (TypeScript Native
    // 7.x) prints its help text and exits non-zero in a dir without one.
    'tsconfig.json': '{"compilerOptions":{"strict":true,"noEmit":true,"target":"es2020","module":"esnext","moduleResolution":"bundler"},"include":["src"]}\n',
    'src/app.ts': 'export const x: number = 1;\n',
    'node_modules/.bin/tsc': '#!/bin/sh\necho fake-tsc\n',
  });
  await fs.chmod(path.join(dir, 'node_modules', '.bin', 'tsc'), 0o644);
  const result = await runReviewerBaselineTsc(dir, { repoRoot: REPO_ROOT });
  assert.ok(result.command !== null && result.command.startsWith(`"${path.join(REPO_ROOT, 'node_modules', '@typescript', 'native', 'bin', 'tsc')}"`), `must run the pinned repo binary, not the non-executable local one: ${result.command ?? 'null'}`);
  assert.strictEqual(result.status, 'clean', `expected clean, got ${result.status}: ${result.output}`);
  assert.ok(!result.output.includes('ISSUES FOUND'), `must never report ISSUES FOUND for a skipped non-executable binary: ${result.output}`);
});

await check('real exec: a non-executable binary fails with exit 126 / Permission denied and classifies as unavailable (no baseline)', async () => {
  const dir = await makeProject('nonexec_direct', {
    // A tsconfig is required: without one the baseline reports
    // unavailable (H2) before the mock exec runs, masking the
    // exit-126 classification this check is proving.
    'tsconfig.json': '{"compilerOptions":{"strict":true,"noEmit":true,"target":"es2020","module":"esnext","moduleResolution":"bundler"},"include":["src"]}\n',
    'src/app.ts': 'export const x: number = 1;\n',
    'node_modules/.bin/tsc': '#!/bin/sh\necho fake-tsc\n',
  });
  const bin = path.join(dir, 'node_modules', '.bin', 'tsc');
  await fs.chmod(bin, 0o644);
  let caught: unknown;
  try {
    await execReal(`"${bin}" --noEmit`, { cwd: dir, timeout: 10000 });
  } catch (err: unknown) {
    caught = err;
  }
  assert.ok(caught, 'running a non-executable binary must fail');
  assert.strictEqual(isBaselineTscUnavailable(caught), true, `exit-126 / Permission denied must classify as unavailable: ${caught instanceof Error ? caught.message : 'non-Error thrown value'}`);
  // The same genuine error through the baseline classifier reports
  // unavailable with no baseline — never "ISSUES FOUND".
  const mock = makeMockExec({ error: caught });
  const result = await runReviewerBaselineTsc(dir, { execFn: mock.fn, repoRoot: NO_TSC_ROOT });
  assert.strictEqual(result.status, 'unavailable');
  assert.strictEqual(result.hasBaseline, false, 'a permission-denied failure records no baseline');
  assert.ok(!result.output.includes('ISSUES FOUND'), `a permission-denied failure must never be labelled ISSUES FOUND: ${result.output}`);
});

// (i) real local-tsc runs, no mock ----------------------------------------------------
await check('real tsc run: clean project reports clean', async () => {
  const dir = await makeProject('real_clean', {
    'tsconfig.json': '{"compilerOptions":{"strict":true,"noEmit":true,"target":"es2020","module":"esnext","moduleResolution":"bundler"},"include":["src"]}\n',
    'src/app.ts': 'export const greeting: string = "hello";\n',
  });
  const result = await runReviewerBaselineTsc(dir, { repoRoot: REPO_ROOT });
  assert.strictEqual(result.status, 'clean', `expected clean, got ${result.status}: ${result.output}`);
  assert.strictEqual(result.clean, true);
  assert.strictEqual(result.cwd, dir);
  assert.ok(result.command !== null && !result.command.startsWith('npx'), 'real run must use the local binary');
});

await check('real tsc run: broken project reports ISSUES FOUND', async () => {
  const dir = await makeProject('real_broken', {
    'tsconfig.json': '{"compilerOptions":{"strict":true,"noEmit":true,"target":"es2020","module":"esnext","moduleResolution":"bundler"},"include":["src"]}\n',
    'src/app.ts': 'export const greeting: string = 42;\n',
  });
  const result = await runReviewerBaselineTsc(dir, { repoRoot: REPO_ROOT });
  assert.strictEqual(result.status, 'issues', `expected issues, got ${result.status}: ${result.output}`);
  assert.ok(result.output.includes('ISSUES FOUND'));
  assert.ok(result.output.includes('TS2322'), `diagnostic must name the error: ${result.output}`);
});

// (n) H2, real exec — a project with `.ts` files but NO tsconfig.json
// must NOT run tsc at all: the repo's local tsc (TypeScript Native
// 7.x) prints its help text and exits non-zero in such a dir, which
// the old code reported as a polluted "ISSUES FOUND" baseline with
// hasBaseline true. Both a clean file and a genuinely broken file
// (`string = 42`, which would be TS2322 under a real run) must
// report `unavailable` with no baseline — never the help text,
// never TS2322, never "ISSUES FOUND".
await check('real exec: .ts files but no tsconfig.json report unavailable (no baseline, no ISSUES FOUND)', async () => {
  for (const dir of [NO_TSCONFIG_CLEAN_DIR, NO_TSCONFIG_BROKEN_DIR]) {
    const result = await runReviewerBaselineTsc(dir, { repoRoot: REPO_ROOT });
    assert.strictEqual(result.status, 'unavailable', `expected unavailable, got ${result.status}: ${result.output}`);
    assert.strictEqual(result.clean, false);
    assert.strictEqual(result.hasBaseline, false, 'a tsconfig-less project records no baseline');
    assert.strictEqual(result.command, null, 'tsc must not run without a tsconfig.json');
    assert.strictEqual(result.cwd, dir);
    assert.ok(result.output.includes('tsconfig.json'), `output must name the missing tsconfig.json: ${result.output}`);
    assert.ok(!result.output.includes('ISSUES FOUND'), `must never report ISSUES FOUND without a real tsc run: ${result.output}`);
    assert.ok(!result.output.includes('Version 7'), `must never surface the Native tsc help text: ${result.output}`);
  }
});

if (failures.length > 0) {
  console.error(`test-baseline-tsc-skip: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`test-baseline-tsc-skip: all ${String(checks)} checks passed`);
