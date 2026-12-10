// Round 4 routing fixes — M2 (Bengali pure-definition carve-out),
// L1 (bare `update` in non-definition explanations), L2 (tilde-prefixed
// rolling aliases excluded at catalog ingestion).
//
// Run: npx tsx server/agent/__tests__/test-r4-routing-fixes.ts
// Exit 0 on pass, non-zero on failure.
//
// Grounding (verified in the fix sandbox 2026-12-03, no keys):
// - OpenRouter /v1/models, fetched live: `~recursive/flint-latest:free`
//   is the FIRST entry, with alias_target `recursive/flint-v1.1` and
//   description "This model always redirects to the latest model in
//   the Flint family." The pinned `recursive/flint-v1.1:free` is also
//   listed. Other `~` aliases exist too (~google/gemini-hydrogen-latest,
//   ~google/gemini-carbon-latest, ~google/gemini-neon-latest,
//   ~moonshotai/kimi-pro-latest).
// - OpenRouter's Models API docs (openrouter.ai/docs/api_reference/models):
//   "Aliases prefixed with `~` … point dynamically to the latest
//   approved stable version of a model family. Use rolling aliases
//   when you want automatic updates, or use pinned version slugs when
//   reproducibility is critical."
// - M2/L1 probes are direct classifyIntentLocal / isCurrentQuestion
//   probes on the shapes the R4 audit recorded (routing.md §2).
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.SERVER_AUTH_TOKEN = 'test-server-auth-token';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = 'sk-or-v1-fake-key-one';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.NODE_ENV = 'test';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r4-routing-'));
await fs.mkdir(path.join(tmp, 'projects', 'proof-session'), { recursive: true });
process.chdir(tmp);

const { classifyIntentLocal, isCurrentQuestion, isPureDefinitionQuestionBn } = await import('../intentGate.ts');
const { isModelExcluded, firstOpenRouterFreeModel, setCatalogIdsForTests, getChainForTask, isSelectableFreeModel } = await import('../modelChain.ts');
const { fetchLiveProviderModels } = await import('../apiOrchestrator.ts');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL: ${name}: ${msg}`);
  }
}

// --- M2: Bengali pure-definition questions about আপডেট are casual -----
await check('M2: "আপডেট মানে কি" is casual (Bengali definition, not a task)', () => {
  assert.equal(isCurrentQuestion('আপডেট মানে কি'), false);
  assert.equal(classifyIntentLocal('আপডেট মানে কি'), 'casual');
  assert.equal(isPureDefinitionQuestionBn('আপডেট মানে কি'), true);
});
await check('M2: Bengali definition shapes about আপডেট stay casual', () => {
  for (const q of ['আপডেট কি', 'আপডেট কী', 'আপডেটের মানে কি', 'আপডেট বলতে কি বোঝায়', 'আপডেট কি জিনিস', 'আপডেটের অর্থ কি']) {
    assert.equal(isCurrentQuestion(q), false, q);
    assert.equal(classifyIntentLocal(q), 'casual', q);
  }
});
await check('M2: genuinely time-sensitive Bengali আপডেট questions stay tasks', () => {
  for (const q of ['আজকের আপডেট কি', 'সর্বশেষ আপডেট কি', 'আপডেট দাও', 'আমাকে আপডেট দেবে কি', 'আপডেট কি এসেছে', 'এখনকার আপডেট কি']) {
    assert.equal(isCurrentQuestion(q), true, q);
    assert.equal(classifyIntentLocal(q), 'task', q);
  }
});
await check('M2: English R3 M1 carve-out still holds alongside the Bengali one', () => {
  assert.equal(classifyIntentLocal('explain what an update is'), 'casual');
  assert.equal(classifyIntentLocal('what is an update'), 'casual');
  assert.equal(classifyIntentLocal('what is the latest update'), 'task');
  assert.equal(isCurrentQuestion('what is the latest update'), true);
  assert.equal(classifyIntentLocal('give me an update'), 'task');
});

// --- L1: bare `update` in non-definition explanations is casual -------
await check('L1: "explain how to update a recipe" is casual', () => {
  assert.equal(isCurrentQuestion('explain how to update a recipe'), false);
  assert.equal(classifyIntentLocal('explain how to update a recipe'), 'casual');
});
await check('L1: "explain the updates to the law" is casual', () => {
  assert.equal(isCurrentQuestion('explain the updates to the law'), false);
  assert.equal(classifyIntentLocal('explain the updates to the law'), 'casual');
});
await check('L1: "what happens when I update Windows" is casual', () => {
  assert.equal(isCurrentQuestion('what happens when I update Windows'), false);
  assert.equal(classifyIntentLocal('what happens when I update Windows'), 'casual');
});
await check('L1: genuine update work still routes to task', () => {
  for (const q of [
    'how do I update my phone software',
    'update my website',
    'explain how to update the homepage',
    'what is the latest update',
    'what happens when I delete my site',
    'explain how to build a website',
    'update the homepage',
  ]) {
    assert.equal(classifyIntentLocal(q), 'task', q);
  }
  assert.equal(isCurrentQuestion('how do I update my phone software'), true);
  assert.equal(isCurrentQuestion('explain how to update the homepage'), true);
});

// --- L2: tilde-prefixed rolling aliases are excluded at ingestion -----
await check('L2: isModelExcluded drops every ~ rolling alias', () => {
  assert.equal(isModelExcluded('~recursive/flint-latest:free'), true);
  assert.equal(isModelExcluded('~google/gemini-hydrogen-latest'), true);
  assert.equal(isModelExcluded('~google/gemini-carbon-latest'), true);
  assert.equal(isModelExcluded('~moonshotai/kimi-pro-latest'), true);
});
await check('L2: argon/neon/carbon paid-only exclusions were not dropped', () => {
  // Regression guard: the ~ exclusion was added alongside these, not in
  // place of them. step16-proof pins the live-model count with argon
  // excluded at ingestion.
  assert.equal(isModelExcluded('gemini-4-argon'), true);
  assert.equal(isModelExcluded('gemini-4-neon'), true);
  assert.equal(isModelExcluded('gemini-4-carbon'), true);
});
await check('L2: the pinned targets and real free ids are NOT excluded', () => {
  assert.equal(isModelExcluded('recursive/flint-v1.1:free'), false);
  assert.equal(isModelExcluded('google/gemma-4-31b-it:free'), false);
  assert.equal(isModelExcluded('gemini-3.8-flash'), false);
  assert.equal(isModelExcluded('gemini-4-hydrogen'), false);
});
// --- R2P1 M1: scaledown/toolcall:free is excluded at ingestion --------
await check('R2P1 M1: isModelExcluded drops scaledown/toolcall:free (never generates text)', () => {
  assert.equal(isModelExcluded('scaledown/toolcall:free'), true);
  assert.equal(isModelExcluded('scaledown/toolcall'), true);
});
await check('R2P1 M1: toolcall never enters a chain or a preference, even when catalogued', () => {
  setCatalogIdsForTests(['gemini-4-hydrogen', 'scaledown/toolcall:free', 'recursive/flint-v1.1:free']);
  try {
    const chain = getChainForTask('coding', undefined, 40).map((e) => e.model);
    assert.ok(!chain.includes('scaledown/toolcall:free'), `toolcall must never enter a chain, got: ${chain.join(', ')}`);
    assert.ok(chain.includes('recursive/flint-v1.1:free'), 'flint must still route');
    assert.strictEqual(isSelectableFreeModel('scaledown/toolcall:free').ok, false, 'toolcall must not be selectable as a preference');
  } finally {
    setCatalogIdsForTests(null);
  }
});
await check('L2: firstOpenRouterFreeModel skips the alias even when it sorts first', async () => {
  // Mirrors the live list order, where ~recursive/flint-latest:free is
  // the FIRST :free entry — before the fix it would have become the
  // env-key cold-boot default.
  setCatalogIdsForTests(['~recursive/flint-latest:free', 'recursive/flint-v1.1:free', 'scaledown/toolcall:free']);
  try {
    assert.equal(await firstOpenRouterFreeModel(), 'recursive/flint-v1.1:free');
  } finally {
    setCatalogIdsForTests(null);
  }
});
await check('L2: fetchLiveProviderModels (openrouter) never returns the alias', async () => {
  const stubData = [
    { id: '~recursive/flint-latest:free', name: 'Recursive: Flint Latest (free)', pricing: { prompt: '0', completion: '0' } },
    { id: 'recursive/flint-v1.1:free', name: 'Recursive: Flint 1.1 (free)', pricing: { prompt: '0', completion: '0' } },
    { id: 'scaledown/toolcall:free', name: 'ScaleDown: Toolcall (free)', pricing: { prompt: '0', completion: '0' } },
    { id: 'openai/gpt-5', name: 'OpenAI: GPT-5', pricing: { prompt: '0.001', completion: '0.002' } },
  ];
  const realFetch = globalThis.fetch;
  (globalThis as { fetch: typeof fetch }).fetch = () =>
    Promise.resolve(new Response(JSON.stringify({ data: stubData }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  try {
    const live = await fetchLiveProviderModels('openrouter');
    const ids = live.map((m) => m.id);
    assert.ok(!ids.includes('~recursive/flint-latest:free'), `alias must be excluded, got: ${ids.join(', ')}`);
    assert.ok(ids.includes('recursive/flint-v1.1:free'), 'pinned flint-v1.1:free must still be offered');
    // R2P1 M1: toolcall is excluded at ingestion now (never generates
    // text), so the live picker no longer offers it either.
    assert.ok(!ids.includes('scaledown/toolcall:free'), 'toolcall must not be offered by the live picker');
    assert.ok(!ids.includes('openai/gpt-5'), 'paid ids must still be excluded');
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = realFetch;
  }
});

// --- Cleanup ---------------------------------------------------------------
await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});

if (failures.length > 0) {
  console.error(`r4-routing-fixes: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`r4-routing-fixes: all ${String(checks)} checks passed`);
