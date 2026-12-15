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
await check('registry valid: 24 lanes, spec fields, env names exact', () => {
  assert.deepEqual(fp.validateFreeProviderRegistry(), []);
  assert.deepEqual(
    [...fp.FREE_PROVIDER_IDS].sort(),
    ['agnes', 'aihorde', 'bazaarlink', 'bytez', 'cloudflare', 'freeai', 'inferencenet',
      'kilo', 'longcat', 'morph', 'nara', 'novita', 'nscale', 'pollinations', 'publicai',
      'requesty', 'routeway', 'sambanova', 'sealion', 'sensenova', 'tokenharbor',
      'uncloseai', 'xkiro', 'zai'],
  );
  const envOf = (id: string) => fp.freeProviderById(id)?.envKeyName;
  assert.equal(envOf('zai'), 'ZAI_API_KEY');
  assert.equal(envOf('agnes'), 'AGNES_API_KEY');
  assert.equal(envOf('requesty'), 'REQUESTY_API_KEY');
  assert.equal(envOf('cloudflare'), 'CLOUDFLARE_WORKERS_AI_TOKEN');
  assert.deepEqual(fp.freeProviderById('cloudflare')?.extraEnvNames, ['CLOUDFLARE_ACCOUNT_ID']);
  assert.equal(envOf('freeai'), 'FREEAI_API_TOKEN');
  // 2026-12-14 keyed candidates: exact env names, unset = off.
  const keyedEnv: Record<string, string> = {
    xkiro: 'XKIRO_API_KEY', sambanova: 'SAMBANOVA_API_KEY', routeway: 'ROUTEWAY_API_KEY',
    bazaarlink: 'BAZAARLINK_API_KEY', nara: 'NARA_API_KEY', tokenharbor: 'TOKENHARBOR_API_KEY',
    nscale: 'NSCALE_API_KEY', novita: 'NOVITA_API_KEY', sealion: 'SEALION_API_KEY',
    bytez: 'BYTEZ_API_KEY', morph: 'MORPH_API_KEY', sensenova: 'SENSENOVA_API_KEY',
    publicai: 'PUBLICAI_API_KEY', inferencenet: 'INFERENCE_NET_API_KEY',
    longcat: 'LONGCAT_API_KEY',
  };
  for (const [id, envName] of Object.entries(keyedEnv)) {
    assert.equal(envOf(id), envName, id);
    assert.ok(!fp.configuredFreeProviders({}).some((p) => p.id === id), `${id} must be off when env unset`);
    assert.ok(fp.configuredFreeProviders({ [envName]: 'test-key' }).some((p) => p.id === id), `${id} on when env set`);
  }
  // Per-lane kill switches, incl. the inference.net name.
  assert.ok(!fp.configuredFreeProviders({ XKIRO_API_KEY: 'k', FREE_PROVIDER_XKIRO_ENABLED: 'false' })
    .some((p) => p.id === 'xkiro'));
  assert.ok(!fp.configuredFreeProviders({ INFERENCE_NET_API_KEY: 'k', FREE_PROVIDER_INFERENCE_NET_ENABLED: 'off' })
    .some((p) => p.id === 'inferencenet'));
  // Base URLs from research.
  assert.equal(fp.freeProviderById('xkiro')?.baseUrl, 'https://api.xkiro.com/v1');
  assert.equal(fp.freeProviderById('sambanova')?.baseUrl, 'https://api.sambanova.ai/v1');
  assert.equal(fp.freeProviderById('routeway')?.baseUrl, 'https://api.routeway.ai/v1');
  assert.equal(fp.freeProviderById('bazaarlink')?.baseUrl, 'https://api.bazaarlink.ai/v1');
  assert.equal(fp.freeProviderById('nara')?.baseUrl, 'https://router.bynara.id/v1');
  assert.equal(fp.freeProviderById('tokenharbor')?.baseUrl, 'https://tokenharbor.ai/v1');
  assert.equal(fp.freeProviderById('nscale')?.baseUrl, 'https://inference.api.nscale.com/v1');
  assert.equal(fp.freeProviderById('novita')?.baseUrl, 'https://api.novita.ai/openai/v1');
  assert.equal(fp.freeProviderById('sealion')?.baseUrl, 'https://api.sea-lion.ai/v1');
  assert.equal(fp.freeProviderById('bytez')?.baseUrl, 'https://api.bytez.com/models/v2/openai/v1');
  assert.equal(fp.freeProviderById('morph')?.baseUrl, 'https://api.morphllm.com/v1');
  assert.equal(fp.freeProviderById('sensenova')?.baseUrl, 'https://token.sensenova.ai/v1');
  assert.equal(fp.freeProviderById('publicai')?.baseUrl, 'https://api.publicai.co/v1');
  assert.equal(fp.freeProviderById('inferencenet')?.baseUrl, 'https://api.inference.net/v1');
  assert.equal(fp.freeProviderById('longcat')?.baseUrl, 'https://api.longcat.chat/openai');
  // Starter lanes marked starter; caution lanes labelled + lowest.
  for (const id of ['nscale', 'novita', 'publicai', 'inferencenet', 'bytez', 'morph', 'longcat']) {
    assert.equal(fp.freeProviderById(id)?.freeKind, 'starter', id);
  }
  for (const id of ['xkiro', 'nara', 'tokenharbor', 'agnes']) {
    const lane = fp.freeProviderById(id);
    assert.equal(lane?.cautionLabel, true, id);
    assert.ok((lane?.priority ?? 0) > 60, `${id} behind Kilo`);
    assert.equal(lane?.terms.serveVisitors, 'caution', id);
  }
  assert.equal(fp.freeProviderById('tokenharbor')?.terms.trainOnPrompts, true);
  // Chat-fenced lanes carry no native coding model.
  for (const id of ['nara', 'sealion', 'longcat', 'nscale', 'publicai', 'bytez', 'morph']) {
    assert.ok(fp.FREE_FALLBACK_PROVIDER_IDS.has(id), id);
    assert.ok(!(fp.freeProviderById(id)?.models ?? [])
      .some((m) => m.task === 'coding' && m.toolCalling === 'native'), id);
  }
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
  assert.ok(keys.length > 0 && keys.length <= 64, `cap: ${String(keys.length)}`);
  const laneOf = (id: string) => fp.freeProviderIdForKeyId(id);
  // Round-robin by lane priority: first entries are each lane's head.
  assert.deepEqual(keys.slice(0, 6).map((k) => laneOf(k.id)),
    ['zai', 'freeai', 'requesty', 'cloudflare', 'kilo', 'agnes']);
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

await check('zai hardening: stream_options stripped, both GLM models floored at 8000', async () => {
  fp.resetFreeProvidersForTests();
  const zai = fp.freeProviderById('zai');
  assert.ok(zai);
  // Registry: Z.ai rejects stream_options + reasoning_effort.
  assert.deepEqual(zai.stripParams, ['reasoning_effort', 'stream_options']);
  // Both GLM Flash models carry the reasoning floor.
  assert.deepEqual(
    zai.models.map((m) => [m.id, m.maxTokensFloor]),
    [['glm-4.7-flash', 8000], ['glm-4.5-flash', 8000]],
  );
  // Coding-loop seam: the synthetic entry carries the floor, and
  // the strip list the orchestrator deletes from the payload
  // includes stream_options.
  const env = { ZAI_API_KEY: 'zai-test-key', FREE_PROVIDER_KILO_ENABLED: 'false' };
  const keys = await fp.buildFreeProviderKeyConfigs({ env, fetchFn: discoveryFetch([]) });
  const entry = keys.find((k) => fp.freeProviderIdForKeyId(k.id) === 'zai');
  assert.ok(entry);
  assert.equal(entry.model, 'glm-4.7-flash');
  assert.equal(entry.maxTokensFloor, 8000);
  assert.ok(fp.freeProviderStripParamsForKeyId(entry.id).includes('stream_options'));
  assert.ok(fp.freeProviderStripParamsForKeyId(entry.id).includes('reasoning_effort'));
  // Chat walker: even a tiny requested budget is floored to 8000
  // on the wire (cheap glm-4.5-flash first), with no stripped
  // params present.
  const bodies: Array<Record<string, unknown>> = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    assert.ok(String(url).includes('api.z.ai'), String(url));
    bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return jsonResponse({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
  }) as typeof fetch;
  const out = await fp.freeProviderChatOnce({
    user: 'hi',
    maxTokens: 100,
    env: {
      ...env,
      FREE_PROVIDER_UNCLOSEAI_ENABLED: 'false',
      FREE_PROVIDER_POLLINATIONS_ENABLED: 'false',
      FREE_PROVIDER_AIHORDE_ENABLED: 'false',
    },
    fetchFn,
  });
  assert.equal(out.providerId, 'zai');
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0]?.model, 'glm-4.5-flash');
  assert.ok(Number(bodies[0]?.max_tokens) >= 8000, `max_tokens floored: ${String(bodies[0]?.max_tokens)}`);
  assert.ok(!('stream_options' in (bodies[0] ?? {})), 'stream_options stripped');
  assert.ok(!('reasoning_effort' in (bodies[0] ?? {})), 'reasoning_effort stripped');
  fp.resetFreeProvidersForTests();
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
  assert.ok(orch.includes('if (freeTierCandidate) {'), 'injection only for free candidates (pool replaced)');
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
  assert.equal(fp.isFreeProviderCircuitOpen(unclose, {}, Date.now() + 31 * 60_000), false);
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
  assert.ok(out.providerId !== 'zai' && out.providerId !== 'freeai', 'zai 429 + freeai 503 fail over to another lane');
  // Keyless lanes first for casual chat (pass1 A11-M5).
  assert.ok(seen.every((c) => !c.url.includes('api.z.ai') || !('reasoning_effort' in (c.body ?? {}))));
  assert.ok(seen.every((c) => !c.auth.includes('zai-test-key') || c.url.includes('api.z.ai')));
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
    'CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_WORKERS_AI_TOKEN', 'FREEAI_API_TOKEN',
    'FREE_TIER_IDENTITY_SALT', 'XKIRO_API_KEY', 'SAMBANOVA_API_KEY', 'ROUTEWAY_API_KEY',
    'BAZAARLINK_API_KEY', 'NARA_API_KEY', 'TOKENHARBOR_API_KEY', 'NSCALE_API_KEY',
    'NOVITA_API_KEY', 'SEALION_API_KEY', 'BYTEZ_API_KEY', 'MORPH_API_KEY',
    'SENSENOVA_API_KEY', 'PUBLICAI_API_KEY', 'INFERENCE_NET_API_KEY', 'LONGCAT_API_KEY']) {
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
    for (const name of ['ZAI_API_KEY', 'AGNES_API_KEY', 'REQUESTY_API_KEY', 'CLOUDFLARE_WORKERS_AI_TOKEN',
      'XKIRO_API_KEY', 'SAMBANOVA_API_KEY', 'TOKENHARBOR_API_KEY', 'MORPH_API_KEY', 'LONGCAT_API_KEY']) {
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

// --- 2026-12-14 keyed candidate lanes -----------------------------------------
await check('new lanes: coding native-only, discovery free-filter, caution labels, starter 402 park', async () => {
  fp.resetFreeProvidersForTests();
  const env: Record<string, string> = {
    SENSENOVA_API_KEY: 'k', SAMBANOVA_API_KEY: 'k', ROUTEWAY_API_KEY: 'k',
    BAZAARLINK_API_KEY: 'k', NOVITA_API_KEY: 'k', INFERENCE_NET_API_KEY: 'k',
    TOKENHARBOR_API_KEY: 'k', XKIRO_API_KEY: 'k', NARA_API_KEY: 'k',
    SEALION_API_KEY: 'k', LONGCAT_API_KEY: 'k', NSCALE_API_KEY: 'k',
    PUBLICAI_API_KEY: 'k', BYTEZ_API_KEY: 'k', MORPH_API_KEY: 'k',
  };
  const fetchFn = (async (url: string) => {
    const u = String(url);
    if (u.endsWith('/models')) {
      return jsonResponse({ data: [
        { id: 'vendor/paid-model', pricing: { prompt: '0.001', completion: '0.002' }, supported_parameters: ['tools'] },
        { id: 'vendor/coder:free', supported_parameters: ['tools'] },
        { id: 'vendor/zero', pricing: { prompt: 0, completion: 0 }, supported_parameters: ['tools'] },
        { id: 'vendor/no-tools:free', supported_parameters: ['temperature'] },
        { id: 'vendor/mystery' },
      ] });
    }
    return jsonResponse({ choices: [{ message: { content: 'ok' } }] });
  }) as typeof fetch;
  const keys = await fp.buildFreeProviderKeyConfigs({ env, fetchFn });
  const laneOf = (id: string) => fp.freeProviderIdForKeyId(id);
  // No chat-fenced lane in the coding loop, ever.
  for (const k of keys) {
    assert.ok(!fp.FREE_FALLBACK_PROVIDER_IDS.has(laneOf(k.id) ?? ''), `fenced lane in coding: ${k.id}`);
  }
  // Free-only discovery: paid/mystery/no-tools ids never called.
  for (const k of keys) {
    assert.ok(!['vendor/paid-model', 'vendor/mystery', 'vendor/no-tools:free'].includes(k.model)
      || laneOf(k.id) === 'inferencenet', `${laneOf(k.id)}:${k.model}`);
  }
  // Static native lanes present in priority order at the head.
  assert.deepEqual(keys.slice(0, 3).map((k) => laneOf(k.id)), ['sensenova', 'sambanova', 'routeway']);
  // Caution lanes are lowest: with every earlier lane up they sit
  // behind the entry cap; alone they appear, labelled.
  const kiloAt = keys.findIndex((k) => laneOf(k.id) === 'kilo');
  const tokenHarborAt = keys.findIndex((k) => laneOf(k.id) === 'tokenharbor');
  assert.ok(kiloAt >= 0 && (tokenHarborAt === -1 || tokenHarborAt > kiloAt),
    'caution lanes behind Kilo when clean lanes are up');
  const xkiroAt = keys.findIndex((k) => laneOf(k.id) === 'xkiro');
  assert.ok(xkiroAt > kiloAt, 'xkiro lowest, reachable within raised cap (M1)');
  fp.resetFreeProvidersForTests();
  const cautionKeys = await fp.buildFreeProviderKeyConfigs({
    env: { TOKENHARBOR_API_KEY: 'k', XKIRO_API_KEY: 'k', FREE_PROVIDER_KILO_ENABLED: 'false' },
    fetchFn,
  });
  assert.ok(cautionKeys.length > 0);
  for (const k of cautionKeys) assert.ok(k.name.includes('caution lane'), k.name);
  assert.ok(cautionKeys.filter((k) => laneOf(k.id) === 'tokenharbor')
    .every((k) => k.name.includes('may train on prompts')));
  // Starter 402 parks 24h (credit spent), recurring 402 parks 1h.
  const now = Date.now();
  fp.noteFreeProviderFailure('morph', { status: 402 }, env, now);
  const morph = fp.freeProviderById('morph');
  assert.ok(morph);
  assert.equal(fp.isFreeProviderCircuitOpen(morph, env, now + 2 * 60 * 60_000), true, 'starter still parked at 2h');
  assert.equal(fp.isFreeProviderCircuitOpen(morph, env, now + 25 * 60 * 60_000), false, 'starter re-probes after 24h');
  fp.noteFreeProviderFailure('routeway', { status: 402 }, env, now);
  const routeway = fp.freeProviderById('routeway');
  assert.ok(routeway);
  assert.equal(fp.isFreeProviderCircuitOpen(routeway, env, now + 2 * 60 * 60_000), false, 'recurring reopens after 1h');
  // Morph billing-locked (403) disables until env rotates, others carry.
  fp.resetFreeProvidersForTests();
  fp.noteFreeProviderFailure('morph', { status: 403 }, env, now);
  assert.equal(fp.isFreeProviderCircuitOpen(morph, env, now), true);
  assert.equal(fp.hasAvailableFreeLane(env, 'chat', now), true, 'one lane down never closes tier');
  fp.resetFreeProvidersForTests();
});

// --- audit fixes F1-F4 (independent audit on 454d8ab) -------------------------
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GEMINI_API_KEY = '';
const orch = await import('../apiOrchestrator.ts');

await check('F1: synthetic token fingerprint never persists (rate-limit/success/cooldown)', async () => {
  const crypto = await import('node:crypto');
  const fakeToken = 'fake-synthetic-token-f1';
  const fingerprint = crypto.createHash('sha256').update(fakeToken).digest('hex');
  const keyStateFile = path.join(tmpDir, 'data', 'key-state.json');
  const persisted = (): string => (fs.existsSync(keyStateFile) ? fs.readFileSync(keyStateFile, 'utf-8') : '');
  await orch.recordKeyRateLimit('env-freeai-1', 'rpm', 60, 'rate limited', 'custom', fakeToken);
  await orch.recordKeyRateLimit('env-free-kilo-1', 'rpd', null, 'daily', 'custom', fakeToken);
  await orch.recordKeySuccess('env-free-zai-1', 'custom', fakeToken);
  await orch.recordKeyCooldown('env-freeai-1', 60, 'unauthorized', 'custom', fakeToken, 401);
  assert.ok(!persisted().includes(fingerprint), 'synthetic fingerprint persisted');
  // Control: a normal key DOES persist its fingerprint, so the
  // assertion above can actually detect a leak.
  await orch.recordKeyRateLimit('user-key-f1', 'rpm', 60, 'rate limited', 'custom', fakeToken);
  assert.ok(persisted().includes(fingerprint), 'control key fingerprint missing — test cannot detect leaks');
});

await check('F3: env-freeai-/env-<lane>- ids denied in load/merge/save secrets', async () => {
  for (const id of ['env-freellmapi', 'env-gemini-1', 'env-groq-1', 'env-openrouter-1',
    'env-freeai-1', 'env-free-kilo-1', 'env-free-zai-2', 'env-kilo-1', 'env-zai-1',
    'env-agnes-1', 'env-requesty-1', 'env-cloudflare-1', 'env-uncloseai-1',
    'env-pollinations-1', 'env-aihorde-1', 'env-xkiro-1', 'env-morph-1',
    'env-sensenova-1', 'env-inferencenet-1', 'env-longcat-1']) {
    assert.equal(orch.isEnvSeededKeyId(id), true, id);
  }
  for (const id of ['user-key-1', 'pool-gemini-x', 'secrets-custom-1', 'env-1', 'freeai-1']) {
    assert.equal(orch.isEnvSeededKeyId(id), false, id);
  }
  const key = (id: string) => ({
    id, provider: 'custom' as const, name: id, apiKey: `fake-${id}`,
    model: 'm', isActive: true, rpmLimit: 5,
  });
  // merge: posted synthetic entries dropped, current env kept, own key kept.
  // B02-H1: bare cookie-less legacy cannot modify unstamped keys.
  assert.equal(orch.mergeSecretsSave(
    [key('env-gemini-1'), key('own-1')],
    [key('own-1')],
    'legacy',
  ), null);
  const ownKey = { ...key('own-1'), addedBy: 'own-pairing' };
  const merged = orch.mergeSecretsSave(
    [key('env-gemini-1'), ownKey],
    [key('env-freeai-1'), key('env-free-kilo-1'), key('env-kilo-1'), ownKey],
    'own-pairing',
  );
  assert.ok(merged);
  assert.deepEqual(merged.map((k) => k.id).sort(), ['env-gemini-1', 'own-1']);
  // save: synthetic entries never written to .secrets.json.
  await orch.saveSecrets([key('env-freeai-1'), key('env-free-zai-1'), key('own-2')]);
  const onDisk = fs.readFileSync(path.join(tmpDir, '.secrets.json'), 'utf-8');
  assert.ok(!onDisk.includes('env-freeai-') && !onDisk.includes('env-free-'), onDisk);
  assert.ok(onDisk.includes('own-2'));
  // load: a persisted synthetic copy is dropped, never pooled.
  fs.writeFileSync(path.join(tmpDir, '.secrets.json'), JSON.stringify([
    key('env-freeai-1'), key('env-free-kilo-1'), key('env-kilo-1'), key('own-3'),
  ]));
  const loaded = await orch.loadSecrets();
  assert.ok(!loaded.some((k) => k.id.startsWith('env-freeai-') || k.id.startsWith('env-free-') || k.id === 'env-kilo-1'));
  assert.ok(loaded.some((k) => k.id === 'own-3'));
});

await check('F2/F4: deferred admission hydrates first; status checks enabled + throttles before identity', () => {
  const orchSrc = read('server/agent/apiOrchestrator.ts');
  const slotBranch = orchSrc.indexOf('if (req.freeTierSlotId)');
  const hydrate = orchSrc.indexOf('const capsReady = await ensureFreeTierCapsReady();');
  const admit = orchSrc.indexOf('const admission = admitFreeTurn({');
  assert.ok(slotBranch > 0 && hydrate > slotBranch && admit > hydrate, 'deferred admission must await hydration');
  assert.ok(orchSrc.includes('if (!capsReady)'), 'unhydrated mirror fails closed');
  const serverSrc = read('server.ts');
  const statusAt = serverSrc.indexOf("app.get('/api/free-tier/status'");
  const handler = serverSrc.slice(statusAt, serverSrc.indexOf("app.post('/api/auth/unpair'", statusAt));
  const enabledAt = handler.indexOf('if (!freeTierEnabled())');
  const throttleAt = handler.indexOf('dualThrottleCheck(freeTierStatusThrottle');
  const identityAt = handler.indexOf('verifyFirebaseIdToken');
  assert.ok(enabledAt > 0 && throttleAt > enabledAt && identityAt > throttleAt,
    'status: enabled check + throttle before identity work');
});

await check('all-models discovery: access_tier/-free/direct+nested pricing, paid veto all shapes', () => {
  const xkiro = fp.freeProviderById('xkiro')!;
  const models = fp.parseDiscoveredModels(xkiro, { data: [
    { id: 'cohere/command-a', access_tier: 'free', capabilities: { tools: true } },
    { id: 'z-ai/glm-flash-free', pricing: { prompt: '0', completion: '0' }, supported_parameters: ['tools'] },
    { id: 'paid/model', access_tier: 'paid', pricing: { prompt: '0.001', completion: '0.002' }, supported_parameters: ['tools'] },
    { id: 'sneaky-free', input_price: 0.001, output_price: 0.002, supported_parameters: ['tools'] },
  ] });
  assert.deepEqual(models.map((m) => m.id), ['cohere/command-a', 'z-ai/glm-flash-free']);
  const routeway = fp.freeProviderById('routeway')!;
  assert.deepEqual(fp.parseDiscoveredModels(routeway, { data: [
    { id: 'a:free', pricing: { input: { price_per_million_t: 0 }, output: { price_per_million_t: 0 } }, capabilities: { function_call: true } },
    { id: 'b:free', pricing: { prompt: { amount: 5 }, completion: { amount: 5 } }, input_price: 0, output_price: 0, supported_parameters: ['tools'] },
  ] }).map((m) => m.id), ['a:free']);
  const bazaar = fp.freeProviderById('bazaarlink')!;
  const bz = fp.parseDiscoveredModels(bazaar, { data: [
    { id: 'x/y:free', pricing: { prompt: '0', completion: '0' } },
  ] });
  assert.equal(bz[0]?.task, 'chat'); // no tool field => never coding loop
});

console.log(`\nfree-providers: ${String(passed)} checks passed`);
