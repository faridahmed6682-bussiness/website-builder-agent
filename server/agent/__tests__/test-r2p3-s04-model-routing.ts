// Pass 3 slice S04 (model routing) regression pins — R2-P3-S04-M1, M2,
// L1, L2. No live services: fake env key, fetch stubbed, temp cwd so
// catalog/preferences/key stores are test-local. Every check is a
// negative control: it fails on the pre-fix behaviour.
//
// Run: npx tsx server/agent/__tests__/test-r2p3-s04-model-routing.ts
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.GEMINI_API_KEYS = '';
process.env.GEMINI_API_KEY = '';
process.env.GROQ_API_KEYS = '';
process.env.GROQ_API_KEY = '';
process.env.OPENROUTER_API_KEYS = 'sk-or-v1-faketestkey0123456789abcdef';
process.env.OPENROUTER_API_KEY = '';
process.env.FREE_LLM_API_URL = '';
process.env.FREE_LLM_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.NODE_ENV = 'test';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-r2p3-s04-'));
process.chdir(tmp);

const mc = await import('../modelChain.ts');
const router = await import('../../router/index.ts');
const orch = await import('../apiOrchestrator.ts') as Record<string, unknown>;
const pairingReg = await import('../pairingRegistry.ts');
const OWNER_PAIRING = 'aa'.repeat(16);
pairingReg.registerPairing(OWNER_PAIRING);
const { enterTurnIdentity } = await import('../turnIdentity.ts');
enterTurnIdentity({ ownerKey: OWNER_PAIRING, isOwnerOrAdmin: true });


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
const FLINT = 'recursive/flint-v1.1:free';
const AFTER_DEADLINE = Date.UTC(2026, 11, 16, 8, 0, 0);
const BEFORE_DEADLINE = Date.UTC(2026, 11, 16, 7, 59, 59);

// M1 (also closes S03-L5): caller-supplied chain on a COLD catalog must
// not attempt an expired free id — expiry is not a warm-catalog-only gate.
await check('M1: expired caller-chain entry is skipped on a cold catalog, live entry serves', async () => {
  assert.equal(mc.listCatalogIds().length, 0, 'cold catalog precondition');
  const attempted: string[] = [];
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  (globalThis as { fetch: typeof fetch }).fetch = (async (_input: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string };
    attempted.push(String(body.model));
    return new Response(
      JSON.stringify({ choices: [{ message: { content: 'hello' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }) as typeof fetch;
  try {
    Date.now = () => AFTER_DEADLINE;
    const after = await router.routeChatCompletion({
      model: EMBER,
      chain: [EMBER, FLINT],
      messages: [{ role: 'user', content: 'hi' }],
      stream: false,
      ownerKey: OWNER_PAIRING,
    });
    assert.equal(after.model, FLINT, 'expired chain head must not serve past its free window');
    assert.deepEqual(attempted, [FLINT], 'expired id must never be attempted, even cold');
    // Before the deadline the same chain head is admissible and serves first.
    attempted.length = 0;
    Date.now = () => BEFORE_DEADLINE;
    const before = await router.routeChatCompletion({
      model: EMBER,
      chain: [EMBER, FLINT],
      messages: [{ role: 'user', content: 'hi' }],
      stream: false,
      ownerKey: OWNER_PAIRING,
    });
    assert.equal(before.model, EMBER, 'in-window chain head still serves first');
    assert.deepEqual(attempted, [EMBER]);
  } finally {
    Date.now = realNow;
    (globalThis as { fetch: typeof fetch }).fetch = realFetch;
  }
});

// M2: a dropped inadmissible selection must not become an explicit
// Gemini primary — explicitGeminiModel derives from the SAFE selection.
await check('M2: explicit Gemini primary derives only from an admissible Gemini selection', async () => {
  const helper = orch.explicitGeminiModelForSelection;
  assert.equal(typeof helper, 'function', 'explicitGeminiModelForSelection must be exported');
  const fn = helper as (safe: string | null) => string | null;
  assert.equal(fn(null), null, 'dropped/absent selection yields no explicit Gemini primary');
  assert.equal(fn('gemini-3.6-flash'), 'gemini-3.6-flash', 'admissible Gemini selection stays explicit');
  assert.equal(fn(FLINT), null, 'admissible non-Gemini selection yields no Gemini primary');
  const src = await fs.promises.readFile(path.join(REPO_ROOT, 'server/agent/apiOrchestrator.ts'), 'utf-8');
  assert.ok(
    src.includes('explicitGeminiModelForSelection(safeSelectedModel)'),
    'turn path must derive explicitGeminiModel from safeSelectedModel',
  );
  assert.ok(
    !src.includes("normalizeModelName('gemini', rawSelectedModel)"),
    'raw (possibly inadmissible) selection must never normalize into an explicit primary',
  );
});

// L1: a recorded success clears the park — the model re-enters chains.
await check('L1: recordModelSuccess clears 404 and RPD parks', () => {
  mc.setCatalogIdsForTests(['gemini-3.6-flash', 'gemini-3.5-flash-lite']);
  try {
    mc.clearModelUsageForTests('gemini-3.6-flash');
    mc.recordModelFailure('gemini-3.6-flash', 404);
    assert.equal(mc.isModelParkedOrCoolingDown('gemini-3.6-flash'), true, '404 parks');
    assert.ok(!mc.getChainForTask('chat', undefined, 8).some((e) => e.model === 'gemini-3.6-flash'), 'parked model out of chain');
    mc.recordModelSuccess('gemini-3.6-flash');
    assert.equal(mc.isModelParkedOrCoolingDown('gemini-3.6-flash'), false, 'success clears the 404 park');
    assert.ok(mc.getChainForTask('chat', undefined, 8).some((e) => e.model === 'gemini-3.6-flash'), 'proven-live model re-enters chain');

    mc.recordModelFailure('gemini-3.6-flash', 429, null, 'quota exceeded: requests per day');
    assert.equal(mc.isModelParkedOrCoolingDown('gemini-3.6-flash'), true, 'RPD 429 parks');
    mc.recordModelSuccess('gemini-3.6-flash');
    assert.equal(mc.isModelParkedOrCoolingDown('gemini-3.6-flash'), false, 'success clears the RPD park');
    assert.ok(mc.getChainForTask('chat', undefined, 8).some((e) => e.model === 'gemini-3.6-flash'));
  } finally {
    mc.clearModelUsageForTests('gemini-3.6-flash');
    mc.setCatalogIdsForTests(null);
  }
});

// L2: preference save is persist-first + serialised.
await check('L2: a failed persist does not take effect in memory, and the next save still works', async () => {
  mc.setCatalogIdsForTests(['gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
  const prefsFile = path.join(tmp, 'data/model-preferences.json');
  await fs.promises.mkdir(prefsFile, { recursive: true }); // rename onto a directory fails
  try {
    await assert.rejects(mc.setTaskModelPreference('coding', 'gemini-3.6-flash'), 'persist failure must surface');
    assert.equal(
      mc.getTaskModelPreferences().coding,
      undefined,
      'a save that reported failure must not serve from memory until restart',
    );
  } finally {
    await fs.promises.rmdir(prefsFile);
  }
  const retry = await mc.setTaskModelPreference('coding', 'gemini-3.6-flash');
  assert.equal(retry.ok, true, 'save queue must not stay poisoned after a failure');
  assert.equal(mc.getTaskModelPreferences().coding, 'gemini-3.6-flash');
  mc.setCatalogIdsForTests(null);
});

await check('L2: concurrent saves apply in order and none reverts another', async () => {
  mc.setCatalogIdsForTests(['gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
  try {
    const results = await Promise.all([
      mc.setTaskModelPreference('coding', 'gemini-3.1-flash-lite'),
      mc.setTaskModelPreference('chat', 'gemini-3.5-flash-lite'),
      mc.setTaskModelPreference('planning', 'gemini-3.6-flash'),
    ]);
    assert.ok(results.every((r) => r.ok), 'all concurrent saves succeed');
    const prefs = mc.getTaskModelPreferences();
    assert.equal(prefs.coding, 'gemini-3.1-flash-lite');
    assert.equal(prefs.chat, 'gemini-3.5-flash-lite', 'concurrent save must not be reverted by an earlier one');
    assert.equal(prefs.planning, 'gemini-3.6-flash');
    const onDisk = JSON.parse(
      await fs.promises.readFile(path.join(tmp, 'data/model-preferences.json'), 'utf-8'),
    ) as Record<string, string>;
    assert.equal(onDisk.coding, 'gemini-3.1-flash-lite', 'disk agrees with memory (coding)');
    assert.equal(onDisk.chat, 'gemini-3.5-flash-lite', 'disk agrees with memory (chat)');
    assert.equal(onDisk.planning, 'gemini-3.6-flash', 'disk agrees with memory (planning)');
  } finally {
    mc.setCatalogIdsForTests(null);
  }
});

console.log(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length) {
  console.error(`FAILURES:\n${failures.join('\n')}`);
  process.exit(1);
}
