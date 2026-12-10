// Render memory-fix round (2026-12-10) — regression test for the OOM cap.
//
// Incident: 2026-12-10 14:51:33 +06, Render exit 134, "FATAL ERROR:
// Reached heap limit Allocation failed - JavaScript heap out of memory"
// (NODE_OPTIONS=--max-old-space-size=256). Trigger: a parallel-build
// turn spawned 4 coders at 14:35; heapUsed 88 -> 162 MB and kept
// climbing until the V8 limit. Same crash 11:07 the same day.
//
// What this test pins down (see memory-fix-research-R4.md for the
// measured base numbers and the reasoning behind each threshold):
//
//   1. CONTROL (in-process): with ample heap headroom, a 4-part build
//      still runs all 4 coders concurrently — the fix must not over-cap.
//   2. PRESSURE (child process, --max-old-space-size=256, heap filled
//      to ~82% of the limit): the run must NOT launch all 4 coders —
//      max concurrent coders <= 2. RED on base (no headroom check exists
//      anywhere on the launch path; runParallelCoders Promise.all's all
//      parts), GREEN once the fix enforces a memory-aware cap.
//   3. GROWTH (child process, --expose-gc): retained heap across
//      identical settled builds stays under 8 MB/build — a guard against
//      gross per-build retention regressions. Expected GREEN on base
//      (measured ~1.7 MB/build); it is a guard, not the red/green signal.
//
// FIX CONTRACT this test assumes (adapt the test if the fix lands
// differently — see the research file):
//   * The cap is enforced inside runParallelCoders (the single launch
//     site — Promise.all over all parts) or a helper it calls, so it
//     covers every caller, not only tryRunParallelBuild.
//   * The cap engages by the time heapUsed reaches ~80% of the
//     OLD-SPACE limit (headroom <= ~50 MB under the Render cap) — the
//     pressure child fills to ~82%, so any threshold at or below 80%
//     triggers it.
//   * The cap REDUCES concurrency (fewer simultaneous coders); it must
//     not wait unboundedly for headroom to recover (the pressure fill
//     is retained for the whole child run).
//
// HEAP-CAP MECHANICS (measured 2026-12-10, Node v24.22.1): node argv
// flags do NOT survive tsx — tsx re-spawns node and drops them (probe:
// `node --max-old-space-size=256 --expose-gc <tsx cli>` reports the
// DEFAULT 2240 MB limit and no global.gc). The heap cap and --expose-gc
// must travel via NODE_OPTIONS, which the respawn inherits. The child
// asserts the cap applied (heap_size_limit < 1000 MB) and fails loudly
// if it ever silently stops applying. Two further Node 24 facts the
// FIX must respect (both measured, see the research file):
//   (a) --max-old-space-size=256 yields heap_size_limit ≈ 448 MB, but
//       the process actually DIES when heap approaches ~256 MB (the
//       old-space size — fatal GC log: "Mark-Compact 255.6 MB").
//       heap_size_limit OVERSTATES the survivable heap by ~190 MB, so
//       fix code must NOT compute headroom from heap_size_limit; it
//       must use the old-space size (the --max-old-space-size value).
//       The pressure target below is therefore 82% of the
//       --max-old-space-size value (passed in via RENDER_MEM_CAP_MB),
//       not of heap_size_limit.
//   (b) `'x'.repeat(1MB)` strings do NOT raise heapUsed (V8 represents
//       them without 1 MB of heap — 300 such strings left heapUsed at
//       ~7 MB). The pressure fill uses 1 MB number arrays instead
//       (proven: 10 arrays raise heapUsed ~9 MB).
//
// Repo style: standalone `npx tsx server/agent/__tests__/test-render-memory-cap.ts`,
// node:assert. Run from the repo root. No network, no real API keys:
// the coder is stubbed at the coderFn seam (the same seam the existing
// parallel-coder tests use); all file work happens in temp dirs.
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import v8 from 'node:v8';

// Env is read at call time by some imported modules — set inert test values
// before the imports (same pattern as test-parallel-coders-audit20).
process.env.SERVER_AUTH_TOKEN = 'test-token';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.NODE_ENV = 'test';

const MB = 1048576;
const TEST_FILE = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(TEST_FILE), '..', '..', '..');
const TSX_CLI = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');

/** Realistic coder output: a part writes N files of ~15 KB each (a
 * 16000-token part budget is ~64 KB of text). Deterministic filler, not
 * one repeated literal, so V8 cannot share it away and under-count. */
const filler = (seed: string, bytes: number): string => {
  const chunk = `// ${seed} ` + 'abcdefghij'.repeat(64) + '\n';
  let out = '';
  while (out.length < bytes) out += chunk + String(out.length) + '\n';
  return out.slice(0, bytes);
};
const strictFor = (files: string[], bytesPerFile: number): string =>
  files.map((f) => `--- FILE: ${f} ---\n${filler(f, bytesPerFile)}\n--- END FILE ---`).join('\n');

const FOUR_PARTS = [
  { title: 'Pages', files: ['index.html', 'products.html', 'about.html'] },
  { title: 'Cart', files: ['cart.html', 'checkout.html'] },
  { title: 'App', files: ['src/App.tsx', 'src/main.tsx', 'src/index.css'] },
  { title: 'Components', files: ['src/components/Card.tsx', 'src/components/List.tsx', 'src/components/Nav.tsx'] },
];

const fakeKey = (id: string, provider: 'gemini' | 'groq' | 'openrouter'): { id: string; provider: 'gemini' | 'groq' | 'openrouter'; name: string; key: string; source: 'env'; cooldownUntil: number; uses: number } => (
  { id, provider, name: id, key: `fake-${id}`, source: 'env', cooldownUntil: 0, uses: 0 }
);

/** One 4-part build through the real runParallelCoders, with the coder
 * stubbed: 200 ms in flight per coder (so genuinely concurrent coders
 * overlap) and a max-concurrency probe. Returns max simultaneous
 * coderFn invocations and files written. */
async function runProbedBuild(
  runParallelCoders: (opts: Record<string, unknown>) => Promise<{ writtenFiles: string[] }>,
  sessionId: string,
): Promise<{ maxConcurrent: number; written: number }> {
  let concurrent = 0;
  let maxConcurrent = 0;
  const coderFn = async (o: { user: string }): Promise<{ text: string; model: string }> => {
    concurrent++;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    try {
      await new Promise<void>((r) => setTimeout(r, 200));
      const m = /YOUR PART \((\d+) of/.exec(o.user);
      const i = m ? Number.parseInt(m[1], 10) - 1 : 0;
      return { text: strictFor(FOUR_PARTS[i]?.files ?? [], 15_000), model: 'stub' };
    } finally {
      concurrent--;
    }
  };
  const result = await runParallelCoders({
    task: 'Build a small shop',
    architecture: 'Test shop, mobile-first',
    parts: FOUR_PARTS,
    keys: [fakeKey('k1', 'gemini'), fakeKey('k2', 'groq'), fakeKey('k3', 'openrouter'), fakeKey('k4', 'gemini')],
    spareKeys: [fakeKey('s1', 'groq')],
    sessionId,
    execCtx: { sessionId },
    coderFn,
  });
  return { maxConcurrent, written: result.writtenFiles.length };
}

// ---------------------------------------------------------------------------
// Child modes: the parent spawns this same file as
//   NODE_OPTIONS='--max-old-space-size=256 --expose-gc' node <tsx cli> <this file>
// with RENDER_MEM_CAP_CHILD=pressure|growth|band. The child prints machine-
// readable result lines; the parent judges them.
// ---------------------------------------------------------------------------
const childMode = process.env.RENDER_MEM_CAP_CHILD;
if (childMode === 'pressure' || childMode === 'growth' || childMode === 'band') {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `render-mem-cap-${childMode}-`));
  process.chdir(tmpDir);
  const { runParallelCoders, memoryAwareCoderCap } = await import('../parallelBuild.ts');
  const heapLimitMB = v8.getHeapStatistics().heap_size_limit / MB;
  // The cap must actually be in force: if tsx ever stops inheriting
  // NODE_OPTIONS, the limit silently reverts to the multi-GB default
  // and the pressure fill would allocate gigabytes instead of ~130 MB.
  assert.ok(heapLimitMB < 1000, `heap cap did not apply in the child: heap_size_limit is ${heapLimitMB.toFixed(0)} MB (expected < 1000 MB under --max-old-space-size=256 via NODE_OPTIONS)`);
  // Fatal ceiling: the OLD-SPACE size, NOT heap_size_limit (see header
  // note (a)). The parent passes the --max-old-space-size value in.
  const oldSpaceLimitMB = Number.parseInt(process.env.RENDER_MEM_CAP_MB ?? '', 10);
  assert.ok(
    Number.isFinite(oldSpaceLimitMB) && oldSpaceLimitMB >= 128 && oldSpaceLimitMB <= 1024,
    `RENDER_MEM_CAP_MB must carry the child's --max-old-space-size value, got ${JSON.stringify(process.env.RENDER_MEM_CAP_MB)}`,
  );
  const heapUsedMB = (): number => process.memoryUsage().heapUsed / MB;

  if (childMode === 'band') {
    // R2-P1-S02-L1: fill to ~60% of the OLD-SPACE ceiling (~154 MB of
    // 256 MB) — inside the band where the 70% target (179 MB) leaves
    // less than one Antigravity reserve (64 MB): floor((179-154)/64)
    // = 0. The cap must be 0, not 1 — the old Math.max(1, …) clamp
    // launched a coder the reserve math says does not fit. Same
    // retained-array fill as the pressure mode.
    const targetMB = 0.60 * oldSpaceLimitMB;
    const fill: number[][] = [];
    (globalThis as unknown as { __r4PressureFill: number[][] }).__r4PressureFill = fill;
    let seed = 0;
    while (heapUsedMB() < targetMB) fill.push(new Array<number>(125000).fill(seed++));
    const used = heapUsedMB();
    const cap = memoryAwareCoderCap('antigravity');
    console.log(`BAND oldSpaceLimit=${oldSpaceLimitMB}MB heapUsed=${used.toFixed(1)}MB cap=${cap}`);
    console.log(`RESULT cap=${cap}`);
  } else if (childMode === 'pressure') {
    // Fill the V8 heap to ~82% of the OLD-SPACE ceiling (~256 MB under
    // --max-old-space-size=256), i.e. ~46 MB headroom: unambiguously
    // "low headroom" for any cap that engages by 80% usage, while
    // leaving room for the build itself. Fill = retained 1 MB number
    // arrays (see header note (b) — repeat-strings do not raise
    // heapUsed, so they cannot create pressure at all).
    const targetMB = 0.82 * oldSpaceLimitMB;
    const fill: number[][] = [];
    (globalThis as unknown as { __r4PressureFill: number[][] }).__r4PressureFill = fill;
    let seed = 0;
    while (heapUsedMB() < targetMB) fill.push(new Array<number>(125000).fill(seed++));
    const used = heapUsedMB();
    console.log(`PRESSURE oldSpaceLimit=${oldSpaceLimitMB}MB heapSizeLimit=${heapLimitMB.toFixed(0)}MB heapUsed=${used.toFixed(1)}MB usedPctOfOldSpace=${((used / oldSpaceLimitMB) * 100).toFixed(0)}%`);
    assert.ok(used / oldSpaceLimitMB >= 0.75, `pressure not achieved: heapUsed ${used.toFixed(1)} MB is under 75% of the ${oldSpaceLimitMB} MB old-space limit`);
    const { maxConcurrent, written } = await runProbedBuild(runParallelCoders as never, `r4-pressure-${Date.now()}`);
    console.log(`PRESSURE maxConcurrent=${maxConcurrent} written=${written} heapUsedAfter=${heapUsedMB().toFixed(1)}MB`);
    console.log(`RESULT maxConcurrent=${maxConcurrent}`);
  } else {
    // Growth guard: 4 identical builds, triple-gc settle between them
    // (a single gc() is unreliable — see the research file: build 1's
    // garbage once survived the settle and only left on build 2).
    // Deltas are taken post-warmup (build 3 and 4 vs their predecessor).
    const gc = (globalThis as unknown as { gc?: () => void }).gc;
    assert.ok(typeof gc === 'function', 'growth child must run with --expose-gc');
    const settle = async (): Promise<void> => {
      gc(); gc(); gc();
      await new Promise<void>((r) => setImmediate(r));
    };
    const settled: number[] = [];
    for (let i = 1; i <= 4; i++) {
      const { maxConcurrent, written } = await runProbedBuild(runParallelCoders as never, `r4-growth-${i}`);
      assert.strictEqual(written, 11, `growth build ${i} must write all 11 files, wrote ${written}`);
      await settle();
      settled.push(heapUsedMB());
      console.log(`GROWTH build=${i} maxConcurrent=${maxConcurrent} settledHeap=${settled[i - 1]!.toFixed(1)}MB`);
    }
    const deltas = [settled[2]! - settled[1]!, settled[3]! - settled[2]!];
    console.log(`RESULT growthPerBuildMB=${deltas.map((d) => d.toFixed(2)).join(',')} maxConcurrent=${4}`);
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Parent: control + the two child checks.
// ---------------------------------------------------------------------------
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'render-mem-cap-'));
process.chdir(tmpDir);

const { runParallelCoders } = await import('../parallelBuild.ts');

let checks = 0;
function check(name: string, fn: () => void): void {
  fn();
  checks++;
  console.log(`ok - ${name}`);
}

/** Spawn this file as a child under the Render heap cap and return its
 * stdout. The cap travels via NODE_OPTIONS (see the header: tsx drops
 * node argv flags when it re-spawns). Fails the test (with the child's
 * output attached) on spawn error, timeout, or non-zero exit — except
 * that the PRESSURE child's exit code is judged by the parent from its
 * RESULT line, so a child that ran but reported maxConcurrent=4 must
 * exit 0 (it does: the child only throws on harness errors). */
function runChild(mode: 'pressure' | 'growth' | 'band'): string {
  const run = spawnSync(
    process.execPath,
    [TSX_CLI, TEST_FILE],
    {
      cwd: tmpDir,
      encoding: 'utf-8',
      timeout: 120_000,
      maxBuffer: 16 * 1024 * 1024,
      env: {
        ...process.env,
        RENDER_MEM_CAP_CHILD: mode,
        RENDER_MEM_CAP_MB: '256',
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --max-old-space-size=256 --expose-gc`.trim(),
      },
    },
  );
  if (run.error) assert.fail(`child ${mode} could not start: ${run.error.message}`);
  assert.strictEqual(
    run.status, 0,
    `child ${mode} exited ${String(run.status)}:\n--- stdout ---\n${run.stdout}\n--- stderr ---\n${run.stderr}`,
  );
  return run.stdout;
}

const resultLine = (out: string, key: string): string => {
  const m = new RegExp(`^RESULT .*\\b${key}=([^\\s]+)`, 'm').exec(out);
  assert.ok(m, `child output must carry RESULT ${key}=…:\n${out}`);
  return m[1]!;
};

// 1. CONTROL — ample headroom (this process runs under the default heap
// limit, ~GBs): all 4 coders must run concurrently. Guards against the
// fix over-capping.
{
  const { maxConcurrent, written } = await runProbedBuild(runParallelCoders as never, 'r4-control');
  assert.strictEqual(written, 11, `control build must write all 11 files, wrote ${written}`);
  check(`control: ample headroom runs all 4 coders concurrently (maxConcurrent=${maxConcurrent})`, () => {
    assert.strictEqual(maxConcurrent, 4, `with ample headroom all 4 coders must run concurrently, got ${maxConcurrent}`);
  });
}

// 2. PRESSURE — heap filled to ~82% of the 256 MB Render cap: the run
// must NOT launch all 4 coders. RED on base (4), GREEN once the fix
// enforces a memory-aware cap (<= 2: halved or serialised).
{
  const out = runChild('pressure');
  const maxConcurrent = Number.parseInt(resultLine(out, 'maxConcurrent'), 10);
  check(`pressure: low heap headroom caps concurrency (maxConcurrent=${maxConcurrent}, expected <= 2)`, () => {
    assert.ok(
      maxConcurrent <= 2,
      `under low heap headroom at most 2 coders may run at once, got ${maxConcurrent} — no memory-aware cap is enforced (base behaviour). Child output:\n${out}`,
    );
  });
}

// 3. GROWTH — retained heap across identical settled builds stays under
// 8 MB/build. Guard only (GREEN on base at ~1.7 MB/build); the red/green
// signal is check 2.
{
  const out = runChild('growth');
  const deltas = resultLine(out, 'growthPerBuildMB').split(',').map(Number);
  check(`growth: retained heap stays under 8 MB/build (deltas=${deltas.map((d) => d.toFixed(2)).join(', ')} MB)`, () => {
    for (const d of deltas) {
      assert.ok(d <= 8, `retained heap grew ${d.toFixed(2)} MB across one identical build (bound 8 MB/build). Child output:\n${out}`);
    }
  });
}

// 4. BAND (R2-P1-S02-L1) — heap at ~60% of the 256 MB cap sits inside
// the band where the 70% target leaves less than one Antigravity
// reserve: floor((179-154)/64) = 0. The cap must be 0 — the old
// Math.max(1, …) clamp returned 1 and launched a coder the reserve
// math says does not fit. RED on the old clamp (1), GREEN now (0).
{
  const out = runChild('band');
  const cap = Number.parseInt(resultLine(out, 'cap'), 10);
  check(`band: headroom below one reserve caps to 0 (cap=${cap})`, () => {
    assert.strictEqual(cap, 0, `with heap at ~60% of the 256 MB ceiling — under 64 MB below the 70% target — the Antigravity cap must be 0, got ${cap}. Child output:\n${out}`);
  });
}

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(`\n${String(checks)} checks passed — test-render-memory-cap`);
