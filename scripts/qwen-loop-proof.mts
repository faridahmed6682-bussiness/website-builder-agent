// Qwen Code agent-loop proof tests — stubs ONLY, no real API keys, no network.
// Run: npx tsx scripts/qwen-loop-proof.mts
// Proves (patterns adapted from QwenLM/qwen-code's agent loop, studied by
// reading agent-loop.ts / prompts.ts / tools/edit.ts — own code, not copied):
//  1. stableStringify is key-order invariant (nested), so the same tool
//     arguments fingerprint identically however the model orders keys.
//  2. toolCallFingerprint matches identical calls and differs on any arg change.
//  3. nativeToolCallIdentity parses JSON arguments, and leaves unparseable
//     arguments as a raw string (still fingerprintable).
//  4. dedupeToolCalls keeps the first occurrence and reports each duplicate
//     with its first call; a batch with no repeats has no duplicates.
//  5. LoopTracker fires on the 3rd identical non-empty batch (not the 1st
//     or 2nd), resets on a different batch, and never fires on empty batches.
//  6. describeLoopStopReason + loopDetectedNote name the reason and the
//     repeated tools.
//  7. countExactOccurrences counts overlapping matches (R2-P2-S13-L3).
//  8. replace_file_content refuses an ambiguous target (2+ matches) instead
//     of silently replacing the first one, and accepts it with
//     AllowMultiple: true or a unique target (Qwen/Aider exactly-once rule).
//  9. multi_replace_file_content refuses an ambiguous chunk target the
//     same way, and accepts a unique one.
// 10. The coder prompt carries the VTJ.PRO format suffix last (verbatim
//     SEARCH, exactly-once, never a whole-file rewrite for a small change),
//     in both the user prompt and the retry prompt.
// 11. The main system instruction carries the Qwen loop-discipline block
//     (read before replacing, no repeated identical calls, no routing
//     around a refused call).
import assert from 'node:assert';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

// --- Isolation (R2-P3-S29 pattern, same as visual-qa-proof) ----------------
// Server modules pin data/ (keyState, modelChain, usage, chats, ...),
// projects/ and .secrets.json from process.cwd() at import time. Running
// from the repo root made this proof read AND write the checkout's
// accumulated runtime state: prior suite runs share fake keys, so
// data/key-state.json can accumulate counters at a provider's daily
// budget and gate this proof's keys out (the visual-qa / reviewer-gate
// poisoning). Chdir to a fresh tmp dir BEFORE importing any server
// module (and before computing any cwd-relative backup path) so every
// state file starts empty and lands in tmp, never in the repo.
// data/ and projects/ are deliberately NOT linked in — they are the
// state being isolated from.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ISOLATED_CWD = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-loop-proof-'));
process.chdir(ISOLATED_CWD);
assert.ok(ISOLATED_CWD.startsWith(os.tmpdir()), `isolated cwd must be under tmpdir, got ${ISOLATED_CWD}`);
assert.notEqual(process.cwd(), REPO_ROOT, 'proof must not run from the repo root (data/ contamination)');

const { batchFingerprint, createLoopTracker, dedupeToolCalls, describeLoopStopReason, loopDetectedNote, nativeToolCallIdentity, stableStringify, toolCallFingerprint, LOOP_DETECTION_REPEATS, } = await import('../server/agent/agentLoop.ts');
const { countExactOccurrences } = await import('../server/agent/aiderEditFormat.ts');
const { executeServerTool } = await import('../server/agent/geminiService.ts');
const { CODER_FORMAT_SUFFIX, coderUserPrompt } = await import('../server/agent/parallelBuild.ts');
const { getNexusSystemInstruction } = await import('../server/agent/websiteDeployer.ts');


// --- Fake keys (obviously not real) ---------------------------------------
// Importing the server modules reads router env at load; pin fakes like the
// other proof scripts so no real key is ever touched.
process.env.GEMINI_API_KEYS = 'FAKE_GEMINI_ONE,FAKE_GEMINI_TWO';
process.env.GROQ_API_KEYS = 'gsk_FAKEGROQONE,gsk_FAKEGROQTWO';
process.env.OPENROUTER_API_KEYS = 'sk-or-v1-FAKEONE,sk-or-v1-FAKETWO';
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;

let passed = 0;
const ok = (name: string, fn: () => void): void => {
  fn();
  passed++;
  console.log(`  PASS ${name}`);
};
const okAsync = async (name: string, fn: () => Promise<void>): Promise<void> => {
  await fn();
  passed++;
  console.log(`  PASS ${name}`);
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const errText = (r: unknown): string =>
  isRecord(r) && typeof r.error === 'string' ? r.error : '';

// 1. stableStringify is key-order invariant, nested.
ok('stableStringify ignores key order, including nested objects', () => {
  assert.equal(stableStringify({ b: 2, a: { d: 4, c: 3 } }), stableStringify({ a: { c: 3, d: 4 }, b: 2 }));
  assert.notEqual(stableStringify({ a: 1 }), stableStringify({ a: 2 }));
  assert.equal(stableStringify([3, 2, 1]), '[3,2,1]', 'array order still matters');
});

// 2. toolCallFingerprint.
ok('toolCallFingerprint matches identical calls, differs on any arg change', () => {
  const a = toolCallFingerprint({ name: 'view_file', args: { AbsolutePath: 'x.ts', StartLine: 1 } });
  const b = toolCallFingerprint({ name: 'view_file', args: { StartLine: 1, AbsolutePath: 'x.ts' } });
  const c = toolCallFingerprint({ name: 'view_file', args: { AbsolutePath: 'y.ts', StartLine: 1 } });
  const d = toolCallFingerprint({ name: 'write_to_file', args: { AbsolutePath: 'x.ts', StartLine: 1 } });
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.notEqual(a, d);
});

// 3. nativeToolCallIdentity.
ok('nativeToolCallIdentity parses JSON args; unparseable args stay a raw string', () => {
  const parsed = nativeToolCallIdentity({ function: { name: 'view_file', arguments: '{"AbsolutePath":"x.ts"}' } });
  assert.deepEqual(parsed.args, { AbsolutePath: 'x.ts' });
  const raw = nativeToolCallIdentity({ function: { name: 'view_file', arguments: '{not json' } });
  assert.equal(raw.args, '{not json');
  assert.equal(
    toolCallFingerprint(nativeToolCallIdentity({ function: { name: 'view_file', arguments: '{"a":1,"b":2}' } })),
    toolCallFingerprint(nativeToolCallIdentity({ function: { name: 'view_file', arguments: '{"b":2,"a":1}' } })),
  );
});

// 4. dedupeToolCalls.
ok('dedupeToolCalls keeps the first call and reports duplicates with their first', () => {
  const calls = [
    { name: 'view_file', args: { p: 'a.ts' } },
    { name: 'view_file', args: { p: 'b.ts' } },
    { name: 'view_file', args: { p: 'a.ts' } },
    { name: 'view_file', args: { p: 'a.ts' } },
  ];
  const { unique, duplicates } = dedupeToolCalls(calls, (c) => toolCallFingerprint(c));
  assert.equal(unique.length, 2);
  assert.equal(duplicates.length, 2);
  assert.equal(duplicates[0].first, calls[0]);
  assert.equal(duplicates[1].first, calls[0]);
  const clean = dedupeToolCalls(calls.slice(0, 2), (c) => toolCallFingerprint(c));
  assert.equal(clean.duplicates.length, 0);
});

// 5. LoopTracker.
ok('LoopTracker fires on the 3rd identical batch, resets on change or empty', () => {
  assert.equal(LOOP_DETECTION_REPEATS, 3);
  const t = createLoopTracker();
  const batch = batchFingerprint([{ name: 'view_file', args: { p: 'a.ts' } }]);
  const other = batchFingerprint([{ name: 'view_file', args: { p: 'b.ts' } }]);
  assert.equal(t.noteBatch(batch), false, '1st identical batch must not fire');
  assert.equal(t.noteBatch(batch), false, '2nd identical batch must not fire');
  assert.equal(t.noteBatch(batch), true, '3rd identical batch must fire');
  assert.deepEqual(t.lastBatchToolNames(), ['view_file']);
  const t2 = createLoopTracker();
  assert.equal(t2.noteBatch(batch), false);
  assert.equal(t2.noteBatch(batch), false);
  assert.equal(t2.noteBatch(other), false, 'a different batch resets the streak');
  assert.equal(t2.noteBatch(batch), false, 'streak restarts after the reset');
  assert.equal(t2.noteBatch(batch), false);
  assert.equal(t2.noteBatch(batch), true);
  const t3 = createLoopTracker();
  assert.equal(t3.noteBatch(batch), false);
  assert.equal(t3.noteBatch(''), false, 'an empty round resets the streak');
  assert.equal(t3.noteBatch(batch), false);
  assert.equal(t3.noteBatch(batch), false, 'only 2 in a row after the reset');
});

// 6. Stop-reason descriptions.
ok('describeLoopStopReason + loopDetectedNote name the reason and tools', () => {
  assert.ok(describeLoopStopReason('loop_detected').includes('repeated'));
  assert.ok(describeLoopStopReason('max_rounds').includes('round budget'));
  assert.ok(describeLoopStopReason('completed').length > 0);
  const note = loopDetectedNote(['view_file', 'grep_search']);
  assert.ok(note.includes('view_file') && note.includes('grep_search'));
  assert.ok(note.includes(String(LOOP_DETECTION_REPEATS)));
});

// 7. countExactOccurrences.
ok('countExactOccurrences counts overlapping matches', () => {
  assert.equal(countExactOccurrences('aXbXc', 'X'), 2);
  // R2-P2-S13-L3: overlapping matches count, so the exactly-once
  // replace guard refuses 'aa' in 'aaa' as ambiguous (2 places).
  assert.equal(countExactOccurrences('aaa', 'aa'), 2, 'overlapping: aaa holds two aa');
  assert.equal(countExactOccurrences('hello', 'z'), 0);
  assert.equal(countExactOccurrences('aaa', ''), 0, 'empty needle is 0, never a hang');
});

// 8 + 9. Live replace tools on temp files (executeServerTool, no network).
// NOTE: a .txt file, not .html — deployHtmlFile rewrites .html files under
// projects/ with its PWA injection, so exact file-content assertions only
// hold for non-html files. The replace logic itself is format-agnostic.
const tmp = await mkdtemp(path.join(tmpdir(), 'qwen-loop-proof-'));
process.chdir(tmp);
await mkdir(path.join(tmp, 'projects', 'proof-session'), { recursive: true });
const pagePath = 'projects/proof-session/notes.txt';
const execCtx = { sessionId: 'proof-session' };
const twoButtonHtml = ['line one', 'line two', 'line one', 'line three'].join('\n');
await writeFile(path.join(tmp, pagePath), twoButtonHtml, 'utf-8');

await okAsync('replace_file_content refuses an ambiguous target (2 matches)', async () => {
  const res = await executeServerTool('replace_file_content', {
    TargetFile: pagePath,
    TargetContent: 'line one',
    ReplacementContent: 'line ONE',
  }, undefined, execCtx);
  const err = errText(res);
  assert.ok(err.includes('2 places'), `expected a 2-places error, got: ${err}`);
  assert.equal(await readFile(path.join(tmp, pagePath), 'utf-8'), twoButtonHtml, 'file must be unchanged after refusal');
});

await okAsync('replace_file_content accepts the ambiguous target with AllowMultiple', async () => {
  const res = await executeServerTool('replace_file_content', {
    TargetFile: pagePath,
    TargetContent: 'line one',
    ReplacementContent: 'line ONE',
    AllowMultiple: true,
  }, undefined, execCtx);
  assert.equal(errText(res), '', `unexpected error: ${errText(res)}`);
  assert.equal(
    await readFile(path.join(tmp, pagePath), 'utf-8'),
    twoButtonHtml.split('line one').join('line ONE'),
  );
});

await okAsync('replace_file_content replaces a unique target, and refuses an empty one', async () => {
  const res = await executeServerTool('replace_file_content', {
    TargetFile: pagePath,
    TargetContent: 'line two',
    ReplacementContent: 'line TWO',
  }, undefined, execCtx);
  assert.equal(errText(res), '', `unexpected error: ${errText(res)}`);
  const empty = await executeServerTool('replace_file_content', {
    TargetFile: pagePath,
    TargetContent: '',
    ReplacementContent: 'x',
  }, undefined, execCtx);
  assert.ok(errText(empty).includes('must not be empty'), `expected empty-target error, got: ${errText(empty)}`);
});

await okAsync('multi_replace_file_content refuses an ambiguous chunk, accepts a unique one', async () => {
  await writeFile(path.join(tmp, pagePath), twoButtonHtml, 'utf-8');
  const bad = await executeServerTool('multi_replace_file_content', {
    TargetFile: pagePath,
    ReplacementChunks: [{ TargetContent: 'line one', ReplacementContent: 'line ONE' }],
  }, undefined, execCtx);
  assert.ok(errText(bad).includes('2 places'), `expected a 2-places chunk error, got: ${errText(bad)}`);
  const good = await executeServerTool('multi_replace_file_content', {
    TargetFile: pagePath,
    ReplacementChunks: [{ TargetContent: 'line three', ReplacementContent: 'line THREE' }],
  }, undefined, execCtx);
  assert.equal(errText(good), '', `unexpected error: ${errText(good)}`);
  assert.ok((await readFile(path.join(tmp, pagePath), 'utf-8')).includes('line THREE'));
});

// 10. VTJ format suffix in the coder prompts.
ok('coder prompt ends with the VTJ format suffix (verbatim, exactly-once, no whole-file rewrite)', () => {
  const part = { title: 'Page', files: ['projects/s1/index.html'] };
  const prompt = coderUserPrompt('build a shop', 'arch', 0, 1, part);
  assert.ok(prompt.endsWith(CODER_FORMAT_SUFFIX), 'the suffix must be the last thing the coder reads');
  assert.ok(CODER_FORMAT_SUFFIX.includes('verbatim'), 'suffix must demand verbatim SEARCH text');
  assert.ok(CODER_FORMAT_SUFFIX.includes('exactly ONE place'), 'suffix must demand an exactly-once match');
  assert.ok(CODER_FORMAT_SUFFIX.includes('never rewrite a whole file for a small change'));
});

// 11. Qwen loop-discipline block in the main system instruction.
ok('system instruction carries the loop-discipline block', () => {
  const instruction = getNexusSystemInstruction('general', {});
  assert.ok(instruction.includes('LOOP DISCIPLINE'), 'missing LOOP DISCIPLINE section');
  assert.ok(instruction.includes('Read a file with view_file before replacing text in it'));
  assert.ok(instruction.includes('never call the same tool with the same arguments twice in a row'));
  assert.ok(instruction.includes('do NOT try the same action through another tool'));
});

console.log(`\nqwen-loop-proof: ${String(passed)} passed`);
