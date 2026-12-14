// Failover Phase 6+7 proof — parallelBuild leases + ledger keyName + cap.
// Run: npx tsx scripts/failover-p6c-proof.mts
// Fake keys only, no network, no real keys. Runs in a throwaway tmp dir
// (like scripts/parallel-build-proof.mts), so no state backup is needed.
// Proves:
//  (a) runParallelCoders leases each coder's key under the run's holder
//      while the coders run, and releases every lease in a finally —
//      even when a coder throws.
//  (b) The per-agent usage ledger steps carry keyName (the pool key id
//      pinned for that coder).
//  (c) The parallel-coder cap: PARALLEL_CODERS_MAX defaults to 4, is
//      tunable 1..8 via env (0 clamps to 1, 9 clamps to 8, non-numeric
//      falls back to 4), and splitPlanIntoParts enforces it.
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// --- Fake keys (obviously not real) ---------------------------------------
// 3 Gemini keys: assignDistinctKeys is Gemini-first by standing rule
// (Groq/OpenRouter are fallback-only, used only when ZERO Gemini keys
// are available), so 3 parallel parts need 3 Gemini keys. The Groq key
// stays in the fixture to pin that it is NOT picked while Gemini keys
// remain — the old fixture's 2 Gemini + 1 Groq only yielded 2 keys.
process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYP6A,AIzaFAKEKEYP6B,AIzaFAKEKEYP6C';
process.env.GROQ_API_KEYS = 'gsk_FAKEGROQKEYP6';
process.env.OPENROUTER_API_KEYS = '';
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;
delete process.env.PARALLEL_CODERS_MAX; // default cap (4) for this process

// --- Temp workspace (coders write under <tmp>/projects) --------------------
const tmp = await mkdtemp(path.join(tmpdir(), 'p6c-proof-'));
process.chdir(tmp);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const parallelBuildUrl = new URL('../server/agent/parallelBuild.ts', import.meta.url).pathname;

// --- Global fetch stub (only the model-catalog discovery the chain
// resolver performs; provider calls never happen — the stub coder does
// the work, so anything else is an error) -------------------------------
globalThis.fetch = (input: string | URL | Request): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  if (url.startsWith('https://generativelanguage.googleapis.com/v1beta/models?key=')) {
    return Promise.resolve(new Response(JSON.stringify({ models: [
      { name: 'models/gemini-4-hydrogen', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.1-flash-lite', supportedGenerationMethods: ['generateContent'] },
    ] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  if (url === 'https://openrouter.ai/api/v1/models') {
    return Promise.resolve(new Response(JSON.stringify({ data: [
      { id: 'google/gemma-4-31b-it:free', context_length: 100000 },
    ] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  return Promise.reject(new Error('Unexpected fetch in p6c proof: ' + url));
};

const {
  splitPlanIntoParts, assignDistinctKeys, runParallelCoders, parallelBuildLeaseHolder,
} = await import('../server/agent/parallelBuild.ts');
const { getKeyLease } = await import('../server/agent/keyState.ts');
const { newTurnUsage } = await import('../server/agent/usage.ts');

let passed = 0;
const ok = (name: string, fn: () => void | Promise<void>) => {
  const r = fn();
  if (r && typeof r.then === 'function') return r.then(() => { passed++; console.log(`  PASS ${name}`); });
  passed++;
  console.log(`  PASS ${name}`);
};

const PLAN_3_PARTS = [
  'ARCHITECTURE: A three-page shop. Shared design: indigo theme, system font.',
  'FILE OPERATIONS: create projects/index.html, projects/shop.html, projects/styles.css, projects/app.js.',
  'PARTS:',
  '1. Structure — files: projects/index.html, projects/shop.html',
  '2. Styling — files: projects/styles.css',
  '3. Logic — files: projects/app.js',
].join('\n');

const HOLDER = parallelBuildLeaseHolder('p6c-proof');
const { registerPairing: registerP6c } = await import('../server/agent/pairingRegistry.ts');
registerP6c('p6c-proof-owner');
const keys = await assignDistinctKeys(3, HOLDER, 'p6c-proof-owner');
assert.equal(keys.length, 3, `expected 3 assigned keys, got ${String(keys.length)}`);
assert.ok(keys.every((k) => k.provider === 'gemini'),
  'Gemini-first: all assigned keys must be Gemini while Gemini keys remain (the Groq key is fallback-only, never picked alongside Gemini)');
const keyById = new Map(keys.map((k) => [k.id, k]));
const knownHolders = new Set([HOLDER]);

// Lease assertions inside a coder must not throw mid-run (a throw would
// fail the coder and mask the real failure) — collect them and assert
// after the run.
const leaseCheckErrors: string[] = [];
const stubCoder = async (o: { user: string; pinKeyId?: string; leaseHolder?: string }) => {
  // The coder must receive this run's lease holder (threaded through to
  // its router calls so its own leased key stays selectable).
  if (o.leaseHolder === undefined || !knownHolders.has(o.leaseHolder)) {
    leaseCheckErrors.push(`coder must receive a known lease holder, got ${String(o.leaseHolder)}`);
  }
  // (a) While a coder runs, its key must be leased under this run's holder.
  const key = keyById.get(o.pinKeyId ?? '');
  if (!key) { leaseCheckErrors.push(`stub coder got unknown pinKeyId ${String(o.pinKeyId)}`); }
  else {
    const lease = await getKeyLease(key.provider, key.key);
    if (!lease) leaseCheckErrors.push(`key ${key.id} must be leased while its coder runs`);
    else {
      if (!knownHolders.has(lease.holder)) leaseCheckErrors.push(`lease holder must be one of ${[...knownHolders].join(', ')}, got ${lease.holder}`);
      if (lease.expiresAt <= Date.now()) leaseCheckErrors.push(`lease for ${key.id} must not be expired while the coder runs`);
    }
  }
  const files = [...o.user.matchAll(/^- (projects\/\S+)$/gm)].map((m) => m[1]);
  const text = files.map((f) =>
    f.endsWith('.html')
      ? `--- FILE: ${f} ---\n<!DOCTYPE html><html><head><title>T</title></head><body>MARKER-${f}</body></html>\n--- END FILE ---`
      : `--- FILE: ${f} ---\n/* MARKER-${f} */\n--- END FILE ---`).join('\n');
  return { text, model: 'stub-model' };
};

const ledger = newTurnUsage('p6c-proof');
const result = await runParallelCoders({
  task: 'Build a three-page shop',
  architecture: 'Shared design: indigo theme.',
  parts: splitPlanIntoParts(PLAN_3_PARTS) ?? [],
  keys,
  sessionId: 'p6c-proof',
  execCtx: { sessionId: 'p6c-proof', onAgentStep: () => {} },
  coderFn: stubCoder,
  usageLedger: ledger,
  leaseHolder: HOLDER,
});

await ok('leases are held during the run and released in finally', async () => {
  assert.deepEqual(leaseCheckErrors, [], `lease checks during the run failed: ${leaseCheckErrors.join('; ')}`);
  for (const k of keys) {
    assert.equal(await getKeyLease(k.provider, k.key), null, `key ${k.id} must be released after the run`);
  }
  // C1 (audit20): bare projects/<file> plan paths land in the session
  // dir — writtenFiles are session targets, not global projects/.
  assert.deepEqual([...result.writtenFiles].sort(), ['projects/p6c-proof/app.js', 'projects/p6c-proof/index.html', 'projects/p6c-proof/shop.html', 'projects/p6c-proof/styles.css']);
});

await ok('ledger steps carry keyName — the pool key id pinned per coder', () => {
  const coderSteps = ledger.steps.filter((s) => s.agent === 'parallel-coder');
  assert.equal(coderSteps.length, 3, `expected 3 parallel-coder ledger steps, got ${String(coderSteps.length)}`);
  assert.deepEqual(
    coderSteps.map((s) => s.keyName).sort(),
    keys.map((k) => k.id).sort(),
    'each ledger step must name the key its coder was pinned to',
  );
});

// (a2) A throwing coder: its files fail, the others merge, and ALL leases
// are still released (the finally runs even when the merge path throws
// or a worker rejects).
const holder2 = parallelBuildLeaseHolder('p6c-proof-throw');
knownHolders.add(holder2);
const keys2 = await assignDistinctKeys(3, holder2, 'p6c-proof-owner');
for (const k of keys2) keyById.set(k.id, k);
const failingCoder = async (o: { user: string; pinKeyId?: string }) => {
  if (o.user.includes('projects/styles.css')) throw new Error('stub coder boom');
  return stubCoder(o);
};
const result2 = await runParallelCoders({
  task: 'Build a three-page shop',
  architecture: 'Shared design: indigo theme.',
  parts: splitPlanIntoParts(PLAN_3_PARTS) ?? [],
  keys: keys2,
  sessionId: 'p6c-proof-throw',
  execCtx: { sessionId: 'p6c-proof-throw', onAgentStep: () => {} },
  coderFn: failingCoder,
  leaseHolder: holder2,
});
await ok('throwing coder: its files fail, others merge, all leases released', async () => {
  // failedFiles are plan strings (established contract); writtenFiles are
  // session targets (C1) — session 'p6c-proof-throw'.
  assert.deepEqual(result2.failedFiles, ['projects/styles.css']);
  assert.ok(result2.writtenFiles.includes('projects/p6c-proof-throw/index.html'));
  for (const k of keys2) {
    assert.equal(await getKeyLease(k.provider, k.key), null, `key ${k.id} must be released after a throwing run`);
  }
});

// (c) Cap enforcement: splitPlanIntoParts caps the part count, and the
// exported PARALLEL_CODERS_MAX reads + clamps the env var at import time
// (each env value needs its own process — the const is computed once).
const PLAN_6_PARTS = [
  'ARCHITECTURE: Six pages.',
  'FILE OPERATIONS: create projects/p1.html, projects/p2.html, projects/p3.html, projects/p4.html, projects/p5.html, projects/p6.html.',
  'PARTS:',
  '1. P1 — files: projects/p1.html',
  '2. P2 — files: projects/p2.html',
  '3. P3 — files: projects/p3.html',
  '4. P4 — files: projects/p4.html',
  '5. P5 — files: projects/p5.html',
  '6. P6 — files: projects/p6.html',
].join('\n');
await ok('splitPlanIntoParts enforces the cap (default 4, explicit 8/1)', () => {
  assert.equal(splitPlanIntoParts(PLAN_6_PARTS)?.length, 4, 'default cap must yield 4 parts');
  assert.equal(splitPlanIntoParts(PLAN_6_PARTS, 8)?.length, 6, 'maxParts 8 must yield all 6 parts');
  assert.equal(splitPlanIntoParts(PLAN_6_PARTS, 1)?.length, 1, 'maxParts 1 must yield 1 part');
});

function capInSubprocess(envValue: string | undefined): number {
  const env = { ...process.env };
  if (envValue === undefined) delete env.PARALLEL_CODERS_MAX;
  else env.PARALLEL_CODERS_MAX = envValue;
  const tsxBin = path.join(repoRoot, 'node_modules', '.bin', 'tsx');
  const out = execFileSync(tsxBin, ['-e',
    `import('${parallelBuildUrl}').then((m) => console.log(m.PARALLEL_CODERS_MAX));`,
  ], { env, cwd: repoRoot, encoding: 'utf-8', timeout: 120000 });
  return Number.parseInt(out.trim(), 10);
}
await ok('PARALLEL_CODERS_MAX env: unset 4, 8 -> 8, 1 -> 1, 0 -> 1, 9 -> 8, abc -> 4', () => {
  assert.equal(capInSubprocess(undefined), 4, 'unset must default to 4');
  assert.equal(capInSubprocess('8'), 8);
  assert.equal(capInSubprocess('1'), 1);
  assert.equal(capInSubprocess('0'), 1, '0 must clamp to 1');
  assert.equal(capInSubprocess('9'), 8, '9 must clamp to 8');
  assert.equal(capInSubprocess('abc'), 4, 'non-numeric must fall back to 4');
});

// The throwaway tmp dir holds the proof's projects + key-state; leave it
// for the OS to clean (nothing under the repo was touched).
console.log(`\nFAILOVER P6C PROOF: ${String(passed)} checks passed, 0 failed.`);
