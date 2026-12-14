// Pass1 F2 regression checks (A02/A03/A11). No live services, no real keys.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-pass1-f2-'));
process.chdir(tmpDir);

const envKeys = await import('../envKeys.ts');
const fp = await import('../freeProviders.ts');
const freeAi = await import('../freeAi.ts');
const pools = await import('../userKeyPools.ts');
const modelChain = await import('../modelChain.ts');
const keyScrub = await import('../keyScrub.ts');
const routerKeys = await import('../../router/keys.ts');

let passed = 0;
function check(name: string, fn: () => void): void {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

check('env parser: singular+plural, quotes, dedupe', () => {
  const env = { GEMINI_API_KEYS: '"k1", k2, k1', GEMINI_API_KEY: "'k3'" };
  assert.deepEqual(envKeys.envProviderKeys('gemini', env), ['k1', 'k2', 'k3']);
  assert.deepEqual(envKeys.envProviderKeys('groq', { GROQ_API_KEY: ' g1 ' }), ['g1']);
});

check('env keys owner-only visibility', () => {
  const entry = { id: 'env-gemini-1', source: 'env' as const };
  assert.equal(routerKeys.isRouterKeyVisibleTo(entry, 'legacy'), false);
  assert.equal(routerKeys.isRouterKeyVisibleTo(entry, 'pairing-visitor'), false);
  assert.equal(routerKeys.isRouterKeyVisibleTo({ id: 'env-freellmapi', source: 'env' }, 'legacy'), true); // embedded-router credential, not a provider key
  const unstamped = { id: 'secrets-1', source: 'secrets' as const, addedBy: null };
  assert.equal(routerKeys.isRouterKeyVisibleTo(unstamped, 'pairing-visitor'), false);
  assert.equal(routerKeys.isRouterKeyVisibleTo(unstamped, 'legacy'), false); // B02-H1
});

check('kill switch typo fails closed', () => {
  assert.equal(fp.isFreeTierConfigured({ FREE_TIER_ENABLED: 'offf', ZAI_API_KEY: 'x'.repeat(20) }), false);
  assert.equal(freeAi.isFreeAiConfigured({ FREEAI_API_TOKEN: 't'.repeat(20), FREE_TIER_ENABLED: 'disabled' }), false);
});

check('breaker: 401 preserved after 429, 403 bounded, model errors no park', () => {
  const env = { ZAI_API_KEY: 'z'.repeat(24) };
  const lane = fp.FREE_PROVIDERS.find((p) => p.id === 'zai');
  assert.ok(lane);
  fp.resetFreeProvidersForTests?.();
  fp.noteFreeProviderFailure('zai', { status: 401 }, env);
  fp.noteFreeProviderFailure('zai', { status: 429, retryAfterSeconds: 1 }, env);
  assert.equal(fp.isFreeProviderCircuitOpen(lane, env, Date.now() + 10 * 60_000), true);
  fp.resetFreeProvidersForTests?.();
  fp.noteFreeProviderFailure('zai', { status: 403 }, env);
  assert.equal(fp.isFreeProviderCircuitOpen(lane, env, Date.now() + 31 * 60_000), false);
  fp.resetFreeProvidersForTests?.();
  fp.noteFreeProviderFailure('zai', { status: 404 }, env);
  assert.equal(fp.isFreeProviderCircuitOpen(lane, env), false);
  fp.resetFreeProvidersForTests?.();
});

check('stable free key ids + slug fence', () => {
  const a = fp.freeProviderKeyId('zai', 0, 'glm-4.7-flash');
  const b = fp.freeProviderKeyId('zai', 5, 'glm-4.7-flash');
  assert.equal(a, b);
  assert.equal(fp.isFreeLaneModel(a, 'some-random:free'), false);
});

check('retry-after HTTP date', () => {
  const now = Date.parse('2026-12-14T00:00:00Z');
  assert.equal(fp.parseRetryAfterSeconds(new Date(now + 90_000).toUTCString(), now), 90);
});

check('freeai expiry + base url rejection', () => {
  const after = Date.parse('2026-12-20T00:00:00Z');
  assert.equal(freeAi.freeAiChain('coding', after).includes('muse-ember-1.1'), false);
  assert.equal(freeAi.isFreeAiModel('muse-ember-1.1', after), false);
  assert.equal(freeAi.freeAiBaseUrl({ FREEAI_API_BASE_URL: 'https://user:pass@example.com/v1?x=1' }), freeAi.FREEAI_DEFAULT_BASE_URL);
});

check('pool ids salted, short hint suppressed', () => {
  assert.notEqual(pools.poolKeyIdForValue('value-123456', 'uid-a'), pools.poolKeyIdForValue('value-123456', 'uid-b'));
  assert.equal(pools.safeKeyHint('short'), '…');
  assert.equal(pools.safeKeyHint('123456789'), '1234');
});

check('model allowlist anchored exclusions', () => {
  assert.equal(modelChain.isFreeAllowlistedModel('gemini-3.8-flash'), true);
  assert.equal(modelChain.isFreeAllowlistedModel('some-paid-model'), false);
  assert.equal(modelChain.isFreeAllowlistedModel('veo-3'), false);
});

check('key scrub cleaned + short lane token', () => {
  process.env.ZAI_API_KEY = '"abcd1234"';
  assert.equal(keyScrub.scrubKeyMaterial('echo abcd1234 end').includes('abcd1234'), false);
  process.env.ZAI_API_KEY = 's3cr3t';
  assert.equal(keyScrub.scrubKeyMaterial('echo s3cr3t end').includes('s3cr3t'), false);
  delete process.env.ZAI_API_KEY;
});

check('registry validator clean', () => {
  assert.deepEqual(fp.validateFreeProviderRegistry(), []);
});

console.log(`pass1-f2: ${passed} checks passed`);
