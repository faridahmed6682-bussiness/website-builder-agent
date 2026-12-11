// Pass-2 audit slice S01 (turn loop) regression tests.
// Run: npx tsx server/agent/__tests__/test-r2p2-s01-turn-loop.ts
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

const TMP_DIR = await fsp.mkdtemp(path.join(os.tmpdir(), 'wba-r2p2-s01-'));
const CHECKPOINTS_DIR = path.join(TMP_DIR, 'data', 'turn-checkpoints');
await fsp.mkdir(CHECKPOINTS_DIR, { recursive: true });
process.env.NEXUS_TURN_CHECKPOINTS_DIR = CHECKPOINTS_DIR;
process.chdir(TMP_DIR);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const readRepo = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf-8');

const orch = await import('../apiOrchestrator.ts');
const loop = await import('../agentLoop.ts');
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

// H1: a cancel landing after turn entry (pre-registration) survives the
// fresh-turn clear; a stale cancel from before entry is cleared.
await check('H1 pre-registration cancel survives clear-at-start', () => {
  const sessionId = 's01_h1_session';
  const turnId = 'turn_s01_h1';
  const jobId = 'job_s01_h1';
  const snapshot = orch.snapshotTurnCancellation(sessionId, turnId, jobId);
  orch.cancelTurn(sessionId, turnId);
  orch.cancelJobTurn(jobId);
  const cancelled = orch.clearStaleTurnCancellation(sessionId, turnId, jobId, snapshot);
  assert.equal(cancelled, true);
  assert.equal(orch.isTurnCancelledFor({ sessionId, turnId, jobId }), true);
  orch.clearTurnCancellation(sessionId, turnId);
  orch.clearJobTurnCancellation(jobId);
});

await check('H1 stale cancel predating the turn is cleared', () => {
  // R2-P3-S01-H1 (stricter): only the SESSION flag can be stale. A
  // turnId/jobId flag predating entry is a deliberate cancel of this
  // unique turn (job cancel / revoke while the pump was starting it)
  // and must be honoured, never cleared.
  const sessionId = 's01_h1_stale';
  orch.cancelTurn(sessionId);
  const snapshot = orch.snapshotTurnCancellation(sessionId, 'turn_s01_h1_new', 'job_s01_h1_new');
  const cancelled = orch.clearStaleTurnCancellation(sessionId, 'turn_s01_h1_new', 'job_s01_h1_new', snapshot);
  assert.equal(cancelled, false);
  assert.equal(orch.isTurnCancelledFor({ sessionId, turnId: 'turn_s01_h1_new', jobId: 'job_s01_h1_new' }), false);

  const turnId = 'turn_s01_h1_stale';
  const jobId = 'job_s01_h1_stale';
  orch.cancelTurn(sessionId, turnId);
  orch.cancelJobTurn(jobId);
  const snapshot2 = orch.snapshotTurnCancellation(sessionId, turnId, jobId);
  assert.equal(orch.clearStaleTurnCancellation(sessionId, turnId, jobId, snapshot2), true);
  assert.equal(orch.isTurnCancelledFor({ sessionId, turnId, jobId }), true);
  orch.clearTurnCancellation(sessionId, turnId);
  orch.clearJobTurnCancellation(jobId);
});

await check('H1 abort signal polls the turnId flag', async () => {
  const turnId = 'turn_s01_h1_abort';
  const { signal, dispose } = orch.makeTurnAbortSignal('s01_h1_abort_session', 60_000, undefined, turnId);
  try {
    orch.cancelTurn('some_other_session', turnId);
    const deadline = Date.now() + 3000;
    while (!signal.aborted && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(signal.aborted, true);
  } finally {
    dispose();
    orch.clearTurnCancellation('some_other_session', turnId);
  }
});

// M1: only the leading run of safe reads may be prefetched.
await check('M1 prefetch run stops at the first barrier', () => {
  assert.equal(orch.parallelPrefetchRunLength(['write_to_file', 'view_file', 'grep_search']), 0);
  assert.equal(orch.parallelPrefetchRunLength(['view_file', 'grep_search', 'write_to_file', 'view_file']), 2);
  assert.equal(orch.parallelPrefetchRunLength(['view_file', 'ask_question', 'view_file', 'grep_search']), 1);
  assert.equal(orch.parallelPrefetchRunLength([]), 0);
});

// M2: the three mutating tools count as file writes with resolved paths.
await check('M2 move_file/rename_symbol/ast_grep_rewrite are mutations', () => {
  // R2-P3-S01-M1 (stricter): the move source is recorded too, so a
  // later read of it cannot answer pre-move content.
  assert.deepEqual(
    orch.toolCallMutation('move_file', { success: true }, { SourcePath: 'a.ts', DestinationPath: 'b.ts' }),
    { mutated: true, files: ['b.ts', 'a.ts'] },
  );
  assert.deepEqual(
    orch.toolCallMutation('rename_symbol', { success: true }, { File: 'src/a.ts', Symbol: 'x', NewName: 'y' }),
    { mutated: true, files: ['src/a.ts'] },
  );
  assert.deepEqual(
    orch.toolCallMutation('ast_grep_rewrite', { success: true }, { Pattern: 'x', Rewrite: 'y', SearchPath: 'src' }),
    { mutated: true, files: ['src'] },
  );
  assert.equal(orch.toolCallMutation('ast_grep_rewrite', { success: true }, { Pattern: 'x', Rewrite: 'y' }).mutated, true);
  assert.equal(orch.toolCallMutation('rename_symbol', { error: 'nope' }, { File: 'src/a.ts' }).mutated, false);
});

// M3: lowercase StartLine/EndLine canonicalise for view_file/fileRead.
await check('M3 view_file range slots canonicalise', () => {
  assert.deepEqual(
    loop.canonicalizeToolArgs('view_file', { filePath: 'a.ts', startLine: 400, endLine: 460 }),
    { AbsolutePath: 'a.ts', StartLine: 400, EndLine: 460 },
  );
  assert.deepEqual(
    loop.canonicalizeToolArgs('fileRead', { filePath: 'a.ts', startline: 5 }),
    { AbsolutePath: 'a.ts', StartLine: 5 },
  );
  assert.equal(readRepo('server/agent/geminiService.ts').includes('ContentOffset'), false);
});

// M4: persisted OpenAI tail round-trips into a valid payload shape.
await check('M4 openAi tail persists tool_calls and restores sanitised', () => {
  const messages = [
    { role: 'system', content: 'SYS' },
    { role: 'user', content: 'build it' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function' as const, function: { name: 'view_file', arguments: '{"AbsolutePath":"a.ts"}' } }] },
    { role: 'tool', content: 'file body', tool_call_id: 'c1' },
    { role: 'assistant', content: 'done reading' },
  ];
  const tail = orch.openAiTailForCheckpoint(messages);
  assert.equal(tail[1].tool_calls?.[0].id, 'c1');
  const restored = orch.sanitizeRestoredOpenAiTail(tail);
  assert.deepEqual(restored.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.equal(restored[1].tool_calls?.[0].id, 'c1');
});

await check('M4 orphaned tool / empty assistant messages are dropped on restore', () => {
  const restored = orch.sanitizeRestoredOpenAiTail([
    { role: 'tool', content: 'orphan', tool_call_id: 'gone' },
    { role: 'assistant', content: null },
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c2', type: 'function' as const, function: { name: 'view_file', arguments: '{}' } }] },
    { role: 'user', content: 'next' },
  ]);
  assert.deepEqual(restored.map((m) => m.role), ['user', 'user']);
});

// M5: granted round extensions survive a key rotation.
await check('M5 remainingRounds includes granted extensions', () => {
  const cp = orch.newTurnCheckpoint();
  cp.roundsCompleted = 17;
  cp.repairRounds = 1;
  cp.roundExtensions = 1;
  assert.equal(orch.remainingRounds(false, cp), 1);
  cp.roundExtensions = 2;
  cp.finalRoundExtensions = 1;
  assert.equal(orch.remainingRounds(false, cp), 3);
  const spent = orch.newTurnCheckpoint();
  spent.roundsCompleted = 16;
  assert.equal(orch.remainingRounds(false, spent), 0);
});

// M6: job runner has a safety timeout that cancels the job turn.
await check('M6 runJobTurn safety timeout is wired', () => {
  const server = readRepo('server.ts');
  const start = server.indexOf('async function runJobTurn');
  const body = server.slice(start, start + 9000);
  assert.match(body, /JOB_TURN_TIMEOUT_MS|30 \* 60 \* 1000/);
  assert.match(body, /cancelJobTurn\(job\.id\)/);
});

// M7: sanitised checkpoint keys are injective; legacy names dual-read.
await check('M7 checkpoint keys do not collide across sanitisation', () => {
  const a = turnState.sanitizeCheckpointSessionId('a.b');
  const b = turnState.sanitizeCheckpointSessionId('a_b');
  assert.notEqual(a, b);
  assert.equal(b, 'a_b');
  const long1 = turnState.sanitizeCheckpointSessionId(`${'x'.repeat(200)}1`);
  const long2 = turnState.sanitizeCheckpointSessionId(`${'x'.repeat(200)}2`);
  assert.notEqual(long1, long2);
  assert.ok(long1.length <= 128);
  // A raw id equal to another id's hashed key must not collide with it.
  assert.notEqual(turnState.sanitizeCheckpointSessionId(a), a);
  assert.equal(turnState.sanitizeCheckpointSessionId('session_plain-1'), 'session_plain-1');
});

await check('M7 legacy checkpoint file dual-reads only for its own session', async () => {
  const record = {
    turnId: 'turn_legacy', sessionId: 'legacy.dot', ownerKey: 'legacy', mode: 'general',
    prompt: 'p', status: 'done', startedAt: Date.now(), updatedAt: Date.now(),
    actionSteps: [], activityLogs: [], actionLog: null, modifiedFiles: [],
    committedText: 'legacy body', teamStatuses: [], pendingQuestion: null,
    failedApis: [], doneFiles: [], pendingFiles: [], failedFiles: [],
  };
  await fsp.writeFile(path.join(CHECKPOINTS_DIR, 'legacy_dot.json'), JSON.stringify(record), 'utf-8');
  const loaded = await turnState.loadTurnCheckpoint('legacy.dot');
  assert.equal(loaded?.committedText, 'legacy body');
  // The colliding plain id must not read the dotted session's record.
  const other = await turnState.loadTurnCheckpoint('legacy_dot');
  assert.equal(other, null);
});

// L1: a non-tool round resets the loop streak (wired in both loops).
await check('L1 noteBatch reset is called on text rounds', () => {
  const src = readRepo('server/agent/apiOrchestrator.ts');
  assert.ok((src.match(/loopTracker\.noteBatch\(''\)/g) ?? []).length >= 2);
  const tracker = loop.createLoopTracker(3);
  assert.equal(tracker.noteBatch('view_file({})'), false);
  assert.equal(tracker.noteBatch('view_file({})'), false);
  tracker.noteBatch('');
  assert.equal(tracker.noteBatch('view_file({})'), false);
});

// L2: wrong-typed disk checkpoint fields normalise instead of throwing.
await check('L2 normalizePersistedTurnRecord defaults wrong-typed fields', () => {
  const rec = turnState.normalizePersistedTurnRecord({
    turnId: 't1', sessionId: 's1', status: 'done',
    teamStatuses: [null, { agent: 'coder', status: 'done' }],
    actionSteps: 'x',
    modifiedFiles: 'abc',
    activityLogs: [1, 'ok'],
    checkpoint: { roundsCompleted: 'many', mutatedFiles: 'x', openAiTailMessages: [null, { role: 'tool', content: 'r', tool_call_id: 'c1' }] },
  });
  assert.ok(rec);
  assert.deepEqual(rec!.teamStatuses, [{ agent: 'coder', status: 'done', detail: undefined }]);
  assert.deepEqual(rec!.actionSteps, []);
  assert.deepEqual(rec!.modifiedFiles, []);
  assert.deepEqual(rec!.activityLogs, ['ok']);
  assert.equal(rec!.checkpoint?.roundsCompleted, 0);
  assert.deepEqual(rec!.checkpoint?.mutatedFiles, []);
  assert.equal(rec!.checkpoint?.openAiTailMessages?.length, 1);
  assert.equal(turnState.normalizePersistedTurnRecord({ turnId: 't', sessionId: 's', status: 'bogus' }), null);
});

// L3: directory mutation stales a read under it.
await check('L3 duplicateReadIsStale covers mutated ancestor directory', () => {
  const mutatedAt = new Map([['projects/sess/src', 1]]);
  assert.equal(orch.duplicateReadIsStale(0, 'projects/sess/src/x.ts', mutatedAt), true);
  assert.equal(orch.duplicateReadIsStale(0, 'projects/sess/other.ts', mutatedAt), false);
});

// L4: object-shaped stream arguments accumulate once.
await check('L4 object-shaped tool arguments accumulate', () => {
  const state = orch.createToolCallDeltaAccumulatorState();
  orch.accumulateStreamToolCallDelta(state, [
    { index: 0, id: 'call_1', function: { name: 'view_file', arguments: { AbsolutePath: 'a.ts' } } },
  ], 0);
  orch.accumulateStreamToolCallDelta(state, [
    { index: 0, id: 'call_1', function: { arguments: { AbsolutePath: 'a.ts' } } },
  ], 0);
  const call = [...state.callsBySlot.values()][0];
  assert.deepEqual(JSON.parse(call.function.arguments), { AbsolutePath: 'a.ts' });
});

// L5: browser-open failure finalises as error.
await check('L5 browser-open failure finalises as error', () => {
  const src = readRepo('server/agent/apiOrchestrator.ts');
  const idx = src.indexOf('Could not open the browser');
  assert.ok(idx > 0);
  assert.match(src.slice(idx, idx + 1200), /finishTurn\(\{ status: 'error', finalError: errText \}\)/);
});

// L6: immediate saves coalesce; subscribers end before the final save.
await check('L6 save coalescing + subscriber-end ordering are wired', () => {
  const src = readRepo('server/agent/turnState.ts');
  assert.match(src, /saveQueued/);
  const fin = src.indexOf('export async function finalizeActiveTurn');
  const body = src.slice(fin, fin + 7000);
  assert.ok(body.indexOf('sub.res.end()') < body.indexOf('await saveTurnCheckpoint'), 'subscribers must end before awaiting the save');
  // R2-P3-S01-L2 (stricter): finalize awaits the disk half only.
  assert.match(body, /saveTurnCheckpoint\(sanitized, \{ awaitCloudSave: false \}\)/);
});

// S19 merge note: schedule tool stamps the owner key.
await check('S19 schedule reminder carries ownerKey', () => {
  const src = readRepo('server/agent/geminiService.ts');
  const idx = src.indexOf("case 'schedule':");
  assert.ok(idx > 0);
  // R2-P3-S19-L2: owner-slot reminders stamp 'legacy' (shared pool).
  assert.match(src.slice(idx, idx + 1600), /ownerKey: isOwnerKey\(ownerKeyForPairing\(execCtx\?\.pairingId \?\? null\)\) \? LEGACY_OWNER : ownerKeyForPairing\(execCtx\?\.pairingId \?\? null\)/);
});

console.log(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length > 0) {
  console.error(`FAILURES:\n${failures.join('\n')}`);
  process.exit(1);
}
