// Test runner (C5, 2026-12-02) — the suite's single runnable definition.
//
// Run: npm test   (or: npx tsx scripts/run-all-tests.mts)
// Runs every server/agent/__tests__/test-*.ts +
// server/worker/__tests__/test-*.ts (RAM two-service worker core —
// P05: it sat outside the scanned dirs, so it never gated) +
// src/lib/__tests__/test-*.ts (the client-side live-call suite —
// R2-P2-S29-M1: it sat outside both scanned dirs, so `npm test`
// silently never gated it) + every scripts/*-proof.mts
// + scripts/verify-templates-step11.ts (static template checks; not a
// *-proof.mts, so listed explicitly — R2-P2-S28-M1: it sat red and
// suite-excluded, so template regressions had no gate)
// as its own subprocess (each file is a standalone script that exits 0 on
// pass, non-zero on failure), aggregates per-file pass/fail, and exits
// non-zero if ANY file fails, times out, or cannot be started. Until this
// runner existed the suite had no aggregator, no `npm test`, and no CI
// gate — every "full suite: N/N" claim was unenforceable.
//
// DESIGN.md Rules name this file as the suite command (`npm test`).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TESTS_DIR = path.join(REPO_ROOT, 'server', 'agent', '__tests__');
const WORKER_TESTS_DIR = path.join(REPO_ROOT, 'server', 'worker', '__tests__');
const CLIENT_TESTS_DIR = path.join(REPO_ROOT, 'src', 'lib', '__tests__');
const SCRIPTS_DIR = path.join(REPO_ROOT, 'scripts');
/** Per-file wall-clock budget — a hung test fails instead of stalling CI. */
const PER_FILE_TIMEOUT_MS = 5 * 60 * 1000;

function listFiles(dir: string, predicate: (name: string) => boolean): string[] {
  return fs
    .readdirSync(dir)
    .filter(predicate)
    .sort()
    .map((name) => path.join(dir, name));
}

const isTestFile = (n: string): boolean => n.startsWith('test-') && n.endsWith('.ts');
const testFiles = listFiles(TESTS_DIR, isTestFile);
// AUDIT4 L3: no existsSync guard — if server/worker/__tests__ is
// renamed/deleted, listFiles throws and the suite goes red instead
// of silently dropping the worker-core gate (same philosophy as
// the explicit verifyFiles below; agent/client dirs already throw).
const workerTestFiles = listFiles(WORKER_TESTS_DIR, isTestFile);
if (workerTestFiles.length === 0) {
  console.error('run-all-tests: server/worker/__tests__ has no test-*.ts files — refusing to drop the worker gate silently.');
  process.exit(1);
}
const clientTestFiles = listFiles(CLIENT_TESTS_DIR, isTestFile);
const proofFiles = listFiles(SCRIPTS_DIR, (n) => n.endsWith('-proof.mts'));
// Explicit, not globbed: if this file is renamed/deleted the spawn fails
// and the suite goes red instead of silently dropping the gate.
const verifyFiles = [path.join(SCRIPTS_DIR, 'verify-templates-step11.ts')];
const files = [...testFiles, ...workerTestFiles, ...clientTestFiles, ...proofFiles, ...verifyFiles];

if (files.length === 0) {
  console.error('run-all-tests: no test or proof files found — refusing to report a vacuous pass.');
  process.exit(1);
}

// tsx ships in devDependencies; run it from the repo's own node_modules
// (never a globally installed copy, so CI gets the pinned version).
const tsxBin = path.join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
const runner = fs.existsSync(tsxBin) ? tsxBin : 'npx';
const runnerArgs = fs.existsSync(tsxBin) ? [] : ['tsx'];

interface FileResult {
  file: string;
  ok: boolean;
  ms: number;
  detail: string;
}

const results: FileResult[] = [];
for (const file of files) {
  const rel = path.relative(REPO_ROOT, file);
  const started = Date.now();
  // RAM two-service (P05): tests must never see a real worker
  // config — WORKER_URL+secret would turn local verify/MCP paths
  // into live RPCs, SERVICE_ROLE=worker would boot the wrong
  // surface. Ram tests that need a worker set dummy values against
  // 127.0.0.1 stubs themselves.
  //
  // AUDIT4 M3: pin EMPTY STRINGS, do not delete. server.ts runs
  // dotenv.config() at import and 10+ tests import server.ts, so a
  // developer .env holding the split vars (the natural place when
  // testing the split locally) re-injected them after a delete-
  // based scrub. dotenv does not overwrite a key that already
  // exists in the environment — even an empty one — and every
  // reader treats empty as unset (SERVICE_ROLE '' -> 'all',
  // WORKER_URL/secret '' -> local execution, trust-proxy '' -> off).
  const testEnv = { ...process.env };
  testEnv.WORKER_URL = '';
  testEnv.WORKER_SHARED_SECRET = '';
  testEnv.SERVICE_ROLE = '';
  testEnv.WORKER_TRUST_PROXY = '';
  // A28-H5: tests simulate client IPs via X-Forwarded-For.
  testEnv.TRUST_PROXY = '1';
  const run = spawnSync(runner, [...runnerArgs, file], {
    cwd: REPO_ROOT,
    env: testEnv,
    encoding: 'utf-8',
    timeout: PER_FILE_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
  });
  const ms = Date.now() - started;
  const tail = (s: string | undefined): string => {
    if (!s) return '';
    const lines = s.trimEnd().split('\n');
    return lines.slice(-15).join('\n');
  };
  let ok = run.status === 0;
  let detail = '';
  // L14: these three failure modes used to share two wrong labels — a
  // timeout and a maxBuffer overflow both surfaced as "could not start"
  // (both set run.error), and a signal kill (e.g. OOM-killer SIGKILL)
  // surfaced as "timed out". Verified against spawnSync: timeout sets
  // error.code 'ETIMEDOUT', maxBuffer sets 'ENOBUFS', a signal kill
  // sets status null + run.signal with no error.
  const errCode = (run.error as NodeJS.ErrnoException | undefined)?.code;
  if (errCode === 'ENOBUFS') {
    ok = false;
    detail = 'output exceeded the 16 MB maxBuffer cap (the file printed too much — rerun it directly to see the full output)';
  } else if (errCode === 'ETIMEDOUT') {
    ok = false;
    detail = `timed out after ${String(PER_FILE_TIMEOUT_MS / 1000)}s`;
  } else if (run.error) {
    ok = false;
    detail = `could not start: ${run.error.message}`;
  } else if (run.status === null) {
    ok = false;
    detail = run.signal
      ? `killed by signal ${run.signal} (not a timeout — e.g. OOM-killer SIGKILL)`
      : `timed out after ${String(PER_FILE_TIMEOUT_MS / 1000)}s`;
  } else if (!ok) {
    detail = tail(run.stderr) || tail(run.stdout) || `exit ${String(run.status)}`;
  }
  results.push({ file: rel, ok, ms, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${rel} (${((ms / 1000).toFixed(1))}s)`);
}

const passed = results.filter((r) => r.ok);
const failed = results.filter((r) => !r.ok);
console.log(`\nrun-all-tests: ${String(passed.length)}/${String(results.length)} files passed`);
if (failed.length > 0) {
  console.log('Failed files:');
  for (const f of failed) {
    console.log(`  - ${f.file}`);
    for (const line of f.detail.split('\n')) console.log(`      ${line}`);
  }
  process.exit(1);
}
