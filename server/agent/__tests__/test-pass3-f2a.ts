// Audit Pass 3 F2a regressions: C02-H1 (pool keys never plaintext
// in .secrets.json), C11-H1 (train lanes fenced last), C11-M9
// (discovery blocks expired muse-ember), C02-M3 (bulk per-index).
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
process.env.KEY_POOL_ENCRYPTION_KEY = 'aa'.repeat(32);
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-pass3-f2a-'));
fs.mkdirSync(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

const fp = await import('../freeProviders.ts');
const orch = await import('../apiOrchestrator.ts');
const pools = await import('../userKeyPools.ts');

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn(); passed += 1; console.log(`ok - ${name}`);
}
const key = (id: string, value: string) => ({
  id, provider: 'gemini' as const, name: id, apiKey: value,
  model: 'gemini-3.5-flash-lite', isActive: true, rpmLimit: 5,
});

await check('C02-H1 saveSecrets/mergeSecretsSave never persist pool- copies', async () => {
  const merged = orch.mergeSecretsSave(
    [key('pool-gemini-key-abc', 'AIzaPOOLSECRET0001'), key('user-1', 'AIzaUSER000000001')],
    [key('pool-gemini-key-abc', 'AIzaPOOLSECRET0001')],
    'pairing-1', 'uid-1',
  );
  assert.ok(merged);
  assert.ok(!merged.some((k) => k.id.startsWith('pool-')), 'merge kept pool copy');
  await orch.saveSecrets([key('pool-gemini-key-abc', 'AIzaPOOLSECRET0001'), key('user-1', 'AIzaUSER000000001')]);
  const raw = fs.readFileSync(path.join(tmpDir, '.secrets.json'), 'utf-8');
  assert.ok(!raw.includes('AIzaPOOLSECRET0001'), 'pool value persisted plaintext');
  assert.ok(!raw.includes('pool-gemini'), 'pool id persisted');
});

await check('C02-H1 loadSecrets cleans surviving pool copies from disk', async () => {
  fs.writeFileSync(path.join(tmpDir, '.secrets.json'), JSON.stringify([
    key('pool-gemini-key-abc', 'AIzaPOOLSECRET0002'),
    { ...key('user-2', 'AIzaUSER000000002'), addedBy: 'pairing-1' },
  ]));
  const loaded = await orch.loadSecrets(undefined);
  assert.ok(!loaded.some((k) => k.id.startsWith('pool-')));
  const raw = fs.readFileSync(path.join(tmpDir, '.secrets.json'), 'utf-8');
  assert.ok(!raw.includes('AIzaPOOLSECRET0002'), 'surviving copy not cleaned');
});

await check('C11-H1 every train lane fenced at priority >=63 (Kilo anchor 60)', () => {
  assert.deepEqual(fp.validateFreeProviderRegistry(), []);
  for (const p of fp.FREE_PROVIDERS) {
    if (p.terms.trainOnPrompts) {
      assert.ok(p.priority >= 63, `${p.id} priority ${String(p.priority)}`);
    }
  }
  assert.equal(fp.freeProviderById('agnes')?.priority, 66);
  const clean = fp.FREE_PROVIDERS.filter((p) => !p.terms.trainOnPrompts && !fp.FREE_FALLBACK_PROVIDER_IDS.has(p.id) && !fp.FREE_CAUTION_PROVIDER_IDS.has(p.id));
  assert.ok(clean.every((p) => p.priority < 63 || p.id === 'nara'), 'clean coding lane behind train fence');
});

await check('C11-M9 discovery blocks expired muse-ember variants, partial pricing vetoed', () => {
  const after = Date.parse('2026-12-20T00:00:00Z');
  for (const id of ['kilo', 'requesty', 'routeway']) {
    const lane = fp.freeProviderById(id);
    assert.ok(lane);
    const models = fp.parseDiscoveredModels(lane, { data: [
      { id: 'meta/muse-ember-1.1:free', supported_parameters: ['tools'] },
      { id: 'muse-ember-1.1', supported_parameters: ['tools'], pricing: { prompt: '0', completion: '0' } },
      { id: 'vendor/ok:free', supported_parameters: ['tools'] },
      { id: 'vendor/partial:free', supported_parameters: ['tools'], pricing: { prompt: '0' } },
    ] }, after);
    assert.ok(!models.some((m) => m.id.includes('muse-ember')), `${id} re-admitted ember`);
    assert.ok(!models.some((m) => m.id.includes('partial')), `${id} partial pricing accepted`);
  }
  assert.equal(fp.isExpiredPromoModel('meta/muse-ember-1.1:free', after), true);
});

await check('C02-M3 addKeysToPool per-index results, unified hint', async () => {
  const store = new Map<string, Record<string, unknown>>();
  class Snap { constructor(private d: Record<string, unknown> | null) {} get exists() { return this.d !== null; } data() { return this.d ? JSON.parse(JSON.stringify(this.d)) : null; } }
  class Doc {
    constructor(private path: string) {}
    collection(name: string) { return new Coll(`${this.path}/${name}`); }
    async get() { return new Snap(store.get(this.path) ?? null); }
    async set(data: Record<string, unknown>) { store.set(this.path, JSON.parse(JSON.stringify(data))); }
  }
  class Coll { constructor(private path: string) {} doc(id: string) { return new Doc(`${this.path}/${id}`); } }
  const db = {
    collection: (name: string) => new Coll(name),
    runTransaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({
      get: (ref: Doc) => ref.get(),
      set: (ref: Doc, data: Record<string, unknown>) => ref.set(data),
    }),
  };
  pools.setUserKeyPoolsCloudHandleForTests({ db: db as never, uid: 'uid-f2a' });
  try {
    const res = await pools.addKeysToPool('uid-f2a', 'gemini', [
      { key: 'AIzaAAAAAAAAAAAAAAAAAAAA1' },
      { key: 'AIzaBBBBBBBBBBBBBBBBBBBB2' },
      { key: 'AIzaAAAAAAAAAAAAAAAAAAAA1' },
    ]);
    assert.equal(res.added.length, 2);
    assert.deepEqual(res.results.map((r) => r.index), [0, 1, 2]);
    assert.ok(res.results[0].id && res.results[1].id && res.results[0].id !== res.results[1].id);
    assert.ok(res.results[2].reason?.includes('already'));
    assert.ok(res.results.every((r) => r.hint.endsWith('…')), 'hint ellipsis unified');
  } finally {
    pools.setUserKeyPoolsCloudHandleForTests(null);
  }
});

console.log(`test-pass3-f2a: ${String(passed)} passed`);
