// Round-5 audit fixes, coders slice (2026-12-03).
//   N1: multi-segment relative paths (`pages/x.html`, `src/…`) re-root
//       into the session like bare names do (were resolving against the
//       repo root — `src/…` hit live site source — while the parallel
//       path, sessionFileTarget, re-rooted the same spelling into the
//       session, so serial and parallel disagreed about one file).
//   N2: explicit bare directory args re-root into the session:
//       list_dir('src'), grep_search / find_by_name / ast_grep_* over
//       'src', and analyze_project with no arg (was analyzing the whole
//       repo root) or an explicit 'src' (was analyzing repo src/).
//       This overturns the R3/R4 "left alone" comments — a session
//       turn's 'src' is the session's src/, not the repo's.
//   N3: dedupe normaliser vs executor agreement on explicit bare
//       directories — fixed automatically by N2 (normalizeBatchFilePath
//       already re-rooted single-segment names); verified here by
//       asserting readTargetForToolCall and the executor's resolved
//       target agree for an explicit 'src' arg, plus the multi-segment
//       extension of the normaliser (R5 N1) for a 'pages/sub' dir.
//   N4: fingerprint canonicalisation covers fileEdit, the alias tool
//       name for replace_file_content (was fingerprinting its two
//       spellings differently, so the same edit executed twice).
//   The ast-grep binary is absent on this host, so the resolved target
//   is proven with a stub `ast-grep` on PATH that records its argv;
//   binary-level execution on a host with the real binary is still
//   unproven.
//
// Run: npx tsx server/agent/__tests__/test-r5-coders-fixes.ts
// No live services: all file work happens in a temp dir.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SERVER_AUTH_TOKEN = 'r5-test-token';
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
process.env.PORT = '59996';
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-r5-coders-'));
process.chdir(tmpDir);

const { executeServerTool } = await import('../geminiService.ts');
const { toolCallFingerprint, dedupeToolCalls, canonicalizeToolArgs } = await import('../agentLoop.ts');
const { readTargetForToolCall, normalizeBatchFilePath, duplicateReadIsStale } = await import('../apiOrchestrator.ts');
const { sessionFileTarget } = await import('../parallelBuild.ts');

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

// --- Fixtures: session files vs decoy repo-root files with the same names.
const SESSION = 'r5test';
const noopEvent = () => {};
const ctx = { sessionId: SESSION };
const sessionDir = path.join(tmpDir, 'projects', SESSION);
const sessionPages = path.join(sessionDir, 'pages');
const sessionSrc = path.join(sessionDir, 'src');
const rootPages = path.join(tmpDir, 'pages');
const rootSrc = path.join(tmpDir, 'src');
fs.mkdirSync(sessionPages, { recursive: true });
fs.mkdirSync(sessionSrc, { recursive: true });
fs.mkdirSync(rootPages, { recursive: true });
fs.mkdirSync(rootSrc, { recursive: true });
fs.writeFileSync(path.join(sessionPages, 'page.html'), 'SESSION-PAGE\n');
fs.writeFileSync(path.join(sessionPages, 'victim.html'), 'session victim\n');
fs.writeFileSync(path.join(sessionPages, 'm1.html'), 'session m1\n');
fs.writeFileSync(path.join(sessionPages, 'diffme.html'), 'SESSION-DIFF-LINE\n');
fs.writeFileSync(path.join(sessionSrc, 'session-marker.ts'), 'const MARK = "SESSION-SRC";\n');
fs.writeFileSync(path.join(sessionSrc, 'index.css'), '/* session css */\n');
fs.writeFileSync(path.join(rootPages, 'page.html'), 'ROOT-PAGE\n');
fs.writeFileSync(path.join(rootPages, 'victim.html'), 'root victim\n');
fs.writeFileSync(path.join(rootPages, 'm1.html'), 'root m1\n');
fs.writeFileSync(path.join(rootPages, 'diffme.html'), 'ROOT-DIFF-LINE\n');
fs.writeFileSync(path.join(rootSrc, 'repo-marker.ts'), 'const MARK = "REPO-SRC";\n');
fs.writeFileSync(path.join(rootSrc, 'index.css'), '/* repo css */\n');
fs.writeFileSync(path.join(tmpDir, 'index.html'), '<html>ROOT SHELL — not the project</html>\n');

// --- N1: multi-segment relative paths re-root into the session ------------
console.log('N1: multi-segment relative paths (pages/…, src/…) land in the session, not the repo root:');
await check('N1: write_to_file pages/newpage.html lands in the session', async () => {
  const raw = await executeServerTool('write_to_file', { TargetFile: 'pages/newpage.html', CodeContent: '<h1>SESSION-NEW</h1>\n', Overwrite: true }, noopEvent, ctx) as { success: boolean; path: string };
  assert.strictEqual(raw.success, true, `multi-segment write must succeed, got ${JSON.stringify(raw)}`);
  assert.strictEqual(raw.path, `/projects/${SESSION}/pages/newpage.html`, `write must report the session path, got ${JSON.stringify(raw)}`);
  assert.strictEqual(fs.existsSync(path.join(sessionPages, 'newpage.html')), true, 'session pages/newpage.html must exist');
  assert.strictEqual(fs.existsSync(path.join(rootPages, 'newpage.html')), false, 'repo-root pages/newpage.html must not appear');
});
await check('N1: view_file pages/page.html reads the session file', async () => {
  const raw = await executeServerTool('view_file', { filePath: 'pages/page.html' }, noopEvent, ctx);
  assert.strictEqual(typeof raw, 'string');
  assert.ok((raw as string).includes('SESSION-PAGE'), `multi-segment view must read the session file, got ${raw as string}`);
  assert.ok(!(raw as string).includes('ROOT-PAGE'));
});
await check('N1: delete_file pages/victim.html deletes the session file, root decoy survives', async () => {
  const raw = await executeServerTool('delete_file', { TargetFile: 'pages/victim.html' }, noopEvent, ctx) as { success: boolean };
  assert.strictEqual(raw.success, true, `multi-segment delete must succeed, got ${JSON.stringify(raw)}`);
  assert.strictEqual(fs.existsSync(path.join(sessionPages, 'victim.html')), false, 'session victim must be gone');
  assert.strictEqual(fs.existsSync(path.join(rootPages, 'victim.html')), true, 'repo-root victim must survive');
});
await check('N1: move pages/m1.html -> pages/m2.html moves inside the session', async () => {
  const raw = await executeServerTool('move', { SourcePath: 'pages/m1.html', DestinationPath: 'pages/m2.html' }, noopEvent, ctx) as { success: boolean };
  assert.strictEqual(raw.success, true, `multi-segment move must succeed, got ${JSON.stringify(raw)}`);
  assert.strictEqual(fs.existsSync(path.join(sessionPages, 'm1.html')), false, 'session m1 must be gone');
  assert.strictEqual(fs.existsSync(path.join(sessionPages, 'm2.html')), true, 'session m2 must exist');
  assert.strictEqual(fs.existsSync(path.join(rootPages, 'm1.html')), true, 'repo-root m1 must survive');
  assert.strictEqual(fs.existsSync(path.join(rootPages, 'm2.html')), false, 'repo-root m2 must not appear');
});
await check('N1: read_multiple_files pages/page.html reads the session file', async () => {
  const raw = await executeServerTool('read_multiple_files', { FilePaths: ['pages/page.html'] }, noopEvent, ctx) as { files: Array<{ path: string; content?: string }> };
  assert.strictEqual(raw.files.length, 1);
  assert.strictEqual(raw.files[0].path, `/projects/${SESSION}/pages/page.html`, `read_multiple must target the session file, got ${JSON.stringify(raw)}`);
  assert.ok((raw.files[0].content ?? '').includes('SESSION-PAGE'), `read_multiple must return session content, got ${JSON.stringify(raw)}`);
});
await check('N1: compute_file_diff pages/diffme.html diffs the session file', async () => {
  const raw = await executeServerTool('compute_file_diff', { TargetFile: 'pages/diffme.html', ProposedContent: 'SESSION-DIFF-LINE\nPROPOSED-NEW-LINE\n' }, noopEvent, ctx) as { file: string; diff: string };
  assert.strictEqual(raw.file, `/projects/${SESSION}/pages/diffme.html`, `diff target must be the session file, got ${JSON.stringify(raw)}`);
  assert.ok(raw.diff.includes('PROPOSED-NEW-LINE'), `diff must show the proposed line, got ${raw.diff}`);
  assert.ok(!raw.diff.includes('ROOT-DIFF-LINE'), `diff must not be of the repo-root file, got ${raw.diff}`);
});
await check('N1: src/… writes land in the session, never in live site source', async () => {
  const raw = await executeServerTool('write_to_file', { TargetFile: 'src/newmod.ts', CodeContent: 'export const SESSION_MOD = 1;\n', Overwrite: true }, noopEvent, ctx) as { success: boolean; path: string };
  assert.strictEqual(raw.success, true, `src/ write must succeed, got ${JSON.stringify(raw)}`);
  assert.strictEqual(raw.path, `/projects/${SESSION}/src/newmod.ts`);
  assert.strictEqual(fs.existsSync(path.join(sessionSrc, 'newmod.ts')), true, 'session src/newmod.ts must exist');
  assert.strictEqual(fs.existsSync(path.join(rootSrc, 'newmod.ts')), false, 'repo-root src/newmod.ts must not appear');
});
await check('N1: serial resolveSafePath and parallel sessionFileTarget agree on multi-segment inputs', () => {
  // sessionFileTarget is the parallel path's spelling; the serial path
  // proves its agreement through the executeServerTool results above
  // (same spelling, same session dir). Here the parallel side is pinned
  // so a future change to either side breaks this check.
  assert.strictEqual(sessionFileTarget('pages/newpage.html', SESSION), `projects/${SESSION}/pages/newpage.html`);
  assert.strictEqual(sessionFileTarget('src/index.css', SESSION), `projects/${SESSION}/src/index.css`);
  assert.strictEqual(sessionFileTarget('src/components/X.tsx', SESSION), `projects/${SESSION}/src/components/X.tsx`);
});
await check('N1: an explicitly qualified session path still works, and no-session multi-segment still targets the repo root', async () => {
  const qualified = await executeServerTool('view_file', { filePath: `projects/${SESSION}/pages/page.html` }, noopEvent, ctx);
  assert.strictEqual(typeof qualified, 'string');
  assert.ok((qualified as string).includes('SESSION-PAGE'), `qualified session view must read the session file, got ${qualified as string}`);
  const noSession = await executeServerTool('view_file', { filePath: 'pages/page.html' }, noopEvent, {});
  assert.strictEqual(typeof noSession, 'string');
  assert.ok((noSession as string).includes('ROOT-PAGE'), `without a session the multi-segment view must still read the repo-root file, got ${noSession as string}`);
});
await check('N1: an escaping multi-segment path is still refused, not re-rooted into projects/', async () => {
  const raw = await executeServerTool('view_file', { filePath: 'pages/../../outside.html' }, noopEvent, ctx) as { error?: string };
  assert.ok(typeof raw.error === 'string' && raw.error.includes('Access denied'), `an escaping path must be refused, got ${JSON.stringify(raw)}`);
  assert.strictEqual(fs.existsSync(path.join(tmpDir, 'outside.html')), false);
});

// --- N2: explicit bare directory args re-root into the session ------------
console.log('N2: explicit bare directory args (src) operate on the session project, not the repo root:');
await check("N2: list_dir('src') lists the session src/, not repo src/", async () => {
  const raw = await executeServerTool('list_dir', { DirectoryPath: 'src' }, noopEvent, ctx) as { directory: string; items: Array<{ name: string }> };
  assert.strictEqual(raw.directory, `/projects/${SESSION}/src`, `explicit src listing must target the session src/, got ${JSON.stringify(raw)}`);
  const names = raw.items.map((i) => i.name);
  assert.ok(names.includes('session-marker.ts'), `session listing must include session-marker.ts, got ${names.join(',')}`);
  assert.ok(!names.includes('repo-marker.ts'), `session listing must not include repo-marker.ts, got ${names.join(',')}`);
});
await check("N2: list_dir('pages') lists the session pages/ (multi-segment dir arg)", async () => {
  const raw = await executeServerTool('list_dir', { DirectoryPath: 'pages' }, noopEvent, ctx) as { directory: string; items: Array<{ name: string }> };
  assert.strictEqual(raw.directory, `/projects/${SESSION}/pages`);
  assert.ok(raw.items.some((i) => i.name === 'page.html'));
});
await check("N2: list_dir('projects/<session>') still lists the session (no double re-root)", async () => {
  const raw = await executeServerTool('list_dir', { DirectoryPath: `projects/${SESSION}` }, noopEvent, ctx) as { directory: string; items: Array<{ name: string }> };
  assert.strictEqual(raw.directory, `/projects/${SESSION}`, `qualified session listing must not double re-root, got ${JSON.stringify(raw)}`);
  assert.ok(raw.items.some((i) => i.name === 'pages'));
});
await check("N2: grep_search over 'src' searches the session src/", async () => {
  const raw = await executeServerTool('grep_search', { Pattern: 'MARK', SearchPath: 'src' }, noopEvent, ctx) as { count: number; matches: string[] };
  assert.strictEqual(raw.count, 1, `grep over session src/ must find one MARK, got ${JSON.stringify(raw)}`);
  assert.ok(raw.matches[0].startsWith(`projects/${SESSION}/src/session-marker.ts:`), `grep match must be the session file, got ${JSON.stringify(raw)}`);
  assert.ok(raw.matches[0].includes('SESSION-SRC'), `grep match must be session content, got ${JSON.stringify(raw)}`);
});
await check("N2: find_by_name over 'src' finds the session file", async () => {
  const raw = await executeServerTool('find_by_name', { Pattern: '*.ts', SearchDirectory: 'src' }, noopEvent, ctx) as { count: number; files: string[] };
  assert.ok(raw.files.includes(`projects/${SESSION}/src/session-marker.ts`), `find must list the session file, got ${JSON.stringify(raw)}`);
  assert.ok(!raw.files.includes('src/repo-marker.ts'), `find must not list the repo file, got ${JSON.stringify(raw)}`);
});
await check('N2: analyze_project() with no arg analyzes the session project, not the repo root', async () => {
  const raw = await executeServerTool('analyze_project', {}, noopEvent, ctx) as { root: string; files: string[] };
  assert.strictEqual(raw.root, path.relative(tmpDir, sessionDir), `bare analyze must root at the session dir, got ${JSON.stringify(raw)}`);
  assert.ok(!raw.files.some((f) => f.startsWith('src/repo-marker.ts') || f === 'src/repo-marker.ts'), `bare analyze must not list repo files, got ${raw.files.join(',')}`);
  assert.ok(raw.files.some((f) => f.includes('session-marker.ts')), `bare analyze must list session files, got ${raw.files.join(',')}`);
});
await check("N2: analyze_project('src') analyzes the session src/", async () => {
  const raw = await executeServerTool('analyze_project', { TargetDirectory: 'src' }, noopEvent, ctx) as { root: string; files: string[] };
  assert.strictEqual(raw.root, path.relative(tmpDir, sessionSrc), `explicit src analyze must root at the session src/, got ${JSON.stringify(raw)}`);
  // The walk returns cwd-relative paths, so session files carry the
  // projects/<session>/ prefix; the repo file would be bare 'src/…'.
  assert.ok(raw.files.every((f) => f.startsWith(`projects/${SESSION}/src/`)), `explicit src analyze must list only session src/ files, got ${raw.files.join(',')}`);
  assert.ok(raw.files.includes(`projects/${SESSION}/src/session-marker.ts`), `explicit src analyze must list session-marker.ts, got ${raw.files.join(',')}`);
  assert.ok(!raw.files.includes('src/repo-marker.ts'), `explicit src analyze must not list the repo file, got ${raw.files.join(',')}`);
});
await check("N2: no session still lists/greps the repo root (legacy behaviour)", async () => {
  const listed = await executeServerTool('list_dir', { DirectoryPath: 'src' }, noopEvent, {}) as { directory: string; items: Array<{ name: string }> };
  assert.strictEqual(listed.directory, '/src');
  assert.ok(listed.items.some((i) => i.name === 'repo-marker.ts'), `without a session list_dir('src') must list repo src/, got ${JSON.stringify(listed)}`);
  const analyzed = await executeServerTool('analyze_project', {}, noopEvent, {}) as { root: string };
  assert.strictEqual(analyzed.root, '.', `without a session bare analyze must still root at the workspace root, got ${JSON.stringify(analyzed)}`);
});

// --- N2 (ast-grep): explicit SearchPath re-roots; stub binary records argv
console.log('N2: ast_grep_search / ast_grep_rewrite over an explicit src target the session src/:');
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
fs.mkdirSync(stubBin, { recursive: true });
fs.writeFileSync(path.join(stubBin, 'ast-grep'), `#!/bin/sh\necho "$@" >> "${stubLog}"\necho '[]'\n`);
fs.chmodSync(path.join(stubBin, 'ast-grep'), 0o755);
process.env.AST_GREP_LOG = stubLog;
process.env.PATH = `${stubBin}:${process.env.PATH ?? ''}`;
await check("N2: ast_grep_search with SearchPath='src' targets the session src/", async () => {
  clearStubLog();
  const raw = await executeServerTool('ast_grep_search', { Pattern: 'foo', SearchPath: 'src' }, noopEvent, ctx) as { available: boolean; count: number };
  assert.strictEqual(raw.available, true, `stubbed binary must answer, got ${JSON.stringify(raw)}`);
  assert.strictEqual(lastStubTarget(), `projects/${SESSION}/src`, 'explicit-src search must target the session src/, not repo src/');
});
await check("N2: ast_grep_rewrite with SearchPath='src' targets the session src/ and changes nothing", async () => {
  clearStubLog();
  const raw = await executeServerTool('ast_grep_rewrite', { Pattern: 'foo', Rewrite: 'bar', SearchPath: 'src' }, noopEvent, ctx) as { available: boolean; applied: number; changedFiles: string[] };
  assert.strictEqual(raw.available, true, `stubbed binary must answer, got ${JSON.stringify(raw)}`);
  assert.strictEqual(raw.applied, 0);
  assert.deepStrictEqual(raw.changedFiles, []);
  assert.strictEqual(lastStubTarget(), `projects/${SESSION}/src`, 'explicit-src rewrite must target the session src/, not repo src/');
  assert.strictEqual(fs.readFileSync(path.join(rootSrc, 'repo-marker.ts'), 'utf-8'), 'const MARK = "REPO-SRC";\n', 'repo src/ must be untouched by the rewrite');
});
await check("N2: ast_grep_search with SearchPath='src' and no session still targets repo src/", async () => {
  clearStubLog();
  const raw = await executeServerTool('ast_grep_search', { Pattern: 'foo', SearchPath: 'src' }, noopEvent, {}) as { available: boolean };
  assert.strictEqual(raw.available, true);
  assert.strictEqual(lastStubTarget(), 'src', 'without a session the explicit-src search must still target repo src/');
});

// --- N3: dedupe normaliser and executor agree on explicit bare dirs ------
console.log('N3: readTargetForToolCall agrees with the executor on explicit bare directories:');
await check("N3: grep_search over 'src' — normaliser target equals the executor's searched target", async () => {
  const normalized = readTargetForToolCall('grep_search', { SearchPath: 'src' }, SESSION);
  assert.strictEqual(normalized, `projects/${SESSION}/src`, `normaliser must believe grep over 'src' covers the session src/, got ${String(normalized)}`);
  const raw = await executeServerTool('grep_search', { Pattern: 'MARK', SearchPath: 'src' }, noopEvent, ctx) as { count: number; matches: string[] };
  assert.ok(raw.count >= 1 && raw.matches[0].startsWith(`projects/${SESSION}/src/`), `executor must search exactly the directory the normaliser names, got ${JSON.stringify(raw)}`);
});
await check("N3: list_dir over 'src' — normaliser target equals the executor's listed directory", async () => {
  const normalized = readTargetForToolCall('list_dir', { DirectoryPath: 'src' }, SESSION);
  assert.strictEqual(normalized, `projects/${SESSION}/src`);
  const raw = await executeServerTool('list_dir', { DirectoryPath: 'src' }, noopEvent, ctx) as { directory: string };
  assert.strictEqual(`/${normalized as string}`, raw.directory, `executor must list exactly the directory the normaliser names, got ${JSON.stringify(raw)}`);
});
await check('N3: a session write under src/ stales a duplicate grep over src/ (and a repo write does not)', () => {
  const target = readTargetForToolCall('grep_search', { SearchPath: 'src' }, SESSION);
  const mutatedAt = new Map<string, number>();
  mutatedAt.set(normalizeBatchFilePath(`projects/${SESSION}/src/session-marker.ts`, SESSION), 1);
  assert.strictEqual(duplicateReadIsStale(0, target, mutatedAt), true, 'a session-src write after the first grep must stale the duplicate');
  // A write that genuinely lands elsewhere must not stale it: under the
  // new rules a relative 'src/…' spelling in a session turn IS a session
  // write (the executor re-roots it), so the non-staling cases are a
  // write under another session dir of the project and a write to a
  // foreign session — both normalize outside projects/<session>/src/.
  const elsewhere = new Map<string, number>();
  elsewhere.set(normalizeBatchFilePath(`projects/${SESSION}/pages/page.html`, SESSION), 1);
  assert.strictEqual(duplicateReadIsStale(0, target, elsewhere), false, 'a write under pages/ must not stale a src/ grep');
  const foreign = new Map<string, number>();
  foreign.set(normalizeBatchFilePath('projects/other-session/src/x.ts', SESSION), 1);
  assert.strictEqual(duplicateReadIsStale(0, target, foreign), false, 'a write under a foreign session must not stale a src/ grep');
});
await check("N3: multi-segment dir agreement — grep over 'pages' normalises to the session pages/", () => {
  assert.strictEqual(normalizeBatchFilePath('pages', SESSION), `projects/${SESSION}/pages`);
  assert.strictEqual(readTargetForToolCall('grep_search', { SearchPath: 'pages' }, SESSION), `projects/${SESSION}/pages`);
});

// --- N4: fingerprint canonicalisation covers fileEdit ----------------------
console.log('N4: toolCallFingerprint canonicalises fileEdit TargetFile/filePath aliases:');
await check('N4: fileEdit TargetFile vs filePath fingerprint identically', () => {
  const a = toolCallFingerprint({ name: 'fileEdit', args: { TargetFile: 'pages/page.html', TargetContent: 'x', ReplacementContent: 'y' } });
  const b = toolCallFingerprint({ name: 'fileEdit', args: { filePath: 'pages/page.html', TargetContent: 'x', ReplacementContent: 'y' } });
  assert.strictEqual(a, b, 'the same edit under two spellings must fingerprint identically');
});
await check('N4: fileEdit with different content still fingerprints differently', () => {
  assert.notStrictEqual(
    toolCallFingerprint({ name: 'fileEdit', args: { TargetFile: 'pages/page.html', TargetContent: 'x', ReplacementContent: 'y' } }),
    toolCallFingerprint({ name: 'fileEdit', args: { TargetFile: 'pages/page.html', TargetContent: 'x', ReplacementContent: 'z' } }),
  );
  assert.notStrictEqual(
    toolCallFingerprint({ name: 'fileEdit', args: { TargetFile: 'pages/page.html', TargetContent: 'x', ReplacementContent: 'y' } }),
    toolCallFingerprint({ name: 'fileEdit', args: { TargetFile: 'pages/other.html', TargetContent: 'x', ReplacementContent: 'y' } }),
  );
});
await check('N4: canonicalizeToolArgs keeps the primary value when both spellings are present', () => {
  assert.deepStrictEqual(
    canonicalizeToolArgs('fileEdit', { TargetFile: 'a.html', filePath: 'b.html', TargetContent: 'x' }),
    { TargetFile: 'a.html', TargetContent: 'x' },
  );
  assert.deepStrictEqual(
    canonicalizeToolArgs('fileEdit', { filePath: 'a.html', TargetContent: 'x' }),
    { TargetFile: 'a.html', TargetContent: 'x' },
  );
  // The replace_file_content control is unchanged by the fileEdit addition.
  assert.deepStrictEqual(
    canonicalizeToolArgs('replace_file_content', { filePath: 'a.html', TargetContent: 'x' }),
    { TargetFile: 'a.html', TargetContent: 'x' },
  );
});
await check('N4: dedupeToolCalls dedupes the two spellings of the same fileEdit', () => {
  const { unique, duplicates } = dedupeToolCalls(
    [
      { name: 'fileEdit', args: { TargetFile: 'a.html', TargetContent: 'x', ReplacementContent: 'y' } },
      { name: 'fileEdit', args: { filePath: 'a.html', TargetContent: 'x', ReplacementContent: 'y' } },
      { name: 'fileEdit', args: { TargetFile: 'a.html', TargetContent: 'x', ReplacementContent: 'z' } },
    ],
    (c) => toolCallFingerprint(c),
  );
  assert.strictEqual(unique.length, 2);
  assert.strictEqual(duplicates.length, 1);
});

// --- Summary ----------------------------------------------------------------
fs.rmSync(tmpDir, { recursive: true, force: true });
if (failures.length > 0) {
  console.log(`\nTEST-R5-CODERS-FIXES: ${String(checks - failures.length)}/${String(checks)} passed — FAILURES: ${failures.join(', ')}`);
  process.exit(1);
}
console.log(`\nTEST-R5-CODERS-FIXES: ${String(checks)}/${String(checks)} passed.`);
