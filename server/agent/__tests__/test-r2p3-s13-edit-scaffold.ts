// Pass-3 slice-13 regression tests (R2-P3-S13 M1-M3/L1-L6).
// Run: npx tsx server/agent/__tests__/test-r2p3-s13-edit-scaffold.ts
import assert from 'node:assert';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { parseAiderEdits } from '../aiderEditFormat.ts';
import { ensureScaffold, ensureScaffoldForInstall, isReactSession } from '../ensureScaffold.ts';
import { loadAliasPrefixes, npmProjectSignalExcludingPackageJson } from '../npmProjectSignal.ts';
import { renameSymbol } from '../preciseEdit.ts';

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    console.log(`  FAIL: ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
async function mkTmp(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'r2p3-s13-'));
}
const repoRoot = process.cwd();
const srcOf = (rel: string): string =>
  fsSync.readFileSync(path.join(repoRoot, 'server/agent', rel), 'utf-8');

// --- M1: no-tsconfig walk must not follow symlinked dirs outside root -----
await check('M1: rename ignores symlinked dir escaping the root (no traversal, no refusal)', async () => {
  const base = await mkTmp();
  try {
    const root = path.join(base, 'sess');
    const outside = path.join(base, 'outside');
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'a.ts'), 'export function foo() { return 1; }\n');
    await fs.writeFile(path.join(root, 'src', 'b.ts'), "import { foo } from './a';\nexport const v = foo();\n");
    // Outside tree holds a same-named import; loading it used to make
    // assertProgramInsideRoot refuse the whole rename after traversing.
    await fs.writeFile(path.join(outside, 'evil.ts'), "import { foo } from '../sess/src/a';\nexport const e = foo();\n");
    await fs.symlink(outside, path.join(root, 'vendor'));
    const res = await renameSymbol({ file: 'src/a.ts', symbol: 'foo', newName: 'bar', rootDir: root });
    assert.strictEqual(res.success, true, JSON.stringify(res));
    assert.ok((await fs.readFile(path.join(root, 'src', 'b.ts'), 'utf-8')).includes('bar'));
    assert.ok((await fs.readFile(path.join(outside, 'evil.ts'), 'utf-8')).includes('foo'), 'outside file untouched');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

await check('M1: directory-visit budget refuses a huge code-free tree by name', async () => {
  const base = await mkTmp();
  try {
    const root = path.join(base, 'sess');
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'a.ts'), 'export function foo() { return 1; }\n');
    // 2100 empty dirs: under the 2000-file cap, over any sane dir budget.
    for (let i = 0; i < 2100; i++) await fs.mkdir(path.join(root, `d${String(i)}`));
    const res = await renameSymbol({ file: 'src/a.ts', symbol: 'foo', newName: 'bar', rootDir: root });
    assert.strictEqual(res.success, false, JSON.stringify(res));
    assert.match(res.error ?? '', /director/i);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

// --- L4: valid identifiers are not "reserved" ------------------------------
await check('L4: rename to abstract/boolean is accepted; class/static still refused', async () => {
  const base = await mkTmp();
  try {
    const root = path.join(base, 'sess');
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'a.ts'), 'export function foo() { return 1; }\n');
    for (const name of ['abstract', 'boolean']) {
      const res = await renameSymbol({ file: 'src/a.ts', symbol: 'foo', newName: name, rootDir: root });
      assert.strictEqual(res.success, true, `${name}: ${JSON.stringify(res)}`);
      const back = await renameSymbol({ file: 'src/a.ts', symbol: name, newName: 'foo', rootDir: root });
      assert.strictEqual(back.success, true, `back from ${name}: ${JSON.stringify(back)}`);
    }
    const bad = await renameSymbol({ file: 'src/a.ts', symbol: 'foo', newName: 'class', rootDir: root });
    assert.strictEqual(bad.success, false);
    assert.match(bad.error ?? '', /reserved/i);
    // `static` stays refused: it IS a strict-mode future-reserved word
    // (modules are strict), unlike the Java-isms dropped by L4.
    const badStatic = await renameSymbol({ file: 'src/a.ts', symbol: 'foo', newName: 'static', rootDir: root });
    assert.strictEqual(badStatic.success, false);
    assert.match(badStatic.error ?? '', /reserved/i);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

// --- L1: stray unterminated fence must not swallow a valid block ----------
await check('L1: stray prose fence before a valid Aider block still parses the block', () => {
  const text = [
    'Here is an example:',
    '```',
    'some prose code',
    'Now the real edit:',
    '```ts',
    'src/a.ts',
    '<<<<<<< SEARCH',
    'old();',
    '=======',
    'new();',
    '>>>>>>> REPLACE',
    '```',
  ].join('\n');
  const edits = parseAiderEdits(text, ['src/a.ts']);
  assert.strictEqual(edits.length, 1, JSON.stringify(edits));
  assert.strictEqual(edits[0]?.file, 'src/a.ts');
  assert.strictEqual(edits[0]?.search, 'old();');
  assert.strictEqual(edits[0]?.replace, 'new();');
});

await check('L1: longer outer fence with inner fence in SEARCH still parses whole', () => {
  const text = [
    '````md',
    'README.md',
    '<<<<<<< SEARCH',
    '```ts',
    'src/a.ts',
    '<<<<<<< SEARCH',
    'old();',
    '=======',
    'new();',
    '>>>>>>> REPLACE',
    '```',
    '=======',
    'replacement',
    '>>>>>>> REPLACE',
    '````',
  ].join('\n');
  const edits = parseAiderEdits(text, ['README.md']);
  assert.strictEqual(edits.length, 1, JSON.stringify(edits));
  assert.strictEqual(edits[0]?.file, 'README.md');
});

// --- L2: alias to a node_modules SUBdirectory is not traversed ------------
await check('L2: deps -> node_modules/react is not traversed by either bounded walk', async () => {
  const base = await mkTmp();
  try {
    const dir = path.join(base, 'sess');
    await fs.mkdir(path.join(dir, 'node_modules', 'react'), { recursive: true });
    await fs.writeFile(path.join(dir, 'node_modules', 'react', 'index.tsx'), "import axios from 'axios';\nexport const x = axios;\n");
    await fs.symlink(path.join(dir, 'node_modules', 'react'), path.join(dir, 'deps'));
    const sig = await npmProjectSignalExcludingPackageJson(dir);
    assert.strictEqual(sig.isRealNpmProject, false, JSON.stringify(sig));
    assert.strictEqual(await isReactSession(dir), false, 'tsx behind node_modules subdir alias must not count');
    // listCodeFiles carries a directory budget too (source pin: the
    // walk is not exported and readdir order makes a black-box budget
    // assertion non-deterministic).
    assert.match(srcOf('npmProjectSignal.ts'), /dirsSeen|dirBudget|MAX_SCAN_DIRS/, 'listCodeFiles directory budget');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

// --- L3: trailing comma followed by a comment ------------------------------
await check('L3: JSONC trailing comma before a comment still parses aliases', async () => {
  const base = await mkTmp();
  try {
    const dir = path.join(base, 'sess');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, 'tsconfig.json'),
      '{ "compilerOptions": { "paths": { "@lib/*": ["src/lib/*"], /* alias */ } } }\n',
    );
    assert.ok((await loadAliasPrefixes(dir)).includes('@lib/'), 'block comment after comma');
    await fs.writeFile(
      path.join(dir, 'tsconfig.json'),
      '{\n  "compilerOptions": {\n    "paths": {\n      "@lib/*": ["src/lib/*"],\n      // alias\n    }\n  }\n}\n',
    );
    assert.ok((await loadAliasPrefixes(dir)).includes('@lib/'), 'line comment after comma');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

// --- M3: broken-symlink package.json on the install path -------------------
await check('M3: install scaffold backs a broken-symlink package.json aside and writes a real anchor', async () => {
  const base = await mkTmp();
  try {
    const dir = path.join(base, 'sess');
    await fs.mkdir(dir, { recursive: true });
    await fs.symlink(path.join(base, 'nowhere', 'package.json'), path.join(dir, 'package.json'));
    const res = await ensureScaffoldForInstall(dir, 'sess-m3');
    assert.notStrictEqual(res as string, 'refused', 'broken link must be repaired, not refused');
    const pkg = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf-8')) as Record<string, unknown>;
    assert.strictEqual(pkg.name, 'sess-m3');
    assert.ok(fsSync.lstatSync(path.join(dir, 'package.json.corrupt')).isSymbolicLink(), 'dangling link preserved aside');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

// --- L6: corrupt-backup note survives a later scaffold throw ---------------
await check('L6: onCorruptBackup fires before a throwing template read', async () => {
  const base = await mkTmp();
  try {
    const dir = path.join(base, 'sess');
    const emptyTemplate = path.join(base, 'empty-template');
    await fs.mkdir(dir, { recursive: true });
    await fs.mkdir(emptyTemplate, { recursive: true });
    await fs.writeFile(path.join(dir, 'package.json'), '{not json');
    const seen: string[] = [];
    await assert.rejects(
      ensureScaffold({
        sessionDir: dir,
        sessionId: 'sess-l6',
        planText: 'React app',
        templateDir: emptyTemplate,
        onCorruptBackup: (name: string) => { seen.push(name); },
      }),
    );
    assert.deepStrictEqual(seen, ['package.json.corrupt']);
    assert.ok(fsSync.existsSync(path.join(dir, 'package.json.corrupt')));
    // Orchestrator call sites wire the callback (source pin).
    const orch = srcOf('apiOrchestrator.ts');
    assert.ok((orch.match(/onCorruptBackup/g) ?? []).length >= 3, 'all three scaffold sites pass onCorruptBackup');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

// --- L5: zip skipped listing completeness ----------------------------------
await check('L5: addDirectory results are recorded; chat-image skips all listed', () => {
  const mem = srcOf('memory.ts');
  assert.ok(!/^\s*await zip\.addDirectory\(/m.test(mem), 'no bare addDirectory ignoring its result');
  assert.ok(!mem.includes("res === 'skipped-too-large' || res === 'skipped-too-many' || res === 'skipped-archive-full'"),
    'chat images list every non-added result');
});

// --- M2 + L5 functional: session-relative rename/move, backup listing ------
await check('M2: session-relative path missing in session refuses instead of editing repo file', async () => {
  const base = await mkTmp();
  const prevCwd = process.cwd();
  try {
    await fs.mkdir(path.join(base, 'projects', 'sess_m2', 'src'), { recursive: true });
    await fs.mkdir(path.join(base, 'src'), { recursive: true });
    await fs.writeFile(path.join(base, 'src', 'App.tsx'), 'export function repoFn() { return 2; }\n');
    await fs.writeFile(path.join(base, 'src', 'other.tsx'), "import { repoFn } from './App';\nexport const w = repoFn();\n");
    await fs.mkdir(path.join(base, 'data', 'chats'), { recursive: true });
    await fs.writeFile(
      path.join(base, 'data', 'chats', 'sess_m2.json'),
      JSON.stringify({ id: 'sess_m2', messages: [{ image: 'chat-images/missing.png' }] }),
    );
    await fs.writeFile(path.join(base, 'projects', 'sess_m2', 'index.html'), '<html></html>');
    process.chdir(base);
    const { executeServerTool } = await import('../geminiService.ts');
    const ctx = { sessionId: 'sess_m2' };
    const renamed = await executeServerTool('rename_symbol', { File: 'src/App.tsx', Symbol: 'repoFn', NewName: 'repoFn2' }, () => {}, ctx) as Record<string, unknown>;
    assert.strictEqual(typeof renamed.error, 'string', JSON.stringify(renamed));
    assert.match(String(renamed.error), /projects\/sess_m2\/src\/App\.tsx/);
    assert.ok((await fs.readFile(path.join(base, 'src', 'App.tsx'), 'utf-8')).includes('repoFn()'), 'repo file untouched');
    const moved = await executeServerTool('move_file', { SourcePath: 'src/App.tsx', DestinationPath: 'src/Moved.tsx' }, () => {}, ctx) as Record<string, unknown>;
    assert.strictEqual(typeof moved.error, 'string', JSON.stringify(moved));
    assert.ok(fsSync.existsSync(path.join(base, 'src', 'App.tsx')), 'repo file not moved');
    // Explicit absolute repo path still works for the owner.
    const explicit = await executeServerTool(
      'rename_symbol',
      { File: path.join(base, 'src', 'App.tsx'), Symbol: 'repoFn', NewName: 'repoFn2' },
      () => {},
      ctx,
    ) as Record<string, unknown>;
    assert.strictEqual(explicit.success, true, JSON.stringify(explicit));
    assert.ok((await fs.readFile(path.join(base, 'src', 'other.tsx'), 'utf-8')).includes('repoFn2'));
    // L5: the missing chat image is listed in the skipped entry.
    const { streamBackup } = await import('../memory.ts');
    const out = new PassThrough();
    const chunks: Buffer[] = [];
    out.on('data', (c: Buffer) => chunks.push(c));
    const done = new Promise<Buffer>((resolve) => out.on('end', () => resolve(Buffer.concat(chunks))));
    await streamBackup(out);
    out.end();
    const buf = await done;
    assert.ok(buf.includes(Buffer.from('_skipped-large-files.txt')), 'skipped list present');
    // Parse local headers to read the skipped-list body (deflated).
    const { inflateRawSync } = await import('node:zlib');
    let skippedBody = '';
    for (let i = 0; i + 30 <= buf.length;) {
      if (buf.readUInt32LE(i) !== 0x04034b50) break;
      const method = buf.readUInt16LE(i + 8);
      const compSize = buf.readUInt32LE(i + 18);
      const nameLen = buf.readUInt16LE(i + 26);
      const extraLen = buf.readUInt16LE(i + 28);
      const name = buf.subarray(i + 30, i + 30 + nameLen).toString('utf-8');
      const dataStart = i + 30 + nameLen + extraLen;
      if (name === '_skipped-large-files.txt') {
        const payload = buf.subarray(dataStart, dataStart + compSize);
        skippedBody = (method === 8 ? inflateRawSync(payload) : payload).toString('utf-8');
      }
      i = dataStart + compSize;
    }
    assert.ok(skippedBody.includes('chat-images/missing.png'), `missing chat image listed as skipped: ${skippedBody}`);
  } finally {
    process.chdir(prevCwd);
    await fs.rm(base, { recursive: true, force: true });
  }
});

console.log(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length) {
  console.error(`FAILURES:\n${failures.join('\n')}`);
  process.exit(1);
}
