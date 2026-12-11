// aiderEditFormat tests (H44, 2026-12-02) — server/agent/aiderEditFormat.ts
// had zero dedicated tests despite being the parallel-coder edit path
// (its own header says applyAiderEdits is "safe to unit-test"). The only
// prior coverage was one negative control in test-parallel-coder-failure.ts
// ("an Aider fence is never assigned as a whole file").
//
// Run: npx tsx server/agent/__tests__/test-aider-edit-format.ts
// Exit 0 on pass, non-zero on failure.
//
// Cases:
//   - both fence shapes: diff-fenced (path first line INSIDE the fence)
//     and diff (path on the line BEFORE the fence)
//   - allow-list: a file outside the coder's part is never returned
//   - malformed blocks (missing markers, no path) are skipped, never
//     half-applied
//   - applyAiderEdits: exact apply; ambiguous SEARCH throws (2+ matches);
//     missing SEARCH throws; empty SEARCH creates only when the base is
//     empty (throws otherwise); edits apply in order
//   - stripViewFileLineNumbers: round-trips a well-formed view_file
//     output (including an offset range) and returns null for a
//     renumbered / corrupt one

import assert from 'node:assert';
import {
  parseAiderEdits,
  applyAiderEdits,
  stripViewFileLineNumbers,
  AIDER_EDIT_FORMAT_INSTRUCTIONS,
} from '../aiderEditFormat.ts';

const failures: string[] = [];
let checks = 0;
function check(name: string, fn: () => void): void {
  checks += 1;
  try {
    fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    console.log(`  FAIL: ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// --- parseAiderEdits: diff-fenced shape (path inside the fence) ----------
const DIFF_FENCED = [
  'Here is the small fix:',
  '',
  '```tsx',
  'src/components/Navbar.tsx',
  '<<<<<<< SEARCH',
  '<nav>old</nav>',
  '=======',
  '<nav>new</nav>',
  '>>>>>>> REPLACE',
  '```',
  '',
].join('\n');

check('diff-fenced: path inside the fence parses to one edit', () => {
  const edits = parseAiderEdits(DIFF_FENCED);
  assert.strictEqual(edits.length, 1);
  assert.deepStrictEqual(edits[0], {
    file: 'src/components/Navbar.tsx',
    search: '<nav>old</nav>',
    replace: '<nav>new</nav>',
  });
});

// --- parseAiderEdits: diff shape (path on the line before the fence) -----
const DIFF_BEFORE_FENCE = [
  'Updating the hero:',
  '',
  'src/components/Hero.tsx',
  '```tsx',
  '<<<<<<< SEARCH',
  '<section>old</section>',
  '=======',
  '<section>new</section>',
  '>>>>>>> REPLACE',
  '```',
  '',
].join('\n');

check('diff: path on the line before the fence parses to one edit', () => {
  const edits = parseAiderEdits(DIFF_BEFORE_FENCE);
  assert.strictEqual(edits.length, 1);
  assert.deepStrictEqual(edits[0], {
    file: 'src/components/Hero.tsx',
    search: '<section>old</section>',
    replace: '<section>new</section>',
  });
});

check('both shapes together parse to two edits, in order', () => {
  const edits = parseAiderEdits(`${DIFF_FENCED}\n${DIFF_BEFORE_FENCE}`);
  assert.strictEqual(edits.length, 2);
  assert.strictEqual(edits[0].file, 'src/components/Navbar.tsx');
  assert.strictEqual(edits[1].file, 'src/components/Hero.tsx');
});

check('multi-line SEARCH/REPLACE bodies keep every line', () => {
  const text = [
    '```tsx',
    'src/App.tsx',
    '<<<<<<< SEARCH',
    'const a = 1;',
    'const b = 2;',
    '=======',
    'const a = 10;',
    'const b = 20;',
    'const c = 30;',
    '>>>>>>> REPLACE',
    '```',
  ].join('\n');
  const edits = parseAiderEdits(text);
  assert.strictEqual(edits.length, 1);
  assert.strictEqual(edits[0].search, 'const a = 1;\nconst b = 2;');
  assert.strictEqual(edits[0].replace, 'const a = 10;\nconst b = 20;\nconst c = 30;');
});

// --- allow-list -------------------------------------------------------------
check('allow-list drops an edit to a file outside the part', () => {
  const edits = parseAiderEdits(`${DIFF_FENCED}\n${DIFF_BEFORE_FENCE}`, ['src/components/Navbar.tsx']);
  assert.strictEqual(edits.length, 1);
  assert.strictEqual(edits[0].file, 'src/components/Navbar.tsx');
});

check('allow-list with no match returns nothing (never a wrong file)', () => {
  const edits = parseAiderEdits(DIFF_FENCED, ['src/components/Footer.tsx']);
  assert.strictEqual(edits.length, 0);
});

check('no allow-list returns every parsed edit', () => {
  const edits = parseAiderEdits(`${DIFF_FENCED}\n${DIFF_BEFORE_FENCE}`);
  assert.strictEqual(edits.length, 2);
});

// --- R2-P1-S13-M1: extensionless root files -------------------------------
// A bare name (Dockerfile / Makefile / README) has neither '/' nor '.',
// so looksLikePath rejected it and the block was silently dropped
// before the tolerant resolver ever ran. A candidate line that matches
// an allowed file now counts as a path in both fence shapes.
check('M1: diff-fenced edit to extensionless Dockerfile parses when it is in the allow-list', () => {
  const text = [
    '```dockerfile',
    'Dockerfile',
    '<<<<<<< SEARCH',
    'FROM node:20',
    '=======',
    'FROM node:22',
    '>>>>>>> REPLACE',
    '```',
  ].join('\n');
  const edits = parseAiderEdits(text, ['Dockerfile', 'src/App.tsx']);
  assert.strictEqual(edits.length, 1);
  assert.deepStrictEqual(edits[0], { file: 'Dockerfile', search: 'FROM node:20', replace: 'FROM node:22' });
});

check('M1: diff-shape edit to extensionless Makefile parses when it is in the allow-list', () => {
  const text = [
    'Fix the build target:',
    '',
    'Makefile',
    '```make',
    '<<<<<<< SEARCH',
    'build:',
    '=======',
    'build: clean',
    '>>>>>>> REPLACE',
    '```',
  ].join('\n');
  const edits = parseAiderEdits(text, ['Makefile']);
  assert.strictEqual(edits.length, 1);
  assert.strictEqual(edits[0].file, 'Makefile');
});

check('M1: extensionless README matches case-insensitively through the resolver', () => {
  const text = [
    '```md',
    'readme',
    '<<<<<<< SEARCH',
    '# Old',
    '=======',
    '# New',
    '>>>>>>> REPLACE',
    '```',
  ].join('\n');
  const edits = parseAiderEdits(text, ['README']);
  assert.strictEqual(edits.length, 1);
  assert.strictEqual(edits[0].file, 'README');
});

check('M1: an extensionless name NOT in the allow-list is still dropped, never misassigned', () => {
  const text = [
    '```dockerfile',
    'Dockerfile',
    '<<<<<<< SEARCH',
    'FROM node:20',
    '=======',
    'FROM node:22',
    '>>>>>>> REPLACE',
    '```',
  ].join('\n');
  assert.strictEqual(parseAiderEdits(text, ['src/App.tsx']).length, 0);
});

// --- malformed blocks are skipped, never half-applied ------------------------
check('block missing the REPLACE marker is skipped', () => {
  const text = [
    '```tsx',
    'src/components/Navbar.tsx',
    '<<<<<<< SEARCH',
    '<nav>old</nav>',
    '=======',
    '<nav>new</nav>',
    '```',
  ].join('\n');
  assert.strictEqual(parseAiderEdits(text).length, 0);
});

check('block missing the SEARCH marker is skipped', () => {
  const text = [
    '```tsx',
    'src/components/Navbar.tsx',
    '=======',
    '<nav>new</nav>',
    '>>>>>>> REPLACE',
    '```',
  ].join('\n');
  assert.strictEqual(parseAiderEdits(text).length, 0);
});

check('fence with no path anywhere is skipped', () => {
  const text = [
    '```tsx',
    '<<<<<<< SEARCH',
    'old',
    '=======',
    'new',
    '>>>>>>> REPLACE',
    '```',
  ].join('\n');
  assert.strictEqual(parseAiderEdits(text).length, 0);
});

check('empty text and prose-only text parse to nothing', () => {
  assert.strictEqual(parseAiderEdits('').length, 0);
  assert.strictEqual(parseAiderEdits('hello world, no files here, just prose').length, 0);
});

check('leading slashes are stripped from the file path', () => {
  const text = [
    '```tsx',
    '/src/components/Navbar.tsx',
    '<<<<<<< SEARCH',
    'old',
    '=======',
    'new',
    '>>>>>>> REPLACE',
    '```',
  ].join('\n');
  const edits = parseAiderEdits(text);
  assert.strictEqual(edits.length, 1);
  assert.strictEqual(edits[0].file, 'src/components/Navbar.tsx');
});

// --- applyAiderEdits ---------------------------------------------------------
check('apply: exact SEARCH replaced once, surroundings untouched', () => {
  const out = applyAiderEdits('line one\nold line\nline three', [
    { file: 'a.txt', search: 'old line', replace: 'new line' },
  ]);
  assert.strictEqual(out, 'line one\nnew line\nline three');
});

check('apply: several edits apply in order, later edits see earlier results', () => {
  const out = applyAiderEdits('aaa bbb', [
    { file: 'a.txt', search: 'aaa', replace: 'ccc' },
    { file: 'a.txt', search: 'ccc bbb', replace: 'ddd' },
  ]);
  assert.strictEqual(out, 'ddd');
});

check('apply: ambiguous SEARCH (2+ matches) throws', () => {
  assert.throws(
    () => applyAiderEdits('old\nold\n', [{ file: 'a.txt', search: 'old', replace: 'new' }]),
    /matches 2 places/,
  );
});

check('apply: missing SEARCH throws', () => {
  assert.throws(
    () => applyAiderEdits('nothing here', [{ file: 'a.txt', search: 'nope', replace: 'new' }]),
    /not found/,
  );
});

check('apply: empty SEARCH creates the file when the base is empty', () => {
  const out = applyAiderEdits('', [{ file: 'new.txt', search: '', replace: 'whole new file' }]);
  assert.strictEqual(out, 'whole new file');
});

check('apply: empty SEARCH throws when the file already has content', () => {
  assert.throws(
    () => applyAiderEdits('already here', [{ file: 'a.txt', search: '', replace: 'new' }]),
    /already has content/,
  );
});

check('apply: no edits returns the content unchanged', () => {
  assert.strictEqual(applyAiderEdits('same', []), 'same');
});

// --- stripViewFileLineNumbers -------------------------------------------------
// Exact view_file shape (geminiService.ts): header lines "File Path: …",
// "Total Lines: N", "Showing lines S to E", then "N: <line>" per line.
const VIEW_OUTPUT = [
  'File Path: /src/index.html',
  'Total Lines: 3',
  'Showing lines 1 to 3',
  '1: <!DOCTYPE html>',
  '2: <html>',
  '3: </html>',
].join('\n');

check('strip: well-formed view_file output round-trips exactly', () => {
  assert.strictEqual(
    stripViewFileLineNumbers(VIEW_OUTPUT),
    '<!DOCTYPE html>\n<html>\n</html>',
  );
});

check('strip: an offset range (lines 2 to 3) strips with the right numbers', () => {
  const offset = [
    'File Path: /src/index.html',
    'Total Lines: 3',
    'Showing lines 2 to 3',
    '2: <html>',
    '3: </html>',
  ].join('\n');
  assert.strictEqual(stripViewFileLineNumbers(offset), '<html>\n</html>');
});

check('strip: a renumbered line returns null instead of corrupting content', () => {
  const renumbered = VIEW_OUTPUT.replace('2: <html>', '3: <html>');
  assert.strictEqual(stripViewFileLineNumbers(renumbered), null);
});

check('strip: a missing line (body shorter than the range) returns null', () => {
  const short = VIEW_OUTPUT.split('\n').slice(0, 5).join('\n');
  assert.strictEqual(stripViewFileLineNumbers(short), null);
});

check('strip: a missing "Showing lines" header returns null', () => {
  const noHeader = ['File Path: /src/index.html', 'Total Lines: 3', '1: x'].join('\n');
  assert.strictEqual(stripViewFileLineNumbers(noHeader), null);
});

check('strip: a line without a number prefix returns null', () => {
  const bad = VIEW_OUTPUT.replace('2: <html>', '<html>');
  assert.strictEqual(stripViewFileLineNumbers(bad), null);
});

check('strip: empty / too-short input returns null', () => {
  assert.strictEqual(stripViewFileLineNumbers(''), null);
  assert.strictEqual(stripViewFileLineNumbers('File Path: /x'), null);
});

// H1: a capped view_file read (file > 160 lines) appends a
// "[... N more lines]" trailer line — the stripper tolerates (and
// drops) exactly that one extra line, and only when its count agrees
// with the "Total Lines" header.
check('strip: a capped 160-line read with the "[... N more lines]" trailer strips', () => {
  const total = 200;
  const bodyLines: string[] = [];
  for (let n = 1; n <= 160; n++) bodyLines.push(`${String(n)}: line ${String(n)}`);
  const capped = [
    'File Path: /src/big.ts',
    `Total Lines: ${String(total)}`,
    'Showing lines 1 to 160',
    ...bodyLines,
    `[... ${String(total - 160)} more lines — pass StartLine/EndLine to read specific ranges]`,
  ].join('\n');
  const stripped = stripViewFileLineNumbers(capped);
  if (stripped === null) assert.fail('expected the capped read to strip');
  assert.strictEqual(stripped.split('\n').length, 160);
  assert.ok(stripped.startsWith('line 1\nline 2'));
  assert.ok(stripped.endsWith('line 160'));
});

check('strip: a trailer whose count disagrees with "Total Lines" returns null', () => {
  const capped = [
    'File Path: /src/big.ts',
    'Total Lines: 200',
    'Showing lines 1 to 2',
    '1: line 1',
    '2: line 2',
    '[... 999 more lines — pass StartLine/EndLine to read specific ranges]',
  ].join('\n');
  assert.strictEqual(stripViewFileLineNumbers(capped), null);
});

check('strip: an extra line that is NOT the trailer returns null', () => {
  const extra = [
    'File Path: /src/big.ts',
    'Total Lines: 200',
    'Showing lines 1 to 2',
    '1: line 1',
    '2: line 2',
    '3: line 3',
  ].join('\n');
  assert.strictEqual(stripViewFileLineNumbers(extra), null);
});

// --- instructions text -------------------------------------------------------
check('AIDER_EDIT_FORMAT_INSTRUCTIONS teaches the SEARCH/REPLACE format', () => {
  assert.ok(AIDER_EDIT_FORMAT_INSTRUCTIONS.includes('<<<<<<< SEARCH'));
  assert.ok(AIDER_EDIT_FORMAT_INSTRUCTIONS.includes('>>>>>>> REPLACE'));
  assert.ok(AIDER_EDIT_FORMAT_INSTRUCTIONS.includes('Empty SEARCH'));
  assert.ok(AIDER_EDIT_FORMAT_INSTRUCTIONS.includes('EXACTLY ONE place'));
});

if (failures.length > 0) {
  console.error(`aider-edit-format: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`aider-edit-format: all ${String(checks)} checks passed`);
