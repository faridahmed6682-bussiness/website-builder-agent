// Repo-work resume / checkpoint (R3).
//
// Run: npx tsx server/agent/__tests__/test-repo-work-resume.ts
// Exit 0 on pass, non-zero on failure.
//
// Covers: checkpoint save/load round-trip (every RepoWorkState field
// survives), and the resume safety rule — resuming an interrupted
// task at phase 'pushed' / 'pr-opened' (or 'done') must NEVER re-push
// or re-open a PR (the injected publish function gets 0 calls and the
// existing prUrl is reported as-is), while resuming a mid-task phase
// ('changed') continues from that phase (the next phase executed is
// the one after 'changed': 'tested').
//
// Checkpoints live in a temp dir under $HOME (never /tmp — 512MB
// tmpfs) and the process chdirs there BEFORE importing the stub, the
// same pattern as test-agent-github-pairing.ts.
//
// NOTE: runs against the REAL R1 module (server/agent/repoWork.ts)
// after integration — the checkpoint store is the existing
// turn-checkpoint store, and resumeRepoWork follows the adopted R3
// semantics (unknown session → null, 'failed' → as-is).
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { RepoWorkState } from '../repoWork.ts';

const ORIGINAL_CWD = process.cwd();
const TMP_DIR = await fs.mkdtemp(path.join(os.homedir(), '.wba-repo-work-test-'));
process.chdir(TMP_DIR);

const { saveRepoWorkCheckpoint, loadRepoWorkCheckpoint, resumeRepoWork } =
  await import('../repoWork.ts');
const { ensureSessionAccess } = await import('../sessionOwnership.ts');

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function fullState(overrides: Partial<RepoWorkState> = {}): RepoWorkState {
  return {
    sessionId: 'sess_resume_1',
    pairingId: 'aa'.repeat(16),
    repo: 'owner/allowed-repo',
    issueNumber: 123,
    task: 'fix the login bug',
    branch: 'repo-work/issue-123-fix-login-bug',
    baseBranch: 'main',
    phase: 'pushed',
    filesChanged: ['src/login.ts', 'src/login.test.ts'],
    testSummary: 'tests: 12 passed, 0 failed',
    prNumber: 42,
    prUrl: 'https://github.com/owner/allowed-repo/pull/42',
    ...overrides,
  };
}

/** A publish mock that records every call — resume must never call it. */
function countingPublish() {
  let calls = 0;
  const callsArgs: unknown[] = [];
  const fn = async (opts: unknown) => {
    calls += 1;
    callsArgs.push(opts);
    return { branch: 'repo-work/issue-123-fix-login-bug', prNumber: 99, prUrl: 'https://example.invalid/pull/99' };
  };
  return { fn, calls: () => calls, args: () => callsArgs };
}

try {
  await check('checkpoint: save/load round-trip preserves every field', async () => {
    const state = fullState();
    await saveRepoWorkCheckpoint(state);
    const loaded = await loadRepoWorkCheckpoint(state.sessionId);
    assert.deepStrictEqual(loaded, state);
  });

  await check('checkpoint: failed state round-trips its error, no pr fields', async () => {
    const state = fullState({
      sessionId: 'sess_resume_failed',
      phase: 'failed',
      prNumber: undefined,
      prUrl: undefined,
      error: 'npm test: 2 failures in login.test.ts',
    });
    delete state.prNumber;
    delete state.prUrl;
    await saveRepoWorkCheckpoint(state);
    const loaded = await loadRepoWorkCheckpoint(state.sessionId);
    assert.deepStrictEqual(loaded, state);
    assert.strictEqual(loaded?.error, 'npm test: 2 failures in login.test.ts');
    assert.strictEqual(loaded?.prUrl, undefined);
  });

  await check('checkpoint: load of an unknown session returns null', async () => {
    assert.strictEqual(await loadRepoWorkCheckpoint('sess_does_not_exist'), null);
  });

  await check('checkpoint: load with a different pairing refuses (ownership, M2)', async () => {
    const state = fullState({ sessionId: 'sess_resume_owner', pairingId: 'aa'.repeat(16) });
    await saveRepoWorkCheckpoint(state);
    // First claim the session for pairing A; a different pairing
    // must not be able to read the checkpoint at all.
    assert.strictEqual(ensureSessionAccess(state.sessionId, 'aa'.repeat(16)), true);
    assert.strictEqual(await loadRepoWorkCheckpoint(state.sessionId, 'bb'.repeat(16)), null);
    assert.deepStrictEqual(await loadRepoWorkCheckpoint(state.sessionId, 'aa'.repeat(16)), state);
  });

  await check('checkpoint: later save overwrites the earlier phase', async () => {
    const state = fullState({ sessionId: 'sess_resume_overwrite', phase: 'changed' });
    delete state.prNumber;
    delete state.prUrl;
    await saveRepoWorkCheckpoint(state);
    await saveRepoWorkCheckpoint({ ...state, phase: 'tested', testSummary: 'tests: 12 passed' });
    const loaded = await loadRepoWorkCheckpoint(state.sessionId);
    assert.strictEqual(loaded?.phase, 'tested');
    assert.strictEqual(loaded?.testSummary, 'tests: 12 passed');
  });

  await check('resume: phase pushed never re-pushes (0 publish calls, prUrl kept)', async () => {
    const state = fullState({ sessionId: 'sess_resume_pushed', phase: 'pushed' });
    await saveRepoWorkCheckpoint(state);
    const publish = countingPublish();
    const resumed = await resumeRepoWork(state.sessionId, { publish: publish.fn });
    assert.strictEqual(publish.calls(), 0, 'resume at pushed must not call publish');
    assert.strictEqual(resumed?.phase, 'pushed');
    assert.strictEqual(resumed?.prUrl, 'https://github.com/owner/allowed-repo/pull/42');
    assert.strictEqual(resumed?.prNumber, 42);
  });

  await check('resume: phase pr-opened never re-opens a PR (0 publish calls, prUrl kept)', async () => {
    const state = fullState({ sessionId: 'sess_resume_pr_opened', phase: 'pr-opened' });
    await saveRepoWorkCheckpoint(state);
    const publish = countingPublish();
    const resumed = await resumeRepoWork(state.sessionId, { publish: publish.fn });
    assert.strictEqual(publish.calls(), 0, 'resume at pr-opened must not call publish');
    assert.strictEqual(resumed?.phase, 'pr-opened');
    assert.strictEqual(resumed?.prUrl, 'https://github.com/owner/allowed-repo/pull/42');
    assert.strictEqual(resumed?.prNumber, 42);
  });

  await check('resume: phase done never re-publishes (0 publish calls)', async () => {
    const state = fullState({ sessionId: 'sess_resume_done', phase: 'done' });
    await saveRepoWorkCheckpoint(state);
    const publish = countingPublish();
    const resumed = await resumeRepoWork(state.sessionId, { publish: publish.fn });
    assert.strictEqual(publish.calls(), 0, 'resume at done must not call publish');
    assert.strictEqual(resumed?.phase, 'done');
  });

  await check('resume: button-started draft-PR run resumed at pr-opened reports the draft PR, never re-opens', async () => {
    // Part A: the button flow's checkpoint records the derived branch
    // + the draft PR it opened. A resume ("Continue" / boot resume)
    // must report that PR as-is — publish is never called again, so
    // no second push and no second (non-draft) PR can appear.
    const state = fullState({
      sessionId: 'sess_resume_button_draft',
      phase: 'pr-opened',
      branch: 'repo-work/issue-123-fix-the-login-bug',
      prNumber: 42,
      prUrl: 'https://github.com/owner/allowed-repo/pull/42',
    });
    await saveRepoWorkCheckpoint(state);
    const publish = countingPublish();
    const resumed = await resumeRepoWork(state.sessionId, { publish: publish.fn });
    assert.strictEqual(publish.calls(), 0, 'resume at pr-opened must not call publish');
    assert.strictEqual(resumed?.phase, 'pr-opened');
    assert.strictEqual(resumed?.branch, 'repo-work/issue-123-fix-the-login-bug');
    assert.strictEqual(resumed?.prNumber, 42);
    assert.strictEqual(resumed?.prUrl, 'https://github.com/owner/allowed-repo/pull/42');
  });

  await check("resume: phase changed continues from that phase (next executed is 'tested')", async () => {
    const state = fullState({ sessionId: 'sess_resume_changed', phase: 'changed' });
    delete state.prNumber;
    delete state.prUrl;
    await saveRepoWorkCheckpoint(state);
    const publish = countingPublish();
    let testRuns = 0;
    const resumed = await resumeRepoWork(state.sessionId, {
      publish: publish.fn,
      runTests: async () => {
        testRuns += 1;
        return 'tests: 12 passed, 0 failed';
      },
    });
    assert.strictEqual(testRuns, 1, 'resume at changed must run the tests exactly once');
    assert.strictEqual(publish.calls(), 0, 'testing does not publish');
    assert.strictEqual(resumed?.phase, 'tested', "the next phase after 'changed' is 'tested'");
    assert.strictEqual(resumed?.testSummary, 'tests: 12 passed, 0 failed');
    // And the advance is persisted, not just returned.
    const reloaded = await loadRepoWorkCheckpoint(state.sessionId);
    assert.strictEqual(reloaded?.phase, 'tested');
    assert.strictEqual(reloaded?.testSummary, 'tests: 12 passed, 0 failed');
  });

  await check('resume: unknown session returns null, publish never called', async () => {
    const publish = countingPublish();
    assert.strictEqual(await resumeRepoWork('sess_no_such_session', { publish: publish.fn }), null);
    assert.strictEqual(publish.calls(), 0);
  });

  await check('resume: phase failed returns the state as-is (0 publish calls)', async () => {
    const state = fullState({
      sessionId: 'sess_resume_failed2',
      phase: 'failed',
      error: 'npm test: 2 failures',
    });
    delete state.prNumber;
    delete state.prUrl;
    await saveRepoWorkCheckpoint(state);
    const publish = countingPublish();
    const resumed = await resumeRepoWork(state.sessionId, { publish: publish.fn });
    assert.strictEqual(publish.calls(), 0);
    assert.strictEqual(resumed?.phase, 'failed');
    assert.strictEqual(resumed?.error, 'npm test: 2 failures');
  });
} finally {
  process.chdir(ORIGINAL_CWD);
  await fs.rm(TMP_DIR, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`repo-work-resume: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`repo-work-resume: all ${String(checks)} checks passed`);
