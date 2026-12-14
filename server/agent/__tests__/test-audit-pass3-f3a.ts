// Audit Pass 3 group F3a regression tests (C04 + C09).
// Run: npx tsx server/agent/__tests__/test-audit-pass3-f3a.ts
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-f3a-'));
await fs.promises.mkdir(path.join(tmpDir, 'projects'), { recursive: true });
await fs.promises.mkdir(path.join(tmpDir, 'data', 'turn-checkpoints'), { recursive: true });
process.env.NODE_ENV = 'test';
process.env.TURN_MAX_CONCURRENT = '3';
process.env.NEXUS_TURN_CHECKPOINTS_DIR = path.join(tmpDir, 'data', 'turn-checkpoints');
process.chdir(tmpDir);

const orch = await import('../apiOrchestrator.ts');
const jobsMod = await import('../jobs.ts');
const identity = await import('../turnIdentity.ts');

const failures: string[] = [];
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); console.log(`ok - ${name}`); }
  catch (e) { failures.push(name); console.error(`FAIL - ${name}:`, e instanceof Error ? e.message : e); }
}

await check('C04-H1 deadlock: inherited sub-turn completes at semaphore cap', async () => {
  // Fill all 3 slots with parent holders.
  for (let i = 0; i < 3; i++) assert.equal(await orch.acquireTurnSlotForTests(false), true);
  assert.equal(orch.turnSemaphoreStatsForTests().running, 3);
  // A non-inheriting 4th acquire queues (does not resolve).
  let fourthResolved = false;
  const fourth = orch.acquireTurnSlotForTests(false).then((v) => { fourthResolved = true; return v; });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(fourthResolved, false, '4th acquire must queue at cap');
  // The repo-work sub-turn inherits: predicate true, runs immediately.
  assert.equal(orch.shouldInheritTurnSlot({ turnSlotHeld: true, turnSlotDepth: 1 }), true);
  assert.equal(orch.shouldInheritTurnSlot({ turnSlotHeld: true, turnSlotDepth: 99 }), false, 'depth cap refuses inheritance');
  assert.equal(orch.shouldInheritTurnSlot({}), false);
  const subResult = await Promise.race([
    (async () => {
      if (!orch.shouldInheritTurnSlot({ turnSlotHeld: true, turnSlotDepth: 1 })) {
        await orch.acquireTurnSlotForTests(false);
      }
      return 'sub-turn done';
    })(),
    new Promise<string>((_, rej) => setTimeout(() => rej(new Error('sub-turn deadlocked at cap')), 2000)),
  ]);
  assert.equal(subResult, 'sub-turn done');
  // Release parents; queued 4th then acquires.
  orch.releaseTurnSlotForTests(); orch.releaseTurnSlotForTests(); orch.releaseTurnSlotForTests();
  assert.equal(await fourth, true);
  orch.releaseTurnSlotForTests();
  assert.equal(orch.turnSemaphoreStatsForTests().running, 0);
});

await check('C04-H2 watchdog: post-cancel progress cannot defeat hung check', () => {
  const t0 = 1_000_000;
  // Progress 1 min after cancel, then silence: fires at 2 min after last progress.
  assert.equal(orch.watchdogShouldForceFinalize({ nowMs: t0 + 179_000, cancelSeenAtMs: t0, lastProgressMs: t0 + 60_000 }), null);
  assert.equal(orch.watchdogShouldForceFinalize({ nowMs: t0 + 181_000, cancelSeenAtMs: t0, lastProgressMs: t0 + 60_000 }), 'hung-after-cancel');
  // Continuous progress: 5-min cap fires anyway.
  assert.equal(orch.watchdogShouldForceFinalize({ nowMs: t0 + 301_000, cancelSeenAtMs: t0, lastProgressMs: t0 + 300_000 }), 'hung-after-cancel');
  // No cancel, 60-min no-progress leg.
  assert.equal(orch.watchdogShouldForceFinalize({ nowMs: t0 + 61 * 60_000, cancelSeenAtMs: 0, lastProgressMs: t0 }), 'hung-no-progress');
  assert.equal(orch.watchdogShouldForceFinalize({ nowMs: t0 + 1000, cancelSeenAtMs: 0, lastProgressMs: t0 }), null);
});

await check('C04-H2 quarantine: session blocked until release', () => {
  assert.equal(orch.isTurnSessionQuarantined('sess-q'), false);
  const release = orch.quarantineTurnSession('sess-q');
  assert.equal(orch.isTurnSessionQuarantined('sess-q'), true);
  release(); release();
  assert.equal(orch.isTurnSessionQuarantined('sess-q'), false);
});

await check('C04-M7 tool dispatch race settles on timeout', async () => {
  const slow = new Promise<string>((r) => setTimeout(() => r('late'), 200));
  const raced = await orch.raceToolDispatch(slow, 30);
  assert.equal(raced.timedOut, true);
  const fast = await orch.raceToolDispatch(Promise.resolve('ok'), 1000);
  assert.deepEqual(fast, { timedOut: false, value: 'ok' });
  assert.equal(orch.MAX_TOOL_CALLS_PER_BATCH, 16);
});

await check('C04-L1 Gemini write-arg elision', () => {
  const big = 'x'.repeat(2000);
  const contents = [
    { role: 'model', parts: [{ functionCall: { name: 'write_to_file', args: { TargetFile: 'a.ts', CodeContent: big } } }] },
    { role: 'model', parts: [{ functionCall: { name: 'view_file', args: { AbsolutePath: 'a.ts' } } }] },
  ];
  orch.elideGeminiWriteArgs(contents);
  const args = (contents[0].parts[0] as { functionCall: { args: Record<string, unknown> } }).functionCall.args;
  assert.equal(args._elided, true);
  assert.equal(args.TargetFile, 'a.ts');
  assert.equal(JSON.stringify(contents).includes(big), false);
});

await check('C04-M8 identity replace: earlier child keeps preliminary identity', async () => {
  await identity.runWithTurnIdentity({ ownerKey: 'pairing-a', googleSub: null, isOwnerOrAdmin: false }, async () => {
    const early = (async () => {
      await new Promise((r) => setTimeout(r, 30));
      return identity.currentTurnIdentity();
    })();
    identity.updateTurnIdentity({ googleSub: 'uid-1', isOwnerOrAdmin: true });
    const late = identity.currentTurnIdentity();
    assert.equal(late?.googleSub, 'uid-1');
    const earlyIdentity = await early;
    assert.equal(earlyIdentity?.googleSub, null, 'child spawned before resolution keeps fail-closed identity');
    assert.equal(earlyIdentity?.isOwnerOrAdmin, false);
  });
});

await check('C09-M3 jobs cloud snapshot byte budget keeps live rows', () => {
  const big = 'y'.repeat(50_000);
  const mk = (id: string, status: string, at: number) => ({
    id, prompt: 'p', sessionId: 's', status, createdAt: at, updatedAt: at,
    summary: big, filesChanged: Array.from({ length: 200 }, (_, i) => `f${String(i)}.ts`),
  }) as never;
  const list = [mk('live', 'working', 100), ...Array.from({ length: 30 }, (_, i) => mk(`done-${String(i)}`, 'done', i))];
  const snap = jobsMod.jobsSnapshotForCloud(list, 200_000);
  assert.ok(Buffer.byteLength(JSON.stringify(snap), 'utf8') <= 200_000, 'snapshot within budget');
  assert.ok(snap.some((j: { id: string }) => j.id === 'live'), 'live row preserved');
});

await check('C04-H3 same-account checkpoint eligible; rounds-only is not progress', () => {
  const prior = { ownerKey: 'pairing-old', googleSub: 'uid-9', status: 'exhausted' };
  assert.equal(orch.checkpointResumeEligible(prior, 'pairing-new', 'uid-9'), true, 'same account, new pairing resumes');
  assert.equal(orch.checkpointResumeEligible(prior, 'pairing-new', 'uid-other'), false);
  assert.equal(orch.checkpointResumeEligible(prior, 'pairing-old', null), true);
  assert.equal(orch.checkpointHasFileProgress({ checkpoint: { mutatedFiles: [] } }), false);
  assert.equal(orch.checkpointHasFileProgress({ pendingFiles: ['a.ts'] }), true);
  assert.equal(orch.checkpointHasFileProgress({ checkpoint: { planCompleted: true } }), true);
});

await check('C04-M1 owner queue cap reserves visitor lane', () => {
  assert.ok(orch.MAX_QUEUED_DETACHED_TURNS_OWNER_TOTAL < orch.MAX_QUEUED_DETACHED_TURNS);
});

if (failures.length) { console.error(`${String(failures.length)} failures`); process.exit(1); }
console.log('all f3a checks passed');
