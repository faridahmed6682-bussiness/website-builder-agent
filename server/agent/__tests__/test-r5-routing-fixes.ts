// Round 5 routing fixes — H1 (daily-cap / 404-park day rollover on the
// read path), M1 (Bengali definition questions about a topic word),
// L1 (providerOf('openrouter/free')), L2 (Bengali definition phrased
// as a request), L3 (curated OpenRouter roster tracks the live :free
// set — Part B: muse-ember-1.1:free in, particle/ernie/toolcall out),
// L4 (markModelExhausted dead code removed).
//
// Run: npx tsx server/agent/__tests__/test-r5-routing-fixes.ts
// Exit 0 on pass, non-zero on failure.
//
// Grounding (verified in the fix sandbox 2026-12-03, no keys):
// - H1: the R5 audit probe (faked clock) showed a model capped at
//   50/day — and a 404-parked model — still excluded from every chain
//   on the next day with no attempt in between, and recovering after a
//   single creating read. The fix rolls the day over in peekUsage().
// - L3: OpenRouter /v1/models, fetched live (no key): 474 models,
//   14 $0/$0 — 10 :free ids plus openrouter/free (the 2 lyria previews
//   are $0 but NOT free, the ~recursive/flint-latest:free alias is
//   still first and still excluded). Part B (2026-12-10):
//   meta/muse-ember-1.1:free is NEW; particle-ai/particle-1:free and
//   baidu/ernie-5.5-flash-preview:free are ABSENT again, and
//   scaledown/toolcall:free leaves the picker (never generates text).
//   The curated fallback roster now matches that live set.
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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r5-routing-'));
await fs.mkdir(path.join(tmp, 'projects', 'proof-session'), { recursive: true });
process.chdir(tmp);

// H1 probe clock: stub Date.now (todayKey() and every other time read
// in the chain path derive from it) so the test can advance a day
// without waiting for one. Restored in the cleanup below.
const realNow = Date.now;
let fakeNow = Date.parse('2026-12-03T10:00:00Z');
Date.now = () => fakeNow;

const { classifyIntentLocal, isCurrentQuestion, isPureDefinitionQuestionBn } = await import('../intentGate.ts');
const {
  providerOf,
  isModelExcluded,
  setCatalogIdsForTests,
  getChainForTask,
  modelChainStatus,
  recordModelFailure,
  recordModelSuccess,
  openRouterPoolCountForTests,
  resetOpenRouterPoolDayForTests,
} = await import('../modelChain.ts');
const { CURATED_PROVIDER_MODELS, fetchLiveProviderModels } = await import('../apiOrchestrator.ts');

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

const inChain = (id: string): boolean =>
  getChainForTask('chat', undefined, 40).some((e) => e.model === id);
const isHealthyInStatus = (id: string): boolean =>
  modelChainStatus().find((e) => e.model === id)?.healthy === true;

// --- H1: capped / 404-parked models re-enter chains on the next day ---
await check('H1: capped and 404-parked models recover next day with no attempt in between', () => {
  setCatalogIdsForTests(['r5-capped-model:free', 'gemini-3.9-flash']); // C03-L1: known-generation control (gemini-9.x refused at ingestion)
  try {
    assert.equal(inChain('r5-capped-model:free'), true, 'capped model starts in chain');
    assert.equal(inChain('gemini-3.9-flash'), true, 'control model starts in chain');
    // Hit the 50/day cap for the test provider (dailyCap 50). S04 M5:
    // caps count SERVED requests, not attempts — bare noteModelAttempt
    // calls no longer trip the cap (timeouts / 5xx must not burn the
    // daily budget), so the cap is reached with 50 served successes.
    for (let i = 0; i < 50; i++) recordModelSuccess('r5-capped-model:free');
    assert.equal(inChain('r5-capped-model:free'), false, 'capped model leaves the chain on day 1');
    assert.equal(inChain('gemini-3.9-flash'), true, 'control stays in the chain on day 1');
    // 404-park the control model ("dead for the day").
    recordModelFailure('gemini-3.9-flash', 404);
    assert.equal(inChain('gemini-3.9-flash'), false, '404-parked model leaves the chain on day 1');
    // Advance 26h -> next UTC day. NO attempt/record call for either
    // model (the router can only attempt models already in the chain).
    fakeNow += 26 * 3600 * 1000;
    assert.equal(inChain('r5-capped-model:free'), true, 'capped model is back in the chain on day 2');
    assert.equal(inChain('gemini-3.9-flash'), true, '404-parked model is back in the chain on day 2');
    assert.equal(isHealthyInStatus('r5-capped-model:free'), true, 'status reports the capped model healthy on day 2');
    assert.equal(isHealthyInStatus('gemini-3.9-flash'), true, 'status reports the 404-parked model healthy on day 2');
  } finally {
    setCatalogIdsForTests(null);
  }
});
await check('H1: a still-valid RPD park survives the UTC day rollover until midnight Pacific', () => {
  // Fake clock is now 2026-12-04T12:00Z (04:00 Pacific) after the
  // previous check; rewind to a fresh RPD-park scenario: park at
  // 10:00Z (02:00 Pacific), when next midnight Pacific is 08:00Z
  // the next UTC day — 15h later the UTC day has rolled but the
  // Pacific day has not.
  fakeNow = Date.parse('2026-12-03T10:00:00Z');
  setCatalogIdsForTests(['r5-rpd-model:free']);
  try {
    recordModelFailure('r5-rpd-model:free', 429, null, 'quota exceeded: requests per day');
    assert.equal(inChain('r5-rpd-model:free'), false, 'RPD-parked model leaves the chain');
    fakeNow += 15 * 3600 * 1000; // 2026-12-04T01:00Z, still 2026-12-03 Pacific
    assert.equal(inChain('r5-rpd-model:free'), false, 'RPD park still holds before midnight Pacific');
    fakeNow += 11 * 3600 * 1000; // 2026-12-04T12:00Z, past midnight Pacific
    assert.equal(inChain('r5-rpd-model:free'), true, 'RPD-parked model is back after midnight Pacific');
  } finally {
    setCatalogIdsForTests(null);
  }
});

// --- M1: Bengali definition questions about a topic word are casual ---
await check('M1: "দাম মানে কি" / "খবর মানে কি" and siblings are casual', () => {
  for (const q of ['দাম মানে কি', 'খবর মানে কি', 'আবহাওয়া মানে কি', 'ফলাফল মানে কি', 'স্কোর মানে কি']) {
    assert.equal(isCurrentQuestion(q), false, q);
    assert.equal(classifyIntentLocal(q), 'casual', q);
  }
  assert.equal(isPureDefinitionQuestionBn('দাম মানে কি'), true);
});
await check('M1: English twin stays casual, genuine topic questions stay tasks', () => {
  for (const q of ['what does price mean', 'what does news mean']) {
    assert.equal(classifyIntentLocal(q), 'casual', q);
  }
  for (const q of ['what is the price of gold', 'আজকের দাম কি', 'আজকের খবর কি']) {
    assert.equal(isCurrentQuestion(q), true, q);
    assert.equal(classifyIntentLocal(q), 'task', q);
  }
  // "দাম কত" names no subject — still left to the fast-model
  // classifier, not forced to task (unchanged behaviour).
  assert.equal(classifyIntentLocal('দাম কত'), 'unclear');
});

// --- L1: providerOf('openrouter/free') is openrouter --------------------
await check("L1: providerOf('openrouter/free') is 'openrouter'", () => {
  assert.equal(providerOf('openrouter/free'), 'openrouter');
  assert.equal(providerOf('google/gemma-4-31b-it:free'), 'openrouter');
  assert.equal(providerOf('openai/gpt-oss-120b'), 'groq');
  assert.equal(providerOf('gemini-4-hydrogen'), 'gemini');
});
await check('L1: served requests on openrouter/free count against the shared pool', () => {
  resetOpenRouterPoolDayForTests();
  assert.equal(openRouterPoolCountForTests(), 0);
  recordModelSuccess('openrouter/free');
  assert.equal(openRouterPoolCountForTests(), 1, 'a success counts as one served request');
  recordModelFailure('openrouter/free', 500);
  assert.equal(openRouterPoolCountForTests(), 2, 'a provider HTTP error counts as one served request');
});

// --- L2: Bengali definition phrased as a request is casual --------------
await check('L2: "আপডেট কি বলতে পারো" is casual (definition as a request)', () => {
  assert.equal(isPureDefinitionQuestionBn('আপডেট কি বলতে পারো'), true);
  assert.equal(isCurrentQuestion('আপডেট কি বলতে পারো'), false);
  assert.equal(classifyIntentLocal('আপডেট কি বলতে পারো'), 'casual');
  for (const q of ['আপডেট কি বলো', 'আপডেট কি বলুন', 'আপডেট কি বলবেন', 'আপডেট কি বোঝাও']) {
    assert.equal(classifyIntentLocal(q), 'casual', q);
  }
});
await check('L2: কি + verb questions about আপডেট stay tasks', () => {
  for (const q of ['আপডেট কি এসেছে', 'আমাকে আপডেট দেবে কি']) {
    assert.equal(isCurrentQuestion(q), true, q);
    assert.equal(classifyIntentLocal(q), 'task', q);
  }
});

// --- L3: curated OpenRouter roster tracks the live :free set --------
await check('L3: curated OpenRouter roster includes muse-ember-1.1:free and drops particle/ernie/toolcall', () => {
  const roster = CURATED_PROVIDER_MODELS.openrouter;
  const ember = roster.find((m) => m.id === 'meta/muse-ember-1.1:free');
  assert.ok(ember, 'meta/muse-ember-1.1:free must be in the curated roster');
  assert.equal(ember.badge, 'Free · Coding');
  assert.equal(isModelExcluded('meta/muse-ember-1.1:free'), false, 'muse-ember-1.1:free must not be excluded');
  for (const gone of ['particle-ai/particle-1:free', 'baidu/ernie-5.5-flash-preview:free', 'scaledown/toolcall:free']) {
    assert.ok(!roster.some((m) => m.id === gone), `${gone} must not be in the curated roster`);
  }
  // Live /v1/models 2026-12-10: 10 :free ids — the 9 below plus
  // scaledown/toolcall:free, which is excluded at ingestion (R2P1 M1
  // — it never generates text). The ~ alias is excluded as before.
  const liveFree = new Set([
    'recursive/flint-v1.1:free',
    'liquid/lfm-3-1.7b:free',
    'nvidia/nemotron-3.5-super-vl:free',
    'nvidia/nemotron-3.5-lightning:free',
    'nvidia/nemotron-3-ultra-550b-a55b:free',
    'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
    'google/gemma-4-26b-a4b-it:free',
    'google/gemma-4-31b-it:free',
    'meta/muse-ember-1.1:free',
  ]);
  const rosterFree = roster.map((m) => m.id).filter((id) => id.endsWith(':free'));
  assert.deepEqual(new Set(rosterFree), liveFree, 'roster :free ids must equal the live picker :free set (alias + toolcall excluded)');
  for (const m of roster) {
    assert.ok(m.id === 'openrouter/free' || m.id.endsWith(':free'), `roster id must be free-only: ${m.id}`);
  }
});
await check('L3: fetchLiveProviderModels (openrouter) offers muse-ember-1.1:free', async () => {
  const stubData = [
    { id: 'meta/muse-ember-1.1:free', name: 'Meta: Muse Ember 1.1 (free)', pricing: { prompt: '0', completion: '0' } },
    { id: 'recursive/flint-v1.1:free', name: 'Recursive: Flint 1.1 (free)', pricing: { prompt: '0', completion: '0' } },
    { id: '~recursive/flint-latest:free', name: 'Recursive: Flint Latest (free)', pricing: { prompt: '0', completion: '0' } },
  ];
  const realFetch = globalThis.fetch;
  (globalThis as { fetch: typeof fetch }).fetch = () =>
    Promise.resolve(new Response(JSON.stringify({ data: stubData }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  try {
    const live = await fetchLiveProviderModels('openrouter');
    const ids = live.map((m) => m.id);
    assert.ok(ids.includes('meta/muse-ember-1.1:free'), `muse-ember-1.1:free must be offered, got: ${ids.join(', ')}`);
    assert.ok(!ids.includes('~recursive/flint-latest:free'), 'the ~ alias must still be excluded');
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = realFetch;
  }
});

// --- L4: markModelExhausted is gone ---------------------------------------
await check('L4: markModelExhausted no longer exists in modelChain.ts', async () => {
  const src = await fs.readFile(new URL('../modelChain.ts', import.meta.url), 'utf-8');
  assert.ok(!src.includes('markModelExhausted'), 'dead helper must be deleted, not left exported');
});

// --- R2-P1-S11-M3: numeric/date slash segments stay out of the agent loop
await check('S11-M3: dates and decimal divisions are not file paths', () => {
  for (const q of ['what is 3.14/2?', 'what day is 12/25/2026?', '12/25/2026 কি বার?']) {
    assert.notEqual(classifyIntentLocal(q), 'task', q);
  }
  assert.equal(classifyIntentLocal('what is 3.14/2?'), 'casual');
  assert.equal(classifyIntentLocal('what day is 12/25/2026?'), 'casual');
  // Bare forms are ambiguous (left to the fast-model classifier), but
  // must NOT route to the agent loop as a path.
  assert.equal(classifyIntentLocal('12/25/2026'), 'unclear');
  assert.equal(classifyIntentLocal('3.14/2'), 'unclear');
  assert.equal(classifyIntentLocal('1/2/3'), 'unclear');
});
await check('S11-M3: real paths and domains still route to the agent loop', () => {
  // Bare forms: no task verb, so only the URL/code match can route them.
  for (const q of ['src/components/Button', 'example.com/page', 'src/index.ts', '/usr/local/bin']) {
    assert.equal(classifyIntentLocal(q), 'task', q);
  }
});

// --- R2-P2-S11-M3: slash-separated word lists are not file paths ----------
await check('S11-M3 (pass2): slash word lists stay out of the agent loop', () => {
  for (const q of [
    'what does yes/no/maybe mean?',
    'he/she/they pronouns?',
    'what is TCP/IP/UDP?',
    'what are read/write/execute permissions?',
    'morning/afternoon/evening greeting?',
  ]) {
    assert.notEqual(classifyIntentLocal(q), 'task', q);
  }
  for (const q of ['src/components/Button', '/usr/local/bin', 'example.com/page', 'src/index.ts']) {
    assert.equal(classifyIntentLocal(q), 'task', q);
  }
});

// --- R2-P2-S11-L5: definitions of time words are not current questions ---
await check('S11-L5: pure definitions of time words stay casual', () => {
  for (const q of ['what does today mean?', 'explain what latest means', 'আজ মানে কি']) {
    assert.equal(isCurrentQuestion(q), false, q);
    assert.equal(classifyIntentLocal(q), 'casual', q);
  }
  for (const q of ['what is the latest update', 'আজকের খবর', 'আজকের আপডেট কি', 'what is the gold price today?']) {
    assert.equal(isCurrentQuestion(q), true, q);
  }
});

// --- Cleanup ---------------------------------------------------------------
Date.now = realNow;
await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});

if (failures.length > 0) {
  console.error(`r5-routing-fixes: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`r5-routing-fixes: all ${String(checks)} checks passed`);
