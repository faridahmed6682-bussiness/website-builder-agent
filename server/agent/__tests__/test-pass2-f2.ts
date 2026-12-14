// Audit Pass 2 group F2 regression tests (B02/B03/B11 Highs).
// Run: npx tsx server/agent/__tests__/test-pass2-f2.ts
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

for (const key of Object.keys(process.env)) {
  if (/^(FREE_|ZAI_|AGNES_|REQUESTY_|CLOUDFLARE_|GEMINI_|GROQ_|OPENROUTER_)/.test(key)) {
    Reflect.deleteProperty(process.env, key);
  }
}
process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-pass2-f2-'));
fs.mkdirSync(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

const fp = await import('../freeProviders.ts');
const mc = await import('../modelChain.ts');
const keys = await import('../../router/keys.ts');
const llm = await import('../llmClient.ts');
const turnId = await import('../turnIdentity.ts');

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

// B11-H1: muse-ember-1.1 expiry honoured in registry mirror.
await check('B11-H1 expired muse-ember parked everywhere', async () => {
  const lane = fp.freeProviderById('freeai');
  assert.ok(lane);
  const ember = lane.models.find((m) => m.id === 'muse-ember-1.1');
  assert.ok(ember, 'ember in mirror');
  assert.equal(ember.expiresAt, '2026-12-15');
  const during = Date.parse('2026-12-15T12:00:00Z');
  const after = Date.parse('2026-12-16T00:00:01Z');
  assert.equal(fp.isFreeModelExpired(ember, during), false);
  assert.equal(fp.isFreeModelExpired(ember, after), true);
  const keyId = fp.freeProviderKeyId('freeai', 0, 'muse-ember-1.1');
  assert.equal(fp.isFreeLaneModel(keyId, 'muse-ember-1.1', during), true);
  assert.equal(fp.isFreeLaneModel(keyId, 'muse-ember-1.1', after), false);
  const configs = await fp.buildFreeProviderKeyConfigs({
    env: { FREEAI_API_TOKEN: 'test-token' },
    nowMs: after,
    fetchFn: async () => { throw new Error('no network in test'); },
  });
  assert.ok(!configs.some((c) => c.model === 'muse-ember-1.1'), 'expired model not in coding configs');
});

// B11-H2: casual chat tries clean keyed lane before train lanes.
await check('B11-H2 chat order clean before Kilo/Agnes', async () => {
  fp.resetFreeProvidersForTests();
  const urls: string[] = [];
  const fetchFn = async (url: unknown) => {
    urls.push(String(url));
    return new Response(JSON.stringify({ error: 'down' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
  };
  await assert.rejects(fp.freeProviderChatOnce({
    user: 'hi',
    env: { ZAI_API_KEY: 'z', AGNES_API_KEY: 'a' },
    fetchFn: fetchFn as never,
    timeoutMs: 30_000,
  }));
  const zaiAt = urls.findIndex((u) => u.includes('api.z.ai'));
  const kiloAt = urls.findIndex((u) => u.includes('kilo.ai'));
  const agnesAt = urls.findIndex((u) => u.includes('agnes-ai'));
  assert.ok(zaiAt >= 0, 'zai tried');
  if (kiloAt >= 0) assert.ok(zaiAt < kiloAt, 'clean zai before train Kilo');
  if (agnesAt >= 0) assert.ok(zaiAt < agnesAt, 'clean zai before train Agnes');
  fp.resetFreeProvidersForTests();
});

// B11-H3: starter discovery rejects unpriced / over-ceiling / non-chat;
// nonzero pricing vetoes :free.
await check('B11-H3 discovery pricing + modality gates', () => {
  const starter = fp.FREE_PROVIDERS.find((p) => p.freeKind === 'starter' && p.discoverModels && !p.discoverFreeOnly);
  assert.ok(starter, 'starter lane exists');
  const payload = { data: [
    { id: 'unpriced-model', supported_parameters: ['tools'] },
    { id: 'pricey-model', pricing: { prompt: '0.001', completion: '0.001' }, supported_parameters: ['tools'] },
    { id: 'cheap-embed', pricing: { prompt: '0.0000001', completion: '0.0000001' }, supported_parameters: ['tools'], architecture: { modality: 'text->embedding' } },
    { id: 'cheap-chat', pricing: { prompt: '0.0000001', completion: '0.0000002' }, supported_parameters: ['tools'] },
  ] };
  const got = fp.parseDiscoveredModels(starter, payload).map((m) => m.id);
  assert.deepEqual(got, ['cheap-chat']);
  const kilo = fp.freeProviderById('kilo');
  assert.ok(kilo);
  const kiloGot = fp.parseDiscoveredModels(kilo, { data: [
    { id: 'paid:free', pricing: { prompt: '0.00001', completion: '0' }, supported_parameters: ['tools'] },
    { id: 'real:free', pricing: { prompt: '0', completion: '0' }, supported_parameters: ['tools'] },
  ] }).map((m) => m.id);
  assert.deepEqual(kiloGot, ['real:free']);
});

// B02-H1: bare legacy owns nothing; owner pairing owns unstamped.
await check('B02-H1 legacy visibility', () => {
  const unstamped = { id: 'k1', source: 'dashboard' as const, addedBy: null, googleSub: null };
  assert.equal(keys.isRouterKeyVisibleTo(unstamped, 'legacy', null), false);
  const legacyStamped = { ...unstamped, addedBy: 'legacy' };
  assert.equal(keys.isRouterKeyVisibleTo(legacyStamped, 'legacy', null), false);
});

// B03: allowlist anchoring + explicit admissibility (paid ids out).
await check('B03 allowlist rejects paid tails and unknown auto', () => {
  assert.equal(mc.isFreeAllowlistedModel('gemini-3-flash'), true);
  assert.equal(mc.isFreeAllowlistedModel('gemini-3-flash-pro'), false);
  assert.equal(mc.isFreeAllowlistedModel('gemini-3-pro'), false);
  assert.equal(mc.isFreeAllowlistedModel('auto:smart'), true);
  assert.equal(mc.isFreeAllowlistedModel('auto:whatever'), false);
  assert.equal(mc.isExplicitModelAdmissible('some-paid-model'), false);
  assert.equal(mc.isExplicitModelAdmissible('vendor/model:free'), true);
  assert.deepEqual(mc.verifyLive(['some-paid-model']), []);
});

// B03: cross-tenant health isolation.
await check('B03 model health namespaced per identity', async () => {
  const model = 'gemini-3-flash';
  const runAs = async (ownerKey: string, fn: () => void) => {
    const enter = (turnId as unknown as { withTurnIdentity?: unknown; runWithTurnIdentity?: unknown });
    const withFn = (enter.withTurnIdentity ?? enter.runWithTurnIdentity) as
      ((idn: unknown, cb: () => void) => unknown) | undefined;
    assert.ok(withFn, 'turn identity runner exported');
    await withFn({ ownerKey, googleSub: null, isOwnerOrAdmin: false }, fn);
  };
  await runAs('pairing-a', () => {
    mc.recordModelFailure(model, 429, '3600', 'quota exceeded daily limit resets tomorrow');
  });
  let healthyA = true;
  let healthyB = false;
  await runAs('pairing-a', () => { healthyA = mc.isModelHealthy(model); });
  await runAs('pairing-b', () => { healthyB = mc.isModelHealthy(model); });
  assert.equal(healthyA, false, 'tenant A parked by own failure');
  assert.equal(healthyB, true, 'tenant B unaffected');
});

// B03-H3: chatOnce fails closed without turn identity / internal flag.
await check('B03 chatOnce absent identity fails closed', async () => {
  await assert.rejects(
    llm.chatOnce({ user: 'hi', chain: ['auto:fast'], timeoutMs: 5_000 }),
    /identity|internal|owner|API key/i,
  );
});

console.log(`\n${passed} checks passed`);
