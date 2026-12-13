// delete_dir guard (C3, 2026-12-02): the old guard listed '.' but
// path.relative(cwd, cwd) is '' — the repo-root guard could never match,
// and recursive:true was hardcoded, so delete_dir('.') wiped the whole
// repo. Recursive delete is now allowed ONLY inside projects/ (one
// session's project dir or a subdirectory of it), and Force gates
// recursion for non-empty directories.
//
// Run: npx tsx server/agent/__tests__/test-delete-dir-guard.ts
// Exit 0 on pass, non-zero on failure.
//
// Safety: every call runs with cwd pointed at a fresh temp dir, so a
// guard failure can only wipe the temp dir — and the test asserts the
// temp dir still exists at the end.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.SERVER_AUTH_TOKEN = 'test-server-token';
process.env.GITHUB_TOKEN = 'test-github-token';
process.env.RENDER_API_KEY = 'test-render-key';

const ORIGINAL_CWD = process.cwd();
const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-delete-dir-'));
await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_keep'), { recursive: true });
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_keep', 'index.html'), '<!doctype html><title>keep</title>\n', 'utf-8');
await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_empty', 'sub'), { recursive: true });
await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_deep', 'a', 'b'), { recursive: true });
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_deep', 'a', 'b', 'deep.txt'), 'deep', 'utf-8');
await fs.writeFile(path.join(TMP_DIR, 'projects', 'session_keep', '.env'), 'SECRET=1\n', 'utf-8');
await fs.mkdir(path.join(TMP_DIR, 'src'), { recursive: true });
await fs.mkdir(path.join(TMP_DIR, 'data'), { recursive: true });
process.chdir(TMP_DIR);

const { executeServerTool } = await import('../geminiService.ts');
const { ensureSessionAccess } = await import('../sessionOwnership.ts');

// M95 paired fixture: claim 'session_paired' for the non-legacy pairing
// BEFORE creating its directory — a session with pre-existing data but
// no record is legacy-owned (getSessionOwner), so the claim must come
// first, mirroring production where a chat claims its session id before
// any file exists under it.
assert.ok(ensureSessionAccess('session_paired', 'test-pairing-nonlegacy'), 'paired session claim must succeed');
await fs.mkdir(path.join(TMP_DIR, 'projects', 'session_paired', 'sub'), { recursive: true });

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.stat(p);
    return true;
  } catch {
    return false;
  }
}

type ToolResult = { success?: boolean; error?: string; message?: string };

async function deleteDir(dirPath: string, force?: boolean): Promise<ToolResult> {
  const args: Record<string, unknown> = { DirectoryPath: dirPath };
  if (force !== undefined) args.Force = force;
  return (await executeServerTool('delete_dir', args)) as ToolResult;
}

// M95: the same call with a non-legacy pairingId — the ownership guard
// path must produce the same outcome as the legacy (no-execCtx) calls
// above. Without this, removing the guard would leave this file green.
async function deleteDirPaired(dirPath: string, force?: boolean): Promise<ToolResult> {
  const args: Record<string, unknown> = { DirectoryPath: dirPath };
  if (force !== undefined) args.Force = force;
  return (await executeServerTool('delete_dir', args, undefined, {
    sessionId: 'session_paired',
    pairingId: 'test-pairing-nonlegacy',
  })) as ToolResult;
}

try {
  await check('repo root via "." is refused and the workspace survives', async () => {
    const r = await deleteDir('.');
    assert.ok(r.error, `expected an error, got ${JSON.stringify(r)}`);
    assert.ok(r.error.includes('workspace root'), `error must name the workspace root, got: ${r.error}`);
    assert.ok(await exists(path.join(TMP_DIR, 'projects', 'session_keep', 'index.html')), 'project file must survive');
  });

  await check('repo root via "" is refused', async () => {
    const r = await deleteDir('');
    assert.ok(r.error, `expected an error, got ${JSON.stringify(r)}`);
  });

  await check('repo root via "projects/.." is refused', async () => {
    const r = await deleteDir('projects/..');
    assert.ok(r.error, `expected an error, got ${JSON.stringify(r)}`);
  });

  await check('repo root via "src/../.." is refused', async () => {
    const r = await deleteDir('src/../..');
    assert.ok(r.error, `expected an error, got ${JSON.stringify(r)}`);
  });

  await check('"src" is refused (outside projects/)', async () => {
    const r = await deleteDir('src');
    assert.ok(r.error, `expected an error, got ${JSON.stringify(r)}`);
    assert.ok(await exists(path.join(TMP_DIR, 'src')), 'src/ must survive');
  });

  await check('"data" is refused (outside projects/)', async () => {
    const r = await deleteDir('data');
    assert.ok(r.error, `expected an error, got ${JSON.stringify(r)}`);
  });

  await check('"projects" itself is refused (would wipe every session)', async () => {
    const r = await deleteDir('projects');
    assert.ok(r.error, `expected an error, got ${JSON.stringify(r)}`);
    assert.ok(await exists(path.join(TMP_DIR, 'projects', 'session_keep', 'index.html')), 'projects/ must survive');
  });

  await check('non-empty session dir without Force is refused and stays intact', async () => {
    const r = await deleteDir('projects/session_keep');
    assert.ok(r.error, `expected an error, got ${JSON.stringify(r)}`);
    // Pass1 A05-M4: session_keep holds a .env, so the secret-child
    // refusal fires before the Force hint — either refusal is right.
    assert.ok(r.error.includes('Force') || r.error.includes('secret'), `error must refuse, got: ${r.error}`);
    assert.ok(await exists(path.join(TMP_DIR, 'projects', 'session_keep', 'index.html')), 'non-empty dir must stay intact');
  });

  await check('secret file path inside a project is refused', async () => {
    const r = await deleteDir('projects/session_keep/.env');
    assert.ok(r.error, `expected an error, got ${JSON.stringify(r)}`);
    assert.ok(await exists(path.join(TMP_DIR, 'projects', 'session_keep', '.env')), '.env must survive');
  });

  await check('empty subdirectory without Force succeeds', async () => {
    const r = await deleteDir('projects/session_empty/sub');
    assert.ok(!r.error, `expected success, got ${JSON.stringify(r)}`);
    assert.strictEqual(await exists(path.join(TMP_DIR, 'projects', 'session_empty', 'sub')), false);
  });

  await check('nested non-empty directory with Force:true succeeds', async () => {
    const r = await deleteDir('projects/session_deep/a', true);
    assert.ok(!r.error, `expected success, got ${JSON.stringify(r)}`);
    assert.strictEqual(await exists(path.join(TMP_DIR, 'projects', 'session_deep', 'a')), false);
    assert.ok(await exists(path.join(TMP_DIR, 'projects', 'session_deep')), 'parent session dir must survive');
  });

  await check('session dir with secret child refuses even with Force (Pass1 A05-M4)', async () => {
    const r = await deleteDir('projects/session_keep', true);
    assert.ok(r.error && r.error.includes('secret'), `Force must not wipe .env, got ${JSON.stringify(r)}`);
    assert.ok(await exists(path.join(TMP_DIR, 'projects', 'session_keep', '.env')), '.env must survive Force');
  });

  await check('non-empty session dir with Force:true succeeds once secret removed', async () => {
    await fs.rm(path.join(TMP_DIR, 'projects', 'session_keep', '.env'));
    const r = await deleteDir('projects/session_keep', true);
    assert.ok(!r.error, `expected success, got ${JSON.stringify(r)}`);
    assert.strictEqual(await exists(path.join(TMP_DIR, 'projects', 'session_keep')), false);
  });

  await check('M95 paired: "src" is still refused with a non-legacy pairingId', async () => {
    const r = await deleteDirPaired('src');
    assert.ok(r.error, `expected an error, got ${JSON.stringify(r)}`);
    assert.ok(await exists(path.join(TMP_DIR, 'src')), 'src/ must survive');
  });

  await check('M95 paired: empty subdirectory succeeds with a non-legacy pairingId', async () => {
    const r = await deleteDirPaired('projects/session_paired/sub');
    assert.ok(!r.error, `expected success, got ${JSON.stringify(r)}`);
    assert.strictEqual(await exists(path.join(TMP_DIR, 'projects', 'session_paired', 'sub')), false);
  });
} finally {
  process.chdir(ORIGINAL_CWD);
  await fs.rm(TMP_DIR, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`delete-dir-guard: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`delete-dir-guard: all ${String(checks)} checks passed`);
