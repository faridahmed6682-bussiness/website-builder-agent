// Test runner (C5, 2026-12-02) — the suite's single runnable definition.
//
// Run: npm test   (or: npx tsx scripts/run-all-tests.mts)
// A24-M1: optional argv — a substring filter (only matching files),
// --list (print the selected files, run nothing), --shard i/n
// (1-based: run every n-th file starting at i, for CI matrix use).
// No argv = the full gate, exactly as before.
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
import { spawn } from 'node:child_process';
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
// B24-M8: hard-fail instead of the old `npx tsx` fallback, which
// silently downloaded an unpinned tsx from the network on a fresh
// clone and masked a missing install.
if (!fs.existsSync(tsxBin)) {
  console.error('run-all-tests: node_modules/.bin/tsx is missing — run `npm ci` first (no npx fallback: the pinned version is the gate).');
  process.exit(2);
}
const runner = tsxBin;
const runnerArgs: string[] = [];

// A24-L5: minimum-count floors per directory — a deleted test file
// must shrink the gate loudly, not silently (worker dir already had
// this guard above; now every source dir does). Floors sit below the
// current counts (309/1/3/43 at ef4a225, B24-M4) minus a small churn
// allowance; lower a floor only in the same commit that deletes files.
const FLOORS: ReadonlyArray<readonly [string, number, number]> = [
  ['server/agent/__tests__', testFiles.length, 305],
  ['server/worker/__tests__', workerTestFiles.length, 1],
  ['src/lib/__tests__', clientTestFiles.length, 3],
  ['scripts/*-proof.mts', proofFiles.length, 42],
];
for (const [dir, count, floor] of FLOORS) {
  if (count < floor) {
    console.error(`run-all-tests: ${dir} has ${String(count)} files, below the floor of ${String(floor)} — refusing a silently shrunk gate.`);
    process.exit(1);
  }
}

// A24-H2: expected-failure list. test-sec-h1-close fails BY OWNER
// DECISION (2026-12-06: SEC-H1 gates stay open as-is; the test itself
// must not be weakened or deleted). It still RUNS in full every time
// and its failure detail is printed; it is reported XFAIL and does
// not redden the suite. If it ever PASSES (gates closed, or the test
// was weakened), that is an XPASS and the suite FAILS until this
// entry is removed — the xfail can never silently mask a change.
interface ExpectedFail {
  reason: string;
  /** B24-H1: XFAIL only when the failing-check set EQUALS this list.
   * A crash, timeout, OOM, missing summary, or any other failing
   * check is a real FAIL — the old path-only key masked every
   * failure mode of this file, including regressions in its other
   * ~32 checks. */
  checks: readonly string[];
}
const EXPECTED_FAIL: ReadonlyMap<string, ExpectedFail> = new Map([
  [
    'server/agent/__tests__/test-sec-h1-close.ts',
    {
      reason: 'owner decision 2026-12-06: SEC-H1 gates deliberately open (4 checks); remove this entry only when the gates are closed',
      checks: [
        'wiring: CORS preflight allows X-Nexus-Pairing (SEC-L3)',
        'wiring: /api middleware applies pairingAccessDecision',
        'wiring: /projects mount refuses a missing pairing id',
        'wiring: /generated mount refuses a missing pairing id',
      ],
    },
  ],
]);

/** Parse the child's "N check(s) failed:\n- name: message" summary.
 * Returns the failing check names (matched against the expected list
 * by prefix, since names themselves contain ': '), or null when no
 * summary is present (crash/timeout — never an XFAIL). */
function parseFailedChecks(output: string, expected: readonly string[]): string[] | null {
  const m = /(\d+) check\(s\) failed:\n([\s\S]*)$/.exec(output);
  if (!m) return null;
  const lines = (m[2] ?? '').split('\n').filter((l) => l.startsWith('- '));
  if (lines.length !== Number(m[1])) return null;
  return lines.map((l) => {
    const body = l.slice(2);
    const hit = expected.find((name) => body === name || body.startsWith(`${name}: `));
    return hit ?? body;
  });
}

// A24-M1: argv selection. Filter/shard/list are for debugging and CI
// sharding; a filtered run says so in its summary and is not the gate.
const argv = process.argv.slice(2);
// B24-M3: reject unknown flags / extra filters instead of silently
// running the full ~31-min suite on a typo (--listt, --shard 1/4).
const unknownArgs = argv.filter((a) => a.startsWith('--') && a !== '--list' && !a.startsWith('--shard='));
const filterArgs = argv.filter((a) => !a.startsWith('--'));
if (unknownArgs.length > 0 || filterArgs.length > 1) {
  console.error(`run-all-tests: unrecognised argument(s): ${[...unknownArgs, ...filterArgs.slice(1)].join(' ')} (want [--list] [--shard=i/n] [filter])`);
  process.exit(2);
}
const listOnly = argv.includes('--list');
const shardArg = argv.find((a) => a.startsWith('--shard='));
const filterArg = filterArgs[0];
let selected = files;
if (filterArg) selected = selected.filter((f) => path.relative(REPO_ROOT, f).includes(filterArg));
if (shardArg) {
  const m = /^--shard=(\d+)\/(\d+)$/.exec(shardArg);
  if (!m || Number(m[1]) < 1 || Number(m[1]) > Number(m[2])) {
    console.error(`run-all-tests: bad --shard value "${shardArg}" (want --shard=i/n, 1<=i<=n).`);
    process.exit(2);
  }
  const idx = Number(m[1]) - 1;
  const total = Number(m[2]);
  selected = selected.filter((_, i) => i % total === idx);
}
if (selected.length === 0) {
  console.error('run-all-tests: selection is empty — refusing to report a vacuous pass.');
  process.exit(1);
}
if (listOnly) {
  for (const f of selected) console.log(path.relative(REPO_ROOT, f));
  console.log(`run-all-tests: ${String(selected.length)} file(s) selected (list only, nothing run)`);
  process.exit(0);
}
const isPartialRun = selected.length !== files.length;

// A24-M3: pin EMPTY for every provider/secret var the server reads
// (same empty-string trick as the worker vars below — dotenv does
// not overwrite an existing key), so a developer .env with real keys
// cannot leak into test subprocesses and make real billed calls or
// local-vs-CI divergence. Tests that need a var set dummies themselves.
// B24-H3: derive the scrub list from .env.example + render.yaml so
// it cannot drift from the env census again (the hand list missed
// SHARE_TOKEN_SECRET, FIREBASE_CONFIG_ENCRYPTION_KEY_PREVIOUS,
// GOOGLE_APPLICATION_CREDENTIALS, endpoint/identity vars, the
// *_MCP_ALLOW_WRITES switches, FREE_TIER_ENABLED, ...). Extra names
// below are read by code/platform but deliberately undeclared in
// both files. NODE_ENV/PORT are NOT pinned: tests set their own.
const SCRUBBED_ENV: readonly string[] = (() => {
  const names = new Set<string>();
  try {
    for (const line of fs.readFileSync(path.join(REPO_ROOT, '.env.example'), 'utf-8').split('\n')) {
      const m = /^([A-Z][A-Z0-9_]*)=/.exec(line);
      if (m?.[1]) names.add(m[1]);
    }
    for (const m of fs.readFileSync(path.join(REPO_ROOT, 'render.yaml'), 'utf-8').matchAll(/- key: ([A-Z][A-Z0-9_]*)/g)) {
      if (m[1]) names.add(m[1]);
    }
  } catch { /* census files unreadable: the extras below still scrub */ }
  for (const extra of [
    'SHARE_TOKEN_SECRET', 'FIREBASE_CONFIG_ENCRYPTION_KEY_PREVIOUS',
    'GOOGLE_APPLICATION_CREDENTIALS', 'BROWSER_WORKER_URL', 'BROWSER_WORKER_URL2',
    'FREEAI_API_BASE_URL', 'DESH_API_BASE_URL', 'SEARXNG_URL', 'FREE_LLM_API_URL',
    'AGENT_FIRESTORE_UID', 'ALLOW_GITHUB_SYNC', 'RAILWAY_MCP_ALLOW_WRITES',
    'STRIPE_MCP_ALLOW_WRITES', 'SUPABASE_MCP_ALLOW_WRITES', 'FREE_TIER_ENABLED',
    'NODE_OPTIONS', 'TRUST_PROXY', 'WORKER_EXPECTED_HOST', 'MAX_CONNECTIONS',
    'TURN_MAX_CONCURRENT', 'OCR_CLI_PATH',
  ]) names.add(extra);
  names.delete('NODE_ENV');
  names.delete('PORT');
  names.delete('NODE_VERSION');
  return [...names];
})();

interface FileResult {
  file: string;
  ok: boolean;
  ms: number;
  detail: string;
  xfailReason?: string;
  skipLines: string[];
  skipCount: number;
}

const results: FileResult[] = [];
for (const file of selected) {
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
  for (const name of SCRUBBED_ENV) testEnv[name] = '';
  // B24-L1: TRUST_PROXY is scrubbed empty above (the production
  // default: proxy headers untrusted). The handful of tests that
  // simulate client IPs via X-Forwarded-For set TRUST_PROXY=1
  // themselves, so the default configuration is the tested one.
  // B24-L6: async spawn in its own process group so a timeout kills
  // grandchildren (spawned servers/MCP/Chrome) too, not just the tsx
  // child — orphans held ports and poisoned later files. Output is
  // capped at the same 16 MB (ENOBUFS label preserved).
  const run = await new Promise<{
    status: number | null; signal: NodeJS.Signals | null;
    stdout: string; stderr: string; error?: NodeJS.ErrnoException;
  }>((resolve) => {
    const child = spawn(runner, [...runnerArgs, file], {
      cwd: REPO_ROOT, env: testEnv, detached: process.platform !== 'win32',
    });
    let stdout = ''; let stderr = ''; let settled = false;
    const finish = (r: { status: number | null; signal: NodeJS.Signals | null; error?: NodeJS.ErrnoException }): void => {
      if (settled) return; settled = true;
      clearTimeout(timer);
      resolve({ ...r, stdout, stderr });
    };
    const killGroup = (): void => {
      if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } }
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => {
      const err = new Error(`timed out after ${String(PER_FILE_TIMEOUT_MS / 1000)}s`) as NodeJS.ErrnoException;
      err.code = 'ETIMEDOUT';
      killGroup();
      finish({ status: null, signal: 'SIGKILL', error: err });
    }, PER_FILE_TIMEOUT_MS);
    const onData = (which: 'stdout' | 'stderr') => (chunk: Buffer): void => {
      if (which === 'stdout') stdout += chunk.toString('utf-8'); else stderr += chunk.toString('utf-8');
      if (stdout.length + stderr.length > 16 * 1024 * 1024) {
        const err = new Error('output exceeded maxBuffer') as NodeJS.ErrnoException;
        err.code = 'ENOBUFS';
        killGroup();
        finish({ status: null, signal: 'SIGKILL', error: err });
      }
    };
    child.stdout?.on('data', onData('stdout'));
    child.stderr?.on('data', onData('stderr'));
    child.on('error', (err) => finish({ status: null, signal: null, error: err as NodeJS.ErrnoException }));
    child.on('close', (status, signal) => finish({ status, signal }));
  });
  const ms = Date.now() - started;
  // A24-M2: keep the tail of BOTH streams (stdout carries the
  // check()/ok: progress; stderr-only detail used to drop it).
  const tail = (s: string | undefined, label: string): string => {
    if (!s || !s.trim()) return '';
    const lines = s.trimEnd().split('\n');
    return `--- ${label} (last ${String(Math.min(40, lines.length))} of ${String(lines.length)} lines) ---\n${lines.slice(-40).join('\n')}`;
  };
  // A24-H3: surface loud-SKIP lines from PASSING files too, so a
  // green run cannot silently mean "less was verified".
  // B24-L2: broader skip phrasings; the summary counts ALL matched
  // lines (display is capped per file, the count is not).
  const allSkipLines = `${run.stdout ?? ''}\n${run.stderr ?? ''}`
    .split('\n')
    .filter((l) => /\(SKIP:|SKIPPED \(|\[SKIP\]|^\s*SKIP[: ]|skipped \(.*not verified/i.test(l));
  const skipLines = allSkipLines.slice(0, 10);
  // A24-M2: full per-file logs when TEST_LOG_DIR is set (CI artifact).
  if (process.env.TEST_LOG_DIR) {
    fs.mkdirSync(process.env.TEST_LOG_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(process.env.TEST_LOG_DIR, `${rel.replace(/[^A-Za-z0-9]+/g, '_')}.log`),
      `exit=${String(run.status)} signal=${String(run.signal)}\n--- stdout ---\n${run.stdout ?? ''}\n--- stderr ---\n${run.stderr ?? ''}`,
    );
  }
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
    detail = [tail(run.stdout, 'stdout'), tail(run.stderr, 'stderr')].filter(Boolean).join('\n') || `exit ${String(run.status)}`;
  }
  // B24-H1: XFAIL only for the exact expected failing-check set on a
  // clean non-zero exit. Crash/timeout/signal/no-summary/extra or
  // different checks = FAIL (xfailReason stays undefined).
  const expectedFail = EXPECTED_FAIL.get(rel);
  let xfailReason: string | undefined;
  if (expectedFail && !ok && !run.error && run.status !== null) {
    const failedChecks = parseFailedChecks(`${run.stdout ?? ''}\n${run.stderr ?? ''}`, expectedFail.checks);
    const exact = failedChecks !== null
      && failedChecks.length === expectedFail.checks.length
      && expectedFail.checks.every((c) => failedChecks.includes(c));
    if (exact) {
      xfailReason = expectedFail.reason;
    } else {
      detail = `EXPECTED-FAIL MISMATCH: ${rel} failed, but not with exactly the ${String(expectedFail.checks.length)} owner-declined checks (${expectedFail.checks.join(' | ')}). This is a real failure, not an XFAIL.\n${detail}`;
    }
  } else if (expectedFail && ok) {
    xfailReason = expectedFail.reason; // XPASS path below
  }
  results.push({ file: rel, ok, ms, detail, xfailReason, skipLines, skipCount: allSkipLines.length });
  const label = xfailReason ? (ok ? 'XPASS' : 'XFAIL') : ok ? 'PASS' : 'FAIL';
  console.log(`${label} ${rel} (${((ms / 1000).toFixed(1))}s)`);
  for (const l of skipLines) console.log(`      ${l.trim()}`);
}

const passed = results.filter((r) => r.ok && !r.xfailReason);
const xfailed = results.filter((r) => !r.ok && r.xfailReason);
const xpassed = results.filter((r) => r.ok && r.xfailReason);
const failed = results.filter((r) => !r.ok && !r.xfailReason);
const skipCount = results.reduce((n, r) => n + r.skipCount, 0);
console.log(
  `\nrun-all-tests: ${String(passed.length)}/${String(results.length)} files passed` +
    (xfailed.length ? `, ${String(xfailed.length)} expected-fail (XFAIL)` : '') +
    (skipCount ? `, ${String(skipCount)} SKIP line(s) surfaced above` : '') +
    (isPartialRun ? ` [PARTIAL run: ${String(selected.length)} of ${String(files.length)} files — not the full gate]` : ''),
);
for (const f of xfailed) {
  console.log(`Expected failure (does not redden the suite): ${f.file}`);
  console.log(`  reason: ${f.xfailReason ?? ''}`);
  for (const line of f.detail.split('\n')) console.log(`      ${line}`);
}
if (xpassed.length > 0) {
  console.log('XPASS — expected-fail file(s) now PASS; remove the EXPECTED_FAIL entry or restore the test:');
  for (const f of xpassed) console.log(`  - ${f.file} (${f.xfailReason ?? ''})`);
}
if (failed.length > 0) {
  console.log('Failed files:');
  for (const f of failed) {
    console.log(`  - ${f.file}`);
    for (const line of f.detail.split('\n')) console.log(`      ${line}`);
  }
}
if (failed.length > 0 || xpassed.length > 0) process.exit(1);
