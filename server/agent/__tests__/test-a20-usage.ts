// A20 USAGE-SKILLS-README cluster tests (Phase 2 audit fixes).
//
// Run: npx tsx server/agent/__tests__/test-a20-usage.ts
// Exit 0 on pass, non-zero on failure.
//
// Temp cwd (data/ writes stay out of the real repo) + fake keys, no live
// APIs. Env is set BEFORE the dynamic imports below — keyState resolves
// data/ and the Gemini gate budget at import time.
//
// Covers: M88 (shared provider counters), M89 (persisted OpenRouter
// pool, counted per served request), M90 (configurable Gemini safe
// default + gate surfacing), M91 (401 disables in the primitive),
// M92 (projectId on key add), H25 (exact-only skill lookup +
// suggestions), M56 (SKILL.md pointers all resolve), M57/M58
// (word-boundary matching + deduped triggers), L103 (reserve/refund),
// L104 (verify counts as a use), L105 (estimated usage flag), L106
// (byKey in the usage summary), H42 (byAgentPc persisted, totals not
// recomputed from trimmed steps), L107 (keyName in persisted steps).
// H41 is CARRIED (usage-schema change, coordinator's) and is NOT
// tested here; L61 (desh_api tax slabs) is CARRIED (needs a tax-source
// check) and is NOT changed or tested here.

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = process.cwd();
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-a20-usage-'));
process.chdir(TMP_DIR);

// Fake keys (obviously not real) + a tiny Gemini gate budget so the
// project-budget tests can reach the boundary without 500 writes.
process.env.GEMINI_API_KEYS = 'AIzaFAKEGEMINIKEYA,AIzaFAKEGEMINIKEYB';
process.env.GROQ_API_KEYS = 'gsk_FAKEGROQKEYA,gsk_FAKEGROQKEYB';
process.env.OPENROUTER_API_KEYS = 'sk-or-v1-FAKEOPENROUTERKEYA';
delete process.env.GEMINI_API_KEY;
delete process.env.GROQ_API_KEY;
delete process.env.OPENROUTER_API_KEY;
process.env.GEMINI_DAILY_BUDGET = '2';
process.env.FREE_LLM_API_ROUTING = 'off';
process.env.SERVER_AUTH_TOKEN = 'test-server-auth-token';
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;

const keyState = await import('../keyState.ts');
const modelChain = await import('../modelChain.ts');
const usage = await import('../usage.ts');
const skills = await import('../skillsRegistry.ts');
const routerKeys = await import('../../router/keys.ts');
const router = await import('../../router/index.ts');
const orchestrator = await import('../apiOrchestrator.ts');
const llm = await import('../llmClient.ts');
const server = await import('../../../server.ts');

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const GEM_A = 'AIzaFAKEGEMINIKEYA';
const GEM_B = 'AIzaFAKEGEMINIKEYB';
const GROQ_A = 'gsk_FAKEGROQKEYA';
const GROQ_B = 'gsk_FAKEGROQKEYB';

// --- M88: shared provider day-counters -----------------------------------
await check('M88: Groq successes across two keys sum into one shared counter', async () => {
  await keyState.recordKeySuccess('groq', GROQ_A);
  await keyState.recordKeySuccess('groq', GROQ_A);
  await keyState.recordKeySuccess('groq', GROQ_B);
  assert.strictEqual(await keyState.providerUsesToday('groq'), 3);
  assert.strictEqual(await keyState.isProviderOverDailyBudget('groq'), false);
});

await check('M88: shared counter survives a restart (re-read from disk)', async () => {
  keyState.resetKeyStateCacheForTests();
  assert.strictEqual(await keyState.providerUsesToday('groq'), 3);
});

await check('M88: shared budget gates listRouterKeys at the boundary', async () => {
  keyState.setProviderDayCountForTests('groq', 999);
  assert.strictEqual((await routerKeys.listRouterKeys('groq', { unfiltered: true })).length > 0, true);
  assert.strictEqual(await keyState.isProviderOverDailyBudget('groq'), false);
  keyState.setProviderDayCountForTests('groq', 1000);
  assert.strictEqual(await keyState.isProviderOverDailyBudget('groq'), true);
  assert.deepStrictEqual(await routerKeys.listRouterKeys('groq', { unfiltered: true }), []);
  keyState.setProviderDayCountForTests('groq', 0);
});

await check('M88: selectBestKey skips a provider at its shared budget', () => {
  const groqKey = { id: 'groq-1', provider: 'groq', name: 'groq 1', apiKey: GROQ_A, model: '', isActive: true } as never;
  orchestrator.setSharedProviderUsesForTests('groq', 999);
  assert.notStrictEqual(orchestrator.selectBestKey([groqKey], 'groq').key, null);
  orchestrator.setSharedProviderUsesForTests('groq', 1000);
  assert.strictEqual(orchestrator.selectBestKey([groqKey], 'groq').key, null);
  orchestrator.setSharedProviderUsesForTests('groq', 0);
});

// --- M90: Gemini safe-default budget (configurable) + gate surfacing -----
await check('M90: Gemini gate budget is the configured safe default (2 in this test)', () => {
  assert.strictEqual(keyState.geminiDailyBudget(), 2);
  assert.strictEqual(keyState.dailyBudgetFor('gemini'), 2);
  // Negative control: Gemini has NO shared counter — it is per project.
  assert.strictEqual(keyState.isSharedBudgetProvider('gemini'), false);
});

await check('M90/M92: two keys in one project share one budget; the Keys tab says the gate dropped them', async () => {
  await keyState.setProjectId('gemini', GEM_A, 'proj-shared');
  await keyState.setProjectId('gemini', GEM_B, 'proj-shared');
  await keyState.recordKeySuccess('gemini', GEM_A);
  await keyState.recordKeySuccess('gemini', GEM_A);
  assert.strictEqual(await keyState.isProjectOverDailyBudget('gemini', GEM_A), true);
  assert.strictEqual(await keyState.isProjectOverDailyBudget('gemini', GEM_B), true);
  assert.deepStrictEqual(await routerKeys.listRouterKeys('gemini', { unfiltered: true }), []);
  const statuses = await routerKeys.routerKeyStatus(undefined, undefined, { unfiltered: true }); // C03-L8 explicit
  const gemRows = statuses.filter((s) => s.provider === 'gemini');
  assert.ok(gemRows.length >= 2, 'both gemini keys must be listed');
  for (const row of gemRows) {
    assert.strictEqual(row.status, 'limited');
    assert.ok((row.limitLabel || '').includes('gate'), `gate drop must be labelled as the gate, got: ${row.limitLabel ?? ''}`);
  }
});

// --- M91: 401 disables in the primitive ------------------------------------
await check('M91: recordKeyFailure 401 disables the key (no caller disableKey needed)', async () => {
  const view = await keyState.recordKeyFailure('groq', GROQ_A, { status: 401 });
  assert.strictEqual(view.status, 'disabled');
  assert.strictEqual(view.disabledReason, keyState.INVALID_KEY_MESSAGE);
  const stored = await keyState.getKeyState('groq', GROQ_A);
  assert.strictEqual(stored?.status, 'disabled');
});

await check('M91: a later success does NOT resurrect a 401-disabled key', async () => {
  await keyState.recordKeySuccess('groq', GROQ_A);
  assert.strictEqual((await keyState.getKeyState('groq', GROQ_A))?.status, 'disabled');
});

await check('M91: 429 does NOT disable (negative control)', async () => {
  const view = await keyState.recordKeyFailure('groq', GROQ_B, { status: 429, message: 'rate limit' });
  assert.notStrictEqual(view.status, 'disabled');
});

await check('M91: chatOnce 401 moves to the next model instead of aborting', async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (() => {
    calls++;
    if (calls === 1) return Promise.resolve(new Response('invalid key', { status: 401 }));
    return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: 'second model answered' } }] }), { status: 200 }));
  });
  try {
    process.env.FREE_LLM_API_URL = 'https://fake-freellm.example';
    process.env.FREE_LLM_API_KEY = 'fake-key';
    const out = await llm.chatOnce({ internal: true, user: 'hi', chain: ['model-a', 'model-b'] });
    assert.strictEqual(out.model, 'model-b');
    assert.strictEqual(out.text, 'second model answered');
    assert.strictEqual(calls, 2);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.FREE_LLM_API_URL;
    delete process.env.FREE_LLM_API_KEY;
  }
});

// --- M92: projectId on key add ----------------------------------------------
await check('M92: addRouterKey stores the project label; bad labels are rejected by normalizeProjectId', async () => {
  assert.strictEqual(server.normalizeProjectId('proj-1').ok, true);
  assert.strictEqual(server.normalizeProjectId('bad label!').ok, false);
  assert.strictEqual(server.normalizeProjectId(undefined).ok, true);
  const { id } = await routerKeys.addRouterKey('gemini', 'AIzaFAKEGEMINIKEYC', 'proj-added');
  assert.ok(id.startsWith('dashboard-gemini-'));
  assert.strictEqual(await keyState.getProjectId('gemini', 'AIzaFAKEGEMINIKEYC'), 'proj-added');
});

// --- L103: reserve / refund ---------------------------------------------------
await check('L103: two concurrent reserves at 999/1000 — exactly one succeeds', async () => {
  keyState.setProviderDayCountForTests('groq', 999);
  const [a, b] = await Promise.all([
    keyState.reserveDailyUse('groq', GROQ_A),
    keyState.reserveDailyUse('groq', GROQ_B),
  ]);
  assert.strictEqual([a, b].filter(Boolean).length, 1, 'exactly one reserve may succeed at the boundary');
  // R2-P3-S05-L4: GROQ_A was 401-disabled above — a persisted-
  // disabled key must never reserve, so the winner is GROQ_B.
  assert.strictEqual(a, false, 'disabled key must not reserve');
  assert.strictEqual(b, true);
  assert.strictEqual(await keyState.providerUsesToday('groq'), 1000);
  // Refund the winner: the counter goes back to 999.
  await keyState.refundDailyUse('groq', a ? GROQ_A : GROQ_B);
  assert.strictEqual(await keyState.providerUsesToday('groq'), 999);
  keyState.setProviderDayCountForTests('groq', 0);
});

await check('L103: reserve at the budget returns false (negative control)', async () => {
  keyState.setProviderDayCountForTests('groq', 1000);
  assert.strictEqual(await keyState.reserveDailyUse('groq', GROQ_A), false);
  keyState.setProviderDayCountForTests('groq', 0);
});

await check('L103: recordKeySuccess with alreadyReserved does not double-count', async () => {
  keyState.setProviderDayCountForTests('groq', 10);
  // GROQ_B, not GROQ_A: GROQ_A is 401-disabled (R2-P3-S05-L4 gate).
  assert.strictEqual(await keyState.reserveDailyUse('groq', GROQ_B), true);
  assert.strictEqual(await keyState.providerUsesToday('groq'), 11);
  await keyState.recordKeySuccess('groq', GROQ_B, { alreadyReserved: true });
  assert.strictEqual(await keyState.providerUsesToday('groq'), 11);
  keyState.setProviderDayCountForTests('groq', 0);
});

// --- L104: verify counts as a use ----------------------------------------------
await check('L104: a successful verify is recorded as a use', async () => {
  const fakeOk = () => Promise.resolve({ success: true, latencyMs: 1 });
  assert.strictEqual(await server.verifyRouterKey('groq', 'gsk_FAKEVERIFYKEY', fakeOk), true);
  const st = await keyState.getKeyState('groq', 'gsk_FAKEVERIFYKEY');
  assert.strictEqual(st?.usesToday, 1);
  assert.strictEqual(st.totalRequests, 1);
});

await check('L104: a failed verify records no use (negative control)', async () => {
  const fakeFail = () => Promise.resolve({ success: false, latencyMs: 1 });
  assert.strictEqual(await server.verifyRouterKey('groq', 'gsk_FAKEVERIFYKEY2', fakeFail), false);
  const st2 = await keyState.getKeyState('groq', 'gsk_FAKEVERIFYKEY2'); assert.strictEqual(st2?.usesToday ?? 0, 0); assert.strictEqual(st2?.totalRequests ?? 0, 0);
});

// --- H25: exact-only skill lookup + suggestions -------------------------------
await check('H25: inexact names resolve to nothing (no first-substring match)', () => {
  assert.strictEqual(skills.getSkillByName('frontend'), undefined);
  assert.strictEqual(skills.getSkillByName('test'), undefined);
  assert.strictEqual(skills.getSkillByName('code'), undefined);
  assert.strictEqual(skills.getSkillByName(''), undefined);
});

await check('H25: exact names still resolve', () => {
  assert.strictEqual(skills.getSkillByName('frontend-design')?.name, 'frontend-design');
  assert.strictEqual(skills.getSkillByName('Frontend-Design')?.name, 'frontend-design');
});

await check('H25: suggestions list close matches', () => {
  const front = skills.suggestSkills('frontend');
  assert.ok(front.includes('frontend-design'), `expected frontend-design in ${front.join(',')}`);
  assert.ok(front.includes('frontend-developer'), `expected frontend-developer in ${front.join(',')}`);
  const typo = skills.suggestSkills('frontend-desgin');
  assert.ok(typo.includes('frontend-design'), `typo must suggest frontend-design, got ${typo.join(',')}`);
});

// --- M56: SKILL.md pointers all resolve ---------------------------------------
await check('M56: every SKILL.md pointer in the registry resolves on disk', () => {
  const ptr = /server\/agent\/skills\/[A-Za-z0-9_./-]+\/SKILL\.md/g;
  let total = 0;
  const missing: string[] = [];
  for (const s of skills.CODING_SKILLS_REGISTRY) {
    for (const p of (s.instructions || '').match(ptr) || []) {
      total++;
      if (!fs.existsSync(path.join(REPO_ROOT, p))) missing.push(`${s.name} -> ${p}`);
    }
  }
  assert.ok(total >= 600, `expected 600+ pointers, got ${String(total)}`);
  assert.deepStrictEqual(missing, []);
});

// --- M57/M58: word-boundary matching + deduped triggers -----------------------
await check('M57: triggers have no duplicates anywhere in the registry', () => {
  const dupes = skills.CODING_SKILLS_REGISTRY.filter((s) => new Set(s.triggers).size !== s.triggers.length);
  assert.deepStrictEqual(dupes.map((s) => s.name), []);
});

await check('M57: short triggers do not fire on substrings', () => {
  assert.strictEqual(skills.matchesWordBoundary('said again by email', 'ai'), false);
  assert.strictEqual(skills.matchesWordBoundary('build a guide for the suit', 'ui'), false);
  assert.deepStrictEqual(skills.matchSkillsForPrompt('said'), []);
  assert.deepStrictEqual(skills.matchSkillsForPrompt('suit'), []);
});

await check('M58: hyphen-split name parts need word boundaries too', () => {
  assert.strictEqual(skills.matchesWordBoundary('redesigning my site', 'design'), false);
  assert.strictEqual(skills.matchesWordBoundary('web design', 'design'), true);
  assert.strictEqual(skills.matchesWordBoundary('সেলুনের বুকিং সাইট বানাও', 'বুকিং'), true);
});

await check('M57/M58: real prompts still match the right skills', () => {
  const shop = skills.matchSkillsForPrompt('build me a shop website').map((s) => s.name);
  assert.ok(shop.includes('bd-shop-frontend'), `expected bd-shop-frontend in ${shop.join(',')}`);
  const salon = skills.matchSkillsForPrompt('সেলুনের বুকিং সাইট বানাও').map((s) => s.name);
  assert.ok(salon.includes('bd-business-frontend'), `expected bd-business-frontend in ${salon.join(',')}`);
});

// --- M89: persisted OpenRouter pool, counted per served request ---------------
await check('M89: attempts do NOT count toward the pool (negative control)', () => {
  modelChain.resetOpenRouterPoolDayForTests();
  for (let i = 0; i < 5; i++) modelChain.noteModelAttempt('google/gemma-4-31b-it:free');
  assert.strictEqual(modelChain.openRouterPoolCountForTests(), 0);
});

await check('M89: one success + one provider-error response = 2 served requests', () => {
  modelChain.recordModelSuccess('google/gemma-4-31b-it:free');
  assert.strictEqual(modelChain.openRouterPoolCountForTests(), 1);
  modelChain.recordModelFailure('google/gemma-4-31b-it:free', 429, null, 'rate limit');
  assert.strictEqual(modelChain.openRouterPoolCountForTests(), 2);
});

await check('M89: timeout / transport failure does NOT count (no provider response)', () => {
  modelChain.recordModelFailure('google/gemma-4-31b-it:free', 408);
  modelChain.recordModelFailure('google/gemma-4-31b-it:free', undefined);
  assert.strictEqual(modelChain.openRouterPoolCountForTests(), 2);
});

await check('M89: pool count survives a restart (re-read from disk)', () => {
  modelChain.resetOpenRouterPoolDayForTests();
  assert.strictEqual(modelChain.openRouterPoolCountForTests(), 2);
});

// --- H42 + L107: per-agent totals + keyName ------------------------------------
await check('H42: summary byAgent/byAgentPc cover all 30 steps, not just the 10 retained', async () => {
  const turn = usage.newTurnUsage('session-h42');
  for (let i = 0; i < 30; i++) {
    usage.addLlmStep(turn, { kind: 'llm', agent: 'coder', model: 'gemini-4-hydrogen', provider: 'gemini', keyName: 'key-abc', tier: 2, promptTokens: 100, completionTokens: 50, estimated: false });
  }
  const totals = usage.usageTotals(turn);
  usage.recordTurnUsage('session-h42', totals);
  await usage.flushPersistedUsage();
  const summary = await usage.agentUsageSummary();
  assert.strictEqual(summary.byAgent.coder.requests, 30);
  assert.strictEqual(summary.byAgent.coder.tokens, 30 * 150);
  assert.strictEqual(summary.byAgentPc.coder.promptTokens, 30 * 100);
  assert.strictEqual(summary.byAgentPc.coder.completionTokens, 30 * 50);
  const row = summary.turns.find((t) => t.sessionId === 'session-h42');
  assert.ok(row, 'turn row must exist');
  assert.strictEqual(row.steps.length, 10, 'only 10 steps are retained');
  assert.strictEqual(row.byAgent?.coder.tokens, 30 * 150);
  assert.strictEqual(row.byAgentPc?.coder.promptTokens, 30 * 100);
  assert.strictEqual(row.stepsDropped, 20);
});

await check('L107: persisted steps keep keyName', async () => {
  const summary = await usage.agentUsageSummary();
  const row = summary.turns.find((t) => t.sessionId === 'session-h42');
  assert.ok(row?.steps.every((s) => s.keyName === 'key-abc'), 'every retained step must carry keyName');
});

// --- L105 + L106: estimated flag + byKey -----------------------------------------
await check('L105/L106: provider-reported usage is exact and attributed per key', async () => {
  router.setRouterKnownModelsForTests(['gemini-3.5-flash-lite']);
  router.recordRouterUsageForTests('gemini-3.5-flash-lite', 100, 50, 'abcdef123456');
  const summary = await router.routerUsageSummary(true);
  const row = summary.byModel.find((m) => m.model === 'gemini-3.5-flash-lite');
  assert.ok(row, 'model row must exist');
  assert.strictEqual(row.estimated, false);
  const keyRow = summary.byKey.find((k) => k.keyPrefix === 'abcdef123456');
  assert.ok(keyRow, 'byKey must include the serving key');
  assert.strictEqual(keyRow.requests, 1);
});

await check('L105: a stream with no usage chunk is flagged estimated', async () => {
  const sse = 'data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n';
  const upstream = new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  const metered = router.meterStreamUsage('gemini-3.5-flash-lite', { model: 'gemini-3.5-flash-lite', messages: [{ role: 'user', content: 'hi' }] }, upstream, 'abcdef123456');
  await metered.text();
  const summary = await router.routerUsageSummary(true); // C03-M11 owner-only byModel
  const row = summary.byModel.find((m) => m.model === 'gemini-3.5-flash-lite');
  assert.ok(row, 'model row must exist');
  assert.strictEqual(row.estimated, true, 'estimate rows must be flagged, not presented as exact');
});

if (failures.length > 0) {
  console.error(`a20-usage: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`a20-usage: all ${String(checks)} checks passed`);
