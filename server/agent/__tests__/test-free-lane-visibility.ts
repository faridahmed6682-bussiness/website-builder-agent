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
  const legacy = secrets.getProviderPreset('freellmapi');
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

await check('server pool: persisted active legacy FreeLLMAPI never selectable, env pseudo still works', async () => {
  // No env provider keys / external FreeLLMAPI: the env pseudo-key
  // below is the embedded-router one, conjured only by a real key.
  for (const name of ['GEMINI_API_KEYS', 'GEMINI_API_KEY', 'GROQ_API_KEYS', 'GROQ_API_KEY',
    'OPENROUTER_API_KEYS', 'OPENROUTER_API_KEY', 'FREE_LLM_API_URL', 'FREE_LLM_API_KEY']) {
    delete process.env[name];
  }
  const orch = await import('../apiOrchestrator.ts');
  const server = await import('../../../server.ts');

  // parseKeyConfigs (chat userKeys + secrets sync): posted active
  // legacy rows — including a spoofed env-freellmapi id — parse
  // inactive; a real provider row is untouched.
  const parsed = server.parseOrchestratedChatRequest({
    messages: [],
    userKeys: [
      { id: 'legacy-posted', provider: 'freellmapi', name: 'Old router', apiKey: 'freellmapi-postedvalue', model: 'auto:balanced', isActive: true, baseUrl: 'https://example.com/v1' },
      { id: 'env-freellmapi', provider: 'freellmapi', name: 'Spoof', apiKey: 'freellmapi-spoofvalue', model: 'auto:balanced', isActive: true },
      { id: 'g-posted', provider: 'gemini', name: 'Gemini', apiKey: 'AIza-postedvalue', model: 'gemini-3.5-flash-lite', isActive: true },
    ],
  });
  assert.equal(parsed.userKeys?.find((k) => k.id === 'legacy-posted')?.isActive, false);
  assert.equal(parsed.userKeys?.find((k) => k.id === 'env-freellmapi')?.isActive, false, 'posted env id is a spoof, never the pseudo-key');
  assert.equal(parsed.userKeys?.find((k) => k.id === 'g-posted')?.isActive, true);

  // Secrets-sync verify: a legacy row is accepted disabled WITHOUT
  // a live verify probe, even if handed in still flagged active.
  let verifyCalls = 0;
  const legacyActive = {
    id: 'legacy-persisted', provider: 'freellmapi' as const, name: 'Old router',
    apiKey: 'freellmapi-persistedvalue', model: 'auto:balanced', isActive: true,
    rpmLimit: 15, baseUrl: 'https://example.com/v1',
  };
  const { accepted, rejected } = await server.verifyNewSecretsKeys(
    [{ ...legacyActive }], new Set<string>(),
    async () => { verifyCalls += 1; return { success: true, latencyMs: 1 }; },
  );
  assert.equal(verifyCalls, 0, 'legacy row never live-verified');
  assert.equal(rejected.length, 0);
  assert.equal(accepted[0]?.isActive, false);

  // Persisted active legacy row + a real Gemini row: loadSecrets
  // force-disables the legacy row (and persists that), keeps the
  // real key, and still builds the active env pseudo-key.
  const geminiRow = {
    id: 'g-persisted', provider: 'gemini' as const, name: 'Gemini',
    apiKey: 'AIza-persistedvalue', model: 'gemini-3.5-flash-lite', isActive: true, rpmLimit: 15,
  };
  const secretsFile = path.join(tmpDir, '.secrets.json');
  fs.writeFileSync(secretsFile, JSON.stringify([legacyActive, geminiRow]));
  const loaded = await orch.loadSecrets();
  assert.equal(loaded.find((k) => k.id === 'legacy-persisted')?.isActive, false, 'persisted legacy row force-inactive on load');
  assert.equal(loaded.find((k) => k.id === 'g-persisted')?.isActive, true);
  const envPseudo = loaded.find((k) => k.id === 'env-freellmapi');
  assert.ok(envPseudo, 'env pseudo-key still built when a real key exists');
  assert.equal(envPseudo?.isActive, true);
  assert.equal(envPseudo?.provider, 'freellmapi');
  // env pseudo-key is not a legacy user row: proven by the
  // selection asserts below (it is the only selectable freellmapi).
  const onDisk = JSON.parse(fs.readFileSync(secretsFile, 'utf-8')) as Array<{ id: string; isActive?: boolean }>;
  assert.equal(onDisk.find((k) => k.id === 'legacy-persisted')?.isActive, false, 'deactivation persisted');
  assert.ok(!onDisk.some((k) => k.id === 'env-freellmapi'), 'env pseudo-key never persisted');

  // Selection: even an active-flagged legacy copy is never chosen;
  // the env pseudo-key is the only selectable freellmapi entry.
  assert.equal(orch.selectBestKey([{ ...legacyActive }], 'freellmapi').key, null);
  assert.equal(
    orch.selectBestKey([{ ...legacyActive }, envPseudo], 'freellmapi').key?.id,
    'env-freellmapi',
  );
  assert.equal(
    orch.getKeyPoolStatus([{ ...legacyActive }])[0]?.isActive, false,
    'pool status never reports a legacy row live',
  );

  // Secrets-sync merge/save: posted or kept active legacy rows land
  // inactive; the env pseudo-key survives the merge active.
  const merged = orch.mergeSecretsSave(
    [envPseudo, { ...geminiRow, addedBy: 'own-pairing' }],
    [{ ...legacyActive, id: 'legacy-merged' }],
    'own-pairing',
  );
  assert.ok(merged);
  assert.equal(merged.find((k) => k.id === 'legacy-merged')?.isActive, false);
  assert.equal(merged.find((k) => k.id === 'env-freellmapi')?.isActive, true);
  await orch.saveSecrets([{ ...legacyActive, id: 'legacy-saved' }]);
  const saved = JSON.parse(fs.readFileSync(secretsFile, 'utf-8')) as Array<{ id: string; isActive?: boolean }>;
  assert.equal(saved.find((k) => k.id === 'legacy-saved')?.isActive, false, 'save never persists legacy active');

  // Legacy row alone: no real key, so no env pseudo-key is conjured
  // and nothing in the pool is selectable.
  fs.writeFileSync(secretsFile, JSON.stringify([legacyActive]));
  const alone = await orch.loadSecrets();
  assert.ok(!alone.some((k) => k.id === 'env-freellmapi'), 'legacy row alone must not conjure the pseudo-key');
  assert.equal(alone.find((k) => k.id === 'legacy-persisted')?.isActive, false);
  assert.equal(orch.selectBestKey(alone).key, null);
});

await check('diagnose: one tiny probe per configured lane, categories only, cache + morph/not-configured skipped', async () => {
  fp.resetFreeProvidersForTests();
  const env = { ...ENV, MORPH_API_KEY: 'test-key-morph' };
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const fetchFn = (async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (init?.method !== 'POST') {
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => { setTimeout(r, 20); });
    inFlight -= 1;
    posts.push({ url: u, body: JSON.parse(String(init.body)) as Record<string, unknown> });
    if (u.includes('sambanova')) return new Response('{"error":"bad key test-key-sambanova"}', { status: 401 });
    if (u.includes('agnes')) return new Response('slow down', { status: 429, headers: { 'Retry-After': '120' } });
    const model = (JSON.parse(String(init.body)) as { model: string }).model;
    return new Response(JSON.stringify({
      model, choices: [{ message: { content: 'pong' } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  const report = await fp.diagnoseFreeLanes({ env, fetchFn });
  assert.equal(report.lanes.length, 24);
  assert.equal(report.cached, false);
  const byId = new Map(report.lanes.map((l) => [l.id, l]));
  assert.equal(byId.get('zai')?.status, 'ok');
  assert.equal(byId.get('zai')?.model, 'glm-4.5-flash', 'cheap model probed first');
  assert.ok((byId.get('zai')?.latencyMs ?? -1) >= 0);
  assert.equal(byId.get('sambanova')?.status, 'fail');
  assert.equal(byId.get('sambanova')?.reason, 'auth');
  assert.equal(byId.get('sambanova')?.httpStatus, 401);
  assert.equal(byId.get('agnes')?.status, 'fail');
  assert.equal(byId.get('agnes')?.reason, 'rate-limited');
  assert.equal(byId.get('agnes')?.retryAfterSeconds, 120);
  assert.equal(byId.get('morph')?.status, 'skipped');
  assert.equal(byId.get('morph')?.reason, 'specialist');
  assert.equal(byId.get('requesty')?.status, 'not-configured');
  assert.equal(byId.get('requesty')?.configured, false);
  assert.ok(!posts.some((p) => p.url.includes('morph')), 'morph never probed');
  // Exactly one probe per configured general lane with a model
  // (zai, sambanova, agnes; novita discovery empty = no-models),
  // bounded concurrency, probe max_tokens >= 1024.
  assert.equal(byId.get('novita')?.status, 'fail');
  assert.equal(byId.get('novita')?.reason, 'no-models');
  assert.equal(posts.length, 3, JSON.stringify(posts.map((p) => p.url)));
  assert.ok(maxInFlight <= 3, `concurrency bounded, saw ${String(maxInFlight)}`);
  for (const p of posts) {
    const maxTokens = p.body.max_tokens as number;
    assert.ok(maxTokens === 1024 || maxTokens === 8000, `probe >=1024 (floor wins), got ${String(maxTokens)}`);
    assert.deepEqual(p.body.messages, [{ role: 'user', content: 'ping' }]);
  }
  const json = JSON.stringify(report);
  for (const banned of ['test-key', 'ZAI_API_KEY', 'AGNES_API_KEY', 'MORPH_API_KEY', 'api.z.ai', 'sambanova.ai', 'bad key']) {
    assert.ok(!json.includes(banned), `diagnose must not leak ${banned}`);
  }
  // Cache: second call inside 5 min probes nothing again.
  const cached = await fp.diagnoseFreeLanes({ env, fetchFn });
  assert.equal(cached.cached, true);
  assert.equal(posts.length, 3, 'cached diagnose burns no quota');
  fp.resetFreeProvidersForTests();
});

await check('diagnose: parked lane reported without probe, force probes it', async () => {
  fp.resetFreeProvidersForTests();
  const env = { ...KILL_KEYLESS, ZAI_API_KEY: 'test-key-zai' };
  fp.noteFreeProviderFailure('zai', { status: 429, retryAfterSeconds: 600 }, env);
  let posts = 0;
  const fetchFn = (async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') posts += 1;
    return new Response(JSON.stringify({ model: 'glm-4.5-flash', choices: [{ message: { content: 'pong' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  const parked = await fp.diagnoseFreeLanes({ env, fetchFn });
  const zaiParked = parked.lanes.find((l) => l.id === 'zai');
  assert.equal(zaiParked?.status, 'parked');
  assert.equal(zaiParked?.reason, 'cooldown');
  assert.ok((zaiParked?.retryAfterSeconds ?? 0) > 0);
  assert.equal(posts, 0, 'parked lane not probed by default');
  const forced = await fp.diagnoseFreeLanes({ env, fetchFn, force: true });
  assert.equal(forced.lanes.find((l) => l.id === 'zai')?.status, 'ok');
  assert.equal(posts, 1, 'force probes the parked lane exactly once');
  fp.resetFreeProvidersForTests();
});

await check('diagnose: concurrent force dedupes to one probe set, then force cooldown serves cache', async () => {
  fp.resetFreeProvidersForTests();
  const env = { ...KILL_KEYLESS, ZAI_API_KEY: 'test-key-zai' };
  let posts = 0;
  const fetchFn = (async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      posts += 1;
      await new Promise((r) => { setTimeout(r, 30); });
    }
    return new Response(JSON.stringify({ model: 'glm-4.5-flash', choices: [{ message: { content: 'pong' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  // Force bypasses cache/parked, never the dedupe: two force
  // calls plus a plain call in flight share ONE probe.
  const [a, b, c] = await Promise.all([
    fp.diagnoseFreeLanes({ env, fetchFn, force: true }),
    fp.diagnoseFreeLanes({ env, fetchFn, force: true }),
    fp.diagnoseFreeLanes({ env, fetchFn }),
  ]);
  assert.equal(posts, 1, 'concurrent force/plain join one in-flight run');
  assert.equal(a.checkedAt, b.checkedAt);
  assert.equal(a.checkedAt, c.checkedAt);
  assert.equal(a.lanes.find((l) => l.id === 'zai')?.status, 'ok');
  // Immediate sequential force hits the cooldown, not the lane.
  const cooled = await fp.diagnoseFreeLanes({ env, fetchFn, force: true });
  assert.equal(cooled.cached, true, 'force cooldown serves the complete force report');
  assert.equal(cooled.checkedAt, a.checkedAt);
  assert.equal(posts, 1, 'force cooldown burns no quota');
  fp.resetFreeProvidersForTests();
});

await check('diagnose: force during a plain run serializes and still probes parked lanes', async () => {
  fp.resetFreeProvidersForTests();
  const env = { ...KILL_KEYLESS, ZAI_API_KEY: 'test-key-zai', NOVITA_API_KEY: 'test-key-novita' };
  fp.noteFreeProviderFailure('zai', { status: 429, retryAfterSeconds: 600 }, env);
  const probed: string[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    if (init?.method !== 'POST' && String(url).includes('novita')) {
      return new Response(JSON.stringify({ data: [{
        id: 'vendor/coder', features: ['tools'],
        pricing: { input: { price_per_m_decimal: '0.1' }, output: { price_per_m_decimal: '0.1' } },
      }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (init?.method === 'POST') {
      probed.push(String(url));
      await new Promise((r) => { setTimeout(r, 30); });
    }
    return new Response(JSON.stringify({ model: 'm', choices: [{ message: { content: 'pong' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  const plainPromise = fp.diagnoseFreeLanes({ env, fetchFn });
  const forcePromise = fp.diagnoseFreeLanes({ env, fetchFn, force: true });
  const [plain, forced] = await Promise.all([plainPromise, forcePromise]);
  assert.equal(plain.lanes.find((l) => l.id === 'zai')?.status, 'parked',
    'plain run leaves the parked lane unprobed');
  assert.equal(forced.lanes.find((l) => l.id === 'zai')?.status, 'ok',
    'queued force run probes the parked lane after serializing');
  assert.equal(probed.filter((u) => u.includes('z.ai')).length, 1, 'zai probed once, by force');
  assert.equal(probed.filter((u) => u.includes('novita')).length, 2,
    'novita probed by plain, then again by the serialized force');
  fp.resetFreeProvidersForTests();
});

await check('diagnose: partial force (busy lane) never overwrites the good cache', async () => {
  fp.resetFreeProvidersForTests();
  const env = { ...KILL_KEYLESS, ZAI_API_KEY: 'test-key-zai' };
  let posts = 0;
  const fetchFn = (async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') posts += 1;
    return new Response(JSON.stringify({ model: 'glm-4.5-flash', choices: [{ message: { content: 'pong' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  const good = await fp.diagnoseFreeLanes({ env, fetchFn });
  assert.equal(good.lanes.find((l) => l.id === 'zai')?.status, 'ok');
  assert.equal(posts, 1);
  // Fill the lane's concurrency cap so the force probe skips it.
  assert.equal(fp.acquireFreeLaneSlot('env-free-zai-1'), 'zai'); // zai concurrency cap is 1
  const partial = await fp.diagnoseFreeLanes({ env, fetchFn, force: true });
  fp.releaseFreeLaneSlot('zai');
  assert.equal(partial.lanes.find((l) => l.id === 'zai')?.status, 'skipped');
  assert.equal(partial.lanes.find((l) => l.id === 'zai')?.reason, 'busy');
  assert.equal(posts, 1, 'busy lane not probed');
  const after = await fp.diagnoseFreeLanes({ env, fetchFn });
  assert.equal(after.cached, true, 'good cache survived the partial force');
  assert.equal(after.checkedAt, good.checkedAt);
  assert.equal(after.lanes.find((l) => l.id === 'zai')?.status, 'ok');
  assert.equal(posts, 1);
  fp.resetFreeProvidersForTests();
});

await check('diagnose: changed-state partial never overwrites good cache, plain re-probes after busy frees', async () => {
  fp.resetFreeProvidersForTests();
  const env = { ...KILL_KEYLESS, ZAI_API_KEY: 'test-key-zai', NOVITA_API_KEY: 'test-key-novita' };
  let novita429 = false;
  const posts: string[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    if (init?.method !== 'POST' && String(url).includes('novita')) {
      return new Response(JSON.stringify({ data: [{
        id: 'vendor/coder', features: ['tools'],
        pricing: { input: { price_per_m_decimal: '0.1' }, output: { price_per_m_decimal: '0.1' } },
      }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (init?.method === 'POST') {
      posts.push(String(url));
      if (novita429 && String(url).includes('novita')) {
        return new Response('slow down', { status: 429, headers: { 'Retry-After': '600' } });
      }
    }
    return new Response(JSON.stringify({ model: 'm', choices: [{ message: { content: 'pong' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  const good = await fp.diagnoseFreeLanes({ env, fetchFn });
  assert.equal(good.lanes.find((l) => l.id === 'zai')?.status, 'ok');
  assert.equal(good.lanes.find((l) => l.id === 'novita')?.status, 'ok');
  assert.equal(posts.length, 2);
  // Fill zai's slots, then force: zai skips busy while novita's
  // 429 parks it mid-run, moving the state fingerprint. The
  // partial must not replace the good cache under the new
  // fingerprint (busy is not fingerprinted, so it would serve
  // the busy skip after the slots free).
  assert.equal(fp.acquireFreeLaneSlot('env-free-zai-1'), 'zai'); // zai concurrency cap is 1
  novita429 = true;
  const partial = await fp.diagnoseFreeLanes({ env, fetchFn, force: true });
  fp.releaseFreeLaneSlot('zai');
  assert.equal(partial.lanes.find((l) => l.id === 'zai')?.status, 'skipped');
  assert.equal(partial.lanes.find((l) => l.id === 'zai')?.reason, 'busy');
  assert.equal(partial.lanes.find((l) => l.id === 'novita')?.status, 'fail');
  assert.equal(partial.lanes.find((l) => l.id === 'novita')?.reason, 'rate-limited');
  assert.equal(posts.length, 3, 'only novita probed by the partial force');
  const after = await fp.diagnoseFreeLanes({ env, fetchFn });
  assert.equal(after.cached, false, 'cached partial must not serve after the busy slots free');
  assert.equal(after.lanes.find((l) => l.id === 'zai')?.status, 'ok', 'plain re-probes the freed lane');
  assert.equal(after.lanes.find((l) => l.id === 'novita')?.status, 'parked');
  assert.equal(after.lanes.find((l) => l.id === 'novita')?.reason, 'cooldown');
  assert.equal(posts.length, 4, 'plain re-probes zai only, novita stays parked');
  assert.equal(posts.filter((u) => u.includes('novita')).length, 2);
  fp.resetFreeProvidersForTests();
});

await check('diagnose cache fingerprint: tier toggle and new park both miss the cache', async () => {
  fp.resetFreeProvidersForTests();
  const env = { ...KILL_KEYLESS, ZAI_API_KEY: 'test-key-zai' };
  let posts = 0;
  const fetchFn = (async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') posts += 1;
    return new Response(JSON.stringify({ model: 'glm-4.5-flash', choices: [{ message: { content: 'pong' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  const on = await fp.diagnoseFreeLanes({ env, fetchFn });
  assert.equal(on.tierEnabled, true);
  assert.equal(posts, 1);
  const off = await fp.diagnoseFreeLanes({ env: { ...env, FREE_TIER_ENABLED: 'false' }, fetchFn });
  assert.equal(off.cached, false, 'FREE_TIER_ENABLED is part of the cache fingerprint');
  assert.equal(off.tierEnabled, false);
  assert.equal(posts, 2, 'tier toggle re-probes instead of serving the stale stamp');
  const offCached = await fp.diagnoseFreeLanes({ env: { ...env, FREE_TIER_ENABLED: 'false' }, fetchFn });
  assert.equal(offCached.cached, true);
  assert.equal(posts, 2);
  // A park noted after the cached run (live traffic) also misses.
  fp.noteFreeProviderFailure('zai', { status: 429, retryAfterSeconds: 600 }, env);
  const parked = await fp.diagnoseFreeLanes({ env: { ...env, FREE_TIER_ENABLED: 'false' }, fetchFn });
  assert.equal(parked.cached, false, 'parked-state change is part of the cache fingerprint');
  assert.equal(parked.lanes.find((l) => l.id === 'zai')?.status, 'parked');
  assert.equal(parked.lanes.find((l) => l.id === 'zai')?.reason, 'cooldown');
  assert.equal(posts, 2, 'newly parked lane reported without a probe');
  fp.resetFreeProvidersForTests();
});

await check('diagnose: force success on auth-rejected lane clears the disable, status agrees', async () => {
  fp.resetFreeProvidersForTests();
  const env = { ...KILL_KEYLESS, ZAI_API_KEY: 'test-key-zai' };
  fp.noteFreeProviderFailure('zai', { status: 401 }, env);
  const before = fp.freeProviderLaneStatus(env).find((l) => l.id === 'zai');
  assert.equal(before?.parked, true, 'auth-rejected lane parked before diagnose');
  assert.equal(before?.available, false);
  let posts = 0;
  const okFetch = (async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') posts += 1;
    return new Response(JSON.stringify({ model: 'glm-4.5-flash', choices: [{ message: { content: 'pong' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  const plain = await fp.diagnoseFreeLanes({ env, fetchFn: okFetch });
  assert.equal(plain.lanes.find((l) => l.id === 'zai')?.status, 'parked');
  assert.equal(plain.lanes.find((l) => l.id === 'zai')?.reason, 'auth-rejected');
  assert.equal(posts, 0, 'plain diagnose never probes an auth-rejected lane');
  const forced = await fp.diagnoseFreeLanes({ env, fetchFn: okFetch, force: true });
  const zai = forced.lanes.find((l) => l.id === 'zai');
  assert.equal(zai?.status, 'ok', 'same key now answering reads ok');
  assert.equal(zai?.parked, false);
  assert.equal(zai?.available, true);
  assert.equal(posts, 1);
  const after = fp.freeProviderLaneStatus(env).find((l) => l.id === 'zai');
  assert.equal(after?.parked, false, 'auth-disable cleared by the successful force probe');
  assert.equal(after?.available, true, 'lane status agrees with the ok verdict');
  // A force probe that fails auth again keeps the park, reported parked.
  fp.resetFreeProvidersForTests();
  fp.noteFreeProviderFailure('zai', { status: 401 }, env);
  const deniedFetch = (async () => new Response('{"error":"bad key"}', { status: 401 })) as typeof fetch;
  const denied = await fp.diagnoseFreeLanes({ env, fetchFn: deniedFetch, force: true });
  const deniedZai = denied.lanes.find((l) => l.id === 'zai');
  assert.equal(deniedZai?.status, 'fail');
  assert.equal(deniedZai?.reason, 'auth');
  assert.equal(deniedZai?.parked, true, 'failed auth probe reports the lane still parked');
  assert.equal(deniedZai?.available, false);
  assert.equal(fp.freeProviderLaneStatus(env).find((l) => l.id === 'zai')?.parked, true);
  fp.resetFreeProvidersForTests();
});

await check('diagnose: no-models fail notes the breaker so status agrees', async () => {
  fp.resetFreeProvidersForTests();
  const env = { ...KILL_KEYLESS, REQUESTY_API_KEY: 'test-key-requesty' };
  let posts = 0;
  const fetchFn = (async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') posts += 1;
    return new Response(JSON.stringify({ data: [] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  const report = await fp.diagnoseFreeLanes({ env, fetchFn });
  const lane = report.lanes.find((l) => l.id === 'requesty');
  assert.equal(lane?.status, 'fail');
  assert.equal(lane?.reason, 'no-models');
  assert.equal(lane?.available, false);
  assert.equal(lane?.parked, true, 'no-models parks the lane briefly');
  assert.equal(posts, 0, 'no chat probe without a model');
  const status = fp.freeProviderLaneStatus(env).find((l) => l.id === 'requesty');
  assert.equal(status?.parked, true, 'lane status agrees with the no-models verdict');
  assert.equal(status?.available, false);
  fp.resetFreeProvidersForTests();
});

await check('diagnose: park noted by traffic during a run is not frozen into the cache', async () => {
  fp.resetFreeProvidersForTests();
  const env = { ...KILL_KEYLESS, ZAI_API_KEY: 'test-key-zai', NOVITA_API_KEY: 'test-key-novita' };
  let posts = 0;
  const fetchFn = (async (url: string, init?: RequestInit) => {
    if (init?.method !== 'POST' && String(url).includes('novita')) {
      return new Response(JSON.stringify({ data: [{
        id: 'vendor/coder', features: ['tools'],
        pricing: { input: { price_per_m_decimal: '0.1' }, output: { price_per_m_decimal: '0.1' } },
      }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (init?.method === 'POST') {
      posts += 1;
      // Zai answers at once; novita holds the run open while
      // live traffic parks zai behind the diagnose's back.
      if (String(url).includes('novita')) {
        await new Promise((r) => { setTimeout(r, 30); });
        fp.noteFreeProviderFailure('zai', { status: 429, retryAfterSeconds: 600 }, env);
      }
    }
    return new Response(JSON.stringify({ model: 'm', choices: [{ message: { content: 'pong' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  const first = await fp.diagnoseFreeLanes({ env, fetchFn });
  assert.equal(first.lanes.find((l) => l.id === 'zai')?.status, 'ok');
  const second = await fp.diagnoseFreeLanes({ env, fetchFn });
  assert.equal(second.cached, false, 'stale ok verdict must not serve from cache');
  assert.equal(second.lanes.find((l) => l.id === 'zai')?.status, 'parked');
  assert.equal(second.lanes.find((l) => l.id === 'zai')?.reason, 'cooldown');
  assert.equal(posts, 3, 'second run re-probes only the unparked lane');
  fp.resetFreeProvidersForTests();
});

await check('diagnose: probe exhausting pacing is not cached as ok/available', async () => {
  fp.resetFreeProvidersForTests();
  const env = { ...KILL_KEYLESS, AGNES_API_KEY: 'test-key-agnes' };
  // Agnes rpm is 10: seed 9 attempts so the diagnose probe
  // itself is the attempt that exhausts pacing.
  for (let i = 0; i < 9; i += 1) fp.noteFreeProviderAttempt('agnes');
  let posts = 0;
  const fetchFn = (async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') posts += 1;
    return new Response(JSON.stringify({ model: 'm', choices: [{ message: { content: 'pong' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  const first = await fp.diagnoseFreeLanes({ env, fetchFn });
  const agnes = first.lanes.find((l) => l.id === 'agnes');
  assert.equal(agnes?.status, 'ok');
  assert.equal(agnes?.available, true);
  assert.equal(posts, 1);
  const status = fp.freeProviderLaneStatus(env).find((l) => l.id === 'agnes');
  assert.equal(status?.parked, true, 'probe attempt exhausted pacing');
  assert.equal(status?.available, false);
  // The ok verdict disagrees with the post-run pacing state, so
  // it must not be cached under the pacing fingerprint: the
  // next call re-checks and reports the pacing park instead of
  // serving stale ok/available (and pacing is never probed).
  const second = await fp.diagnoseFreeLanes({ env, fetchFn });
  assert.equal(second.cached, false, 'stale ok verdict must not serve from cache');
  const secondAgnes = second.lanes.find((l) => l.id === 'agnes');
  assert.equal(secondAgnes?.status, 'parked');
  assert.equal(secondAgnes?.reason, 'pacing');
  assert.equal(secondAgnes?.parked, true);
  assert.equal(secondAgnes?.available, false);
  assert.equal(posts, 1, 'pacing-parked lane not re-probed');
  fp.resetFreeProvidersForTests();
});

await check('diagnose client + route wiring: strict parse, privileged route, owner button (source pins)', async () => {
  const strictFetch = (async () => new Response(JSON.stringify({
    success: true, cached: true, checkedAt: 123, tierEnabled: true,
    lanes: [
      { id: 'zai', label: 'Z.ai GLM', configured: true, available: true, parked: false, status: 'ok', latencyMs: 42, model: 'glm-4.5-flash', apiKey: 'should-drop', baseUrl: 'https://drop.example' },
      { id: 'agnes', label: 'Agnes AI', configured: true, available: false, parked: false, status: 'fail', reason: 'rate-limited', httpStatus: 429 },
      { label: 'visitor row', trainOnPrompts: true },
      { id: 'bogus', label: 'Bogus', configured: true, status: 'weird' },
    ],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
  const parsed = await client.diagnoseFreeLanes(strictFetch);
  assert.equal(parsed?.lanes.length, 2);
  assert.equal(parsed?.lanes[0]?.latencyMs, 42);
  assert.ok(!JSON.stringify(parsed).includes('should-drop'));
  assert.ok(!JSON.stringify(parsed).includes('drop.example'));
  const emptyFetch = (async () => new Response(JSON.stringify({ lanes: [] }),
    { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
  await assert.rejects(() => client.diagnoseFreeLanes(emptyFetch), /unreadable/);
  // Client fetch: POST + Bearer + force body, refusal message plain.
  let seenUrl = '';
  let seenInit: RequestInit | undefined;
  const okFetch = (async (url: string, init?: RequestInit) => {
    seenUrl = String(url);
    seenInit = init;
    return new Response(JSON.stringify({
      success: true, cached: false, checkedAt: 1, tierEnabled: true,
      lanes: [{ id: 'zai', label: 'Z.ai GLM', configured: true, available: true, parked: false, status: 'ok' }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  const report = await client.diagnoseFreeLanes(okFetch, 'id-token', true);
  assert.equal(report.lanes[0]?.status, 'ok');
  assert.equal(seenUrl, '/api/free/lanes/diagnose');
  assert.equal(seenInit?.method, 'POST');
  assert.equal((seenInit?.headers as Record<string, string>).Authorization, 'Bearer id-token');
  assert.deepEqual(JSON.parse(String(seenInit?.body)), { force: true });
  const deniedFetch = (async () => new Response(
    JSON.stringify({ success: false, error: 'Provider testing belongs to the owner.' }), { status: 403 },
  )) as typeof fetch;
  await assert.rejects(() => client.diagnoseFreeLanes(deniedFetch), /belongs to the owner/);
  const server = read('server.ts');
  const routeAt = server.indexOf("app.post('/api/free/lanes/diagnose'");
  assert.ok(routeAt > 0, 'diagnose route exists');
  // Slice ONLY the diagnose handler (to its closing `}));`), not
  // everything up to some later route: handlers inserted after it
  // (e.g. the WhatsApp guard, which legitimately resolves pairing
  // identity via getGoogleIdentity for its own owner/account gate)
  // must not be captured by this pin. Diagnose itself grants
  // privilege only via the recorded-owner pairing or a verified
  // admin Bearer — never a pairing-slot identity fallback — and
  // returns only the key-free diagnose report.
  const routeEnd = server.indexOf('}));', routeAt);
  assert.ok(routeEnd > routeAt, 'diagnose route handler closes');
  const route = server.slice(routeAt, routeEnd);
  assert.match(route, /Cache-Control', 'no-store'/);
  assert.match(route, /dualThrottleCheck\(freeLaneDiagnoseThrottle, 6, 60_000, req\)/);
  assert.match(route, /let privileged = isOwnerRequest\(req\)/);
  assert.match(route, /verifyFirebaseIdToken/);
  assert.match(route, /roleForEmail\(profile\.email, profile\.email_verified\) === 'admin'/);
  assert.ok(!route.includes('getGoogleIdentity'), 'no pairing-slot identity fallback in diagnose handler');
  for (const banned of ['apiKey', 'envKeyName', 'baseUrl', 'process.env']) {
    assert.ok(!route.includes(banned), `diagnose route must not leak ${banned}`);
  }
  assert.match(route, /diagnoseFreeLanes\(\{ force: bodyRecord\(req\)\.force === true \}\)/);
  const dash = read('src/components/Dashboard.tsx');
  assert.match(dash, /googleAuth\?\.user\?\.role === 'admin'/);
  assert.match(dash, /Test all providers/);
  assert.match(dash, /runLaneDiagnose\(true\)/);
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
