// Pass-3 audit slice S01 (turn loop) regression tests.
// Run: npx tsx server/agent/__tests__/test-r2p3-s01-turn-loop.ts
import assert from 'node:assert';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';

const TMP_DIR = await fsp.mkdtemp(path.join(os.tmpdir(), 'wba-r2p3-s01-'));
const CHECKPOINTS_DIR = path.join(TMP_DIR, 'data', 'turn-checkpoints');
await fsp.mkdir(CHECKPOINTS_DIR, { recursive: true });
process.env.NEXUS_TURN_CHECKPOINTS_DIR = CHECKPOINTS_DIR;
process.chdir(TMP_DIR);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const readRepo = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf-8');

const orch = await import('../apiOrchestrator.ts');
const turnState = await import('../turnState.ts');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL: ${name}: ${msg}`);
  }
}

// H1: a job/turnId cancel that landed BEFORE handleOrchestratedChat entry
// is a deliberate cancel of this unique turn — never stale.
await check('H1 pre-entry job cancel is honoured, not cleared as stale', () => {
  const sessionId = 'p3_h1_job';
  const jobId = 'job_p3_h1';
  orch.cancelJobTurn(jobId);
  const snapshot = orch.snapshotTurnCancellation(sessionId, 'turn_p3_h1', jobId);
  const cancelled = orch.clearStaleTurnCancellation(sessionId, 'turn_p3_h1', jobId, snapshot);
  assert.equal(cancelled, true, 'pre-entry job cancel must finalise the turn as cancelled');
  assert.equal(orch.isJobTurnCancelled(jobId), true, 'job flag must survive the stale-clear');
  orch.clearJobTurnCancellation(jobId);
});

await check('H1 pre-entry turnId cancel is honoured, not cleared as stale', () => {
  const sessionId = 'p3_h1_turn';
  const turnId = 'turn_p3_h1_turn';
  orch.cancelTurn(sessionId, turnId);
  const snapshot = orch.snapshotTurnCancellation(sessionId, turnId, undefined);
  const cancelled = orch.clearStaleTurnCancellation(sessionId, turnId, undefined, snapshot);
  assert.equal(cancelled, true);
  orch.clearTurnCancellation(sessionId, turnId);
});

await check('H1 stale session-only stop predating the turn is still cleared', () => {
  const sessionId = 'p3_h1_stale_session';
  orch.cancelTurn(sessionId);
  const snapshot = orch.snapshotTurnCancellation(sessionId, 'turn_p3_new', undefined);
  const cancelled = orch.clearStaleTurnCancellation(sessionId, 'turn_p3_new', undefined, snapshot);
  assert.equal(cancelled, false);
  assert.equal(orch.isTurnCancelled(sessionId), false);
});

await check('H1 session stop re-asserted after entry survives a stale flag', () => {
  const sessionId = 'p3_h1_reassert';
  orch.cancelTurn(sessionId); // stale flag from the previous turn
  const snapshot = orch.snapshotTurnCancellation(sessionId, 'turn_p3_reassert', undefined);
  orch.cancelTurn(sessionId); // user stops THIS turn during identity resolution
  const cancelled = orch.clearStaleTurnCancellation(sessionId, 'turn_p3_reassert', undefined, snapshot);
  assert.equal(cancelled, true, 're-asserted session stop must not be cleared as stale');
  assert.equal(orch.isTurnCancelled(sessionId), true);
  orch.clearTurnCancellation(sessionId);
});

// M1: changedFiles from the precise-edit executors drive mutation tracking;
// skipped/no-op rewrites are not mutations; move source is recorded.
await check('M1 rename/move record every changedFile plus the move source', () => {
  assert.deepEqual(
    orch.toolCallMutation('rename_symbol',
      { success: true, changedFiles: ['src/a.ts', 'src/b.ts', 'src/c.ts'] },
      { File: 'src/a.ts', Symbol: 'x', NewName: 'y' }),
    { mutated: true, files: ['src/a.ts', 'src/b.ts', 'src/c.ts'] },
  );
  const move = orch.toolCallMutation('move_file',
    { success: true, changedFiles: ['src/new.ts', 'src/importer.ts'] },
    { SourcePath: 'src/old.ts', DestinationPath: 'src/new.ts' });
  assert.equal(move.mutated, true);
  assert.deepEqual([...move.files].sort(), ['src/importer.ts', 'src/new.ts', 'src/old.ts']);
  const plainMove = orch.toolCallMutation('move',
    { success: true, from: 'src/old.ts', to: 'src/new.ts' },
    { SourcePath: 'src/old.ts', DestinationPath: 'src/new.ts' });
  assert.deepEqual([...plainMove.files].sort(), ['src/new.ts', 'src/old.ts']);
});

await check('M1 ast_grep_rewrite honours changedFiles and no-ops do not mutate', () => {
  assert.deepEqual(
    orch.toolCallMutation('ast_grep_rewrite',
      { available: true, applied: 3, appliedConfirmed: true, changedFiles: ['projects/s/src/a.ts', 'projects/s/src/b.ts'] },
      { Pattern: 'x', Rewrite: 'y', SearchPath: 'src' }),
    { mutated: true, files: ['projects/s/src/a.ts', 'projects/s/src/b.ts'] },
  );
  // Unconfirmed applied count with candidate files may have changed files.
  assert.equal(orch.toolCallMutation('ast_grep_rewrite',
    { available: true, applied: 0, appliedConfirmed: false, changedFiles: ['projects/s/src/a.ts'] },
    { Pattern: 'x', Rewrite: 'y' }).mutated, true);
  for (const result of [
    { available: false, skipped: true, applied: 0, changedFiles: [] },
    { available: true, skipped: true, applied: 0, changedFiles: [] },
    { available: true, applied: 0, changedFiles: [] },
  ]) {
    assert.deepEqual(
      orch.toolCallMutation('ast_grep_rewrite', result, { Pattern: 'x', Rewrite: 'y' }),
      { mutated: false, files: [] },
      `no-op rewrite must not mutate: ${JSON.stringify(result)}`,
    );
  }
});

await check('M1 importer reads stale after a rename (read cache)', () => {
  const cache = orch.createInTurnReadCache('p3sess');
  const readArgs = { AbsolutePath: 'src/importer.ts' };
  cache.set('view_file', readArgs, { content: 'old import' });
  assert.ok(cache.get('view_file', readArgs), 'pre-rename read is cached');
  cache.noteMutation('rename_symbol',
    { success: true, changedFiles: ['src/a.ts', 'src/importer.ts'] },
    { File: 'src/a.ts', Symbol: 'x', NewName: 'y' });
  assert.equal(cache.get('view_file', readArgs), null, 'importer read must stale after rename');
});

// M2: persisted tool-call arguments are never truncated mid-JSON, and a
// restored tail is sanitised even when it starts with a system message.
await check('M2 large tool arguments persist as valid JSON', () => {
  const bigArgs = JSON.stringify({ TargetFile: 'src/App.tsx', CodeContent: 'x'.repeat(9000) });
  const tail = orch.openAiTailForCheckpoint([
    { role: 'system', content: 'SYS' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function' as const, function: { name: 'write_to_file', arguments: bigArgs } }] },
    { role: 'tool', content: 'written', tool_call_id: 'c1' },
  ]);
  const persisted = tail[0].tool_calls?.[0].function.arguments ?? '';
  assert.doesNotThrow(() => JSON.parse(persisted), 'persisted arguments must be valid JSON');
  const restored = orch.sanitizeRestoredOpenAiTail(tail);
  assert.deepEqual(restored.map((m) => m.role), ['assistant', 'tool']);
  assert.doesNotThrow(() => JSON.parse(restored[0].tool_calls?.[0].function.arguments ?? ''));
});

await check('M2 legacy truncated arguments are repaired on restore', () => {
  const restored = orch.sanitizeRestoredOpenAiTail([
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function' as const, function: { name: 'write_to_file', arguments: '{"TargetFile":"a.ts","CodeContent":"xxxx' } }] },
    { role: 'tool', content: 'written', tool_call_id: 'c1' },
  ]);
  assert.deepEqual(restored.map((m) => m.role), ['assistant', 'tool']);
  assert.doesNotThrow(() => JSON.parse(restored[0].tool_calls?.[0].function.arguments ?? ''));
});

await check('M2 restored-tail sanitiser runs for system-headed tails (wired)', () => {
  const src = readRepo('server/agent/apiOrchestrator.ts');
  assert.match(src, /openAiTailRestored/, 'restored tails must be marked so the sanitiser always runs');
  // A system-headed tail with an orphaned tool message sanitises clean.
  const restored = orch.sanitizeRestoredOpenAiTail([
    { role: 'system', content: 'handoff note' },
    { role: 'tool', content: 'orphan', tool_call_id: 'gone' },
    { role: 'user', content: 'continue' },
  ]);
  assert.deepEqual(restored.map((m) => m.role), ['system', 'user']);
});

// M3: a job whose session is busy is re-queued, not failed; other sessions
// are not blocked behind it. A stuck turn can be force-finalised so the
// session is usable again, and its late settle cannot clobber the new turn.
await check('M3 force-finalised stuck turn frees the session', async () => {
  const sessionId = 'p3_m3_session';
  const stuck = turnState.createActiveTurn({
    sessionId, ownerKey: 'legacy', mode: 'general', prompt: 'hung job', jobId: 'job_p3_m3',
  });
  const force = (turnState as unknown as Record<string, unknown>).forceFinalizeStuckTurn;
  assert.equal(typeof force, 'function', 'forceFinalizeStuckTurn must exist');
  const did = await (force as (s: string, j: string, e: string) => Promise<boolean>)(
    sessionId, 'job_p3_m3', 'Job turn timed out',
  );
  assert.equal(did, true);
  assert.equal(turnState.getActiveTurnForSession(sessionId), null, 'session must be free');
  const next = turnState.createActiveTurn({
    sessionId, ownerKey: 'legacy', mode: 'general', prompt: 'next turn',
  });
  await turnState.saveTurnCheckpoint(next.record);
  // The hung turn finally wakes and settles: it must not clobber the new
  // turn's registry slot or checkpoint.
  turnState.emitTurnEvent(stuck, { type: 'text', text: 'late hung output' });
  await turnState.finalizeActiveTurn(stuck, { status: 'cancelled' });
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(turnState.getActiveTurnForSession(sessionId)?.record.turnId, next.record.turnId);
  const onDisk = await turnState.loadTurnCheckpoint(sessionId);
  assert.equal(onDisk?.turnId, next.record.turnId, 'late hung save must not clobber the new checkpoint');
  await turnState.finalizeActiveTurn(next, { status: 'done' });
});

await check('M3 pump re-queues a session-busy job instead of failing it', async () => {
  const jobs = await import('../jobs.ts');
  const calls: string[] = [];
  let busyAttempts = 0;
  jobs.startJobWorker(async (job) => {
    calls.push(job.sessionId);
    if (job.sessionId === 'p3_m3_busy' && busyAttempts++ === 0) {
      throw new Error('A turn is already running for this session (turn turn_x); wait for it to finish or stop it before starting another.');
    }
    return { summary: `done ${job.sessionId}` };
  });
  const busy = await jobs.createJob('busy session job', 'p3_m3_busy', null, null);
  const other = await jobs.createJob('other session job', 'p3_m3_other', null, null);
  const deadline = Date.now() + 15_000;
  let busyNow = await jobs.getJob(busy.id);
  let otherNow = await jobs.getJob(other.id);
  while (Date.now() < deadline && (busyNow?.status !== 'done' || otherNow?.status !== 'done')) {
    await new Promise((r) => setTimeout(r, 100));
    busyNow = await jobs.getJob(busy.id);
    otherNow = await jobs.getJob(other.id);
  }
  assert.equal(otherNow?.status, 'done', 'other-session job must not be blocked');
  assert.equal(busyNow?.status, 'done', `session-busy job must be re-queued and later done, got ${String(busyNow?.status)} (${String(busyNow?.error)})`);
  assert.ok(calls.indexOf('p3_m3_other') < calls.lastIndexOf('p3_m3_busy'), 'other job runs before the busy retry');
});

// L1: granted extensions do not inflate a fresh follow-up turn.
await check('L1 extensions do not leak into a fresh turn budget', () => {
  const cp = orch.newTurnCheckpoint();
  cp.roundExtensions = 4;
  cp.roundsCompleted = 0;
  // A04-L3: extensions granted pre-stream are honoured; fresh turns
  // never carry them because restore is restart-only (checked below).
  assert.equal(orch.remainingRounds(false, cp), 24);
  cp.roundsCompleted = 17;
  assert.equal(orch.remainingRounds(false, cp), 7, 'same-turn resume keeps granted extensions');
  const src = readRepo('server/agent/apiOrchestrator.ts');
  const restoreIdx = src.indexOf('turnCheckpoint.roundExtensions =');
  const resumeIdx = src.indexOf('if (req.resumeFromRestart) {', restoreIdx - 2000);
  assert.ok(restoreIdx > 0 && resumeIdx > 0 && resumeIdx < restoreIdx,
    'roundExtensions restore must sit under resumeFromRestart');
});

// L2: finalize does not wait on the cloud write; the finished turn's flag
// clear cannot wipe a newer turn's session Stop.
await check('L2 finalize settles without awaiting a hung cloud save', async () => {
  let releaseCloud!: () => void;
  const cloudGate = new Promise<void>((r) => { releaseCloud = r; });
  let cloudSaves = 0;
  turnState.setDurableTurnStore({
    load: async () => null,
    save: async () => { cloudSaves += 1; await cloudGate; },
    delete: async () => {},
    list: async () => [],
  });
  try {
    const turn = turnState.createActiveTurn({
      sessionId: 'p3_l2_session', ownerKey: 'legacy', mode: 'general', prompt: 'cloud hang',
    });
    const settled = await Promise.race([
      turnState.finalizeActiveTurn(turn, { status: 'done' }).then(() => 'settled' as const),
      new Promise<'hung'>((r) => setTimeout(() => r('hung'), 3000)),
    ]);
    assert.equal(settled, 'settled', 'finalize must not wait for the cloud write');
    const onDisk = await turnState.loadTurnCheckpoint('p3_l2_session');
    assert.equal(onDisk?.status, 'done', 'disk half is durable before finalize settles');
  } finally {
    releaseCloud();
    const flush = (turnState as unknown as Record<string, unknown>).flushTurnCheckpointCloudWrites;
    if (typeof flush === 'function') await (flush as () => Promise<void>)();
    turnState.setDurableTurnStore(null);
  }
  assert.ok(cloudSaves >= 1, 'cloud save is still enqueued');
});

await check('L2 finished-turn clear keeps a newer turn session Stop', async () => {
  const sessionId = 'p3_l2_stop';
  const newer = turnState.createActiveTurn({
    sessionId, ownerKey: 'legacy', mode: 'general', prompt: 'newer turn',
  });
  orch.cancelTurn(sessionId); // Stop aimed at the newer turn
  const clear = (orch as unknown as Record<string, unknown>).clearTurnCancellationForFinishedTurn;
  assert.equal(typeof clear, 'function', 'clearTurnCancellationForFinishedTurn must exist');
  (clear as (s: string, t: string, j?: string) => void)(sessionId, 'turn_p3_old', 'job_p3_old');
  assert.equal(orch.isTurnCancelled(sessionId), true, 'newer turn Stop must survive');
  await turnState.finalizeActiveTurn(newer, { status: 'cancelled' });
  (clear as (s: string, t: string, j?: string) => void)(sessionId, newer.record.turnId, undefined);
  assert.equal(orch.isTurnCancelled(sessionId), false, 'own finish clears the flag');
});

// L3: a second detached turn does not displace the running first turn in
// the by-session registry.
await check('L3 second detached turn does not displace the running first', async () => {
  const sessionId = 'p3_l3_session';
  // No keys are configured in this test process: turns settle as error,
  // but the first is still running synchronously after start.
  const first = orch.startDetachedChatTurn({ messages: [{ role: 'user', parts: [{ text: 'hi' }] }], mode: 'general', sessionId, pairingId: null });
  const second = orch.startDetachedChatTurn({ messages: [{ role: 'user', parts: [{ text: 'hi again' }] }], mode: 'general', sessionId, pairingId: null });
  assert.equal(first.status, 'running');
  assert.equal(
    orch.getDetachedTurnForSession(sessionId)?.turnId, first.turnId,
    'by-session entry must stay on the running first turn',
  );
  await Promise.all([first.promise, second.promise]);
  assert.notEqual(second.status, 'running');
  orch.clearTurnCancellation(sessionId);
});

console.log(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length > 0) {
  console.error(`FAILURES:\n${failures.join('\n')}`);
  process.exit(1);
}
