// Repo-work import session-id parse + bare-continue resume pin
// (R2-P1-S09 H1 + M1) + parseOwnerRepo anchor + import prune
// (R2-P1-S09 L1 + L2).
//
// Run: npx tsx server/agent/__tests__/test-repo-work-import-parse.ts
// Exit 0 on pass, non-zero on failure.
//
// H1: the production parse of the github_import success message
// (parseRepoWorkImportSessionId, used by the real importRepo step in
// buildRepoWorkStepDeps) must keep the FULL import id for hyphenated
// and dotted repo names — website-builder-agent, foo.github.io —
// not truncate at the first `-` / `.` (the old `[A-Za-z0-9_]` class
// read only `import_website` and the next step died with a
// misleading ENOENT after a successful clone). These checks FAIL on
// the pre-fix code and pass only with the fix.
// M1: a bare "continue" / "resume" must load the repo-work
// checkpoint — pinned by reading the orchestrator source and
// asserting the existingRepoWork load condition includes the
// REPO_WORK_CONTINUE_RE test.
// L1: parseOwnerRepo accepts exactly owner/repo or a github.com URL
// and rejects look-alike URLs / trailing garbage with the existing
// plain-words error.
// L2: pruneImportedRepos bounds projects/import_* (age + count cap)
// and never touches non-import dirs or a missing projects/ dir.
//
// No live services: no git, no GitHub, no model calls. All file work
// happens in a temp dir (chdir BEFORE importing the orchestrator,
// the same pattern as test-a20-orchestrator.ts).
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SERVER_AUTH_TOKEN = 'test-token';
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
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;

const ORIGINAL_CWD = process.cwd();
const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-rw-import-parse-'));
await fs.promises.mkdir(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

const { parseRepoWorkImportSessionId } = await import('../apiOrchestrator.ts');
const { parseOwnerRepo, pruneImportedRepos } = await import('../nexusTools.ts');

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  PASS ${name}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL ${name}: ${msg}`);
  }
}

/** The success message execGithubImport returns, verbatim shape. */
function importMessage(repo: string, id: string): string {
  return `Successfully cloned and imported full repository owner/${repo} (3 files, 12 KB total — within the 200-file / 200 KB-per-file / 10 MB limits) into projects/${id}/. Ready for work.`;
}

try {
  await check('H1: hyphenated repo parses the full import id', () => {
    const id = parseRepoWorkImportSessionId(importMessage('website-builder-agent', 'import_website-builder-agent_lx1a2b3'));
    assert.strictEqual(id, 'import_website-builder-agent_lx1a2b3');
  });

  await check('H1: dotted repo parses the full import id', () => {
    const id = parseRepoWorkImportSessionId(importMessage('foo.github.io', 'import_foo.github.io_9z8y7x'));
    assert.strictEqual(id, 'import_foo.github.io_9z8y7x');
  });

  await check('H1: plain repo still parses', () => {
    const id = parseRepoWorkImportSessionId(importMessage('react', 'import_react_abc123'));
    assert.strictEqual(id, 'import_react_abc123');
  });

  await check('H1: message without an import id returns null', () => {
    assert.strictEqual(parseRepoWorkImportSessionId('cloned into projects/other_foo/.'), null);
    assert.strictEqual(parseRepoWorkImportSessionId(''), null);
    assert.strictEqual(parseRepoWorkImportSessionId(null), null);
    assert.strictEqual(parseRepoWorkImportSessionId(undefined), null);
  });

  await check('M1: bare-continue loads the repo-work checkpoint (source pin)', async () => {
    const src = await fs.promises.readFile(path.join(ORIGINAL_CWD, 'server/agent/apiOrchestrator.ts'), 'utf-8');
    const at = src.indexOf('const existingRepoWork =');
    assert.ok(at >= 0, 'existingRepoWork assignment must exist in apiOrchestrator.ts');
    const window = src.slice(at, at + 400);
    assert.ok(
      window.includes('REPO_WORK_CONTINUE_RE.test(initialLastMessage)'),
      `existingRepoWork load condition must include the REPO_WORK_CONTINUE_RE test, got: ${window}`,
    );
  });

  await check('L1: parseOwnerRepo accepts owner/repo and github.com URLs', () => {
    assert.deepStrictEqual(parseOwnerRepo('owner/repo'), { owner: 'owner', repo: 'repo' });
    assert.deepStrictEqual(parseOwnerRepo('faridahmed6682-bussiness/website-builder-agent'), { owner: 'faridahmed6682-bussiness', repo: 'website-builder-agent' });
    assert.deepStrictEqual(parseOwnerRepo('https://github.com/owner/repo'), { owner: 'owner', repo: 'repo' });
    assert.deepStrictEqual(parseOwnerRepo('https://github.com/owner/foo.github.io'), { owner: 'owner', repo: 'foo.github.io' });
    assert.deepStrictEqual(parseOwnerRepo('https://github.com/owner/repo.git'), { owner: 'owner', repo: 'repo' });
    assert.deepStrictEqual(parseOwnerRepo('github.com/owner/repo'), { owner: 'owner', repo: 'repo' });
    assert.deepStrictEqual(parseOwnerRepo('http://www.github.com/owner/repo/'), { owner: 'owner', repo: 'repo' });
  });

  await check('L1: parseOwnerRepo rejects look-alike URLs and trailing garbage', () => {
    for (const bad of [
      'https://github.com.evil.com/owner/repo',
      'evil.com/owner/repo',
      'owner/repo/../../etc',
      'owner/repo/tree/main',
      'https://gitlab.com/owner/repo',
      'owner',
      '',
    ]) {
      assert.throws(() => parseOwnerRepo(bad), /Could not parse owner\/repo/, `must reject: ${bad}`);
    }
  });

  await check('L2: pruneImportedRepos removes stale dirs, keeps fresh ones, ignores non-import dirs', async () => {
    const projectsDir = path.join(tmpDir, 'projects');
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    const mk = async (name: string, ageMs: number) => {
      const dir = path.join(projectsDir, name);
      await fs.promises.mkdir(dir, { recursive: true });
      await fs.promises.writeFile(path.join(dir, 'f.txt'), 'x');
      const t = new Date(now - ageMs);
      await fs.promises.utimes(dir, t, t);
    };
    await mk('import_old_aaa', 10 * dayMs);
    await mk('import_fresh_bbb', 60 * 1000);
    await mk('not-an-import', 10 * dayMs);
    const removed = await pruneImportedRepos(tmpDir, { now });
    assert.strictEqual(removed, 1);
    assert.ok(!(await fs.promises.stat(path.join(projectsDir, 'import_old_aaa')).catch(() => null)), 'stale import dir must be gone');
    assert.ok(await fs.promises.stat(path.join(projectsDir, 'import_fresh_bbb')).catch(() => null), 'fresh import dir must survive');
    assert.ok(await fs.promises.stat(path.join(projectsDir, 'not-an-import')).catch(() => null), 'non-import dir must survive');
  });

  await check('L2: pruneImportedRepos enforces the count cap oldest-first and tolerates a missing projects/ dir', async () => {
    const root2 = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-rw-import-prune-'));
    const projectsDir = path.join(root2, 'projects');
    await fs.promises.mkdir(projectsDir, { recursive: true });
    const now = Date.now();
    for (let i = 0; i < 5; i++) {
      const dir = path.join(projectsDir, `import_cap_${i}`);
      await fs.promises.mkdir(dir, { recursive: true });
      const t = new Date(now - (5 - i) * 2 * 60 * 60 * 1000); // >1h grace (M7)
      await fs.promises.utimes(dir, t, t);
    }
    const removed = await pruneImportedRepos(root2, { maxCount: 3, now });
    assert.strictEqual(removed, 2);
    assert.ok(!(await fs.promises.stat(path.join(projectsDir, 'import_cap_0')).catch(() => null)), 'oldest over-cap dir must be gone');
    assert.ok(!(await fs.promises.stat(path.join(projectsDir, 'import_cap_1')).catch(() => null)), 'second-oldest over-cap dir must be gone');
    assert.ok(await fs.promises.stat(path.join(projectsDir, 'import_cap_4')).catch(() => null), 'newest dir must survive');
    assert.strictEqual(await pruneImportedRepos(path.join(tmpDir, 'no-such-root')), 0);
  });

  await check('M7: prune protects checkpointed + grace-window imports', async () => {
    const root3 = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-rw-import-prune-m7-'));
    const projectsDir = path.join(root3, 'projects');
    await fs.promises.mkdir(projectsDir, { recursive: true });
    const now = Date.now();
    const mk = async (name: string, ageMs: number) => {
      const dir = path.join(projectsDir, name);
      await fs.promises.mkdir(dir, { recursive: true });
      const t = new Date(now - ageMs);
      await fs.promises.utimes(dir, t, t);
    };
    await mk('import_checkpointed_old', 10 * 24 * 60 * 60 * 1000);
    await mk('import_grace_fresh', 5 * 60 * 1000);
    await mk('import_plain_old', 3 * 60 * 60 * 1000);
    const removed = await pruneImportedRepos(root3, {
      now, maxCount: 1,
      protectedImportIds: new Set(['import_checkpointed_old']),
    });
    assert.strictEqual(removed, 1);
    assert.ok(await fs.promises.stat(path.join(projectsDir, 'import_checkpointed_old')).catch(() => null), 'checkpointed clone survives');
    assert.ok(await fs.promises.stat(path.join(projectsDir, 'import_grace_fresh')).catch(() => null), 'grace clone survives');
    assert.ok(!(await fs.promises.stat(path.join(projectsDir, 'import_plain_old')).catch(() => null)), 'plain over-cap clone evicted');
  });
} finally {
  process.chdir(ORIGINAL_CWD);
}

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed:\n${failures.join('\n')}`);
  process.exit(1);
}
console.log(`\nAll ${String(checks)} repo-work import-parse checks passed!`);
