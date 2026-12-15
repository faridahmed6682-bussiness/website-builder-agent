// 18-provider lane visibility + preferred-lane pin (2026-12-15):
// owner/admin full lane status, Dashboard lane list data, explicit
// pin steering (clean first; owner caution pin first with consent;
// visitor caution pin fenced), FreeLLMAPI localhost preset removal,
// FreeAI nemotron/flint expiry alignment.
//
// Run: npx tsx server/agent/__tests__/test-free-lane-visibility.ts
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-lane-vis-'));
fs.mkdirSync(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

const fp = await import('../freeProviders.ts');
const freeAi = await import('../freeAi.ts');
const caps = await import('../freeTierCaps.ts');
const client = await import('../../../src/lib/freeTier.ts');
const secrets = await import('../../../src/lib/secretsManager.ts');

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel: string): string => fs.readFileSync(path.join(REPO, rel), 'utf-8');

const KILL_KEYLESS = {
  FREE_PROVIDER_KILO_ENABLED: 'false',
  FREE_PROVIDER_UNCLOSEAI_ENABLED: 'false',
  FREE_PROVIDER_POLLINATIONS_ENABLED: 'false',
  FREE_PROVIDER_AIHORDE_ENABLED: 'false',
};
const ENV = {
  ...KILL_KEYLESS,
  ZAI_API_KEY: 'zai-test-key-1234567890',
  SAMBANOVA_API_KEY: 'samba-test-key-1234567890',
  AGNES_API_KEY: 'agnes-test-key-1234567890',
  MORPH_API_KEY: 'morph-test-key-1234567890',
  NOVITA_API_KEY: 'novita-test-key-1234567890',
};

await check('lane status: all 24 lanes, full fields, no env names/keys', () => {
  fp.resetFreeProvidersForTests();
  const lanes = fp.freeProviderLaneStatus(ENV);
  assert.equal(lanes.length, 24);
  const byId = new Map(lanes.map((l) => [l.id, l]));
  assert.equal(byId.get('zai')?.configured, true);
  assert.equal(byId.get('zai')?.available, true);
  assert.equal(byId.get('zai')?.chatOnly, false);
  assert.ok((byId.get('zai')?.modelCount ?? 0) >= 2);
  assert.equal(byId.get('agnes')?.trainOnPrompts, true);
  assert.equal(byId.get('agnes')?.caution, true);
  assert.equal(byId.get('requesty')?.configured, false);
  assert.equal(byId.get('pollinations')?.chatOnly, true);
  const morph = byId.get('morph');
  assert.equal(morph?.specialist, true);
  assert.equal(morph?.available, false, 'morph never general-available');
  assert.match(morph?.note ?? '', /Specialist only/);
  assert.match(byId.get('novita')?.note ?? '', /Starter credit/);
  const json = JSON.stringify(lanes);
  for (const banned of ['ZAI_API_KEY', 'AGNES_API_KEY', 'MORPH_API_KEY', 'test-key', 'envKeyName', 'baseUrl']) {
    assert.ok(!json.includes(banned), `status must not leak ${banned}`);
  }
});

await check('lane status: breaker park is reported', () => {
  fp.resetFreeProvidersForTests();
  fp.noteFreeProviderFailure('zai', { status: 429, retryAfterSeconds: 600 }, ENV);
  const zai = fp.freeProviderLaneStatus(ENV).find((l) => l.id === 'zai');
  assert.equal(zai?.parked, true);
  assert.equal(zai?.available, false);
  fp.resetFreeProvidersForTests();
});

await check('status route: privileged full list, visitor train labels only (source pin)', () => {
  const server = read('server.ts');
  assert.match(server, /const privileged = isOwnerRequest\(req\) \|\| isAdmin;/);
  assert.match(server, /freeTierLanes: privileged\s*\? freeProviderLaneStatus\(\)/);
  assert.match(server, /\.map\(\(lane\) => \(\{ label: lane\.label, trainOnPrompts: true \}\)\)/);
});

await check('client parse: visitor label rows never become lanes; privileged rows parse + group', () => {
  const visitor = client.parseFreeTierStatus({
    freeTierAvailable: true,
    freeTierLanes: [{ label: 'Kilo Gateway', trainOnPrompts: true }],
  });
  assert.equal(visitor?.lanes, undefined);
  assert.deepEqual(visitor?.trainingLanes, ['Kilo Gateway']);
  const lanes = fp.freeProviderLaneStatus(ENV);
  const priv = client.parseFreeTierStatus({ freeTierAvailable: true, freeTierLanes: lanes });
  assert.equal(priv?.lanes?.length, 24);
  const grouped = client.groupFreeLanes(priv?.lanes ?? []);
  assert.equal(grouped.configuredCount, lanes.filter((l) => l.configured).length);
  assert.ok(grouped.coding.some((l) => l.id === 'zai'));
  assert.ok(grouped.chatOnly.some((l) => l.id === 'morph'));
  assert.equal(grouped.coding.length + grouped.chatOnly.length, 24);
});

await check('preferred lane storage: per-uid, morph/junk rejected, Auto clears', () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  (globalThis as { localStorage?: unknown }).localStorage = storage;
  assert.equal(client.setPreferredFreeLane('uid-1', 'agnes'), true);
  assert.equal(client.getPreferredFreeLane('uid-1'), 'agnes');
  assert.equal(client.getPreferredFreeLane('uid-2'), null);
  store.set('nexus_preferred_free_lane:uid-1', 'morph');
  assert.equal(client.getPreferredFreeLane('uid-1'), null);
  assert.equal(client.setPreferredFreeLane('uid-1', null), true);
  assert.equal(client.getPreferredFreeLane('uid-1'), null);
});

await check('steering order: clean pin first, visitor caution fenced, owner consent first', () => {
  fp.resetFreeProvidersForTests();
  const order = (model: string | undefined, opts?: { privileged?: boolean }) =>
    fp.freeChatCompletionLaneOrder(model, ENV, Date.now(), opts).map((p) => p.id);
  assert.deepEqual(order('free:auto'), ['zai', 'sambanova', 'novita', 'agnes']);
  assert.deepEqual(order('free:sambanova'), ['sambanova', 'zai', 'novita', 'agnes']);
  assert.deepEqual(order('free:agnes'), ['zai', 'sambanova', 'novita', 'agnes'], 'visitor caution pin fenced');
  assert.deepEqual(order('free:auto', { privileged: true }), ['zai', 'sambanova', 'novita'], 'privileged auto clean-only');
  assert.deepEqual(
    order('free:agnes', { privileged: true }),
    ['agnes', 'zai', 'sambanova', 'novita'],
    'explicit owner pin serves caution lane first, clean fallback',
  );
  assert.equal(fp.normalizePreferredFreeLaneId('morph'), null);
  assert.equal(fp.normalizePreferredFreeLaneId('nope'), null);
  assert.equal(fp.normalizePreferredFreeLaneId('agnes'), 'agnes');
});

await check('coding pool: preferred lane entries lead only with consent for caution', async () => {
  fp.resetFreeProvidersForTests();
  const fetchFn = (async () => new Response(
    JSON.stringify({ data: [] }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  )) as typeof fetch;
  const consent = await fp.buildFreeProviderKeyConfigs({
    env: ENV, fetchFn, preferredLaneId: 'agnes', explicitConsent: true,
  });
  assert.match(consent[0]?.name ?? '', /^Agnes AI/);
  fp.resetFreeProvidersForTests();
  const visitor = await fp.buildFreeProviderKeyConfigs({
    env: ENV, fetchFn, preferredLaneId: 'agnes', explicitConsent: false,
  });
  assert.match(visitor[0]?.name ?? '', /^Z\.ai/);
});

await check('casual walker: pinned lane actually serves first', async () => {
  const seen: string[] = [];
  const fetchFn = (async (url: string) => {
    seen.push(String(url));
    return new Response(JSON.stringify({
      choices: [{ message: { content: 'hello' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  fp.resetFreeProvidersForTests();
  const pinned = await fp.freeProviderChatOnce({
    user: 'hi', env: ENV, fetchFn, preferredLaneId: 'agnes', explicitConsent: true,
  });
  assert.equal(pinned.providerId, 'agnes');
  assert.ok(seen[0]?.includes('agnes'), seen[0]);
  seen.length = 0;
  fp.resetFreeProvidersForTests();
  const fenced = await fp.freeProviderChatOnce({
    user: 'hi', env: ENV, fetchFn, preferredLaneId: 'agnes', explicitConsent: false,
  });
  assert.equal(fenced.providerId, 'zai', 'visitor caution pin never jumps clean lanes');
});

await check('eligibility: owner/admin free only with toggle + explicit pin', () => {
  const base = {
    configured: true,
    pairingId: 'pairing-1',
    ownerKey: 'pairing-1',
    isOwner: true,
    isAdmin: false,
    hasConfiguredKeys: true,
    hasUsableOwnKeys: true,
    poolReadFailed: false,
    isJob: false,
  };
  assert.equal(freeAi.evaluateFreeTierEligibility(base).eligible, false);
  assert.equal(freeAi.evaluateFreeTierEligibility({ ...base, useFreeLanesOptIn: true }).eligible, false);
  assert.equal(freeAi.evaluateFreeTierEligibility({ ...base, explicitFreeLanePin: true }).eligible, false);
  assert.equal(
    freeAi.evaluateFreeTierEligibility({ ...base, useFreeLanesOptIn: true, explicitFreeLanePin: true }).eligible,
    true,
  );
  assert.equal(
    freeAi.evaluateFreeTierEligibility({
      ...base, isOwner: false, isAdmin: true, useFreeLanesOptIn: true, explicitFreeLanePin: true,
    }).eligible,
    true,
  );
  assert.equal(
    freeAi.evaluateFreeTierEligibility({
      ...base, useFreeLanesOptIn: true, explicitFreeLanePin: true, isJob: true,
    }).eligible,
    false,
    'jobs never free, pin or not',
  );
  assert.equal(caps.shouldApplyFreeTierCaps({
    enabled: true, isOwner: true, isAdmin: false, hasOwnKeys: true,
    useFreeLanesOptIn: true, explicitFreeLanePin: true,
  }), true);
  assert.equal(caps.shouldApplyFreeTierCaps({
    enabled: true, isOwner: true, isAdmin: false, hasOwnKeys: true, useFreeLanesOptIn: true,
  }), false);
});

await check('FreeAI expiry: nemotron/flint aligned registry + chain, fail closed', () => {
  for (const id of ['nemotron-3.5-lightning-free', 'flint-v1.1']) {
    assert.equal(freeAi.FREEAI_MODEL_EXPIRY[id], '2027-01-13');
    const lane = fp.freeProviderById('freeai');
    const rows = (lane?.models ?? []).filter((m) => m.id === id);
    assert.ok(rows.length > 0 && rows.every((m) => m.expiresAt === '2027-01-13'), id);
    const after = Date.UTC(2027, 0, 14, 0, 0, 1);
    assert.equal(freeAi.isFreeAiModel(id, after), false);
    assert.equal(fp.isExpiredPromoModel(id, after), true);
    assert.equal(fp.isFreeModelExpired({ id, task: 'coding', toolCalling: 'native', expiresAt: '2027-01-13' }, after), true);
    assert.equal(freeAi.freeAiChain('coding', after).includes(id), false);
  }
});

await check('FreeLLMAPI preset: absent from add list, legacy row preserved + disabled', () => {
  assert.ok(!secrets.PROVIDER_CATALOG.some((p) => p.id === 'freellmapi'));
  assert.ok(!JSON.stringify(secrets.PROVIDER_CATALOG).includes('localhost:3001'));
  const legacy = secrets.LEGACY_PROVIDER_PRESETS.find((p) => p.id === 'freellmapi');
  assert.ok(legacy);
  assert.equal(legacy?.defaultBaseUrl, undefined);
  assert.equal(secrets.getProviderPreset('freellmapi').id, 'freellmapi');
  const store = new Map<string, string>([[
    'nexus_api_keys_pool',
    JSON.stringify([{
      id: 'k1', apiKey: 'freellmapi-testvalue', provider: 'freellmapi',
      name: 'Old router', model: 'auto:balanced', isActive: true,
      baseUrl: 'http://localhost:3001/v1',
    }]),
  ]]);
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  };
  const rows = secrets.getLocalKeys();
  assert.equal(rows.length, 1, 'existing row preserved');
  assert.equal(rows[0]?.isActive, false, 'legacy row never rides a turn');
  const modal = read('src/components/SecretsModal.tsx');
  assert.match(modal, /isLegacyFreeLlm/);
  assert.match(modal, /নিরাপদে Delete করা যাবে/);
  assert.ok(!read('server/agent/apiOrchestrator.ts').includes('localhost:3001'));
});

await check('wiring: Dashboard lane section + per-turn pin field (source pins)', () => {
  const dash = read('src/components/Dashboard.tsx');
  assert.match(dash, /groupFreeLanes\(freeLanes\)/);
  assert.match(dash, /configuredCount\}\/\{freeLanes\.length\} configured/);
  assert.match(dash, /pickFreeLane/);
  assert.match(read('src/lib/gemini.ts'), /preferredFreeLane: attemptIdToken \? getPreferredFreeLane/);
  assert.match(read('server.ts'), /preferredFreeLane: typeof body\.preferredFreeLane/);
  const orch = read('server/agent/apiOrchestrator.ts');
  assert.match(orch, /preferredLaneId: preferredFreeLane,\s*\n\s*explicitConsent: freeLanePinConsent/);
  assert.match(orch, /selectBestKey\(activePool, effectivePreferredProvider, excludedKeyIds, reqStickyKeyId \?\? getLastSuccessfulKeyId\(turnGoogleSub \?\? turnOwnerKey\), preferredFreeLane, freeLanePinConsent\)/);
});

console.log(`\n${passed} checks passed`);
