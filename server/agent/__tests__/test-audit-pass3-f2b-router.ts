// Audit Pass 3 F2b regression checks (C03: 1C/5H + selected M/L).
// No live services, no real keys.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-pass3-f2b-'));
process.chdir(tmpDir);
process.env.GEMINI_API_KEYS = 'test-env-gemini-key-0001';
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;

const pairing = await import('../pairingRegistry.ts');
pairing.resetPairingRegistryForTests();
pairing.registerPairing('owner-pairing-1', { claimOwnerIfNone: true });
pairing.registerPairing('visitor-pairing-1');

const routerKeys = await import('../../router/keys.ts');
const modelChain = await import('../modelChain.ts');
const orchestrator = await import('../apiOrchestrator.ts');
const llm = await import('../llmClient.ts');
const turnIdentity = await import('../turnIdentity.ts');
const freeProviders = await import('../freeProviders.ts');
const freeAi = await import('../freeAi.ts');
const router = await import('../../router/index.ts');

let passed = 0;
function check(name: string, fn: () => void): void {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}
async function checkAsync(name: string, fn: () => Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

// C1: pseudo-key owner-only; visitor/legacy/keyless cannot reach env keys.
check('C1 env-freellmapi visible to owner pairing only', () => {
  const entry = { id: 'env-freellmapi', source: 'env' as const };
  assert.equal(routerKeys.isRouterKeyVisibleTo(entry, 'visitor-pairing-1'), false);
  assert.equal(routerKeys.isRouterKeyVisibleTo(entry, 'legacy'), false);
  assert.equal(routerKeys.isRouterKeyVisibleTo(entry, 'owner-pairing-1'), true);
});
await checkAsync('C1 visitor key list excludes owner env keys, owner list includes them', async () => {
  const visitor = await routerKeys.listRouterKeys('gemini', { ownerKey: 'visitor-pairing-1' });
  assert.equal(visitor.length, 0);
  const legacy = await routerKeys.listRouterKeys('gemini', { ownerKey: 'legacy' });
  assert.equal(legacy.length, 0);
  const owner = await routerKeys.listRouterKeys('gemini', { ownerKey: 'owner-pairing-1' });
  assert.ok(owner.some((k) => k.source === 'env'));
  const status = await routerKeys.routerKeyStatus();
  assert.equal(status.length, 0, 'L8: unscoped status enumerates nothing');
});
await checkAsync('C1 mount scopes identity-bearing and identity-less loopback calls', async () => {
  const express = (await import('express')).default;
  const app = express();
  app.use(express.json());
  router.mountRouter(app);
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((r) => server.once('listening', r));
    const addr = server.address() as { port: number };
    const post = async (body: Record<string, unknown>): Promise<number> => {
      const res = await fetch(`http://127.0.0.1:${addr.port}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${routerKeys.getRouterApiKey()}`,
        },
        body: JSON.stringify({ model: 'gemini-3.8-flash', messages: [{ role: 'user', content: 'hi' }], ...body }),
      });
      await res.text();
      return res.status;
    };
    // Visitor identity: scoped to visitor keys (none) — never owner env.
    assert.equal(await post({ ownerKey: 'visitor-pairing-1' }), 400);
    // Identity-less loopback: fail closed, not unfiltered.
    assert.equal(await post({}), 400);
    // Oversized payload rejected before routing (L7).
    assert.equal(await post({ ownerKey: 'owner-pairing-1', tool_choice: { x: 'y'.repeat(5000) } }), 413);
  } finally {
    server.close();
  }
});

// H1: slug retry admissibility.
check('H1 paid slug never admissible, free slug is', () => {
  assert.equal(orchestrator.isSlugRetryAdmissible('meta/muse-ember-1.1', 'openrouter'), false);
  assert.equal(orchestrator.isSlugRetryAdmissible('google/gemma-4-31b-it:free', 'openrouter'), true);
  assert.equal(orchestrator.isSlugRetryAdmissible('openai/gpt-oss-120b', 'openrouter'), false);
  assert.equal(orchestrator.isSlugRetryAdmissible('openai/gpt-oss-120b', 'groq'), true);
  assert.equal(orchestrator.isSlugRetryAdmissible('gemini-9-flash-preview', 'gemini'), false);
  assert.equal(orchestrator.isSlugRetryAdmissible('anything', 'custom'), false);
});

// H2: id shape binds provider.
check('H2 provider shape wins over labels; bare gemma not Gemini', () => {
  assert.equal(modelChain.providerOf('openai/gpt-oss-120b'), 'groq');
  assert.equal(modelChain.providerOf('qwen/qwen3.8-27b'), 'groq');
  assert.equal(modelChain.providerOf('google/gemma-4-31b-it:free'), 'openrouter');
  assert.notEqual(modelChain.providerOf('gemma-4-31b-it'), 'gemini');
  assert.equal(modelChain.isProviderConsistentWithModelId('openai/gpt-oss-120b', 'openrouter'), false);
  assert.equal(modelChain.isProviderConsistentWithModelId('google/gemma-4-31b-it:free', 'gemini'), false);
  assert.equal(router.providerOfModel('openai/gpt-oss-120b'), 'groq');
});

// H3: one namespace cannot globally park a catalog model.
check('H3 dead park is per-namespace until two namespaces report', () => {
  modelChain.setCatalogIdsForTests(['gemini-3.8-flash']);
  modelChain.clearModelUsageForTests('gemini-3.8-flash');
  modelChain.recordModelFailure('gemini-3.8-flash', 404, null, 'model not found', 'g:visitor');
  assert.equal(modelChain.isModelHealthy('gemini-3.8-flash', 'g:visitor'), false);
  assert.equal(modelChain.isModelHealthy('gemini-3.8-flash', 'g:owner'), true);
  modelChain.recordModelSuccess('gemini-3.8-flash', 'g:owner');
  assert.equal(modelChain.isModelHealthy('gemini-3.8-flash', 'g:visitor'), false, 'success elsewhere does not clear');
  modelChain.recordModelFailure('gemini-3.8-flash', 404, null, 'model not found', 'g:other');
  assert.equal(modelChain.isModelHealthy('gemini-3.8-flash', 'g:owner'), false, 'two namespaces promote globally');
  modelChain.clearModelUsageForTests('gemini-3.8-flash');
  modelChain.setCatalogIdsForTests(null);
  assert.equal(modelChain.isModelFault400('model does not support tool calling'), false);
  assert.equal(modelChain.isModelFault400('invalid schema for response_format'), false);
  assert.equal(modelChain.isModelFault400('model gemini-x not found'), true);
});

// H4: summarizers not internal; legacy+internal is not unfiltered.
check('H4 summarizer sources carry no internal:true', () => {
  for (const f of ['perChatMemory.ts', 'historyWindow.ts']) {
    const src = fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf-8');
    assert.equal(src.includes('internal: true'), false, f);
  }
});
await checkAsync('H4/M2 legacy+internal chatOnce cannot spend env keys', async () => {
  await assert.rejects(
    llm.chatOnce({ internal: true, ownerKey: 'legacy', user: 'hi', chain: ['gemini-3.8-flash'], timeoutMs: 5000 }),
    /key/i,
  );
});

// H5: owner preference does not head a visitor chain.
await checkAsync('H5 saved preference is owner-only', async () => {
  modelChain.setCatalogIdsForTests(['gemini-3.6-flash', 'gemini-3.8-flash']);
  const saved = await modelChain.setTaskModelPreference('chat', 'gemini-3.6-flash');
  assert.equal(saved.ok, true);
  const visitorChain = turnIdentity.runWithTurnIdentity(
    { ownerKey: 'visitor-pairing-1', isOwnerOrAdmin: false },
    () => llm.liveChain('chat', 'FREE_LLM_API_MODEL_CHAT_F2B_UNSET', ['auto:fast']),
  );
  assert.notEqual(visitorChain[0], 'gemini-3.6-flash');
  const ownerChain = turnIdentity.runWithTurnIdentity(
    { ownerKey: 'owner-pairing-1', isOwnerOrAdmin: true },
    () => llm.liveChain('chat', 'FREE_LLM_API_MODEL_CHAT_F2B_UNSET', ['auto:fast']),
  );
  assert.equal(ownerChain[0], 'gemini-3.6-flash');
  await modelChain.setTaskModelPreference('chat', '');
  modelChain.setCatalogIdsForTests(null);
});

// Selected M/L pure behaviours.
check('L1/L2 allowlist + private URL rejection', () => {
  assert.equal(modelChain.isFreeAllowlistedModel('gemini-9-flash-preview'), false);
  assert.equal(modelChain.validateFreeLlmApiUrl('https://10.0.0.5/v1'), null);
  assert.equal(modelChain.validateFreeLlmApiUrl('https://metadata.google.internal/v1'), null);
  assert.equal(modelChain.validateFreeLlmApiUrl('https://example.com/v1'), 'https://example.com/v1');
});
check('M13 normalize/gate reject paid stored models', () => {
  assert.equal(orchestrator.normalizeModelName('openrouter', 'meta/muse-ember-1.1'), 'openrouter/free');
  assert.equal(orchestrator.normalizeModelName('groq', 'llama-3.3-70b-versatile'), 'openai/gpt-oss-120b');
  assert.equal(orchestrator.normalizeModelName('gemini', 'gemini-9-flash-preview'), 'gemini-3.8-flash');
  assert.equal(orchestrator.gateGeminiPrimary('gemini-3.1-pro-preview'), null);
  assert.equal(orchestrator.gateGeminiPrimary('gemini-3.8-flash'), 'gemini-3.8-flash');
});
check('M10 partial nonzero pricing vetoes free-only discovery', () => {
  const kilo = freeProviders.FREE_PROVIDERS.find((p) => p.id === 'kilo');
  assert.ok(kilo);
  const models = freeProviders.parseDiscoveredModels(kilo, {
    data: [{
      id: 'vendor/model:free',
      supported_parameters: ['tools'],
      pricing: { prompt: '0.000001' },
    }],
  });
  assert.equal(models.length, 0);
});
check('L9 FreeAI expiry aligned with modelChain instant', () => {
  assert.equal(freeAi.FREEAI_MODEL_EXPIRY_MS['muse-ember-1.1'], Date.UTC(2026, 11, 16, 8, 0, 0));
  assert.equal(freeAi.isFreeAiModel('muse-ember-1.1', Date.UTC(2026, 11, 16, 8, 0, 1)), false);
});
await checkAsync('M11 usage byModel is owner-only', async () => {
  router.recordRouterUsageForTests('gemini-3.8-flash', 10, 5);
  const anon = await router.routerUsageSummary(false);
  assert.equal(anon.byModel.length, 0);
  assert.equal(anon.totalRequests, 0);
  const owner = await router.routerUsageSummary(true);
  assert.ok(owner.totalRequests >= 1);
});
await checkAsync('M11 reasoning-only stream is served, not empty', async () => {
  const upstream = new Response(
    'data: {"choices":[{"delta":{"reasoning_content":"thinking"}}]}\n\ndata: [DONE]\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
  let succeeded = false;
  let failed = '';
  const metered = router.meterStreamUsage(
    'gemini-3.8-flash',
    { model: 'gemini-3.8-flash', messages: [{ role: 'user', content: 'hi' }] },
    upstream,
    'abcdef123456',
    (msg) => { failed = msg; },
    () => { succeeded = true; },
  );
  await metered.text();
  assert.equal(failed, '');
  assert.equal(succeeded, true);
});

console.log(`\n${passed} checks passed`);
