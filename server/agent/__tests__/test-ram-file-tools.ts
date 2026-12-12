// RAM Wave2 S16 — model file-tool caps (R11 F1/F2, R06 finding 4).
// view_file: stat cap + streamed ranged window for over-cap files (the
// requested 160 lines without a whole-file read/split); read_multiple_files:
// sequential per-file + total byte caps; replace/multi_replace: size cap
// with a clear tool error, file untouched; grep_search/find_by_name:
// streaming spawn killed after N KEPT results, filter-first semantics and
// node_modules/.git exclusion preserved. Normal files: byte-identical
// tool results.
//
// Run: npx tsx server/agent/__tests__/test-ram-file-tools.ts  (exit 0 = pass)
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-ram-file-tools-'));
const proj = path.join(tmp, 'projects', 'session_test');
await fs.mkdir(proj, { recursive: true });
process.chdir(tmp);

for (const k of ['GEMINI_API_KEYS', 'GROQ_API_KEYS', 'OPENROUTER_API_KEYS', 'GITHUB_TOKEN', 'RENDER_API_KEY', 'FIREBASE_SERVICE_ACCOUNT_JSON', 'AGENT_FIRESTORE_UID']) {
  process.env[k] = '';
}

const {
  executeServerTool,
  FILE_TOOL_VIEW_WHOLE_MAX_BYTES,
  FILE_TOOL_MULTI_PER_FILE_MAX_BYTES,
  FILE_TOOL_MULTI_TOTAL_MAX_BYTES,
  FILE_TOOL_EDIT_MAX_BYTES,
} = await import('../geminiService.ts');

type ToolResult = Record<string, unknown>;
async function tool(name: string, args: Record<string, unknown>): Promise<unknown> {
  return executeServerTool(name, args, () => {}, { sessionId: 'session_test' });
}
async function toolObj(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const out = await tool(name, args);
  if (!out || typeof out !== 'object') throw new Error(`${name} returned non-object: ${String(out)}`);
  return out as ToolResult;
}
function errText(r: ToolResult): string {
  return typeof r.error === 'string' ? r.error : '';
}

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL: ${name}: ${msg}`);
  }
}

// --- view_file: normal files unchanged -------------------------------------
await check('view normal small file is byte-identical', async () => {
  await fs.writeFile(path.join(proj, 'small.txt'), 'alpha\nbeta\n', 'utf-8');
  const out = await tool('view_file', { AbsolutePath: 'small.txt' });
  assert.equal(out, 'File Path: /projects/session_test/small.txt\nTotal Lines: 3\nShowing lines 1 to 3\n1: alpha\n2: beta\n3: ');
});

await check('view normal 200-line file still defaults to 160 + more-note', async () => {
  const lines = Array.from({ length: 200 }, (_, i) => `row-${String(i + 1)}`);
  await fs.writeFile(path.join(proj, 'rows.txt'), lines.join('\n'), 'utf-8');
  const out = String(await tool('view_file', { AbsolutePath: 'rows.txt' }));
  assert.ok(out.includes('Total Lines: 200\nShowing lines 1 to 160\n'), out.slice(0, 200));
  assert.ok(out.includes('\n160: row-160'), 'last shown line');
  assert.ok(!out.includes('161: row-161'), 'line 161 must not be shown');
  assert.ok(out.endsWith('[... 40 more lines — pass StartLine/EndLine to read specific ranges]'), out.slice(-120));
});

// --- view_file: huge file streams a window ---------------------------------
const HUGE_LINES = 30_000;
await fs.writeFile(
  path.join(proj, 'huge.txt'),
  Array.from({ length: HUGE_LINES }, (_, i) => `line-${String(i + 1)} ${'x'.repeat(40)}`).join('\n') + '\n',
  'utf-8',
);
const hugeSize = (await fs.stat(path.join(proj, 'huge.txt'))).size;
assert.ok(hugeSize > FILE_TOOL_VIEW_WHOLE_MAX_BYTES, `fixture must exceed the whole-read cap (${String(hugeSize)})`);

await check('view huge file returns the default 160-line window + exact total', async () => {
  const out = String(await tool('view_file', { AbsolutePath: 'huge.txt' }));
  assert.ok(out.includes(`Total Lines: ${String(HUGE_LINES + 1)}\nShowing lines 1 to 160\n`), out.slice(0, 200));
  assert.ok(out.includes('\n160: line-160 '), 'window end line');
  assert.ok(!out.includes('161: line-161'), 'line 161 must not be shown');
  assert.ok(out.includes(`[... ${String(HUGE_LINES + 1 - 160)} more lines`), 'more-note count');
  assert.ok(out.length < 20_000, `window result must stay small, got ${String(out.length)} chars`);
});

await check('view huge file honours an explicit StartLine/EndLine range', async () => {
  const out = String(await tool('view_file', { AbsolutePath: 'huge.txt', StartLine: 29_990, EndLine: 30_000 }));
  assert.ok(out.includes('Showing lines 29990 to 30000\n'), out.slice(0, 200));
  assert.ok(out.includes('\n29990: line-29990 '), 'range start');
  assert.ok(out.includes('\n30000: line-30000 '), 'range end');
  assert.ok(!out.includes('29989: line-29989'), 'before-range line leaked');
  assert.ok(out.includes('[... 1 more lines'), 'trailing empty line counted');
});

await check('view huge file with StartLine only shows 160 lines from there', async () => {
  const out = String(await tool('view_file', { AbsolutePath: 'huge.txt', StartLine: 1_000 }));
  assert.ok(out.includes('Showing lines 1000 to 1159\n'), out.slice(0, 200));
  assert.ok(out.includes('\n1159: line-1159 '), 'window end');
  assert.ok(!out.includes('1160: line-1160'), 'past-window line leaked');
});

await check('view huge file caps an over-wide explicit range', async () => {
  const out = String(await tool('view_file', { AbsolutePath: 'huge.txt', StartLine: 1, EndLine: HUGE_LINES }));
  assert.ok(out.includes('Showing lines 1 to 400\n'), out.slice(0, 200));
  assert.ok(!out.includes('401: line-401'), 'past-cap line leaked');
});

await check('view huge one-line (minified) file truncates the line, bounded result', async () => {
  await fs.writeFile(path.join(proj, 'minified.js'), 'y'.repeat(1_500_000), 'utf-8');
  const out = String(await tool('view_file', { AbsolutePath: 'minified.js' }));
  assert.ok(out.includes('Total Lines: 1\nShowing lines 1 to 1\n1: '), out.slice(0, 200));
  assert.ok(out.includes('…[line truncated]'), 'truncation marker');
  assert.ok(out.length < 3_000, `result must stay bounded, got ${String(out.length)} chars`);
});

// --- read_multiple_files: normal unchanged, caps enforced ------------------
await check('read_multiple normal files unchanged', async () => {
  await fs.writeFile(path.join(proj, 'a.txt'), 'one\ntwo\n', 'utf-8');
  await fs.writeFile(path.join(proj, 'b.txt'), 'three', 'utf-8');
  const r = await toolObj('read_multiple_files', { FilePaths: ['a.txt', 'b.txt'] });
  assert.equal(r.count, 2);
  const files = r.files as Array<Record<string, unknown>>;
  assert.deepEqual(files[0], { path: '/projects/session_test/a.txt', totalLines: 3, content: 'one\ntwo\n' });
  assert.deepEqual(files[1], { path: '/projects/session_test/b.txt', totalLines: 1, content: 'three' });
});

await check('read_multiple per-file cap: huge file errors, sibling still read', async () => {
  const r = await toolObj('read_multiple_files', { FilePaths: ['huge.txt', 'a.txt'] });
  const files = r.files as Array<Record<string, unknown>>;
  assert.ok(errText(files[0]).includes('too large') && errText(files[0]).includes(String(FILE_TOOL_MULTI_PER_FILE_MAX_BYTES)), JSON.stringify(files[0]));
  assert.ok(errText(files[0]).includes('view_file'), 'error redirects to ranged view');
  assert.equal(files[1].content, 'one\ntwo\n');
});

await check('read_multiple total cap: third 900 KB file refused', async () => {
  const chunk = 'z'.repeat(900_000);
  for (const n of ['t1.txt', 't2.txt', 't3.txt']) await fs.writeFile(path.join(proj, n), chunk, 'utf-8');
  assert.ok(900_000 < FILE_TOOL_MULTI_PER_FILE_MAX_BYTES && 3 * 900_000 > FILE_TOOL_MULTI_TOTAL_MAX_BYTES, 'fixture vs caps');
  const r = await toolObj('read_multiple_files', { FilePaths: ['t1.txt', 't2.txt', 't3.txt'] });
  const files = r.files as Array<Record<string, unknown>>;
  assert.equal(typeof files[0].content, 'string', JSON.stringify(files[0]).slice(0, 200));
  assert.equal(typeof files[1].content, 'string', JSON.stringify(files[1]).slice(0, 200));
  assert.ok(errText(files[2]).includes('total size cap'), JSON.stringify(files[2]));
});

// --- replace / multi_replace: cap + normal unchanged -----------------------
await check('replace normal file still edits', async () => {
  await fs.writeFile(path.join(proj, 'edit.txt'), 'hello world\n', 'utf-8');
  const r = await toolObj('replace_file_content', { TargetFile: 'edit.txt', TargetContent: 'world', ReplacementContent: 'there' });
  assert.equal(r.success, true, JSON.stringify(r));
  assert.equal(await fs.readFile(path.join(proj, 'edit.txt'), 'utf-8'), 'hello there\n');
});

await check('replace over-cap file refused with clear error, file untouched', async () => {
  const big = `needle\n${'q'.repeat(FILE_TOOL_EDIT_MAX_BYTES + 100_000)}\n`;
  await fs.writeFile(path.join(proj, 'big-edit.txt'), big, 'utf-8');
  const before = await fs.stat(path.join(proj, 'big-edit.txt'));
  const r = await toolObj('replace_file_content', { TargetFile: 'big-edit.txt', TargetContent: 'needle', ReplacementContent: 'pin' });
  assert.ok(errText(r).includes('too large') && errText(r).includes(String(FILE_TOOL_EDIT_MAX_BYTES)), JSON.stringify(r));
  const after = await fs.stat(path.join(proj, 'big-edit.txt'));
  assert.equal(after.size, before.size, 'file must be untouched');
  const head = (await fs.readFile(path.join(proj, 'big-edit.txt'), 'utf-8')).slice(0, 7);
  assert.equal(head, 'needle\n');
});

await check('multi_replace over-cap file refused, file untouched', async () => {
  const before = await fs.stat(path.join(proj, 'big-edit.txt'));
  const r = await toolObj('multi_replace_file_content', {
    TargetFile: 'big-edit.txt',
    ReplacementChunks: [{ TargetContent: 'needle', ReplacementContent: 'pin' }],
  });
  assert.ok(errText(r).includes('too large') && errText(r).includes(String(FILE_TOOL_EDIT_MAX_BYTES)), JSON.stringify(r));
  assert.equal((await fs.stat(path.join(proj, 'big-edit.txt'))).size, before.size, 'file must be untouched');
});

// --- grep_search: streaming, filter-first, exclusions ----------------------
const grepDir = path.join(proj, 'grepfix');
await fs.mkdir(path.join(grepDir, 'node_modules', 'pkg'), { recursive: true });
await fs.mkdir(path.join(grepDir, '.git'), { recursive: true });
await fs.mkdir(path.join(grepDir, 'dist'), { recursive: true });
await fs.writeFile(path.join(grepDir, 'allowed.txt'), Array.from({ length: 40 }, (_, i) => `S16MARKER allowed ${String(i)}`).join('\n') + '\n', 'utf-8');
await fs.writeFile(path.join(grepDir, '.env'), Array.from({ length: 50 }, (_, i) => `S16MARKER secret ${String(i)}`).join('\n') + '\n', 'utf-8');
await fs.writeFile(path.join(grepDir, 'node_modules', 'pkg', 'n.txt'), 'S16MARKER in node_modules\n', 'utf-8');
await fs.writeFile(path.join(grepDir, '.git', 'g.txt'), 'S16MARKER in git\n', 'utf-8');
await fs.writeFile(path.join(grepDir, 'dist', 'd.txt'), 'S16MARKER in dist\n', 'utf-8');
await fs.writeFile(path.join(grepDir, 'bin.dat'), Buffer.concat([Buffer.from('S16BINMARKER'), Buffer.from([0, 1, 2, 0]), Buffer.from('S16MARKER binary\n')]));

await check('grep returns first 30 KEPT matches (secret/excluded filtered first)', async () => {
  const r = await toolObj('grep_search', { Pattern: 'S16MARKER', SearchPath: 'grepfix' });
  assert.equal(r.count, 30, JSON.stringify(r).slice(0, 300));
  const matches = r.matches as string[];
  assert.ok(matches.every((m) => m.includes('allowed.txt')), `only allowed.txt matches may be kept: ${matches.join(' | ')}`);
  assert.ok(!JSON.stringify(matches).includes('secret'), 'secret file content leaked');
});

await check('grep skips binary files (-I)', async () => {
  const r = await toolObj('grep_search', { Pattern: 'S16BINMARKER', SearchPath: 'grepfix' });
  assert.equal(r.count, 0, JSON.stringify(r));
  assert.deepEqual(r.matches, []);
});

await check('grep no match and bad pattern keep their shapes', async () => {
  const none = await toolObj('grep_search', { Pattern: 'S16NOSUCHMARKER', SearchPath: 'grepfix' });
  assert.deepEqual({ count: none.count, matches: none.matches }, { count: 0, matches: [] });
  const bad = await toolObj('grep_search', { Pattern: '[', SearchPath: 'grepfix' });
  assert.ok(errText(bad).length > 0, JSON.stringify(bad));
  assert.deepEqual(bad.matches, []);
});

// --- find_by_name: streaming, prune exclusions -----------------------------
const findDir = path.join(proj, 'findfix');
await fs.mkdir(path.join(findDir, 'node_modules'), { recursive: true });
await fs.mkdir(path.join(findDir, '.git'), { recursive: true });
await fs.mkdir(path.join(findDir, 'dist'), { recursive: true });
for (let i = 0; i < 150; i += 1) {
  await fs.writeFile(path.join(findDir, `f${String(i).padStart(3, '0')}.txt`), 'x', 'utf-8');
}
await fs.writeFile(path.join(findDir, 'node_modules', 'f999.txt'), 'x', 'utf-8');
await fs.writeFile(path.join(findDir, '.git', 'f998.txt'), 'x', 'utf-8');
await fs.writeFile(path.join(findDir, 'dist', 'f997.txt'), 'x', 'utf-8');

await check('find returns 100 kept results, node_modules/.git/dist pruned', async () => {
  const r = await toolObj('find_by_name', { Pattern: 'f*.txt', SearchDirectory: 'findfix' });
  assert.equal(r.count, 100, JSON.stringify(r).slice(0, 300));
  const files = r.files as string[];
  assert.ok(files.every((f) => !f.includes('node_modules') && !f.includes('.git') && !f.includes('dist')), files.join(' | '));
});

await check('find specific pattern still finds the one file', async () => {
  const r = await toolObj('find_by_name', { Pattern: 'f149.txt', SearchDirectory: 'findfix' });
  assert.equal(r.count, 1, JSON.stringify(r));
  assert.ok((r.files as string[])[0].endsWith('findfix/f149.txt'), JSON.stringify(r.files));
});

await check('find still returns an excluded dir itself, and searches inside it when explicit', async () => {
  const dirItself = await toolObj('find_by_name', { Pattern: 'dist', SearchDirectory: 'findfix' });
  assert.equal(dirItself.count, 1, JSON.stringify(dirItself));
  assert.ok((dirItself.files as string[])[0].endsWith('findfix/dist'), JSON.stringify(dirItself.files));
  const inside = await toolObj('find_by_name', { Pattern: 'f997.txt', SearchDirectory: 'findfix/dist' });
  assert.equal(inside.count, 1, JSON.stringify(inside));
});

await check('read_multiple missing file keeps the original read error', async () => {
  const r = await toolObj('read_multiple_files', { FilePaths: ['no-such-file.txt'] });
  const files = r.files as Array<Record<string, unknown>>;
  assert.ok(errText(files[0]).includes('ENOENT') && errText(files[0]).includes('open'), JSON.stringify(files[0]));
});

console.log(`test-ram-file-tools: ${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length > 0) {
  for (const f of failures) console.log(`  FAIL: ${f}`);
  process.exit(1);
}
await fs.rm(tmp, { recursive: true, force: true });
