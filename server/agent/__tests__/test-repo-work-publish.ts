// Guarded repo-work publish — slice R2.
//
// Run: npx tsx server/agent/__tests__/test-repo-work-publish.ts
// Exit 0 on pass, non-zero on failure.
//
// No live GitHub, no real MCP server, no real credentials: executeMcpTool
// is replaced by an injected mock (the RepoWorkPublishDeps.executeMcpTool
// seam), and the uid / allow-list reads are injected too. The mock is
// the ONLY write path the code under test can reach — a test asserts
// every call went through it, so "no other write attempted" is checked
// by the data, not by eye.
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const REPO = 'faridahmed6682-bussiness/website-builder-agent';
const OTHER_REPO = 'someone-else/other-repo';
const TEST_UID = 'test-repo-work-uid';
// A valid pairing id (32 lowercase hex chars, the shape
// normalizePairingId accepts).
const TEST_PAIRING_ID = 'b2'.repeat(16);
const BRANCH = 'repo-work/test-change';
const BASE = 'main';
const PR_URL = 'https://github.com/faridahmed6682-bussiness/website-builder-agent/pull/42';

const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-repo-work-publish-'));
process.chdir(TMP_DIR);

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

const {
  assertRepoWorkPublishAllowed,
  publishRepoWorkChange,
  isProtectedBranch,
  parseRepoWorkRepo,
} = await import('../repoWorkPublish.ts');
import type { RepoWorkPublishDeps } from '../repoWorkPublish.ts';
// Checkpoint store (M1 provenance: a pre-existing branch is only
// pushed to when this session's checkpoint records the same repo +
// branch). Imported after the chdir above, like the module above.
const { saveRepoWorkCheckpoint } = await import('../repoWork.ts');
import type { RepoWorkState } from '../repoWork.ts';

/** Session id whose checkpoint records this run's repo + branch. */
const PROVENANCE_SESSION = 'sess_repo_work_provenance';

interface MockCall {
  name: string;
  args: unknown;
  ctx: unknown;
}

/** Scripted mock of the executeMcpTool path. Each tool name maps to a
 * queue of results; a result is either { content: <json-string> } or
 * { error: <message> }. Every call is recorded in order. */
function mockMcp(script: Record<string, Array<Record<string, unknown>>>) {
  const calls: MockCall[] = [];
  const queues = new Map<string, Array<Record<string, unknown>>>();
  for (const [tool, results] of Object.entries(script)) queues.set(tool, [...results]);
  const executeMcpTool: NonNullable<RepoWorkPublishDeps['executeMcpTool']> = async (name, args, ctx) => {
    calls.push({ name, args, ctx });
    const queue = queues.get(name);
    if (!queue || queue.length === 0) {
      throw new Error(`mock MCP: unexpected call to ${name} (no scripted result)`);
    }
    return queue.shift() as Record<string, unknown>;
  };
  return { calls, executeMcpTool };
}

function jsonResult(value: unknown): Record<string, unknown> {
  return { content: JSON.stringify(value) };
}

function errorResult(message: string): Record<string, unknown> {
  return { error: message };
}

/** Deps with the allow-list containing the test repo. */
function depsWithMock(
  executeMcpTool: NonNullable<RepoWorkPublishDeps['executeMcpTool']>,
  allowed: readonly string[] = [REPO],
  uid: string | null = TEST_UID,
): RepoWorkPublishDeps {
  return {
    resolveUid: async (pairingId) => (pairingId ? uid : null),
    resolveAllowedRepos: async () => allowed,
    executeMcpTool,
  };
}

/** The standard happy-path script: default branch main, branch
 * created, files pushed, no open PR, PR #42 created. */
function happyScript(): Record<string, Array<Record<string, unknown>>> {
  return {
    mcp_github_search_repositories: [
      jsonResult({ items: [{ full_name: REPO, default_branch: 'main' }] }),
    ],
    mcp_github_create_branch: [jsonResult({ ref: `refs/heads/${BRANCH}` })],
    mcp_github_push_files: [jsonResult({ ref: `refs/heads/${BRANCH}` })],
    mcp_github_list_pull_requests: [jsonResult([])],
    mcp_github_create_pull_request: [
      jsonResult({ number: 42, html_url: PR_URL, head: { ref: BRANCH }, base: { ref: 'main' }, state: 'open' }),
    ],
  };
}

function baseOpts(): Parameters<typeof publishRepoWorkChange>[0] {
  return {
    repo: REPO,
    branch: BRANCH,
    baseBranch: BASE,
    files: [{ path: 'server/agent/example.ts', content: 'export const x = 1;\n' }],
    commitMessage: 'repo-work: example change',
    prTitle: 'repo-work: example change',
    prBody: 'Test PR body.',
    pairingId: TEST_PAIRING_ID,
  };
}

// --- isProtectedBranch / parseRepoWorkRepo (pure helpers) ---------------

await check('isProtectedBranch: main/master in any case or padding', () => {
  for (const b of ['main', 'Main', 'MAIN', ' master ', 'master', 'Master']) {
    assert.strictEqual(isProtectedBranch(b), true, b);
  }
  for (const b of ['repo-work/x', 'main-x', 'x-main', 'develop', '']) {
    assert.strictEqual(isProtectedBranch(b), false, b);
  }
});

await check('parseRepoWorkRepo: lower-cases and splits owner/repo', () => {
  assert.deepStrictEqual(parseRepoWorkRepo('FaridAhmed6682-Bussiness/Website-Builder-Agent'), {
    owner: 'faridahmed6682-bussiness',
    repo: 'website-builder-agent',
  });
  for (const bad of ['', 'norepo', 'a/b/c', 'owner/', '/repo']) {
    assert.throws(() => parseRepoWorkRepo(bad), /must be "owner\/name"/, bad);
  }
});

// --- assertRepoWorkPublishAllowed ---------------------------------------

await check('assert: empty allow-list refuses (fail closed)', async () => {
  const mock = mockMcp({});
  await assert.rejects(
    () => assertRepoWorkPublishAllowed(REPO, BRANCH, TEST_PAIRING_ID, depsWithMock(mock.executeMcpTool, [])),
    /allow-list is empty/,
  );
  assert.strictEqual(mock.calls.length, 0, 'no MCP call before the guard');
});

await check('assert: non-listed repo refuses', async () => {
  const mock = mockMcp({});
  await assert.rejects(
    () => assertRepoWorkPublishAllowed(OTHER_REPO, BRANCH, TEST_PAIRING_ID, depsWithMock(mock.executeMcpTool, [REPO])),
    /not in the GitHub allow-list/,
  );
  assert.strictEqual(mock.calls.length, 0);
});

await check('assert: listed repo passes', async () => {
  const mock = mockMcp({});
  await assertRepoWorkPublishAllowed(REPO, BRANCH, TEST_PAIRING_ID, depsWithMock(mock.executeMcpTool, [REPO]));
  assert.strictEqual(mock.calls.length, 0);
});

await check('assert: protected branches rejected (main, master, Main, padded)', async () => {
  for (const bad of ['main', 'master', 'Main', ' MASTER ']) {
    const mock = mockMcp({});
    await assert.rejects(
      () => assertRepoWorkPublishAllowed(REPO, bad, TEST_PAIRING_ID, depsWithMock(mock.executeMcpTool)),
      /protected branch/,
      bad,
    );
    assert.strictEqual(mock.calls.length, 0, bad);
  }
});

await check('assert: branch === base branch rejected', async () => {
  const mock = mockMcp({});
  await assert.rejects(
    () => assertRepoWorkPublishAllowed(REPO, 'develop', TEST_PAIRING_ID, {
      ...depsWithMock(mock.executeMcpTool),
      baseBranch: 'develop',
    }),
    /is the base branch/,
  );
});

await check('assert: no verified identity refuses (null pairing / null uid)', async () => {
  const mock = mockMcp({});
  await assert.rejects(
    () => assertRepoWorkPublishAllowed(REPO, BRANCH, null, depsWithMock(mock.executeMcpTool)),
    /no verified signed-in identity/,
  );
  await assert.rejects(
    () => assertRepoWorkPublishAllowed(REPO, BRANCH, TEST_PAIRING_ID, depsWithMock(mock.executeMcpTool, [REPO], null)),
    /no verified signed-in identity/,
  );
});

await check('assert: unreadable allow-list fails closed', async () => {
  const mock = mockMcp({});
  const deps: RepoWorkPublishDeps = {
    resolveUid: async () => TEST_UID,
    resolveAllowedRepos: async () => { throw new Error('firestore down'); },
    executeMcpTool: mock.executeMcpTool,
  };
  await assert.rejects(
    () => assertRepoWorkPublishAllowed(REPO, BRANCH, TEST_PAIRING_ID, deps),
    /could not be read.*failing closed/,
  );
});

// --- publishRepoWorkChange: happy path ----------------------------------

await check('publish: push success + PR creation success, exact MCP arg shapes', async () => {
  const mock = mockMcp(happyScript());
  const result = await publishRepoWorkChange(baseOpts(), depsWithMock(mock.executeMcpTool));
  assert.deepStrictEqual(result, { branch: BRANCH, defaultBranch: 'main', prNumber: 42, prUrl: PR_URL });

  const names = mock.calls.map((c) => c.name);
  assert.deepStrictEqual(names, [
    'mcp_github_search_repositories',
    'mcp_github_create_branch',
    'mcp_github_push_files',
    'mcp_github_list_pull_requests',
    'mcp_github_create_pull_request',
  ]);

  // push_files: verified pinned-server shape (files.js:24-30).
  const push = mock.calls[2].args as Record<string, unknown>;
  assert.deepStrictEqual(push, {
    owner: 'faridahmed6682-bussiness',
    repo: 'website-builder-agent',
    branch: BRANCH,
    files: [{ path: 'server/agent/example.ts', content: 'export const x = 1;\n' }],
    message: 'repo-work: example change',
  });

  // create_pull_request: verified pinned-server shape (pulls.js:69-78).
  // Part A: repo-work PRs open as DRAFTS by default (draft: true) — a
  // repo-work PR is never ready for review until the owner looks at it.
  const pr = mock.calls[4].args as Record<string, unknown>;
  assert.deepStrictEqual(pr, {
    owner: 'faridahmed6682-bussiness',
    repo: 'website-builder-agent',
    title: 'repo-work: example change',
    body: 'Test PR body.',
    head: BRANCH,
    base: 'main',
    draft: true,
  });

  // create_branch from the default branch (push_files cannot create one).
  const branchCall = mock.calls[1].args as Record<string, unknown>;
  assert.strictEqual(branchCall.branch, BRANCH);
  assert.strictEqual(branchCall.from_branch, 'main');

  // Every call carried the verified turn identity — no anonymous call.
  for (const call of mock.calls) {
    const ctx = call.ctx as { googleSub?: unknown; pairingId?: unknown };
    assert.strictEqual(ctx.googleSub, TEST_UID);
    assert.strictEqual(ctx.pairingId, TEST_PAIRING_ID);
  }
});

await check('publish: explicit draft:false opens a ready PR (override honored)', async () => {
  const mock = mockMcp(happyScript());
  const result = await publishRepoWorkChange(
    { ...baseOpts(), draft: false },
    depsWithMock(mock.executeMcpTool),
  );
  assert.deepStrictEqual(result, { branch: BRANCH, defaultBranch: 'main', prNumber: 42, prUrl: PR_URL });
  const pr = mock.calls[4].args as Record<string, unknown>;
  assert.strictEqual(pr.draft, false);
});

await check('publish: default branch read via MCP wins over stale opts.baseBranch', async () => {
  const script = happyScript();
  const mock = mockMcp(script);
  const opts = baseOpts();
  opts.baseBranch = 'develop'; // stale caller value; MCP says main
  const result = await publishRepoWorkChange(opts, depsWithMock(mock.executeMcpTool));
  assert.strictEqual(result.prNumber, 42);
  const pr = mock.calls[4].args as Record<string, unknown>;
  assert.strictEqual(pr.base, 'main', 'PR base is the MCP-read default branch');
});

await check('publish: failed default-branch read falls back to a CAPTURED baseBranch (M2)', async () => {
  const script = happyScript();
  script.mcp_github_search_repositories = [errorResult('search unavailable')];
  const mock = mockMcp(script);
  // M2: only a base captured from the clone may stand when search
  // fails — an uncaptured 'main' guess now refuses (pass2 suite).
  const opts = { ...baseOpts(), baseBranchKnown: true };
  const result = await publishRepoWorkChange(opts, depsWithMock(mock.executeMcpTool));
  assert.strictEqual(result.prNumber, 42);
  const pr = mock.calls.find((c) => c.name === 'mcp_github_create_pull_request')?.args as Record<string, unknown>;
  assert.strictEqual(pr.base, 'main');
});

await check('publish: resolved default branch containing % refused before any write (M-A)', async () => {
  const script = happyScript();
  script.mcp_github_search_repositories = [
    jsonResult({ items: [{ full_name: REPO, default_branch: 'ma%69n' }] }),
  ];
  const mock = mockMcp(script);
  await assert.rejects(
    publishRepoWorkChange(baseOpts(), depsWithMock(mock.executeMcpTool)),
    /not a valid git branch name/,
  );
  assert.strictEqual(mock.calls.length, 1, 'only the default-branch read ran — no branch create, no push, no PR');
  assert.strictEqual(mock.calls[0].name, 'mcp_github_search_repositories');
});

await check('publish: issueNumber does NOT append a second link (L1: Fixes #N only)', async () => {
  const mock = mockMcp(happyScript());
  const opts = baseOpts();
  opts.issueNumber = 7;
  await publishRepoWorkChange(opts, depsWithMock(mock.executeMcpTool));
  const pr = mock.calls[4].args as Record<string, unknown>;
  assert.strictEqual(pr.body, 'Test PR body.');
});

// --- publishRepoWorkChange: idempotency ---------------------------------

await check('publish: branch already exists continues to push + PR (branch is ours)', async () => {
  const script = happyScript();
  script.mcp_github_create_branch = [errorResult('Validation Failed: Reference already exists')];
  const mock = mockMcp(script);
  // H2 provenance: this session's checkpoint carries the publish
  // marker from a previous attempt of THIS run, so the pre-existing
  // branch is this run's own. (Repo+branch alone — written before
  // publish on every run — proved nothing; see pass2 suite.)
  const provenanceState: RepoWorkState = {
    sessionId: PROVENANCE_SESSION,
    pairingId: TEST_PAIRING_ID,
    repo: REPO,
    task: 'example change',
    branch: BRANCH,
    baseBranch: BASE,
    phase: 'tested',
    filesChanged: ['server/agent/example.ts'],
    testSummary: '',
    publishAttemptedAt: Date.now() - 1000,
  };
  await saveRepoWorkCheckpoint(provenanceState);
  const opts = baseOpts();
  opts.sessionId = PROVENANCE_SESSION;
  const result = await publishRepoWorkChange(opts, depsWithMock(mock.executeMcpTool));
  assert.deepStrictEqual(result, { branch: BRANCH, defaultBranch: 'main', prNumber: 42, prUrl: PR_URL });
  assert.ok(mock.calls.some((c) => c.name === 'mcp_github_push_files'), 'push still ran');
});

await check('publish: branch already exists with NO checkpoint refuses (not ours)', async () => {
  const script = happyScript();
  script.mcp_github_create_branch = [errorResult('Validation Failed: Reference already exists')];
  const mock = mockMcp(script);
  const opts = baseOpts();
  opts.sessionId = 'sess_no_such_checkpoint';
  await assert.rejects(
    () => publishRepoWorkChange(opts, depsWithMock(mock.executeMcpTool)),
    /already exists.*did not create it/i,
  );
  assert.strictEqual(
    mock.calls.filter((c) => c.name === 'mcp_github_push_files').length,
    0,
    'no push to a foreign branch',
  );
});

await check('publish: branch already exists with a checkpoint for ANOTHER branch refuses', async () => {
  const script = happyScript();
  script.mcp_github_create_branch = [errorResult('Validation Failed: Reference already exists')];
  const mock = mockMcp(script);
  await saveRepoWorkCheckpoint({
    sessionId: 'sess_other_branch',
    pairingId: TEST_PAIRING_ID,
    repo: REPO,
    task: 'some other change',
    branch: 'repo-work/other-change',
    baseBranch: BASE,
    phase: 'tested',
    filesChanged: ['server/agent/example.ts'],
    testSummary: '',
  });
  const opts = baseOpts();
  opts.sessionId = 'sess_other_branch';
  await assert.rejects(
    () => publishRepoWorkChange(opts, depsWithMock(mock.executeMcpTool)),
    /already exists.*did not create it/i,
  );
  assert.strictEqual(
    mock.calls.filter((c) => c.name === 'mcp_github_push_files').length,
    0,
    'no push to a foreign branch',
  );
});

await check('publish: existing open PR returned, no second create call', async () => {
  const script = happyScript();
  script.mcp_github_list_pull_requests = [
    jsonResult([{ number: 9, html_url: 'https://github.com/x/y/pull/9', head: { ref: BRANCH }, state: 'open' }]),
  ];
  const mock = mockMcp(script);
  const result = await publishRepoWorkChange(baseOpts(), depsWithMock(mock.executeMcpTool));
  assert.deepStrictEqual(result, {
    branch: BRANCH,
    defaultBranch: 'main',
    prNumber: 9,
    prUrl: 'https://github.com/x/y/pull/9',
  });
  assert.strictEqual(
    mock.calls.filter((c) => c.name === 'mcp_github_create_pull_request').length,
    0,
    'create_pull_request must not run when the PR already exists',
  );
});

await check('publish: duplicate 422 from create re-lists and returns the existing PR', async () => {
  const script = happyScript();
  script.mcp_github_list_pull_requests = [
    jsonResult([]),
    jsonResult([{ number: 11, html_url: 'https://github.com/x/y/pull/11', head: { ref: BRANCH }, state: 'open' }]),
  ];
  script.mcp_github_create_pull_request = [
    errorResult('Validation Failed: A pull request already exists for faridahmed6682-bussiness:repo-work/test-change.'),
  ];
  const mock = mockMcp(script);
  const result = await publishRepoWorkChange(baseOpts(), depsWithMock(mock.executeMcpTool));
  assert.deepStrictEqual(result, {
    branch: BRANCH,
    defaultBranch: 'main',
    prNumber: 11,
    prUrl: 'https://github.com/x/y/pull/11',
  });
  assert.strictEqual(
    mock.calls.filter((c) => c.name === 'mcp_github_create_pull_request').length,
    1,
    'exactly one create attempt',
  );
});

// --- publishRepoWorkChange: loud failures, no fallback -------------------

await check('publish: MCP-unavailable throws loudly and the mock is the only call path', async () => {
  const mock = mockMcp({
    mcp_github_search_repositories: [
      jsonResult({ items: [{ full_name: REPO, default_branch: 'main' }] }),
    ],
    mcp_github_create_branch: [errorResult('MCP server "github" is unavailable.')],
  });
  await assert.rejects(
    () => publishRepoWorkChange(baseOpts(), depsWithMock(mock.executeMcpTool)),
    /MCP GitHub branch creation refused.*unavailable.*no other write path/i,
  );
  // The mock is the only thing that was ever called, and only MCP tool
  // names: no git CLI, no direct API call, no other write exists.
  assert.ok(mock.calls.length >= 1);
  assert.ok(mock.calls.every((c) => c.name.startsWith('mcp_github_')));
  assert.strictEqual(mock.calls.filter((c) => c.name === 'mcp_github_push_files').length, 0);
  assert.strictEqual(mock.calls.filter((c) => c.name === 'mcp_github_create_pull_request').length, 0);
});

await check('publish: push failure throws loudly, no PR attempted', async () => {
  const script = happyScript();
  script.mcp_github_push_files = [errorResult('MCP server "github" is unavailable.')];
  const mock = mockMcp(script);
  await assert.rejects(
    () => publishRepoWorkChange(baseOpts(), depsWithMock(mock.executeMcpTool)),
    /file push refused.*unavailable/i,
  );
  assert.strictEqual(mock.calls.filter((c) => c.name === 'mcp_github_create_pull_request').length, 0);
});

await check('publish: empty allow-list throws before ANY MCP call', async () => {
  const mock = mockMcp(happyScript());
  await assert.rejects(
    () => publishRepoWorkChange(baseOpts(), depsWithMock(mock.executeMcpTool, [])),
    /allow-list is empty/,
  );
  assert.strictEqual(mock.calls.length, 0, 'guard runs before any MCP call');
});

await check('publish: protected branch throws before ANY MCP call', async () => {
  const mock = mockMcp(happyScript());
  const opts = baseOpts();
  opts.branch = 'Main';
  await assert.rejects(
    () => publishRepoWorkChange(opts, depsWithMock(mock.executeMcpTool)),
    /protected branch/,
  );
  assert.strictEqual(mock.calls.length, 0);
});

await check('publish: branch === opts.baseBranch throws before ANY MCP call', async () => {
  const mock = mockMcp(happyScript());
  const opts = baseOpts();
  opts.branch = 'develop';
  opts.baseBranch = 'develop'; // non-protected base, so the base-branch rule is the one that fires
  await assert.rejects(
    () => publishRepoWorkChange(opts, depsWithMock(mock.executeMcpTool)),
    /is the base branch/,
  );
  assert.strictEqual(mock.calls.length, 0);
});

await check('publish: empty files / empty commit message refused before ANY MCP call', async () => {
  const mock = mockMcp(happyScript());
  const noFiles = baseOpts();
  noFiles.files = [];
  await assert.rejects(() => publishRepoWorkChange(noFiles, depsWithMock(mock.executeMcpTool)), /non-empty list/);
  const noMsg = baseOpts();
  noMsg.commitMessage = '  ';
  await assert.rejects(() => publishRepoWorkChange(noMsg, depsWithMock(mock.executeMcpTool)), /commitMessage/);
  assert.strictEqual(mock.calls.length, 0);
});

await check('publish: unsafe push file paths refused before ANY MCP call', async () => {
  const mock = mockMcp(happyScript());
  for (const badPath of [
    '../escape.ts',
    'src/../../escape.ts',
    '/abs/path.ts',
    'C:\\windows\\evil.ts',
    'a//b.ts',
    '.github/workflows/ci.yml',
    '.github/workflows/x.yml',
    '.github/WORKFLOWS/ci.yml',
  ]) {
    const opts = baseOpts();
    opts.files = [{ path: badPath, content: 'x' }];
    await assert.rejects(
      () => publishRepoWorkChange(opts, depsWithMock(mock.executeMcpTool)),
      /unsafe push file path/,
      badPath,
    );
  }
  assert.strictEqual(mock.calls.length, 0);
});

await check('publish: PR creation returning no number/URL refuses to report success', async () => {
  const script = happyScript();
  script.mcp_github_create_pull_request = [jsonResult({ number: 'not-a-number' })];
  const mock = mockMcp(script);
  await assert.rejects(
    () => publishRepoWorkChange(baseOpts(), depsWithMock(mock.executeMcpTool)),
    /no pull-request number\/URL/,
  );
});

// --- report ---------------------------------------------------------------

if (failures.length > 0) {
  console.error(`FAIL test-repo-work-publish: ${failures.length}/${checks} checks failed`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`PASS test-repo-work-publish: ${checks}/${checks} checks passed`);
