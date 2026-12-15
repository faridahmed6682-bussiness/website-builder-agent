// run_tests + run_build tools and the bounded repair loop (2026-12-05).
//
// Run: npx tsx server/agent/__tests__/test-run-build-tests.ts (exit 0 = pass)
// No live services: fixture projects use tiny node stub scripts (no real
// npm install, no network); the model endpoint is stubbed per section.
//
// Covers:
//   A. runProjectScript helpers — tail shaping, pass/fail parsing, runner
//      resolution (vitest watch-mode, jest --ci, vite build fallback).
//   B. run_tests / run_build via executeServerTool — no-session error,
//      foreign-session refusal, non-owner refusal, no-script honesty,
//      no-node_modules honesty, pass, fail, output cap, timeout.
//   C. Registration — serverTools declarations, CORE_TOOL_NAMES,
//      selectTurnTools (coding + general test/build prompts).
//   D. Repair-loop caps (pure) — rounds, escalation desync, tokens,
//      wall clock, 3rd-round deterministic-only gate.
//   E. verifyProjectBuildAndTests + verifyBuiltSite wiring — a failing
//      project build fails verification with a deterministic brief.
//   F. Loop-level (streamOpenAICompatible, stubbed model) — stops at
//      repair round 3, stops at the token budget, stops at the time cap,
//      each with a clear report. The visual-only 3rd-round gate is
//      covered at the pure level (D): driving a real visual-QA failure
//      needs a vision worker, which does not exist in this sandbox.
import assert from 'node:assert';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { KeyConfig } from '../apiOrchestrator.ts';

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

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'wba-run-build-tests-'));
await fsp.mkdir(path.join(tmp, 'projects'), { recursive: true });
process.chdir(tmp);

const {
  executeServerTool,
  runProjectScript,
  resolveProjectScriptRunner,
  tailProjectScriptOutput,
  parseScriptPassFail,
  CORE_TOOL_NAMES,
  serverTools,
  selectTurnTools,
  RUN_TESTS_TIMEOUT_MS,
  RUN_BUILD_TIMEOUT_MS,
} = await import('../geminiService.ts');
const { claimSession } = await import('../sessionOwnership.ts');
const {
  MAX_REPAIR_ROUNDS,
  TURN_REPAIR_MAX_OUTPUT_TOKENS,
  TURN_MAX_MS,
  repairBudgetCheck,
  repairCapStopNote,
  escalationDecision,
  finalCheckGiveUpDecision,
} = await import('../verifyEscalation.ts');
const {
  streamOpenAICompatible,
  newTurnCheckpoint,
  verifyProjectBuildAndTests,
  verifyBuiltSite,
} = await import('../apiOrchestrator.ts');
const { newTurnUsage } = await import('../usage.ts');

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
function errText(r: ToolResult): string {
  return typeof r.error === 'string' ? r.error : '';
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
async function makeNodeModulesBin(dir: string, name: string, script: string): Promise<void> {
  const binDir = path.join(dir, 'node_modules', '.bin');
  await fsp.mkdir(binDir, { recursive: true });
  const bin = path.join(binDir, name);
  await fsp.writeFile(bin, script, 'utf-8');
  await fsp.chmod(bin, 0o755);
}
async function makeNodeModulesDir(dir: string): Promise<void> {
  await fsp.mkdir(path.join(dir, 'node_modules'), { recursive: true });
}

const GOOD_HTML = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Test page</title><meta name="description" content="A test page."><meta property="og:title" content="Test page"></head><body style="color:#0f172a;background-color:#ffffff"><h1>Test page</h1><p>Real page with real visible text for testing.</p></body></html>';
const PASS_SCRIPT = `console.log('tests running');\nconsole.log('3 passed (3)');\n`;
const FAIL_SCRIPT = `console.log('tests running');\nconsole.log('1 passed, 1 failed');\nconsole.error('FAIL: expected true, got false');\nprocess.exit(1);\n`;

// ---------------------------------------------------------------- A. helpers
console.log('A — runProjectScript helpers:');
await check('tail keeps the last 40 lines / 2000 chars where failures live', () => {
  const lines = Array.from({ length: 100 }, (_, i) => `line ${String(i + 1)}`);
  lines.push('FAIL tail-marker');
  const tail = tailProjectScriptOutput(lines.join('\n'));
  assert.ok(tail.includes('tail-marker'), 'tail must keep the failure line');
  assert.ok(!tail.includes('line 1\n'), 'tail must drop the head');
  assert.ok(tail.split('\n').length <= 40, `tail must be <= 40 lines, got ${String(tail.split('\n').length)}`);
  assert.ok(tail.length <= 2000, `tail must be <= 2000 chars, got ${String(tail.length)}`);
});
await check('parseScriptPassFail reads vitest/jest counts', () => {
  assert.deepEqual(parseScriptPassFail('Test Files  1 passed (1)\n     Tests  3 passed (3)'), { passed: 3 });
  assert.deepEqual(parseScriptPassFail('Tests: 2 passed, 1 failed, 3 total'), { passed: 2, failed: 1 });
  assert.deepEqual(parseScriptPassFail('nothing countable here'), {});
});
await check('resolveProjectScriptRunner: vitest without run -> local vitest run', async () => {
  const dir = await makeProject('runner_vitest', { scripts: { test: 'vitest' } });
  await makeNodeModulesDir(dir);
  await makeNodeModulesBin(dir, 'vitest', '#!/bin/sh\necho "vitest stub $@"\n');
  const r = await resolveProjectScriptRunner('test', { scripts: { test: 'vitest' } }, dir);
  assert.ok('command' in r, 'vitest project must resolve a runner');
  if ('command' in r) {
    assert.ok(r.command.endsWith('node_modules/.bin/vitest'), `must use the project-local vitest, got ${r.command}`);
    assert.deepEqual(r.argv, ['run']);
  }
});
await check('resolveProjectScriptRunner: vitest with run stays on npm run test', async () => {
  const dir = await makeProject('runner_vitest_run', { scripts: { test: 'vitest run' } });
  await makeNodeModulesDir(dir);
  const r = await resolveProjectScriptRunner('test', { scripts: { test: 'vitest run' } }, dir);
  assert.ok('command' in r);
  if ('command' in r) assert.deepEqual(r.argv, ['run', 'test', '--']);
});
await check('resolveProjectScriptRunner: jest -> local jest --ci', async () => {
  const dir = await makeProject('runner_jest', { scripts: { test: 'jest' } });
  await makeNodeModulesDir(dir);
  await makeNodeModulesBin(dir, 'jest', '#!/bin/sh\necho "jest stub $@"\n');
  const r = await resolveProjectScriptRunner('test', { scripts: { test: 'jest' } }, dir);
  assert.ok('command' in r);
  if ('command' in r) {
    assert.ok(r.command.endsWith('node_modules/.bin/jest'), `must use the project-local jest, got ${r.command}`);
    assert.deepEqual(r.argv, ['--ci']);
  }
});
await check('resolveProjectScriptRunner: vitest script + no local bin -> honest noRunner, never npm run test', async () => {
  const dir = await makeProject('runner_vitest_nobin', { scripts: { test: 'vitest' } });
  await makeNodeModulesDir(dir);
  const r = await resolveProjectScriptRunner('test', { scripts: { test: 'vitest' } }, dir);
  assert.ok('noRunner' in r, `must fail honestly naming the missing runner, got ${JSON.stringify(r)}`);
  if ('noRunner' in r) assert.ok(r.message.includes('vitest'), `message must name vitest: ${r.message}`);
});
await check('resolveProjectScriptRunner: jest script + no local bin -> honest noRunner, never npm run test', async () => {
  const dir = await makeProject('runner_jest_nobin', { scripts: { test: 'jest' } });
  await makeNodeModulesDir(dir);
  const r = await resolveProjectScriptRunner('test', { scripts: { test: 'jest' } }, dir);
  assert.ok('noRunner' in r, `must fail honestly naming the missing runner, got ${JSON.stringify(r)}`);
  if ('noRunner' in r) assert.ok(r.message.includes('jest'), `message must name jest: ${r.message}`);
});
await check('resolveProjectScriptRunner: no build script + vite devDep -> local vite build', async () => {
  const dir = await makeProject('runner_vite', { devDependencies: { vite: '^5.0.0' } });
  await makeNodeModulesDir(dir);
  await makeNodeModulesBin(dir, 'vite', '#!/bin/sh\necho "vite stub $@"\n');
  const r = await resolveProjectScriptRunner('build', { devDependencies: { vite: '^5.0.0' } }, dir);
  assert.ok('command' in r);
  if ('command' in r) {
    assert.ok(r.command.endsWith('node_modules/.bin/vite'), `must use the project-local vite, got ${r.command}`);
    assert.deepEqual(r.argv, ['build']);
  }
});
await check('resolveProjectScriptRunner: no script at all -> honest noScript', async () => {
  const dir = await makeProject('runner_none', {});
  const r = await resolveProjectScriptRunner('test', {}, dir);
  assert.ok('noScript' in r, 'must report noScript');
});

// ---------------------------------------------------------------- B. tools
console.log('B — run_tests / run_build via executeServerTool:');
await check('no session -> error', async () => {
  const r = await tool('run_tests', {});
  assert.ok(errText(r).length > 0, `expected an error, got ${JSON.stringify(r)}`);
});
await check('foreign session -> ownedSessionProjectDir refusal', async () => {
  claimSession('session_foreign', 'pairing-other');
  const r = await tool('run_tests', { sessionId: 'session_foreign' });
  assert.ok(errText(r).includes('belongs to another browser'), `expected a foreign-session refusal, got ${JSON.stringify(r)}`);
});
await check('non-owner pairing -> owner refusal', async () => {
  await makeProject('session_owned2', { scripts: { test: 'node ./run-tests.mjs' } });
  const r = await tool('run_tests', { sessionId: 'session_owned2', pairingId: 'pairing-second' });
  assert.ok(errText(r).includes('owner'), `expected an owner refusal, got ${JSON.stringify(r)}`);
});
await check('no test script -> honest success', async () => {
  await makeProject('session_noscript', { name: 'plain' });
  const r = await tool('run_tests', { sessionId: 'session_noscript' });
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(r.success, true);
  assert.ok(String(r.message).includes('No test script'), `must say there is no test script: ${String(r.message)}`);
});
await check('no package.json -> honest success', async () => {
  const dir = path.join(tmp, 'projects', 'session_nopkg');
  await fsp.mkdir(dir, { recursive: true });
  const r = await tool('run_build', { sessionId: 'session_nopkg' });
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(r.success, true);
  assert.ok(String(r.message).includes('No package.json'), `must say there is no package.json: ${String(r.message)}`);
});
await check('F2 BEHAVIOUR CHANGE (documented, not a weakening): no node_modules -> auto-installs, then the test script runs and passes', async () => {
  // Before F2 this check asserted the honest failure naming
  // install_applet_dependencies. That failure was the live bug: a
  // resumed session (files restored, node_modules ephemeral by
  // design) hard-failed run_tests/run_build until the model
  // remembered to install first. runProjectScript now installs the
  // project's dependencies itself (ensureDepsInstalled: same
  // --ignore-scripts install as install_applet_dependencies, same
  // owner gate) and only a FAILED install still fails honestly —
  // see test-shop-install-before-build.ts for that case. So a
  // no-node_modules project with a runnable script must now succeed
  // via auto-install, and the message must say so.
  await makeProject('session_no_nm', { scripts: { test: 'node ./run-tests.mjs' } }, { 'run-tests.mjs': PASS_SCRIPT });
  const r = await tool('run_tests', { sessionId: 'session_no_nm' });
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(r.success, true, JSON.stringify(r));
  assert.equal(r.passed, 3, JSON.stringify(r));
  assert.ok(String(r.message).includes('auto-installed'), `message must say deps were auto-installed: ${String(r.message)}`);
  // A zero-dep `npm install` writes package-lock.json but creates NO
  // node_modules (there is nothing to put in it) — the lockfile is
  // the proof the install ran, not the dir.
  assert.ok(fs.existsSync(path.join(tmp, 'projects', 'session_no_nm', 'package-lock.json')), 'auto-install must have written package-lock.json');
});
await check('passing test script -> success with tail output', async () => {
  const dir = await makeProject('session_pass', { scripts: { test: 'node ./run-tests.mjs' } }, { 'run-tests.mjs': PASS_SCRIPT });
  await makeNodeModulesDir(dir);
  const r = await tool('run_tests', { sessionId: 'session_pass' });
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(r.success, true, JSON.stringify(r));
  assert.equal(r.exitCode, 0);
  assert.ok(String(r.output).includes('3 passed'), `output must carry the pass count: ${JSON.stringify(r)}`);
  assert.equal(r.passed, 3);
});
await check('failing test script -> success:false with tail output', async () => {
  const dir = await makeProject('session_fail', { scripts: { test: 'node ./run-tests.mjs' } }, { 'run-tests.mjs': FAIL_SCRIPT });
  await makeNodeModulesDir(dir);
  const r = await tool('run_tests', { sessionId: 'session_fail' });
  assert.equal(r.success, false, JSON.stringify(r));
  assert.equal(r.exitCode, 1);
  assert.ok(String(r.output).includes('FAIL: expected true'), `tail must carry the failure: ${JSON.stringify(r)}`);
  assert.equal(r.failed, 1);
});
await check('output cap respected on a 100-line run', async () => {
  const many = Array.from({ length: 100 }, (_, i) => `console.log('line ${String(i + 1)}');`).join('\n') + `\nconsole.error('FAIL tail-marker');\nprocess.exit(1);\n`;
  const dir = await makeProject('session_cap', { scripts: { test: 'node ./run-tests.mjs' } }, { 'run-tests.mjs': many });
  await makeNodeModulesDir(dir);
  const r = await tool('run_tests', { sessionId: 'session_cap' });
  assert.equal(r.success, false);
  assert.ok(String(r.output).includes('tail-marker'), 'tail must keep the failure line');
  assert.ok(String(r.output).split('\n').length <= 40, 'output must be <= 40 lines');
  assert.ok(String(r.output).length <= 2000, 'output must be <= 2000 chars');
});
await check('timeout path reports honestly (direct helper, short timeout)', async () => {
  const dir = await makeProject('session_timeout', { scripts: { test: 'node ./sleep.mjs' } }, { 'sleep.mjs': `await new Promise((r) => setTimeout(r, 10000));\n` });
  await makeNodeModulesDir(dir);
  const r = await runProjectScript('test', { sessionId: 'session_timeout' }, { timeoutMs: 300 });
  assert.ok(!('error' in r), JSON.stringify(r));
  if (!('error' in r)) {
    assert.equal(r.success, false, JSON.stringify(r));
    assert.ok(r.message.includes('timed out'), `must name the timeout: ${r.message}`);
  }
});
await check('vitest watch-mode script runs the local vitest run', async () => {
  const dir = await makeProject('session_vitest', { scripts: { test: 'vitest' } });
  await makeNodeModulesDir(dir);
  await makeNodeModulesBin(dir, 'vitest', '#!/bin/sh\necho "Test Files  1 passed (1)"\necho "     Tests  3 passed (3)"\n');
  const r = await tool('run_tests', { sessionId: 'session_vitest' });
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(r.success, true, JSON.stringify(r));
  assert.ok(String(r.command).includes('vitest'), `must run vitest, got ${String(r.command)}`);
  assert.ok(String(r.command).includes('run'), `must run vitest run, got ${String(r.command)}`);
  assert.equal(r.passed, 3);
});
await check('jest script runs the local jest --ci', async () => {
  const dir = await makeProject('session_jest', { scripts: { test: 'jest' } });
  await makeNodeModulesDir(dir);
  await makeNodeModulesBin(dir, 'jest', '#!/bin/sh\necho "Tests: 2 passed, 2 total"\n');
  const r = await tool('run_tests', { sessionId: 'session_jest' });
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(r.success, true, JSON.stringify(r));
  assert.ok(String(r.command).includes('jest --ci'), `must run jest --ci, got ${String(r.command)}`);
  assert.equal(r.passed, 2);
});
await check('passing build script -> success', async () => {
  const dir = await makeProject('session_build', { scripts: { build: 'node ./build.mjs' } }, { 'build.mjs': `console.log('built dist/index.html');\n` });
  await makeNodeModulesDir(dir);
  const r = await tool('run_build', { sessionId: 'session_build' });
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(r.success, true, JSON.stringify(r));
  assert.equal(r.exitCode, 0);
});
await check('no build script + vite devDep -> local vite build', async () => {
  const dir = await makeProject('session_vitebuild', { devDependencies: { vite: '^5.0.0' } });
  await makeNodeModulesDir(dir);
  // C19-L3 fixture update: a declared dep missing from node_modules
  // is a partial install and auto-installs (real vite, which then
  // rightly fails with no index.html entry). This check pins the
  // no-build-script -> local-vite-build resolution with a stub, so
  // the declared vite package must be present like a real install.
  await fsp.mkdir(path.join(dir, 'node_modules', 'vite'), { recursive: true });
  await makeNodeModulesBin(dir, 'vite', '#!/bin/sh\necho "vite v5 building for production..."\necho "✓ built in 12ms"\n');
  const r = await tool('run_build', { sessionId: 'session_vitebuild' });
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(r.success, true, JSON.stringify(r));
  assert.ok(String(r.command).includes('vite build'), `must run vite build, got ${String(r.command)}`);
});
await check('run_tests / run_build timeout constants are 120s / 180s', () => {
  assert.equal(RUN_TESTS_TIMEOUT_MS, 120_000);
  assert.equal(RUN_BUILD_TIMEOUT_MS, 180_000);
});

// ---------------------------------------------------------------- C. registration
console.log('C — registration:');
await check('serverTools declares run_tests + run_build with zero parameters', () => {
  for (const name of ['run_tests', 'run_build']) {
    const decl = serverTools.find((t) => t.name === name);
    assert.ok(decl, `${name} must be declared in serverTools`);
    assert.deepEqual(decl.parameters, { type: 'OBJECT', properties: {} }, `${name} must take zero parameters`);
    assert.ok(decl.description?.includes('owner-only'), `${name} description must say owner-only`);
  }
});
await check('CORE_TOOL_NAMES includes run_tests + run_build', () => {
  assert.ok(CORE_TOOL_NAMES.has('run_tests'));
  assert.ok(CORE_TOOL_NAMES.has('run_build'));
  assert.equal(CORE_TOOL_NAMES.size, 102, `CORE_TOOL_NAMES must be 102, got ${String(CORE_TOOL_NAMES.size)}`);
});
await check('selectTurnTools offers both in coding mode and on test/build prompts', () => {
  const coding = selectTurnTools(serverTools, { mode: 'coding', prompt: 'build a site' }).map((t) => t.name);
  assert.ok(coding.includes('run_tests'), 'coding mode must offer run_tests');
  assert.ok(coding.includes('run_build'), 'coding mode must offer run_build');
  const general = selectTurnTools(serverTools, { mode: 'general', prompt: 'run the tests and build the app' }).map((t) => t.name);
  assert.ok(general.includes('run_tests'), 'general test/build prompt must offer run_tests');
  assert.ok(general.includes('run_build'), 'general test/build prompt must offer run_build');
});

// ---------------------------------------------------------------- D. repair caps (pure)
console.log('D — repair-loop caps (pure):');
await check('cap constants are exactly 3 rounds / 24576 tokens / 600000ms', () => {
  assert.equal(MAX_REPAIR_ROUNDS, 3);
  assert.equal(TURN_REPAIR_MAX_OUTPUT_TOKENS, 3 * 8192);
  assert.equal(TURN_REPAIR_MAX_OUTPUT_TOKENS, 24576);
  assert.equal(TURN_MAX_MS, 10 * 60 * 1000);
});
await check('rounds 1, 2 and 3 dispatch; round 4 does not', () => {
  const base = { repairRounds: 0, verifyFailures: 1, repairOutputTokens: 0, turnStartedAtMs: 1000 };
  assert.equal(repairBudgetCheck(base, { nowMs: 2000, deterministicFailure: true }).allowed, true);
  assert.equal(repairBudgetCheck({ ...base, repairRounds: 1, verifyFailures: 2 }, { nowMs: 2000, deterministicFailure: true }).allowed, true);
  assert.equal(repairBudgetCheck({ ...base, repairRounds: 2, verifyFailures: 3 }, { nowMs: 2000, deterministicFailure: true }).allowed, true, 'the 3rd repair round dispatches after the 3rd verify failure (VER-M1)');
  const fourth = repairBudgetCheck({ ...base, repairRounds: 3, verifyFailures: 3 }, { nowMs: 2000, deterministicFailure: true });
  assert.equal(fourth.allowed, false);
  assert.equal(fourth.capHit, 'rounds');
});
await check('escalation desync fixed: 4th verify failure gives up and blocks dispatch', () => {
  assert.equal(escalationDecision(1).step, 'cheap-retry');
  assert.equal(escalationDecision(2).step, 'escalate-openrouter');
  assert.equal(escalationDecision(3).step, 'escalate-openrouter', '3rd failure stays escalated — the 3rd repair round still dispatches (VER-M1)');
  assert.equal(escalationDecision(4).step, 'give-up');
  assert.equal(escalationDecision(4, 3).step, 'give-up');
  const allowed = repairBudgetCheck(
    { repairRounds: 2, verifyFailures: 3, repairOutputTokens: 0, turnStartedAtMs: 1000 },
    { nowMs: 2000, deterministicFailure: true },
  );
  assert.equal(allowed.allowed, true, '3rd verify failure must not block the 3rd repair round');
  const blocked = repairBudgetCheck(
    { repairRounds: 2, verifyFailures: 4, repairOutputTokens: 0, turnStartedAtMs: 1000 },
    { nowMs: 2000, deterministicFailure: true },
  );
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.capHit, 'escalation');
  assert.equal(finalCheckGiveUpDecision(1), null, 'final check after 1 failure must not give up');
  assert.equal(finalCheckGiveUpDecision(2), null, 'final check after 2 failures must not give up (3rd failure still repairs)');
  assert.notEqual(finalCheckGiveUpDecision(3), null, 'final check after 3 failures must give up (4th failure)');
});
await check('token budget stops dispatch at 24576 repair output tokens', () => {
  const state = { repairRounds: 1, verifyFailures: 1, repairOutputTokens: TURN_REPAIR_MAX_OUTPUT_TOKENS, turnStartedAtMs: 1000 };
  const blocked = repairBudgetCheck(state, { nowMs: 2000, deterministicFailure: true });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.capHit, 'tokens');
  assert.ok(blocked.detail.includes('24576'), `detail must name the budget: ${blocked.detail}`);
  assert.equal(
    repairBudgetCheck({ ...state, repairOutputTokens: TURN_REPAIR_MAX_OUTPUT_TOKENS - 1 }, { nowMs: 2000, deterministicFailure: true }).allowed,
    true,
  );
});
await check('time cap stops dispatch at 10 minutes', () => {
  const state = { repairRounds: 0, verifyFailures: 1, repairOutputTokens: 0, turnStartedAtMs: 1000 };
  const blocked = repairBudgetCheck(state, { nowMs: 1000 + TURN_MAX_MS, deterministicFailure: true });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.capHit, 'time');
  assert.equal(repairBudgetCheck(state, { nowMs: 1000 + TURN_MAX_MS - 1, deterministicFailure: true }).allowed, true);
});
await check('3rd round gated: visual-QA-only failure gets no 3rd round, build failure does', () => {
  const state = { repairRounds: 2, verifyFailures: 2, repairOutputTokens: 0, turnStartedAtMs: 1000 };
  const visual = repairBudgetCheck(state, { nowMs: 2000, deterministicFailure: false });
  assert.equal(visual.allowed, false);
  assert.equal(visual.capHit, 'visual-only-third-round');
  assert.equal(repairBudgetCheck(state, { nowMs: 2000, deterministicFailure: true }).allowed, true);
  assert.equal(repairBudgetCheck({ ...state, repairRounds: 1 }, { nowMs: 2000, deterministicFailure: false }).allowed, true, 'rounds 1-2 are not gated on determinism');
});
await check('cap stop note names the cap and the failure', () => {
  const blocked = repairBudgetCheck(
    { repairRounds: 3, verifyFailures: 3, repairOutputTokens: 0, turnStartedAtMs: 1000 },
    { nowMs: 2000, deterministicFailure: true },
  );
  const note = repairCapStopNote(blocked, 'preview 404');
  assert.ok(note.includes('repair round budget spent'), `note must name the cap: ${note}`);
  assert.ok(note.includes('preview 404'), `note must name the failure: ${note}`);
});

// ---------------------------------------------------------------- E. verify wiring
console.log('E — verifyProjectBuildAndTests + verifyBuiltSite wiring:');
await check('verifyProjectBuildAndTests fails honestly on a failing build', async () => {
  const dir = await makeProject('session_bt_fail', { scripts: { build: 'node ./build.mjs', test: 'node ./run-tests.mjs' } }, {
    'build.mjs': `console.error('BUILD FAIL: missing entry');\nprocess.exit(1);\n`,
    'run-tests.mjs': PASS_SCRIPT,
  });
  await makeNodeModulesDir(dir);
  const r = await verifyProjectBuildAndTests(() => {}, { sessionId: 'session_bt_fail' });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.ok(r.brief.includes('Build failed (run_build)'), `brief must name the failing build: ${r.brief}`);
  assert.ok(r.brief.includes('missing entry'), `brief must carry the failing tail: ${r.brief}`);
});
await check('verifyProjectBuildAndTests passes when both scripts pass', async () => {
  const dir = await makeProject('session_bt_pass', { scripts: { build: 'node ./build.mjs', test: 'node ./run-tests.mjs' } }, {
    'build.mjs': `console.log('built');\n`,
    'run-tests.mjs': PASS_SCRIPT,
  });
  await makeNodeModulesDir(dir);
  const r = await verifyProjectBuildAndTests(() => {}, { sessionId: 'session_bt_pass' });
  assert.equal(r.ok, true, JSON.stringify(r));
});
await check('verifyProjectBuildAndTests skips honestly with no scripts', async () => {
  await makeProject('session_bt_noscript', { name: 'plain' });
  const r = await verifyProjectBuildAndTests(() => {}, { sessionId: 'session_bt_noscript' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(String(r.skipped).includes('run_build'), `must record the skipped build: ${String(r.skipped)}`);
});
await check('verifyBuiltSite fails deterministic on a failing project build', async () => {
  const sessionId = 'session_vbs';
  const dir = await makeProject(sessionId, { scripts: { build: 'node ./build.mjs' } }, {
    'build.mjs': `console.error('BUILD FAIL: missing entry');\nprocess.exit(1);\n`,
  });
  await fsp.writeFile(path.join(dir, 'index.html'), GOOD_HTML, 'utf-8');
  await makeNodeModulesDir(dir);
  const realFetch = globalThis.fetch;
  (globalThis as { fetch: typeof fetch }).fetch = ((url: string | URL): Promise<Response> => {
    const u = new URL(String(url));
    const rel = u.pathname.replace(new RegExp(`^/projects/${sessionId}/`), '');
    const file = path.join(dir, rel);
    if (rel !== u.pathname && fs.existsSync(file) && fs.statSync(file).isFile()) {
      return Promise.resolve(new Response(fs.readFileSync(file), { status: 200, headers: { 'content-type': 'text/html' } }));
    }
    return Promise.resolve(new Response('Not found', { status: 404 }));
  }) as typeof fetch;
  try {
    const r = await verifyBuiltSite(`/projects/${sessionId}/index.html`, () => {}, { sessionId });
    assert.equal(r.ok, false, `failing build must fail verification: ${r.brief}`);
    assert.ok(r.brief.includes('Build failed'), `brief must name the failing build: ${r.brief}`);
    assert.equal(r.deterministicFailure, true, 'a build failure is deterministic — a 3rd repair round may be spent on it');
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---------------------------------------------------------------- F. loop-level caps
console.log('F — loop-level repair caps (stubbed model):');
const loopEvents: unknown[] = [];
const loopSendEvent = (data: unknown): void => { loopEvents.push(data); };
function sseText(text: string): string {
  return [
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}`,
    'data: [DONE]',
    '',
  ].join('\n');
}
function sseToolCall(name: string, args: Record<string, unknown>): string {
  return [
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_loop', type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}`,
    'data: [DONE]',
    '',
  ].join('\n');
}
function testKey(provider: KeyConfig['provider']): KeyConfig {
  return { id: `test-loop-${provider}`, provider, name: `Test ${provider}`, apiKey: 'fake-key', model: 'probe-model-loop', isActive: true, rpmLimit: 15 };
}
function makeLoopStub(script: string[]): { stub: typeof fetch; bodies: Array<Record<string, unknown>>; modelCalls: { n: number } } {
  let modelRounds = 0;
  const bodies: Array<Record<string, unknown>> = [];
  const modelCalls = { n: 0 };
  const stub = ((url: string | URL, init?: RequestInit): Promise<Response> => {
    const u = new URL(String(url));
    if (u.pathname.startsWith('/projects/')) {
      return Promise.resolve(new Response('Not found', { status: 404 }));
    }
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
    bodies.push(body);
    if (body.stream === true) {
      modelCalls.n++;
      const sse = script[Math.min(modelRounds++, script.length - 1)];
      return Promise.resolve(new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
    }
    return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: 'APPROVED' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }) as typeof fetch;
  return { stub, bodies, modelCalls };
}
async function driveLoop(
  sessionId: string,
  script: string[],
  checkpoint: ReturnType<typeof newTurnCheckpoint>,
): Promise<{ text: string | null; error: unknown; bodies: Array<Record<string, unknown>>; modelCalls: number }> {
  const { stub, bodies, modelCalls } = makeLoopStub(script);
  const origFetch = globalThis.fetch;
  (globalThis as { fetch: typeof fetch }).fetch = stub;
  loopEvents.length = 0;
  try {
    const text = await streamOpenAICompatible(
      'https://fake-endpoint-loop.test/v1/chat/completions',
      'fake-key',
      'gemini-3.5-flash-lite',
      {},
      [{ role: 'user', content: 'Build a landing page' }],
      'general',
      loopSendEvent,
      { sessionId },
      { sessionId },
      'Build a landing page',
      'Build a landing page',
      testKey('groq'),
      true,
      undefined,
      newTurnUsage(sessionId),
      checkpoint,
    );
    return { text, error: null, bodies, modelCalls: modelCalls.n };
  } catch (e) {
    return { text: null, error: e, bodies, modelCalls: modelCalls.n };
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = origFetch;
  }
}
function repairRoundActions(): number[] {
  return loopEvents
    .map((e) => (typeof e === 'object' && e !== null && 'action' in e ? String(e.action) : ''))
    .map((a) => {
      const m = a.match(/repair round (\d+)/);
      return m ? Number(m[1]) : 0;
    })
    .filter((n) => n > 0);
}
function freshLoopCheckpoint(): ReturnType<typeof newTurnCheckpoint> {
  const cp = newTurnCheckpoint();
  cp.planCompleted = true;
  cp.skillsRead = ['frontend-design'];
  return cp;
}
const WRITE_LOOP = sseToolCall('write_to_file', { TargetFile: 'projects/session_loop/index.html', CodeContent: GOOD_HTML, Overwrite: true });
const TEXT_LOOP = sseText('Fixed the issues.');

await check('loop dispatches all 3 repairs on consecutive verify failures; 4th failure gives up (VER-M1)', async () => {
  // The promised "max 3 repair rounds" is real on the pure verify-failure
  // path: failures 1–3 each dispatch a repair (the 3rd stays escalated),
  // the 4th consecutive failure hits the rounds cap (repairRounds 3),
  // and the post-loop final check names the give-up after 4 verify
  // failures. A reviewer dispatch at repairRounds = 2 is always gated
  // off (deterministicFailure: false, pure-level test '3rd round
  // gated'), so the 3rd round is reachable on verify failures alone.
  const cp = freshLoopCheckpoint();
  const { text, error, modelCalls } = await driveLoop('session_loop', [WRITE_LOOP, TEXT_LOOP, WRITE_LOOP, TEXT_LOOP, WRITE_LOOP, TEXT_LOOP, WRITE_LOOP, TEXT_LOOP], cp);
  assert.strictEqual(error, null, `loop must not throw, got ${String(error)}`);
  assert.ok(text, 'loop must return text');
  assert.equal(modelCalls, 8, `expected 8 model rounds (write/text x4), got ${String(modelCalls)}`);
  const rounds = repairRoundActions();
  assert.ok(rounds.length > 0, 'at least one repair round must dispatch');
  assert.equal(Math.max(...rounds), 3, `max repair round must be 3 after the fix, got ${JSON.stringify(rounds)}`);
  // (The dispatch itself is proven by max(...rounds) === 3 above — the
  // delivered text names the count as "3 of 3 repair rounds", not as
  // the literal "repair round 3", which only appears in action events.)
  assert.ok(text.includes('gave up after 4 verify failures'), `final note must name the give-up: ${text.slice(-800)}`);
  assert.ok(text.includes('3 of 3 repair rounds'), `final note must state the true count: ${text.slice(-800)}`);
  // (No 'repair round budget spent' note is expected here: the loop ends
  // after the 8 scripted rounds and the 4th failure is observed by the
  // post-loop final check — the rounds-cap note only fires when an
  // in-loop hook hits the cap. The pure §D tests already prove the
  // rounds cap blocks a 4th dispatch.)
});
await check('loop stops at the token budget with a clear report', async () => {
  const cp = freshLoopCheckpoint();
  cp.repairRounds = 2;
  cp.repairOutputTokens = TURN_REPAIR_MAX_OUTPUT_TOKENS;
  const { text, error } = await driveLoop('session_loop', [WRITE_LOOP, TEXT_LOOP], cp);
  assert.strictEqual(error, null, `loop must not throw, got ${String(error)}`);
  assert.ok(String(text).includes('repair output-token budget spent'), `must name the token cap: ${String(text).slice(-600)}`);
  assert.ok(!String(text).includes('repair round 3'), 'no 3rd repair round may dispatch past the token budget');
  assert.ok(String(text).includes('2 of 3 repair rounds'), `final note must state the true count: ${String(text).slice(-600)}`);
});
await check('loop stops at the time cap before any model round', async () => {
  const cp = freshLoopCheckpoint();
  cp.turnStartedAtMs = Date.now() - TURN_MAX_MS - 60_000;
  const { text, error, modelCalls } = await driveLoop('session_loop', [TEXT_LOOP], cp);
  assert.strictEqual(error, null, `loop must not throw, got ${String(error)}`);
  assert.equal(modelCalls, 0, `no model round may run past the time cap, got ${String(modelCalls)}`);
  assert.ok(String(text).includes('time budget spent'), `must name the time cap: ${String(text)}`);
});
await check('repair budget counters persist in TurnCheckpoint across a resume', async () => {
  const cp = freshLoopCheckpoint();
  cp.repairRounds = 2;
  cp.repairOutputTokens = 1234;
  cp.turnStartedAtMs = Date.now();
  // Text-only turn: no writes, so no repair is dispatched — the loop must
  // sync the seeded counters back unchanged, not reset them to zero.
  const { text, error } = await driveLoop('session_loop', [TEXT_LOOP], cp);
  assert.strictEqual(error, null, `loop must not throw, got ${String(error)}`);
  assert.ok(text, 'loop must return text');
  assert.equal(cp.repairRounds, 2, 'seeded repair rounds must survive the turn (no fresh budget on resume)');
  assert.equal(cp.repairOutputTokens, 1234, 'seeded repair tokens must survive the turn');
  assert.ok(cp.turnStartedAtMs > 0, 'seeded turn start must survive the turn');
});

summary();
