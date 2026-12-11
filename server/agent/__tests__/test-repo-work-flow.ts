// Repo-work flow test suite (R1).
//
// Run: npx tsx server/agent/__tests__/test-repo-work-flow.ts
// Exit 0 on pass, non-zero on failure.
//
// Covers (per the R1 brief):
// 1. parseRepoWorkRequest — with/without issue, malformed input → null.
// 2. deriveRepoWorkBranch — never protected, safe chars only,
//    deterministic, ≤70 chars, no trailing dash.
// 3. buildRepoWorkPrBody — issue link + changed files + test results.
// 4. Checkpoint save/load round-trip (exact — deepStrictEqual), stale
//    checkpoints read as absent (existing RESUME_STALENESS_MS bound).
// 5. runRepoWorkFlow resume — completed phases are skipped; the publish
//    step is NEVER called when the resumed phase is 'pushed' or
//    'pr-opened' (the existing PR URL is reported instead).
// Plus the resumeRepoWork contract (R3 spec addition, 2026-12-07;
// coordinator decision at integration: R3's expectations ADOPTED):
// unknown session returns null, pushed/pr-opened/done/failed return
// as-is (publish never called), changed advances to tested via
// runTests (or with the summary unchanged when no runner is given),
// any other phase throws "unsupported resume phase".
//
// No live GitHub, no MCP server, no model calls: every flow step is a
// mock. Checkpoints live in a temp dir under $HOME (never /tmp —
// 512MB tmpfs) and the process chdirs there BEFORE importing the
// module, the same pattern as test-agent-github-pairing.ts.
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { RepoWorkState, RepoWorkFlowDeps } from '../repoWork.ts';

const ORIGINAL_CWD = process.cwd();
const TMP_DIR = await fs.mkdtemp(path.join(os.homedir(), '.wba-repo-work-test-'));
process.chdir(TMP_DIR);
delete process.env.NEXUS_TURN_CHECKPOINTS_DIR;

const {
  parseRepoWorkRequest,
  validateExplicitRepoWorkRequest,
  deriveRepoWorkBranch,
  isProtectedBranch,
  buildRepoWorkPrBody,
  collectRepoWorkPublishFiles,
  summarizeRepoWorkVerify,
  saveRepoWorkCheckpoint,
  loadRepoWorkCheckpoint,
  resumeRepoWork,
  runRepoWorkFlow,
} = await import('../repoWork.ts');
const { RESUME_STALENESS_MS } = await import('../turnState.ts');
// Part A: the REAL publish module (mocked MCP executor only) for the
// button-flow end-to-end check below, and the client preview helpers
// for the parity checks.
const { publishRepoWorkChange } = await import('../repoWorkPublish.ts');
import type { RepoWorkPublishDeps } from '../repoWorkPublish.ts';
import {
  deriveRepoWorkBranchPreview,
  buildRepoWorkPrTitlePreview,
  isValidRepoWorkButtonRequest,
  looksLikeRepoWorkFilePath,
  repoWorkStartBlockedMessage,
} from '../../../src/lib/repoWorkBranch.ts';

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
    sessionId: 'sess_flow_1',
    pairingId: 'aa'.repeat(16),
    repo: 'owner/allowed-repo',
    issueNumber: 123,
    task: 'fix the login bug',
    branch: 'repo-work/issue-123-fix-the-login-bug',
    baseBranch: 'main',
    phase: 'tested',
    filesChanged: ['src/login.ts', 'src/login.test.ts'],
    testSummary: 'tests: 12 passed, 0 failed',
    prNumber: 42,
    prUrl: 'https://github.com/owner/allowed-repo/pull/42',
    // M1 (pass2): a resumed run must prove its clone exists — the
    // fixture dir is created in TMP_DIR/projects below.
    importSessionId: 'import_allowed-repo_fixture1',
    ...overrides,
  };
}

/** Mock flow deps that record every step call. */
function mockDeps(overrides: Partial<RepoWorkFlowDeps> = {}): {
  calls: Record<string, number>;
  phases: Array<[string, string]>;
  deps: RepoWorkFlowDeps;
} {
  const calls: Record<string, number> = {
    importRepo: 0, readIssue: 0, applyCodeChange: 0, verify: 0, publish: 0,
  };
  const phases: Array<[string, string]> = [];
  const deps: RepoWorkFlowDeps = {
    onPhase: (phase, status) => { phases.push([phase, status]); },
    importRepo: async () => {
      calls.importRepo += 1;
      return { importSessionId: 'import_allowed_repo_x', importDir: '/nonexistent/import' };
    },
    readIssue: async () => {
      calls.readIssue += 1;
      return { title: 'Login fails', body: 'Login fails with 500.' };
    },
    applyCodeChange: async () => {
      calls.applyCodeChange += 1;
      return { filesChanged: ['src/login.ts'] };
    },
    verify: async () => {
      calls.verify += 1;
      return { ok: true, summary: 'Build + tests passed.' };
    },
    publish: async () => {
      calls.publish += 1;
      return { prNumber: 7, prUrl: 'https://github.com/owner/allowed-repo/pull/7' };
    },
    ...overrides,
  };
  return { calls, phases, deps };
}

function flowInput(resumed?: RepoWorkState | null): Parameters<typeof runRepoWorkFlow>[0] {
  return {
    sessionId: 'sess_flow_run',
    pairingId: 'aa'.repeat(16),
    repo: 'owner/allowed-repo',
    issueNumber: 123,
    task: 'fix the login bug',
    branch: 'repo-work/issue-123-fix-the-login-bug',
    baseBranch: 'main',
    resumed: resumed ?? null,
  };
}

{
  // Claim like a real github_import (claim-before-clone), else the
  // fixture dir reads as legacy-owned and M1 resume validation
  // correctly refuses it for this pairing.
  const { claimSession, ownerKeyForPairing } = await import('../sessionOwnership.ts');
  claimSession('import_allowed-repo_fixture1', ownerKeyForPairing('aa'.repeat(16)));
  await fs.mkdir(path.join(TMP_DIR, 'projects', 'import_allowed-repo_fixture1'), { recursive: true });
  // L3 (pass3 S09): resume validation requires a non-empty clone —
  // an empty fixture dir now correctly reads as an emptied clone.
  await fs.writeFile(path.join(TMP_DIR, 'projects', 'import_allowed-repo_fixture1', 'README.md'), 'fixture\n');
}

try {
  // -----------------------------------------------------------------------
  // 1. parseRepoWorkRequest
  // -----------------------------------------------------------------------
  await check('parse: owner/repo#123 + task', async () => {
    assert.deepStrictEqual(parseRepoWorkRequest('owner/repo#123 fix the login bug'), {
      repo: 'owner/repo',
      issueNumber: 123,
      task: 'fix the login bug',
    });
  });

  await check('parse: owner/repo + task has no issue number', async () => {
    assert.deepStrictEqual(parseRepoWorkRequest('owner/repo fix the login bug'), {
      repo: 'owner/repo',
      task: 'fix the login bug',
    });
  });

  await check('parse: owner/repo issue 45: + task', async () => {
    assert.deepStrictEqual(parseRepoWorkRequest('owner/repo issue 45: do the thing'), {
      repo: 'owner/repo',
      issueNumber: 45,
      task: 'do the thing',
    });
  });

  await check('parse: github.com issue URL form', async () => {
    assert.deepStrictEqual(
      parseRepoWorkRequest('please fix https://github.com/owner/repo/issues/12 the login bug'),
      { repo: 'owner/repo', issueNumber: 12, task: 'please fix the login bug' },
    );
  });

  await check('parse: repo case preserved as typed', async () => {
    assert.deepStrictEqual(parseRepoWorkRequest('Owner/Repo#7 Fix It'), {
      repo: 'Owner/Repo',
      issueNumber: 7,
      task: 'Fix It',
    });
  });

  await check('parse: malformed input → null', async () => {
    for (const bad of [
      'just fix the bug',
      '',
      '   ',
      'owner/repo',
      'owner/repo#123',
      'owner/',
      '/repo',
      'a/b/c fix it',
      'fix and/or the thing',
    ]) {
      assert.strictEqual(parseRepoWorkRequest(bad), null, JSON.stringify(bad));
    }
  });

  await check('parse: coder sub-turn marker never parses', async () => {
    assert.strictEqual(
      parseRepoWorkRequest('[repo-work-subturn]\nowner/repo#1 fix it'),
      null,
    );
  });

  // -----------------------------------------------------------------------
  // 2. deriveRepoWorkBranch
  // -----------------------------------------------------------------------
  await check('derive: deterministic (same inputs → same branch)', async () => {
    const a = deriveRepoWorkBranch('owner/repo', 123, 'fix the login bug');
    const b = deriveRepoWorkBranch('owner/repo', 123, 'fix the login bug');
    assert.strictEqual(a, b);
    assert.strictEqual(a, 'repo-work/issue-123-fix-the-login-bug');
  });

  await check('derive: task without issue', async () => {
    assert.strictEqual(
      deriveRepoWorkBranch('owner/repo', undefined, 'fix the login bug'),
      'repo-work/fix-the-login-bug',
    );
  });

  await check('derive: empty task fallbacks', async () => {
    assert.strictEqual(deriveRepoWorkBranch('owner/repo', undefined, ''), 'repo-work/task');
    assert.strictEqual(deriveRepoWorkBranch('owner/repo'), 'repo-work/task');
    assert.strictEqual(deriveRepoWorkBranch('owner/repo', 7, '   '), 'repo-work/issue-7');
  });

  await check('derive: safe chars, ≤70, no trailing dash, never protected', async () => {
    const tasks = [
      'main', 'master', 'Main', 'MASTER', ' main ', '../main', '..\\main',
      'repo-work/../main', 'please push to main', 'branch: main',
      'a/b/../main', 'исправить 🐛 баг', 'fix café bug', 'MAIN',
      'fix '.repeat(40) + 'the login bug', '', '   ', '🐛', 'a'.repeat(200),
    ];
    for (const task of tasks) {
      const branch = deriveRepoWorkBranch('owner/repo', 123, task);
      assert.ok(branch.startsWith('repo-work/'), task);
      assert.ok(/^repo-work\/[a-z0-9-]+$/.test(branch), branch);
      assert.ok(branch.length <= 70, `${branch} (${branch.length})`);
      assert.ok(!branch.endsWith('-'), branch);
      assert.ok(!branch.includes('..'), branch);
      assert.strictEqual(isProtectedBranch(branch), false, branch);
    }
  });

  await check('derive: two long tasks sharing a prefix derive different branches (L-s09)', async () => {
    const prefix = 'redesign the checkout flow for the storefront with a new payment step ';
    const a = deriveRepoWorkBranch('owner/repo', undefined, `${prefix}and guest checkout`);
    const b = deriveRepoWorkBranch('owner/repo', undefined, `${prefix}and apple pay support`);
    assert.ok(a.length <= 70, a);
    assert.ok(b.length <= 70, b);
    assert.ok(/^repo-work\/[a-z0-9-]+$/.test(a), a);
    assert.ok(/^repo-work\/[a-z0-9-]+$/.test(b), b);
    // A bare truncation would collide these (identical 60-char
    // prefix); the hash suffix keeps distinct long tasks distinct.
    assert.notStrictEqual(a, b, 'truncation must not collide two distinct long tasks');
    // Determinism still holds: the same long task re-derives the same branch.
    assert.strictEqual(deriveRepoWorkBranch('owner/repo', undefined, `${prefix}and guest checkout`), a);
  });

  await check('derive: unicode folds to ASCII, non-Latin falls back', async () => {
    // R2-P3-S27-L3: accented tasks carry a hash so café != cafe.
    assert.match(deriveRepoWorkBranch('owner/repo', undefined, 'fix café bug'), /^repo-work\/fix-cafe-bug-[0-9a-f]{8}$/);
    assert.notStrictEqual(deriveRepoWorkBranch('owner/repo', undefined, 'fix café bug'), deriveRepoWorkBranch('owner/repo', undefined, 'fix cafe bug'));
    // R2-P2-S27-M4: a non-Latin task no longer collapses onto the shared
    // 'repo-work/task' branch — it carries a hash of the full task text.
    assert.match(deriveRepoWorkBranch('owner/repo', undefined, 'исправить 🐛 баг'), /^repo-work\/task-[0-9a-f]{8}$/);
  });

  // -----------------------------------------------------------------------
  // 3. isProtectedBranch (spot checks; the full tables live in R3)
  // -----------------------------------------------------------------------
  await check('isProtectedBranch: main/master variants protected', async () => {
    for (const name of ['main', 'master', 'Main', 'MASTER', ' main ', 'repo-work/../main', './main']) {
      assert.strictEqual(isProtectedBranch(name), true, name);
    }
  });

  await check('isProtectedBranch: near-misses not protected', async () => {
    for (const name of ['repo-work/main', 'main-fix', 'develop', 'feature/main', '']) {
      assert.strictEqual(isProtectedBranch(name), false, name);
    }
  });

  // -----------------------------------------------------------------------
  // 4. buildRepoWorkPrBody
  // -----------------------------------------------------------------------
  await check('pr-body: issue link + files + test results', async () => {
    const body = buildRepoWorkPrBody(fullState());
    assert.ok(body.includes('https://github.com/owner/allowed-repo/issues/123'), body);
    assert.ok(body.includes('#123'), body);
    assert.ok(body.includes('src/login.ts'), body);
    assert.ok(body.includes('src/login.test.ts'), body);
    assert.ok(body.includes('tests: 12 passed, 0 failed'), body);
    assert.ok(body.includes('owner/allowed-repo'), body);
    assert.ok(body.includes('repo-work/issue-123-fix-the-login-bug'), body);
    assert.ok(body.includes('Built by repo-work mode.'), body);
  });

  await check('pr-body: no issue link when issueNumber absent', async () => {
    const body = buildRepoWorkPrBody(fullState({ issueNumber: undefined }));
    assert.ok(!body.includes('/issues/'), body);
    assert.ok(!body.includes('Fixes #'), body);
  });

  await check('pr-body: empty files/tests placeholders', async () => {
    const body = buildRepoWorkPrBody(fullState({ filesChanged: [], testSummary: '' }));
    assert.ok(body.includes('(no files changed)'), body);
    assert.ok(body.includes('(no tests run yet)'), body);
    assert.ok(body.trim().length > 0);
  });

  await check('pr-body: failed state surfaces its error', async () => {
    const body = buildRepoWorkPrBody(fullState({ phase: 'failed', error: 'npm test: 2 failures' }));
    assert.ok(body.includes('npm test: 2 failures'), body);
  });

  // -----------------------------------------------------------------------
  // 5. Checkpoint save/load round-trip
  // -----------------------------------------------------------------------
  await check('checkpoint: save/load round-trip preserves every field', async () => {
    const state = fullState({ sessionId: 'sess_flow_ckpt' });
    await saveRepoWorkCheckpoint(state);
    const loaded = await loadRepoWorkCheckpoint(state.sessionId);
    assert.deepStrictEqual(loaded, state);
  });

  await check('checkpoint: unknown session returns null', async () => {
    assert.strictEqual(await loadRepoWorkCheckpoint('sess_does_not_exist'), null);
  });

  await check('checkpoint: later save overwrites the earlier phase', async () => {
    const state = fullState({ sessionId: 'sess_flow_overwrite', phase: 'changed' });
    delete state.prNumber;
    delete state.prUrl;
    await saveRepoWorkCheckpoint(state);
    await saveRepoWorkCheckpoint({ ...state, phase: 'tested', testSummary: 'tests: 12 passed' });
    const loaded = await loadRepoWorkCheckpoint(state.sessionId);
    assert.strictEqual(loaded?.phase, 'tested');
    assert.strictEqual(loaded?.testSummary, 'tests: 12 passed');
  });

  await check('checkpoint: stale checkpoint reads as absent', async () => {
    const state = fullState({ sessionId: 'sess_flow_stale', phase: 'changed' });
    delete state.prNumber;
    delete state.prUrl;
    await saveRepoWorkCheckpoint(state);
    // Rewrite the file with an updatedAt older than the bound.
    const dir = path.join(TMP_DIR, 'data', 'turn-checkpoints');
    const file = path.join(dir, 'sess_flow_stale.repo-work.json');
    const raw = JSON.parse(await fs.readFile(file, 'utf-8')) as { updatedAt: number };
    raw.updatedAt = Date.now() - RESUME_STALENESS_MS - 1000;
    await fs.writeFile(file, JSON.stringify(raw), 'utf-8');
    assert.strictEqual(await loadRepoWorkCheckpoint(state.sessionId), null);
  });

  // -----------------------------------------------------------------------
  // 6. resumeRepoWork (R3 spec addition, 2026-12-07 — coordinator-relayed)
  // -----------------------------------------------------------------------
  await check('resumeRepoWork: pushed/pr-opened/done return as-is, publish never called', async () => {
    for (const phase of ['pushed', 'pr-opened', 'done'] as const) {
      const state = fullState({ sessionId: `sess_flow_rr_${phase}`, phase });
      await saveRepoWorkCheckpoint(state);
      let publishCalls = 0;
      const resumed = await resumeRepoWork(state.sessionId, {
        publish: async () => {
          publishCalls += 1;
          return { branch: state.branch, prNumber: 99, prUrl: 'https://example.invalid/pull/99' };
        },
      });
      assert.strictEqual(publishCalls, 0, phase);
      assert.strictEqual(resumed?.phase, phase);
      assert.strictEqual(resumed?.prUrl, 'https://github.com/owner/allowed-repo/pull/42');
    }
  });

  await check('resumeRepoWork: changed runs tests once and persists tested', async () => {
    const state = fullState({ sessionId: 'sess_flow_rr_changed', phase: 'changed' });
    delete state.prNumber;
    delete state.prUrl;
    await saveRepoWorkCheckpoint(state);
    let testRuns = 0;
    let publishCalls = 0;
    const resumed = await resumeRepoWork(state.sessionId, {
      publish: async () => {
        publishCalls += 1;
        return { branch: state.branch };
      },
      runTests: async () => {
        testRuns += 1;
        return { testSummary: 'tests: 12 passed, 0 failed' };
      },
    });
    assert.strictEqual(testRuns, 1);
    assert.strictEqual(publishCalls, 0);
    assert.strictEqual(resumed?.phase, 'tested');
    assert.strictEqual(resumed?.testSummary, 'tests: 12 passed, 0 failed');
    const reloaded = await loadRepoWorkCheckpoint(state.sessionId);
    assert.strictEqual(reloaded?.phase, 'tested');
  });

  await check('resumeRepoWork: changed accepts a plain-string test summary too', async () => {
    const state = fullState({ sessionId: 'sess_flow_rr_changed_str', phase: 'changed' });
    delete state.prNumber;
    delete state.prUrl;
    await saveRepoWorkCheckpoint(state);
    const resumed = await resumeRepoWork(state.sessionId, {
      runTests: async () => 'tests: 12 passed, 0 failed',
    });
    assert.strictEqual(resumed?.phase, 'tested');
    assert.strictEqual(resumed?.testSummary, 'tests: 12 passed, 0 failed');
  });

  await check('resumeRepoWork: changed without runTests still advances, summary unchanged', async () => {
    const state = fullState({
      sessionId: 'sess_flow_rr_changed_norunner',
      phase: 'changed',
      testSummary: 'earlier summary',
    });
    delete state.prNumber;
    delete state.prUrl;
    await saveRepoWorkCheckpoint(state);
    const resumed = await resumeRepoWork(state.sessionId, {});
    assert.strictEqual(resumed?.phase, 'tested');
    assert.strictEqual(resumed?.testSummary, 'earlier summary');
    const reloaded = await loadRepoWorkCheckpoint(state.sessionId);
    assert.strictEqual(reloaded?.phase, 'tested');
  });

  await check('resumeRepoWork: unknown session returns null (never starts a new task)', async () => {
    const resumed = await resumeRepoWork('sess_no_such_session', { publish: async () => ({}) });
    assert.strictEqual(resumed, null);
  });

  await check('resumeRepoWork: failed returns as-is, publish never called', async () => {
    const state = fullState({ sessionId: 'sess_flow_rr_failed', phase: 'failed', error: 'npm test: 2 failures' });
    delete state.prNumber;
    delete state.prUrl;
    await saveRepoWorkCheckpoint(state);
    let publishCalls = 0;
    const resumed = await resumeRepoWork(state.sessionId, {
      publish: async () => {
        publishCalls += 1;
        return {};
      },
    });
    assert.strictEqual(publishCalls, 0);
    assert.strictEqual(resumed?.phase, 'failed');
    assert.strictEqual(resumed?.error, 'npm test: 2 failures');
  });

  await check('resumeRepoWork: unsupported phases throw loudly', async () => {
    for (const phase of ['imported', 'issue-read', 'tested'] as const) {
      const state = fullState({ sessionId: `sess_flow_rr_${phase}`, phase });
      await saveRepoWorkCheckpoint(state);
      await assert.rejects(
        resumeRepoWork(state.sessionId, {}),
        /unsupported resume phase/i,
        phase,
      );
    }
  });

  // -----------------------------------------------------------------------
  // 7. runRepoWorkFlow — full run + resume skips completed phases
  // -----------------------------------------------------------------------
  await check('flow: fresh run executes every phase once and finishes done', async () => {
    const { calls, deps } = mockDeps();
    const result = await runRepoWorkFlow(flowInput(null), deps);
    assert.strictEqual(result.phase, 'done');
    assert.strictEqual(result.prUrl, 'https://github.com/owner/allowed-repo/pull/7');
    assert.strictEqual(result.prNumber, 7);
    assert.deepStrictEqual(result.filesChanged, ['src/login.ts']);
    assert.strictEqual(result.testSummary, 'Build + tests passed.');
    assert.deepStrictEqual(calls, {
      importRepo: 1, readIssue: 1, applyCodeChange: 1, verify: 1, publish: 1,
    });
    const saved = await loadRepoWorkCheckpoint('sess_flow_run');
    assert.strictEqual(saved?.phase, 'done');
    assert.strictEqual(saved?.prUrl, 'https://github.com/owner/allowed-repo/pull/7');
  });

  await check('flow: resume at pr-opened never publishes (existing PR reported)', async () => {
    const resumed = fullState({ sessionId: 'sess_flow_run', phase: 'pr-opened' });
    const { calls, deps } = mockDeps();
    const result = await runRepoWorkFlow(flowInput(resumed), deps);
    assert.strictEqual(calls.publish, 0, 'publish must not run at pr-opened');
    assert.strictEqual(calls.importRepo, 0);
    assert.strictEqual(calls.verify, 0);
    assert.strictEqual(result.phase, 'done');
    assert.strictEqual(result.prUrl, 'https://github.com/owner/allowed-repo/pull/42');
    assert.strictEqual(result.prNumber, 42);
  });

  await check('flow: resume at pushed never publishes', async () => {
    const resumed = fullState({ sessionId: 'sess_flow_run', phase: 'pushed' });
    const { calls, deps } = mockDeps();
    const result = await runRepoWorkFlow(flowInput(resumed), deps);
    assert.strictEqual(calls.publish, 0, 'publish must not run at pushed');
    assert.strictEqual(result.phase, 'pushed');
    assert.strictEqual(result.prUrl, 'https://github.com/owner/allowed-repo/pull/42');
  });

  await check('flow: resume at changed skips import/issue/code, runs verify + publish', async () => {
    const resumed = fullState({ sessionId: 'sess_flow_run', phase: 'changed' });
    delete resumed.prNumber;
    delete resumed.prUrl;
    const { calls, deps } = mockDeps();
    const result = await runRepoWorkFlow(flowInput(resumed), deps);
    assert.strictEqual(calls.importRepo, 0);
    assert.strictEqual(calls.readIssue, 0);
    assert.strictEqual(calls.applyCodeChange, 0);
    assert.strictEqual(calls.verify, 1);
    assert.strictEqual(calls.publish, 1);
    assert.strictEqual(result.phase, 'done');
    assert.strictEqual(result.prUrl, 'https://github.com/owner/allowed-repo/pull/7');
  });

  await check('flow: resume at tested skips to publish (publish once, done)', async () => {
    const resumed = fullState({ sessionId: 'sess_flow_run', phase: 'tested' });
    delete resumed.prNumber;
    delete resumed.prUrl;
    const { calls, deps } = mockDeps();
    const result = await runRepoWorkFlow(flowInput(resumed), deps);
    assert.strictEqual(calls.importRepo, 0, 'import must not re-run at tested');
    assert.strictEqual(calls.readIssue, 0);
    assert.strictEqual(calls.applyCodeChange, 0);
    assert.strictEqual(calls.verify, 0, 'tests must not re-run at tested');
    assert.strictEqual(calls.publish, 1, 'resume at tested must publish exactly once');
    assert.strictEqual(result.phase, 'done');
    assert.strictEqual(result.prUrl, 'https://github.com/owner/allowed-repo/pull/7');
    assert.strictEqual(result.prNumber, 7);
    const saved = await loadRepoWorkCheckpoint('sess_flow_run');
    assert.strictEqual(saved?.phase, 'done');
  });

  await check('flow: resume at done/failed runs nothing', async () => {
    for (const phase of ['done', 'failed'] as const) {
      const resumed = fullState({ sessionId: 'sess_flow_run', phase });
      const { calls, deps } = mockDeps();
      const result = await runRepoWorkFlow(flowInput(resumed), deps);
      assert.deepStrictEqual(calls, {
        importRepo: 0, readIssue: 0, applyCodeChange: 0, verify: 0, publish: 0,
      }, phase);
      assert.strictEqual(result.phase, phase);
    }
  });

  await check('flow: failing verify fails the run and never publishes', async () => {
    const { calls, deps } = mockDeps({
      verify: async () => {
        calls.verify += 1;
        return { ok: false, summary: 'Build failed: tsc error in src/login.ts' };
      },
    });
    const result = await runRepoWorkFlow(flowInput(null), deps);
    assert.strictEqual(result.phase, 'failed');
    assert.ok(result.error?.includes('Build failed'), result.error);
    assert.strictEqual(calls.publish, 0);
    const saved = await loadRepoWorkCheckpoint('sess_flow_run');
    assert.strictEqual(saved?.phase, 'failed');
  });

  await check('flow: throwing import fails the run and runs nothing else', async () => {
    const { calls, deps } = mockDeps({
      importRepo: async () => {
        calls.importRepo += 1;
        throw new Error('Git clone import failed for owner/allowed-repo: 404');
      },
    });
    const result = await runRepoWorkFlow(flowInput(null), deps);
    assert.strictEqual(result.phase, 'failed');
    assert.ok(result.error?.includes('Git clone import failed'), result.error);
    assert.strictEqual(calls.readIssue, 0);
    assert.strictEqual(calls.publish, 0);
  });

  // -----------------------------------------------------------------------
  // 8. M-B collectRepoWorkPublishFiles + L-b summarizeRepoWorkVerify
  //
  // M-B note on "0 MCP calls": collectRepoWorkPublishFiles takes no MCP
  // dependency at all, and the orchestrator's publish step calls it
  // BEFORE publishRepoWorkChange — so a refusal here means the publish
  // module (and therefore every MCP write) is never reached. That
  // ordering is the guarantee; these tests pin the refusal itself.
  // -----------------------------------------------------------------------
  await check('publish-files: valid text files are collected with contents', async () => {
    const dir = path.join(TMP_DIR, 'pub-ok');
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fs.writeFile(path.join(dir, 'src/a.ts'), 'export const a = 1;\n', 'utf-8');
    await fs.writeFile(path.join(dir, 'README.md'), '# hi\n', 'utf-8');
    const files = await collectRepoWorkPublishFiles(dir, ['src/a.ts', 'README.md']);
    assert.deepStrictEqual(files, [
      { path: 'src/a.ts', content: 'export const a = 1;\n' },
      { path: 'README.md', content: '# hi\n' },
    ]);
  });

  await check('publish-files: deleted file refused loudly, naming the file', async () => {
    const dir = path.join(TMP_DIR, 'pub-deleted');
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fs.writeFile(path.join(dir, 'src/kept.ts'), 'export const k = 1;\n', 'utf-8');
    // src/gone.ts is in the changed list but no longer on disk.
    await assert.rejects(
      collectRepoWorkPublishFiles(dir, ['src/kept.ts', 'src/gone.ts']),
      /publish refused.*deleted.*src\/gone\.ts/s,
    );
  });

  await check('publish-files: binary (non-UTF-8) file refused loudly, naming the file', async () => {
    const dir = path.join(TMP_DIR, 'pub-binary');
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fs.mkdir(path.join(dir, 'assets'), { recursive: true });
    await fs.writeFile(path.join(dir, 'src/ok.ts'), 'export const o = 1;\n', 'utf-8');
    // Invalid UTF-8 bytes (PNG-ish header + 0xFF) — must never be
    // pushed as replacement-character text.
    await fs.writeFile(path.join(dir, 'assets/logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00]));
    await assert.rejects(
      collectRepoWorkPublishFiles(dir, ['src/ok.ts', 'assets/logo.png']),
      /publish refused.*not valid UTF-8.*assets\/logo\.png/s,
    );
  });

  await check('publish-files: path escaping the import dir refused', async () => {
    const dir = path.join(TMP_DIR, 'pub-escape');
    await fs.mkdir(dir, { recursive: true });
    await assert.rejects(
      collectRepoWorkPublishFiles(dir, ['../outside.ts']),
      /escapes the project/,
    );
  });

  await check('publish-files: symlink inside the import dir pointing outside is refused (L-s09)', async () => {
    const dir = path.join(TMP_DIR, 'pub-symlink');
    const outside = path.join(TMP_DIR, 'pub-symlink-outside');
    await fs.mkdir(dir, { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(outside, 'secret.txt'), 'outside content\n', 'utf-8');
    await fs.writeFile(path.join(dir, 'ok.ts'), 'export const o = 1;\n', 'utf-8');
    // Lexically inside the project, but the link target is outside —
    // the old lexical-only check passed this and readFile followed it.
    await fs.symlink(path.join(outside, 'secret.txt'), path.join(dir, 'link.txt'));
    // L1 (pass3 S09): refused as a symlink entry outright (stricter
    // than the old escape check — even an inside-pointing link is
    // refused, since push_files would replace it with a file copy).
    await assert.rejects(
      collectRepoWorkPublishFiles(dir, ['ok.ts', 'link.txt']),
      /symlink.*link\.txt|link\.txt.*symlink/i,
    );
  });

  await check('verify-summary: both scripts skipped says skipped, never passed', async () => {
    const summary = summarizeRepoWorkVerify({
      ok: true,
      skipped: 'run_build: no build script in package.json; run_tests: no test script in package.json',
    });
    assert.ok(summary.includes('skipped'), summary);
    assert.ok(!summary.toLowerCase().includes('passed'), summary);
  });

  await check('verify-summary: one skip keeps passed with the skip disclosed', async () => {
    const summary = summarizeRepoWorkVerify({ ok: true, skipped: 'run_tests: no test script in package.json' });
    assert.ok(summary.includes('passed'), summary);
    assert.ok(summary.includes('run_tests'), summary);
  });

  await check('verify-summary: nothing skipped says passed', async () => {
    assert.strictEqual(summarizeRepoWorkVerify({ ok: true }), 'Build + tests passed.');
  });

  // -----------------------------------------------------------------------
  // 8. Part A — explicit button entry point + client preview parity +
  //     button-flow end-to-end (mocked MCP, TEST repo only)
  // -----------------------------------------------------------------------
  await check('explicit: valid request with issue passes through unchanged', async () => {
    assert.deepStrictEqual(
      validateExplicitRepoWorkRequest({ repo: 'owner/allowed-repo', issueNumber: 123, task: 'fix the login bug' }),
      { repo: 'owner/allowed-repo', issueNumber: 123, task: 'fix the login bug' },
    );
  });

  await check('explicit: task-only request (no issue) is valid', async () => {
    assert.deepStrictEqual(
      validateExplicitRepoWorkRequest({ repo: 'owner/repo', task: 'add a cart total' }),
      { repo: 'owner/repo', task: 'add a cart total' },
    );
  });

  await check('explicit: trims repo/task, drops a null issueNumber', async () => {
    assert.deepStrictEqual(
      validateExplicitRepoWorkRequest({ repo: '  owner/repo  ', issueNumber: null, task: '  fix it  ' }),
      { repo: 'owner/repo', task: 'fix it' },
    );
  });

  await check('explicit: file-path repo refused (same guard as the parser)', async () => {
    assert.throws(
      () => validateExplicitRepoWorkRequest({ repo: 'types/ecommerce.ts', task: 'add a cart total' }),
      /looks like a file path/,
    );
  });

  await check('explicit: malformed requests throw loudly, never silently become chat', async () => {
    for (const bad of [
      null,
      'owner/repo',
      {},
      { repo: 'norepo', task: 'fix it' },
      { repo: 'a/b/c', task: 'fix it' },
      { repo: 'owner/repo', task: '' },
      { repo: 'owner/repo', task: '   ' },
      { repo: 'owner/repo', task: 'fix it', issueNumber: 0 },
      { repo: 'owner/repo', task: 'fix it', issueNumber: -5 },
      { repo: 'owner/repo', task: 'fix it', issueNumber: 1.5 },
      { repo: 'owner/repo', task: 'fix it', issueNumber: '123' },
    ]) {
      assert.throws(() => validateExplicitRepoWorkRequest(bad), /invalid|needs a task/i, JSON.stringify(bad));
    }
  });

  await check('preview: client branch derivation matches the server exactly', async () => {
    const cases: Array<[string, number | undefined, string | undefined]> = [
      ['owner/repo', 123, 'fix the login bug'],
      ['owner/repo', undefined, 'fix the login bug'],
      ['owner/repo', 45, ''],
      ['owner/repo', undefined, undefined],
      ['owner/repo', 7, 'café au lait — fix the résumé page'],
      ['owner/repo', 9, 'a'.repeat(100)],
      ['owner/repo', 1, 'Fix!!!   THE   thing???'],
      ['owner/repo', 2, '日本語タスク'],
    ];
    for (const [repo, issue, task] of cases) {
      assert.strictEqual(
        deriveRepoWorkBranchPreview(repo, issue, task),
        deriveRepoWorkBranch(repo, issue, task),
        JSON.stringify([repo, issue, task]),
      );
    }
  });

  await check('preview: client PR title matches the server formula', async () => {
    const cases: Array<[number | undefined, string | undefined]> = [
      [123, 'fix the login bug'],
      [undefined, 'fix the login bug'],
      [45, ''],
      [undefined, 'x'.repeat(200)],
    ];
    for (const [issue, task] of cases) {
      const serverTitle = (issue !== undefined ? `Fix #${issue}: ${task ?? ''}` : (task ?? '')).slice(0, 120);
      assert.strictEqual(buildRepoWorkPrTitlePreview(issue, task), serverTitle, JSON.stringify([issue, task]));
    }
  });

  await check('wiring: orchestrator validates the explicit request before free-text parsing', async () => {
    const orchestrator = await fs.readFile(path.join(ORIGINAL_CWD, 'server/agent/apiOrchestrator.ts'), 'utf8');
    const explicitAt = orchestrator.indexOf('validateExplicitRepoWorkRequest(req.repoWork)');
    const parseAt = orchestrator.indexOf('parseRepoWorkRequest(initialLastMessage)');
    assert.ok(explicitAt !== -1, 'explicit validation call must exist');
    assert.ok(parseAt !== -1, 'free-text parse must still exist as the fallback');
    assert.ok(explicitAt < parseAt, 'explicit request must be validated before the free-text parse runs');
    assert.ok(orchestrator.includes('explicitRepoWork ?? parseRepoWorkRequest'), 'explicit request must win over the parse');
  });

  await check('wiring: chat client sends repoWork with the turn; button dispatches it', async () => {
    const gemini = await fs.readFile(path.join(ORIGINAL_CWD, 'src/lib/gemini.ts'), 'utf8');
    assert.ok(gemini.includes('repoWork: options?.repoWork'), 'chat POST body must carry repoWork');
    const section = await fs.readFile(path.join(ORIGINAL_CWD, 'src/components/McpConfigSection.tsx'), 'utf8');
    assert.ok(section.includes('Connect repo & open draft PR'), 'button label must exist');
    assert.ok(section.includes('onStartRepoWork({ repo,'), 'button must dispatch the structured request');
    assert.ok(section.includes('deriveRepoWorkBranchPreview'), 'preview must show the derived branch before the click');
    const modal = await fs.readFile(path.join(ORIGINAL_CWD, 'src/components/SecretsModal.tsx'), 'utf8');
    assert.ok(modal.includes('onStartRepoWork={onStartRepoWork}'), 'modal must thread the handler into the section');
    const app = await fs.readFile(path.join(ORIGINAL_CWD, 'src/App.tsx'), 'utf8');
    assert.ok(app.includes('repoWork: options?.repoWork'), 'App must forward repoWork into the turn');
    const serverEntry = await fs.readFile(path.join(ORIGINAL_CWD, 'server.ts'), 'utf8');
    assert.ok(serverEntry.includes('repoWork: isRecord(body.repoWork)'), 'chat route must pass repoWork through');
  });

  await check('button-flow: explicit request -> flow -> draft PR, mocked MCP, TEST repo only', async () => {
    // Regression test (1): the whole button path end to end — the
    // explicit request the Keys tab sends, through runRepoWorkFlow
    // with the REAL publish module, against a MOCKED GitHub MCP
    // executor. No live GitHub, no real repo, never main: the push
    // goes to repo-work/issue-123-fix-the-login-bug and the PR opens
    // as a draft. A failure anywhere must surface as a failed phase,
    // never as a partial push reported as success.
    const explicit = validateExplicitRepoWorkRequest({
      repo: 'owner/allowed-repo',
      issueNumber: 123,
      task: 'fix the login bug',
    });
    const branch = deriveRepoWorkBranch(explicit.repo, explicit.issueNumber, explicit.task);
    assert.strictEqual(branch, 'repo-work/issue-123-fix-the-login-bug');
    assert.strictEqual(isProtectedBranch(branch), false);

    const mcpCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const fakeExecute: NonNullable<RepoWorkPublishDeps['executeMcpTool']> = async (name, args) => {
      mcpCalls.push({ name, args: args as Record<string, unknown> });
      switch (name) {
        case 'mcp_github_search_repositories':
          return { content: JSON.stringify({ items: [{ full_name: 'owner/allowed-repo', default_branch: 'main' }] }) };
        case 'mcp_github_create_branch':
          return { content: JSON.stringify({ ref: `refs/heads/${branch}` }) };
        case 'mcp_github_push_files':
          return { content: JSON.stringify({ ref: `refs/heads/${branch}` }) };
        case 'mcp_github_list_pull_requests':
          return { content: JSON.stringify([]) };
        case 'mcp_github_create_pull_request':
          return { content: JSON.stringify({ number: 42, html_url: 'https://github.com/owner/allowed-repo/pull/42', head: { ref: branch }, base: { ref: 'main' }, state: 'open' }) };
        default:
          throw new Error(`unexpected MCP call: ${name}`);
      }
    };
    const publishDeps: RepoWorkPublishDeps = {
      resolveUid: async () => 'test-button-flow-uid',
      resolveAllowedRepos: async () => ['owner/allowed-repo'],
      executeMcpTool: fakeExecute,
    };
    const { calls, deps } = mockDeps({
      publish: async (ctx) => {
        calls.publish += 1;
        const title = (ctx.issueNumber !== undefined ? `Fix #${ctx.issueNumber}: ${ctx.task}` : ctx.task).slice(0, 120);
        return publishRepoWorkChange({
          repo: ctx.repo,
          branch: ctx.branch,
          baseBranch: ctx.baseBranch,
          files: [{ path: 'src/login.ts', content: 'export const x = 1;\n' }],
          commitMessage: title,
          prTitle: title,
          prBody: buildRepoWorkPrBody({
            sessionId: ctx.sessionId,
            pairingId: ctx.pairingId,
            repo: ctx.repo,
            ...(ctx.issueNumber !== undefined ? { issueNumber: ctx.issueNumber } : {}),
            task: ctx.task,
            branch: ctx.branch,
            baseBranch: ctx.baseBranch,
            phase: 'tested',
            filesChanged: [...ctx.filesChanged],
            testSummary: ctx.testSummary,
          }),
          ...(ctx.issueNumber !== undefined ? { issueNumber: ctx.issueNumber } : {}),
          pairingId: ctx.pairingId,
          sessionId: ctx.sessionId,
        }, publishDeps);
      },
    });
    const result = await runRepoWorkFlow({
      sessionId: 'sess_flow_button',
      pairingId: 'aa'.repeat(16),
      repo: explicit.repo,
      ...(explicit.issueNumber !== undefined ? { issueNumber: explicit.issueNumber } : {}),
      task: explicit.task,
      branch,
      baseBranch: 'main',
      resumed: null,
    }, deps);
    assert.strictEqual(result.phase, 'done');
    assert.strictEqual(result.prNumber, 42);
    assert.strictEqual(result.prUrl, 'https://github.com/owner/allowed-repo/pull/42');
    assert.deepStrictEqual(calls, { importRepo: 1, readIssue: 1, applyCodeChange: 1, verify: 1, publish: 1 });
    // The MCP write sequence is exactly one branch + one push + one
    // draft PR — no partial push, no duplicate PR, no repo creation.
    assert.deepStrictEqual(mcpCalls.map((c) => c.name), [
      'mcp_github_search_repositories',
      'mcp_github_create_branch',
      'mcp_github_push_files',
      'mcp_github_list_pull_requests',
      'mcp_github_create_pull_request',
    ]);
    const pushCall = mcpCalls.find((c) => c.name === 'mcp_github_push_files');
    assert.strictEqual(pushCall?.args.branch, branch);
    assert.notStrictEqual(pushCall?.args.branch, 'main', 'never pushes to main');
    assert.notStrictEqual(pushCall?.args.branch, 'master', 'never pushes to master');
    const prCall = mcpCalls.find((c) => c.name === 'mcp_github_create_pull_request');
    assert.strictEqual(prCall?.args.draft, true, 'PR must open as a draft');
    assert.strictEqual(prCall?.args.head, branch);
    assert.strictEqual(prCall?.args.base, 'main');
    assert.ok(!mcpCalls.some((c) => c.name.includes('create_repository')), 'create_repository is never called');
  });

  // Audit fixes (FreeAI): client file-path guard + blocked-start message.
  await check('client: file path is not a repo — no branch preview', async () => {
    // Server mirror parity: the client guard must agree with
    // server/agent/repoWork.ts looksLikeRepoWorkFilePath.
    assert.strictEqual(looksLikeRepoWorkFilePath('types', 'ecommerce.ts'), true);
    // Multi-dot repo names are legal GitHub names (R2-P1-S27-M2) —
    // only the extension rule rejects.
    assert.strictEqual(looksLikeRepoWorkFilePath('a', 'b.c.d'), false);
    assert.strictEqual(looksLikeRepoWorkFilePath('owner', 'my.app.v2'), false);
    assert.strictEqual(looksLikeRepoWorkFilePath('owner', 'my.repo'), false);
    assert.strictEqual(looksLikeRepoWorkFilePath('owner', 'repo'), false);
    assert.strictEqual(looksLikeRepoWorkFilePath('owner', 'website-builder-agent'), false);
    // The button validator must refuse file paths, so McpConfigSection
    // shows no branch preview for them (it only failed loudly
    // server-side before this fix).
    assert.strictEqual(isValidRepoWorkButtonRequest('types/ecommerce.ts', undefined, 'fix the cart'), false);
    assert.strictEqual(isValidRepoWorkButtonRequest('owner/data.json', undefined, 'fix the data'), false);
    // Real dotted repos still pass.
    assert.strictEqual(isValidRepoWorkButtonRequest('owner/my.repo', undefined, 'fix the bug'), true);
    assert.strictEqual(isValidRepoWorkButtonRequest('owner/my.app.v2', undefined, 'fix the bug'), true);
    assert.strictEqual(isValidRepoWorkButtonRequest('owner/repo', 12, 'fix the bug'), true);
  });

  await check('client: repo-work start surfaces a blocked message, never silent', async () => {
    assert.strictEqual(
      repoWorkStartBlockedMessage(true, 0),
      'A turn is already running — wait for it to finish before starting repo work.',
    );
    assert.strictEqual(
      repoWorkStartBlockedMessage(false, 30),
      'Please wait 30s before starting repo work.',
    );
    assert.strictEqual(repoWorkStartBlockedMessage(false, 0), null);
    // A running turn wins over cooldown — one message, not both.
    assert.ok((repoWorkStartBlockedMessage(true, 30) ?? '').includes('already running'));
  });
} finally {
  process.chdir(ORIGINAL_CWD);
  await fs.rm(TMP_DIR, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`repo-work-flow: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`repo-work-flow: all ${String(checks)} checks passed`);
