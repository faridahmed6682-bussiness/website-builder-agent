// Pass-2 slice-09 regression checks (H1/H2/H3 + M1/M2/M3/M4 + L1/L3/L4).
// Run: npx tsx server/agent/__tests__/test-repo-work-pass2.ts
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { RepoWorkState, RepoWorkFlowDeps } from '../repoWork.ts';

process.env.SERVER_AUTH_TOKEN = 'test';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';

const ORIGINAL_CWD = process.cwd();
const TMP_DIR = await fs.mkdtemp(path.join(os.homedir(), '.wba-repo-work-p2-'));
process.chdir(TMP_DIR);
delete process.env.NEXUS_TURN_CHECKPOINTS_DIR;

const rw = await import('../repoWork.ts');
const pub = await import('../repoWorkPublish.ts');
const orch = await import('../apiOrchestrator.ts');
const client = await import('../../../src/lib/repoWorkBranch.ts');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try { await fn(); console.log(`  PASS ${name}`); }
  catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`); console.log(`  FAIL ${name}: ${msg}`);
  }
}

const PAIRING = 'aa'.repeat(16);
function state(over: Partial<RepoWorkState> = {}): RepoWorkState {
  return {
    sessionId: 'sess_p2', pairingId: PAIRING, repo: 'owner/repo',
    task: 'fix login', branch: 'repo-work/fix-login', baseBranch: 'main',
    phase: 'tested', filesChanged: ['a.ts'], testSummary: '', ...over,
  };
}
function mockPublishMcp(branchExists: boolean) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const executeMcpTool = async (name: string, args: unknown) => {
    calls.push({ name, args: args as Record<string, unknown> });
    if (name.endsWith('search_repositories')) {
      return { content: JSON.stringify({ items: [{ full_name: 'owner/repo', default_branch: 'main' }] }) };
    }
    if (name.endsWith('create_branch')) {
      return branchExists ? { error: 'Validation Failed: Reference already exists' } : { content: '{}' };
    }
    if (name.endsWith('list_pull_requests')) return { content: '[]' };
    if (name.endsWith('create_pull_request')) {
      return { content: JSON.stringify({ number: 5, html_url: 'https://github.com/owner/repo/pull/5', head: { ref: 'repo-work/fix-login' }, state: 'open' }) };
    }
    return { content: '{}' };
  };
  return { calls, executeMcpTool };
}
const publishDeps = (executeMcpTool: never) => ({
  resolveUid: async () => 'uid-1',
  resolveAllowedRepos: async () => ['owner/repo'],
  executeMcpTool,
});
const baseOpts = () => ({
  repo: 'owner/repo', branch: 'repo-work/fix-login', baseBranch: 'main',
  files: [{ path: 'a.ts', content: 'x' }], commitMessage: 'fix', prTitle: 'fix',
  prBody: 'body', pairingId: PAIRING, sessionId: 'sess_p2',
});

try {
  // H1: chunking under budget; single oversize file refused before branch.
  await check('H1 chunking: many files split into <=48K JSON chunks', () => {
    const files = Array.from({ length: 10 }, (_, i) => ({ path: `f${i}.ts`, content: 'x'.repeat(9000) }));
    const chunks = pub.chunkRepoWorkPublishFiles(files);
    assert.ok(chunks.length >= 2, `expected >=2 chunks, got ${chunks.length}`);
    for (const c of chunks) assert.ok(JSON.stringify(c).length <= 48_000);
    assert.strictEqual(chunks.flat().length, 10);
  });
  await check('H1 publish: multi-chunk push + long PR body truncated to fit', async () => {
    const mock = mockPublishMcp(false);
    const opts = baseOpts();
    opts.files = Array.from({ length: 8 }, (_, i) => ({ path: `f${i}.ts`, content: 'y'.repeat(9000) }));
    opts.prBody = 'z'.repeat(90_000);
    const res = await pub.publishRepoWorkChange(opts, publishDeps(mock.executeMcpTool as never));
    assert.strictEqual(res.prNumber, 5);
    const pushes = mock.calls.filter((c) => c.name.endsWith('push_files'));
    assert.ok(pushes.length >= 2, `expected chunked pushes, got ${pushes.length}`);
    for (const p of pushes) assert.ok(JSON.stringify(p.args).length <= 65_536);
    const pr = mock.calls.find((c) => c.name.endsWith('create_pull_request'));
    assert.ok(JSON.stringify(pr?.args).length <= 65_536, 'PR args must fit MCP cap');
    assert.ok(String(pr?.args.body).includes('truncated'));
  });
  await check('H1 publish: single oversize file refused BEFORE create_branch', async () => {
    const mock = mockPublishMcp(false);
    const opts = baseOpts();
    opts.files = [{ path: 'big.ts', content: 'x'.repeat(70_000) }];
    await assert.rejects(pub.publishRepoWorkChange(opts, publishDeps(mock.executeMcpTool as never)), /too large.*big\.ts|big\.ts.*too large/i);
    assert.strictEqual(mock.calls.filter((c) => c.name.endsWith('create_branch')).length, 0);
  });

  // H2: provenance requires publishAttemptedAt marker.
  await check('H2 foreign branch: checkpoint without publish marker refuses', async () => {
    await rw.saveRepoWorkCheckpoint(state());
    const mock = mockPublishMcp(true);
    await assert.rejects(
      pub.publishRepoWorkChange(baseOpts(), publishDeps(mock.executeMcpTool as never)),
      /already exists/i,
    );
    assert.strictEqual(mock.calls.filter((c) => c.name.endsWith('push_files')).length, 0);
  });
  await check('H2 own branch: checkpoint with publish marker continues', async () => {
    await rw.saveRepoWorkCheckpoint(state({ publishAttemptedAt: Date.now() - 1000 }));
    const mock = mockPublishMcp(true);
    const res = await pub.publishRepoWorkChange(baseOpts(), publishDeps(mock.executeMcpTool as never));
    assert.strictEqual(res.prNumber, 5);
  });
  await check('H2 done checkpoint marker does not hijack merged branch', async () => {
    await rw.saveRepoWorkCheckpoint(state({ phase: 'done', publishAttemptedAt: Date.now() - 1000 }));
    const mock = mockPublishMcp(true);
    await assert.rejects(pub.publishRepoWorkChange(baseOpts(), publishDeps(mock.executeMcpTool as never)), /already exists/i);
  });

  // H3: same-repo resume matching.
  await check('H3 match: same task / same issue / continue match; new task does not', () => {
    const cp = state({ issueNumber: 7 });
    assert.strictEqual(rw.repoWorkRequestMatchesCheckpoint({ repo: 'owner/repo', task: 'fix login' }, cp), true);
    assert.strictEqual(rw.repoWorkRequestMatchesCheckpoint({ repo: 'owner/repo', issueNumber: 7, task: 'whatever words' }, cp), true);
    assert.strictEqual(rw.repoWorkRequestMatchesCheckpoint({ repo: 'owner/repo', task: 'continue' }, cp), true);
    assert.strictEqual(rw.repoWorkRequestMatchesCheckpoint({ repo: 'owner/repo', task: 'চালিয়ে যাও' }, cp), true);
    assert.strictEqual(rw.repoWorkRequestMatchesCheckpoint({ repo: 'owner/repo', task: 'add dark mode' }, cp), false);
    assert.strictEqual(rw.repoWorkRequestMatchesCheckpoint({ repo: 'owner/repo', issueNumber: 9, task: 'fix login' }, cp), false);
  });

  // M3: Bengali trigger / continue.
  await check('M3 Bengali trigger and continue regexes', () => {
    assert.ok(orch.REPO_WORK_TRIGGER_RE.test('owner/repo বাগগুলো ঠিক করো'));
    assert.ok(orch.REPO_WORK_TRIGGER_RE.test('owner/repo নতুন ফিচার যোগ করো'));
    assert.ok(orch.REPO_WORK_CONTINUE_RE.test('চালিয়ে যাও'));
    assert.ok(orch.REPO_WORK_CONTINUE_RE.test('আবার শুরু করো'));
    assert.ok(orch.REPO_WORK_CONTINUE_RE.test('continue'));
  });

  // L1 parse edges.
  await check('L1 look-alike URL, trailing underscore, pull URL, unrelated #N', () => {
    assert.strictEqual(rw.parseRepoWorkRequest('evil.com/github.com/owner/repo fix it')?.repo, undefined);
    assert.strictEqual(rw.parseRepoWorkRequest('xgithub.com/owner/repo fix it')?.repo, undefined);
    assert.strictEqual(rw.parseRepoWorkRequest('owner/my_repo_ fix it')?.repo, 'owner/my_repo_');
    assert.strictEqual(rw.parseRepoWorkRequest('https://github.com/owner/repo/pull/12 fix it'), null);
    const unrelated = rw.parseRepoWorkRequest('owner/repo fix the header, see note #99 in the other doc about colors and layout spacing');
    assert.strictEqual(unrelated?.issueNumber, undefined);
    assert.strictEqual(rw.parseRepoWorkRequest('owner/repo#12 fix it')?.issueNumber, 12);
    assert.strictEqual(rw.parseRepoWorkRequest('https://github.com/owner/repo/issues/12 fix it')?.issueNumber, 12);
  });

  // L4 validation.
  await check('L4 explicit + client validation caps', () => {
    assert.throws(() => rw.validateExplicitRepoWorkRequest({ repo: 'owner/..', task: 'x' }), /invalid/i);
    assert.throws(() => rw.validateExplicitRepoWorkRequest({ repo: 'owner/repo', task: 'x', issueNumber: 12345678901 }), /issue/i);
    assert.strictEqual(client.isValidRepoWorkButtonRequest('owner/..', undefined, 'x'), false);
    assert.strictEqual(client.isValidRepoWorkButtonRequest('owner/repo', 12345678901, 'x'), false);
    assert.strictEqual(client.isValidRepoWorkButtonRequest('owner/repo', undefined, 'x'.repeat(2001)), false);
    assert.strictEqual(client.isValidRepoWorkButtonRequest('owner/repo', 12, 'fix it'), true);
  });

  // L3 collect: dedupe, directory, whitespace-edge.
  await check('L3 collect dedupes, classifies directory, rejects whitespace path', async () => {
    const dir = path.join(TMP_DIR, 'collect');
    await fs.mkdir(path.join(dir, 'sub'), { recursive: true });
    await fs.writeFile(path.join(dir, 'a.ts'), 'hello');
    const files = await rw.collectRepoWorkPublishFiles(dir, ['a.ts', 'a.ts']);
    assert.strictEqual(files.length, 1);
    await assert.rejects(rw.collectRepoWorkPublishFiles(dir, ['sub']), /directory/i);
    await assert.rejects(rw.collectRepoWorkPublishFiles(dir, [' a.ts']), /whitespace|space/i);
  });

  // M1+M4 flow: missing clone at changed fails; cancellation before publish.
  const flowDeps = (over: Partial<RepoWorkFlowDeps> = {}): { calls: Record<string, number>; deps: RepoWorkFlowDeps } => {
    const calls = { importRepo: 0, readIssue: 0, applyCodeChange: 0, verify: 0, publish: 0 };
    const deps: RepoWorkFlowDeps = {
      onPhase: () => {},
      importRepo: async () => { calls.importRepo += 1; return { importSessionId: 'import_repo_new1', importDir: path.join(TMP_DIR, 'projects', 'import_repo_new1') }; },
      readIssue: async () => { calls.readIssue += 1; return null; },
      applyCodeChange: async () => { calls.applyCodeChange += 1; return { filesChanged: ['a.ts'] }; },
      verify: async () => { calls.verify += 1; return { ok: true, summary: 'ok' }; },
      publish: async () => { calls.publish += 1; return { prNumber: 1, prUrl: 'https://github.com/owner/repo/pull/1' }; },
      ...over,
    };
    return { calls, deps };
  };
  const flowInput = (resumed: RepoWorkState | null) => ({
    sessionId: 'sess_p2_flow', pairingId: PAIRING, repo: 'owner/repo', task: 'fix login',
    branch: 'repo-work/fix-login', baseBranch: 'main', resumed,
  });
  await check('M1 resume at changed with missing clone fails, never publishes', async () => {
    const resumed = state({ sessionId: 'sess_p2_flow', phase: 'changed', importSessionId: 'import_repo_gone1' });
    const { calls, deps } = flowDeps();
    const res = await rw.runRepoWorkFlow(flowInput(resumed), deps);
    assert.strictEqual(res.phase, 'failed');
    assert.match(res.error || '', /clone is gone|imported clone/i);
    assert.strictEqual(calls.publish, 0);
    assert.strictEqual(calls.applyCodeChange, 0);
  });
  await check('M1 resume at imported with missing clone re-imports', async () => {
    await fs.mkdir(path.join(TMP_DIR, 'projects', 'import_repo_new1'), { recursive: true });
    const resumed = state({ sessionId: 'sess_p2_flow', phase: 'imported', importSessionId: 'import_repo_gone2', filesChanged: [] });
    const { calls, deps } = flowDeps();
    const res = await rw.runRepoWorkFlow(flowInput(resumed), deps);
    assert.strictEqual(calls.importRepo, 1);
    assert.strictEqual(res.phase, 'done');
  });
  await check('M4 cancellation before publish: no publish, resumable phase kept', async () => {
    let cancelled = false;
    const { calls, deps } = flowDeps({
      verify: async () => { cancelled = true; return { ok: true, summary: 'ok' }; },
      isCancelled: () => cancelled,
    });
    const res = await rw.runRepoWorkFlow(flowInput(null), deps);
    assert.strictEqual(calls.publish, 0);
    assert.strictEqual(res.phase, 'tested');
    assert.match(res.error || '', /cancel/i);
  });

  // M2: unknown base + search failure refuses; known captured base wins.
  await check('M2 unknown base branch + failed search refuses before branch create', async () => {
    const calls: string[] = [];
    const executeMcpTool = async (name: string) => {
      calls.push(name);
      if (name.endsWith('search_repositories')) return { error: 'search unavailable' };
      return { content: '{}' };
    };
    await assert.rejects(
      pub.publishRepoWorkChange(baseOpts(), publishDeps(executeMcpTool as never)),
      /default branch.*could not|could not.*default branch/i,
    );
    assert.ok(!calls.some((c) => c.endsWith('create_branch')));
  });
  await check('M2 captured base branch wins over search and survives search failure', async () => {
    const mock = mockPublishMcp(false); // search says main
    const opts = { ...baseOpts(), baseBranch: 'develop', baseBranchKnown: true };
    const res = await pub.publishRepoWorkChange(opts, publishDeps(mock.executeMcpTool as never));
    assert.strictEqual(res.defaultBranch, 'develop');
    const pr = mock.calls.find((c) => c.name.endsWith('create_pull_request'));
    assert.strictEqual(pr?.args.base, 'develop');
  });
  await check('M2 import message default-branch parse', () => {
    assert.strictEqual(
      orch.parseRepoWorkImportDefaultBranch('Successfully cloned into projects/import_repo_x/. Default branch: develop. Ready for work.'),
      'develop',
    );
    assert.strictEqual(orch.parseRepoWorkImportDefaultBranch('no branch here'), null);
  });

  // L6 snapshot symlinks.
  await check('L6 snapshot sees symlinked file and target change', async () => {
    const dir = path.join(TMP_DIR, 'snap');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'real.ts'), 'one');
    await fs.symlink('real.ts', path.join(dir, 'link.ts'));
    const before = await orch.snapshotRepoWorkFiles(dir);
    assert.ok(before.has('link.ts'), 'symlink must be in snapshot');
    await fs.rm(path.join(dir, 'link.ts'));
    await fs.symlink('other.ts', path.join(dir, 'link.ts'));
    const after = await orch.snapshotRepoWorkFiles(dir);
    assert.ok(orch.diffRepoWorkSnapshots(before, after).includes('link.ts'));
  });
} finally {
  process.chdir(ORIGINAL_CWD);
  await fs.rm(TMP_DIR, { recursive: true, force: true }).catch(() => {});
}

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed:\n${failures.join('\n')}`);
  process.exit(1);
}
console.log(`\nAll ${String(checks)} repo-work pass2 checks passed!`);
