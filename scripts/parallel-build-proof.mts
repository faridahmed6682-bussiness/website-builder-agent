// Parallel-build proof tests — stubs ONLY, no real API keys, no network.
// Run: npx tsx scripts/parallel-build-proof.mts
// Proves:
//  1. splitPlanIntoParts parses a structured PARTS: section into disjoint parts.
//  2. A single-file plan / "PARTS: none" -> null (serial path, zero extra calls).
//  3. No PARTS: section -> the file-list fallback groups files into parts.
//  4. assignDistinctKeys gives one DISTINCT Gemini key per part
//     (Gemini-first: Groq/OpenRouter only when zero Gemini keys exist;
//     fewer keys than parts when the Gemini pool is short — the caller
//     caps the parts to the keys).
//  5. runParallelCoders really overlaps in time (all workers alive at once),
//     writes each part's files correctly, never shares a key between workers,
//     and reports a preview URL for the HTML part.
//  6. A worker that fails only fails its own files; the other parts still merge.
//  7. Router key pinning: routeChatCompletion tries the pinned key FIRST.
//  8. parseCoderOutput accepts only assigned files and ignores truncated blocks.
//  9. Cancel before launch -> nothing written, cancelled reported.
// 10. tryRunParallelBuild runs once per turn (second call for the same session
//     is a no-op) and merges via the real hook path.
// 11. Phase 5 project diversity: assignDistinctKeys prefers DISTINCT Gemini
//     project units — two Gemini keys in one project + one Groq key yields
//     two Gemini keys from distinct units (one same-project key + the
//     unlabeled third key), never Groq while Gemini keys remain.
import assert from 'node:assert';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { RouterKey } from '../server/router/keys.ts';
import type { ToolExecutionContext } from '../server/agent/geminiService.ts';
import type { CoderFn } from '../server/agent/parallelBuild.ts';

// --- Fake keys (obviously not real) ---------------------------------------
process.env.GEMINI_API_KEYS = 'AIzaFAKEGEMINIONE,AIzaFAKEGEMINITWO,AIzaFAKEGEMINITHREE';
process.env.GROQ_API_KEYS = 'gsk_FAKEGROQONE,gsk_FAKEGROQTWO';
process.env.OPENROUTER_API_KEYS = 'sk-or-v1-FAKEORONE,sk-or-v1-FAKEORTWO';
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;
delete process.env.PARALLEL_CODERS_MAX; // default cap (4) for these tests

// --- Temp workspace (coders write under <tmp>/projects) --------------------
const tmp = await mkdtemp(path.join(tmpdir(), 'parallel-proof-'));
process.chdir(tmp);

// --- Global fetch stub (catalog discovery + provider calls) -----------------
const calls: Array<{ url: string; model?: string; key?: string }> = [];
const realFetch = globalThis.fetch;
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
const stubFetch: typeof fetch = (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
  const auth = new Headers(init?.headers).get('authorization') ?? '';
  const key = auth.startsWith('Bearer ') ? auth.slice(7) : auth;
  calls.push({ url, model: isRecord(body) && typeof body.model === 'string' ? body.model : undefined, key });
  if (url.startsWith('https://generativelanguage.googleapis.com/v1beta/models?')) {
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
  // Provider chat completions: 200 only for the pinned fake Gemini key TWO,
  // 429 for everything else (proves the pin is tried first).
  if (url.includes('generativelanguage.googleapis.com/v1beta/openai/chat/completions')) {
    if (key === 'AIzaFAKEGEMINITWO') {
      return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: 'ok from pinned key' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    return Promise.resolve(new Response(JSON.stringify({ error: { message: 'Quota exceeded', code: 429 } }),
      { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '1' } }));
  }
  if (url.includes('api.groq.com') || url.includes('openrouter.ai/api/v1/chat/completions')) {
    return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  return Promise.reject(new Error('Unexpected fetch: ' + url));
};
globalThis.fetch = stubFetch;

const { splitPlanIntoParts, assignDistinctKeys, runParallelCoders, parseCoderOutput, tryRunParallelBuild, clearParallelBuildForSession, parallelBuildLeaseHolder } =
  await import('../server/agent/parallelBuild.ts');
const { listRouterKeys } = await import('../server/router/keys.ts');
const { setProjectId, releaseKey } = await import('../server/agent/keyState.ts');
const { routeChatCompletion } = await import('../server/router/index.ts');
const { refreshCatalog } = await import('../server/agent/modelChain.ts');

await refreshCatalog();

let passed = 0;
const ok = (name: string, fn: () => void): void => {
  fn();
  passed++;
  console.log(`  PASS ${name}`);
};
const okAsync = async (name: string, fn: () => Promise<void>): Promise<void> => {
  await fn();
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

// 1-3. Plan splitting --------------------------------------------------------
ok('structured PARTS: parses into 3 disjoint parts', () => {
  const parts = splitPlanIntoParts(PLAN_3_PARTS);
  assert.ok(parts && parts.length === 3, `expected 3 parts, got ${String(parts?.length)}`);
  const allFiles = parts.flatMap((p) => p.files);
  assert.equal(allFiles.length, new Set(allFiles).size, 'files must be disjoint across parts');
  assert.deepEqual(parts[0].files, ['projects/index.html', 'projects/shop.html']);
  assert.deepEqual(parts[1].files, ['projects/styles.css']);
  assert.deepEqual(parts[2].files, ['projects/app.js']);
});
ok('single-file plan -> null (serial path, no extra calls)', () => {
  assert.equal(splitPlanIntoParts('ARCHITECTURE: one page.\nFILE OPERATIONS: create projects/index.html.\nPARTS:\n1. Page — files: projects/index.html'), null);
});
ok('"PARTS: none" -> null (planner says it cannot be split)', () => {
  assert.equal(splitPlanIntoParts('ARCHITECTURE: one page.\nFILE OPERATIONS: create projects/index.html.\nPARTS: none'), null);
});
ok('no PARTS: section -> file-list fallback groups files', () => {
  const parts = splitPlanIntoParts('ARCHITECTURE: shop.\nFILE OPERATIONS: create projects/index.html, projects/styles.css, projects/app.js.');
  assert.ok(parts && parts.length >= 2, `expected >=2 parts, got ${String(parts?.length)}`);
  const allFiles = parts.flatMap((p) => p.files);
  assert.equal(allFiles.length, 3);
  assert.equal(new Set(allFiles).size, 3);
});

// 4. Distinct-key assignment --------------------------------------------------
// Phase 6: assignDistinctKeys leases what it assigns (default holder
// parallel-build:standalone here), so the keys stay leased until the
// holder releases them. This test releases them explicitly afterwards —
// a direct assignDistinctKeys caller that never runs the coders owns
// its leases (runParallelCoders releases in a finally instead).
// Gemini-first (standing rule, 2026-12-02): coders get Gemini keys only;
// Groq/OpenRouter are used ONLY when zero Gemini keys are available.
// Only 3 Gemini keys exist in this fixture, so assignDistinctKeys(4)
// returns 3 — the caller caps parts to the keys (minimum 2, else serial).
// The old round-robin expectation (4 keys gemini/groq/openrouter/gemini)
// pinned pre-Gemini-first behaviour and is stale; the all-12 branch's
// attempt to satisfy it by reverting production to round-robin was a
// NO-GO for exactly that reason — the proof, not production, is fixed.
const { registerPairing } = await import('../server/agent/pairingRegistry.ts');
registerPairing('parallel-proof-owner');
const assigned = await assignDistinctKeys(4, undefined, 'parallel-proof-owner');
ok('assignDistinctKeys(4) -> 3 distinct Gemini keys (pool short, Gemini-first)', () => {
  assert.equal(assigned.length, 3, `expected 3 keys, got ${String(assigned.length)}`);
  assert.equal(new Set(assigned.map((k) => k.id)).size, 3, 'key ids must be distinct');
  assert.deepEqual(assigned.map((k) => k.provider), ['gemini', 'gemini', 'gemini']);
  console.log('  assigned keys:', assigned.map((k) => `${k.provider}:${k.id}`).join(' | '));
});
const defaultHolder = parallelBuildLeaseHolder();
// The assigned keys' values come from the pool itself (never literal
// key strings in the test — see the lease test below).
const geminiAssigned = assigned.filter((k: RouterKey) => k.provider === 'gemini').map((k: RouterKey) => k.key);
await okAsync('assignDistinctKeys leases are visible to the holder and hidden without one, then released', async () => {
  assert.ok(geminiAssigned.length >= 2, `expected >=2 assigned Gemini keys, got ${String(geminiAssigned.length)}`);
  const withoutHolder = (await listRouterKeys('gemini', { unfiltered: true })).map((k: RouterKey) => k.key);
  for (const v of geminiAssigned) {
    assert.ok(!withoutHolder.includes(v), 'a leased Gemini key must be hidden without a holder');
  }
  const withHolder = (await listRouterKeys('gemini', { leaseHolder: defaultHolder, unfiltered: true })).map((k: RouterKey) => k.key);
  for (const v of geminiAssigned) {
    assert.ok(withHolder.includes(v), 'a leased Gemini key must stay for its holder');
  }
  for (const k of assigned) {
    await releaseKey(k.provider, k.key, defaultHolder);
  }
  const afterRelease = (await listRouterKeys('gemini', { unfiltered: true })).map((k: RouterKey) => k.key);
  for (const v of geminiAssigned) {
    assert.ok(afterRelease.includes(v), 'a Gemini key must be selectable again after release');
  }
});

// 5-6. Parallel run with stub coders ------------------------------------------
// Phase 6: assignment and the runs share ONE holder (as tryRunParallelBuild
// does) — otherwise the assignment leases (default holder) would never be
// released by the runs' finally, and the keys would stay hidden from
// later holder-less listRouterKeys calls in this script.
const execCtx: ToolExecutionContext = { sessionId: 'parallel-proof', pairingId: 'parallel-proof-owner', onAgentStep: () => {} };
const parts = splitPlanIntoParts(PLAN_3_PARTS);
assert.ok(parts, 'expected PLAN_3_PARTS to split into parts');
const runHolder = parallelBuildLeaseHolder('parallel-proof');
const keys = await assignDistinctKeys(parts.length, runHolder, 'parallel-proof-owner');

const coderCalls: Array<{ pinKeyId?: string; startedAt: number; endedAt: number }> = [];
const stubCoder: CoderFn = async (o) => {
  const startedAt = Date.now();
  // L9: 1500-2000 ms sleeps on purpose — the overlap assertion (latest
  // start < earliest end) has the shortest sleep as its margin, and the
  // old 300 ms floor let a >300 ms scheduling delay on a loaded VM flip
  // a genuinely parallel run into a false failure.
  await new Promise((r) => setTimeout(r, 1500 + Math.random() * 500));
  const endedAt = Date.now();
  coderCalls.push({ pinKeyId: o.pinKeyId, startedAt, endedAt });
  const files = [...o.user.matchAll(/^- (projects\/\S+)$/gm)].map((m) => m[1]);
  const text = files.map((f: string) =>
    f.endsWith('.html')
      ? `--- FILE: ${f} ---\n<!DOCTYPE html><html><head><title>T</title></head><body>MARKER-${f}</body></html>\n--- END FILE ---`
      : `--- FILE: ${f} ---\n/* MARKER-${f} */\n--- END FILE ---`).join('\n');
  return { text, model: 'stub-model' };
};

const result = await runParallelCoders({
  task: 'Build a three-page shop',
  architecture: 'Shared design: indigo theme.',
  parts,
  keys,
  sessionId: 'parallel-proof',
  leaseHolder: runHolder,
  execCtx,
  coderFn: stubCoder,
});
ok('all 3 workers overlap in time (not serial)', () => {
  const maxStart = Math.max(...coderCalls.map((c) => c.startedAt));
  const minEnd = Math.min(...coderCalls.map((c) => c.endedAt));
  console.log(`  coder windows: ${coderCalls.map((c) => `${String(c.endedAt - c.startedAt)}ms`).join(', ')} | wall ${String(result.endedAt - result.startedAt)}ms`);
  assert.ok(maxStart < minEnd, `expected overlap: latest start ${String(maxStart)} must be before earliest end ${String(minEnd)}`);
  // NOTE: no wall < sum-of-workers assertion here. The overlap check above
  // is the direct proof of parallelism (all three workers alive at once).
  // Wall time also covers by-design serial phases — the pre-spawn lease
  // loop and the post-run merge/write — so under load it exceeds the sum
  // of the workers' own windows even when the workers fully overlap. A
  // wall assertion would be a load-dependent performance heuristic, not a
  // parallelism test, and it can fail while parallelism is proven — so it
  // is removed, not relaxed.
});
ok('no two workers share a key', () => {
  const usedKeys = coderCalls.map((c) => c.pinKeyId);
  assert.equal(new Set(usedKeys).size, usedKeys.length, `keys must be distinct, got ${usedKeys.join(', ')}`);
  // coderCalls record COMPLETION order (random sleeps) — compare as sets.
  assert.deepEqual([...result.parts.map((p) => p.keyId)].sort(), [...usedKeys].sort());
});
await okAsync('merge writes every part file with the right content + preview URL', async () => {
  // C1 (audit20): bare projects/<file> plan paths are re-rooted into the
  // session dir — writtenFiles are session targets, not global projects/.
  assert.deepEqual([...result.writtenFiles].sort(), ['projects/parallel-proof/app.js', 'projects/parallel-proof/index.html', 'projects/parallel-proof/shop.html', 'projects/parallel-proof/styles.css']);
  assert.deepEqual(result.failedFiles, []);
  for (const f of ['projects/index.html', 'projects/shop.html', 'projects/styles.css', 'projects/app.js']) {
    const content = await readFile(path.join(tmp, 'projects/parallel-proof', f.slice('projects/'.length)), 'utf-8');
    assert.ok(content.includes(`MARKER-projects/parallel-proof/${f.slice('projects/'.length)}`), `${f} must contain its marker`);
  }
  assert.ok(result.previewUrl, 'expected a preview URL from the HTML write');
  console.log('  previewUrl:', result.previewUrl);
});

// 6. A failing worker only fails its own files --------------------------------
coderCalls.length = 0;
const failingCoder: CoderFn = async (o) => {
  if (o.user.includes('styles.css')) throw new Error('stub coder boom');
  return stubCoder(o);
};
const result2 = await runParallelCoders({
  task: 'Build a three-page shop',
  architecture: 'Shared design: indigo theme.',
  parts,
  keys,
  sessionId: 'parallel-proof-2',
  leaseHolder: runHolder,
  execCtx: { sessionId: 'parallel-proof-2', pairingId: 'parallel-proof-owner', onAgentStep: () => {} },
  coderFn: failingCoder,
});
ok('failing worker -> only its files fail, other parts still merge', () => {
  // failedFiles are plan strings (the established contract — the
  // orchestrator maps them to session targets downstream); writtenFiles
  // are session targets (C1). Session here is 'parallel-proof-2'.
  assert.deepEqual(result2.failedFiles, ['projects/styles.css']);
  assert.ok(result2.writtenFiles.includes('projects/parallel-proof-2/index.html'));
  assert.ok(result2.writtenFiles.includes('projects/parallel-proof-2/app.js'));
  assert.equal(result2.parts.find((p) => p.title.startsWith('Styling'))?.status, 'failed');
});

// 7. Router key pinning ---------------------------------------------------------
const geminiKeys = await listRouterKeys('gemini', { unfiltered: true });
const pinned = geminiKeys.find((k) => k.key === 'AIzaFAKEGEMINITWO');
assert.ok(pinned, 'expected the second fake Gemini key in the pool');
calls.length = 0;
const routed = await routeChatCompletion({
    unfiltered: true,
  model: 'auto:smart',
  messages: [{ role: 'user', content: 'build a landing page' }],
  stream: false,
  pinKeyId: pinned.id,
});
const routedText = await routed.response.text();
ok('routeChatCompletion tries the pinned key FIRST', () => {
  assert.ok(calls.length > 0, 'expected provider calls');
  assert.equal(calls[0].key, 'AIzaFAKEGEMINITWO', `first call must use the pinned key, got ${String(calls[0].key)}`);
  assert.ok(routedText.includes('pinned key'), 'pinned key must answer the call');
  console.log('  provider calls:', calls.map((c) => `${String(c.model)}@${(c.key || '').slice(0, 14)}`).join(' | '));
});

// 8. Coder-output parsing --------------------------------------------------------
ok('parseCoderOutput accepts only assigned files, ignores truncated blocks', () => {
  const parsed = parseCoderOutput(
    '--- FILE: projects/index.html ---\nFULL\n--- END FILE ---\n--- FILE: projects/evil.js ---\nNOPE\n--- END FILE ---\n--- FILE: projects/app.js ---\nTRUNCATED (no end marker)',
    ['projects/index.html', 'projects/app.js'],
  );
  assert.equal(parsed.size, 1);
  assert.equal(parsed.get('projects/index.html'), 'FULL');
});

// 9. Cancel before launch ---------------------------------------------------------
const cancelCalls: unknown[] = [];
const cancelResult = await runParallelCoders({
  task: 'Build a three-page shop',
  architecture: 'x',
  parts,
  keys,
  sessionId: 'parallel-proof-cancel',
  execCtx: { sessionId: 'parallel-proof-cancel', pairingId: 'parallel-proof-owner', onAgentStep: () => {} },
  isCancelled: () => true,
  coderFn: (o) => { cancelCalls.push(o); return Promise.resolve({ text: '', model: 'stub' }); },
});
ok('cancelled run writes nothing and reports cancelled', () => {
  assert.equal(cancelResult.cancelled, true);
  assert.equal(cancelResult.ran, false);
  assert.equal(cancelCalls.length, 0, 'no worker may be launched after a stop');
  assert.deepEqual(cancelResult.writtenFiles, []);
});

// 10. tryRunParallelBuild: once per turn -------------------------------------------
const hookResult = await tryRunParallelBuild({
  planText: PLAN_3_PARTS,
  task: 'Build a three-page shop',
  sessionId: 'parallel-proof-hook',
  execCtx: { sessionId: 'parallel-proof-hook', pairingId: 'parallel-proof-owner', onAgentStep: () => {} },
  coderFn: stubCoder,
});
ok('tryRunParallelBuild merges via the hook path', () => {
  assert.ok(hookResult && hookResult.ran, 'expected the hook to run the parallel build');
  // C1 (audit20): session 'parallel-proof-hook' — session targets.
  assert.deepEqual([...hookResult.writtenFiles].sort(), ['projects/parallel-proof-hook/app.js', 'projects/parallel-proof-hook/index.html', 'projects/parallel-proof-hook/shop.html', 'projects/parallel-proof-hook/styles.css']);
});
const hookAgain = await tryRunParallelBuild({
  planText: PLAN_3_PARTS,
  task: 'Build a three-page shop',
  sessionId: 'parallel-proof-hook',
  execCtx: { sessionId: 'parallel-proof-hook', pairingId: 'parallel-proof-owner', onAgentStep: () => {} },
  coderFn: stubCoder,
});
ok('second call in the same turn is a no-op (once-per-turn guard)', () => {
  assert.equal(hookAgain, null);
});
clearParallelBuildForSession('parallel-proof-hook');

// 11. Phase 5 project diversity ----------------------------------------------
// NOTE: this script chdir'd into a mkdtemp dir BEFORE importing the server
// modules, and keyState/keys resolve data/key-state.json from process.cwd()
// at import time — so the labels set here live only under that throwaway
// tmp dir and can never touch real state. They are still removed below so
// the tmp pool is left clean.
await setProjectId('gemini', 'AIzaFAKEGEMINIONE', 'proj-shared');
await setProjectId('gemini', 'AIzaFAKEGEMINITWO', 'proj-shared');
const diverse = await assignDistinctKeys(2, undefined, 'parallel-proof-owner');
ok('assignDistinctKeys(2) prefers distinct Gemini project units, never Groq while Gemini keys remain', () => {
  assert.equal(diverse.length, 2, `expected 2 keys, got ${String(diverse.length)}`);
  const geminiPicked = diverse.filter((k: RouterKey) => k.provider === 'gemini');
  const groqPicked = diverse.filter((k: RouterKey) => k.provider === 'groq');
  assert.equal(geminiPicked.length, 2, `expected two Gemini keys, got ${String(geminiPicked.length)}`);
  assert.equal(groqPicked.length, 0, `expected no Groq key while Gemini keys remain, got ${String(groqPicked.length)}`);
  // Distinct units: exactly one of the two same-project keys (ONE/TWO),
  // plus the unlabeled third Gemini key (its own unit). Picking both
  // same-project keys would burn one project's 500/day budget twice.
  // (Stale expectation fixed: the old "Groq + one Gemini" pinned the
  // pre-Gemini-first round-robin; under the standing rule Groq is only
  // used when zero Gemini keys are available.)
  const picked = geminiPicked.map((k: RouterKey) => k.key);
  assert.ok(picked.includes('AIzaFAKEGEMINITHREE'), 'one pick must be the unlabeled third Gemini key (fresh unit)');
  assert.equal(
    picked.filter((k: string) => k === 'AIzaFAKEGEMINIONE' || k === 'AIzaFAKEGEMINITWO').length,
    1,
    'exactly one pick must be one of the two same-project Gemini keys',
  );
  console.log('  diverse keys:', diverse.map((k: RouterKey) => `${k.provider}:${k.id}`).join(' | '));
});
await setProjectId('gemini', 'AIzaFAKEGEMINIONE', undefined);
await setProjectId('gemini', 'AIzaFAKEGEMINITWO', undefined);

globalThis.fetch = realFetch;
console.log(`\nparallel-build-proof: ${String(passed)} passed`);
