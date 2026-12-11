// Repo-work PR creation path (R3).
//
// Run: npx tsx server/agent/__tests__/test-repo-work-pr.ts
// Exit 0 on pass, non-zero on failure.
//
// Covers publishRepoWorkChange with the MCP executor mocked (injected
// through the deps seam — the same pattern as McpToolsDeps in
// server/mcp/tools.ts): success is push-then-PR and returns the PR
// number/URL; a duplicate PR returns the EXISTING url without a
// second create call; an unavailable MCP throws loudly. The gate
// (allow-list / protected branch / repo-work/*-only) is also pinned
// here as "refused before any MCP call".
//
// No live GitHub, no MCP server: the fake executor records every
// call and returns canned MCP-shaped results. The allow-list is
// driven through the GITHUB_MCP_ALLOWED_REPOS env var.
//
// NOTE: runs against the REAL R2 module (server/agent/
// repoWorkPublish.ts) after integration. The MCP tool names + arg
// shapes (mcp_github_create_branch / push_files /
// create_pull_request / list_pull_requests, owner+repo args, PR
// result as JSON { number, html_url }) follow the upstream
// server-github tool surface — see R3 report. The real flow also
// calls mcp_github_search_repositories FIRST (default-branch lookup)
// and mcp_github_list_pull_requests BEFORE creating (duplicate
// pre-check); the expectations below pin that full sequence.
import assert from 'node:assert';
import {
  publishRepoWorkChange,
  type RepoWorkPublishOpts,
  type RepoWorkPublishDeps,
} from '../repoWorkPublish.ts';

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

const ORIGINAL_ALLOW_LIST = process.env.GITHUB_MCP_ALLOWED_REPOS;

function setAllowList(value: string | undefined): void {
  if (value === undefined) delete process.env.GITHUB_MCP_ALLOWED_REPOS;
  else process.env.GITHUB_MCP_ALLOWED_REPOS = value;
}

type McpCall = { name: string; args: Record<string, unknown> };

/** Fake MCP executor: records calls in order, answers per tool from
 * the canned map, throws where told to. */
class FakeMcp {
  calls: McpCall[] = [];
  /** tool name -> canned result ({ content } / { error }) or Error to throw.
   * An array is a queue: one entry per call, in order (R2's real flow
   * calls list_pull_requests twice — pre-check, then re-list after a
   * duplicate 422 — so the duplicate-PR case needs two answers). */
  respond: Map<string, Record<string, unknown> | Error | Array<Record<string, unknown> | Error>> = new Map();

  executor: NonNullable<RepoWorkPublishDeps['executeMcpTool']> = async (name, args) => {
    this.calls.push({ name, args: args as Record<string, unknown> });
    let canned = this.respond.get(name);
    if (Array.isArray(canned)) canned = canned.shift();
    if (canned instanceof Error) throw canned;
    if (canned) return canned;
    // M2: an uncaptured base must resolve via search — the default
    // fake answers the lookup with default_branch main.
    if (name === 'mcp_github_search_repositories') {
      return { content: JSON.stringify({ items: [{ full_name: 'owner/repo', default_branch: 'main' }] }) };
    }
    return { content: 'ok' };
  };

  count(name: string): number {
    return this.calls.filter((c) => c.name === name).length;
  }

  names(): string[] {
    return this.calls.map((c) => c.name);
  }
}

const PR_URL = 'https://github.com/owner/repo/pull/42';

function publishDeps(fake: FakeMcp): RepoWorkPublishDeps {
  return { executeMcpTool: fake.executor, resolveUid: async () => 'test-uid' };
}

function publishOpts(overrides: Partial<RepoWorkPublishOpts> = {}): RepoWorkPublishOpts {
  return {
    repo: 'owner/repo',
    branch: 'repo-work/issue-123-fix-login-bug',
    baseBranch: 'main',
    files: [
      { path: 'src/login.ts', content: 'export const x = 1;\n' },
      { path: 'src/login.test.ts', content: '// test\n' },
    ],
    commitMessage: 'fix login bug (#123)',
    prTitle: 'Fix the login bug',
    prBody: '## Repo-work: fix the login bug\n\nFixes #123',
    issueNumber: 123,
    pairingId: 'aa'.repeat(16),
    ...overrides,
  };
}

try {
  await check('pr: success pushes then opens a PR, returns prNumber/prUrl', async () => {
    setAllowList('owner/repo');
    const fake = new FakeMcp();
    fake.respond.set(
      'mcp_github_create_pull_request',
      { content: JSON.stringify({ number: 42, html_url: PR_URL }) },
    );
    const res = await publishRepoWorkChange(publishOpts(), publishDeps(fake));
    // Real R2 sequence: default-branch lookup, create the branch,
    // push the files, duplicate-PR pre-check, create the PR.
    assert.deepStrictEqual(fake.names(), [
      'mcp_github_search_repositories',
      'mcp_github_create_branch',
      'mcp_github_push_files',
      'mcp_github_list_pull_requests',
      'mcp_github_create_pull_request',
    ]);
    assert.strictEqual(res.branch, 'repo-work/issue-123-fix-login-bug');
    assert.strictEqual(res.prNumber, 42);
    assert.strictEqual(res.prUrl, PR_URL);
  });

  await check('pr: resolved default branch is returned and used when it is not main (L-s09)', async () => {
    setAllowList('owner/repo');
    const fake = new FakeMcp();
    fake.respond.set(
      'mcp_github_search_repositories',
      { content: JSON.stringify({ items: [{ full_name: 'owner/repo', default_branch: 'master' }] }) },
    );
    fake.respond.set(
      'mcp_github_create_pull_request',
      { content: JSON.stringify({ number: 42, html_url: PR_URL }) },
    );
    const res = await publishRepoWorkChange(publishOpts(), publishDeps(fake));
    assert.strictEqual(res.defaultBranch, 'master');
    assert.strictEqual(res.prNumber, 42);
    // The branch is created from the REAL default, and the PR opens
    // against it — not against the caller's 'main' guess.
    const branchCall = fake.calls[1];
    assert.strictEqual(branchCall.args.from_branch, 'master');
    const prCall = fake.calls[4];
    assert.strictEqual(prCall.args.base, 'master');
  });

  await check('pr: success passes branch/files/message/title/body through to MCP', async () => {
    setAllowList('owner/repo');
    const fake = new FakeMcp();
    fake.respond.set(
      'mcp_github_create_pull_request',
      { content: JSON.stringify({ number: 42, html_url: PR_URL }) },
    );
    await publishRepoWorkChange(publishOpts(), publishDeps(fake));
    // calls: [0] default-branch lookup, [1] create_branch,
    // [2] push_files, [3] duplicate pre-check, [4] create_pull_request.
    const searchCall = fake.calls[0];
    assert.strictEqual(searchCall.args.query, 'repo:owner/repo');
    const branchCall = fake.calls[1];
    assert.strictEqual(branchCall.args.owner, 'owner');
    assert.strictEqual(branchCall.args.repo, 'repo');
    assert.strictEqual(branchCall.args.branch, 'repo-work/issue-123-fix-login-bug');
    assert.strictEqual(branchCall.args.from_branch, 'main');
    const pushCall = fake.calls[2];
    assert.strictEqual(pushCall.args.branch, 'repo-work/issue-123-fix-login-bug');
    assert.strictEqual(pushCall.args.message, 'fix login bug (#123)');
    assert.deepStrictEqual(pushCall.args.files, [
      { path: 'src/login.ts', content: 'export const x = 1;\n' },
      { path: 'src/login.test.ts', content: '// test\n' },
    ]);
    const prCall = fake.calls[4];
    assert.strictEqual(prCall.args.title, 'Fix the login bug');
    assert.strictEqual(prCall.args.head, 'repo-work/issue-123-fix-login-bug');
    assert.strictEqual(prCall.args.base, 'main');
    assert.ok(String(prCall.args.body).includes('Fixes #123'), String(prCall.args.body));
    // Part A: repo-work PRs open as DRAFTS by default.
    assert.strictEqual(prCall.args.draft, true);
  });

  await check('pr: duplicate PR returns the existing URL without a second create call', async () => {
    setAllowList('owner/repo');
    const fake = new FakeMcp();
    fake.respond.set('mcp_github_create_pull_request', {
      error: 'Validation Failed: A pull request already exists for owner:repo-work/issue-123-fix-login-bug.',
    });
    // Queued: the pre-check list finds nothing, the re-list after the
    // duplicate 422 finds the existing PR.
    fake.respond.set('mcp_github_list_pull_requests', [
      { content: '[]' },
      {
        content: JSON.stringify([
          { number: 9, html_url: 'https://github.com/owner/repo/pull/9', head: { ref: 'repo-work/issue-123-fix-login-bug' } },
        ]),
      },
    ]);
    const res = await publishRepoWorkChange(publishOpts(), publishDeps(fake));
    assert.strictEqual(fake.count('mcp_github_create_pull_request'), 1, 'must not create a second PR');
    assert.strictEqual(fake.count('mcp_github_list_pull_requests'), 2, 'pre-check list + re-list after the duplicate 422');
    assert.strictEqual(res.branch, 'repo-work/issue-123-fix-login-bug');
    assert.strictEqual(res.prNumber, 9);
    assert.strictEqual(res.prUrl, 'https://github.com/owner/repo/pull/9');
  });

  await check('pr: duplicate PR reported but none found throws (no silent success)', async () => {
    setAllowList('owner/repo');
    const fake = new FakeMcp();
    fake.respond.set('mcp_github_create_pull_request', {
      error: 'Validation Failed: A pull request already exists.',
    });
    fake.respond.set('mcp_github_list_pull_requests', { content: '[]' });
    let threw = '';
    try {
      await publishRepoWorkChange(publishOpts(), publishDeps(fake));
    } catch (err) {
      threw = err instanceof Error ? err.message : String(err);
    }
    assert.ok(threw.includes('did not find it'), `must fail loudly, got: ${threw}`);
    assert.strictEqual(fake.count('mcp_github_create_pull_request'), 1);
  });

  await check('pr: MCP executor throwing (server down) throws loudly', async () => {
    setAllowList('owner/repo');
    const fake = new FakeMcp();
    fake.respond.set('mcp_github_create_branch', new Error('MCP server "github" is unavailable'));
    let threw = '';
    try {
      await publishRepoWorkChange(publishOpts(), publishDeps(fake));
    } catch (err) {
      threw = err instanceof Error ? err.message : String(err);
    }
    assert.ok(threw.includes('MCP'), `failure must name MCP, got: ${threw}`);
    assert.ok(threw.includes('unavailable'), `failure must say unavailable, got: ${threw}`);
  });

  await check('pr: MCP returning { error } (server down) throws loudly', async () => {
    setAllowList('owner/repo');
    const fake = new FakeMcp();
    fake.respond.set('mcp_github_create_branch', { error: 'MCP server "github" is unavailable.' });
    let threw = '';
    try {
      await publishRepoWorkChange(publishOpts(), publishDeps(fake));
    } catch (err) {
      threw = err instanceof Error ? err.message : String(err);
    }
    assert.ok(threw.includes('MCP'), `failure must name MCP, got: ${threw}`);
    assert.strictEqual(fake.count('mcp_github_push_files'), 0, 'no push after a failed branch create');
    assert.strictEqual(fake.count('mcp_github_create_pull_request'), 0, 'no PR after a failed branch create');
  });

  await check('pr: refused repo makes zero MCP calls', async () => {
    setAllowList('owner/other-repo');
    const fake = new FakeMcp();
    let threw = '';
    try {
      await publishRepoWorkChange(publishOpts(), publishDeps(fake));
    } catch (err) {
      threw = err instanceof Error ? err.message : String(err);
    }
    assert.ok(threw.includes('not in the GitHub allow-list'), threw);
    assert.strictEqual(fake.calls.length, 0, 'gate must refuse before any MCP call');
  });

  await check('pr: protected branch makes zero MCP calls', async () => {
    setAllowList('owner/repo');
    const fake = new FakeMcp();
    let threw = '';
    try {
      await publishRepoWorkChange(publishOpts({ branch: 'main' }), publishDeps(fake));
    } catch (err) {
      threw = err instanceof Error ? err.message : String(err);
    }
    assert.ok(threw.includes('protected branch'), threw);
    assert.strictEqual(fake.calls.length, 0, 'gate must refuse before any MCP call');
  });

  await check('pr: non-repo-work branch makes zero MCP calls', async () => {
    setAllowList('owner/repo');
    const fake = new FakeMcp();
    let threw = '';
    try {
      await publishRepoWorkChange(publishOpts({ branch: 'feature/fix-login' }), publishDeps(fake));
    } catch (err) {
      threw = err instanceof Error ? err.message : String(err);
    }
    assert.ok(threw.includes('repo-work/*'), threw);
    assert.strictEqual(fake.calls.length, 0, 'gate must refuse before any MCP call');
  });

  await check('pr: empty allow-list makes zero MCP calls', async () => {
    setAllowList(undefined);
    const fake = new FakeMcp();
    let threw = '';
    try {
      await publishRepoWorkChange(publishOpts(), publishDeps(fake));
    } catch (err) {
      threw = err instanceof Error ? err.message : String(err);
    }
    assert.ok(threw.includes('allow-list is empty'), threw);
    assert.strictEqual(fake.calls.length, 0);
  });
} finally {
  if (ORIGINAL_ALLOW_LIST === undefined) delete process.env.GITHUB_MCP_ALLOWED_REPOS;
  else process.env.GITHUB_MCP_ALLOWED_REPOS = ORIGINAL_ALLOW_LIST;
}

if (failures.length > 0) {
  console.error(`repo-work-pr: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`repo-work-pr: all ${String(checks)} checks passed`);
