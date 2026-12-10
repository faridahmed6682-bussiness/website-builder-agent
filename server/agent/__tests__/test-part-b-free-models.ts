// Part B — more free models (2026-12-10): regression pins.
//
//   (1) A newly added free model actually routes through the chain —
//       meta/muse-ember-1.1:free (live + $0 on OpenRouter /v1/models,
//       re-fetched 2026-12-10: 474 total, 14 $0/$0) reaches the coding
//       chain with its scored rank (82, not the unscored default 50),
//       behind Gemini-first Hydrogen (95); recursive/flint-v1.1:free
//       scores 78 for coding (its FAMILY_SCORES pattern, not default).
//   (2) Paid / forbidden models are still refused — Neon/Carbon/Argon,
//       Pro Preview, the Lyria previews ($0 price fields but NOT free),
//       and the ~ rolling alias never enter any chain and never appear
//       in the picker or the seeds.
//   (3) A model absent from the live list is pruned, not paid —
//       muse-ember-1.1:free is a LIMITED-TIME promo (free window ends
//       11:59pm PT 15 Dec 2026); refreshCatalog() with a stubbed live
//       list proves the M6 prune drops it from the catalog and every
//       chain once the :free variant disappears, and the bare paid id
//       meta/muse-ember-1.1 is never routable.
//
// Run: npx tsx server/agent/__tests__/test-part-b-free-models.ts
// Exit 0 on pass, non-zero on failure.
//
// No live services: env keys are empty/fake, the test chdirs to a temp
// dir so no persisted catalog exists, and the catalog is seeded only
// via setCatalogIdsForTests. The live OpenRouter list itself was
// verified by curl before this file was written (see the header above),
// not by this test.
import assert from 'node:assert';
import fs from 'node:fs';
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

const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-part-b-'));
process.chdir(tmp);

const { CURATED_PROVIDER_MODELS } = await import('../apiOrchestrator.ts');
const { PROVIDER_CATALOG } = await import('../../../src/lib/secretsManager.ts');
const { CODING_SEED, PLANNING_SEED, CHEAP_SEED } = await import('../llmClient.ts');
const { isModelExcluded, setCatalogIdsForTests, getChainForTask, providerOf, refreshCatalog, verifyLive, isModelLive } = await import('../modelChain.ts');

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

// --- (1) The new free model routes through the chain ----------------------
await check('muse-ember-1.1:free routes through the coding chain, scored 82 behind Hydrogen', () => {
  setCatalogIdsForTests([
    'gemini-4-hydrogen',
    'meta/muse-ember-1.1:free',
    'recursive/flint-v1.1:free',
    'google/gemma-4-31b-it:free',
  ]);
  try {
    const chain = getChainForTask('coding', undefined, 12);
    const ember = chain.find((e) => e.model === 'meta/muse-ember-1.1:free');
    assert.ok(ember, `muse-ember-1.1:free must be in the coding chain, got: ${chain.map((e) => e.model).join(', ')}`);
    assert.equal(ember.score, 82, 'muse-ember must carry its FAMILY_SCORES coding score (82), not the unscored default 50');
    assert.equal(chain[0]?.model, 'gemini-4-hydrogen', 'Hydrogen stays first (Gemini-first coder ordering)');
    const flint = chain.find((e) => e.model === 'recursive/flint-v1.1:free');
    assert.ok(flint, 'flint-v1.1:free must be in the coding chain');
    assert.equal(flint.score, 78, 'flint must carry its FAMILY_SCORES coding score (78), not the unscored default 50');
  } finally {
    setCatalogIdsForTests(null);
  }
});

await check('muse-ember-1.1:free is in the picker (server + client) and in CODING_SEED', () => {
  assert.ok(CURATED_PROVIDER_MODELS.openrouter.some((m) => m.id === 'meta/muse-ember-1.1:free'), 'server curated list must offer muse-ember-1.1:free');
  const preset = PROVIDER_CATALOG.find((p) => p.id === 'openrouter');
  assert.ok(preset?.models.some((m) => m.id === 'meta/muse-ember-1.1:free'), 'client picker must offer muse-ember-1.1:free');
  assert.ok(CODING_SEED.includes('meta/muse-ember-1.1:free'), 'CODING_SEED must include muse-ember-1.1:free');
  assert.equal(CODING_SEED[0], 'gemini-4-hydrogen', 'Hydrogen stays the CODING_SEED default');
  // Test-seeded catalog entries carry provider 'test', so the provider
  // mapping is checked on the unseeded id: any :free id is OpenRouter.
  assert.equal(providerOf('meta/muse-ember-1.1:free'), 'openrouter');
});

// --- (2) Paid / forbidden models are still refused ------------------------
const FORBIDDEN_IDS: readonly string[] = [
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-4-argon',
  'gemini-3.1-pro-preview',
  'google/lyria-3-pro-preview',
  'google/lyria-3-clip-preview',
  '~recursive/flint-latest:free',
];

await check('paid/forbidden ids are excluded by the quota-0 blocklist', () => {
  for (const id of FORBIDDEN_IDS) {
    assert.equal(isModelExcluded(id), true, `${id} must be excluded`);
  }
  assert.equal(isModelExcluded('meta/muse-ember-1.1:free'), false, 'the new free model must NOT be excluded');
  assert.equal(isModelExcluded('recursive/flint-v1.1:free'), false, 'the pinned flint target must NOT be excluded');
});

await check('paid/forbidden ids never enter a chain even when catalogued', () => {
  setCatalogIdsForTests([
    'gemini-4-hydrogen',
    'meta/muse-ember-1.1:free',
    ...FORBIDDEN_IDS,
  ]);
  try {
    const chain = getChainForTask('coding', undefined, 40);
    const models = chain.map((e) => e.model);
    for (const id of FORBIDDEN_IDS) {
      assert.ok(!models.includes(id), `${id} must never enter a chain`);
    }
    assert.ok(models.includes('meta/muse-ember-1.1:free'), 'the new free model must still route');
    assert.ok(models.includes('gemini-4-hydrogen'), 'Hydrogen must still route');
  } finally {
    setCatalogIdsForTests(null);
  }
});

await check('paid/forbidden ids are in no picker list and no seed', () => {
  const pickerIds = [
    ...CURATED_PROVIDER_MODELS.openrouter.map((m) => m.id),
    ...(PROVIDER_CATALOG.find((p) => p.id === 'openrouter')?.models.map((m) => m.id) ?? []),
  ];
  for (const id of FORBIDDEN_IDS) {
    assert.ok(!pickerIds.includes(id), `picker must not offer ${id}`);
    assert.ok(!CODING_SEED.includes(id), `CODING_SEED must not contain ${id}`);
    assert.ok(!PLANNING_SEED.includes(id), `PLANNING_SEED must not contain ${id}`);
    assert.ok(!CHEAP_SEED.includes(id), `CHEAP_SEED must not contain ${id}`);
  }
});

// --- (3) A model that leaves the live list is pruned, never paid -------
// muse-ember-1.1:free is a LIMITED-TIME promo (free window ends
// 11:59pm PT 15 Dec 2026). This drives refreshCatalog() with a stubbed
// live list — first WITH the :free variant, then WITHOUT it — and
// proves the M6 prune drops it from the catalog and from every chain.
// No keys are configured in this file, so the Gemini/FreeLLMAPI steps
// are no-ops and only the stubbed OpenRouter step runs.
await check('refreshCatalog prunes muse-ember-1.1:free once it leaves the live list', async () => {
  const realFetch = globalThis.fetch;
  const orList = (ids: string[]) => () =>
    Promise.resolve(new Response(JSON.stringify({ data: ids.map((id) => ({ id, context_length: 131072 })) }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
  try {
    (globalThis as { fetch: typeof fetch }).fetch = orList(['meta/muse-ember-1.1:free', 'recursive/flint-v1.1:free']);
    const first = await refreshCatalog();
    assert.equal(first.openrouter, 2, `live list with ember must refresh 2 OpenRouter models, got ${String(first.openrouter)}`);
    assert.equal(isModelLive('meta/muse-ember-1.1:free'), true, 'ember must be in the catalog while live');
    assert.ok(getChainForTask('coding', undefined, 40).some((e) => e.model === 'meta/muse-ember-1.1:free'), 'ember must route while live');
    // After 15 Dec 2026 the :free variant is gone from the live list.
    (globalThis as { fetch: typeof fetch }).fetch = orList(['recursive/flint-v1.1:free']);
    const second = await refreshCatalog();
    assert.equal(second.openrouter, 1, `live list without ember must refresh 1 OpenRouter model, got ${String(second.openrouter)}`);
    assert.equal(isModelLive('meta/muse-ember-1.1:free'), false, 'ember must leave the catalog once absent from the live list');
    assert.ok(!getChainForTask('coding', undefined, 40).some((e) => e.model === 'meta/muse-ember-1.1:free'), 'ember must not route once pruned');
    assert.deepEqual(verifyLive(['meta/muse-ember-1.1:free']), [], 'verifyLive must drop the pruned id from seeds');
    assert.equal(isModelLive('recursive/flint-v1.1:free'), true, 'models still on the live list must stay');
    // The bare paid id is never a routable id, before or after expiry.
    assert.equal(isModelLive('meta/muse-ember-1.1'), false, 'the bare paid id must never be in the catalog');
    assert.deepEqual(verifyLive(['meta/muse-ember-1.1']), [], 'verifyLive must never admit the bare paid id');
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = realFetch;
    setCatalogIdsForTests(null);
    // The stubbed 'openrouter'-source entries stay in this process's
    // catalog, but this is the last check and the process exits next —
    // no later check reads the catalog. (Deliberately no empty-list
    // refresh here: an empty live list reads as "all sources failed"
    // and only logs a warning.)
  }
});

// --- Cleanup ---------------------------------------------------------------
await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});

if (failures.length > 0) {
  console.error(`part-b-free-models: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`part-b-free-models: all ${String(checks)} checks passed`);
