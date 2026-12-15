// Free-lane diagnosis fixes: discovery cap/logging shapes,
// pricingPerMillion + price_per_m_decimal + features, Bytez
// unpriced branch, diagnose probe budget/next-model/upstream
// code, Kilo auth-none, Cloudflare gateway header, Nara
// free-only, xKiro access_tier veto, Agnes/Z.ai registry,
// AI Horde worker sort, LongCat configuredReason split,
// UncloseAI hermes2 fallback, dc19c50 essentials
// (configuredReason, FREE_TRAIN_ONLY_PRIVILEGED, cooldown
// softening, boot warm-up).
// Run: npx tsx server/agent/__tests__/test-free-lane-fixes.ts
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

for (const key of Object.keys(process.env)) {
  if (key.startsWith('FREE_')) Reflect.deleteProperty(process.env, key);
}
process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-free-lane-fixes-'));
fs.mkdirSync(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

const fp = await import('../freeProviders.ts');
let passed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}
const lane = (id: string) => {
  const p = fp.freeProviderById(id);
  assert.ok(p, id);
  return p;
};
const KILL_KEYLESS = {
  FREE_PROVIDER_KILO_ENABLED: 'false',
  FREE_PROVIDER_UNCLOSEAI_ENABLED: 'false',
  FREE_PROVIDER_POLLINATIONS_ENABLED: 'false',
  FREE_PROVIDER_AIHORDE_ENABLED: 'false',
};

await check('registry: kilo auth none, cloudflare gateway header, nara free-only, agnes/zai/novita/bytez/bazaarlink/sealion/unclose', () => {
  assert.equal(fp.validateFreeProviderRegistry().length, 0);
  assert.equal(lane('kilo').auth, 'none');
  assert.equal(fp.freeProviderAuthOmittedForKeyId('env-free-kilo-1'), true);
  assert.equal(fp.freeProviderAuthOmittedForKeyId('env-free-zai-1'), false);
  assert.equal(lane('cloudflare').extraHeaders?.['cf-aig-gateway-id'], 'default');
  assert.equal(lane('nara').discoverFreeOnly, true);
  assert.ok(!lane('agnes').models.some((m) => m.id === 'agnes-2.0-flash'));
  assert.equal(lane('zai').limits.concurrency, 1);
  assert.equal(lane('zai').limits.rpm, 10);
  assert.equal(lane('novita').baseUrl, 'https://api.novita.ai/v3/openai');
  assert.equal(lane('novita').chatCompletionsPath, '/chat/completions');
  assert.equal(fp.freeProviderChatCompletionsUrl(lane('novita'), {}),
    'https://api.novita.ai/v3/openai/chat/completions');
  assert.equal(lane('novita').models.length, 0, 'apodex static removed');
  assert.ok(lane('bytez').models.some((m) => m.id === 'Qwen/Qwen3-1.7B'
    && m.maxTokensFloor === 4096));
  assert.ok(lane('bazaarlink').models.some((m) => m.id === 'auto:free'
    && m.maxTokensFloor === 4096));
  assert.ok(lane('sealion').models.every((m) => m.maxTokensFloor === 4096));
  assert.ok(lane('uncloseai').models.some((m) => m.id === 'hermes2'
    && m.task === 'chat' && (m.maxTokensFloor ?? 0) >= 4096));
});

await check('parser: pricingPerMillion (publicai/nscale), novita price_per_m_decimal+features, requesty data_used_for_training, xkiro access_tier veto', () => {
  const pub = fp.parseDiscoveredModels(lane('publicai'), {
    data: [
      { id: 'cheap/model', pricingPerMillion: { input: 0.1, output: 0.2 } },
      { id: 'dear/model', pricingPerMillion: { input: 4, output: 4 } },
      { id: 'broken/model', pricingPerMillion: { input: 0.1 } },
    ],
  });
  assert.deepEqual(pub.map((m) => m.id), ['cheap/model']);
  const nsc = fp.parseDiscoveredModels(lane('nscale'), {
    data: [{ id: 'm1', pricing: { pricingPerMillion: { prompt: 0.5, completion: 0.5 } } }],
  });
  assert.deepEqual(nsc.map((m) => m.id), ['m1']);
  const nov = fp.parseDiscoveredModels(lane('novita'), {
    data: [
      {
        id: 'vendor/coder', features: ['tools'],
        pricing: {
          input: { price_per_m_decimal: '0.20' },
          output: { price_per_m_decimal: '0.60' },
        },
      },
      {
        id: 'vendor/no-tools', features: ['vision'],
        pricing: {
          input: { price_per_m_decimal: '0.10' },
          output: { price_per_m_decimal: '0.10' },
        },
      },
    ],
  });
  assert.deepEqual(nov.map((m) => [m.id, m.task, m.toolCalling]),
    [['vendor/coder', 'coding', 'native']]);
  const req = fp.parseDiscoveredModels(lane('requesty'), {
    data: [
      {
        id: 'a/free-model', supported_parameters: ['tools'],
        pricing: { prompt: '0', completion: '0' }, data_used_for_training: true,
      },
      {
        id: 'b/free-model', supported_parameters: ['tools'],
        pricing: { prompt: '0', completion: '0' }, data_used_for_training: false,
      },
    ],
  });
  assert.deepEqual(req.map((m) => m.id), ['b/free-model']);
  const xk = fp.parseDiscoveredModels(lane('xkiro'), {
    data: [
      { id: 'a/model:free', access_tier: 'pro', supported_parameters: ['tools'] },
      { id: 'b/model:free', access_tier: 'free', supported_parameters: ['tools'] },
    ],
  });
  assert.deepEqual(xk.map((m) => m.id), ['b/model:free']);
});

await check('parser: pricing shapes never mask each other (max across shapes, malformed/negative excludes, nonzero covers all)', () => {
  // PublicAI (starter ceiling): a $0 pricingPerMillion must not
  // mask a dear / garbage / negative pricing.prompt beside it.
  const pub = fp.parseDiscoveredModels(lane('publicai'), {
    data: [
      { id: 'ok/model', pricingPerMillion: { input: 0.1, output: 0.2 },
        pricing: { prompt: 0.0000001, completion: 0.0000002 } },
      { id: 'masked-dear/model', pricingPerMillion: { input: 0, output: 0 },
        pricing: { prompt: 0.001, completion: 0 } },
      { id: 'masked-garbage/model', pricingPerMillion: { input: 0, output: 0 },
        pricing: { prompt: 'garbage', completion: 0 } },
      { id: 'masked-negative/model', pricingPerMillion: { input: 0, output: 0 },
        pricing: { prompt: -5, completion: 0 } },
      // Alias conflict inside one holder: input 0 must not mask prompt 99.
      { id: 'alias-conflict/model', pricingPerMillion: { input: 0, prompt: 99, output: 0 } },
      // Top-level holder must not mask the nested holder.
      { id: 'nested-holder/model', pricingPerMillion: { input: 0, output: 0 },
        pricing: { pricingPerMillion: { input: 99, output: 0 } } },
    ],
  });
  assert.deepEqual(pub.map((m) => m.id), ['ok/model']);
  // Nscale: nested decimal 0 must not mask a plain price 99 in
  // the same record; nested holder 0 must not mask pricing sides.
  const nsc = fp.parseDiscoveredModels(lane('nscale'), {
    data: [
      { id: 'ok', pricing: { pricingPerMillion: { prompt: 0.5, completion: 0.5 } } },
      { id: 'decimal-masks-price', pricing: {
        input: { price_per_m_decimal: 0, price: 99 },
        output: { price_per_m_decimal: 0, price: 0 },
      } },
      { id: 'holder-masks-sides', pricing: {
        pricingPerMillion: { prompt: 0, completion: 0 },
        prompt: 0.001, completion: 0,
      } },
    ],
  });
  assert.deepEqual(nsc.map((m) => m.id), ['ok']);
  // Kilo/Requesty: :free + garbage in any spelling excludes,
  // even beside a clean $0 shape; direct prices count too.
  for (const id of ['kilo', 'requesty']) {
    const models = fp.parseDiscoveredModels(lane(id), {
      data: [
        { id: 'clean/model:free', supported_parameters: ['tools'],
          pricing: { prompt: '0', completion: '0' } },
        { id: 'alias-garbage/model:free', supported_parameters: ['tools'],
          pricing: { prompt: 0, completion: 0, input: 'garbage' } },
        { id: 'holder-garbage/model:free', supported_parameters: ['tools'],
          pricingPerMillion: { input: 0, output: 0 },
          pricing: { prompt: 'garbage', completion: 0 } },
        { id: 'direct-dear/model:free', supported_parameters: ['tools'],
          pricing: { prompt: 0, completion: 0 },
          input_price: 99, output_price: 0 },
        { id: 'direct-garbage/model:free', supported_parameters: ['tools'],
          pricing: { prompt: 0, completion: 0 },
          input_price: 'garbage', output_price: 0 },
      ],
    });
    assert.deepEqual(models.map((m) => m.id), ['clean/model:free'], id);
  }
});

await check('parser: bytez unpriced chat-only + closed prefixes excluded; horde worker sort; reasoning/sealion floors', () => {
  const bytez = fp.parseDiscoveredModels(lane('bytez'), {
    data: [
      { id: 'Qwen/Qwen3-1.7B' },
      { id: 'openai/gpt-oss-20b' },
      { id: 'anthropic/claude-x' },
      { id: 'meta-llama/Llama-3.2-3B', pricing: { prompt: '0.0000001', completion: '0.0000001' } },
      { id: 'vendor/dear', pricing: { prompt: '0.001', completion: '0.001' } },
    ],
  });
  // Starter sort: priced-cheap first, unpriced after.
  assert.deepEqual(bytez.map((m) => m.id),
    ['meta-llama/Llama-3.2-3B', 'Qwen/Qwen3-1.7B']);
  assert.ok(bytez.every((m) => m.task === 'chat' && m.toolCalling === 'none'
    && m.maxTokensFloor === 4096));
  const horde = fp.parseDiscoveredModels(lane('aihorde'), {
    data: [
      { id: 'few-workers', workers: 1 },
      { id: 'many-workers', worker_count: 40 },
      { id: 'some-workers', workers: 5 },
    ],
  });
  assert.deepEqual(horde.map((m) => m.id),
    ['many-workers', 'some-workers', 'few-workers']);
  const seal = fp.parseDiscoveredModels(lane('sealion'), {
    data: [{ id: 'aisingapore/new-model' }],
  });
  assert.equal(seal[0]?.maxTokensFloor, 4096);
  const reasoning = fp.parseDiscoveredModels(lane('sambanova'), {
    data: [{
      id: 'deepseek-r1-distill', supported_parameters: ['tools'],
    }],
  });
  assert.equal(reasoning[0]?.maxTokensFloor, 4096);
});

await check('discovery: 8MiB cap accepts >1MiB catalog; warm-up yields', async () => {
  fp.resetFreeProvidersForTests();
  const big = {
    data: [
      { id: 'Qwen/Qwen3-1.7B', pad: 'x'.repeat(2 * 1024 * 1024) },
    ],
  };
  const fetchFn = (async () => new Response(JSON.stringify(big), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  })) as typeof fetch;
  const models = await fp.discoverFreeProviderModels(lane('bytez'), {
    env: { BYTEZ_API_KEY: 'test-key' }, fetchFn,
  });
  assert.deepEqual(models.map((m) => m.id), ['Qwen/Qwen3-1.7B']);
  fp.resetFreeProvidersForTests();
  const warm = await fp.warmUpFreeLanesDiscovery({
    env: { ...KILL_KEYLESS, BYTEZ_API_KEY: 'test-key' }, fetchFn,
  });
  assert.ok(warm.lanes >= 1 && warm.yielded >= 1, JSON.stringify(warm));
  fp.resetFreeProvidersForTests();
});

await check('diagnose: probe >=1024, empty retry, next-model on 404, upstream code allowlisted, longcat reason split', async () => {
  fp.resetFreeProvidersForTests();
  const env = { ...KILL_KEYLESS, AGNES_API_KEY: 'test-key-agnes' };
  const bodies: Array<Record<string, unknown>> = [];
  const fetchFn = (async (_url: string, init?: RequestInit) => {
    if (init?.method !== 'POST') {
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    bodies.push(body);
    if (body.model === 'agnes-3.0-flash') {
      return new Response(JSON.stringify({
        error: { code: 'model_not_found', message: 'gone test-key-agnes' },
      }), { status: 404 });
    }
    if (bodies.length === 2) {
      // First 2.5-flash probe: empty (reasoning burn) -> retry bigger.
      return new Response(JSON.stringify({
        model: body.model,
        choices: [{ message: { content: '' }, finish_reason: 'length' }],
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      model: body.model, choices: [{ message: { content: 'pong' } }],
    }), { status: 200 });
  }) as typeof fetch;
  const report = await fp.diagnoseFreeLanes({ env, fetchFn, force: true });
  const byId = new Map(report.lanes.map((l) => [l.id, l]));
  assert.equal(byId.get('agnes')?.status, 'ok');
  assert.equal(byId.get('agnes')?.model, 'agnes-2.5-flash');
  assert.equal(bodies.length, 3);
  assert.ok(bodies.every((b) => (b.max_tokens as number) >= 1024));
  assert.ok((bodies[2]?.max_tokens as number) > (bodies[1]?.max_tokens as number),
    'empty retry raises budget');
  assert.equal(byId.get('longcat')?.status, 'not-configured');
  assert.equal(byId.get('longcat')?.reason, 'missing-key');
  assert.ok(!JSON.stringify(report).includes('test-key'));
  fp.resetFreeProvidersForTests();

  // Upstream code captured (allowlisted shape only).
  const env2 = { ...KILL_KEYLESS, ZAI_API_KEY: 'test-key-zai' };
  const fetch401 = (async (_url: string, init?: RequestInit) => {
    if (init?.method !== 'POST') {
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }
    return new Response(JSON.stringify({
      error: { code: 'invalid_api_key', message: 'bad test-key-zai' },
    }), { status: 401 });
  }) as typeof fetch;
  const report2 = await fp.diagnoseFreeLanes({ env: env2, fetchFn: fetch401, force: true });
  const zai = report2.lanes.find((l) => l.id === 'zai');
  assert.equal(zai?.status, 'fail');
  assert.equal(zai?.upstreamCode, 'invalid_api_key');
  assert.ok(!JSON.stringify(report2).includes('test-key'));
  fp.resetFreeProvidersForTests();
});

await check('configuredReason split + lane status; cooldown softening; train-only privileged code', async () => {
  fp.resetFreeProvidersForTests();
  assert.equal(fp.freeLaneConfiguredReason(lane('longcat'), {}), 'missing-key');
  assert.equal(fp.freeLaneConfiguredReason(lane('longcat'),
    { LONGCAT_API_KEY: 'k', FREE_PROVIDER_LONGCAT_ENABLED: 'false' }), 'lane-disabled');
  assert.equal(fp.freeLaneConfiguredReason(lane('cloudflare'),
    { CLOUDFLARE_WORKERS_AI_TOKEN: 'k' }), 'missing-extra-env');
  assert.equal(fp.freeLaneConfiguredReason(lane('cloudflare'),
    { CLOUDFLARE_WORKERS_AI_TOKEN: 'k', CLOUDFLARE_ACCOUNT_ID: 'bad id!' }),
  'invalid-extra-env');
  const status = fp.freeProviderLaneStatus({ FREE_TIER_ENABLED: 'false' });
  assert.ok(status.every((l) => l.configuredReason === 'tier-disabled'));
  // Softened 429: no Retry-After parks <=15m, reopens after.
  const env = { ZAI_API_KEY: 'k' };
  const now = Date.now();
  for (let i = 0; i < 6; i += 1) {
    fp.noteFreeProviderFailure('zai', { status: 429 }, env, now);
  }
  assert.equal(fp.isFreeProviderCircuitOpen(lane('zai'), env, now + 16 * 60_000), false);
  fp.resetFreeProvidersForTests();
  // Privileged auto, only train/caution lanes configured.
  await assert.rejects(
    fp.freeProviderChatCompletion(
      { requestedModel: 'free:auto', messages: [{ role: 'user', content: 'hi' }], privileged: true },
      { env: { ...KILL_KEYLESS, AGNES_API_KEY: 'k' } },
    ),
    (err: unknown) => (err as { code?: string }).code === fp.FREE_TRAIN_ONLY_PRIVILEGED_CODE,
  );
  fp.resetFreeProvidersForTests();
});

await check('kilo chat sends no Authorization header', async () => {
  fp.resetFreeProvidersForTests();
  let seenAuth: string | undefined = 'unset';
  const fetchFn = (async (_url: string, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (init?.method !== 'POST') {
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }
    seenAuth = headers.Authorization;
    return new Response(JSON.stringify({
      model: 'kilo-auto/free',
      choices: [{ message: { content: 'pong' } }],
    }), { status: 200 });
  }) as typeof fetch;
  const out = await fp.freeProviderChatCompletion(
    { requestedModel: 'free:kilo', messages: [{ role: 'user', content: 'hi' }] },
    {
      env: {
        FREE_PROVIDER_UNCLOSEAI_ENABLED: 'false',
        FREE_PROVIDER_POLLINATIONS_ENABLED: 'false',
        FREE_PROVIDER_AIHORDE_ENABLED: 'false',
      },
      fetchFn,
    },
  );
  assert.equal(out.kind, 'json');
  assert.equal(out.providerId, 'kilo');
  assert.equal(seenAuth, undefined);
  fp.resetFreeProvidersForTests();
});

console.log(`free-lane-fixes: ${String(passed)} checks passed`);
