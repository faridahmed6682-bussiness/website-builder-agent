// Pass 2 slice S04 (model routing) regression pins — R2-P2-S04-M1..M3,
// L1..L6. No live services: env keys empty/fake, fetch stubbed, temp cwd
// so catalog/preferences/key stores are test-local.
//
// Run: npx tsx server/agent/__tests__/test-r2p2-s04-model-routing.ts
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.GEMINI_API_KEYS = '';
process.env.GEMINI_API_KEY = '';
process.env.GROQ_API_KEYS = '';
process.env.GROQ_API_KEY = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.OPENROUTER_API_KEY = '';
process.env.FREE_LLM_API_URL = '';
process.env.FREE_LLM_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.NODE_ENV = 'test';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-r2p2-s04-'));
process.chdir(tmp);

const mc = await import('../modelChain.ts');
const { explicitModelGoesFirst } = await import('../../router/index.ts');
const { normalizeModelName } = await import('../apiOrchestrator.ts');
const { decideWithGemini, DECISION_MODEL_ID } = await import('../decisionApi.ts');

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

const EMBER = 'meta/muse-ember-1.1:free';
const AFTER_DEADLINE = Date.UTC(2026, 11, 16, 8, 0, 0);
const BEFORE_DEADLINE = Date.UTC(2026, 11, 16, 7, 59, 59);

// M1: explicit/stored model expiry gate (cold catalog included).
await check('M1: expired explicit model never goes first / normalizes to provider default', () => {
  const realNow = Date.now;
  try {
    assert.equal(mc.listCatalogIds().length, 0, 'cold catalog precondition');
    Date.now = () => BEFORE_DEADLINE;
    assert.equal(mc.isExplicitModelAdmissible(EMBER), true);
    assert.equal(explicitModelGoesFirst(EMBER, new Set(), new Set(['openrouter'])), true);
    assert.equal(normalizeModelName('openrouter', EMBER), EMBER);
    Date.now = () => AFTER_DEADLINE;
    assert.equal(mc.isExplicitModelAdmissible(EMBER), false, 'expired id inadmissible');
    assert.equal(
      explicitModelGoesFirst(EMBER, new Set(), new Set(['openrouter'])),
      false,
      'cold catalog must not assume an expired id live',
    );
    assert.equal(normalizeModelName('openrouter', EMBER), 'openrouter/free');
    assert.equal(normalizeModelName('groq', EMBER), 'openai/gpt-oss-120b');
    assert.equal(normalizeModelName('freellmapi', EMBER), 'auto:balanced');
  } finally {
    Date.now = realNow;
  }
});

await check('M1 source: orchestrator safe-selected gate uses the shared predicate', async () => {
  const src = await fs.promises.readFile(path.join(REPO_ROOT, 'server/agent/apiOrchestrator.ts'), 'utf-8');
  assert.ok(src.includes('isExplicitModelAdmissible(rawSelectedModel)'), 'safeSelectedModel must use shared predicate');
});

// L6: key-add schedules one debounced refresh that seeds the new provider.
await check('L6: scheduleCatalogRefreshAfterKeyAdd debounces and seeds dashboard Groq models', async () => {
  await fs.promises.mkdir(path.join(tmp, 'data'), { recursive: true });
  await fs.promises.writeFile(
    path.join(tmp, 'data/router-keys.json'),
    JSON.stringify([{ provider: 'groq', key: 'fake-groq-key', addedBy: null }]),
    'utf-8',
  );
  const realFetch = globalThis.fetch;
  let orCalls = 0;
  (globalThis as { fetch: typeof fetch }).fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.includes('openrouter.ai')) {
      orCalls += 1;
      return new Response(JSON.stringify({ data: [{ id: 'recursive/flint-v1.1:free', context_length: 1000 }] }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  try {
    assert.equal(mc.isModelLive('openai/gpt-oss-120b'), false, 'groq model absent before key-add refresh');
    mc.scheduleCatalogRefreshAfterKeyAdd(undefined, null, 20);
    mc.scheduleCatalogRefreshAfterKeyAdd(undefined, null, 20);
    mc.scheduleCatalogRefreshAfterKeyAdd(undefined, null, 20);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(orCalls, 1, `debounced to one refresh, got ${String(orCalls)}`);
    assert.equal(mc.isModelLive('openai/gpt-oss-120b'), true, 'dashboard Groq key seeds its models without restart');
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = realFetch;
  }
});

await check('L6 source: key-add routes schedule the refresh', async () => {
  const src = await fs.promises.readFile(path.join(REPO_ROOT, 'server.ts'), 'utf-8');
  const calls = src.split('scheduleCatalogRefreshAfterKeyAdd(').length - 1;
  assert.ok(calls >= 3, `batch + single + secrets-save call sites expected, got ${String(calls)}`);
});

// M2: dashboard-only OpenRouter key seeds openrouter/free (no env, no pool).
await check('M2: dashboard-only OpenRouter key seeds openrouter/free', async () => {
  assert.equal(mc.isModelLive('openrouter/free'), false, 'not seeded yet');
  await fs.promises.writeFile(
    path.join(tmp, 'data/router-keys.json'),
    JSON.stringify([{ provider: 'openrouter', key: 'fake-or-key', addedBy: null }]),
    'utf-8',
  );
  await mc.seedConfiguredProviderModels();
  assert.equal(mc.isModelLive('openrouter/free'), true, 'dashboard OR key must seed the auto-router id');
});

// M3: all-excluded live lists prune nothing and do not block re-seeding.
await check('M3: all-excluded Gemini/OpenRouter lists keep the existing catalog', async () => {
  const realFetch = globalThis.fetch;
  let geminiIds = ['gemini-4-hydrogen', 'gemini-3.8-flash'];
  let orIds = ['recursive/flint-v1.1:free'];
  (globalThis as { fetch: typeof fetch }).fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.includes('generativelanguage.googleapis.com')) {
      return new Response(JSON.stringify({
        models: geminiIds.map((id) => ({ name: `models/${id}`, supportedGenerationMethods: ['generateContent'] })),
      }), { status: 200 });
    }
    if (url.includes('openrouter.ai')) {
      return new Response(JSON.stringify({ data: orIds.map((id) => ({ id, context_length: 1000 })) }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  process.env.GEMINI_API_KEYS = 'fake-gemini-key';
  try {
    await mc.refreshCatalog();
    assert.equal(mc.isModelLive('gemini-4-hydrogen'), true);
    assert.equal(mc.isModelLive('recursive/flint-v1.1:free'), true);
    // Successful fetches whose every id is excluded (paid / non-generative).
    geminiIds = ['gemini-4-argon', 'gemini-3.1-pro-preview'];
    orIds = ['scaledown/toolcall:free'];
    const counts = await mc.refreshCatalog();
    assert.equal(counts.geminiLive, 0);
    assert.equal(counts.openrouter, 0);
    assert.equal(counts.live, false, 'all-excluded lists are not a live refresh');
    assert.equal(mc.isModelLive('gemini-4-hydrogen'), true, 'Gemini catalog must not be pruned by an all-excluded list');
    assert.equal(mc.isModelLive('recursive/flint-v1.1:free'), true, 'OpenRouter catalog must not be pruned by an all-excluded list');
    assert.equal(mc.isModelLive('openrouter/free'), true, 'auto-router entry survives / re-seeds');
  } finally {
    process.env.GEMINI_API_KEYS = '';
    (globalThis as { fetch: typeof fetch }).fetch = realFetch;
  }
});

// L2: status list omits expired ids.
await check('L2: modelChainStatus omits an expired catalogued model', () => {
  const realNow = Date.now;
  try {
    mc.setCatalogIdsForTests([EMBER, 'recursive/flint-v1.1:free']);
    Date.now = () => AFTER_DEADLINE;
    const status = mc.modelChainStatus();
    assert.ok(!status.some((e) => e.model === EMBER), 'expired ember must not be listed healthy');
    assert.ok(status.some((e) => e.model === 'recursive/flint-v1.1:free'));
  } finally {
    Date.now = realNow;
    mc.setCatalogIdsForTests(null);
  }
});

// L4 + L3: vision capability on write; transient catalog gap is not destructive.
await check('L4: vision preference rejects a text-only model, accepts vision-capable', async () => {
  mc.setCatalogIdsForTests(['openai/gpt-oss-120b', 'vendor/model-vl:free', 'gemini-3.8-flash']);
  try {
    const bad = await mc.setTaskModelPreference('vision', 'openai/gpt-oss-120b');
    assert.equal(bad.ok, false, 'text-only model must not store as vision preference');
    const good = await mc.setTaskModelPreference('vision', 'vendor/model-vl:free');
    assert.equal(good.ok, true);
    const coding = await mc.setTaskModelPreference('coding', 'openai/gpt-oss-120b');
    assert.equal(coding.ok, true, 'same model is fine for coding');
  } finally {
    mc.setCatalogIdsForTests(null);
  }
});

await check('L3: saving during a catalog gap does not erase other stored preferences', async () => {
  mc.setCatalogIdsForTests(['openai/gpt-oss-120b', 'vendor/model-vl:free', 'gemini-3.8-flash']);
  const setCoding = await mc.setTaskModelPreference('coding', 'gemini-3.8-flash');
  assert.equal(setCoding.ok, true);
  // Catalog gap: coding/vision ids temporarily unverifiable.
  mc.setCatalogIdsForTests(['openai/gpt-oss-120b']);
  const setChat = await mc.setTaskModelPreference('chat', 'openai/gpt-oss-120b');
  assert.equal(setChat.ok, true);
  // Catalog recovers: earlier preferences must still be there.
  mc.setCatalogIdsForTests(['openai/gpt-oss-120b', 'vendor/model-vl:free', 'gemini-3.8-flash']);
  try {
    const prefs = mc.getTaskModelPreferences();
    assert.equal(prefs.coding, 'gemini-3.8-flash', 'coding preference survived the gap');
    assert.equal(prefs.vision, 'vendor/model-vl:free', 'vision preference survived the gap');
    assert.equal(prefs.chat, 'openai/gpt-oss-120b');
    const onDisk = JSON.parse(await fs.promises.readFile(path.join(tmp, 'data/model-preferences.json'), 'utf-8')) as Record<string, string>;
    assert.equal(onDisk.coding, 'gemini-3.8-flash', 'persisted file keeps gap-hidden preferences');
  } finally {
    mc.setCatalogIdsForTests(null);
  }
});

// L5: Decisions honour the recorded cooldown/park instead of re-calling.
await check('L5: decideWithGemini short-circuits while parked/cooling, header aligned', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  (globalThis as { fetch: typeof fetch }).fetch = (async () => {
    calls += 1;
    return new Response(JSON.stringify({ error: { message: 'quota' } }), { status: 429 });
  }) as typeof fetch;
  try {
    mc.clearModelUsageForTests(DECISION_MODEL_ID);
    await assert.rejects(
      decideWithGemini({ input: 'x', questions: { q: { type: 'noul', instructions: 'Is this a test?' } }, apiKey: 'fake-key' }),
      /HTTP 429/,
    );
    assert.equal(calls, 1);
    await assert.rejects(
      decideWithGemini({ input: 'x', questions: { q: { type: 'noul', instructions: 'Is this a test?' } }, apiKey: 'fake-key' }),
      /cooling|parked|cooldown/i,
      'second call must short-circuit on the recorded cooldown',
    );
    assert.equal(calls, 1, 'no second network call while cooling');
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = realFetch;
    mc.clearModelUsageForTests(DECISION_MODEL_ID);
  }
  const src = await fs.promises.readFile(path.join(REPO_ROOT, 'server/agent/decisionApi.ts'), 'utf-8');
  assert.ok(!src.includes('signal to fall back, not to'), 'stale 429 header must be aligned with rotation behaviour');
});

// L1: eviction prefers unparked/uncooling victims in every category.
await check('L1: usage eviction skips a parked entry pruned from the catalog', () => {
  // Park the oldest catalog model, fill the map to its 500 cap, then
  // prune the whole catalog: the parked entry is now the oldest
  // UNCATALOGUED entry — the first victim loop's first candidate.
  const known = Array.from({ length: 500 }, (_v, i) => `s04-known-${String(i)}`);
  mc.setCatalogIdsForTests(known);
  mc.recordModelFailure(known[0], 404);
  for (const id of known) mc.noteModelAttempt(id);
  assert.equal(mc.modelChainUsageCountForTests(), 500, 'map filled to cap');
  mc.setCatalogIdsForTests(null);
  mc.noteModelAttempt('one-more-junk-model:free');
  const models = mc.modelChainUsageSnapshotForTests().models;
  assert.ok(models.includes(known[0]), 'parked entry must survive eviction');
  assert.ok(!models.includes(known[1]), 'oldest unparked uncatalogued entry is the victim');
  assert.ok(models.includes('one-more-junk-model:free'));
});

console.log(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length) {
  console.error(`FAILURES:\n${failures.join('\n')}`);
  process.exit(1);
}
