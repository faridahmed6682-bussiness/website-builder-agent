// Refresh-resilient turns test suite:
// 1. SSE disconnect/reload NEVER cancels the turn; multi-subscriber re-attach replays full snapshot + live events
// 2. ask_question remains parked across SSE disconnect and replays to re-attached subscribers
// 3. Explicit cancelTurn(sessionId, turnId) stops only the matching turn and wakes ask_question
// 4. Live handleOrchestratedChat survives SSE close mid-turn without losing rounds or files
// 5. Failover emits clear Failover action/step events; total exhaustion preserves disk files, saves scrubbed checkpoint, and follow-up "Continue"/"retry" resumes from checkpoint
// 6. Server restart checkpoint recovery (resumeInterruptedChatTurns) & owner isolation
//
// Run: npx tsx server/agent/__tests__/test-refresh-resilient-turns.ts

import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-refresh-turns-'));
await fs.promises.mkdir(path.join(tmpDir, 'projects'), { recursive: true });
await fs.promises.mkdir(path.join(tmpDir, 'data', 'turn-checkpoints'), { recursive: true });

process.env.SERVER_AUTH_TOKEN = 'test-refresh-token';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';
process.env.NEXUS_TURN_CHECKPOINTS_DIR = path.join(tmpDir, 'data', 'turn-checkpoints');
process.chdir(tmpDir);

const {
  createActiveTurn,
  attachTurnSubscriber,
  emitTurnEvent,
  finalizeActiveTurn,
  getTurnRecordForSession,
  getActiveTurnForSession,
  loadTurnCheckpoint,
  saveTurnCheckpoint,
  clearPendingQuestionFromTurn,
} = await import('../turnState.ts');

const {
  handleOrchestratedChat,
  cancelTurn,
  clearTurnCancellation,
  isTurnCancelledFor,
  registerPendingQuestionForTest,
  hasPendingQuestionForOwner,
  resolvePendingQuestion,
  resumeInterruptedChatTurns,
} = await import('../apiOrchestrator.ts');

const { classifyIntentLocal, isMidTaskConfirmation } = await import('../intentGate.ts');
const { ownerKeyForPairing, ensureSessionAccess } = await import('../sessionOwnership.ts');
const { registerPairing } = await import('../pairingRegistry.ts');

function sseTextRound(text: string): string {
  return [
    `data: {"choices":[{"delta":{"content":${JSON.stringify(text)}}}]}`,
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":200,"completion_tokens":10}}',
    'data: [DONE]',
    '',
  ].join('\n');
}

function sseToolRound(calls: Array<{ name: string; args: Record<string, unknown> }>): string {
  const deltas = calls.map((c, i) => ({
    index: i,
    id: `call_${String(i)}`,
    type: 'function',
    function: { name: c.name, arguments: JSON.stringify(c.args) },
  }));
  return [
    `data: {"choices":[{"delta":{"tool_calls":${JSON.stringify(deltas)}}}]}`,
    'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":100,"completion_tokens":20}}',
    'data: [DONE]',
    '',
  ].join('\n');
}

class MockSseResponse extends EventEmitter {
  headers: Record<string, string> = {};
  chunks: string[] = [];
  ended = false;
  headersSent = false;

  setHeader(name: string, value: string): void {
    this.headers[name.toLowerCase()] = value;
    this.headersSent = true;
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
          const obj = JSON.parse(trimmed.replace(/^data:\s*/, '')) as Record<string, unknown>;
          out.push(obj);
        } catch {
          // ignore ping or partial
        }
      }
    }
    return out;
  }
}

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

// ---------------------------------------------------------------------------
// 1. Multi-subscriber SSE hub + refresh disconnect + replay + no phantom spinner
// ---------------------------------------------------------------------------
await check('1. SSE hub survives disconnect and replays state without phantom spinners', async () => {
  const sessionId = 'sess_hub_replay_1';
  const ownerKey = ownerKeyForPairing('pair_1');
  const turn = createActiveTurn({
    sessionId,
    ownerKey,
    mode: 'coding',
    prompt: 'Build a landing page',
  });

  const clientA = new MockSseResponse();
  attachTurnSubscriber(turn, clientA, { replayState: false });

  emitTurnEvent(turn, {
    type: 'action_step',
    step: { id: 'step_plan', kind: 'plan', label: 'Planning', status: 'done' },
  });
  emitTurnEvent(turn, {
    type: 'action_step',
    step: { id: 'step_code', kind: 'code', label: 'Writing index.html', status: 'running' },
  });
  emitTurnEvent(turn, { type: 'file_modified', filePath: `projects/${sessionId}/index.html`, action: 'created' });
  emitTurnEvent(turn, { type: 'action', action: 'Writing landing page markup...' });
  emitTurnEvent(turn, { type: 'text', text: 'Drafting hero section...' });
  emitTurnEvent(turn, { type: 'agent_status', agent: 'coder', status: 'working', detail: 'Writing HTML' });

  // Simulate browser refresh: Client A's socket closes before turn ends
  clientA.emit('close');
  assert.strictEqual(turn.subscribers.size, 0, 'closed subscriber should detach');
  assert.strictEqual(turn.record.status, 'running', 'turn must stay running on disconnect');
  assert.strictEqual(isTurnCancelledFor({ sessionId, turnId: turn.record.turnId }), false, 'disconnect must never cancel');

  // Turn continues emitting while Client B is away
  emitTurnEvent(turn, { type: 'file_modified', filePath: `projects/${sessionId}/styles.css`, action: 'created' });

  // Client B connects after reload with replayState: true
  const clientB = new MockSseResponse();
  attachTurnSubscriber(turn, clientB, { replayState: true });
  const replayEvents = clientB.parsedEvents();
  assert.strictEqual(replayEvents.some(e => e.type === 'turn_started' && e.turnId === turn.record.turnId), true);
  assert.strictEqual(replayEvents.some(e => e.type === 'file_modified' && e.filePath === `projects/${sessionId}/index.html`), true);
  assert.strictEqual(replayEvents.some(e => e.type === 'file_modified' && e.filePath === `projects/${sessionId}/styles.css`), true);
  assert.strictEqual(replayEvents.some(e => e.type === 'text' && e.text === 'Drafting hero section...'), true);

  // Live events emitted after re-attach also arrive on Client B
  emitTurnEvent(turn, { type: 'done', fullText: 'Built index.html and styles.css.' });
  await finalizeActiveTurn(turn, {
    status: 'done',
    doneFiles: [`projects/${sessionId}/index.html`, `projects/${sessionId}/styles.css`],
    pendingFiles: [],
  });

  const postEvents = clientB.parsedEvents();
  assert.strictEqual(postEvents.some(e => e.type === 'done'), true);

  const saved = await getTurnRecordForSession(sessionId, ownerKey);
  assert.ok(saved, 'saved record must exist');
  assert.strictEqual(saved.status, 'done');
  assert.strictEqual(saved.actionSteps.some(s => s.status === 'running'), false, 'no phantom running step after finish');
  assert.strictEqual(saved.teamStatuses.some(t => t.status === 'working'), false, 'no phantom working team status');
});

// ---------------------------------------------------------------------------
// 2. ask_question remains open across SSE disconnect & replays to re-attached viewer
// ---------------------------------------------------------------------------
await check('2. ask_question remains open across SSE disconnect and replays cleanly', async () => {
  const sessionId = 'sess_ask_q_1';
  const ownerKey = ownerKeyForPairing('pair_ask');
  const turn = createActiveTurn({
    sessionId,
    ownerKey,
    mode: 'coding',
    prompt: 'Make a portfolio',
  });
  const clientA = new MockSseResponse();
  attachTurnSubscriber(turn, clientA, { replayState: false });

  const { questionId: qId, promise: waitPromise } = registerPendingQuestionForTest(sessionId, undefined, ownerKey);
  emitTurnEvent(turn, {
    type: 'ask_question',
    questionId: qId,
    questions: [{ question: 'Color theme?', options: ['Dark', 'Light'] }],
  });

  // Refresh closes clientA — question must remain pending and replay on clientB
  clientA.emit('close');
  assert.strictEqual(hasPendingQuestionForOwner(ownerKey), true, 'pending question must stay alive on disconnect');

  const clientB = new MockSseResponse();
  attachTurnSubscriber(turn, clientB, { replayState: true });
  assert.strictEqual(
    clientB.parsedEvents().some(e => e.type === 'ask_question' && e.questionId === qId),
    true,
    're-attached client must receive open ask_question modal event',
  );

  // User submits answer after refresh
  const ok = resolvePendingQuestion(qId, { answers: { 'Color theme?': ['Dark'] } });
  assert.strictEqual(ok, true);
  clearPendingQuestionFromTurn(sessionId, qId);
  const resolved = await waitPromise;
  assert.deepStrictEqual(resolved.answers, { 'Color theme?': ['Dark'] });
  assert.strictEqual(turn.record.pendingQuestion, null);

  await finalizeActiveTurn(turn, { status: 'done' });
});

// ---------------------------------------------------------------------------
// 3. Explicit cancelTurn(sessionId, turnId) vs wrong turnId + waking ask_question
// ---------------------------------------------------------------------------
await check('3. Explicit cancel checks turnId and wakes parked ask_question', async () => {
  const sessionId = 'sess_cancel_turnid';
  const ownerKey = ownerKeyForPairing('pair_cancel');
  clearTurnCancellation(sessionId);
  const turn = createActiveTurn({ sessionId, ownerKey, mode: 'coding', prompt: 'Cancel test' });

  const { promise: qPromise } = registerPendingQuestionForTest(sessionId, undefined, ownerKey);

  // Stale wrong turnId must NOT cancel active turn
  cancelTurn(sessionId, 'turn_stale_other');
  assert.strictEqual(isTurnCancelledFor({ sessionId, turnId: turn.record.turnId }), false);
  assert.strictEqual(hasPendingQuestionForOwner(ownerKey), true);

  // Matching turnId cancels immediately and wakes parked question as skipped
  cancelTurn(sessionId, turn.record.turnId);
  assert.strictEqual(isTurnCancelledFor({ sessionId, turnId: turn.record.turnId }), true);
  const answer = await qPromise;
  assert.strictEqual(answer.skipped, true, 'explicit cancel should skip pending question');

  clearTurnCancellation(sessionId, turn.record.turnId);
  await finalizeActiveTurn(turn, { status: 'cancelled' });
});

// ---------------------------------------------------------------------------
// 4. End-to-end handleOrchestratedChat survives browser disconnect mid-stream
// ---------------------------------------------------------------------------
await check('4. handleOrchestratedChat finishes even after initial SSE client closes', async () => {
  const pairingId = 'pair_e2e_disconnect';
  const sessionId = 'sess_e2e_disconnect';
  const ownerKey = ownerKeyForPairing(pairingId);
  ensureSessionAccess(sessionId, ownerKey);
  clearTurnCancellation(sessionId);

  const origFetch = globalThis.fetch;
  let fetchCallCount = 0;
  let releaseRound2!: () => void;
  const round2Barrier = new Promise<void>((r) => { releaseRound2 = r; });
  // Resolved by the mocked fetch the moment round 2 starts (see below).
  // Check 4 waits on this event, not on a wall-clock deadline: see the
  // wait below for why a deadline on reaching round 2 is a race.
  let resolveRound2Started!: () => void;
  const round2Started = new Promise<void>((r) => { resolveRound2Started = r; });

  globalThis.fetch = (async () => {
    fetchCallCount++;
    if (fetchCallCount === 2) resolveRound2Started();
    if (fetchCallCount === 1) {
      const sse = sseToolRound([
        { name: 'read_skill', args: { SkillName: 'frontend-design' } },
        {
          name: 'write_to_file',
          args: {
            TargetFile: `projects/${sessionId}/index.html`,
            CodeContent: '<!DOCTYPE html><html lang="en"><head><title>Resilient</title><meta name="description" content="Resilient page"><meta property="og:title" content="Resilient"></head><body><h1>Resilient</h1></body></html>',
            Overwrite: true,
          },
        },
      ]);
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    // Wait until test simulates refresh close during round 2!
    await round2Barrier;
    return new Response(sseTextRound('Created your resilient page successfully.'), {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  }) as typeof fetch;

  try {
    const resA = new MockSseResponse();
    const runPromise = handleOrchestratedChat({
      messages: [{ role: 'user', parts: [{ text: 'Create a simple HTML page at projects/sess_e2e_disconnect/index.html and summarize.' }] }],
      mode: 'coding',
      multiAgent: false,
      sessionId,
      pairingId,
      userKeys: [{ id: 'k_groq_live', name: 'Groq1', provider: 'groq', apiKey: 'gsk_test1234567890abcdefghij', model: 'llama-3.3-70b-versatile', rpmLimit: 30, isActive: true }],
      preferOnlyCustomKeys: true,
    }, resA);

    // Wait until round 1 tool write finishes and round 2 enters fetch.
    // Event-driven, not a wall-clock deadline: reaching round 2 is pure
    // local work (turn setup + round-1 read_skill/write_to_file, no
    // network), but it is arbitrarily slow under load — measured 22.8s
    // just to reach the FIRST fetch at load avg ~25, and >47s (first
    // fetch never arrived) at load avg ~86, so the old 5s polling
    // deadline failed correct code. The 120s timeout below is only a
    // hang guard, and matches the turn's own per-round abort
    // (makeTurnAbortSignal 120_000); timer starvation can only delay
    // it, never fire it early. If the turn settles first (error path),
    // stop waiting and let `await runPromise` surface the real error.
    const hangGuard = new Promise<'timeout'>((resolve) => {
      const timer = setTimeout(() => resolve('timeout'), 120_000);
      timer.unref();
    });
    const turnSettled = runPromise.then(
      () => 'settled' as const,
      () => 'settled' as const,
    );
    const outcome = await Promise.race([
      round2Started.then(() => 'started' as const),
      turnSettled,
      hangGuard,
    ]);
    if (outcome === 'settled') await runPromise; // rethrow the turn's real error
    assert.ok(outcome === 'started', 'should reach round 2 within 120s');

    // Simulate page refresh disconnecting resA BEFORE round 2 returns!
    resA.emit('close');
    const activeTurn = getActiveTurnForSession(sessionId);
    assert.ok(activeTurn, 'activeTurn must remain live after SSE close');

    // Attach resB as reloaded browser tab
    const resB = new MockSseResponse();
    attachTurnSubscriber(activeTurn, resB, { replayState: true });

    // Now let round 2 complete
    releaseRound2();
    await runPromise;

    const savedHtml = await fs.promises.readFile(path.join(tmpDir, 'projects', sessionId, 'index.html'), 'utf-8');
    assert.ok(savedHtml.includes('<h1>Resilient</h1>'), 'written file must exist on disk');

    const bEvents = resB.parsedEvents();
    assert.strictEqual(bEvents.some(e => e.type === 'done'), true, 're-attached client must receive done event');
    const persisted = await getTurnRecordForSession(sessionId, ownerKey);
    assert.strictEqual(persisted?.status, 'done');
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ---------------------------------------------------------------------------
// 5. Failover logging + exhaustion checkpoint + follow-up Continue intent & resume
// ---------------------------------------------------------------------------
await check('5. Failover logs emitted, exhaustion preserves files & saves checkpoint, Continue resumes cleanly', async () => {
  const pairingId = 'pair_exhaust';
  const sessionId = 'sess_exhaust_resume';
  const ownerKey = ownerKeyForPairing(pairingId);
  ensureSessionAccess(sessionId, ownerKey);
  clearTurnCancellation(sessionId);

  // Pre-seed one finished file and a tasks.md tracking 1 done + 1 pending file
  const projDir = path.join(tmpDir, 'projects', sessionId);
  await fs.promises.mkdir(projDir, { recursive: true });
  await fs.promises.writeFile(path.join(projDir, 'index.html'), '<!DOCTYPE html><html><body><h1>Saved</h1></body></html>', 'utf-8');
  await fs.promises.writeFile(
    path.join(projDir, 'tasks.md'),
    `- [x] projects/${sessionId}/index.html\n- [ ] projects/${sessionId}/checkout.html\n`,
    'utf-8',
  );

  const origFetch = globalThis.fetch;
  let mode: 'fail_all' | 'succeed_resume' = 'fail_all';
  let capturedResumePrompt = '';

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const bodyStr = typeof init?.body === 'string' ? init.body : '';
    if (mode === 'fail_all') {
      return new Response(JSON.stringify({ error: { message: 'rate limit exceeded on free tier' } }), {
        status: 429,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    capturedResumePrompt = bodyStr;
    return new Response(sseTextRound('Finished remaining checkout.html from checkpoint.'), {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  }) as typeof fetch;

  try {
    const resFail = new MockSseResponse();
    await handleOrchestratedChat({
      messages: [{ role: 'user', parts: [{ text: 'Build my store with checkout.html' }] }],
      mode: 'coding',
      sessionId,
      pairingId,
      userKeys: [
        { id: 'k_g1', name: 'Groq Primary', provider: 'groq', apiKey: 'gsk_secretprimaryshouldscrub111', model: 'llama-3.3-70b-versatile', rpmLimit: 30, isActive: true },
        { id: 'k_or1', name: 'OpenRouter Backup', provider: 'openrouter', apiKey: 'sk-or-v1-secretbackup222', model: 'openrouter/free', rpmLimit: 30, isActive: true },
      ],
      preferOnlyCustomKeys: true,
    }, resFail);

    const events = resFail.parsedEvents();
    const failoverLogged = events.some(
      (e) =>
        (e.type === 'action' && typeof e.action === 'string' && e.action.includes('Failover:')) ||
        (e.type === 'action_step' && typeof (e.step as Record<string, unknown>)?.label === 'string' && String((e.step as Record<string, unknown>).label).includes('Failover:')),
    );
    assert.strictEqual(failoverLogged, true, 'must emit clear Failover step/action naming failed key and next target');

    const errEvt = events.find(e => e.type === 'error');
    assert.ok(errEvt, 'must emit error event when all APIs exhausted');
    assert.strictEqual(errEvt.isExhausted, true, 'error event must be marked isExhausted');

    // Disk file must remain untouched
    assert.strictEqual(fs.existsSync(path.join(projDir, 'index.html')), true);

    // Checkpoint must be saved with status 'exhausted', scrubbed of raw keys
    const savedCp = await loadTurnCheckpoint(sessionId);
    assert.ok(savedCp, 'exhausted checkpoint must be persisted on disk');
    assert.strictEqual(savedCp.status, 'exhausted');
    assert.ok(savedCp.failedApis.length >= 2, 'must record failed API attempts');
    const cpRaw = await fs.promises.readFile(path.join(process.env.NEXUS_TURN_CHECKPOINTS_DIR!, `${sessionId}.json`), 'utf-8');
    assert.strictEqual(cpRaw.includes('gsk_secretprimaryshouldscrub111'), false, 'raw API keys must never be persisted');
    assert.strictEqual(cpRaw.includes('sk-or-v1-secretbackup222'), false, 'raw OpenRouter keys must never be persisted');

    // Intent gate must treat "Continue" & "retry" as task continuations when checkpoint is incomplete
    assert.strictEqual(isMidTaskConfirmation('Continue', [], { hasPendingQuestion: false, hasIncompleteCheckpoint: true }), true);
    assert.strictEqual(classifyIntentLocal('retry', [], { hasPendingQuestion: false, hasIncompleteCheckpoint: true }), 'task');

    // Follow-up Continue resumes from checkpoint!
    mode = 'succeed_resume';
    const resResume = new MockSseResponse();
    await handleOrchestratedChat({
      messages: [
        { role: 'user', parts: [{ text: 'Build my store with checkout.html' }] },
        { role: 'model', parts: [{ text: String(errEvt.error) }] },
        { role: 'user', parts: [{ text: 'Continue' }] },
      ],
      mode: 'coding',
      sessionId,
      pairingId,
      userKeys: [
        { id: 'k_g_working', name: 'Groq Working', provider: 'groq', apiKey: 'gsk_workingkey99999999999', model: 'llama-3.3-70b-versatile', rpmLimit: 30, isActive: true },
      ],
      preferOnlyCustomKeys: true,
    }, resResume);

    assert.ok(capturedResumePrompt.includes('SAVED CHECKPOINT RESUME'), 'follow-up turn must inject SAVED CHECKPOINT RESUME brief');
    assert.strictEqual(resResume.parsedEvents().some(e => e.type === 'done'), true);
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ---------------------------------------------------------------------------
// 6. Security ownership check + post-restart checkpoint recovery
// ---------------------------------------------------------------------------
await check('6. Ownership isolation and post-restart resumeInterruptedChatTurns', async () => {
  const pairingOwner = 'pair_restart_owner';
  registerPairing(pairingOwner);
  const foreignOwner = ownerKeyForPairing('pair_restart_stranger');
  const sessionId = 'sess_restart_recover';
  const ownerKey = ownerKeyForPairing(pairingOwner);
  ensureSessionAccess(sessionId, ownerKey);
  clearTurnCancellation(sessionId);

  const projDir = path.join(tmpDir, 'projects', sessionId);
  await fs.promises.mkdir(projDir, { recursive: true });
  await fs.promises.writeFile(path.join(projDir, 'index.html'), '<!DOCTYPE html><html><body>Part 1</body></html>', 'utf-8');

  await saveTurnCheckpoint({
    turnId: 'turn_interrupted_1',
    sessionId,
    ownerKey,
    mode: 'coding',
    prompt: 'Build multi-page site sk-secret-inline-leak-check-1234',
    status: 'running',
    startedAt: Date.now() - 5000,
    updatedAt: Date.now() - 2000,
    actionSteps: [{ id: 's1', kind: 'code', label: 'Wrote index.html', status: 'done', timestamp: Date.now() - 4000 }],
    activityLogs: ['Wrote index.html'],
    actionLog: 'Writing about.html...',
    modifiedFiles: [`projects/${sessionId}/index.html`],
    committedText: 'Started building...',
    teamStatuses: [],
    pendingQuestion: null,
    failedApis: [],
    doneFiles: [`projects/${sessionId}/index.html`],
    pendingFiles: [`projects/${sessionId}/about.html`],
    failedFiles: [],
    checkpoint: {
      roundsCompleted: 1,
      mutatedFiles: [`projects/${sessionId}/index.html`],
      didMutateFiles: true,
      calledAnyTool: true,
      planCompleted: false,
      skillsRead: [],
      repairRounds: 0,
      repairOutputTokens: 0,
      turnStartedAtMs: Date.now() - 5000,
      verificationDone: false,
      continuationNudges: 0,
      reviewed: false,
    },
  });

  // Foreign owner cannot view checkpoint record
  const foreignRead = await getTurnRecordForSession(sessionId, foreignOwner);
  assert.strictEqual(foreignRead, null, 'foreign owner must not see checkpoint');

  // Verify raw inline secret key was scrubbed on disk
  const rawDisk = await fs.promises.readFile(path.join(process.env.NEXUS_TURN_CHECKPOINTS_DIR!, `${sessionId}.json`), 'utf-8');
  assert.strictEqual(rawDisk.includes('sk-secret-inline-leak-check-1234'), false, 'inline secret material must be scrubbed');

  const origFetch = globalThis.fetch;
  let resumedSawContext = false;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const bodyStr = typeof init?.body === 'string' ? init.body : '';
    if (bodyStr.includes('SAVED CHECKPOINT RESUME') && bodyStr.includes(`projects/${sessionId}/index.html`)) {
      resumedSawContext = true;
    }
    return new Response(sseTextRound('Resumed after restart and completed.'), {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  }) as typeof fetch;

  try {
    process.env.GROQ_API_KEYS = 'gsk_bootresumekey1234567890';
    const resumedCount = await resumeInterruptedChatTurns();
    assert.strictEqual(resumedCount, 1, 'must resume 1 interrupted checkpoint');
    const deadline = Date.now() + 10000;
    let after = await getTurnRecordForSession(sessionId, ownerKey);
    while ((!resumedSawContext || after?.status === 'running') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 30));
      after = await getTurnRecordForSession(sessionId, ownerKey);
    }
    assert.strictEqual(resumedSawContext, true, 'boot recovery must resume interrupted turn with SAVED CHECKPOINT RESUME');
    assert.strictEqual(after?.status, 'done');
  } finally {
    process.env.GROQ_API_KEYS = '';
    globalThis.fetch = origFetch;
  }
});

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed:\n${failures.join('\n')}`);
  process.exit(1);
}
console.log('\nAll refresh-resilient turn checks passed!');
