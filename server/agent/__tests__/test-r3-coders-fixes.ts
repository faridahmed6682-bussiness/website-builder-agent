// Round-3 audit fixes, coders slice (2026-12-03).
//   N1: view_file's bare-string result survives executeToolWithLiveEvents
//       (was narrowed to {} — the model never saw file contents).
//   N2: bare reads re-root into the session like writes (view_file,
//       read_multiple_files, grep_search / find_by_name defaults).
//   N3: the R2 stale-duplicate fix covers read_multiple_files (any
//       listed file) and list_dir (any file under the directory), and
//       read targets normalize WITH the session id now that reads
//       re-root (the R2 no-re-root comment no longer holds).
//   N4: in-batch dedupe canonicalises path-arg spellings
//       (AbsolutePath vs filePath, TargetFile vs filePath,
//       DirectoryPath vs dirPath) before fingerprinting.
//   M3 (reviewer-gate M40): covered by scripts/reviewer-gate-proof.mts
//       case E — a reviewer rejection + no-write fix still triggers the
//       forced post-loop re-verify (index fetched twice).
//
// Run: npx tsx server/agent/__tests__/test-r3-coders-fixes.ts
// No live services: all file work happens in a temp dir.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.SERVER_AUTH_TOKEN = 'r3-test-token';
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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-r3-coders-'));
process.chdir(tmpDir);

const {
  executeToolWithLiveEvents,
  normalizeBatchFilePath,
  readTargetForToolCall,
  duplicateReadIsStale,
} = await import('../apiOrchestrator.ts');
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
const SESSION = 'r3test';
const noopEvent = () => {};
const ctx = { sessionId: SESSION };
fs.mkdirSync(path.join(tmpDir, 'projects', SESSION), { recursive: true });
fs.writeFileSync(path.join(tmpDir, 'projects', SESSION, 'index.html'), '<h1>HELLO-R3-PROJECT</h1>\n<p>session file</p>\n');
fs.writeFileSync(path.join(tmpDir, 'projects', SESSION, 'other.js'), 'const x = "UNIQUE-SESSION";\n');
fs.writeFileSync(path.join(tmpDir, 'index.html'), '<html>ROOT SHELL — not the project</html>\n');
fs.writeFileSync(path.join(tmpDir, 'root-only.txt'), 'const y = "UNIQUE-ROOT";\n');

// --- N1: the wrapper preserves a string tool result -------------------------
console.log('N1: executeToolWithLiveEvents preserves view_file string results:');
await check('N1: view_file through the wrapper returns the file text as content, not {}', async () => {
  const result = await executeToolWithLiveEvents('view_file', { AbsolutePath: `projects/${SESSION}/index.html` }, noopEvent, ctx);
  assert.strictEqual(typeof result.content, 'string', `expected a content string, got ${JSON.stringify(result)}`);
  assert.ok((result.content as string).includes('HELLO-R3-PROJECT'), 'file text must survive to the model message');
  assert.ok((result.content as string).includes('File Path:'), 'view_file header must survive');
});
await check('N1: a record-returning tool is untouched (no content wrapper added)', async () => {
  const result = await executeToolWithLiveEvents('grep_search', { Pattern: 'HELLO-R3-PROJECT', SearchPath: `projects/${SESSION}` }, noopEvent, ctx);
  assert.strictEqual(result.pattern, 'HELLO-R3-PROJECT');
  assert.strictEqual(result.count, 1);
  assert.strictEqual(result.content, undefined);
});
await check('N1: a failing view still returns its { error } record', async () => {
  const result = await executeToolWithLiveEvents('view_file', { AbsolutePath: `projects/${SESSION}/missing.html` }, noopEvent, ctx);
  assert.strictEqual(typeof result.error, 'string');
  assert.ok((result.error as string).includes('missing.html'));
});

// --- N2: bare reads re-root into the session --------------------------------
console.log('N2: bare reads resolve to the session file, like bare writes:');
await check('N2: bare view_file reads the session file, not the repo-root shell', async () => {
  const raw = await executeServerTool('view_file', { filePath: 'index.html' }, noopEvent, ctx);
  assert.strictEqual(typeof raw, 'string');
  assert.ok((raw as string).includes('HELLO-R3-PROJECT'), `bare view returned the wrong file: ${raw as string}`);
  assert.ok(!(raw as string).includes('ROOT SHELL'));
});
await check('N2: bare read_multiple_files reads the session file', async () => {
  const raw = await executeServerTool('read_multiple_files', { FilePaths: ['index.html'] }, noopEvent, ctx) as { count: number; files: Array<{ path: string; content: string }> };
  assert.strictEqual(raw.count, 1);
  assert.strictEqual(raw.files[0].path, `/projects/${SESSION}/index.html`);
  assert.ok(raw.files[0].content.includes('HELLO-R3-PROJECT'));
});
await check('N2: bare grep_search searches the session dir, not the workspace root', async () => {
  const hit = await executeServerTool('grep_search', { Pattern: 'UNIQUE-SESSION' }, noopEvent, ctx) as { count: number; matches: string[] };
  assert.strictEqual(hit.count, 1, `session-only pattern must match once, got ${JSON.stringify(hit)}`);
  const miss = await executeServerTool('grep_search', { Pattern: 'UNIQUE-ROOT' }, noopEvent, ctx) as { count: number; matches: string[] };
  assert.strictEqual(miss.count, 0, `root-only pattern must not match a session-scoped grep, got ${JSON.stringify(miss)}`);
});
await check('N2: bare find_by_name searches the session dir, not the workspace root', async () => {
  const found = await executeServerTool('find_by_name', { Pattern: 'index.html' }, noopEvent, ctx) as { count: number; files: string[] };
  assert.ok(found.files.includes(`projects/${SESSION}/index.html`), `expected the session index.html, got ${JSON.stringify(found)}`);
  assert.ok(!found.files.includes('index.html'), `must not list the repo-root index.html, got ${JSON.stringify(found)}`);
});
await check('N2: no session still means the workspace root (legacy behaviour)', async () => {
  const raw = await executeServerTool('view_file', { filePath: 'index.html' }, noopEvent, {}) as string;
  assert.ok(raw.includes('ROOT SHELL'), `without a session the bare read must stay repo-root: ${raw}`);
});

// --- N3: stale-duplicate coverage for read_multiple_files / list_dir --------
console.log('N3: stale-duplicate detection covers read_multiple_files + list_dir:');
await check("N3: normalizeBatchFilePath('.') is the session dir with a session, '.' without", () => {
  assert.strictEqual(normalizeBatchFilePath('.', 'sess-n3'), 'projects/sess-n3');
  assert.strictEqual(normalizeBatchFilePath('.', undefined), '.');
  assert.strictEqual(normalizeBatchFilePath('projects/sess-n3', 'sess-n3'), 'projects/sess-n3');
  assert.strictEqual(normalizeBatchFilePath('projects/shop.js', 'sess-n3'), 'projects/sess-n3/shop.js');
});
await check('N3: readTargetForToolCall returns the FilePaths list (session-normalized)', () => {
  assert.deepStrictEqual(
    readTargetForToolCall('read_multiple_files', { FilePaths: ['index.html', 'projects/sess-n3/other.js'] }, 'sess-n3'),
    ['projects/sess-n3/index.html', 'projects/sess-n3/other.js'],
  );
  assert.strictEqual(readTargetForToolCall('read_multiple_files', { FilePaths: [] }, 'sess-n3'), null);
  assert.strictEqual(readTargetForToolCall('read_multiple_files', {}, 'sess-n3'), null);
});
await check('N3: readTargetForToolCall returns the list_dir directory (default . re-rooted)', () => {
  assert.strictEqual(readTargetForToolCall('list_dir', { DirectoryPath: 'projects/sess-n3' }, 'sess-n3'), 'projects/sess-n3');
  assert.strictEqual(readTargetForToolCall('list_dir', { dirPath: 'projects/sess-n3/sub' }, 'sess-n3'), 'projects/sess-n3/sub');
  assert.strictEqual(readTargetForToolCall('list_dir', {}, 'sess-n3'), 'projects/sess-n3');
  assert.strictEqual(readTargetForToolCall('list_dir', {}, undefined), '.');
});
await check('N3: read targets normalize WITH the session id now that reads re-root', () => {
  assert.strictEqual(readTargetForToolCall('view_file', { filePath: 'index.html' }, 'sess-n3'), 'projects/sess-n3/index.html');
  assert.strictEqual(readTargetForToolCall('grep_search', { Pattern: 'x' }, 'sess-n3'), 'projects/sess-n3');
  // Without a session the R2 behaviour is unchanged.
  assert.strictEqual(readTargetForToolCall('view_file', { filePath: 'index.html' }), 'index.html');
  assert.strictEqual(readTargetForToolCall('grep_search', { Pattern: 'x' }), '.');
});
await check('N3: duplicateReadIsStale is true when ANY listed file mutated after the first call', () => {
  const target = ['projects/s/a.js', 'projects/s/b.js'];
  assert.strictEqual(duplicateReadIsStale(0, target, new Map([['projects/s/b.js', 1]])), true);
  assert.strictEqual(duplicateReadIsStale(0, target, new Map([['projects/s/c.js', 1]])), false);
  assert.strictEqual(duplicateReadIsStale(0, target, new Map([['projects/s/a.js', 0]])), false);
  assert.strictEqual(duplicateReadIsStale(0, target, new Map()), false);
});
await check('N3: duplicateReadIsStale is true when a file under the listed directory mutated', () => {
  assert.strictEqual(duplicateReadIsStale(0, 'projects/s', new Map([['projects/s/new.html', 1]])), true);
  assert.strictEqual(duplicateReadIsStale(0, 'projects/s', new Map([['projects/s2/new.html', 1]])), false);
  assert.strictEqual(duplicateReadIsStale(0, 'projects/s', new Map([['projects/s/new.html', 0]])), false);
});
await check('N3: a bare read + bare write of the same file compare equal (N2/N3 interaction)', () => {
  const target = readTargetForToolCall('view_file', { filePath: 'index.html' }, 'sess-n3');
  assert.strictEqual(duplicateReadIsStale(0, target, new Map([['projects/sess-n3/index.html', 1]])), true);
});

// --- N4: fingerprint canonicalises path-arg spellings -----------------------
console.log('N4: toolCallFingerprint canonicalises path-arg spellings:');
await check('N4: view_file AbsolutePath vs filePath fingerprint identically', () => {
  const a = toolCallFingerprint({ name: 'view_file', args: { AbsolutePath: 'projects/s/index.html' } });
  const b = toolCallFingerprint({ name: 'view_file', args: { filePath: 'projects/s/index.html' } });
  assert.strictEqual(a, b);
});
await check('N4: write_to_file TargetFile vs filePath fingerprint identically', () => {
  assert.strictEqual(
    toolCallFingerprint({ name: 'write_to_file', args: { TargetFile: 'x.html', CodeContent: 'hi' } }),
    toolCallFingerprint({ name: 'write_to_file', args: { filePath: 'x.html', CodeContent: 'hi' } }),
  );
});
await check('N4: list_dir DirectoryPath vs dirPath fingerprint identically', () => {
  assert.strictEqual(
    toolCallFingerprint({ name: 'list_dir', args: { DirectoryPath: 'projects/s' } }),
    toolCallFingerprint({ name: 'list_dir', args: { dirPath: 'projects/s' } }),
  );
});
await check('N4: different paths, tools and other args still fingerprint differently', () => {
  assert.notStrictEqual(
    toolCallFingerprint({ name: 'view_file', args: { AbsolutePath: 'a.html' } }),
    toolCallFingerprint({ name: 'view_file', args: { AbsolutePath: 'b.html' } }),
  );
  assert.notStrictEqual(
    toolCallFingerprint({ name: 'view_file', args: { AbsolutePath: 'a.html' } }),
    toolCallFingerprint({ name: 'fileRead', args: { AbsolutePath: 'a.html' } }),
  );
  assert.notStrictEqual(
    toolCallFingerprint({ name: 'view_file', args: { AbsolutePath: 'a.html', StartLine: 1 } }),
    toolCallFingerprint({ name: 'view_file', args: { AbsolutePath: 'a.html', StartLine: 5 } }),
  );
});
await check('N4: canonicalizeToolArgs keeps the primary value when both spellings are present', () => {
  assert.deepStrictEqual(
    canonicalizeToolArgs('view_file', { AbsolutePath: 'a.html', filePath: 'b.html' }),
    { AbsolutePath: 'a.html' },
  );
  assert.deepStrictEqual(
    canonicalizeToolArgs('view_file', { filePath: 'a.html', StartLine: 2 }),
    { AbsolutePath: 'a.html', StartLine: 2 },
  );
  assert.deepStrictEqual(canonicalizeToolArgs('grep_search', { Pattern: 'x', SearchPath: 'y' }), { Pattern: 'x', SearchPath: 'y' });
  assert.strictEqual(canonicalizeToolArgs('view_file', 'raw'), 'raw');
});
await check('N4: dedupeToolCalls dedupes the two spellings of the same read', () => {
  const { unique, duplicates } = dedupeToolCalls(
    [
      { name: 'view_file', args: { AbsolutePath: 'x.html' } },
      { name: 'view_file', args: { filePath: 'x.html' } },
      { name: 'view_file', args: { AbsolutePath: 'y.html' } },
    ],
    (c) => toolCallFingerprint(c),
  );
  assert.strictEqual(unique.length, 2);
  assert.strictEqual(duplicates.length, 1);
});

// --- R2-P1-S01: turn-loop audit fixes ---------------------------------------
// M1: the three table-covered file tools re-declared `toolArgs` from the
// raw args, bypassing canonicalization — a lowercase spelling failed
// with a misleading "required" error. M2: find_by_name / ast_grep_*
// slots were missing from the table entirely.
console.log('R2-P1-S01-M1/M2: lowercase spellings canonicalize + execute:');
await check('R2-P1-S01-M1: read_multiple_files({filePaths}) reads the session file', async () => {
  const raw = await executeServerTool('read_multiple_files', { filePaths: ['index.html'] }, noopEvent, ctx) as { count: number; files: Array<{ path: string; content: string }> };
  assert.strictEqual(raw.count, 1);
  assert.ok(raw.files[0].content.includes('HELLO-R3-PROJECT'), `lowercase filePaths must read the file, got ${JSON.stringify(raw)}`);
});
await check('R2-P1-S01-M1: compute_file_diff({filePath, proposedContent}) diffs the session file', async () => {
  const raw = await executeServerTool('compute_file_diff', { filePath: 'index.html', proposedContent: '<h1>DIFFERENT</h1>\n' }, noopEvent, ctx) as { file?: string; diff?: string; error?: string };
  assert.strictEqual(raw.error, undefined, `lowercase filePath must not fail, got ${JSON.stringify(raw)}`);
  assert.strictEqual(raw.file, `/projects/${SESSION}/index.html`);
  assert.ok(typeof raw.diff === 'string' && raw.diff.includes('DIFFERENT'), `diff must show the proposed content, got ${JSON.stringify(raw)}`);
});
await check('R2-P1-S01-M1: debug_error_analysis({filePath, errorMessage}) previews the session file', async () => {
  const raw = await executeServerTool('debug_error_analysis', { filePath: 'index.html', errorMessage: 'Something broke in index.html' }, noopEvent, ctx) as { reportedError?: string | null; filePreview?: string | null };
  assert.strictEqual(raw.reportedError, 'Something broke in index.html');
  assert.ok(typeof raw.filePreview === 'string' && raw.filePreview.includes('HELLO-R3-PROJECT'), `lowercase filePath must preview the session file, got ${JSON.stringify(raw)}`);
});
await check('R2-P1-S01-M1/M2: canonicalizeToolArgs covers the three tools + the search tools', () => {
  assert.deepStrictEqual(
    canonicalizeToolArgs('read_multiple_files', { filePaths: ['a.html'] }),
    { FilePaths: ['a.html'] },
  );
  assert.deepStrictEqual(
    canonicalizeToolArgs('compute_file_diff', { filePath: 'a.html', proposedContent: 'x' }),
    { TargetFile: 'a.html', ProposedContent: 'x' },
  );
  assert.deepStrictEqual(
    canonicalizeToolArgs('debug_error_analysis', { filePath: 'a.html', errorMessage: 'boom' }),
    { TargetFile: 'a.html', ErrorMessage: 'boom' },
  );
  assert.deepStrictEqual(
    canonicalizeToolArgs('find_by_name', { pattern: '*.tsx', searchDirectory: 'src' }),
    { Pattern: '*.tsx', SearchDirectory: 'src' },
  );
  assert.deepStrictEqual(
    canonicalizeToolArgs('ast_grep_search', { pattern: 'oldName', language: 'ts', searchPath: 'src' }),
    { Pattern: 'oldName', SearchPath: 'src', Language: 'ts' },
  );
  assert.deepStrictEqual(
    canonicalizeToolArgs('ast_grep_rewrite', { pattern: 'oldName', rewrite: 'newName' }),
    { Pattern: 'oldName', Rewrite: 'newName' },
  );
});
await check('R2-P1-S01-M2: find_by_name({pattern}) finds the session file', async () => {
  const found = await executeServerTool('find_by_name', { pattern: 'index.html' }, noopEvent, ctx) as { count: number; files: string[]; error?: string };
  assert.strictEqual(found.error, undefined, `lowercase pattern must not fail, got ${JSON.stringify(found)}`);
  assert.ok(found.files.includes(`projects/${SESSION}/index.html`), `expected the session index.html, got ${JSON.stringify(found)}`);
});
await check('R2-P1-S01-M2: ast_grep_search({pattern}) never fails with "Pattern is required"', async () => {
  const r = await executeServerTool('ast_grep_search', { pattern: 'HELLO-R3-PROJECT', searchPath: `projects/${SESSION}` }, noopEvent, ctx) as Record<string, unknown>;
  assert.notStrictEqual(r.error, 'Pattern is required', `lowercase pattern must reach the tool, got ${JSON.stringify(r)}`);
});
await check('R2-P1-S01-M2: ast_grep_rewrite({pattern, rewrite}) never fails with a "required" error', async () => {
  const r = await executeServerTool('ast_grep_rewrite', { pattern: 'NO_SUCH_SYMBOL_XYZ', rewrite: 'newName', searchPath: `projects/${SESSION}` }, noopEvent, ctx) as Record<string, unknown>;
  assert.notStrictEqual(r.error, 'Pattern is required');
  assert.notStrictEqual(r.error, 'Rewrite is required');
});

// M3/M4: `text` SSE events are cumulative snapshots, not deltas —
// appending every event garbled the fallback text (chatTurnRunner)
// and EVERY background job summary (runJobTurn in server.ts).
// These are source-level guards: the runners need the full
// orchestrator to execute, so the regression check is that the
// accumulation is a replace (latest snapshot wins) and runJobTurn
// prefers the `done` event's fullText.
await check('R2-P1-S01-M3/M4: text accumulation replaces the latest snapshot, never appends', () => {
  const runnerSrc = fs.readFileSync(new URL('../chatTurnRunner.ts', import.meta.url), 'utf-8');
  assert.ok(runnerSrc.includes('textPrefix = event.text.slice(0, TEXT_MAX_CHARS)'), 'chatTurnRunner must keep the latest text event');
  assert.ok(!runnerSrc.includes('textPrefix += event.text'), 'chatTurnRunner must not append text events');
  const serverSrc = fs.readFileSync(new URL('../../../server.ts', import.meta.url), 'utf-8');
  const jobAt = serverSrc.indexOf('async function runJobTurn');
  assert.ok(jobAt !== -1, 'runJobTurn must exist');
  const jobBlock = serverSrc.slice(jobAt, serverSrc.indexOf('handleOrchestratedChat({ messages:', jobAt));
  assert.ok(jobBlock.includes('summary = ev.text.slice(0, SUMMARY_MAX_CHARS)'), 'runJobTurn must keep the latest text event');
  assert.ok(!jobBlock.includes('summary += ev.text'), 'runJobTurn must not append text events');
  assert.ok(jobBlock.includes("doneText = ev.fullText.slice(0, SUMMARY_MAX_CHARS)"), 'runJobTurn must prefer the done fullText');
  assert.ok(jobBlock.includes("(doneText ?? summary) || 'Job finished.'"), 'runJobTurn must resolve with doneText ?? summary');
});

// --- Summary ----------------------------------------------------------------
fs.rmSync(tmpDir, { recursive: true, force: true });
if (failures.length > 0) {
  console.log(`\nTEST-R3-CODERS-FIXES: ${String(checks - failures.length)}/${String(checks)} passed — FAILURES: ${failures.join(', ')}`);
  process.exit(1);
}
console.log(`\nTEST-R3-CODERS-FIXES: ${String(checks)}/${String(checks)} passed.`);
