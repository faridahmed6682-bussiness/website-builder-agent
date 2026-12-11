// Pass-2 slice-13 regression tests (R2-P2-S13 H1/M1-M8/L1-L14, plus the
// deduped R2-P2-S20-M1 dangling-symlink escape).
// Run: npx tsx server/agent/__tests__/test-r2p2-s13-edit-scaffold.ts
import assert from 'node:assert';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { canonicalizePath, canonicalInside } from '../pathSafety.ts';
import { parseAiderEdits, applyAiderEdits, countExactOccurrences } from '../aiderEditFormat.ts';
import { applyDirectEdit } from '../directTools.ts';
import { BoltActionRunner } from '../boltActions.ts';
import {
  ensureScaffold,
  ensureMinimalPackageJson,
  noteSerialScaffoldPlan,
  peekSerialScaffoldPlan,
  clearSerialScaffoldPlan,
} from '../ensureScaffold.ts';
import { extractImportSpecifiers, loadAliasPrefixes, npmProjectSignalExcludingPackageJson } from '../npmProjectSignal.ts';
import { renameSymbol, moveTsFile, runAstGrepSearch } from '../preciseEdit.ts';
import { StreamingZipWriter } from '../streamZip.ts';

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
  return fs.mkdtemp(path.join(os.tmpdir(), 'r2p2-s13-'));
}
const srcOf = (rel: string): string =>
  fsSync.readFileSync(path.join(process.cwd(), 'server/agent', rel), 'utf-8');

// --- H1 / S20-M1: broken symlink confinement ------------------------------
await check('H1: broken final symlink canonicalizes to its outside target', async () => {
  const base = await mkTmp();
  try {
    const root = path.join(base, 'proj');
    const outside = path.join(base, 'outside');
    await fs.mkdir(root, { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.symlink(path.join(outside, 'newfile.txt'), path.join(root, 'leak'));
    assert.strictEqual(canonicalInside(root, path.join(root, 'leak')), false);
    assert.strictEqual(canonicalizePath(path.join(root, 'leak')), path.join(fsSync.realpathSync(outside), 'newfile.txt'));
    // Broken intermediate link: final component does not exist yet.
    await fs.symlink(outside, path.join(root, 'dirlink'));
    assert.strictEqual(canonicalInside(root, path.join(root, 'dirlink', 'sub', 'x.txt')), false);
    // Chain: a -> b (inside, itself a broken link to outside).
    await fs.symlink(path.join(outside, 'chain.txt'), path.join(root, 'b'));
    await fs.symlink(path.join(root, 'b'), path.join(root, 'a'));
    assert.strictEqual(canonicalInside(root, path.join(root, 'a')), false);
    // Genuinely missing file inside stays inside; broken link to inside stays inside.
    assert.strictEqual(canonicalInside(root, path.join(root, 'missing.txt')), true);
    await fs.symlink(path.join(root, 'notyet.txt'), path.join(root, 'inlink'));
    assert.strictEqual(canonicalInside(root, path.join(root, 'inlink')), true);
    // Relative broken link escaping via ..
    await fs.symlink(path.join('..', 'outside', 'rel.txt'), path.join(root, 'rellink'));
    assert.strictEqual(canonicalInside(root, path.join(root, 'rellink')), false);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

await check('H1/S20-M1: Bolt file action refuses a dangling symlink, creates nothing outside', async () => {
  const base = await mkTmp();
  try {
    const root = path.join(base, 'proj');
    const outside = path.join(base, 'outside');
    await fs.mkdir(root, { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.symlink(path.join(outside, 'evil.txt'), path.join(root, 'x.txt'));
    const runner = new BoltActionRunner({ projectDir: root });
    const states = await runner.runAll([{ type: 'file', filePath: 'x.txt', content: 'pwned' }]);
    assert.strictEqual(states[0]?.status, 'failed');
    assert.strictEqual(fsSync.existsSync(path.join(outside, 'evil.txt')), false);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

await check('H1: move_file destination broken symlink to outside is refused', async () => {
  const base = await mkTmp();
  try {
    const root = path.join(base, 'proj');
    const outside = path.join(base, 'outside');
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'a.ts'), 'export const a = 1;\n');
    await fs.symlink(path.join(outside, 'b.ts'), path.join(root, 'src', 'b.ts'));
    const res = await moveTsFile({ from: 'src/a.ts', to: 'src/b.ts', rootDir: root });
    assert.strictEqual(res.success, false);
    assert.strictEqual(fsSync.existsSync(path.join(outside, 'b.ts')), false);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

// --- M1: $-substitution -----------------------------------------------------
await check('M1: applyDirectEdit keeps $&, $\', $$ literal', async () => {
  const base = await mkTmp();
  try {
    const file = path.join(base, 'index.html');
    await fs.writeFile(file, '<html><head><title>Old</title></head><body>PLACEHOLDER end</body></html>');
    await applyDirectEdit({
      kind: 'edit', tool: 'direct_edit', args: {}, label: 't', cacheable: false,
      edit: { op: 'replace_text', file, oldText: 'PLACEHOLDER', newText: "$& $' $$ $1", projectDir: base },
    });
    let content = await fs.readFile(file, 'utf-8');
    assert.ok(content.includes("$& $' $$ $1 end"), content);
    await applyDirectEdit({
      kind: 'edit', tool: 'direct_edit', args: {}, label: 't', cacheable: false,
      edit: { op: 'set_title', file, newText: "Cost $$5 $& $'", projectDir: base },
    });
    content = await fs.readFile(file, 'utf-8');
    // S13-M1 keeps $$/$' literal (replacer fn); S20-L2 HTML-escapes & in titles.
    assert.ok(content.includes("<title>Cost $$5 $&amp; $'</title>"), content);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

await check('M1/M8/M3/L13: gemini/parallel/orchestrator source guards', () => {
  const gem = srcOf('geminiService.ts');
  assert.ok(!gem.includes('.replace(targetText, replacementText)'), 'replace_file_content $-substitution');
  assert.ok(!gem.includes('.replace(chunkTarget, chunkReplacement)'), 'multi_replace $-substitution');
  assert.ok(gem.includes('resolvePreciseEditPath(fileArg, execCtx)'), 'rename re-roots session-relative');
  assert.ok(gem.includes('resolvePreciseEditPath(srcArg, execCtx)'), 'move re-roots session-relative');
  assert.ok(gem.includes('resolveSafePath(arg, false, execCtx?.sessionId, execCtx)'), 'helper passes session id');
  const par = srcOf('parallelBuild.ts');
  assert.ok(!par.includes('readFailed && !hasCreateEdit'), 'M3 create-edit must not bypass read failure');
  const orch = srcOf('apiOrchestrator.ts');
  assert.ok((orch.match(/corruptPackageJsonBackedUp/g) ?? []).length >= 3, 'L13 corrupt backup surfaced at call sites');
});

// --- M2/L1/L2/L3: aider parser ----------------------------------------------
await check('M2: longer outer fence keeps inner ``` in SEARCH/REPLACE', () => {
  const text = [
    '````md',
    'README.md',
    '<<<<<<< SEARCH',
    'Example:',
    '```js',
    'old();',
    '```',
    '=======',
    'Example:',
    '```js',
    'new();',
    '```',
    '>>>>>>> REPLACE',
    '````',
  ].join('\n');
  const edits = parseAiderEdits(text, ['README.md']);
  assert.strictEqual(edits.length, 1);
  assert.ok(edits[0]?.search.includes('```js\nold();\n```'), JSON.stringify(edits[0]));
  assert.ok(edits[0]?.replace.includes('new();'));
});

await check('L2: multiple blocks in one fence all parse', () => {
  const text = [
    '```ts',
    'src/a.ts',
    '<<<<<<< SEARCH',
    'one',
    '=======',
    '1',
    '>>>>>>> REPLACE',
    '<<<<<<< SEARCH',
    'two',
    '=======',
    '2',
    '>>>>>>> REPLACE',
    '```',
  ].join('\n');
  const edits = parseAiderEdits(text, ['src/a.ts']);
  assert.strictEqual(edits.length, 2);
  assert.strictEqual(applyAiderEdits('one two', edits), '1 2');
});

await check('L1: trailing blank line preserved; single-blank SEARCH is not a create', () => {
  const text = [
    '```ts', 'src/a.ts', '<<<<<<< SEARCH', 'keep', '', '=======', 'kept', '', '>>>>>>> REPLACE', '```',
  ].join('\n');
  const edits = parseAiderEdits(text, ['src/a.ts']);
  assert.strictEqual(edits[0]?.search, 'keep\n\n');
  assert.strictEqual(edits[0]?.replace, 'kept\n\n');
  const blank = [
    '```ts', 'src/a.ts', '<<<<<<< SEARCH', '', '=======', 'filled', '>>>>>>> REPLACE', '```',
  ].join('\n');
  const blankEdits = parseAiderEdits(blank, ['src/a.ts']);
  assert.strictEqual(blankEdits[0]?.search, '\n', 'one blank line must not become empty SEARCH (create)');
  assert.throws(() => applyAiderEdits('content-without-newline', blankEdits), /not found/);
  assert.strictEqual(applyAiderEdits('', blankEdits), 'filled', 'blank-line create shape still creates on an empty base');
  // Empty SEARCH still creates.
  const create = [
    '```ts', 'src/a.ts', '<<<<<<< SEARCH', '=======', 'body', '>>>>>>> REPLACE', '```',
  ].join('\n');
  assert.strictEqual(parseAiderEdits(create, ['src/a.ts'])[0]?.search, '');
});

await check('L3: countExactOccurrences empty needle + overlapping', () => {
  assert.strictEqual(countExactOccurrences('aaa', ''), 0);
  assert.strictEqual(countExactOccurrences('aaa', 'aa'), 2);
  assert.strictEqual(countExactOccurrences('abcabc', 'abc'), 2);
});

// --- M4/M5/L12/L13/L14: scaffold --------------------------------------------
async function reactSession(base: string, id: string): Promise<string> {
  const dir = path.join(base, 'projects', id);
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.writeFile(path.join(dir, 'src', 'extra.ts'), "import { X } from 'lucide-react';\nexport const x = X;\n");
  return dir;
}

await check('M4: symlinked src/ and broken vite.config link get no outside writes', async () => {
  const base = await mkTmp();
  try {
    const outside = path.join(base, 'outside');
    await fs.mkdir(outside, { recursive: true });
    const dir = path.join(base, 'projects', 'm4sess');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'extra.ts'), "import { X } from 'lucide-react';\nexport const x = X;\n");
    await fs.symlink(outside, path.join(dir, 'src'));
    await fs.symlink(path.join(outside, 'vite.config.ts'), path.join(dir, 'vite.config.ts'));
    const res = await ensureScaffold({ sessionDir: dir, sessionId: 'm4sess', planText: 'React app' });
    assert.strictEqual(fsSync.existsSync(path.join(outside, 'main.tsx')), false);
    assert.strictEqual(fsSync.existsSync(path.join(outside, 'vite.config.ts')), false);
    assert.ok(!res.created.includes('src/main.tsx'));
    assert.ok(!res.created.includes('vite.config.ts'));
    assert.ok(res.created.includes('package.json'), 'inside files still scaffolded');
    // Minimal package.json through a broken link is refused too.
    const dir2 = path.join(base, 'projects', 'm4b');
    await fs.mkdir(dir2, { recursive: true });
    await fs.symlink(path.join(outside, 'package.json'), path.join(dir2, 'package.json'));
    assert.strictEqual(await ensureMinimalPackageJson(dir2, 'm4b'), false);
    assert.strictEqual(fsSync.existsSync(path.join(outside, 'package.json')), false);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

await check('M5: failure mid-scaffold leaves no real package.json; retry completes', async () => {
  const base = await mkTmp();
  try {
    const dir = await reactSession(base, 'm5sess');
    // Template dir missing one file -> a later write throws.
    const tpl = path.join(base, 'tpl');
    const realTpl = path.join(process.cwd(), 'server/agent/scaffold/react-vite');
    await fs.cp(realTpl, tpl, { recursive: true });
    await fs.rm(path.join(tpl, 'src', 'index.css'));
    await assert.rejects(() => ensureScaffold({ sessionDir: dir, sessionId: 'm5sess', planText: 'React app', templateDir: tpl }));
    assert.strictEqual(fsSync.existsSync(path.join(dir, 'package.json')), false, 'package.json must be written last');
    const res = await ensureScaffold({ sessionDir: dir, sessionId: 'm5sess', planText: 'React app' });
    assert.ok(res.created.includes('package.json'));
    assert.ok(fsSync.existsSync(path.join(dir, 'src', 'index.css')));
    assert.ok(fsSync.existsSync(path.join(dir, 'vite.config.ts')));
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

await check('M5/L14: template-like package.json with missing files completes; vite-env.d.ts created', async () => {
  const base = await mkTmp();
  try {
    const dir = await reactSession(base, 'm5b');
    const first = await ensureScaffold({ sessionDir: dir, sessionId: 'm5b', planText: 'React app' });
    assert.ok(first.created.includes('src/vite-env.d.ts'), JSON.stringify(first.created));
    const env = await fs.readFile(path.join(dir, 'src', 'vite-env.d.ts'), 'utf-8');
    assert.ok(env.includes('vite/client'));
    // Simulate the old half-scaffold: template pkg present, files missing.
    await fs.rm(path.join(dir, 'vite.config.ts'));
    await fs.rm(path.join(dir, 'src', 'vite-env.d.ts'));
    const second = await ensureScaffold({ sessionDir: dir, sessionId: 'm5b', planText: 'React app' });
    assert.ok(second.created.includes('vite.config.ts'), JSON.stringify(second));
    assert.ok(second.created.includes('src/vite-env.d.ts'));
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

await check('L12: serial plan stash is LRU and bounded', () => {
  for (let i = 0; i < 50; i++) noteSerialScaffoldPlan(`lru-${String(i)}`, `plan ${String(i)}`);
  noteSerialScaffoldPlan('lru-0', 'plan 0 refreshed');
  noteSerialScaffoldPlan('lru-new', 'plan new');
  assert.strictEqual(peekSerialScaffoldPlan('lru-0'), 'plan 0 refreshed', 're-noted session must not be evicted first');
  assert.strictEqual(peekSerialScaffoldPlan('lru-1'), null, 'oldest untouched evicted');
  noteSerialScaffoldPlan('lru-big', 'x'.repeat(200_000));
  assert.ok((peekSerialScaffoldPlan('lru-big') ?? '').length <= 40_000, 'plan text capped');
  for (let i = 0; i < 50; i++) clearSerialScaffoldPlan(`lru-${String(i)}`);
  clearSerialScaffoldPlan('lru-new');
  clearSerialScaffoldPlan('lru-big');
});

// --- M6/L6/L7/L4/L5: preciseEdit --------------------------------------------
await check('M6: no-tsconfig rename does not load/rewrite node_modules', async () => {
  const base = await mkTmp();
  try {
    const root = path.join(base, 'sess');
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    await fs.mkdir(path.join(root, 'dist'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'a.ts'), 'export function foo() { return 1; }\n');
    await fs.writeFile(path.join(root, 'src', 'b.ts'), "import { foo } from './a';\nexport const v = foo();\n");
    await fs.writeFile(path.join(root, 'node_modules', 'pkg', 'index.ts'), "import { foo } from '../../src/a';\nexport const w = foo();\n");
    await fs.writeFile(path.join(root, 'dist', 'out.ts'), "import { foo } from '../src/a';\nexport const z = foo();\n");
    const res = await renameSymbol({ file: 'src/a.ts', symbol: 'foo', newName: 'bar', rootDir: root });
    assert.strictEqual(res.success, true, JSON.stringify(res));
    assert.ok((await fs.readFile(path.join(root, 'src', 'b.ts'), 'utf-8')).includes('bar'));
    assert.ok((await fs.readFile(path.join(root, 'node_modules', 'pkg', 'index.ts'), 'utf-8')).includes('foo'), 'node_modules untouched');
    assert.ok((await fs.readFile(path.join(root, 'dist', 'out.ts'), 'utf-8')).includes('foo'), 'dist untouched');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

await check('L6: glob metachars in scope dir + directory named tsconfig.json', async () => {
  const base = await mkTmp();
  try {
    const root = path.join(base, 'sess[1]');
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'a.ts'), 'export function foo() { return 1; }\n');
    await fs.writeFile(path.join(root, 'src', 'b.ts'), "import { foo } from './a';\nexport const v = foo();\n");
    const res = await renameSymbol({ file: 'src/a.ts', symbol: 'foo', newName: 'bar', rootDir: root });
    assert.strictEqual(res.success, true, JSON.stringify(res));
    assert.ok((await fs.readFile(path.join(root, 'src', 'b.ts'), 'utf-8')).includes('bar'));
    // Directory named tsconfig.json must be skipped, real one at root used.
    const root2 = path.join(base, 'sess2');
    await fs.mkdir(path.join(root2, 'src', 'tsconfig.json'), { recursive: true });
    await fs.writeFile(path.join(root2, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: false }, include: ['src'] }));
    await fs.writeFile(path.join(root2, 'src', 'a.ts'), 'export function foo() { return 1; }\n');
    await fs.writeFile(path.join(root2, 'src', 'b.ts'), "import { foo } from './a';\nexport const v = foo();\n");
    const res2 = await renameSymbol({ file: 'src/a.ts', symbol: 'foo', newName: 'baz', rootDir: root2 });
    assert.strictEqual(res2.success, true, JSON.stringify(res2));
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

await check('L7: reserved-word newName refused by name; unicode identifier accepted', async () => {
  const base = await mkTmp();
  try {
    const root = path.join(base, 'sess');
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'src', 'a.ts'), 'export function foo() { return 1; }\n');
    const bad = await renameSymbol({ file: 'src/a.ts', symbol: 'foo', newName: 'class', rootDir: root });
    assert.strictEqual(bad.success, false);
    assert.match(bad.error ?? '', /reserved/i);
    const good = await renameSymbol({ file: 'src/a.ts', symbol: 'foo', newName: 'café', rootDir: root });
    assert.strictEqual(good.success, true, JSON.stringify(good));
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

await check('L4/L5: ast-grep lang allow-list, dash target, malformed entries, unconfirmed applied', async () => {
  const res = await runAstGrepSearch({ pattern: 'foo', lang: '--stdin', target: '.', cwd: process.cwd() });
  assert.strictEqual(res.skipped, true);
  assert.match(res.reason ?? '', /language/i);
  const src = srcOf('preciseEdit.ts');
  assert.ok(src.includes("'./' + target") || src.includes('`./${target}`'), 'dash target prefixed');
  assert.ok(!src.includes('appliedMatch ? Number(appliedMatch[1]) : before.count'), 'no pre-count fallback');
});

// --- M7/L8/L13: npm signal ----------------------------------------------------
await check('L8: template-literal dynamic import, spaced property access, builtins', () => {
  assert.deepStrictEqual(extractImportSpecifiers('const m = await import(`axios`);'), ['axios']);
  assert.deepStrictEqual(extractImportSpecifiers('const m = require(`lodash`);'), ['lodash']);
  assert.deepStrictEqual(extractImportSpecifiers('const m = await import(`pkg-${x}`);'), []);
  assert.deepStrictEqual(extractImportSpecifiers("obj . import('axios');"), []);
  assert.deepStrictEqual(extractImportSpecifiers("a?.require('axios');"), []);
  assert.deepStrictEqual(extractImportSpecifiers("import { x } from 'async_hooks';"), ['async_hooks']);
});

await check('L8/M7/L13: vite.config.mts signal, JSONC aliases, alias-to-node_modules, uppercase ext', async () => {
  const base = await mkTmp();
  try {
    const dir = path.join(base, 'sess');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'vite.config.mts'), 'export default {};\n');
    let sig = await npmProjectSignalExcludingPackageJson(dir);
    assert.strictEqual(sig.reason, 'vite-config');
    await fs.rm(path.join(dir, 'vite.config.mts'));
    // JSONC tsconfig alias: aliased import is local, not beyond-react.
    await fs.writeFile(path.join(dir, 'tsconfig.json'), '{\n  // comment\n  "compilerOptions": { "paths": { "@lib/*": ["src/lib/*"], }, },\n}\n');
    assert.ok((await loadAliasPrefixes(dir)).includes('@lib/'));
    await fs.writeFile(path.join(dir, 'App.TSX'), "import { x } from '@lib/util';\nimport React from 'react';\nexport const y = x;\n");
    sig = await npmProjectSignalExcludingPackageJson(dir);
    assert.strictEqual(sig.isRealNpmProject, false, JSON.stringify(sig));
    // Uppercase extension is scanned: beyond-react import in .TSX counts.
    await fs.writeFile(path.join(dir, 'App.TSX'), "import axios from 'axios';\nexport const y = axios;\n");
    sig = await npmProjectSignalExcludingPackageJson(dir);
    assert.strictEqual(sig.reason, 'beyond-react-import', JSON.stringify(sig));
    // Builtin-only import is not beyond-react.
    await fs.writeFile(path.join(dir, 'App.TSX'), "import { AsyncLocalStorage } from 'async_hooks';\nexport const y = AsyncLocalStorage;\n");
    sig = await npmProjectSignalExcludingPackageJson(dir);
    assert.strictEqual(sig.isRealNpmProject, false, JSON.stringify(sig));
    // Symlink alias to node_modules must not be traversed for signal.
    await fs.rm(path.join(dir, 'App.TSX'));
    await fs.mkdir(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
    await fs.writeFile(path.join(dir, 'node_modules', 'pkg', 'index.ts'), "import axios from 'axios';\n");
    await fs.symlink(path.join(dir, 'node_modules'), path.join(dir, 'deps-link'));
    sig = await npmProjectSignalExcludingPackageJson(dir);
    assert.strictEqual(sig.isRealNpmProject, false, JSON.stringify(sig));
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

// --- L9/L10/L11: zip ----------------------------------------------------------
function collectZip(): { out: PassThrough; done: Promise<Buffer> } {
  const out = new PassThrough();
  const chunks: Buffer[] = [];
  out.on('data', (c: Buffer) => chunks.push(c));
  const done = new Promise<Buffer>((resolve) => out.on('end', () => resolve(Buffer.concat(chunks))));
  return { out, done };
}

await check('L10/L11: over-long name degrades; exec bit + directory entries preserved', async () => {
  const base = await mkTmp();
  try {
    const script = path.join(base, 'run.sh');
    await fs.writeFile(script, '#!/bin/sh\necho hi\n');
    await fs.chmod(script, 0o755);
    const { out, done } = collectZip();
    const zip = new StreamingZipWriter(out);
    const longName = `${'a'.repeat(70_000)}.txt`;
    const res = await zip.addFile(longName, script);
    assert.notStrictEqual(res, 'added');
    assert.match(res, /skipped/);
    await zip.addDirectory('empty-dir');
    assert.strictEqual(await zip.addFile('run.sh', script), 'added');
    await zip.finish();
    out.end();
    const buf = await done;
    assert.ok(buf.includes(Buffer.from('empty-dir/')), 'directory entry present');
    // Central directory external attributes carry the unix mode in the high 16 bits.
    const cdIdx = buf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    assert.ok(cdIdx >= 0);
    let foundExec = false;
    for (let i = cdIdx; i + 46 <= buf.length; i++) {
      if (buf.readUInt32LE(i) !== 0x02014b50) continue;
      const ext = buf.readUInt32LE(i + 38);
      if (((ext >>> 16) & 0o777) === 0o755) foundExec = true;
    }
    assert.ok(foundExec, 'executable bit preserved in external attributes');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

await check('L9/L10: central-directory reservation + bounded read in source', () => {
  const src = srcOf('streamZip.ts');
  assert.ok(src.includes('centralDirectoryBytes') || src.includes('cdSize'), 'cd size tracked for reservation');
  assert.ok(!src.includes('handle.readFile()'), 'addFile read must be bounded');
  const mem = srcOf('memory.ts');
  assert.ok(mem.includes('skipped-missing'), 'walkers list skipped-missing/symlinks');
});

// --- M8 integration: rename/move through executeServerTool -----------------
await check('M8: session-relative rename/move and owner repo rename work', async () => {
  const base = await mkTmp();
  const prevCwd = process.cwd();
  try {
    await fs.mkdir(path.join(base, 'projects', 'sess_m8', 'src'), { recursive: true });
    await fs.writeFile(path.join(base, 'projects', 'sess_m8', 'src', 'a.ts'), 'export function foo() { return 1; }\n');
    await fs.writeFile(path.join(base, 'projects', 'sess_m8', 'src', 'b.ts'), "import { foo } from './a';\nexport const v = foo();\n");
    await fs.mkdir(path.join(base, 'server', 'agent'), { recursive: true });
    await fs.writeFile(path.join(base, 'server', 'agent', 'x.ts'), 'export function repoFn() { return 2; }\n');
    await fs.writeFile(path.join(base, 'server', 'agent', 'y.ts'), "import { repoFn } from './x';\nexport const w = repoFn();\n");
    process.chdir(base);
    const { executeServerTool } = await import('../geminiService.ts');
    const ctx = { sessionId: 'sess_m8' };
    const renamed = await executeServerTool('rename_symbol', { File: 'src/a.ts', Symbol: 'foo', NewName: 'bar' }, () => {}, ctx) as Record<string, unknown>;
    assert.strictEqual(renamed.success, true, JSON.stringify(renamed));
    assert.ok((await fs.readFile(path.join(base, 'projects', 'sess_m8', 'src', 'b.ts'), 'utf-8')).includes('bar'));
    const moved = await executeServerTool('move_file', { SourcePath: 'src/b.ts', DestinationPath: 'src/c.ts' }, () => {}, ctx) as Record<string, unknown>;
    assert.strictEqual(moved.success, true, JSON.stringify(moved));
    assert.ok(fsSync.existsSync(path.join(base, 'projects', 'sess_m8', 'src', 'c.ts')));
    // R2-P3-S13-M2: a plain repo-shaped spelling in a session turn is
    // ambiguous when the session copy is missing — the repo file is
    // named by absolute path instead (existence never retargets).
    const ambiguous = await executeServerTool('rename_symbol', { File: 'server/agent/x.ts', Symbol: 'repoFn', NewName: 'repoFn2' }, () => {}, ctx) as Record<string, unknown>;
    assert.strictEqual(typeof ambiguous.error, 'string', JSON.stringify(ambiguous));
    const repoRenamed = await executeServerTool('rename_symbol', { File: path.join(base, 'server', 'agent', 'x.ts'), Symbol: 'repoFn', NewName: 'repoFn2' }, () => {}, ctx) as Record<string, unknown>;
    assert.strictEqual(repoRenamed.success, true, JSON.stringify(repoRenamed));
    assert.ok((await fs.readFile(path.join(base, 'server', 'agent', 'y.ts'), 'utf-8')).includes('repoFn2'));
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
