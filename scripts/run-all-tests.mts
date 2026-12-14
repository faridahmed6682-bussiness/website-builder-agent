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

// A24-L5: minimum-count floors per directory — a deleted test file
// must shrink the gate loudly, not silently (worker dir already had
// this guard above; now every source dir does). Floors sit below the
// current counts (301/1/2/43 at 4326d98) so normal churn is fine;
// lower a floor only in the same commit that deletes the files.
const FLOORS: ReadonlyArray<readonly [string, number, number]> = [
  ['server/agent/__tests__', testFiles.length, 290],
  ['server/worker/__tests__', workerTestFiles.length, 1],
  ['src/lib/__tests__', clientTestFiles.length, 2],
  ['scripts/*-proof.mts', proofFiles.length, 40],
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
const EXPECTED_FAIL: ReadonlyMap<string, string> = new Map([
  [
    'server/agent/__tests__/test-sec-h1-close.ts',
    'owner decision 2026-12-06: SEC-H1 gates deliberately open (4 checks); remove this entry only when the gates are closed',
  ],
]);

// A24-M1: argv selection. Filter/shard/list are for debugging and CI
// sharding; a filtered run says so in its summary and is not the gate.
const argv = process.argv.slice(2);
const listOnly = argv.includes('--list');
const shardArg = argv.find((a) => a.startsWith('--shard='));
const filterArg = argv.find((a) => !a.startsWith('--'));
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
const SCRUBBED_ENV = [
  'GEMINI_API_KEYS', 'GEMINI_API_KEY', 'GROQ_API_KEYS', 'GROQ_API_KEY',
  'OPENROUTER_API_KEYS', 'OPENROUTER_API_KEY', 'FREEAI_API_TOKEN',
  'FREE_TIER_IDENTITY_SALT', 'ROUTER_API_KEY', 'FREE_LLM_API_KEY',
  'GITHUB_TOKEN', 'GITHUB_OAUTH_CLIENT_SECRET', 'GITHUB_TOKEN_ENCRYPTION_KEY',
  'RENDER_API_KEY', 'RENDER_DEPLOY_HOOK_URL', 'BROWSER_WORKER_KEY',
  'FIREBASE_TOKEN', 'FIREBASE_CONFIG_ENCRYPTION_KEY', 'FIREBASE_SERVICE_ACCOUNT_JSON',
  'GOOGLE_OAUTH_CLIENT_SECRET', 'GOOGLE_OAUTH_REFRESH_TOKEN',
  'KEY_POOL_ENCRYPTION_KEY', 'SERVER_AUTH_TOKEN',
  'SUPABASE_ACCESS_TOKEN', 'STRIPE_SECRET_KEY', 'SENTRY_AUTH_TOKEN',
  'RAILWAY_API_TOKEN', 'GSC_CLIENT_SECRET', 'GSC_REFRESH_TOKEN',
  'ZAI_API_KEY', 'AGNES_API_KEY', 'REQUESTY_API_KEY', 'CLOUDFLARE_WORKERS_AI_TOKEN',
  'XKIRO_API_KEY', 'SAMBANOVA_API_KEY', 'ROUTEWAY_API_KEY', 'BAZAARLINK_API_KEY',
  'NARA_API_KEY', 'TOKENHARBOR_API_KEY', 'NSCALE_API_KEY', 'NOVITA_API_KEY',
  'SEALION_API_KEY', 'BYTEZ_API_KEY', 'MORPH_API_KEY', 'SENSENOVA_API_KEY',
  'PUBLICAI_API_KEY', 'INFERENCE_NET_API_KEY', 'LONGCAT_API_KEY',
] as const;

interface FileResult {
  file: string;
  ok: boolean;
  ms: number;
  detail: string;
  xfailReason?: string;
  skipLines: string[];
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
  // A24-M2: keep the tail of BOTH streams (stdout carries the
  // check()/ok: progress; stderr-only detail used to drop it).
  const tail = (s: string | undefined, label: string): string => {
    if (!s || !s.trim()) return '';
    const lines = s.trimEnd().split('\n');
    return `--- ${label} (last ${String(Math.min(40, lines.length))} of ${String(lines.length)} lines) ---\n${lines.slice(-40).join('\n')}`;
  };
  // A24-H3: surface loud-SKIP lines from PASSING files too, so a
  // green run cannot silently mean "less was verified".
  const skipLines = `${run.stdout ?? ''}\n${run.stderr ?? ''}`
    .split('\n')
    .filter((l) => /\(SKIP:|SKIPPED \(|skipped \(.*not verified/.test(l))
    .slice(0, 10);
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
  const xfailReason = EXPECTED_FAIL.get(rel);
  results.push({ file: rel, ok, ms, detail, xfailReason, skipLines });
  const label = xfailReason ? (ok ? 'XPASS' : 'XFAIL') : ok ? 'PASS' : 'FAIL';
  console.log(`${label} ${rel} (${((ms / 1000).toFixed(1))}s)`);
  for (const l of skipLines) console.log(`      ${l.trim()}`);
}

const passed = results.filter((r) => r.ok && !r.xfailReason);
const xfailed = results.filter((r) => !r.ok && r.xfailReason);
const xpassed = results.filter((r) => r.ok && r.xfailReason);
const failed = results.filter((r) => !r.ok && !r.xfailReason);
const skipCount = results.reduce((n, r) => n + r.skipLines.length, 0);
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
