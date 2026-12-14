// Pass-2 audit round 2, slice 03 (llmClient / planner sub-calls) fix tests.
//
// Run: npx tsx server/agent/__tests__/test-r2p2-s03-llm-client.ts
// Exit 0 on pass, non-zero on failure. Temp cwd + fake keys, fetch stubbed,
// no live APIs. Each behavioural check fails on the pre-fix behaviour:
//   M1 embedded failover stays inside the caller's chain (no Hydrogen)
//   M2 embedded empty/unparseable reply fails over + records a failure
//   M3 a hung embedded attempt fails over inside the call budget
//   M4 OmO planner snapshot describes the session project, not the repo
//   L1 overallTimeoutMs caps the whole chain; explicit small timeout kept
//   L2 external body stall is bounded by the attempt, not the chain
//   L3 pre-aborted signal counts no attempt / makes no fetch
//   L4 dead llmInvoker gone; planner wires reasoningEffort
//   L5 env chain order preserved + deduped
//   L6 reasoning regex is whole-word (plant/thinking/reasonable -> chat)
//   L7 wider transport-error set fails over + records a failure

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = process.cwd();
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-r2p2-s03-'));
process.chdir(TMP_DIR);

const GEM_A = `AIza${'A'.repeat(35)}`;
const GEM_B = `AIza${'B'.repeat(35)}`;
process.env.GEMINI_API_KEYS = `${GEM_A},${GEM_B}`;
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
delete process.env.GEMINI_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;
delete process.env.FREE_LLM_API_MODEL_CHEAP;
process.env.GITHUB_TOKEN = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';

const llm = await import('../llmClient.ts');
const modelChain = await import('../modelChain.ts');
const geminiService = await import('../geminiService.ts');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

modelChain.setCatalogIdsForTests([
  'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.6-flash',
  'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite',
  'ext-a', 'ext-b', 'ext-c', 'ext-d', 'ext-e', 'ext-f', 'ext-g', 'ext-h',
]);

const realFetch = globalThis.fetch;
const fetchedModels: string[] = [];
type Handler = (model: string, init?: { signal?: AbortSignal }) => Promise<Response>;
let handler: Handler = async () => new Response('{}', { status: 500 });
globalThis.fetch = (async (_url: unknown, init?: { body?: string; signal?: AbortSignal }) => {
  let model = '';
  try {
    const parsed: unknown = JSON.parse(init?.body ?? '{}');
    if (parsed && typeof parsed === 'object' && 'model' in parsed) model = String((parsed as { model: unknown }).model);
  } catch { /* keep '' */ }
  fetchedModels.push(model);
  return handler(model, init);
}) as typeof fetch;

const okJson = (content: string): Response =>
  new Response(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 3, completion_tokens: 2 } }),
    { status: 200, headers: { 'Content-Type': 'application/json' } });
const hangUntilAbort: Handler = (_model, init) => new Promise<never>((_resolve, reject) => {
  const signal = init?.signal;
  if (!signal) return;
  if (signal.aborted) { reject(signal.reason); return; }
  signal.addEventListener('abort', () => { reject(signal.reason); }, { once: true });
});

// --- L6: reasoning regex whole-word -----------------------------------------
await check('L6: plant/thinking/reasonable classify as chat, real reasoning still reasoning', () => {
  assert.strictEqual(llm.classifyTask('tell me about this plant'), 'chat');
  assert.strictEqual(llm.classifyTask('thinking of you'), 'chat');
  assert.strictEqual(llm.classifyTask('is this a reasonable price?'), 'chat');
  assert.strictEqual(llm.classifyTask('why is the sky blue?'), 'reasoning');
  assert.strictEqual(llm.classifyTask('plan my week'), 'reasoning');
  assert.strictEqual(llm.classifyTask('which is better, tea or coffee?'), 'reasoning');
});

// --- L5: env chain order + dedupe -------------------------------------------
await check('L5: env chain keeps auto: position and dedupes', () => {
  process.env.FREE_LLM_API_MODEL_CHEAP = 'auto:fast,gemini-3.5-flash-lite,auto:fast,gemini-3.5-flash-lite';
  try {
    assert.deepStrictEqual(llm.cheapChain(), ['auto:fast', 'gemini-3.5-flash-lite']);
  } finally {
    delete process.env.FREE_LLM_API_MODEL_CHEAP;
  }
});

// --- M1: embedded failover stays in the caller chain -------------------------
await check('M1: embedded failover never leaves the caller chain (no Hydrogen)', async () => {
  fetchedModels.length = 0;
  handler = async (model) => (model === 'gemini-3.5-flash-lite'
    ? new Response(JSON.stringify({ error: { message: 'model not found' } }), { status: 404 })
    : okJson('from-flash'));
  const out = await llm.chatOnce({ internal: true, user: 'hi', chain: ['gemini-3.5-flash-lite', 'gemini-3.8-flash'], timeoutMs: 10000 });
  assert.strictEqual(out.text, 'from-flash');
  assert.strictEqual(out.model, 'gemini-3.8-flash');
  assert.deepStrictEqual(fetchedModels, ['gemini-3.5-flash-lite', 'gemini-3.8-flash'],
    `only caller-chain models may be tried, got ${fetchedModels.join(',')}`);
});

// --- M2: empty / unparseable embedded reply fails over -----------------------
await check('M2: empty embedded reply fails over and records a model failure', async () => {
  fetchedModels.length = 0;
  handler = async (model) => (model === 'gemini-3.6-flash' ? okJson('   ') : okJson('real-answer'));
  const out = await llm.chatOnce({ internal: true, user: 'hi', chain: ['gemini-3.6-flash', 'gemini-3.1-flash-lite'], timeoutMs: 10000 });
  assert.strictEqual(out.text, 'real-answer');
  assert.deepStrictEqual(fetchedModels, ['gemini-3.6-flash', 'gemini-3.1-flash-lite']);
  const row = modelChain.modelChainStatus().find((e) => e.model === 'gemini-3.6-flash');
  assert.strictEqual(row?.healthy, false, 'the empty-reply model must not keep a success credit');
});

await check('M2: unparseable embedded reply fails over', async () => {
  fetchedModels.length = 0;
  handler = async (model) => (model === 'gemini-3.1-flash-lite'
    ? new Response('not json at all', { status: 200 })
    : okJson('parsed-answer'));
  const out = await llm.chatOnce({ internal: true, user: 'hi', chain: ['gemini-3.1-flash-lite', 'gemini-3.8-flash'], timeoutMs: 10000 });
  assert.strictEqual(out.text, 'parsed-answer');
  assert.deepStrictEqual(fetchedModels, ['gemini-3.1-flash-lite', 'gemini-3.8-flash']);
});

// --- M3: hung embedded attempt fails over inside the budget ------------------
await check('M3: hung first embedded attempt fails over within timeoutMs', async () => {
  fetchedModels.length = 0;
  handler = (model, init) => (model === 'gemini-3.8-flash' ? hangUntilAbort(model, init) : Promise.resolve(okJson('second-model')));
  const started = Date.now();
  const out = await llm.chatOnce({ internal: true, user: 'hi', chain: ['gemini-3.8-flash', 'gemini-3.6-flash'], timeoutMs: 3000 });
  const elapsed = Date.now() - started;
  assert.strictEqual(out.text, 'second-model');
  assert.ok(elapsed < 3000, `failover must fit the 3000ms budget, took ${String(elapsed)}ms`);
  assert.deepStrictEqual(fetchedModels, ['gemini-3.8-flash', 'gemini-3.6-flash']);
});

// --- L3 (embedded): pre-aborted signal makes no fetch ------------------------
await check('L3: pre-aborted embedded call fetches nothing', async () => {
  fetchedModels.length = 0;
  handler = async () => okJson('should-not-run');
  let thrown: unknown = null;
  try {
    await llm.chatOnce({ internal: true, user: 'hi', chain: ['gemini-3.8-flash'], timeoutMs: 5000, signal: AbortSignal.abort() });
  } catch (err) { thrown = err; }
  assert.ok(thrown !== null && typeof thrown === 'object' && (thrown as { name?: string }).name === 'AbortError', 'caller abort must surface as AbortError');
  assert.deepStrictEqual(fetchedModels, [], 'no provider fetch may run for a pre-aborted call');
});

// --- M4: planner snapshot is the session project -----------------------------
await check('M4: OmO snapshot reads the session project, fresh label otherwise', async () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-r2p2-s03-repo-'));
  const proj = path.join(repoRoot, 'projects', 'sess1');
  fs.mkdirSync(path.join(proj, 'src'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'sess-proj' }));
  fs.writeFileSync(path.join(repoRoot, 'package.json'), JSON.stringify({ name: 'server-repo' }));
  const snap = await geminiService.omoWorkspaceSnapshot('sess1', repoRoot);
  assert.ok(snap.includes('sess-proj'), `snapshot must name the session project, got: ${snap}`);
  assert.ok(snap.includes('src/'), `snapshot must list session entries, got: ${snap}`);
  assert.ok(!snap.includes('server-repo'), 'snapshot must not describe the server repo');
  const fresh = await geminiService.omoWorkspaceSnapshot(undefined, repoRoot);
  assert.ok(!fresh.includes('server-repo'), `no-session snapshot must not describe the server repo, got: ${fresh}`);
  assert.ok(/fresh/i.test(fresh), `no-session snapshot must say fresh, got: ${fresh}`);
});

// --- L4: dead invoker gone, reasoningEffort wired into the planner -----------
await check('L4: no llmInvoker anywhere; planner passes reasoningEffort', () => {
  const orch = fs.readFileSync(path.join(REPO_ROOT, 'server/agent/apiOrchestrator.ts'), 'utf-8');
  const gem = fs.readFileSync(path.join(REPO_ROOT, 'server/agent/geminiService.ts'), 'utf-8');
  assert.ok(!orch.includes('llmInvoker'), 'apiOrchestrator must not construct the dead invoker');
  assert.ok(!gem.includes('llmInvoker'), 'geminiService must not declare the dead invoker');
  assert.ok(gem.includes('reasoningEffort: pickPlanningEffort(task)'), 'OmO planner must wire planning effort into chatOnce');
});

// --- External path ------------------------------------------------------------
process.env.FREE_LLM_API_URL = 'https://router.example.test';
process.env.FREE_LLM_API_KEY = 'test-external-key';

await check('L7: ECONNRESET/socket-hang-up fails over and records a failure', async () => {
  fetchedModels.length = 0;
  handler = async (model) => {
    if (model === 'ext-a') throw new Error('read ECONNRESET socket hang up');
    return okJson('ext-answer');
  };
  const out = await llm.chatOnce({ internal: true, user: 'hi', chain: ['ext-a', 'ext-b'], timeoutMs: 5000 });
  assert.strictEqual(out.text, 'ext-answer');
  assert.deepStrictEqual(fetchedModels, ['ext-a', 'ext-b']);
  const row = modelChain.modelChainStatus().find((e) => e.model === 'ext-a');
  assert.strictEqual(row?.healthy, false, 'transport failure must leave a health record');
});

await check('L2: stalled external body is bounded by the attempt budget', async () => {
  fetchedModels.length = 0;
  handler = async (model) => {
    if (model === 'ext-c') {
      return new Response(new ReadableStream<Uint8Array>({ start() { /* never enqueues */ } }), { status: 200 });
    }
    return okJson('after-stall');
  };
  const started = Date.now();
  const out = await llm.chatOnce({ internal: true, user: 'hi', chain: ['ext-c', 'ext-d'], timeoutMs: 800, overallTimeoutMs: 6000 });
  const elapsed = Date.now() - started;
  assert.strictEqual(out.text, 'after-stall');
  assert.ok(elapsed < 3000, `body stall must end at the 800ms attempt bound, took ${String(elapsed)}ms`);
});

await check('L1: overallTimeoutMs caps the whole external chain', async () => {
  fetchedModels.length = 0;
  handler = hangUntilAbort;
  const started = Date.now();
  let thrown: unknown = null;
  try {
    await llm.chatOnce({ internal: true, user: 'hi', chain: ['ext-e', 'ext-f', 'ext-g'], timeoutMs: 1000, overallTimeoutMs: 1500 });
  } catch (err) { thrown = err; }
  const elapsed = Date.now() - started;
  assert.ok(thrown instanceof Error, 'the capped chain must throw');
  assert.ok(elapsed < 2600, `whole chain must stop near 1500ms, took ${String(elapsed)}ms`);
  assert.ok(fetchedModels.length <= 2, `at most 2 attempts fit 1500ms at 1000ms each, got ${fetchedModels.join(',')}`);
});

await check('L3: pre-aborted external call fetches nothing', async () => {
  fetchedModels.length = 0;
  handler = async () => okJson('should-not-run');
  let thrown: unknown = null;
  try {
    await llm.chatOnce({ internal: true, user: 'hi', chain: ['ext-h'], timeoutMs: 5000, signal: AbortSignal.abort() });
  } catch (err) { thrown = err; }
  assert.ok(thrown !== null && typeof thrown === 'object' && (thrown as { name?: string }).name === 'AbortError', 'caller abort must surface as AbortError');
  assert.deepStrictEqual(fetchedModels, [], 'no fetch may run for a pre-aborted external call');
});

globalThis.fetch = realFetch;
modelChain.setCatalogIdsForTests(null);
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;

if (failures.length) {
  console.error(`FAIL ${String(failures.length)}/${String(checks)} checks:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`PASS ${String(checks)}/${String(checks)} checks (r2p2-s03 llmClient)`);
