// Pass-3 audit round 2, slice 03 L4: attempt counted before the daily-use
// reserve — a budget-exhausted reserve still counted a phantom attempt.
//
// Run: npx tsx server/agent/__tests__/test-r2p3-s03-l4-reserve.ts
// GEMINI_DAILY_BUDGET=1 (read at keyState import) + two concurrent calls:
// both list keys while the budget is free, the reserves serialise, one
// wins and hangs in the provider fetch, the other's reserves all return
// false (budget exhausted) without any provider contact — its model must
// record ZERO attempts. Pre-fix it recorded one per key.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = process.cwd();
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-r2p3-s03-l4-'));
process.chdir(TMP_DIR);

const GEM_A = `AIza${'A'.repeat(35)}`;
// ONE key: the Gemini daily budget governs per project unit, so two env
// keys would each hold their own budget of 1 and both calls would send.
process.env.GEMINI_API_KEYS = GEM_A;
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GEMINI_DAILY_BUDGET = '1';
delete process.env.GEMINI_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;
process.env.GITHUB_TOKEN = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';

const llm = await import('../llmClient.ts');
const modelChain = await import('../modelChain.ts');

modelChain.setCatalogIdsForTests(['gemini-3.8-flash', 'gemini-3.6-flash']);
modelChain.clearModelUsageForTests('gemini-3.8-flash');
modelChain.clearModelUsageForTests('gemini-3.6-flash');

const realFetch = globalThis.fetch;
const fetchedModels: string[] = [];
let releaseWinner!: () => void;
const winnerGate = new Promise<void>((resolve) => { releaseWinner = resolve; });
globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
  let model = '';
  try {
    const parsed: unknown = JSON.parse(init?.body ?? '{}');
    if (parsed && typeof parsed === 'object' && 'model' in parsed) model = String((parsed as { model: unknown }).model);
  } catch { /* keep '' */ }
  fetchedModels.push(model);
  await winnerGate;
  return new Response(
    JSON.stringify({ choices: [{ message: { content: `from-${model}` } }], usage: { prompt_tokens: 3, completion_tokens: 2 } }),
    { status: 200, headers: { 'Content-Type': 'application/json' } });
}) as typeof fetch;

const callA = llm.chatOnce({ internal: true, user: 'hi', chain: ['gemini-3.8-flash'], timeoutMs: 30000 });
const callB = llm.chatOnce({ internal: true, user: 'hi', chain: ['gemini-3.6-flash'], timeoutMs: 30000 });
// One settles (the budget loser throws) while the winner hangs in fetch.
const first = await Promise.race([
  callA.then(() => 'A' as const, () => 'A' as const),
  callB.then(() => 'B' as const, () => 'B' as const),
]);
const loserModel = first === 'A' ? 'gemini-3.8-flash' : 'gemini-3.6-flash';
const winnerModel = first === 'A' ? 'gemini-3.6-flash' : 'gemini-3.8-flash';
releaseWinner();
const settled = await Promise.allSettled([callA, callB]);
globalThis.fetch = realFetch;
// Read attempt counts BEFORE dropping the test catalog — peekUsage
// resolves an uncatalogued id to the shared 'unknown' bucket.
const loserAttempts = modelChain.modelAttemptCountForTests(loserModel);
const winnerAttempts = modelChain.modelAttemptCountForTests(winnerModel);
modelChain.setCatalogIdsForTests(null);
delete process.env.GEMINI_DAILY_BUDGET;

const failures: string[] = [];
if (!fetchedModels.includes(winnerModel)) failures.push(`winner ${winnerModel} was never fetched (got ${fetchedModels.join(',')})`);
if (fetchedModels.includes(loserModel)) failures.push(`loser ${loserModel} reached the provider despite the exhausted budget`);
if (loserAttempts !== 0) failures.push(`budget-exhausted model ${loserModel} recorded ${String(loserAttempts)} phantom attempt(s), expected 0`);
if (winnerAttempts !== 1) failures.push(`winner ${winnerModel} recorded ${String(winnerAttempts)} attempt(s), expected 1`);
if (settled.filter((s) => s.status === 'fulfilled').length !== 1) failures.push('exactly one concurrent call must succeed');

// The reserve-false window itself is a race the listing filter usually
// closes first (above), so pin the ordering structurally too: attempt
// accounting must sit AFTER the reserve await in the key loop, or an
// abort/budget exit inside the reserve window counts a phantom attempt.
const routerSrc = fs.readFileSync(path.join(REPO_ROOT, 'server/router/index.ts'), 'utf-8');
const reserveAt = routerSrc.indexOf('const reserved = await reserveDailyUseSafe(');
const attemptAt = routerSrc.indexOf('noteModelAttempt(model, key.id, healthNs)'); // C03-M1 namespace arg
const attemptedAt = routerSrc.indexOf('attemptedAnyKey = true;');
if (!(reserveAt >= 0 && attemptAt > reserveAt)) failures.push('noteModelAttempt must run after the daily-use reserve');
if (!(reserveAt >= 0 && attemptedAt > reserveAt)) failures.push('attemptedAnyKey must be set after the daily-use reserve');

if (failures.length) {
  console.error(`FAIL ${String(failures.length)} checks (r2p3-s03 L4):`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log('PASS r2p3-s03 L4 reserve-window attempt counting');
