// Round-4 audit fixes, coders slice (2026-12-03).
//   N1: bare delete_file / move re-root into the session like bare writes
//       (were deleting/moving the repo-root file instead); move_file,
//       rename_symbol and delete_dir stay fail-closed for bare inputs.
//   N2: bare list_dir re-roots into the session (was listing the repo
//       root, including the projects/ dir itself).
//   N3: bare ast_grep_search / ast_grep_rewrite default to the session
//       dir, like grep_search (were searching the whole repo root).
//       The ast-grep binary is absent on this host, so the resolved
//       target is proven with a stub `ast-grep` on PATH that records
//       its argv; binary-level execution on a host with the real binary
//       is still unproven.
//   N4: fingerprint canonicalisation covers move's two path slots
//       (SourcePath/sourcePath + DestinationPath/destinationPath).
//   N5: bare compute_file_diff re-roots into the session (was diffing
//       the repo-root file).
//   H1 x N2: absolute inputs stay absolute while bare reads re-root.
//
// Run: npx tsx server/agent/__tests__/test-r4-coders-fixes.ts
// No live services: all file work happens in a temp dir.
import assert from 'node:assert';
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SERVER_AUTH_TOKEN = 'r4-test-token';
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
process.env.PORT = '59995';
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-r4-coders-'));
process.chdir(tmpDir);

const { executeServerTool } = await import('../geminiService.ts');
const { toolCallFingerprint, dedupeToolCalls, canonicalizeToolArgs } = await import('../agentLoop.ts');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  PASS ${name}`);
  } catch (err) {
    failures.push(name);
    console.log(`  FAIL ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// --- Fixtures: a session file vs a decoy repo-root file with the same name.
const SESSION = 'r4test';
const noopEvent = () => {};
const ctx = { sessionId: SESSION };
const sessionDir = path.join(tmpDir, 'projects', SESSION);
fs.mkdirSync(sessionDir, { recursive: true });
fs.writeFileSync(path.join(sessionDir, 'index.html'), '<h1>HELLO-R4-PROJECT</h1>\n<p>session file</p>\n');
fs.writeFileSync(path.join(sessionDir, 'other.js'), 'const x = "UNIQUE-SESSION";\n');
fs.writeFileSync(path.join(sessionDir, 'victim.html'), 'session victim\n');
fs.writeFileSync(path.join(sessionDir, 'moveme.html'), 'session moveme\n');
fs.writeFileSync(path.join(sessionDir, 'moveme-alias.html'), 'session moveme alias\n');
fs.writeFileSync(path.join(sessionDir, 'diffme.html'), 'SESSION-DIFF-LINE\n');
fs.writeFileSync(path.join(tmpDir, 'index.html'), '<html>ROOT SHELL — not the project</html>\n');
fs.writeFileSync(path.join(tmpDir, 'victim.html'), 'root victim\n');
fs.writeFileSync(path.join(tmpDir, 'moveme.html'), 'root moveme\n');
fs.writeFileSync(path.join(tmpDir, 'moveme-alias.html'), 'root moveme alias\n');
fs.writeFileSync(path.join(tmpDir, 'diffme.html'), 'ROOT-DIFF-LINE\n');
fs.writeFileSync(path.join(tmpDir, 'root-only.txt'), 'root only file\n');
fs.writeFileSync(path.join(tmpDir, 'nosession-del.html'), 'delete me without a session\n');

// --- N2: bare list_dir re-roots into the session ----------------------------
console.log('N2: bare list_dir lists the session project, not the repo root:');
await check('N2: bare list_dir returns the session listing', async () => {
  const raw = await executeServerTool('list_dir', {}, noopEvent, ctx) as { directory: string; items: Array<{ name: string }> };
  assert.strictEqual(raw.directory, `/projects/${SESSION}`, `expected the session dir, got ${JSON.stringify(raw)}`);
  const names = raw.items.map((i) => i.name);
  assert.ok(names.includes('index.html'), `session listing must include index.html, got ${names.join(',')}`);
  assert.ok(names.includes('victim.html'), `session listing must include victim.html, got ${names.join(',')}`);
  assert.ok(!names.includes('projects'), `session listing must not include the projects/ dir, got ${names.join(',')}`);
  assert.ok(!names.includes('root-only.txt'), `session listing must not include repo-root files, got ${names.join(',')}`);
});
await check('N2: bare list_dir via the dirPath alias re-roots too', async () => {
  const raw = await executeServerTool('list_dir', { dirPath: '.' }, noopEvent, ctx) as { directory: string; items: Array<{ name: string }> };
  assert.strictEqual(raw.directory, `/projects/${SESSION}`);
  assert.ok(raw.items.some((i) => i.name === 'index.html'));
});
await check('N2: an explicitly qualified session list_dir still works', async () => {
  const raw = await executeServerTool('list_dir', { DirectoryPath: `projects/${SESSION}` }, noopEvent, ctx) as { directory: string; items: Array<{ name: string }> };
  assert.strictEqual(raw.directory, `/projects/${SESSION}`);
  assert.ok(raw.items.some((i) => i.name === 'other.js'));
});
await check('N2: no session still lists the workspace root (legacy behaviour)', async () => {
  const raw = await executeServerTool('list_dir', {}, noopEvent, {}) as { directory: string; items: Array<{ name: string }> };
  assert.strictEqual(raw.directory, '/');
  const names = raw.items.map((i) => i.name);
  assert.ok(names.includes('projects'), `without a session the bare listing must show projects/, got ${names.join(',')}`);
  assert.ok(names.includes('root-only.txt'), `without a session the bare listing must show repo-root files, got ${names.join(',')}`);
});

// --- N3: bare ast-grep defaults to the session dir --------------------------
console.log('N3: bare ast_grep_search / ast_grep_rewrite target the session dir:');
// The stub records every invocation's argv; the last argv token is the
// search target the executor resolved. It prints `[]` (valid ast-grep
// JSON: zero matches) so the search/rewrite flow completes.
const stubBin = path.join(tmpDir, 'stubbin');
const stubLog = path.join(tmpDir, 'ast-grep-argv.log');
function clearStubLog(): void {
  fs.writeFileSync(stubLog, '');
}
function lastStubTarget(): string {
  const lines = fs.readFileSync(stubLog, 'utf-8').trim().split('\n').filter(Boolean);
  assert.ok(lines.length > 0, 'expected the stub ast-grep binary to be invoked at least once');
  const tokens = lines[lines.length - 1].trim().split(/\s+/);
  return tokens[tokens.length - 1];
}
await check('N3: without a binary the bare search still degrades gracefully (binary gap, not a fix)', async () => {
  const raw = await executeServerTool('ast_grep_search', { Pattern: 'foo' }, noopEvent, ctx) as { available: boolean; skipped: boolean; reason: string };
  assert.strictEqual(raw.available, false, `expected available:false on a host without ast-grep, got ${JSON.stringify(raw)}`);
  assert.strictEqual(raw.skipped, true);
});
fs.mkdirSync(stubBin, { recursive: true });
fs.writeFileSync(path.join(stubBin, 'ast-grep'), `#!/bin/sh\necho "$@" >> "${stubLog}"\necho '[]'\n`);
fs.chmodSync(path.join(stubBin, 'ast-grep'), 0o755);
process.env.AST_GREP_LOG = stubLog;
process.env.PATH = `${stubBin}:${process.env.PATH ?? ''}`;
await check('N3: bare ast_grep_search resolves its target to the session dir', async () => {
  clearStubLog();
  const raw = await executeServerTool('ast_grep_search', { Pattern: 'foo' }, noopEvent, ctx) as { available: boolean; count: number; matches: unknown[] };
  assert.strictEqual(raw.available, true, `stubbed binary must answer, got ${JSON.stringify(raw)}`);
  assert.strictEqual(raw.count, 0);
  assert.strictEqual(lastStubTarget(), `projects/${SESSION}`, 'bare search must target the session dir, not the repo root');
});
await check('N3: bare ast_grep_rewrite resolves its target to the session dir and changes nothing', async () => {
  clearStubLog();
  const raw = await executeServerTool('ast_grep_rewrite', { Pattern: 'foo', Rewrite: 'bar' }, noopEvent, ctx) as { available: boolean; applied: number; changedFiles: string[] };
  assert.strictEqual(raw.available, true, `stubbed binary must answer, got ${JSON.stringify(raw)}`);
  assert.strictEqual(raw.applied, 0);
  assert.deepStrictEqual(raw.changedFiles, []);
  assert.strictEqual(lastStubTarget(), `projects/${SESSION}`, 'bare rewrite must target the session dir, not the repo root');
  assert.strictEqual(fs.readFileSync(path.join(sessionDir, 'diffme.html'), 'utf-8'), 'SESSION-DIFF-LINE\n');
  assert.strictEqual(fs.readFileSync(path.join(tmpDir, 'diffme.html'), 'utf-8'), 'ROOT-DIFF-LINE\n');
});
await check('N3: no session still defaults to the repo root (legacy behaviour)', async () => {
  clearStubLog();
  const raw = await executeServerTool('ast_grep_search', { Pattern: 'foo' }, noopEvent, {}) as { available: boolean; count: number };
  assert.strictEqual(raw.available, true);
  assert.strictEqual(lastStubTarget(), '.', 'without a session the bare search must still target the repo root');
});

// --- N1: bare delete_file / move re-root into the session -------------------
console.log('N1: bare delete_file / move touch the session file, never the repo-root decoy:');
await check('N1: bare delete_file deletes the session file, root decoy survives', async () => {
  const raw = await executeServerTool('delete_file', { TargetFile: 'victim.html' }, noopEvent, ctx) as { success: boolean; message: string };
  assert.strictEqual(raw.success, true, `bare delete must succeed, got ${JSON.stringify(raw)}`);
  assert.strictEqual(fs.existsSync(path.join(sessionDir, 'victim.html')), false, 'session victim.html must be gone');
  assert.strictEqual(fs.existsSync(path.join(tmpDir, 'victim.html')), true, 'repo-root victim.html must survive');
});
await check('N1: bare delete of a root-only name errors and leaves the root file alone', async () => {
  const raw = await executeServerTool('delete_file', { TargetFile: 'root-only.txt' }, noopEvent, ctx) as { success?: boolean; error?: string };
  assert.strictEqual(typeof raw.error, 'string', `deleting a name that exists only at the root must error (it re-roots), got ${JSON.stringify(raw)}`);
  assert.strictEqual(fs.existsSync(path.join(tmpDir, 'root-only.txt')), true, 'repo-root root-only.txt must survive');
});
await check('N1: bare move moves the session file, root decoys untouched', async () => {
  const raw = await executeServerTool('move', { SourcePath: 'moveme.html', DestinationPath: 'moved.html' }, noopEvent, ctx) as { success: boolean };
  assert.strictEqual(raw.success, true, `bare move must succeed, got ${JSON.stringify(raw)}`);
  assert.strictEqual(fs.existsSync(path.join(sessionDir, 'moveme.html')), false, 'session moveme.html must be gone');
  assert.strictEqual(fs.existsSync(path.join(sessionDir, 'moved.html')), true, 'session moved.html must exist');
  assert.strictEqual(fs.existsSync(path.join(tmpDir, 'moveme.html')), true, 'repo-root moveme.html must survive');
  assert.strictEqual(fs.existsSync(path.join(tmpDir, 'moved.html')), false, 'repo-root moved.html must not appear');
});
await check('N1: bare move with the lowercase alias spellings re-roots too', async () => {
  const raw = await executeServerTool('move', { sourcePath: 'moveme-alias.html', destinationPath: 'moved-alias.html' }, noopEvent, ctx) as { success: boolean };
  assert.strictEqual(raw.success, true, `lowercase-alias bare move must succeed, got ${JSON.stringify(raw)}`);
  assert.strictEqual(fs.existsSync(path.join(sessionDir, 'moveme-alias.html')), false);
  assert.strictEqual(fs.existsSync(path.join(sessionDir, 'moved-alias.html')), true);
  assert.strictEqual(fs.existsSync(path.join(tmpDir, 'moveme-alias.html')), true, 'repo-root moveme-alias.html must survive');
});
await check('N1: no session still deletes the repo-root file (legacy behaviour)', async () => {
  const raw = await executeServerTool('delete_file', { TargetFile: 'nosession-del.html' }, noopEvent, {}) as { success: boolean };
  assert.strictEqual(raw.success, true, `without a session the bare delete must still target the repo root, got ${JSON.stringify(raw)}`);
  assert.strictEqual(fs.existsSync(path.join(tmpDir, 'nosession-del.html')), false);
});
await check('N1: move_file bare is refused (fails closed, unchanged)', async () => {
  const raw = await executeServerTool('move_file', { SourcePath: 'a.ts', DestinationPath: 'b.ts' }, noopEvent, ctx) as { error?: string };
  assert.strictEqual(typeof raw.error, 'string', `bare move_file must be refused, got ${JSON.stringify(raw)}`);
});
await check('N1: rename_symbol bare is refused (fails closed, unchanged)', async () => {
  const raw = await executeServerTool('rename_symbol', { File: 'some.ts', Symbol: 'a', NewName: 'b' }, noopEvent, ctx) as { error?: string };
  assert.strictEqual(typeof raw.error, 'string', `bare rename_symbol must be refused, got ${JSON.stringify(raw)}`);
});
await check("N1: delete_dir bare '.' is refused (fails closed, unchanged)", async () => {
  const raw = await executeServerTool('delete_dir', { DirectoryPath: '.' }, noopEvent, ctx) as { error?: string };
  assert.strictEqual(typeof raw.error, 'string', `bare delete_dir must be refused, got ${JSON.stringify(raw)}`);
  assert.ok((raw.error as string).includes('Protected directory'), `expected the protected-directory refusal, got ${raw.error as string}`);
});

// --- N4: fingerprint canonicalises move's two path slots --------------------
console.log('N4: toolCallFingerprint canonicalises move SourcePath/DestinationPath aliases:');
await check('N4: move SourcePath/DestinationPath vs sourcePath/destinationPath fingerprint identically', () => {
  const a = toolCallFingerprint({ name: 'move', args: { SourcePath: 'a.html', DestinationPath: 'b.html' } });
  const b = toolCallFingerprint({ name: 'move', args: { sourcePath: 'a.html', destinationPath: 'b.html' } });
  assert.strictEqual(a, b, 'the same move under two spellings must fingerprint identically');
});
await check('N4: move with a different destination still fingerprints differently', () => {
  assert.notStrictEqual(
    toolCallFingerprint({ name: 'move', args: { SourcePath: 'a.html', DestinationPath: 'b.html' } }),
    toolCallFingerprint({ name: 'move', args: { SourcePath: 'a.html', DestinationPath: 'c.html' } }),
  );
  assert.notStrictEqual(
    toolCallFingerprint({ name: 'move', args: { SourcePath: 'a.html', DestinationPath: 'b.html' } }),
    toolCallFingerprint({ name: 'move', args: { SourcePath: 'x.html', DestinationPath: 'b.html' } }),
  );
});
await check('N4: canonicalizeToolArgs keeps the primary value when both spellings are present (both slots)', () => {
  assert.deepStrictEqual(
    canonicalizeToolArgs('move', { SourcePath: 'a.html', sourcePath: 'x.html', DestinationPath: 'b.html', destinationPath: 'y.html' }),
    { SourcePath: 'a.html', DestinationPath: 'b.html' },
  );
  assert.deepStrictEqual(
    canonicalizeToolArgs('move', { sourcePath: 'a.html', destinationPath: 'b.html' }),
    { SourcePath: 'a.html', DestinationPath: 'b.html' },
  );
  // Single-slot tools are unchanged by the multi-slot generalisation.
  assert.deepStrictEqual(
    canonicalizeToolArgs('view_file', { filePath: 'a.html', StartLine: 2 }),
    { AbsolutePath: 'a.html', StartLine: 2 },
  );
});
await check('N4: dedupeToolCalls dedupes the two spellings of the same move', () => {
  const { unique, duplicates } = dedupeToolCalls(
    [
      { name: 'move', args: { SourcePath: 'a.html', DestinationPath: 'b.html' } },
      { name: 'move', args: { sourcePath: 'a.html', destinationPath: 'b.html' } },
      { name: 'move', args: { SourcePath: 'a.html', DestinationPath: 'c.html' } },
    ],
    (c) => toolCallFingerprint(c),
  );
  assert.strictEqual(unique.length, 2);
  assert.strictEqual(duplicates.length, 1);
});

// --- N5: bare compute_file_diff re-roots into the session -------------------
console.log('N5: bare compute_file_diff diffs the session file, not the repo-root decoy:');
await check('N5: bare diff with ProposedContent diffs the session file', async () => {
  const raw = await executeServerTool('compute_file_diff', { TargetFile: 'diffme.html', ProposedContent: 'SESSION-DIFF-LINE\nPROPOSED-NEW-LINE\n' }, noopEvent, ctx) as { file: string; diff: string };
  assert.strictEqual(raw.file, `/projects/${SESSION}/diffme.html`, `diff target must be the session file, got ${JSON.stringify(raw)}`);
  assert.ok(raw.diff.includes('PROPOSED-NEW-LINE'), `diff must show the proposed line, got ${raw.diff}`);
  assert.ok(!raw.diff.includes('ROOT-DIFF-LINE'), `diff must not be of the repo-root file, got ${raw.diff}`);
});
await check('N5: bare git diff targets the session file (git-initialised temp repo)', async () => {
  execSync('git init -q', { cwd: tmpDir });
  execSync('git -c user.email=r4@test -c user.name=r4 add projects/r4test/diffme.html', { cwd: tmpDir });
  execSync('git -c user.email=r4@test -c user.name=r4 commit -qm init', { cwd: tmpDir });
  fs.appendFileSync(path.join(sessionDir, 'diffme.html'), 'SESSION-DIFF-CHANGED\n');
  const raw = await executeServerTool('compute_file_diff', { TargetFile: 'diffme.html' }, noopEvent, ctx) as { file: string; diff: string };
  assert.strictEqual(raw.file, `/projects/${SESSION}/diffme.html`, `git diff target must be the session file, got ${JSON.stringify(raw)}`);
  assert.ok(raw.diff.includes('SESSION-DIFF-CHANGED'), `git diff must show the session change, got ${raw.diff}`);
  assert.ok(!raw.diff.includes('ROOT-DIFF-LINE'), `git diff must not be of the repo-root file, got ${raw.diff}`);
});

// --- H1 x N2: absolute inputs stay absolute while bare reads re-root -------
console.log('H1 x N2: absolute paths stay absolute, bare paths re-root:');
await check('H1 x N2: absolute view of the session file reads it (not doubled); absolute outside-cwd view is refused; bare view re-roots', async () => {
  const absSession = await executeServerTool('view_file', { filePath: path.join(sessionDir, 'index.html') }, noopEvent, ctx);
  assert.strictEqual(typeof absSession, 'string');
  assert.ok((absSession as string).includes('HELLO-R4-PROJECT'), `absolute session view must read the session file, got ${absSession as string}`);
  const outside = await executeServerTool('view_file', { filePath: '/etc/hostname' }, noopEvent, ctx) as { error?: string };
  assert.ok(typeof outside.error === 'string' && outside.error.includes('Access denied'), `absolute outside-cwd view must be refused, got ${JSON.stringify(outside)}`);
  const bare = await executeServerTool('view_file', { filePath: 'index.html' }, noopEvent, ctx);
  assert.strictEqual(typeof bare, 'string');
  assert.ok((bare as string).includes('HELLO-R4-PROJECT'), `bare view must re-root to the session file, got ${bare as string}`);
  assert.ok(!(bare as string).includes('ROOT SHELL'));
});

// --- Summary ----------------------------------------------------------------
fs.rmSync(tmpDir, { recursive: true, force: true });
if (failures.length > 0) {
  console.log(`\nTEST-R4-CODERS-FIXES: ${String(checks - failures.length)}/${String(checks)} passed — FAILURES: ${failures.join(', ')}`);
  process.exit(1);
}
console.log(`\nTEST-R4-CODERS-FIXES: ${String(checks)}/${String(checks)} passed.`);
