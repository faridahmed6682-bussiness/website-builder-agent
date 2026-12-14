// AUDIT PASS2 F7b (B13 server side) — status dedupe, duplicate
// check, hint, secrets missing-id, agent-usage googleSub scope.
// Run: npx tsx server/agent/__tests__/test-audit-pass2-f7b-keys.ts
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-pass2-f7b-'));
process.chdir(TMP_DIR);

const GEM = `AIza${'A'.repeat(31)}WXYZ`;
const GROQ = `gsk_${'B'.repeat(40)}`;
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
delete process.env.GEMINI_API_KEY;
delete process.env.GROQ_API_KEY;
delete process.env.OPENROUTER_API_KEY;
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';

// Same Gemini value in secrets + dashboard stores; a secrets
// entry with no id at all.
fs.mkdirSync(path.join(TMP_DIR, 'data'), { recursive: true });
fs.writeFileSync(path.join(TMP_DIR, 'data', 'router-keys.json'), JSON.stringify([
  { provider: 'gemini', key: GEM, id: 'dashboard-gemini-1', addedBy: 'pair-test' },
]));
fs.writeFileSync(path.join(TMP_DIR, '.secrets.json'), JSON.stringify([
  { provider: 'gemini', apiKey: GEM, name: 'dup secrets', addedBy: 'pair-test' },
  { provider: 'groq', apiKey: GROQ, name: 'no id groq', addedBy: 'pair-test' },
]));
const usageRow = (sessionId: string, googleSub?: string) => ({
  sessionId,
  owner: 'legacy',
  ...(googleSub ? { googleSub } : {}),
  startedAt: 1, endedAt: 2, requests: 1, promptTokens: 1,
  completionTokens: 1, totalTokens: 2, estimated: false,
  toolCalls: 0, directServed: false, steps: [],
});
fs.writeFileSync(path.join(TMP_DIR, 'data', 'agent-usage.json'), JSON.stringify([
  usageRow('s-a', 'uid-a'),
  usageRow('s-b', 'uid-b'),
  usageRow('s-legacy'),
]));

const routerKeys = await import('../../router/keys.ts');
const usage = await import('../usage.ts');

let passed = 0;
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  await fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

// B13-M3: one row per provider+value, deletable dashboard row wins.
await check('routerKeyStatus dedupes same value across stores', async () => {
  const list = await routerKeys.routerKeyStatus('pair-test', null);
  const gemini = list.filter((k) => k.provider === 'gemini');
  assert.strictEqual(gemini.length, 1);
  assert.strictEqual(gemini[0].source, 'dashboard');
  // B13-L2: hint distinguishes rows, never the value.
  assert.strictEqual(gemini[0].hint, '…WXYZ');
  assert.ok(!JSON.stringify(list).includes(GEM));
  // B13-M3: missing secrets id synthesised, ids unique + non-empty.
  const ids = list.map((k) => k.id);
  assert.ok(ids.every((id) => id !== ''));
  assert.strictEqual(new Set(ids).size, ids.length);
  assert.ok(list.some((k) => k.provider === 'groq' && k.id.startsWith('secrets-groq-')));
});

// B13-M1: duplicate detected before any verify.
await check('isRouterKeyDuplicate sees visible stores only', async () => {
  assert.strictEqual(await routerKeys.isRouterKeyDuplicate('gemini', GEM, 'pair-test', null), true);
  assert.strictEqual(await routerKeys.isRouterKeyDuplicate('groq', GROQ, 'pair-test', null), true);
  assert.strictEqual(await routerKeys.isRouterKeyDuplicate('gemini', `AIza${'Z'.repeat(35)}`, 'pair-test', null), false);
});

// B13-M8: signed-in usage scoped to the account's stamped turns.
await check('agentUsageSummary googleSub scope', async () => {
  const a = await usage.agentUsageSummary('legacy', 'uid-a');
  assert.deepStrictEqual(a.turns.map((t) => t.sessionId), ['s-a']);
  const all = await usage.agentUsageSummary('legacy');
  assert.strictEqual(all.turnCount, 3);
});

console.log(`\n${String(passed)} checks passed`);
