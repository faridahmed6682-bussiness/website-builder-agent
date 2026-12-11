// R2 M1 — agentUsageSummary must use ownerMatches, not strict equality.
//
// Run: npx tsx server/agent/__tests__/test-r2-memory-usage.ts
// Exit 0 on pass, non-zero on failure.
//
// A turn persisted before pairing stamps (or from the legacy browser)
// is stamped owner 'legacy'. A re-paired owner pairing must still see
// that history — the same strict-vs-ownerMatches bug R1 fixed for facts
// (H3) and status counts (L2), in the one place it was not fixed.
// Temp cwd (data/ writes stay out of the real repo), no live APIs.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r2-memory-usage-'));
process.chdir(tmp);

const usage = await import('../usage.ts');
const { claimSession } = await import('../sessionOwnership.ts');
const { registerPairing, resetPairingRegistryForTests, setPairingRegistryMirrorForTests } =
  await import('../pairingRegistry.ts');

// No cloud mirror in this test — the registry is file-only under tmp.
setPairingRegistryMirrorForTests(null);
resetPairingRegistryForTests();
// First registration claims ownership; the second pairing is foreign.
registerPairing('pairing-owner');
registerPairing('pairing-b');

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    console.log(`  FAIL: ${name}`);
  }
}

function recordTurn(sessionId: string, tokens: number): void {
  const turn = usage.newTurnUsage(sessionId);
  usage.addLlmStep(turn, {
    kind: 'llm',
    agent: 'coder',
    model: 'gemini-3.5-flash-lite',
    provider: 'gemini',
    tier: 1,
    promptTokens: tokens,
    completionTokens: 0,
    estimated: false,
  });
  usage.recordTurnUsage(sessionId, usage.usageTotals(turn));
}

await check('R2 M1: a re-paired owner pairing sees legacy + own usage, not a foreign pairing\u2019s', async () => {
  // Legacy turn: unclaimed session, stamped owner 'legacy' at persist.
  recordTurn('session-legacy', 100);
  // Owner-pairing turn: session claimed for the re-paired owner.
  claimSession('session-owner', 'pairing-owner');
  recordTurn('session-owner', 200);
  // Foreign turn: session claimed for the second pairing.
  claimSession('session-foreign', 'pairing-b');
  recordTurn('session-foreign', 400);
  await usage.flushPersistedUsage();

  const owner = await usage.agentUsageSummary('pairing-owner');
  const ownerIds = owner.turns.map((t) => t.sessionId);
  assert.ok(ownerIds.includes('session-legacy'), 'owner pairing must see the legacy turn');
  assert.ok(ownerIds.includes('session-owner'), 'owner pairing must see its own turn');
  assert.ok(!ownerIds.includes('session-foreign'), 'owner pairing must not see the foreign turn');
  assert.strictEqual(owner.totalTokens, 300, `owner total must be 100 + 200, got ${String(owner.totalTokens)}`);

  const foreign = await usage.agentUsageSummary('pairing-b');
  const foreignIds = foreign.turns.map((t) => t.sessionId);
  assert.deepStrictEqual(foreignIds, ['session-foreign'], 'foreign pairing must see only its own turn');
  assert.strictEqual(foreign.totalTokens, 400, `foreign total must be 400, got ${String(foreign.totalTokens)}`);

  const legacy = await usage.agentUsageSummary('legacy');
  const legacyIds = legacy.turns.map((t) => t.sessionId);
  // R2-P3-S16-M1: the owner pool is symmetric — the owner pairing's
  // claim is recorded into the shared legacy pool, so the legacy
  // caller sees the owner turn too (never the foreign turn).
  assert.deepStrictEqual([...legacyIds].sort(), ['session-legacy', 'session-owner'], 'legacy caller must see the legacy + owner-pool turns');
  assert.strictEqual(legacy.totalTokens, 300, `legacy total must be 100 + 200, got ${String(legacy.totalTokens)}`);

  const all = await usage.agentUsageSummary();
  assert.strictEqual(all.turnCount, 3, `unfiltered summary must hold all 3 turns, got ${String(all.turnCount)}`);
});

console.log(`\nr2-memory-usage: ${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length > 0) {
  for (const f of failures) console.log(`  FAILED: ${f}`);
  process.exitCode = 1;
}
fs.rmSync(tmp, { recursive: true, force: true });
