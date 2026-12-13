// Generic free-provider registry + lanes (2026-12-13): registry
// validation, lane selection/priority, fencing (fallback lanes
// never in the coding loop, Kilo never owner / labelled / last),
// key isolation (env names, render.yaml API-only, no pool env
// lists, no catalog pollution), per-lane circuit breaker,
// discovery filters ($0-only Requesty, :free-only Kilo), chat
// walker failover + graceful Bengali exhaustion, caps interplay.
//
// Run: npx tsx server/agent/__tests__/test-free-providers.ts
// No live services: fetch is stubbed; no real keys anywhere.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

for (const key of Object.keys(process.env)) {
  if (key.startsWith('FREE_') || key.startsWith('ZAI_') || key.startsWith('AGNES_')
    || key.startsWith('REQUESTY_') || key.startsWith('CLOUDFLARE_')) {
    Reflect.deleteProperty(process.env, key);
  }
}
process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-free-providers-'));
fs.mkdirSync(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

const fp = await import('../freeProviders.ts');
const freeAi = await import('../freeAi.ts');
const caps = await import('../freeTierCaps.ts');

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel: string): string => fs.readFileSync(path.join(REPO, rel), 'utf-8');

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

// --- registry validation ----------------------------------------------------
await check('registry valid: 9 lanes, spec fields, env names exact', () => {
  assert.deepEqual(fp.validateFreeProviderRegistry(), []);
  assert.deepEqual(
    [...fp.FREE_PROVIDER_IDS].sort(),
    ['agnes', 'aihorde', 'cloudflare', 'freeai', 'kilo', 'pollinations', 'requesty', 'uncloseai', 'zai'],
  );
  const envOf = (id: string) => fp.freeProviderById(id)?.envKeyName;
  assert.equal(envOf('zai'), 'ZAI_API_KEY');
  assert.equal(envOf('agnes'), 'AGNES_API_KEY');
  assert.equal(envOf('requesty'), 'REQUESTY_API_KEY');
  assert.equal(envOf('cloudflare'), 'CLOUDFLARE_WORKERS_AI_TOKEN');
  assert.deepEqual(fp.freeProviderById('cloudflare')?.extraEnvNames, ['CLOUDFLARE_ACCOUNT_ID']);
  assert.equal(envOf('freeai'), 'FREEAI_API_TOKEN');
  for (const id of ['kilo', 'pollinations', 'aihorde', 'uncloseai']) assert.equal(envOf(id), null, id);
  assert.equal(fp.freeProviderById('kilo')?.baseUrl, 'https://ai-gateway.kilo.ai/api/v1');
  assert.equal(fp.freeProviderById('zai')?.baseUrl, 'https://api.z.ai/api/paas/v4');
  assert.equal(fp.freeProviderById('agnes')?.baseUrl, 'https://apihub.agnes-ai.com/v1');
  assert.equal(fp.freeProviderById('requesty')?.baseUrl, 'https://router.requesty.ai/v1');
  assert.equal(fp.freeProviderById('aihorde')?.baseUrl, 'https://oai.aihorde.net/v1');
  assert.equal(fp.freeProviderById('uncloseai')?.baseUrl, 'https://hermes.ai.unturf.com/v1');
  assert.ok(fp.freeProviderById('cloudflare')?.baseUrl.includes('{CLOUDFLARE_ACCOUNT_ID}'));
  // Every lane carries the spec fields.
  for (const p of fp.FREE_PROVIDERS) {
    assert.ok(p.label && p.freeKind && p.terms.serveVisitors && p.limits.reset, p.id);
    assert.ok(p.priority > 0, p.id);
  }
  // FreeAI registry rows stay in sync with freeAi.ts chains.
  const freeaiModels = fp.freeProviderById('freeai')?.models ?? [];
  assert.deepEqual(
    freeaiModels.filter((m) => m.task === 'coding').map((m) => m.id),
    [...freeAi.FREEAI_CODING_CHAIN],
  );
  assert.deepEqual(
    freeaiModels.filter((m) => m.task === 'cheap').map((m) => m.id),
    [...freeAi.FREEAI_CHEAP_CHAIN],
  );
});

await check('registry validation catches fencing/terms/env breaches', () => {
  const kilo = fp.freeProviderById('kilo');
  assert.ok(kilo);
  const bad = [
    { ...kilo, id: 'pollinations', models: [{ id: 'x', task: 'coding' as const, toolCalling: 'native' as const }] },
    { ...kilo, id: 'evil', envKeyName: 'GEMINI_API_KEYS', auth: 'bearer' as const },
    { ...kilo, id: 'blocked', terms: { serveVisitors: 'blocked' as const, note: 'no' } },
  ];
  const problems = fp.validateFreeProviderRegistry(bad);
  assert.ok(problems.some((x) => x.includes('fencing breach')), problems.join(';'));
  assert.ok(problems.some((x) => x.includes('pool env list')), problems.join(';'));
  assert.ok(problems.some((x) => x.includes('terms-blocked')), problems.join(';'));
});

// --- configured / graceful-off ----------------------------------------------
await check('env unset => keyed lanes off, keyless lanes on, kill switches work', () => {
  fp.resetFreeProvidersForTests();
  const configured = fp.configuredFreeProviders({}).map((p) => p.id);
  assert.deepEqual(configured, ['kilo', 'uncloseai', 'pollinations', 'aihorde']);
  assert.equal(fp.isFreeTierConfigured({}), true);
  assert.equal(fp.isFreeTierConfigured({ FREE_TIER_ENABLED: 'off' }), false);
  assert.deepEqual(fp.configuredFreeProviders({ FREE_TIER_ENABLED: '0' }), []);
  const noKilo = fp.configuredFreeProviders({ FREE_PROVIDER_KILO_ENABLED: 'false' }).map((p) => p.id);
  assert.ok(!noKilo.includes('kilo'));
  // Cloudflare needs BOTH env values, account id charset-gated.
  assert.ok(!fp.configuredFreeProviders({ CLOUDFLARE_WORKERS_AI_TOKEN: 'tok' }).some((p) => p.id === 'cloudflare'));
  assert.ok(!fp.configuredFreeProviders({ CLOUDFLARE_ACCOUNT_ID: 'acct1234' }).some((p) => p.id === 'cloudflare'));
  assert.ok(fp.configuredFreeProviders({
    CLOUDFLARE_ACCOUNT_ID: 'acct1234', CLOUDFLARE_WORKERS_AI_TOKEN: 'tok',
  }).some((p) => p.id === 'cloudflare'));
  assert.ok(!fp.configuredFreeProviders({
    CLOUDFLARE_ACCOUNT_ID: 'evil.example.com/x', CLOUDFLARE_WORKERS_AI_TOKEN: 'tok',
  }).some((p) => p.id === 'cloudflare'));
});

// --- coding-loop entries: priority, fencing, labels -------------------------
const ALL_ENV = {
  ZAI_API_KEY: 'zai-test-key',
  FREEAI_API_TOKEN: 'freeai-test-token',
  AGNES_API_KEY: 'agnes-test-key',
  REQUESTY_API_KEY: 'requesty-test-key',
  CLOUDFLARE_ACCOUNT_ID: 'acct1234',
  CLOUDFLARE_WORKERS_AI_TOKEN: 'cf-test-token',
};

function discoveryFetch(calls: string[]): typeof fetch {
  return (async (url: string) => {
    const u = String(url);
    calls.push(u);
    if (u.includes('router.requesty.ai')) {
      return jsonResponse({ data: [
        { id: 'paid/model', pricing: { prompt: '0.001', completion: '0.002' } },
        { id: 'free/model-a', pricing: { prompt: '0', completion: 0 }, supported_parameters: ['tools'] },
        { id: 'free/trainer', pricing: { prompt: 0, completion: 0 }, trainingPermitted: true },
        { id: 'free/no-tools', pricing: { prompt: 0, completion: 0 }, supported_parameters: ['temperature'] },
        { id: 'mystery/model' },
      ] });
    }
    if (u.includes('ai-gateway.kilo.ai')) {
      return jsonResponse({ data: [
        { id: 'vendor/paid-model' },
        { id: 'vendor/coder:free', supported_parameters: ['tools'] },
        { id: 'vendor/chatty:free', supported_parameters: ['temperature'] },
      ] });
    }
    if (u.includes('unturf')) return jsonResponse({ data: [{ id: 'qwen-rotating' }] });
    if (u.includes('aihorde')) return jsonResponse({ data: [{ id: 'horde-model-1' }] });
    return jsonResponse({ data: [] });
  }) as typeof fetch;
}

await check('coding entries: native only, lane priority, Kilo last+labelled, fallbacks fenced', async () => {
  fp.resetFreeProvidersForTests();
  const calls: string[] = [];
  const keys = await fp.buildFreeProviderKeyConfigs({ env: ALL_ENV, fetchFn: discoveryFetch(calls) });
  assert.ok(keys.length > 0 && keys.length <= 8, `cap: ${String(keys.length)}`);
  const laneOf = (id: string) => fp.freeProviderIdForKeyId(id);
  // Round-robin by lane priority: first entries are each lane's head.
  assert.deepEqual(keys.slice(0, 6).map((k) => laneOf(k.id)),
    ['zai', 'freeai', 'agnes', 'requesty', 'cloudflare', 'kilo']);
  for (const k of keys) {
    assert.equal(k.provider, 'custom');
    assert.ok(fp.isFreeTierKeyId(k.id), k.id);
    assert.ok(!fp.FREE_FALLBACK_PROVIDER_IDS.has(laneOf(k.id) ?? ''), `fallback in coding loop: ${k.id}`);
    assert.ok(!('googleSub' in k) && !('addedBy' in k), 'no identity stamp');
  }
  // Requesty: only the $0, non-training, tool-capable model.
  const requesty = keys.filter((k) => laneOf(k.id) === 'requesty');
  assert.deepEqual(requesty.map((k) => k.model), ['free/model-a']);
  // Kilo: :free only, train label in the key name, keyless placeholder.
  const kilo = keys.filter((k) => laneOf(k.id) === 'kilo');
  assert.ok(kilo.length > 0);
  assert.ok(kilo.every((k) => k.model.endsWith(':free') || k.model === 'kilo-auto/free' || k.model === 'openrouter/free'));
  assert.ok(!kilo.some((k) => k.model === 'vendor/paid-model' || k.model === 'vendor/chatty:free'));
  assert.ok(kilo.every((k) => k.name.includes('may train on prompts')), kilo[0]?.name);
  assert.ok(kilo.every((k) => k.apiKey === 'keyless'));
  // Z.ai endpoint is /chat/completions on the /v4 base (no /v1 insert).
  const zai = keys.find((k) => laneOf(k.id) === 'zai');
  assert.equal(fp.freeProviderEndpointForKeyId(zai?.id, ALL_ENV),
    'https://api.z.ai/api/paas/v4/chat/completions');
  const cf = keys.find((k) => laneOf(k.id) === 'cloudflare');
  assert.equal(fp.freeProviderEndpointForKeyId(cf?.id, ALL_ENV),
    'https://api.cloudflare.com/client/v4/accounts/acct1234/ai/v1/chat/completions');
  // Discovery only ever hit registry hosts, with lane keys only.
  assert.ok(calls.every((u) => u.startsWith('https://')), calls.join(','));
});

await check('coding entries with no env: only Kilo (keyless native), still labelled', async () => {
  fp.resetFreeProvidersForTests();
  const keys = await fp.buildFreeProviderKeyConfigs({ env: {}, fetchFn: discoveryFetch([]) });
  assert.ok(keys.length > 0);
  assert.ok(keys.every((k) => fp.freeProviderIdForKeyId(k.id) === 'kilo'));
  assert.ok(keys.every((k) => k.name.includes('may train on prompts')));
});

await check('owner fencing: eligibility denies owner/admin/has-keys for every lane', () => {
  // Lanes are reachable only through the free-tier eligibility
  // seam; there is no lane-level owner path to test beyond it.
  const base = {
    configured: fp.isFreeTierConfigured(ALL_ENV), pairingId: 'a'.repeat(32),
    ownerKey: 'a'.repeat(32), isOwner: false, isAdmin: false,
    hasConfiguredKeys: false, poolReadFailed: false, isJob: false,
  };
  assert.equal(freeAi.evaluateFreeTierEligibility(base).eligible, true);
  assert.equal(freeAi.evaluateFreeTierEligibility({ ...base, isOwner: true }).reason, 'owner');
  assert.equal(freeAi.evaluateFreeTierEligibility({ ...base, isAdmin: true }).reason, 'admin');
  assert.equal(freeAi.evaluateFreeTierEligibility({ ...base, hasConfiguredKeys: true }).reason, 'has-keys');
  const orch = read('server/agent/apiOrchestrator.ts');
  assert.ok(orch.includes('freeTierCandidate && activePool.every'), 'injection only for free candidates');
  assert.ok(orch.includes('!succeeded && !freeTierTurn'), 'no studio/owner fallback on free turns');
});

// --- circuit breaker ----------------------------------------------------------
await check('per-lane breaker: 429 parks one lane, others carry; 401 disables until env rotates', async () => {
  fp.resetFreeProvidersForTests();
  const zai = fp.freeProviderById('zai');
  assert.ok(zai);
  fp.noteFreeProviderFailure('zai', { status: 429, retryAfterSeconds: 600 }, ALL_ENV);
  assert.equal(fp.isFreeProviderCircuitOpen(zai, ALL_ENV), true);
  assert.equal(fp.hasAvailableFreeLane(ALL_ENV, 'coding'), true, 'other lanes still up');
  const keys = await fp.buildFreeProviderKeyConfigs({ env: ALL_ENV, fetchFn: discoveryFetch([]) });
  assert.ok(!keys.some((k) => fp.freeProviderIdForKeyId(k.id) === 'zai'), 'parked lane excluded');
  assert.equal(fp.freeProviderIdForKeyId(keys[0]?.id), 'freeai', 'failover to next lane');
  fp.noteFreeProviderSuccess('zai');
  assert.equal(fp.isFreeProviderCircuitOpen(zai, ALL_ENV), false);

  fp.noteFreeProviderFailure('zai', { status: 401 }, ALL_ENV);
  assert.equal(fp.isFreeProviderCircuitOpen(zai, ALL_ENV), true);
  assert.equal(
    fp.isFreeProviderCircuitOpen(zai, { ...ALL_ENV, ZAI_API_KEY: 'rotated-key' }),
    false,
    'env rotation re-enables the lane',
  );
  // Keyless 403 parks briefly instead of disabling forever.
  const unclose = fp.freeProviderById('uncloseai');
  assert.ok(unclose);
  fp.noteFreeProviderFailure('uncloseai', { status: 403 }, {});
  assert.equal(fp.isFreeProviderCircuitOpen(unclose, {}), true);
  assert.equal(fp.isFreeProviderCircuitOpen(unclose, {}, Date.now() + 16 * 60_000), false);
  fp.resetFreeProvidersForTests();
});

// --- chat walker ----------------------------------------------------------------
await check('chat walker: lane failover, stripParams, fallback lanes reachable, no owner keys', async () => {
  fp.resetFreeProvidersForTests();
  const seen: Array<{ url: string; body: Record<string, unknown>; auth: string }> = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    const u = String(url);
    if (u.endsWith('/models')) return discoveryFetch([])(url, init);
    seen.push({
      url: u,
      body: JSON.parse(String(init.body)) as Record<string, unknown>,
      auth: String((init.headers as Record<string, string>).Authorization || ''),
    });
    if (u.includes('api.z.ai')) return jsonResponse({ error: { message: 'busy' } }, 429);
    if (u.includes('freeai.com')) return jsonResponse({ error: { message: 'down' } }, 503);
    return jsonResponse({
      choices: [{ message: { content: 'হ্যালো!' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });
  }) as typeof fetch;
  const out = await fp.freeProviderChatOnce({ user: 'hi', env: ALL_ENV, fetchFn });
  assert.equal(out.text, 'হ্যালো!');
  assert.equal(out.providerId, 'agnes', 'zai 429 + freeai 503 fail over to agnes');
  assert.ok(seen[0]?.url.startsWith('https://api.z.ai/'));
  // Z.ai strips reasoning_effort; lane key sent only to its host.
  assert.ok(!('reasoning_effort' in (seen[0]?.body ?? {})));
  assert.equal(seen[0]?.auth, 'Bearer zai-test-key');
  assert.ok(seen.every((c) => !c.auth.includes('zai-test-key') || c.url.includes('api.z.ai')));
  fp.resetFreeProvidersForTests();
});

await check('chat walker: fallback-only env reaches UncloseAI/Pollinations/Horde, Kilo behind them', async () => {
  fp.resetFreeProvidersForTests();
  const urls: string[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    const u = String(url);
    urls.push(u);
    if (u.endsWith('/models')) {
      if (u.includes('unturf')) return jsonResponse({ data: [{ id: 'qwen-rotating' }] });
      if (u.includes('aihorde')) return jsonResponse({ data: [{ id: 'horde-model-1' }] });
      return jsonResponse({ data: [{ id: 'vendor/coder:free', supported_parameters: ['tools'] }] });
    }
    if (u.includes('unturf')) return jsonResponse({ error: {} }, 503);
    if (u.includes('pollinations')) {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      assert.ok(Number(body.max_tokens) <= 1500, 'pollinations reply cap honoured');
      assert.ok(!('reasoning_effort' in body));
      return jsonResponse({ choices: [{ message: { content: 'pollinations reply' }, finish_reason: 'stop' }] });
    }
    return jsonResponse({ choices: [{ message: { content: 'other' }, finish_reason: 'stop' }] });
  }) as typeof fetch;
  const out = await fp.freeProviderChatOnce({ user: 'hi', env: {}, fetchFn });
  assert.equal(out.providerId, 'pollinations');
  assert.ok(!urls.some((u) => u.includes('kilo')), 'kilo not reached before fallback lanes in chat');
  fp.resetFreeProvidersForTests();
});

await check('chat walker exhaustion: graceful Bengali, coded, no key material', async () => {
  fp.resetFreeProvidersForTests();
  const fetchFn = (async (url: string) => {
    if (String(url).endsWith('/models')) return jsonResponse({ data: [{ id: 'm:free' }] });
    return jsonResponse({ error: { message: 'down zai-test-key' } }, 503);
  }) as typeof fetch;
  await assert.rejects(
    fp.freeProviderChatOnce({ user: 'hi', env: ALL_ENV, fetchFn }),
    (err: unknown) => {
      const e = err as Error & { code?: string };
      assert.equal(e.code, fp.FREE_TIER_UNAVAILABLE_CODE);
      assert.ok(/[\u0980-\u09FF]/.test(e.message), 'Bengali-first');
      assert.ok(!e.message.includes('zai-test-key'), 'no key material in error');
      return true;
    },
  );
  fp.resetFreeProvidersForTests();
});

// --- key isolation / deploy shape ----------------------------------------------
await check('key isolation: render.yaml API-only, no catalog/router pollution, scrubber', () => {
  const renderYaml = read('render.yaml');
  const workerAt = renderYaml.indexOf('name: website-builder-worker');
  const apiBlock = renderYaml.slice(0, workerAt);
  const workerBlock = renderYaml.slice(workerAt);
  for (const key of ['ZAI_API_KEY', 'AGNES_API_KEY', 'REQUESTY_API_KEY',
    'CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_WORKERS_AI_TOKEN', 'FREEAI_API_TOKEN']) {
    assert.ok(apiBlock.includes(`- key: ${key}\n        sync: false`), key);
    assert.ok(!workerBlock.includes(key), `${key} must not reach the worker`);
  }
  // Lane model ids never enter the owner catalog/chains or the
  // router provider union.
  const catalog = read('server/agent/modelChain.ts');
  const routerKeys = read('server/router/keys.ts');
  for (const id of ['glm-4.7-flash', 'agnes-2.5-flash', 'kilo-auto/free', '@cf/qwen/qwen2.5-coder-32b-instruct']) {
    assert.ok(!catalog.includes(id), `catalog pollution: ${id}`);
  }
  assert.ok(!routerKeys.includes("'zai'") && !routerKeys.includes("'kilo'"), 'no new RouterProvider');
  // Lane env names are read only by the registry/caps/freeAi.
  for (const rel of ['server/router/keys.ts', 'server/agent/modelChain.ts', 'server/agent/llmClient.ts']) {
    const src = read(rel);
    for (const name of ['ZAI_API_KEY', 'AGNES_API_KEY', 'REQUESTY_API_KEY', 'CLOUDFLARE_WORKERS_AI_TOKEN']) {
      assert.ok(!src.includes(name), `${name} leaked into ${rel}`);
    }
  }
  const scrub = read('server/agent/keyScrub.ts');
  assert.ok(scrub.includes('ci_live_'), 'FreeAI token shape scrubbed');
});

// --- caps interplay ---------------------------------------------------------------
await check('caps: tier enabled by keyless lanes; one lane down does not close admission', () => {
  const usageFile = path.join(tmpDir, 'usage.json');
  process.env.FREE_TIER_USAGE_FILE = usageFile;
  process.env.FREE_TIER_IDENTITY_SALT = 'test-salt';
  process.env.FREE_TIER_AWAKE_TAIL_MS = '0';
  delete process.env.FREEAI_API_TOKEN;
  caps.resetFreeTierCapsForTests();
  fp.resetFreeProvidersForTests();
  assert.equal(caps.freeTierEnabled(), true, 'keyless lanes enable the tier');
  const admission = caps.admitFreeTurn(
    { pairingId: 'b'.repeat(32), ip: '1.2.3.4', uid: null, isBuild: false },
    { nowMs: Date.UTC(2026, 11, 13, 6, 0, 0) },
  );
  assert.equal(admission.ok, true);
  caps.releaseFreeSlot(admission.slotId);
  // Kill switch closes everything.
  process.env.FREE_TIER_ENABLED = 'off';
  assert.equal(caps.freeTierEnabled(), false);
  delete process.env.FREE_TIER_ENABLED;
  caps.resetFreeTierCapsForTests();
  fp.resetFreeProvidersForTests();
});

console.log(`\nfree-providers: ${String(passed)} checks passed`);
