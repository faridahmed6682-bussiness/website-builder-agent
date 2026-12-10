// Stream-break re-attach, bounded retries + interrupted checkpoint
// (2026-12-06, BUILD-VERIFY-FAILURES-PLAN §5 steps 1–4).
//
// Covers:
//  (1) Bounded re-attach retries: the client policy (src/lib/streamReattach)
//      allows up to 3 attempts per send with backoff, re-arms when the
//      re-attached stream delivers a genuinely NEW event, and is hard-capped
//      per send — so a second break is as recoverable as the first, while
//      a stream that breaks right after every replay can never loop.
//  (2) Honest fall-through: a settled turn status (done/error/exhausted/
//      cancelled) is settleable from the snapshot instead of showing the
//      raw "send the message again" error.
//  (3) Stale-'running' checkpoint trap: a persisted 'running' checkpoint
//      with no live turn and no resume in flight is marked interrupted
//      (status 'error', finalError 'Server restarted while the turn was
//      running') and its replay ends WITH a terminal error event —
//      previously it replayed with no terminal event and the client threw
//      "no done event" even though the re-attach "succeeded".
//  (4) Subscriber-death logging: an unexpected socket close mid-turn logs
//      turnId, still-running state and process uptime; a normal finish
//      does not log.
//  (5) Slice C (2026-12-10): settle outcomes distinguish "server still
//      running" from "server settled failed" (normalizeSettledSteps /
//      outcomeForSnapshotStatus), and the silent status-poll backoff
//      (turnStatusPollDelayMs, 2s → 30s cap; the 9-attempt cap stays on
//      the live-stream re-attach path only).
//
// The client-unit variant (plan §5 verification): handleTurnStreamError
// itself lives inside the App component, so the test drives the exact
// policy it implements — the budget + progress detection in
// src/lib/streamReattach — with fail-once-then-succeed sequences. The
// server half is exercised at the turnState level (fresh process =
// post-restart state: no active turns, checkpoint on disk).
//
// Run: npx tsx server/agent/__tests__/test-stream-break-reattach.ts
// No live services, no network: all file work in a temp checkpoints dir.

import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PersistedTurnRecord } from '../turnState.ts';

const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-stream-reattach-'));
const CKPT_DIR = path.join(TMP_DIR, 'turn-checkpoints');
await fs.mkdir(CKPT_DIR, { recursive: true });

process.env.SERVER_AUTH_TOKEN = 'test-token';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';
process.env.NEXUS_TURN_CHECKPOINTS_DIR = CKPT_DIR;
process.chdir(TMP_DIR);

const {
  createActiveTurn,
  finalizeActiveTurn,
  attachTurnSubscriber,
  replaySnapshotToResponse,
  streamPersistedTurnSnapshot,
  saveTurnCheckpoint,
  loadTurnCheckpoint,
  interruptStaleRunningCheckpoint,
  markTurnCheckpointInterrupted,
  markSessionResumeStarted,
  markSessionResumeFinished,
  INTERRUPTED_TURN_ERROR,
} = await import('../turnState.ts');

const {
  StreamReattachBudget,
  isStreamBreakError,
  isSettledTurnStatus,
  isNewProgressEvent,
  streamBreakReattachDelayMs,
  STREAM_BREAK_REATTACH_MAX_ATTEMPTS,
  STREAM_BREAK_REATTACH_MAX_TOTAL_PER_SEND,
  normalizeSettledSteps,
  outcomeForSnapshotStatus,
  turnStatusPollDelayMs,
  TURN_STATUS_POLL_INITIAL_DELAY_MS,
  TURN_STATUS_POLL_MAX_DELAY_MS,
  TURN_STATUS_POLL_MISSING_GIVE_UP,
  TURN_RECORD_GONE_ERROR,
} = await import('../../../src/lib/streamReattach.ts');

const failures: string[] = [];
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    const msg = err instanceof Error ? err.stack || err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL: ${name}: ${msg}`);
  }
}

function makeRecord(sessionId: string, overrides: Partial<PersistedTurnRecord> = {}): PersistedTurnRecord {
  const now = Date.now();
  return {
    turnId: `turn_${sessionId}`,
    sessionId,
    ownerKey: 'legacy',
    mode: 'coding',
    prompt: 'Build a shop',
    status: 'running',
    startedAt: now - 60000,
    updatedAt: now - 1000,
    actionSteps: [],
    activityLogs: [],
    actionLog: null,
    modifiedFiles: [],
    committedText: '',
    teamStatuses: [],
    pendingQuestion: null,
    failedApis: [],
    doneFiles: [],
    pendingFiles: [],
    failedFiles: [],
    ...overrides,
  };
}

class FakeSseRes extends EventEmitter {
  headers: Record<string, string> = {};
  chunks: string[] = [];
  ended = false;

  setHeader(name: string, value: string): void {
    this.headers[name.toLowerCase()] = value;
  }

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return true;
  }

  end(): void {
    this.ended = true;
    this.emit('finish');
  }

  parsedEvents(): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    for (const chunk of this.chunks) {
      for (const line of chunk.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        try {
          out.push(JSON.parse(trimmed.slice(5).trim()) as Record<string, unknown>);
        } catch {
          // ignore non-JSON data lines
        }
      }
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// (1) Bounded re-attach retries — client policy
// ---------------------------------------------------------------------------
await check('1a. stream-break errors are recognised, other errors are not', () => {
  assert.strictEqual(
    isStreamBreakError('The reply stream ended before the server finished (no done event) — the reply may be incomplete. Please send the message again.'),
    true,
  );
  assert.strictEqual(isStreamBreakError('reply stream ended'), true);
  assert.strictEqual(isStreamBreakError('no done event'), true);
  assert.strictEqual(isStreamBreakError('Server error 502: '), false);
  assert.strictEqual(isStreamBreakError('Rate limit — waiting 30s'), false);
  assert.strictEqual(isStreamBreakError(''), false);
});

await check('1b. backoff is 500ms / 1s / 2s and then stays at 2s', () => {
  assert.strictEqual(streamBreakReattachDelayMs(1), 500);
  assert.strictEqual(streamBreakReattachDelayMs(2), 1000);
  assert.strictEqual(streamBreakReattachDelayMs(3), 2000);
  assert.strictEqual(streamBreakReattachDelayMs(4), 2000);
  assert.strictEqual(streamBreakReattachDelayMs(9), 2000);
});

await check('1c. budget allows 3 attempts per epoch, then stops', () => {
  const budget = new StreamReattachBudget();
  assert.strictEqual(budget.canRetry(), true);
  assert.strictEqual(budget.noteRetryScheduled(), 500);
  assert.strictEqual(budget.noteRetryScheduled(), 1000);
  assert.strictEqual(budget.noteRetryScheduled(), 2000);
  assert.strictEqual(budget.attemptsUsed, 3);
  assert.strictEqual(budget.canRetry(), false);
  assert.strictEqual(STREAM_BREAK_REATTACH_MAX_ATTEMPTS, 3);
});

await check('1d. second break is as recoverable as the first when the re-attached stream delivers new events', () => {
  // Live incident shape: break #1 -> re-attach -> new events arrive ->
  // break #2. Under the old one-shot guard break #2 was terminal; here
  // the progress re-arms the budget and break #2 retries again.
  const budget = new StreamReattachBudget();
  assert.strictEqual(budget.noteRetryScheduled(), 500); // break #1
  const snapshot = { committedText: 'hello', actionSteps: [], activityLogs: [], modifiedFiles: [] };
  assert.strictEqual(isNewProgressEvent(snapshot, { kind: 'text', text: 'hello world' }), true);
  budget.noteProgress(); // re-attached stream delivered a new event
  assert.strictEqual(budget.canRetry(), true);
  assert.strictEqual(budget.noteRetryScheduled(), 500); // break #2 retries from 500ms again
  assert.strictEqual(budget.attemptsUsed, 1);
});

await check('1e. replayed snapshot events do NOT re-arm the budget', () => {
  const snapshot = {
    committedText: 'hello',
    actionSteps: [{ label: 'Build', status: 'done' }],
    activityLogs: ['step 1'],
    modifiedFiles: ['src/App.tsx'],
    pendingQuestion: { questionId: 'q1' },
    teamStatuses: [{ agent: 'coder', status: 'done' }],
  };
  // Every event the re-attach replay emits is already in the snapshot.
  assert.strictEqual(isNewProgressEvent(snapshot, { kind: 'text', text: 'hello' }), false);
  assert.strictEqual(isNewProgressEvent(snapshot, { kind: 'action', action: 'step 1' }), false);
  assert.strictEqual(isNewProgressEvent(snapshot, { kind: 'action_step', label: 'Build', status: 'done' }), false);
  assert.strictEqual(isNewProgressEvent(snapshot, { kind: 'file_modified', filePath: 'src/App.tsx' }), false);
  assert.strictEqual(isNewProgressEvent(snapshot, { kind: 'ask_question', questionId: 'q1' }), false);
  assert.strictEqual(isNewProgressEvent(snapshot, { kind: 'agent_status', agent: 'coder', status: 'done' }), false);
  // ...while genuinely new events count as progress.
  assert.strictEqual(isNewProgressEvent(snapshot, { kind: 'text', text: 'hello world' }), true);
  assert.strictEqual(isNewProgressEvent(snapshot, { kind: 'action', action: 'step 2' }), true);
  assert.strictEqual(isNewProgressEvent(snapshot, { kind: 'action_step', label: 'Build', status: 'running' }), true);
  assert.strictEqual(isNewProgressEvent(snapshot, { kind: 'action_step', label: 'Test', status: 'done' }), true);
  assert.strictEqual(isNewProgressEvent(snapshot, { kind: 'file_modified', filePath: 'src/main.tsx' }), true);
  assert.strictEqual(isNewProgressEvent(snapshot, { kind: 'ask_question', questionId: 'q2' }), true);
  assert.strictEqual(isNewProgressEvent(snapshot, { kind: 'agent_status', agent: 'coder', status: 'working' }), true);
  assert.strictEqual(isNewProgressEvent(snapshot, { kind: 'agent_status', agent: 'planner', status: 'working' }), true);
});

await check('1f. per-send total cap bounds even the re-arming path (no infinite loop)', () => {
  const budget = new StreamReattachBudget();
  // Worst case: every re-attach replays, delivers one new event, breaks.
  for (let epoch = 0; epoch < 3; epoch++) {
    assert.strictEqual(budget.canRetry(), true, `epoch ${epoch} must start retryable`);
    budget.noteRetryScheduled();
    budget.noteRetryScheduled();
    budget.noteRetryScheduled();
    budget.noteProgress();
  }
  assert.strictEqual(budget.totalUsed, STREAM_BREAK_REATTACH_MAX_TOTAL_PER_SEND);
  assert.strictEqual(budget.canRetry(), false, 'total cap reached: no more retries even after progress');
  budget.noteProgress();
  assert.strictEqual(budget.canRetry(), false, 'progress must not re-arm past the total cap');
  budget.reset();
  assert.strictEqual(budget.canRetry(), true, 'a new send resets the budget');
  assert.strictEqual(budget.totalUsed, 0);
});

// ---------------------------------------------------------------------------
// (2) Honest fall-through — settle from the snapshot
// ---------------------------------------------------------------------------
await check('2. every non-running status is settleable from the snapshot; running is not', () => {
  assert.strictEqual(isSettledTurnStatus('done'), true);
  assert.strictEqual(isSettledTurnStatus('error'), true);
  assert.strictEqual(isSettledTurnStatus('exhausted'), true);
  assert.strictEqual(isSettledTurnStatus('cancelled'), true);
  assert.strictEqual(isSettledTurnStatus('running'), false);
});

// ---------------------------------------------------------------------------
// (3) Stale-'running' checkpoint trap
// ---------------------------------------------------------------------------
await check('3a. replaying an unmarked running snapshot emits NO terminal event (the trap)', () => {
  const res = new FakeSseRes();
  replaySnapshotToResponse(makeRecord('sess_trap', { committedText: 'partial' }), res);
  const events = res.parsedEvents();
  assert.strictEqual(events.some((e) => e.type === 'text'), true, 'replay must carry the text');
  assert.strictEqual(
    events.some((e) => e.type === 'done' || e.type === 'error'),
    false,
    'a running snapshot replays with no terminal event — the client then throws "no done event"',
  );
});

await check('3b. marking a stale running checkpoint writes status error + finalError to disk', async () => {
  const sessionId = 'sess_stale_mark';
  const record = makeRecord(sessionId, {
    committedText: 'partial work',
    modifiedFiles: ['src/App.tsx'],
    doneFiles: ['src/App.tsx'],
  });
  await saveTurnCheckpoint(record);
  const loaded = await loadTurnCheckpoint(sessionId);
  assert.strictEqual(loaded?.status, 'running');
  const marked = await markTurnCheckpointInterrupted(loaded!);
  assert.strictEqual(marked.status, 'error');
  assert.strictEqual(marked.finalError, INTERRUPTED_TURN_ERROR);
  assert.strictEqual(marked.finalError, 'Server restarted while the turn was running');
  assert.deepStrictEqual(marked.terminalEvent, { type: 'error', error: INTERRUPTED_TURN_ERROR });
  // Prior work is preserved, not wiped.
  assert.strictEqual(marked.committedText, 'partial work');
  assert.deepStrictEqual(marked.modifiedFiles, ['src/App.tsx']);
  assert.deepStrictEqual(marked.doneFiles, ['src/App.tsx']);
  const reloaded = await loadTurnCheckpoint(sessionId);
  assert.strictEqual(reloaded?.status, 'error');
  assert.strictEqual(reloaded?.finalError, INTERRUPTED_TURN_ERROR);
});

await check('3c. interruptStaleRunningCheckpoint marks a dead turn, leaves live/settled/resuming ones alone', async () => {
  // Dead turn: no active turn, no resume pending -> marked.
  const deadId = 'sess_dead';
  await saveTurnCheckpoint(makeRecord(deadId));
  const dead = await interruptStaleRunningCheckpoint((await loadTurnCheckpoint(deadId))!);
  assert.strictEqual(dead.status, 'error');

  // Already settled: untouched.
  const doneId = 'sess_done';
  await saveTurnCheckpoint(makeRecord(doneId, { status: 'done', committedText: 'finished' }));
  const done = await interruptStaleRunningCheckpoint((await loadTurnCheckpoint(doneId))!);
  assert.strictEqual(done.status, 'done');
  assert.strictEqual(done.finalError, undefined);

  // Resume in flight: untouched while pending, marked once the resume clears.
  const resumeId = 'sess_resume';
  await saveTurnCheckpoint(makeRecord(resumeId));
  markSessionResumeStarted(resumeId);
  const pending = await interruptStaleRunningCheckpoint((await loadTurnCheckpoint(resumeId))!);
  assert.strictEqual(pending.status, 'running', 'must not mark a turn whose boot resume is in flight');
  markSessionResumeFinished(resumeId);
  const afterResume = await interruptStaleRunningCheckpoint((await loadTurnCheckpoint(resumeId))!);
  assert.strictEqual(afterResume.status, 'error');

  // Live turn: untouched.
  const liveId = 'sess_live';
  const live = createActiveTurn({ sessionId: liveId, ownerKey: 'legacy', mode: 'coding', prompt: 'live' });
  try {
    const liveRecord = makeRecord(liveId);
    const served = await interruptStaleRunningCheckpoint(liveRecord);
    assert.strictEqual(served.status, 'running', 'must not mark a turn that is live in this process');
  } finally {
    await finalizeActiveTurn(live, { status: 'cancelled' });
  }
});

await check('3e. replaying a checkpoint missing every array field does not throw (R2-P1-S01-L1)', () => {
  // A disk-loaded checkpoint validates only turnId/sessionId, so a
  // corrupt/legacy JSON can lack actionSteps/activityLogs/teamStatuses/
  // modifiedFiles — replay must default them to [] and still emit the
  // stored text + terminal event instead of 500ing the stream route.
  const broken = makeRecord('sess_missing_arrays', { status: 'done', committedText: 'finished' }) as unknown as Record<string, unknown>;
  delete broken.actionSteps;
  delete broken.activityLogs;
  delete broken.teamStatuses;
  delete broken.modifiedFiles;
  const res = new FakeSseRes();
  replaySnapshotToResponse(broken as unknown as PersistedTurnRecord, res);
  const events = res.parsedEvents();
  assert.strictEqual(events.some((e) => e.type === 'text' && e.text === 'finished'), true, 'replay must still carry the text');
  assert.strictEqual(events.some((e) => e.type === 'done'), true, 'replay must still end with a done event');
});

await check('3d. streaming a marked checkpoint ends WITH a terminal error event', async () => {
  const sessionId = 'sess_stream_marked';
  await saveTurnCheckpoint(makeRecord(sessionId, { committedText: 'partial work' }));
  const served = await interruptStaleRunningCheckpoint((await loadTurnCheckpoint(sessionId))!);
  assert.strictEqual(served.status, 'error');
  const res = new FakeSseRes();
  streamPersistedTurnSnapshot(served, res);
  assert.strictEqual(res.ended, true, 'stream must end');
  const events = res.parsedEvents();
  const terminal = events.filter((e) => e.type === 'error');
  assert.strictEqual(terminal.length, 1, 'exactly one terminal error event');
  assert.strictEqual(terminal[0]?.error, INTERRUPTED_TURN_ERROR);
  assert.strictEqual(events.some((e) => e.type === 'turn_started'), true);
  assert.strictEqual(events.some((e) => e.type === 'text' && e.text === 'partial work'), true);
});

// ---------------------------------------------------------------------------
// (4) Subscriber-death logging
// ---------------------------------------------------------------------------
await check('4a. socket close mid-turn logs turnId + still-running + uptime', async () => {
  const sessionId = 'sess_sub_death';
  const turn = createActiveTurn({ sessionId, ownerKey: 'legacy', mode: 'coding', prompt: 'work' });
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  // Only subscriber-death lines count here — other modules may warn
  // (e.g. a checkpoint persist failure) and must not fail this check.
  const deathLogs = () => warnings.filter((w) => w.includes('Subscriber'));
  try {
    const res = new FakeSseRes();
    const cleanup = attachTurnSubscriber(turn, res);
    assert.strictEqual(res.parsedEvents().some((e) => e.type === 'turn_started'), true);
    res.emit('close'); // proxy / client killed the socket mid-turn, no done
    assert.strictEqual(deathLogs().length, 1, 'exactly one death log');
    assert.ok(deathLogs()[0]!.includes(turn.record.turnId), 'log names the turnId');
    assert.ok(deathLogs()[0]!.includes('still running'), 'log says the turn was still running');
    assert.ok(deathLogs()[0]!.includes('uptime'), 'log carries process uptime');
    assert.ok(/uptime [0-9.]+s/.test(deathLogs()[0]!), 'uptime is a number of seconds');
    cleanup();
  } finally {
    console.warn = origWarn;
    await finalizeActiveTurn(turn, { status: 'cancelled' });
  }
});

await check('4b. normal turn finish does NOT log a subscriber death', async () => {
  const sessionId = 'sess_sub_clean';
  const turn = createActiveTurn({ sessionId, ownerKey: 'legacy', mode: 'coding', prompt: 'work' });
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  try {
    const res = new FakeSseRes();
    attachTurnSubscriber(turn, res);
    await finalizeActiveTurn(turn, { status: 'done' });
    assert.strictEqual(res.ended, true, 'finalize ends subscriber streams');
    res.emit('close'); // socket closes after the clean finish
    assert.strictEqual(
      warnings.filter((w) => w.includes('Subscriber')).length,
      0,
      'no death log for a clean finish',
    );
  } finally {
    console.warn = origWarn;
  }
});

// ---------------------------------------------------------------------------
// (5) Slice C (2026-12-10): settle outcomes distinguish "server still
// running" from "server settled failed" — the 11:06:39 compile_applet
// stamp was a running step stamped `error` with the generic text by a
// local settle that could not tell the two apart. Plus the silent
// status-poll backoff (uncapped poll; the 9-attempt cap stays on the
// live-stream re-attach path only).
// ---------------------------------------------------------------------------
await check('5a. outcomeForSnapshotStatus maps every snapshot status', () => {
  assert.deepStrictEqual(outcomeForSnapshotStatus('done'), { kind: 'success' });
  assert.deepStrictEqual(outcomeForSnapshotStatus('cancelled'), { kind: 'cancelled' });
  assert.deepStrictEqual(outcomeForSnapshotStatus('running'), { kind: 'running' });
  assert.deepStrictEqual(outcomeForSnapshotStatus('error', 'boom'), { kind: 'failed', failureText: 'boom' });
  assert.deepStrictEqual(outcomeForSnapshotStatus('exhausted', 'spent'), { kind: 'failed', failureText: 'spent' });
  assert.deepStrictEqual(outcomeForSnapshotStatus('error'), { kind: 'failed', failureText: undefined });
});

// Step shape for the section-5 checks: a full ActionStep minus the
// server-only fields, so .output/.details/.isError are readable on
// every element (a bare literal array would infer a per-element type
// without them and tsc would reject the access).
interface TestStep {
  id: string;
  kind: string;
  label: string;
  status?: 'running' | 'done' | 'error';
  details?: string;
  output?: string;
  isError?: boolean;
}

await check('5b. running outcome leaves running steps untouched — never stamps error', () => {
  const steps: TestStep[] = [
    { id: 'c', kind: 'build', label: 'Built project', status: 'running' },
    { id: 'w', kind: 'file', label: 'Wrote index.html', status: 'done' },
  ];
  const out = normalizeSettledSteps(steps, { kind: 'running' });
  assert.strictEqual(out[0]!.status, 'running');
  assert.strictEqual(out[0]!.output, undefined, 'no generic timed-out text on a live job');
  assert.strictEqual(out[0]!.isError, undefined);
  assert.strictEqual(out[1]!.status, 'done');
});

await check('5c. cancelled outcome leaves steps untouched — a stop is not a failure', () => {
  const steps: TestStep[] = [
    { id: 'c', kind: 'build', label: 'Built project', status: 'running' },
  ];
  const out = normalizeSettledSteps(steps, { kind: 'cancelled' });
  assert.strictEqual(out[0]!.status, 'running');
  assert.strictEqual(out[0]!.output, undefined);
  assert.strictEqual(out[0]!.isError, undefined);
});

await check('5d. success settles running steps done; settled steps are never re-stamped', () => {
  const steps: TestStep[] = [
    { id: 'a', kind: 'build', label: 'Built project', status: 'running' },
    { id: 'b', kind: 'file', label: 'Wrote a.ts', status: 'done' },
    { id: 'c', kind: 'tool', label: 'Lint', status: 'error', output: 'lint failed', isError: true },
  ];
  const out = normalizeSettledSteps(steps, { kind: 'success' });
  assert.strictEqual(out[0]!.status, 'done');
  assert.strictEqual(out[0]!.isError, false);
  assert.strictEqual(out[1]!.status, 'done');
  assert.strictEqual(out[2]!.status, 'error', 'already-error step keeps its verdict');
  assert.strictEqual(out[2]!.output, 'lint failed');
});

await check('5e. failed outcome uses the server finalError, not the generic text', () => {
  const steps: TestStep[] = [
    { id: 'c', kind: 'build', label: 'Built project', status: 'running' },
  ];
  const out = normalizeSettledSteps(steps, {
    kind: 'failed',
    failureText: 'Server restarted while the turn was running',
  });
  assert.strictEqual(out[0]!.status, 'error');
  assert.strictEqual(out[0]!.isError, true);
  assert.strictEqual(out[0]!.output, 'Server restarted while the turn was running');
});

await check('5f. failed outcome without a server reason keeps the generic fallback — only for output-less steps', () => {
  const steps: TestStep[] = [
    { id: 'a', kind: 'build', label: 'Built project', status: 'running' },
    { id: 'b', kind: 'file', label: 'Wrote a.ts', status: 'running', details: 'a.ts' },
    { id: 'c', kind: 'tool', label: 'Lint', status: 'running', output: 'partial lint output' },
  ];
  const out = normalizeSettledSteps(steps, { kind: 'failed' });
  assert.strictEqual(out[0]!.status, 'error');
  assert.strictEqual(out[0]!.output, 'Turn ended or timed out before this step completed.');
  assert.strictEqual(out[1]!.status, 'error');
  assert.strictEqual(out[1]!.output, undefined, 'a step with details gets no filler text');
  assert.strictEqual(out[2]!.status, 'error');
  assert.strictEqual(out[2]!.output, 'partial lint output', 'existing output is kept');
});

await check('5g. status-poll backoff doubles to the 30s cap', () => {
  assert.strictEqual(TURN_STATUS_POLL_INITIAL_DELAY_MS, 2000);
  assert.strictEqual(TURN_STATUS_POLL_MAX_DELAY_MS, 30000);
  assert.strictEqual(turnStatusPollDelayMs(1), 2000);
  assert.strictEqual(turnStatusPollDelayMs(2), 4000);
  assert.strictEqual(turnStatusPollDelayMs(3), 8000);
  assert.strictEqual(turnStatusPollDelayMs(4), 16000);
  assert.strictEqual(turnStatusPollDelayMs(5), 30000);
  assert.strictEqual(turnStatusPollDelayMs(9), 30000);
  assert.strictEqual(turnStatusPollDelayMs(100), 30000);
});

await check('5h. poll give-up copy matches the server interrupted error exactly', () => {
  assert.strictEqual(TURN_RECORD_GONE_ERROR, INTERRUPTED_TURN_ERROR);
  assert.strictEqual(TURN_STATUS_POLL_MISSING_GIVE_UP, 5);
});

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed:\n${failures.join('\n')}`);
  process.exit(1);
}
console.log('\nAll stream-break re-attach checks passed!');
