// Slice E — regression test 2 (DIAGNOSIS-turn-timeout-bg-jobs-2026-12-10 §8.1.3–§8.1.4, §8.2.3).
//
// DISCONNECT / REFRESH MID-TURN, modelled on live turn session_959bc57c:
// the turn showed "network error" twice while the coders were still
// running, and the third break — during compile_applet — left the UI
// stamped with the generic "Turn ended or timed out before this step
// completed." text even though the server job may still have been
// running. The client finalised the UI locally (handleSend's finally ->
// finalizeTurnUI -> normalizeSettledSteps) BEFORE the delayed re-attach
// timer fired, and nothing ever polled the turn again once the
// 9-attempt stream budget was spent.
//
// What this file asserts:
//   (2a) Server half (already correct on base — regression guard):
//        a subscriber close mid-turn NEVER cancels the turn; the turn
//        keeps running; a re-attached subscriber replays the still-
//        running compile step as 'running' (never error, never the
//        generic text) and later receives the real completion.
//   (2b) Server half of the stamp (§8.2.3): finalising a turn whose
//        compile step never completed records WHY the step never
//        completed on the step itself — a bare status flip to 'error'
//        with no output and no reason is indistinguishable from a real
//        compile failure and is exactly what the client then renders.
//   (2c) Client settle policy (§8.1.4): normalizeSettledSteps leaves a
//        still-running step 'running' when the server snapshot says the
//        turn is still running, and stamps 'error' with the SERVER's
//        finalError (never the generic string) only once the server has
//        settled failed.
//   (2d) Poll policy (§8.1.3): the turn-status poll path keeps polling
//        while the snapshot says 'running' even after the live-stream
//        re-attach budget is fully spent — the 9-attempt cap applies
//        only to live-stream re-attach attempts, never to polling.
//
// ASSUMPTIONS for the integration step (slices A–D land in parallel):
//   A1. Slice C exposes normalizeSettledSteps from src/lib/turnSteps.ts
//       (extracted from src/App.tsx so the server suite can drive it)
//       with signature
//         normalizeSettledSteps(steps, succeeded, serverStatus?, finalError?)
//       where serverStatus is the turn snapshot status
//       ('running' | 'done' | 'error' | 'exhausted' | 'cancelled') and
//       finalError is the server's finalError string when settled
//       failed. If slice C keeps it in App.tsx or picks another shape,
//       adapt the import/signature — the assertions describe the
//       required behaviour.
//   A2. Slice C adds the poll policy to src/lib/streamReattach.ts as
//       shouldKeepPollingTurnStatus(status: string): boolean — true
//       exactly while the snapshot status is 'running'. If slice C
//       names it differently (e.g. a TurnStatusPollBudget class),
//       adapt check 2d to that export.
//   A3. For check 2b, the "why" may land on the step as a non-empty
//       `details` string OR as a dedicated `unfinishedReason` string
//       field — the check accepts either. If slice B/D records the
//       reason elsewhere on the record, adapt the check to that field.
//
// INTEGRATION OUTCOME (merge step, 2026-12-10): A1/A2 did NOT land as
// assumed. Slice C put pure normalizeSettledSteps in
// src/lib/streamReattach.ts as normalizeSettledSteps(steps, outcome)
// with SettledTurnOutcome ({kind:'success'} | {kind:'failed',
// failureText?} | {kind:'cancelled'} | {kind:'running'}) plus
// outcomeForSnapshotStatus(status, finalError?), and built the poll
// loop (pollTurnStatusUntilSettled) in App.tsx with the continue/stop
// decision `!isSettledTurnStatus(status)` — no shouldKeepPollingTurnStatus
// export. Checks 2c/2d below were adapted to those REAL exports; the
// intent is unchanged (running server job never stamped error; polling
// continues while running after the budget is spent; stops on
// terminal). One 2c sub-assertion changed shape: C deliberately keeps
// the generic text as a LAST RESORT when the server settled failed
// with NO finalError (its own test-stream-break-reattach 5f asserts
// it), so the adapted check pins that last-resort behaviour instead
// of asserting the generic text never appears.
//
// On base 518c1cf this file FAILS (2b/2c/2d): finalizeActiveTurn flips
// the step with no reason, and the normalizeSettledSteps / poll-policy
// interfaces do not exist yet. Check 2a passes on base by design.
//
// Run: npx tsx server/agent/__tests__/test-bg-disconnect-refresh-reattach.ts
// No live services, no network: all file work in a temp checkpoints dir.

import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Repo root (resolved from this file, not cwd — the suite chdirs to a
// temp dir below, so static source reads must not use relative paths).
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-bg-disconnect-'));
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
  attachTurnSubscriber,
  emitTurnEvent,
  finalizeActiveTurn,
  loadTurnCheckpoint,
} = await import('../turnState.ts');

const { isTurnCancelledFor } = await import('../apiOrchestrator.ts');

const {
  StreamReattachBudget,
  STREAM_BREAK_REATTACH_MAX_TOTAL_PER_SEND,
  normalizeSettledSteps,
  outcomeForSnapshotStatus,
  isSettledTurnStatus,
} = await import('../../../src/lib/streamReattach.ts');

const GENERIC_TIMEOUT_TEXT = 'Turn ended or timed out before this step completed.';
const INTERRUPTED_ERROR = 'Server restarted while the turn was running';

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

class FakeSseRes extends EventEmitter {
  chunks: string[] = [];
  ended = false;

  setHeader(): void {}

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
          // ignore non-JSON data lines (pings)
        }
      }
    }
    return out;
  }
}

// The live compile step shape (diagnosis §2.3): kind 'build', label
// 'Built project', NO detail and NO output — so the `!s.output &&
// !s.details` branch of normalizeSettledSteps misfires on it.
const LIVE_COMPILE_STEP = {
  id: 'step_compile_live',
  kind: 'build',
  label: 'Built project',
  detail: '',
  status: 'running',
};

// ---------------------------------------------------------------------------
// (2a) Server half: disconnect never cancels; re-attach replays running.
// ---------------------------------------------------------------------------
await check('2a. disconnect mid-turn never cancels; re-attach replays the compile step still running', async () => {
  const sessionId = 'sess_bg_disc_2a';
  const turn = createActiveTurn({ sessionId, ownerKey: 'legacy', mode: 'coding', prompt: 'Build NexusGadget shop' });
  try {
    const clientA = new FakeSseRes();
    attachTurnSubscriber(turn, clientA, { replayState: false });

    // Coders done, compile running — the live 11:06:39 moment.
    emitTurnEvent(turn, {
      type: 'action_step',
      step: { id: 'step_coders', kind: 'agent', label: 'Orchestrated OmO Multi-Agent coordination', status: 'done' },
    });
    emitTurnEvent(turn, { type: 'action_step', step: { ...LIVE_COMPILE_STEP } });
    emitTurnEvent(turn, { type: 'file_modified', filePath: `projects/${sessionId}/src/App.tsx`, action: 'created' });

    // Simulate the refresh / stream break: client A's socket closes.
    clientA.emit('close');
    assert.strictEqual(turn.subscribers.size, 0, 'closed subscriber detaches');
    assert.strictEqual(turn.record.status, 'running', 'turn must stay running on disconnect');
    assert.strictEqual(
      isTurnCancelledFor({ sessionId, turnId: turn.record.turnId }),
      false,
      'disconnect must never cancel the turn',
    );

    // The server job CONTINUES while no client watches: compile finishes.
    const clientB = new FakeSseRes();
    attachTurnSubscriber(turn, clientB, { replayState: true });
    const replayed = clientB.parsedEvents();
    const compileReplay = replayed
      .filter((e) => e.type === 'action_step')
      .map((e) => e.step as Record<string, unknown>)
      .find((s) => s.label === 'Built project');
    assert.ok(compileReplay, 're-attached client must replay the compile step');
    assert.strictEqual(compileReplay.status, 'running', 'replayed compile step must still be running, not error');
    assert.ok(!replayed.some((e) => e.type === 'error'), 're-attach must not replay a terminal error');
    assert.ok(
      !replayed.some((e) => JSON.stringify(e).includes('Turn ended or timed out')),
      're-attach must never surface the generic timeout text',
    );

    // Server job finishes for real; the re-attached client gets the verdict.
    emitTurnEvent(turn, {
      type: 'action_step',
      step: {
        ...LIVE_COMPILE_STEP,
        status: 'done',
        output: 'Build succeeded - verified 14 files cleanly (imports, exports, dependencies, TypeScript)',
      },
    });
    emitTurnEvent(turn, { type: 'done', fullText: 'Built NexusGadget shop — 19 files, compile clean.' });
    await finalizeActiveTurn(turn, { status: 'done' });
    const after = clientB.parsedEvents();
    assert.strictEqual(after.some((e) => e.type === 'done'), true, 're-attached client must receive the done event');
    const saved = await loadTurnCheckpoint(sessionId);
    assert.strictEqual(saved?.status, 'done');
    assert.strictEqual(
      saved?.actionSteps.some((s) => s.status === 'running'),
      false,
      'no phantom running step after finish',
    );
  } finally {
    // finalizeActiveTurn already ran in the happy path; guard the early-exit path.
    const live = turn.record.status === 'running' ? turn : null;
    if (live) await finalizeActiveTurn(turn, { status: 'cancelled' });
  }
});

// ---------------------------------------------------------------------------
// (2b) Server half of the stamp: finalize must record WHY a step died.
// ---------------------------------------------------------------------------
await check('2b. finalising a turn with a still-running compile step records why it never completed', async () => {
  const sessionId = 'sess_bg_disc_2b';
  const turn = createActiveTurn({ sessionId, ownerKey: 'legacy', mode: 'coding', prompt: 'Build NexusGadget shop' });
  emitTurnEvent(turn, {
    type: 'action_step',
    step: { id: 'step_coders', kind: 'agent', label: 'Orchestrated OmO Multi-Agent coordination', status: 'done' },
  });
  emitTurnEvent(turn, { type: 'action_step', step: { ...LIVE_COMPILE_STEP } });
  // The process dies mid-compile (the open half of the live incident):
  // the turn is finalised as error with the interruption as the cause.
  await finalizeActiveTurn(turn, { status: 'error', finalError: INTERRUPTED_ERROR });

  const saved = await loadTurnCheckpoint(sessionId);
  assert.ok(saved, 'checkpoint must be persisted');
  assert.strictEqual(saved.status, 'error');
  const compile = saved.actionSteps.find((s) => s.label === 'Built project');
  assert.ok(compile, 'compile step must survive finalisation');
  assert.strictEqual(compile.status, 'error');
  // The reason the step never completed must be recorded ON the step —
  // as a non-empty `details` string or a dedicated `unfinishedReason`
  // field — so a re-attaching client can render the truth instead of
  // stamping the generic filler. A bare flip (error + no output + no
  // reason) is exactly the live bug.
  const stepRec = compile as unknown as Record<string, unknown>;
  const reason = typeof stepRec.details === 'string' && stepRec.details.length > 0
    ? String(stepRec.details)
    : typeof stepRec.unfinishedReason === 'string' && stepRec.unfinishedReason.length > 0
      ? String(stepRec.unfinishedReason)
      : '';
  assert.ok(
    reason.length > 0,
    'finalised compile step carries no reason (no details, no unfinishedReason) — a re-attaching client cannot tell an interrupted step from a real compile failure',
  );
  assert.ok(
    !reason.includes('Turn ended or timed out'),
    'the recorded reason must not be the generic client filler',
  );
  assert.notStrictEqual(
    stepRec.output,
    GENERIC_TIMEOUT_TEXT,
    'the server must never stamp the generic client text on a step',
  );
});

// ---------------------------------------------------------------------------
// (2c) Client settle policy: normalizeSettledSteps vs server status.
// ---------------------------------------------------------------------------
await check('2c. normalizeSettledSteps does not stamp a running server job as error', async () => {
  // INTEGRATION ADAPTATION (merge step, 2026-12-10): slice C did NOT
  // extract normalizeSettledSteps to src/lib/turnSteps.ts with the
  // (steps, succeeded, serverStatus?, finalError?) signature this
  // check assumed (A1). The real export lives in
  // src/lib/streamReattach.ts as normalizeSettledSteps(steps, outcome)
  // where outcome is a SettledTurnOutcome ({kind:'success'} |
  // {kind:'failed', failureText?} | {kind:'cancelled'} |
  // {kind:'running'}), and outcomeForSnapshotStatus(status, finalError?)
  // maps a snapshot status to it. The assertions below drive the REAL
  // exports and keep the check's intent: a still-running server job is
  // never stamped error; a failed settle surfaces the SERVER's
  // finalError. One sub-assertion could NOT be kept as written: C
  // deliberately keeps the generic text as a LAST RESORT when the
  // server settled failed with NO finalError at all (documented in the
  // normalizeSettledSteps docstring, asserted by C's own
  // test-stream-break-reattach 5f) — there is no server text to show
  // then, and the live bug was the generic text masking a RUNNING job
  // or a KNOWN server error, both of which are fixed. The adapted
  // sub-assertion pins that last-resort behaviour instead of
  // pretending the generic text never appears.
  const fn = normalizeSettledSteps as unknown as (
    steps: Array<Record<string, unknown>>,
    outcome: { kind: string; failureText?: string },
  ) => Array<Record<string, unknown>>;
  const outcomeFor = outcomeForSnapshotStatus as unknown as (
    status: string,
    finalError?: string,
  ) => { kind: string; failureText?: string };

  const runningCompile = (): Array<Record<string, unknown>> => [
    { id: 's1', kind: 'agent', label: 'Orchestrated OmO Multi-Agent coordination', status: 'done' },
    { id: 's2', kind: 'build', label: 'Built project', detail: '', status: 'running' },
  ];

  // Server still running: the step stays running — no error, no text.
  // (Live: the third break hit while compile_applet was executing.)
  const stillRunning = fn(runningCompile(), outcomeFor('running'));
  const kept = stillRunning.find((s) => s.label === 'Built project');
  assert.ok(kept, 'compile step must survive');
  assert.strictEqual(kept.status, 'running', 'a still-running server job must not be stamped error');
  assert.strictEqual(kept.isError, undefined, 'a still-running server job must not be marked isError');
  assert.strictEqual(kept.output, undefined, 'a still-running server job must not gain filler output');

  // Server settled failed: stamp error with the SERVER's finalError.
  const settledFailed = fn(runningCompile(), outcomeFor('error', INTERRUPTED_ERROR));
  const failed = settledFailed.find((s) => s.label === 'Built project');
  assert.ok(failed, 'compile step must survive');
  assert.strictEqual(failed.status, 'error');
  assert.strictEqual(failed.isError, true);
  assert.strictEqual(
    failed.output,
    INTERRUPTED_ERROR,
    'a failed settle must surface the server finalError, not the generic string',
  );

  // Server settled failed with no finalError: the generic text is the
  // documented last resort (slice C, test-stream-break-reattach 5f) —
  // only for an output-less, detail-less step, and only when the
  // server gave no reason at all.
  const failedNoError = fn(runningCompile(), outcomeFor('error'));
  const failedNoErrStep = failedNoError.find((s) => s.label === 'Built project');
  assert.ok(failedNoErrStep, 'compile step must survive');
  assert.strictEqual(failedNoErrStep.status, 'error');
  assert.strictEqual(
    failedNoErrStep.output,
    GENERIC_TIMEOUT_TEXT,
    'with no server finalError the generic text is the last resort, never a mask for a known reason',
  );

  // Server settled done: the running step completes.
  const settledDone = fn(runningCompile(), outcomeFor('done'));
  assert.strictEqual(settledDone.find((s) => s.label === 'Built project')?.status, 'done');

  // A step that already carries details keeps them (no filler either way).
  const withDetail = fn(
    [{ id: 's3', kind: 'edit', label: 'Wrote file', details: 'src/App.tsx', status: 'running' }],
    outcomeFor('error', INTERRUPTED_ERROR),
  );
  assert.strictEqual(withDetail[0]?.status, 'error');
  assert.strictEqual(withDetail[0]?.details, 'src/App.tsx', 'existing step details must be preserved');
  assert.notStrictEqual(withDetail[0]?.output, GENERIC_TIMEOUT_TEXT);
});

// ---------------------------------------------------------------------------
// (2d) Poll policy: polling survives a spent stream re-attach budget.
// ---------------------------------------------------------------------------
await check('2d. status polling continues while the turn runs, even after the stream budget is spent', async () => {
  // AUDIT-MINOR (2026-12-10): the previous version of this check
  // asserted a LOCALLY-DEFINED predicate (keepPolling = (status) =>
  // !isSettledTurnStatus(status)) — it proved nothing about the real
  // poll loop. The decision is now proven two ways: the REAL
  // isSettledTurnStatus export (the loop's continue/stop decision,
  // driven directly with no local wrapper) plus static assertions on
  // the REAL poll loop body in src/App.tsx (the CLI-M2 pattern),
  // showing it loops unboundedly on non-settled snapshots and never
  // consults the stream re-attach budget.

  // The real decision function: polling continues exactly while the
  // snapshot says the turn is still running...
  assert.strictEqual(isSettledTurnStatus('running'), false, 'running is not settled, polling must continue');
  // ...and stops exactly when the snapshot reports a terminal status.
  assert.strictEqual(isSettledTurnStatus('done'), true);
  assert.strictEqual(isSettledTurnStatus('error'), true);
  assert.strictEqual(isSettledTurnStatus('exhausted'), true);
  assert.strictEqual(isSettledTurnStatus('cancelled'), true);

  // ...even after the live-stream re-attach budget is fully spent (the
  // live failure: 2 earlier breaks spent the budget, the 3rd break
  // during compile had no poll left to learn the server was alive).
  // The stream cap itself stays: it still bounds live re-attaches.
  // NOTE: canRetry() stops at 3 attempts per epoch — the 9/send total
  // is only reached across epochs re-armed by genuinely-new progress
  // (noteProgress), so the loop below re-arms between epochs.
  const budget = new StreamReattachBudget();
  while (budget.totalUsed < STREAM_BREAK_REATTACH_MAX_TOTAL_PER_SEND) {
    while (budget.canRetry()) budget.noteRetryScheduled();
    budget.noteProgress();
  }
  assert.strictEqual(budget.totalUsed, STREAM_BREAK_REATTACH_MAX_TOTAL_PER_SEND);
  assert.strictEqual(budget.canRetry(), false, 'stream re-attach stays capped at 9/send');
  assert.strictEqual(
    isSettledTurnStatus('running'),
    false,
    'a spent stream budget must NOT stop status polling while the turn runs',
  );

  // The REAL poll loop in src/App.tsx: pollTurnStatusUntilSettled.
  // It must loop unboundedly until the snapshot reports a terminal
  // status, and the 9-attempt stream cap must appear NOWHERE in it —
  // the cap bounds live-stream re-attaches only.
  const appSrc = await fs.readFile(path.join(REPO_ROOT, 'src', 'App.tsx'), 'utf-8');
  const pollStart = appSrc.indexOf('const pollTurnStatusUntilSettled = async');
  assert.ok(pollStart >= 0, 'pollTurnStatusUntilSettled must exist in src/App.tsx');
  const nextFn = appSrc.indexOf('const reattachAfterStreamBreak = async', pollStart);
  assert.ok(nextFn > pollStart, 'the poll loop body must end before the next function');
  const pollBody = appSrc.slice(pollStart, nextFn);
  assert.ok(pollBody.includes('for (;;)'), 'the status poll must loop unboundedly until settled');
  assert.ok(
    pollBody.includes('if (isSettledTurnStatus(snapshot.status))'),
    'the poll must settle exactly when the snapshot reports a terminal status',
  );
  assert.ok(
    pollBody.includes('Still running: stay silent and keep polling'),
    'a still-running snapshot must fall through to the next poll, not fail',
  );
  assert.ok(pollBody.includes('turnStatusPollDelayMs(attempt)'), 'the poll must back off between attempts');
  assert.ok(
    pollBody.includes('TURN_STATUS_POLL_MISSING_GIVE_UP'),
    'the only give-up is the missing-record streak, never the stream budget',
  );
  for (const budgetToken of ['StreamReattachBudget', 'canRetry', 'noteRetryScheduled', 'STREAM_BREAK_REATTACH_MAX_TOTAL_PER_SEND', 'totalUsed']) {
    assert.ok(!pollBody.includes(budgetToken), `the status poll must never consult the stream budget (${budgetToken})`);
  }
});

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed:\n${failures.join('\n')}`);
  process.exit(1);
}
console.log('\nAll disconnect/refresh re-attach checks passed!');
