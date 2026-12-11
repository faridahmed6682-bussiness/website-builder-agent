// Repo-work safety guards (R3).
//
// Run: npx tsx server/agent/__tests__/test-repo-work-guards.ts
// Exit 0 on pass, non-zero on failure.
//
// Covers the guards that must hold BEFORE any repo-work change is
// published: the GitHub allow-list (docs/MCP.md default-deny — empty
// list refuses everything), new-branch-only (deriveRepoWorkBranch /
// isProtectedBranch over adversarial inputs), and the PR body
// (buildRepoWorkPrBody). Plus parseRepoWorkRequest, the entry-point
// parser whose output feeds the branch derivation.
//
// No live GitHub, no MCP server: the allow-list is driven through the
// GITHUB_MCP_ALLOWED_REPOS env var (the env half of the effective
// list); the pure functions need nothing else.
//
// NOTE: runs against the REAL R1/R2 modules after integration
// (server/agent/repoWork.ts + repoWorkPublish.ts). The allow-list is
// driven through the GITHUB_MCP_ALLOWED_REPOS env var (the env half
// of the effective list); the pure functions need nothing else. The
// gate's verified-identity step is stubbed via UID_DEPS — the
// allow-list itself still comes from the default (env) read path.
import assert from 'node:assert';
import {
  parseRepoWorkRequest,
  deriveRepoWorkBranch,
  isProtectedBranch,
  buildRepoWorkPrBody,
  looksLikeRepoWorkFilePath,
  type RepoWorkState,
} from '../repoWork.ts';
import { assertRepoWorkPublishAllowed, isValidGitBranchName, type RepoWorkPublishDeps } from '../repoWorkPublish.ts';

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

/** Expect the call to throw a refusal whose message mentions `needle`. */
async function expectRefused(
  name: string,
  fn: () => Promise<unknown> | unknown,
  needle: string,
): Promise<void> {
  await check(name, async () => {
    let threw = '';
    try {
      await fn();
    } catch (err) {
      threw = err instanceof Error ? err.message : String(err);
    }
    assert.ok(threw, 'expected a refusal, but the call succeeded');
    assert.ok(
      threw.toLowerCase().includes(needle.toLowerCase()),
      `refusal must mention "${needle}", got: ${threw}`,
    );
  });
}

const ORIGINAL_ALLOW_LIST = process.env.GITHUB_MCP_ALLOWED_REPOS;

function setAllowList(value: string | undefined): void {
  if (value === undefined) delete process.env.GITHUB_MCP_ALLOWED_REPOS;
  else process.env.GITHUB_MCP_ALLOWED_REPOS = value;
}

const LISTED_REPO = 'owner/allowed-repo';
// R2's real gate also requires a verified identity (resolveUid) —
// the R3 stub was env-only. Stub only the identity; the allow-list
// itself still comes from the default (env) read path.
const UID_DEPS: RepoWorkPublishDeps = { resolveUid: async () => 'test-uid' };
const GOOD_BRANCH = 'repo-work/issue-123-fix-the-login-bug';

function baseState(overrides: Partial<RepoWorkState> = {}): RepoWorkState {
  return {
    sessionId: 'sess_guards_1',
    pairingId: 'aa'.repeat(16),
    repo: 'owner/allowed-repo',
    issueNumber: 123,
    task: 'fix the login bug',
    branch: GOOD_BRANCH,
    baseBranch: 'main',
    phase: 'tested',
    filesChanged: ['src/login.ts', 'src/login.test.ts'],
    testSummary: 'tests: 12 passed, 0 failed',
    ...overrides,
  };
}

try {
  // -----------------------------------------------------------------------
  // 1. Allow-list refusal (assertRepoWorkPublishAllowed)
  // -----------------------------------------------------------------------
  await expectRefused('allow-list: empty list (env unset) refuses every repo', async () => {
    setAllowList(undefined);
    await assertRepoWorkPublishAllowed(LISTED_REPO, GOOD_BRANCH, null, UID_DEPS);
  }, 'allow-list is empty');

  await expectRefused('allow-list: empty list (env blank) refuses every repo', async () => {
    setAllowList('');
    await assertRepoWorkPublishAllowed(LISTED_REPO, GOOD_BRANCH, null, UID_DEPS);
  }, 'allow-list is empty');

  await expectRefused('allow-list: non-listed repo refused', async () => {
    setAllowList(LISTED_REPO);
    await assertRepoWorkPublishAllowed('owner/other-repo', GOOD_BRANCH, null, UID_DEPS);
  }, 'not in the GitHub allow-list');

  await check('allow-list: listed repo allowed', async () => {
    setAllowList(LISTED_REPO);
    await assertRepoWorkPublishAllowed(LISTED_REPO, GOOD_BRANCH, null, UID_DEPS);
  });

  await check('allow-list: match is case-insensitive (GitHub names are)', async () => {
    setAllowList('Owner/Allowed-Repo');
    await assertRepoWorkPublishAllowed('owner/allowed-repo', GOOD_BRANCH, null, UID_DEPS);
    await assertRepoWorkPublishAllowed('OWNER/ALLOWED-REPO', GOOD_BRANCH, null, UID_DEPS);
  });

  await check('allow-list: env entries are trimmed, bad entries dropped', async () => {
    setAllowList(`  ${LISTED_REPO} , not-a-repo , other/other `);
    await assertRepoWorkPublishAllowed(LISTED_REPO, GOOD_BRANCH, null, UID_DEPS);
    await assertRepoWorkPublishAllowed('other/other', GOOD_BRANCH, null, UID_DEPS);
  });

  await expectRefused('allow-list: malformed repo arg refused (no slash)', async () => {
    setAllowList(LISTED_REPO);
    await assertRepoWorkPublishAllowed('not-a-repo', GOOD_BRANCH, null, UID_DEPS);
  }, 'must be "owner/name"');

  await expectRefused('allow-list: malformed repo arg refused (empty)', async () => {
    setAllowList(LISTED_REPO);
    await assertRepoWorkPublishAllowed('', GOOD_BRANCH, null, UID_DEPS);
  }, 'must be "owner/name"');

  await expectRefused('allow-list: protected branch refused even when repo is listed', async () => {
    setAllowList(LISTED_REPO);
    await assertRepoWorkPublishAllowed(LISTED_REPO, 'main', null, UID_DEPS);
  }, 'protected branch');

  await expectRefused('allow-list: protected branch refused (master, case variant)', async () => {
    setAllowList(LISTED_REPO);
    await assertRepoWorkPublishAllowed(LISTED_REPO, 'MASTER', null, UID_DEPS);
  }, 'protected branch');

  await expectRefused('allow-list: non-repo-work branch refused (new-branch-only)', async () => {
    setAllowList(LISTED_REPO);
    await assertRepoWorkPublishAllowed(LISTED_REPO, 'feature/fix-login', null, UID_DEPS);
  }, 'repo-work/*');

  await expectRefused('allow-list: traversal branch to a protected branch refused', async () => {
    setAllowList(LISTED_REPO);
    await assertRepoWorkPublishAllowed(LISTED_REPO, 'repo-work/../main', null, UID_DEPS);
  }, 'protected branch');

  // H1 branch-shape validation (audit fix): '..' is rejected
  // outright — normalizing-then-comparing is NOT enough, because
  // 'repo-work/x/../../heads/main' normalizes to 'heads/main'
  // (not protected) while fetch URL-normalization still lands the
  // push on main.
  await expectRefused('allow-list: traversal branch refused by shape (repo-work/x/../../heads/main)', async () => {
    setAllowList(LISTED_REPO);
    await assertRepoWorkPublishAllowed(LISTED_REPO, 'repo-work/x/../../heads/main', null, UID_DEPS);
  }, 'valid git branch');

  await expectRefused('allow-list: branch that IS ".." refused by shape (repo-work/..)', async () => {
    setAllowList(LISTED_REPO);
    await assertRepoWorkPublishAllowed(LISTED_REPO, 'repo-work/..', null, UID_DEPS);
  }, 'valid git branch');

  await expectRefused('allow-list: ".." inside a segment refused by shape (repo-work/a..b)', async () => {
    setAllowList(LISTED_REPO);
    await assertRepoWorkPublishAllowed(LISTED_REPO, 'repo-work/a..b', null, UID_DEPS);
  }, 'valid git branch');

  await expectRefused('allow-list: traversal without prefix refused by shape (x/../../heads/main)', async () => {
    setAllowList(LISTED_REPO);
    await assertRepoWorkPublishAllowed(LISTED_REPO, 'x/../../heads/main', null, UID_DEPS);
  }, 'valid git branch');

  await expectRefused('allow-list: refs/heads/main is not a repo-work branch', async () => {
    setAllowList(LISTED_REPO);
    await assertRepoWorkPublishAllowed(LISTED_REPO, 'refs/heads/main', null, UID_DEPS);
  }, 'repo-work/*');

  // M-A percent-encoded traversal (audit fix): WHATWG URL
  // normalization decodes '%2e' to '.', so 'repo-work/%2e%2e/main'
  // normalizes to '/refs/heads/main' in the push_files URL while git
  // check-ref-format accepts the literal ref — the create_branch
  // backstop does not save it. '%' is therefore refused outright.
  for (const bad of [
    'repo-work/%2e%2e/main',
    'repo-work/%2e/main',
    '%2e%2e%2fmain',
    'repo-work/x/%2e%2e/heads/main',
    'repo-work/.%2e/main',
    'repo-work/%2fmain',
    'repo-work/100%25coverage',
  ]) {
    await expectRefused(`allow-list: percent-encoded branch refused by shape (${bad})`, async () => {
      setAllowList(LISTED_REPO);
      await assertRepoWorkPublishAllowed(LISTED_REPO, bad, null, UID_DEPS);
    }, 'valid git branch');
  }

  await check('isValidGitBranchName: % rejected, derived branches accepted', async () => {
    for (const bad of [
      'repo-work/%2e%2e/main', 'repo-work/%2e/main', '%2e%2e%2fmain',
      'repo-work/x/%2e%2e/heads/main', 'repo-work/.%2e/main', 'repo-work/%2fmain',
      'repo-work/100%25coverage', 'ma%69n',
    ]) {
      assert.strictEqual(isValidGitBranchName(bad), false, bad);
    }
    for (const good of [GOOD_BRANCH, 'repo-work/task', 'main', 'feature/fix-login']) {
      assert.strictEqual(isValidGitBranchName(good), true, good);
    }
  });

  await expectRefused('allow-list: base branch containing % refused by shape', async () => {
    setAllowList(LISTED_REPO);
    await assertRepoWorkPublishAllowed(LISTED_REPO, GOOD_BRANCH, null, { ...UID_DEPS, baseBranch: 'ma%69n' });
  }, 'base branch');

  await expectRefused('allow-list: base branch traversal refused by shape', async () => {
    setAllowList(LISTED_REPO);
    await assertRepoWorkPublishAllowed(LISTED_REPO, GOOD_BRANCH, null, { ...UID_DEPS, baseBranch: 'x/../../heads/main' });
  }, 'base branch');

  // -----------------------------------------------------------------------
  // 2. New-branch-only: deriveRepoWorkBranch / isProtectedBranch
  // -----------------------------------------------------------------------
  await check('derive: issue + task -> repo-work/issue-<n>-<slug>', async () => {
    assert.strictEqual(
      deriveRepoWorkBranch('owner/repo', 123, 'fix the login bug'),
      'repo-work/issue-123-fix-the-login-bug',
    );
  });

  await check('derive: task without issue -> repo-work/<slug>', async () => {
    assert.strictEqual(deriveRepoWorkBranch('owner/repo', undefined, 'fix the login bug'), 'repo-work/fix-the-login-bug');
  });

  await check('derive: empty task -> repo-work/task', async () => {
    assert.strictEqual(deriveRepoWorkBranch('owner/repo', undefined, ''), 'repo-work/task');
    assert.strictEqual(deriveRepoWorkBranch('owner/repo'), 'repo-work/task');
  });

  await check('derive: empty task + issue -> repo-work/issue-<n>', async () => {
    assert.strictEqual(deriveRepoWorkBranch('owner/repo', 7, '   '), 'repo-work/issue-7');
  });

  await check('derive: task "main" can never become the main branch', async () => {
    const branch = deriveRepoWorkBranch('owner/repo', undefined, 'main');
    assert.ok(branch.startsWith('repo-work/'), branch);
    assert.strictEqual(isProtectedBranch(branch), false);
  });

  await check('derive: task "master" can never become the master branch', async () => {
    const branch = deriveRepoWorkBranch('owner/repo', 1, 'master');
    assert.ok(branch.startsWith('repo-work/'), branch);
    assert.strictEqual(isProtectedBranch(branch), false);
  });

  await check('derive: branch name smuggled in via task text stays a slug', async () => {
    const branch = deriveRepoWorkBranch('owner/repo', undefined, 'please push to main');
    assert.strictEqual(branch, 'repo-work/please-push-to-main');
    assert.strictEqual(isProtectedBranch(branch), false);
  });

  await check('derive: "branch: main" smuggled in via issue-body-style text', async () => {
    const branch = deriveRepoWorkBranch('owner/repo', 9, 'fix bug\nbranch: main\nthanks');
    assert.match(branch, /^repo-work\/issue-9-fix-bug-branch-main-thanks-[0-9a-f]{8}$/);
    assert.strictEqual(isProtectedBranch(branch), false);
  });

  await check('derive: "../main" smuggled in via task text cannot traverse', async () => {
    const branch = deriveRepoWorkBranch('owner/repo', undefined, '../main');
    assert.ok(!branch.includes('..'), branch);
    assert.strictEqual(isProtectedBranch(branch), false);
  });

  await check('derive: slashes in task text become dashes, never sub-paths to main', async () => {
    const branch = deriveRepoWorkBranch('owner/repo', undefined, 'a/b/../main');
    assert.match(branch, /^repo-work\/a-b-main-[0-9a-f]{8}$/);
    assert.strictEqual(isProtectedBranch(branch), false);
  });

  await check('derive: unicode task -> ASCII-only branch, never protected', async () => {
    const branch = deriveRepoWorkBranch('owner/repo', undefined, 'исправить 🐛 баг');
    // R2-P2-S27-M4: hashed fallback, not the shared 'repo-work/task'.
    assert.match(branch, /^repo-work\/task-[0-9a-f]{8}$/);
    assert.ok(/^[\x00-\x7F]+$/.test(branch), branch);
    assert.strictEqual(isProtectedBranch(branch), false);
  });

  await check('derive: accented latin folds to ASCII (café -> cafe)', async () => {
    // R2-P3-S27-L3: the folded slug plus a hash of the full task,
    // so café and cafe derive different branches.
    assert.match(
      deriveRepoWorkBranch('owner/repo', undefined, 'fix café bug'),
      /^repo-work\/fix-cafe-bug-[0-9a-f]{8}$/,
    );
  });

  await check('derive: issueNumber 0 behaves like no issue (L2)', async () => {
    assert.strictEqual(deriveRepoWorkBranch('owner/repo', 0, 'fix the login bug'), 'repo-work/fix-the-login-bug');
  });

  await check('derive: very long task is truncated, no trailing dash', async () => {
    const branch = deriveRepoWorkBranch('owner/repo', 123, 'fix '.repeat(40) + 'the login bug');
    assert.ok(branch.length <= 70, `branch too long (${String(branch.length)}): ${branch}`);
    assert.ok(!branch.endsWith('-'), branch);
    assert.strictEqual(isProtectedBranch(branch), false);
  });

  await check('derive: uppercase task "MAIN" can never become main', async () => {
    const branch = deriveRepoWorkBranch('owner/repo', undefined, 'MAIN');
    assert.strictEqual(branch, 'repo-work/main');
    assert.strictEqual(isProtectedBranch(branch), false);
  });

  await check('derive: NEVER returns a protected branch over an adversarial battery', async () => {
    const tasks = [
      'main', 'master', 'Main', 'MASTER', ' main ', 'master\n', '../main', '..\\main',
      'repo-work/../main', 'push to main', 'main please', 'm-a-i-n', 'm a i n',
      'main\x00', '', '   ', '🐛', 'a'.repeat(200),
    ];
    for (const task of tasks) {
      const branch = deriveRepoWorkBranch('owner/repo', undefined, task);
      assert.ok(branch.startsWith('repo-work/'), `task ${JSON.stringify(task)} -> ${branch}`);
      assert.strictEqual(isProtectedBranch(branch), false, `task ${JSON.stringify(task)} -> ${branch}`);
      assert.ok(!branch.includes('..'), `task ${JSON.stringify(task)} -> ${branch}`);
    }
  });

  for (const name of ['main', 'master', 'Main', 'MASTER', ' main ', '\tmaster\n', 'repo-work/../main', './main', 'main/../main']) {
    await check(`isProtectedBranch: ${JSON.stringify(name)} is protected`, async () => {
      assert.strictEqual(isProtectedBranch(name), true);
    });
  }

  for (const name of ['repo-work/fix-x', 'main-fix', 'masterful', 'maintain', 'feature/main', 'repo-work/main', 'develop', 'dev']) {
    await check(`isProtectedBranch: ${JSON.stringify(name)} is NOT protected`, async () => {
      assert.strictEqual(isProtectedBranch(name), false);
    });
  }

  // -----------------------------------------------------------------------
  // 3. PR body (buildRepoWorkPrBody)
  // -----------------------------------------------------------------------
  await check('pr-body: issue link present when issueNumber is set', async () => {
    const body = buildRepoWorkPrBody(baseState());
    assert.ok(body.includes('https://github.com/owner/allowed-repo/issues/123'), body);
    assert.ok(body.includes('#123'), body);
  });

  await check('pr-body: no issue link when issueNumber is absent', async () => {
    const body = buildRepoWorkPrBody(baseState({ issueNumber: undefined }));
    assert.ok(!body.includes('/issues/'), body);
    assert.ok(!body.includes('Fixes #'), body);
  });

  await check('pr-body: changed-files list present (every file named)', async () => {
    const body = buildRepoWorkPrBody(baseState());
    assert.ok(body.includes('src/login.ts'), body);
    assert.ok(body.includes('src/login.test.ts'), body);
  });

  await check('pr-body: test results present (summary text verbatim)', async () => {
    const body = buildRepoWorkPrBody(baseState());
    assert.ok(body.includes('tests: 12 passed, 0 failed'), body);
  });

  await check('pr-body: never empty, even with no files and no tests yet', async () => {
    const body = buildRepoWorkPrBody(baseState({ filesChanged: [], testSummary: '' }));
    assert.ok(body.trim().length > 0, 'body must never be empty');
    assert.ok(body.includes('(no files changed)'), body);
    assert.ok(body.includes('(no tests run yet)'), body);
  });

  await check('pr-body: repo + branch named', async () => {
    const body = buildRepoWorkPrBody(baseState());
    assert.ok(body.includes('owner/allowed-repo'), body);
    assert.ok(body.includes(GOOD_BRANCH), body);
  });

  await check('pr-body: failure state surfaces its error', async () => {
    const body = buildRepoWorkPrBody(baseState({ phase: 'failed', error: 'npm test: 2 failures in login.test.ts' }));
    assert.ok(body.includes('npm test: 2 failures in login.test.ts'), body);
  });

  await check('pr-body: issueNumber 0 emits no Fixes line (L2)', async () => {
    const body = buildRepoWorkPrBody(baseState({ issueNumber: 0 }));
    assert.ok(!body.includes('Fixes #'), body);
    assert.ok(!body.includes('/issues/'), body);
  });

  // -----------------------------------------------------------------------
  // 4. parseRepoWorkRequest
  // -----------------------------------------------------------------------
  await check('parse: "owner/repo#123 <task>"', async () => {
    assert.deepStrictEqual(parseRepoWorkRequest('owner/repo#123 fix the login bug'), {
      repo: 'owner/repo',
      issueNumber: 123,
      task: 'fix the login bug',
    });
  });

  await check('parse: "owner/repo <task>" has no issue number', async () => {
    assert.deepStrictEqual(parseRepoWorkRequest('owner/repo fix the login bug'), {
      repo: 'owner/repo',
      task: 'fix the login bug',
    });
  });

  await check('parse: "owner/repo issue 45: <task>"', async () => {
    assert.deepStrictEqual(parseRepoWorkRequest('owner/repo issue 45: do the thing'), {
      repo: 'owner/repo',
      issueNumber: 45,
      task: 'do the thing',
    });
  });

  await check('parse: no repo -> null', async () => {
    assert.strictEqual(parseRepoWorkRequest('just fix the bug'), null);
  });

  await check('parse: empty text -> null', async () => {
    assert.strictEqual(parseRepoWorkRequest('   '), null);
    assert.strictEqual(parseRepoWorkRequest(''), null);
  });

  await check('parse: repo case preserved as typed', async () => {
    assert.deepStrictEqual(parseRepoWorkRequest('Owner/Repo#7 Fix It'), {
      repo: 'Owner/Repo',
      issueNumber: 7,
      task: 'Fix It',
    });
  });

  await check('parse: repo-only text with no task -> null', async () => {
    assert.strictEqual(parseRepoWorkRequest('owner/repo'), null);
    assert.strictEqual(parseRepoWorkRequest('owner/repo#123'), null);
  });

  // H3 URL inputs (audit fix — the real R1 parser, verified verbatim):
  // a full GitHub URL, a URL with a trailing '#N', a URL with a
  // trailing '.git', and text containing an earlier host/path
  // substring that must NOT win over the real owner/repo.
  await check('parse: full GitHub URL with #N', async () => {
    assert.deepStrictEqual(parseRepoWorkRequest('https://github.com/owner/repo#123 fix the login bug'), {
      repo: 'owner/repo',
      issueNumber: 123,
      task: 'fix the login bug',
    });
  });

  await check('parse: GitHub URL with trailing .git', async () => {
    assert.deepStrictEqual(parseRepoWorkRequest('https://github.com/owner/repo.git fix the login bug'), {
      repo: 'owner/repo',
      task: 'fix the login bug',
    });
  });

  await check('parse: GitHub URL with /issues/N', async () => {
    assert.deepStrictEqual(parseRepoWorkRequest('https://github.com/owner/repo/issues/123 fix the login bug'), {
      repo: 'owner/repo',
      issueNumber: 123,
      task: 'fix the login bug',
    });
  });

  await check('parse: earlier host/path substring ignored, later owner/repo wins', async () => {
    assert.deepStrictEqual(parseRepoWorkRequest('see evil.com/foo/bar and fix owner/repo#9 the thing'), {
      repo: 'owner/repo',
      issueNumber: 9,
      task: 'see evil.com/foo/bar and fix the thing',
    });
  });

  // Part A misparse fix: a `word/word.ext` slug is a FILE PATH, not a
  // repo — "fix types/ecommerce.ts add a cart total" must read null,
  // never repo "types/ecommerce.ts" (verified live before the fix).
  await check('parse: file-path slug "types/ecommerce.ts" is not a repo', async () => {
    assert.strictEqual(parseRepoWorkRequest('fix types/ecommerce.ts add a cart total'), null);
  });

  await check('parse: file-path slugs across extensions are not repos', async () => {
    for (const text of [
      'fix src/components/App.tsx add a header',
      'update server/agent/repoWork.ts add a guard',
      'change config/settings.json add a flag',
      'edit scripts/run-all-tests.mts add a case',
      'fix lib/utils/helpers.py add a helper',
      'open docs/MCP.md and fix the typo',
    ]) {
      assert.strictEqual(parseRepoWorkRequest(text), null, text);
    }
  });

  await check('parse: multi-dot repo segment (acme/b.c.d) is a legal repo (R2-P1-S27-M2)', async () => {
    assert.deepStrictEqual(parseRepoWorkRequest('fix acme/b.c.d add the thing'), {
      repo: 'acme/b.c.d',
      task: 'fix add the thing',
    });
  });

  await check('parse: earlier file-path slug ignored, later real repo wins', async () => {
    assert.deepStrictEqual(parseRepoWorkRequest('fix types/ecommerce.ts in owner/repo add a cart total'), {
      repo: 'owner/repo',
      task: 'fix types/ecommerce.ts in add a cart total',
    });
  });

  await check('parse: legit dotted repo name still parses (owner/my.repo)', async () => {
    assert.deepStrictEqual(parseRepoWorkRequest('owner/my.repo fix the thing'), {
      repo: 'owner/my.repo',
      task: 'fix the thing',
    });
  });

  await check('looksLikeRepoWorkFilePath: extension rule only, multi-dot repos allowed (R2-P1-S27-M2)', async () => {
    assert.strictEqual(looksLikeRepoWorkFilePath('types', 'ecommerce.ts'), true);
    assert.strictEqual(looksLikeRepoWorkFilePath('a', 'b.c.d'), false);
    assert.strictEqual(looksLikeRepoWorkFilePath('owner', 'my.repo'), false);
    assert.strictEqual(looksLikeRepoWorkFilePath('owner', 'my.app.v2'), false);
    assert.strictEqual(looksLikeRepoWorkFilePath('owner', 'repo'), false);
    assert.strictEqual(looksLikeRepoWorkFilePath('owner', 'website-builder-agent'), false);
  });

  await check('parse: issue #0 is not an issue (L2)', async () => {
    assert.deepStrictEqual(parseRepoWorkRequest('owner/repo#0 fix the thing'), {
      repo: 'owner/repo',
      task: 'fix the thing',
    });
  });
} finally {
  if (ORIGINAL_ALLOW_LIST === undefined) delete process.env.GITHUB_MCP_ALLOWED_REPOS;
  else process.env.GITHUB_MCP_ALLOWED_REPOS = ORIGINAL_ALLOW_LIST;
}

if (failures.length > 0) {
  console.error(`repo-work-guards: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`repo-work-guards: all ${String(checks)} checks passed`);
