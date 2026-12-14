// Boot-resume staleness test suite:
// 1. Pure age helpers: exactly-at-bound resumes, 1 ms over does not;
//    missing updatedAt falls back to startedAt; age formatting.
// 2. markStaleInterruptedCheckpoint: stale record becomes status 'error'
//    with a stale note, files/snapshot preserved, still loadable for
//    explicit resume.
// 3. Mixed-age boot resume: resumeInterruptedChatTurns resumes ONLY the
//    young checkpoint, marks the stale ones interrupted (logged with
//    turnId + age), never re-drives the stale ones, and a second boot
//    pass resumes nothing.
//
// Run: npx tsx server/agent/__tests__/test-boot-resume-staleness.ts

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-boot-resume-'));
await fs.promises.mkdir(path.join(tmpDir, 'projects'), { recursive: true });
await fs.promises.mkdir(path.join(tmpDir, 'data', 'turn-checkpoints'), { recursive: true });

process.env.SERVER_AUTH_TOKEN = 'test-boot-resume-token';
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
  getTurnRecordForSession,
  getActiveTurnForSession,
  loadTurnCheckpoint,
  RESUME_STALENESS_MS,
  checkpointAgeMs,
  formatCheckpointAgeMs,
  isCheckpointStaleForResume,
  markStaleInterruptedCheckpoint,
} = await import('../turnState.ts');

const {
  resumeInterruptedChatTurns,
  clearTurnCancellation,
} = await import('../apiOrchestrator.ts');

const { ownerKeyForPairing, ensureSessionAccess } = await import('../sessionOwnership.ts');
const { registerPairing } = await import('../pairingRegistry.ts');
registerPairing('pair_boot_resume_owner');

function sseTextRound(text: string): string {
  return [
    `data: {"choices":[{"delta":{"content":${JSON.stringify(text)}}}]}`,
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":200,"completion_tokens":10}}',
    'data: [DONE]',
    '',
  ].join('\n');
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

const HOUR_MS = 60 * 60 * 1000;
const ownerKey = ownerKeyForPairing('pair_boot_resume_owner');

type PersistedTurnRecord = import('../turnState.ts').PersistedTurnRecord;

function makeRecord(sessionId: string, turnId: string, promptMarker: string, updatedAt: number): PersistedTurnRecord {
  return {
    turnId,
    sessionId,
    ownerKey,
    mode: 'coding',
    prompt: `Build task ${promptMarker} — add about.html to the site`,
    status: 'running',
    startedAt: updatedAt - 60_000,
    updatedAt,
    actionSteps: [{ id: 's1', kind: 'code', label: 'Wrote index.html', status: 'done', timestamp: updatedAt - 30_000 }],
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
      turnStartedAtMs: updatedAt - 60_000,
      verificationDone: false,
      continuationNudges: 0,
      reviewed: false,
    },
  };
}

async function seedCheckpoint(rec: PersistedTurnRecord): Promise<void> {
  // Write the JSON directly: saveTurnCheckpoint would stamp updatedAt
  // with Date.now(), which cannot seed an old checkpoint.
  await fs.promises.writeFile(
    path.join(process.env.NEXUS_TURN_CHECKPOINTS_DIR!, `${rec.sessionId}.json`),
    JSON.stringify(rec, null, 2),
    'utf-8',
  );
}

// ---------------------------------------------------------------------------
// 1. Pure age helpers + bound value
// ---------------------------------------------------------------------------
await check('1. Staleness bound is 24h; boundary ages decide correctly', async () => {
  assert.strictEqual(RESUME_STALENESS_MS, 24 * HOUR_MS, 'bound must be 24 hours by default');
  const now = Date.now();
  assert.strictEqual(isCheckpointStaleForResume({ updatedAt: now - 60_000, startedAt: now - 120_000 }, now), false, '1h old must resume');
  assert.strictEqual(isCheckpointStaleForResume({ updatedAt: now - RESUME_STALENESS_MS, startedAt: now }, now), false, 'exactly at the bound must still resume');
  assert.strictEqual(isCheckpointStaleForResume({ updatedAt: now - RESUME_STALENESS_MS - 1, startedAt: now }, now), true, '1ms past the bound must not resume');
  assert.strictEqual(isCheckpointStaleForResume({ updatedAt: now - 25 * HOUR_MS, startedAt: now }, now), true, '25h old must not resume');
  // Missing/zero updatedAt falls back to startedAt.
  assert.strictEqual(isCheckpointStaleForResume({ updatedAt: 0, startedAt: now - 25 * HOUR_MS }, now), true, 'stale startedAt with no updatedAt must not resume');
  assert.strictEqual(isCheckpointStaleForResume({ updatedAt: 0, startedAt: now - 60_000 }, now), false, 'young startedAt with no updatedAt must resume');
  assert.strictEqual(checkpointAgeMs({ updatedAt: now - 90_000, startedAt: now }, now), 90_000);
  assert.strictEqual(formatCheckpointAgeMs(25 * HOUR_MS), '25.0h');
  assert.strictEqual(formatCheckpointAgeMs(10 * 24 * HOUR_MS), '10.0d');
});

// ---------------------------------------------------------------------------
// 2. markStaleInterruptedCheckpoint
// ---------------------------------------------------------------------------
await check('2. Stale marking: status error + stale note, files kept, still loadable', async () => {
  const sessionId = 'sess_mark_stale';
  const now = Date.now();
  const rec = makeRecord(sessionId, 'turn_mark_stale_1', 'MARK-STALE-ONLY', now - 30 * HOUR_MS);
  await seedCheckpoint(rec);
  await markStaleInterruptedCheckpoint(rec, now);
  const after = await loadTurnCheckpoint(sessionId);
  assert.ok(after, 'stale-marked checkpoint must still be loadable (explicit resume path)');
  assert.strictEqual(after.status, 'error');
  assert.ok(typeof after.finalError === 'string' && /stale/i.test(after.finalError), 'finalError must say the turn was skipped as stale');
  assert.ok(after.finalError.includes('30.0h'), 'finalError must name the age');
  assert.ok(after.finalError.includes('24.0h'), 'finalError must name the bound');
  assert.ok(after.activityLogs.some((l: string) => /stale/i.test(l)), 'activity log must record the stale skip');
  assert.deepStrictEqual(after.doneFiles, [`projects/${sessionId}/index.html`], 'done files must be preserved');
  assert.deepStrictEqual(after.pendingFiles, [`projects/${sessionId}/about.html`], 'pending files must be preserved');
  assert.deepStrictEqual(after.checkpoint?.mutatedFiles, [`projects/${sessionId}/index.html`], 'snapshot must be preserved');
  assert.strictEqual(after.prompt, rec.prompt, 'prompt must be preserved for explicit resume');
});

// ---------------------------------------------------------------------------
// 3. Mixed-age boot resume
// ---------------------------------------------------------------------------
await check('3. Mixed-age boot resume: only the young checkpoint is re-driven', async () => {
  const now = Date.now();
  const youngSession = 'sess_resume_young';
  const stale25Session = 'sess_resume_25h';
  const stale10dSession = 'sess_resume_10d';
  const youngTurn = 'turn_resume_young_1';
  const stale25Turn = 'turn_resume_25h_1';
  const stale10dTurn = 'turn_resume_10d_1';

  for (const sessionId of [youngSession, stale25Session, stale10dSession]) {
    ensureSessionAccess(sessionId, ownerKey);
    clearTurnCancellation(sessionId);
    const projDir = path.join(tmpDir, 'projects', sessionId);
    await fs.promises.mkdir(projDir, { recursive: true });
    await fs.promises.writeFile(path.join(projDir, 'index.html'), '<!DOCTYPE html><html><body>Part 1</body></html>', 'utf-8');
  }

  await seedCheckpoint(makeRecord(youngSession, youngTurn, 'MARKER-YOUNG-RESUME', now - 1 * HOUR_MS));
  await seedCheckpoint(makeRecord(stale25Session, stale25Turn, 'MARKER-STALE-25H', now - 25 * HOUR_MS));
  await seedCheckpoint(makeRecord(stale10dSession, stale10dTurn, 'MARKER-STALE-10D', now - 10 * 24 * HOUR_MS));

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, _init?: RequestInit) => {
    return new Response(sseTextRound('Resumed after restart and completed.'), {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  }) as typeof fetch;

  const origLog = console.log;
  const bootLogs: string[] = [];
  console.log = ((...args: unknown[]) => {
    bootLogs.push(args.map((a) => String(a)).join(' '));
  }) as typeof console.log;

  try {
    process.env.GROQ_API_KEYS = 'gsk_bootresumekey1234567890';
    const resumedCount = await resumeInterruptedChatTurns();
    assert.strictEqual(resumedCount, 1, 'must resume exactly 1 (young) checkpoint');

    // The young turn is kicked off headlessly (fire-and-forget): it
    // registers as the live turn shortly after the call returns, so poll
    // briefly for it — or for its completion if it finished very fast.
    // Stale sessions must never get a live turn.
    assert.strictEqual(getActiveTurnForSession(stale25Session), null, '25h checkpoint must have no live turn');
    assert.strictEqual(getActiveTurnForSession(stale10dSession), null, '10-day checkpoint must have no live turn');
    {
      const liveDeadline = Date.now() + 30000;
      let sawLiveOrFinished = false;
      while (Date.now() < liveDeadline) {
        if (getActiveTurnForSession(youngSession)) { sawLiveOrFinished = true; break; }
        const rec = await getTurnRecordForSession(youngSession, ownerKey);
        if (rec && rec.status !== 'running') { sawLiveOrFinished = true; break; }
        await new Promise((r) => setTimeout(r, 200));
      }
      assert.ok(sawLiveOrFinished, 'young checkpoint must have a live resumed turn (or finish)');
    }

    // Young turn runs to completion. (Slow on a loaded VM — the cold
    // process routes via the embedded router, not the mocked fetch —
    // so allow up to 180 s; per-file budget is 300 s.)
    const deadline = Date.now() + 180000;
    let young = await getTurnRecordForSession(youngSession, ownerKey);
    while (young?.status === 'running' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 1000));
      young = await getTurnRecordForSession(youngSession, ownerKey);
    }
    assert.strictEqual(young?.status, 'done', 'young checkpoint must complete after boot resume');
    assert.ok(
      (young?.actionSteps ?? []).some((s) => s.label.includes('Resumed interrupted turn')),
      'young turn must record the resume step (it was actually re-driven)',
    );

    // Every skipped stale checkpoint is logged at boot with turnId + age.
    const skipLogs = bootLogs.filter((l) => l.includes('Skipping stale interrupted turn'));
    assert.strictEqual(skipLogs.length, 2, 'must log one skip line per stale checkpoint');
    assert.ok(skipLogs.some((l) => l.includes(stale25Turn) && l.includes('25.0h')), '25h skip log must name turnId + age');
    assert.ok(skipLogs.some((l) => l.includes(stale10dTurn) && l.includes('10.0d')), '10d skip log must name turnId + age');

    // Stale checkpoints are marked interrupted, not deleted, still resumable,
    // and were never re-driven (no resume step in their records).
    for (const [sessionId, marker] of [[stale25Session, 'MARKER-STALE-25H'], [stale10dSession, 'MARKER-STALE-10D']] as const) {
      const after = await loadTurnCheckpoint(sessionId);
      assert.ok(after, `${sessionId} must still exist on disk`);
      assert.strictEqual(after.status, 'error', `${sessionId} must be marked interrupted`);
      assert.ok(typeof after.finalError === 'string' && /stale/i.test(after.finalError), `${sessionId} finalError must say stale`);
      assert.ok(after.prompt.includes(marker), `${sessionId} prompt must be preserved for explicit resume`);
      assert.deepStrictEqual(after.pendingFiles, [`projects/${sessionId}/about.html`]);
      assert.strictEqual(
        after.actionSteps.some((s) => s.label.includes('Resumed interrupted turn')),
        false,
        `${sessionId} must never have been re-driven`,
      );
    }

    // A second boot pass resumes nothing: young is done, stale are 'error'.
    assert.strictEqual(await resumeInterruptedChatTurns(), 0, 'second boot pass must resume nothing');
  } finally {
    process.env.GROQ_API_KEYS = '';
    globalThis.fetch = origFetch;
    console.log = origLog;
  }
});

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed:\n${failures.join('\n')}`);
  process.exit(1);
}
console.log('\nAll boot-resume staleness checks passed!');
