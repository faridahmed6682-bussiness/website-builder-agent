// Pass-3 slice-09 regression checks (H1 + M1-M5 + L1-L8).
// Run: npx tsx server/agent/__tests__/test-repo-work-pass3.ts
import assert from 'node:assert';
import fs from 'node:fs/promises';
import fssync from 'node:fs';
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

const TMP_DIR = await fs.mkdtemp(path.join(os.homedir(), '.wba-repo-work-p3-'));
process.chdir(TMP_DIR);
delete process.env.NEXUS_TURN_CHECKPOINTS_DIR;
await fs.mkdir(path.join(TMP_DIR, 'projects'), { recursive: true });

// Fake git: clone materialises a tree with committed node_modules, a
// >48KB file, and a default branch containing '+' (L2/L4/M1). A control
// file switches to a bare-403 failure (L5) or a huge slow clone that
// trips the size watchdog after exiting 0 is not reproducible here;
// L7 is pinned by the classifier + source-shape check below.
const fakeBin = path.join(TMP_DIR, 'bin');
await fs.mkdir(fakeBin, { recursive: true });
await fs.writeFile(path.join(fakeBin, 'git'), [
  '#!/bin/sh',
  'dest="$5"',
  `if [ -f "${TMP_DIR}/git-fail-403" ]; then echo "fatal: unable to access 'https://github.com/owner/repo.git/': The requested URL returned error: 403" >&2; exit 128; fi`,
  'mkdir -p "$dest/.git" "$dest/node_modules/pkg" "$dest/src"',
  'printf "ref: refs/heads/release+hotfix\\n" > "$dest/.git/HEAD"',
  'printf "hello\\n" > "$dest/src/a.ts"',
  'printf "dep\\n" > "$dest/node_modules/pkg/index.js"',
  'head -c 60000 /dev/zero | tr "\\0" "x" > "$dest/src/big.ts"',
  'exit 0',
  '',
].join('\n'), { mode: 0o755 });
process.env.PATH = `${fakeBin}:${process.env.PATH ?? ''}`;

const rw = await import('../repoWork.ts');
const pub = await import('../repoWorkPublish.ts');
const orch = await import('../apiOrchestrator.ts');
const nexus = await import('../nexusTools.ts');
const ghAuth = await import('../githubAuth.ts');
const registry = await import('../importUseRegistry.ts');
const ownership = await import('../sessionOwnership.ts');
// Real imports claim the session before cloning; mirror that so resume
// clone validation's ownership check sees the claiming pairing.
function claimImport(importId: string): void {
  ownership.claimSession(importId, ownership.ownerKeyForPairing(PAIRING));
}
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
    sessionId: 'sess_p3', pairingId: PAIRING, repo: 'owner/repo',
    task: 'fix login', branch: 'repo-work/fix-login', baseBranch: 'main',
    phase: 'tested', filesChanged: ['a.ts'], testSummary: 'ok', ...over,
  };
}
function mockMcp(behavior: { branchExists?: boolean; failPushOnce?: boolean } = {}) {
  const calls: string[] = [];
  let pushFailed = false;
  const executeMcpTool = async (name: string) => {
    calls.push(name);
    if (name.endsWith('search_repositories')) {
      return { content: JSON.stringify({ items: [{ full_name: 'owner/repo', default_branch: 'main' }] }) };
    }
    if (name.endsWith('create_branch')) {
      return behavior.branchExists ? { error: 'Validation Failed: Reference already exists' } : { content: '{}' };
    }
    if (name.endsWith('push_files') && behavior.failPushOnce && !pushFailed) {
      pushFailed = true;
      return { error: 'HTTP 502 from GitHub' };
    }
    if (name.endsWith('list_pull_requests')) return { content: '[]' };
    if (name.endsWith('create_pull_request')) {
      return { content: JSON.stringify({ number: 7, html_url: 'https://github.com/owner/repo/pull/7', head: { ref: 'repo-work/fix-login' }, state: 'open' }) };
    }
    return { content: '{}' };
  };
  return { calls, executeMcpTool };
}
const publishDeps = (executeMcpTool: never, extra: Record<string, unknown> = {}) => ({
  resolveUid: async () => 'uid-1',
  resolveAllowedRepos: async () => ['owner/repo'],
  executeMcpTool,
  ...extra,
});
const baseOpts = () => ({
  repo: 'owner/repo', branch: 'repo-work/fix-login', baseBranch: 'main',
  baseBranchKnown: true,
  files: [{ path: 'a.ts', content: 'x' }], commitMessage: 'fix', prTitle: 'fix',
  prBody: 'body', pairingId: PAIRING, sessionId: 'sess_p3',
});

try {
  // H1: publish failure after branch creation checkpoints resumable
  // 'tested' + marker (not terminal 'failed'), and a re-run of the same
  // flow completes publish on the same branch.
  await check('H1 publish failure checkpoints tested+marker and retry completes', async () => {
    const importId = 'import_repo_h1';
    claimImport(importId);
    const importDir = path.join(TMP_DIR, 'projects', importId);
    await fs.mkdir(importDir, { recursive: true });
    await fs.writeFile(path.join(importDir, 'a.ts'), 'x');
    let publishAttempts = 0;
    const deps: RepoWorkFlowDeps = {
      onPhase: () => {},
      importRepo: async () => ({ importSessionId: importId, importDir, defaultBranch: 'main' }),
      readIssue: async () => null,
      applyCodeChange: async () => ({ filesChanged: ['a.ts'] }),
      verify: async () => ({ ok: true, summary: 'ok' }),
      publish: async (ctx) => {
        publishAttempts += 1;
        ctx.publishAttemptedAt = Date.now(); // branch created, then push died
        if (publishAttempts === 1) throw new Error('push chunk failed: HTTP 502');
        return { prNumber: 7, prUrl: 'https://github.com/owner/repo/pull/7' };
      },
    };
    const input = {
      sessionId: 'sess_h1', pairingId: PAIRING, repo: 'owner/repo', task: 'fix login',
      branch: 'repo-work/fix-login', baseBranch: 'main',
    };
    const first = await rw.runRepoWorkFlow(input, deps);
    assert.strictEqual(first.phase, 'tested', `publish failure must stay resumable, got ${first.phase}`);
    assert.ok(first.publishAttemptedAt, 'marker must survive the failure');
    assert.match(first.error ?? '', /502/);
    const saved = await rw.loadRepoWorkCheckpoint('sess_h1', PAIRING);
    assert.strictEqual(saved?.phase, 'tested');
    assert.ok(saved?.publishAttemptedAt);
    const second = await rw.runRepoWorkFlow({ ...input, resumed: saved }, deps);
    assert.strictEqual(second.phase, 'done');
    assert.strictEqual(second.prNumber, 7);
  });
  await check('H1 legacy failed+marker checkpoint is resumable publish state', async () => {
    assert.strictEqual(rw.isResumableRepoWorkPublishFailure(state({
      phase: 'failed', publishAttemptedAt: Date.now(),
    })), true);
    assert.strictEqual(rw.isResumableRepoWorkPublishFailure(state({ phase: 'failed' })), false);
    assert.strictEqual(rw.isResumableRepoWorkPublishFailure(state({
      phase: 'failed', publishAttemptedAt: Date.now(), filesChanged: [],
    })), false);
    // Flow normalises it to tested and publishes instead of returning terminal.
    const importId = 'import_repo_h1b';
    claimImport(importId);
    const importDir = path.join(TMP_DIR, 'projects', importId);
    await fs.mkdir(importDir, { recursive: true });
    await fs.writeFile(path.join(importDir, 'a.ts'), 'x');
    const deps: RepoWorkFlowDeps = {
      onPhase: () => {},
      importRepo: async () => { throw new Error('must not re-import'); },
      readIssue: async () => null,
      applyCodeChange: async () => { throw new Error('must not re-code'); },
      verify: async () => { throw new Error('must not re-verify'); },
      publish: async () => ({ prNumber: 8, prUrl: 'https://github.com/owner/repo/pull/8' }),
    };
    const resumed = state({
      sessionId: 'sess_h1b', phase: 'failed', publishAttemptedAt: Date.now(),
      importSessionId: importId, error: 'push failed',
    });
    const out = await rw.runRepoWorkFlow({
      sessionId: 'sess_h1b', pairingId: PAIRING, repo: 'owner/repo', task: 'fix login',
      branch: 'repo-work/fix-login', baseBranch: 'main', resumed,
    }, deps);
    assert.strictEqual(out.phase, 'done');
  });

  // M2: chunk count vs MCP budget preflight refuses BEFORE create_branch.
  await check('M2 publish refuses before branch when chunks exceed MCP budget', async () => {
    const mock = mockMcp();
    const opts = baseOpts();
    opts.files = Array.from({ length: 10 }, (_, i) => ({ path: `f${i}.ts`, content: 'x'.repeat(9000) }));
    await assert.rejects(
      pub.publishRepoWorkChange(opts, publishDeps(mock.executeMcpTool as never, {
        mcpBudgetRemaining: () => 3,
      })),
      /budget/i,
    );
    assert.strictEqual(mock.calls.length, 0, 'no MCP call may happen before the budget refusal');
  });

  // M3: cancellation inside publish stops before the next chunk / PR.
  await check('M3 stop during publish prevents further chunks and PR', async () => {
    let cancelled = false;
    const calls: string[] = [];
    const executeMcpTool = async (name: string) => {
      calls.push(name);
      if (name.endsWith('push_files')) cancelled = true; // Stop lands after chunk 1
      if (name.endsWith('list_pull_requests')) return { content: '[]' };
      if (name.endsWith('create_pull_request')) {
        return { content: JSON.stringify({ number: 7, html_url: 'https://github.com/owner/repo/pull/7', head: { ref: 'repo-work/fix-login' }, state: 'open' }) };
      }
      return { content: '{}' };
    };
    const opts = { ...baseOpts(), isCancelled: () => cancelled };
    opts.files = Array.from({ length: 8 }, (_, i) => ({ path: `f${i}.ts`, content: 'y'.repeat(9000) }));
    await assert.rejects(
      pub.publishRepoWorkChange(opts, publishDeps(executeMcpTool as never)),
      /cancelled by the user/i,
    );
    assert.strictEqual(calls.filter((c) => c.endsWith('push_files')).length, 1);
    assert.strictEqual(calls.filter((c) => c.endsWith('create_pull_request')).length, 0);
  });

  // M1+M4+L8+L1(collect): bounded collect refuses oversize / executable /
  // symlink entries by name, without reading a huge file whole.
  await check('M4/L8/L1 collect refuses oversize, executable and symlink files by name', async () => {
    const dir = path.join(TMP_DIR, 'collect');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'big.ts'), 'x'.repeat(60_000));
    await assert.rejects(rw.collectRepoWorkPublishFiles(dir, ['big.ts']), /big\.ts.*too large|too large.*big\.ts/i);
    await fs.writeFile(path.join(dir, 'huge.ts'), 'x'.repeat(5_000_000));
    await assert.rejects(rw.collectRepoWorkPublishFiles(dir, ['huge.ts']), /huge\.ts/);
    await fs.writeFile(path.join(dir, 'deploy.sh'), '#!/bin/sh\necho hi\n', { mode: 0o755 });
    await assert.rejects(rw.collectRepoWorkPublishFiles(dir, ['deploy.sh']), /deploy\.sh.*executable|executable.*deploy\.sh/i);
    await fs.writeFile(path.join(dir, 'real.ts'), 'export const a = 1;\n');
    await fs.symlink('real.ts', path.join(dir, 'link.ts'));
    await assert.rejects(rw.collectRepoWorkPublishFiles(dir, ['link.ts']), /link\.ts.*symlink|symlink.*link\.ts/i);
    // Total cap: many publishable files whose total exceeds the cap refuse.
    const many: string[] = [];
    for (let i = 0; i < 120; i++) {
      const name = `m${i}.ts`;
      await fs.writeFile(path.join(dir, name), 'z'.repeat(40_000));
      many.push(name);
    }
    await assert.rejects(rw.collectRepoWorkPublishFiles(dir, many), /total|budget|too large/i);
    // A normal file still collects.
    const ok = await rw.collectRepoWorkPublishFiles(dir, ['real.ts']);
    assert.strictEqual(ok.length, 1);
  });

  // L1 snapshot: editing through a symlink is detected.
  await check('L1 snapshot detects edit through symlink and inside symlinked dir', async () => {
    const dir = path.join(TMP_DIR, 'snap');
    await fs.mkdir(path.join(dir, 'realdir'), { recursive: true });
    await fs.writeFile(path.join(dir, 'real.ts'), 'one\n');
    await fs.writeFile(path.join(dir, 'realdir', 'inner.ts'), 'inner one\n');
    await fs.symlink('real.ts', path.join(dir, 'link.ts'));
    await fs.symlink('realdir', path.join(dir, 'linkdir'));
    const before = await orch.snapshotRepoWorkFiles(dir);
    await fs.writeFile(path.join(dir, 'real.ts'), 'two two\n');
    await fs.writeFile(path.join(dir, 'realdir', 'inner.ts'), 'inner two two\n');
    const after = await orch.snapshotRepoWorkFiles(dir);
    const changed = orch.diffRepoWorkSnapshots(before, after);
    assert.ok(changed.includes('link.ts'), `link.ts edit must be detected, got ${changed.join(',')}`);
    assert.ok(changed.includes('linkdir'), `linkdir edit must be detected, got ${changed.join(',')}`);
  });

  // L3: resume clone validation — empty dir and symlinked dir are not ok.
  await check('L3 resume refuses empty clone after code, re-imports before code', async () => {
    const emptyId = 'import_repo_empty';
    await fs.mkdir(path.join(TMP_DIR, 'projects', emptyId), { recursive: true });
    let imported = 0;
    const deps: RepoWorkFlowDeps = {
      onPhase: () => {},
      importRepo: async () => {
        imported += 1;
        const id = 'import_repo_fresh';
        const d = path.join(TMP_DIR, 'projects', id);
        await fs.mkdir(d, { recursive: true });
        await fs.writeFile(path.join(d, 'a.ts'), 'x');
        return { importSessionId: id, importDir: d, defaultBranch: 'main' };
      },
      readIssue: async () => null,
      applyCodeChange: async () => ({ filesChanged: ['a.ts'] }),
      verify: async () => ({ ok: true, summary: 'ok' }),
      publish: async () => ({ prNumber: 9, prUrl: 'https://github.com/owner/repo/pull/9' }),
    };
    const afterCode = await rw.runRepoWorkFlow({
      sessionId: 'sess_l3a', pairingId: PAIRING, repo: 'owner/repo', task: 'fix login',
      branch: 'repo-work/fix-login', baseBranch: 'main',
      resumed: state({ sessionId: 'sess_l3a', importSessionId: emptyId }),
    }, deps);
    assert.strictEqual(afterCode.phase, 'failed');
    assert.match(afterCode.error ?? '', /clone/i);
    const beforeCode = await rw.runRepoWorkFlow({
      sessionId: 'sess_l3b', pairingId: PAIRING, repo: 'owner/repo', task: 'fix login',
      branch: 'repo-work/fix-login', baseBranch: 'main',
      resumed: state({
        sessionId: 'sess_l3b', phase: 'imported', filesChanged: [], importSessionId: emptyId,
      }),
    }, deps);
    assert.strictEqual(beforeCode.phase, 'done');
    assert.strictEqual(imported, 1);
    // Symlinked import dir pointing outside projects/ is refused.
    const outside = path.join(TMP_DIR, 'outside-clone');
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(outside, 'a.ts'), 'x');
    await fs.symlink(outside, path.join(TMP_DIR, 'projects', 'import_repo_link'));
    const linked = await rw.runRepoWorkFlow({
      sessionId: 'sess_l3c', pairingId: PAIRING, repo: 'owner/repo', task: 'fix login',
      branch: 'repo-work/fix-login', baseBranch: 'main',
      resumed: state({ sessionId: 'sess_l3c', importSessionId: 'import_repo_link' }),
    }, deps);
    assert.strictEqual(linked.phase, 'failed');
  });

  // L4: branch names with +/@ survive capture + message parse.
  await check('L4 default-branch parse accepts + and @ branch names', () => {
    assert.strictEqual(
      orch.parseRepoWorkImportDefaultBranch('into projects/import_repo_x/. Default branch: "release+hotfix". Ready for work.'),
      'release+hotfix',
    );
    assert.strictEqual(
      orch.parseRepoWorkImportDefaultBranch('Default branch: "dev@team". Ready'),
      'dev@team',
    );
    assert.strictEqual(orch.parseRepoWorkImportDefaultBranch('Default branch: develop. Ready'), 'develop');
    assert.strictEqual(orch.parseRepoWorkImportDefaultBranch('Default branch: "bad branch". Ready'), null);
    assert.strictEqual(rw.isValidGitBranchName('release+hotfix'), true);
    assert.strictEqual(rw.isValidGitBranchName('dev@team'), true);
    assert.strictEqual(rw.isValidGitBranchName('a..b'), false);
  });

  // L5: bare 403 is cannot-tell, not auth; 401 still auth.
  await check('L5 bare 403 clone failure is not an auth retry; 401 is', () => {
    const bare403 = "fatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 403";
    assert.strictEqual(nexus.isAuthCloneFailure(bare403), false);
    assert.strictEqual(nexus.isAmbiguous403CloneFailure(bare403), true);
    assert.strictEqual(nexus.isAuthCloneFailure('The requested URL returned error: 401'), true);
    assert.strictEqual(nexus.isAuthCloneFailure('fatal: Authentication failed for https://github.com/o/r'), true);
    assert.strictEqual(ghAuth.classifyGitHubConnectionError(403, {}), 'cannot-tell');
    assert.strictEqual(ghAuth.classifyGitHubConnectionError(401, {}), 'rejected');
    assert.strictEqual(ghAuth.classifyGitHubConnectionError(403, { 'x-ratelimit-remaining': '0' }), 'rate-limited');
    assert.strictEqual(ghAuth.classifyGitHubConnectionError(429, {}), 'rate-limited');
  });

  // L6: one shared repo-name rule, client == server == parseOwnerRepo.
  await check('L6 explicit/button validation mirrors parseOwnerRepo', () => {
    const cases: Array<[string, boolean]> = [
      ['owner/repo', true], ['owner/..foo', false], ['owner/-foo', false],
      ['owner/.foo', false], ['owner/.github', true], ['owner/..', false],
      ['owner/.', false], ['a--b/repo', false], ['a-/repo', false],
      ['-a/repo', false], [`owner/${'r'.repeat(101)}`, false],
      [`${'o'.repeat(40)}/repo`, false], ['owner/repo.js', false] // file-path guard, both validators,
    ];
    for (const [repo, valid] of cases) {
      let serverOk = true;
      try { rw.validateExplicitRepoWorkRequest({ repo, task: 'fix it' }); } catch { serverOk = false; }
      // repo.js is a file-path guard case on both validators, not parseOwnerRepo.
      const clientOk = client.isValidRepoWorkButtonRequest(repo, undefined, 'fix it');
      assert.strictEqual(serverOk, valid, `server ${repo}`);
      assert.strictEqual(clientOk, valid, `client ${repo}`);
      if (repo !== 'owner/repo.js') {
        let parseOk = true;
        try { nexus.parseOwnerRepo(repo); } catch { parseOk = false; }
        assert.strictEqual(parseOk, valid, `parseOwnerRepo ${repo}`);
      }
    }
  });

  // M5: in-use import survives prune past grace; released one can go.
  await check('M5 prune never evicts an in-use import clone', async () => {
    const root = path.join(TMP_DIR, 'prune-root');
    const projects = path.join(root, 'projects');
    await fs.mkdir(projects, { recursive: true });
    const now = Date.now();
    for (let i = 0; i < 3; i++) {
      const d = path.join(projects, `import_repo_${i}`);
      await fs.mkdir(d, { recursive: true });
      await fs.writeFile(path.join(d, 'a.ts'), 'x');
      const old = new Date(now - 2 * 60 * 60 * 1000);
      await fs.utimes(d, old, old);
    }
    const release = registry.markImportedRepoInUse('import_repo_0');
    try {
      const removed = await nexus.pruneImportedRepos(root, { maxCount: 1, now });
      assert.ok(fssync.existsSync(path.join(projects, 'import_repo_0')), 'in-use clone must survive');
      assert.ok(removed >= 1, 'unprotected excess clones still prune');
    } finally { release(); }
    assert.strictEqual(registry.isImportedRepoInUse('import_repo_0'), false);
  });

  // L2+M1+L4 import message: node_modules deletion reported, oversize
  // file warned, +-branch captured quoted.
  await check('L2/M1/L4 import reports node_modules, large file, quoted branch', async () => {
    const result = await nexus.executeNexusTool(
      'github_import', { repoUrl: 'owner/repo' }, { sessionId: 'turn_p3', pairingId: PAIRING },
    ) as Record<string, unknown>;
    const message = String(result.message ?? result.error ?? '');
    assert.match(message, /node_modules/, `message must report node_modules removal: ${message}`);
    assert.match(message, /big\.ts|48 ?KB|too large to publish/i, `message must warn about publish-oversize file: ${message}`);
    assert.match(message, /Default branch: "release\+hotfix"\./, `quoted branch: ${message}`);
    assert.strictEqual(orch.parseRepoWorkImportDefaultBranch(message), 'release+hotfix');
    const importId = orch.parseRepoWorkImportSessionId(message);
    assert.ok(importId);
    assert.strictEqual(fssync.existsSync(path.join(TMP_DIR, 'projects', importId as string, 'node_modules')), false);
  });

  // L5 integration: bare 403 import gives throttling wording, one attempt.
  await check('L5 bare-403 import reports cannot-tell throttling wording', async () => {
    await fs.writeFile(path.join(TMP_DIR, 'git-fail-403'), '1');
    try {
      const result = await nexus.executeNexusTool(
        'github_import', { repoUrl: 'owner/repo' }, { sessionId: 'turn_p3', pairingId: PAIRING },
      ) as Record<string, unknown>;
      const error = String(result.error ?? '');
      assert.match(error, /403/);
      assert.match(error, /rate|throttl|SSO|cannot tell|not proven/i, error);
      assert.doesNotMatch(error, /rejected the connected credential/i);
    } finally {
      await fs.rm(path.join(TMP_DIR, 'git-fail-403'), { force: true });
    }
  });

  // L7: watchdog-abort-after-success path releases the claim (source pin:
  // the only remaining activeImportIds.delete(importId) in that branch
  // would leak the session claim; releaseImportClaim must be called).
  await check('L7 watchdog success-abort releases import claim', async () => {
    const src = await fs.readFile(
      path.join(process.cwd(), '..', '..', 'server', 'agent', 'nexusTools.ts'), 'utf-8',
    ).catch(() => '');
    const source = src || await fs.readFile(
      new URL('../nexusTools.ts', import.meta.url), 'utf-8',
    );
    const branch = /if \(!cloneError && cloneAbortedForLimit\) \{([\s\S]*?)\n      \}/.exec(source);
    assert.ok(branch, 'watchdog branch found');
    assert.match(branch[1], /releaseImportClaim\(\)/);
  });
} finally {
  process.chdir(os.homedir());
  await fs.rm(TMP_DIR, { recursive: true, force: true }).catch(() => {});
}

console.log(`\n${checks - failures.length}/${checks} checks passed`);
if (failures.length > 0) {
  console.error(`FAILURES:\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
