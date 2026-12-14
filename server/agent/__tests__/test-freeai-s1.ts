// FreeAI keyless free tier S1 (2026-12-13): config/kill-switch,
// static chain + synthetic keys, eligibility matrix, tool allowlist,
// direct chat failover/no-fallback, caps stub fail-closed, and the
// orchestrator seam (payload floor, tool filtering, execution guard).
//
// Run: npx tsx server/agent/__tests__/test-freeai-s1.ts (exit 0 = pass)
// No live services: fetch is stubbed; no real token anywhere.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GEMINI_API_KEY = '';
delete process.env.FREEAI_API_TOKEN;
delete process.env.FREE_TIER_ENABLED;
process.env.NODE_ENV = 'test';

const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-freeai-s1-'));
await fs.promises.mkdir(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

const {
  isFreeAiConfigured, freeAiChain, isFreeAiModel,
  evaluateFreeTierEligibility, isFreeTierToolAllowed,
  markFreeTierExecCtx, isFreeTierExecCtx,
  FREEAI_CODING_CHAIN, FREEAI_CHEAP_CHAIN,
} = await import('../freeAi.ts');
const caps = await import('../freeTierCaps.ts');

let passed = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

const TOKEN_ENV = { FREEAI_API_TOKEN: 'test-token-not-real' };

// --- config / kill switch -------------------------------------------------
await check('token unset => not configured, no synthetic keys (old NO_PROVIDER_KEYS path)', () => {
  assert.equal(isFreeAiConfigured({}), false);
  assert.equal(isFreeAiConfigured({ FREE_TIER_ENABLED: '1' }), false);
});
await check('token set => configured by default; kill switch wins', () => {
  assert.equal(isFreeAiConfigured(TOKEN_ENV), true);
  for (const off of ['0', 'false', 'off', 'no', ' OFF ']) {
    assert.equal(isFreeAiConfigured({ ...TOKEN_ENV, FREE_TIER_ENABLED: off }), false, off);
  }
});

// --- static chain + synthetic keys ----------------------------------------
await check('chains are static allowlist, auto first, no catalog/paid ids', () => {
  assert.equal(FREEAI_CODING_CHAIN[0], 'auto/coding:free');
  assert.equal(FREEAI_CHEAP_CHAIN[0], 'auto/chat:free');
  for (const m of [...FREEAI_CODING_CHAIN, ...FREEAI_CHEAP_CHAIN]) {
    assert.ok(isFreeAiModel(m), m);
    assert.ok(!/gemini|hydrogen|openrouter|groq/i.test(m), `foreign id in chain: ${m}`);
  }
  assert.equal(isFreeAiModel('gemini-4-hydrogen'), false);
  assert.equal(isFreeAiModel('auto:balanced'), false);
  assert.deepEqual(freeAiChain('cheap'), [...FREEAI_CHEAP_CHAIN]);
});
// --- eligibility matrix -----------------------------------------------------
await check('eligibility matrix', () => {
  const base = {
    configured: true, pairingId: 'a'.repeat(32) as string | null, ownerKey: 'a'.repeat(32),
    isOwner: false, isAdmin: false, hasConfiguredKeys: false,
    poolReadFailed: false, isJob: false,
  };
  assert.deepEqual(evaluateFreeTierEligibility(base), { eligible: true, reason: 'ok' });
  const deny = (patch: Partial<typeof base>, reason: string) =>
    assert.deepEqual(evaluateFreeTierEligibility({ ...base, ...patch }), { eligible: false, reason });
  deny({ configured: false }, 'disabled');
  deny({ pairingId: null, ownerKey: 'legacy' }, 'legacy');       // cookie-less
  deny({ ownerKey: 'legacy' }, 'legacy');                        // legacy slot even with pairing
  deny({ pairingId: '' }, 'legacy');
  deny({ isOwner: true }, 'owner');                              // owner unchanged
  deny({ isAdmin: true }, 'admin');
  deny({ hasConfiguredKeys: true }, 'has-keys');                 // incl. exhausted pool
  deny({ poolReadFailed: true }, 'pool-read-failed');
  deny({ isJob: true }, 'job');
});

// --- tool allowlist ---------------------------------------------------------
await check('tool allowlist: file tools only', () => {
  for (const ok of ['write_to_file', 'view_file', 'list_dir', 'replace_file_content', 'plan', 'ask_question', 'generate_image_pollinations', 'web_search']) {
    assert.equal(isFreeTierToolAllowed(ok), true, ok);
  }
  for (const no of [
    'mcp_github_get_issue', 'github_push', 'github_import', 'deploy_site',
    'deploy_firebase', 'run_command', 'code_execution_sandbox', 'compile_applet',
    'lint_applet', 'run_tests', 'run_build', 'install_applet_dependencies',
    'browser_goto', 'browse_task', 'queue_job', 'omo_coordinate', 'webFetch',
    'generate_image', 'set_up_firebase', 'cloudsql_execute_sql',
    'gmail_send', 'remind', 'build_site', 'verify_live_preview',
  ]) {
    assert.equal(isFreeTierToolAllowed(no), false, no);
  }
});

// --- caps stub fail-closed --------------------------------------------------
await check('caps stub is fail-closed (S3 replaces it)', async () => {
  // Keyless lanes enable the tier by default now; the kill switch
  // is the fail-closed state this check pins.
  process.env.FREE_TIER_ENABLED = 'off';
  assert.equal(caps.freeTierEnabled(), false);
  const admission = await caps.admitFreeTurn({ pairingId: 'p', ip: '1.2.3.4', uid: null, isBuild: false });
  assert.equal(admission.ok, false);
  assert.ok(admission.messageBn && admission.messageBn.length > 0);
  await caps.recordFreeTurnUsage({ pairingId: 'p', ip: null, uid: null, tokens: 10 });
  delete process.env.FREE_TIER_ENABLED;
});

// --- orchestrator seam (source wiring + live loop with stubbed fetch) -------
const orchSrc = fs.readFileSync(new URL('../apiOrchestrator.ts', import.meta.url), 'utf8');
await check('orchestrator wiring: seam, no-fallback guards, model pin', () => {
  assert.ok(orchSrc.includes("activePool.splice(0, activePool.length, ...freeKeys)"), 'activePool injection seam');
  assert.ok(orchSrc.includes('!freeTierTurn && !wasCancelledBeforeFallback'), 'studio fallback guarded');
  assert.ok(orchSrc.includes('isFreeTierKeyId(key.id)\n            ? key.model'), 'free model pinned');
  assert.ok(orchSrc.includes('admitFreeTierOnce(isBuildTurn)'), 'caps admission at seam');
  assert.ok(orchSrc.includes('hasAnyConfiguredRouterKey'), 'truly-empty pool probe');
  assert.ok(orchSrc.includes('FREEAI_UNAVAILABLE_CODE'), 'casual free error mapping');
  // Owner path: eligibility block only runs when configured+caps on.
  assert.ok(orchSrc.includes('if (isFreeTierConfigured() && freeTierEnabled())'), 'zero-cost when no lane configured');
});

const { streamOpenAICompatible, executeToolWithLiveEvents, newTurnCheckpoint } =
  await import('../apiOrchestrator.ts');

await check('stream loop on free key: tools filtered, payload floored, no MCP', async () => {
  const origFetch = globalThis.fetch;
  const payloads: Array<Record<string, unknown>> = [];
  (globalThis as { fetch: typeof fetch }).fetch = (async (_url: string, init: RequestInit) => {
    payloads.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    const sse = [
      `data: {"choices":[{"delta":{"content":"Free reply."}}]}`,
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":50,"completion_tokens":5}}',
      'data: [DONE]', '',
    ].join('\n');
    return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  }) as typeof fetch;
  try {
    const freeKey = { id: 'env-freeai-1', provider: 'custom' as const, name: 'FreeAI free tier', apiKey: 'test-token-not-real', model: FREEAI_CODING_CHAIN[0], baseUrl: 'https://www.freeai.com/api/v1', isActive: true, rpmLimit: 30, status: 'healthy' as const };
    const execCtx: Record<string, unknown> = { sessionId: 'freeai-s1-test', pairingId: 'a'.repeat(32) };
    markFreeTierExecCtx(execCtx);
    assert.ok(isFreeTierExecCtx(execCtx));
    const text = await streamOpenAICompatible(
      'https://www.freeai.com/api/v1/chat/completions',
      freeKey.apiKey,
      freeKey.model,
      {},
      [{ role: 'user', content: 'build a shop page' }],
      'coding',
      () => {},
      { sessionId: 'freeai-s1-test' },
      execCtx as never,
      'build a shop page',
      'build a shop page',
      freeKey as never,
      true,
      'high' as never,
      undefined,
      newTurnCheckpoint(),
    );
    assert.ok(text.includes('Free reply.'));
    assert.ok(payloads.length >= 1);
    const first = payloads[0];
    assert.equal(first.model, 'auto/coding:free');
    assert.ok(Number(first.max_tokens) >= 8000, `max_tokens ${String(first.max_tokens)}`);
    assert.equal(first.reasoning_effort, 'low', 'planning effort must not override free low');
    const tools = (first.tools as Array<{ function: { name: string } }> | undefined) || [];
    const names = tools.map((t) => t.function.name);
    assert.ok(names.length > 0, 'free turn still gets file tools');
    for (const n of names) assert.ok(isFreeTierToolAllowed(n), `withheld tool offered: ${n}`);
    assert.ok(!names.some((n) => n.startsWith('mcp_')), 'no MCP tools');
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = origFetch;
  }
});

await check('execution guard: marked ctx cannot run withheld tools', async () => {
  const execCtx: Record<string, unknown> = { sessionId: 'freeai-s1-test', pairingId: 'a'.repeat(32) };
  markFreeTierExecCtx(execCtx);
  for (const tool of ['github_push', 'mcp_github_get_issue', 'run_command', 'browser_goto', 'queue_job', 'deploy_site']) {
    const result = await executeToolWithLiveEvents(tool, {}, () => {}, execCtx as never);
    assert.ok(typeof result.error === 'string' && result.error.includes('free tier'), tool);
  }
});

console.log(`\ntest-freeai-s1: ${String(passed)} checks passed`);
