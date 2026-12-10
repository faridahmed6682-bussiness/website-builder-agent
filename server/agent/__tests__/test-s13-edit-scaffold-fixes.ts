// Slice-13 regression tests — server/agent/preciseEdit.ts + streamZip.ts
// fixes (audit slice 13: edit / scaffold).
//
// Run: npx tsx server/agent/__tests__/test-s13-edit-scaffold-fixes.ts
// Exit 0 on pass, non-zero on failure.
//
// Cases:
//   - M1: a React session with no files gains index.html + src/App.tsx
//     from the template (Vite entry point + the component main.tsx
//     imports), so the scaffold is buildable out of the box
//   - L4: a hostile session id (quote / backslash / newline) still
//     yields a parseable package.json with the id as its name
//   - M2: a symlinked file / directory escaping the root is refused by
//     rename_symbol, move_file, ast_grep_search and ast_grep_rewrite
//     (canonical check, not lexical) — and the outside file is untouched
//   - M3: a rename with no tsconfig and rootDir === cwd succeeds but its
//     note discloses the narrowed scope, and the out-of-scope reference
//     is left stale (reported, not silently missed)
//   - M5: a tsconfig whose program reaches outside rootDir is refused;
//     the same layout with an inside-only tsconfig renames fine
//   - M4: addFile degrades a missing file to 'skipped-missing' and an
//     oversized file to 'skipped-too-large' instead of throwing
//   - L6: adding to a writer over a destroyed stream rejects promptly
//     instead of hanging on 'drain' forever
//   - L1: a rewrite with >100 matches lists every changed file
//     (skipped with accounting when the ast-grep binary is absent)

import assert from 'node:assert';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import {
  AST_GREP_BIN,
  isAstGrepAvailable,
  moveTsFile,
  renameSymbol,
  runAstGrepRewrite,
  runAstGrepSearch,
} from '../preciseEdit.ts';
import { ensureScaffold } from '../ensureScaffold.ts';
import { StreamingZipWriter, ZIP_ENTRY_MAX_BYTES } from '../streamZip.ts';

const execFilePromise = promisify(execFile);

const failures: string[] = [];
let checks = 0;

// R2-P1-S29-L2: checks that SKIP (L1 when the ast-grep binary is
// absent) are recorded here and printed in the summary — a PASS with
// skips must not read as full coverage. (Same pattern as
// test-mcp-sentry.ts.)
const skipped: string[] = [];

function skip(note: string): void {
  skipped.push(note);
  console.log(`  (SKIP: ${note})`);
}
async function check(name: string, fn: () => Promise<void>): Promise<void> {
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
  return fs.mkdtemp(path.join(os.tmpdir(), 's13-fix-'));
}

// --- M1: the template now ships the missing entry files --------------------
await check('M1: a React session with no files gains index.html + src/App.tsx', async () => {
  const base = await mkTmp();
  try {
    const dir = path.join(base, 'projects', 'm1-sess');
    await fs.mkdir(dir, { recursive: true });
    // Gap A (main ff99f1f): ensureScaffold needs an npm signal, not just a
    // React plan — a beyond-react import in a non-template file. An empty
    // dir is a Sandpack-style no-op by design.
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'src', 'extra.ts'),
      "import { ShoppingCart } from 'lucide-react';\nexport const cart = ShoppingCart;\n",
    );
    const res = await ensureScaffold({
      sessionDir: dir,
      sessionId: 'm1-sess',
      planText: 'ARCHITECTURE: React + TypeScript app with Vite.',
    });
    assert.strictEqual(res.isReact, true);
    assert.ok(res.created.includes('index.html'), 'index.html must be scaffolded');
    assert.ok(res.created.includes('src/App.tsx'), 'src/App.tsx must be scaffolded');
    assert.ok(res.created.includes('package.json'));
    const html = await fs.readFile(path.join(dir, 'index.html'), 'utf-8');
    assert.match(html, /\/src\/main\.tsx/, 'index.html must load main.tsx');
    const app = await fs.readFile(path.join(dir, 'src', 'App.tsx'), 'utf-8');
    assert.match(app, /export default function App/, 'App.tsx must export the App main.tsx imports');
    const pkg = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf-8')) as Record<string, unknown>;
    assert.strictEqual(pkg.name, 'm1-sess');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

// --- L4: the session id is spliced in as JSON, not raw text -----------------
await check('L4: a hostile session id still yields a parseable package.json', async () => {
  const base = await mkTmp();
  try {
    const hostile = 'we"ird\\id\n';
    const dir = path.join(base, 'projects', 'l4-sess');
    await fs.mkdir(dir, { recursive: true });
    // Gap A (main ff99f1f): ensureScaffold needs an npm signal, not just a
    // React plan — a beyond-react import in a non-template file. An empty
    // dir is a Sandpack-style no-op by design.
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'src', 'extra.ts'),
      "import { ShoppingCart } from 'lucide-react';\nexport const cart = ShoppingCart;\n",
    );
    const res = await ensureScaffold({
      sessionDir: dir,
      sessionId: hostile,
      planText: 'ARCHITECTURE: React + TypeScript app with Vite.',
    });
    assert.strictEqual(res.isReact, true);
    const pkg = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf-8')) as Record<string, unknown>;
    assert.strictEqual(pkg.name, hostile);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

// --- M2: symlink escape -----------------------------------------------------
await check('M2: rename_symbol refuses a symlinked file escaping the root', async () => {
  const base = await mkTmp();
  try {
    const root = path.join(base, 'root');
    const outside = path.join(base, 'outside');
    await fs.mkdir(root, { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(outside, 'secret.ts'), 'export function target() { return 1; }\n');
    await fs.symlink(path.join(outside, 'secret.ts'), path.join(root, 'link.ts'));
    const res = await renameSymbol({ file: 'link.ts', symbol: 'target', newName: 'target2', rootDir: root });
    assert.strictEqual(res.success, false);
    assert.match(res.error ?? '', /outside the working directory/);
    assert.strictEqual(await fs.readFile(path.join(outside, 'secret.ts'), 'utf-8'), 'export function target() { return 1; }\n');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

await check('M2: move_file refuses a symlinked source escaping the root', async () => {
  const base = await mkTmp();
  try {
    const root = path.join(base, 'root');
    const outside = path.join(base, 'outside');
    await fs.mkdir(root, { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(outside, 'secret.ts'), 'export function target() { return 1; }\n');
    await fs.symlink(path.join(outside, 'secret.ts'), path.join(root, 'link.ts'));
    const res = await moveTsFile({ from: 'link.ts', to: 'moved.ts', rootDir: root });
    assert.strictEqual(res.success, false);
    assert.match(res.error ?? '', /stay inside the working directory/);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

await check('M2: ast_grep search/rewrite refuse a symlinked directory escaping the root', async () => {
  const base = await mkTmp();
  try {
    const root = path.join(base, 'root');
    const outside = path.join(base, 'outside');
    await fs.mkdir(root, { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(outside, 'a.ts'), 'export function target() { return 1; }\n');
    await fs.symlink(outside, path.join(root, 'linkdir'));
    const search = await runAstGrepSearch({ pattern: 'target', target: 'linkdir', cwd: root });
    assert.strictEqual(search.skipped, true);
    assert.match(search.reason ?? '', /outside the working directory/);
    const rewrite = await runAstGrepRewrite({ pattern: 'target', rewrite: 'x', target: 'linkdir', cwd: root });
    assert.strictEqual(rewrite.skipped, true);
    assert.match(rewrite.reason ?? '', /outside the working directory/);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

// --- M3: scope narrowing is disclosed ---------------------------------------
await check('M3: no-tsconfig rename with rootDir === cwd reports its narrowed scope', async () => {
  const base = await mkTmp();
  const origCwd = process.cwd();
  try {
    await fs.mkdir(path.join(base, 'sub'), { recursive: true });
    await fs.mkdir(path.join(base, 'other'), { recursive: true });
    await fs.writeFile(path.join(base, 'sub', 'a.ts'), 'export function greet() { return 1; }\n');
    await fs.writeFile(path.join(base, 'other', 'b.ts'), "import { greet } from '../sub/a';\nconsole.log(greet());\n");
    process.chdir(base);
    const res = await renameSymbol({ file: 'sub/a.ts', symbol: 'greet', newName: 'greet2', rootDir: process.cwd() });
    assert.strictEqual(res.success, true);
    assert.match(res.note ?? '', /Scope: no tsconfig found/);
    assert.match(res.note ?? '', /not checked or updated/);
    // The in-scope file was renamed; the out-of-scope reference is
    // left stale — and the note above is what says so.
    assert.strictEqual(await fs.readFile(path.join(base, 'sub', 'a.ts'), 'utf-8'), 'export function greet2() { return 1; }\n');
    assert.match(await fs.readFile(path.join(base, 'other', 'b.ts'), 'utf-8'), /greet\(\)/);
  } finally {
    process.chdir(origCwd);
    await fs.rm(base, { recursive: true, force: true });
  }
});

// --- M5: tsconfig reaching outside the root ---------------------------------
await check('M5: a tsconfig pulling in files outside rootDir is refused', async () => {
  const base = await mkTmp();
  try {
    const proj = path.join(base, 'proj');
    const shared = path.join(base, 'shared');
    await fs.mkdir(proj, { recursive: true });
    await fs.mkdir(shared, { recursive: true });
    await fs.writeFile(
      path.join(proj, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { target: 'ES2020', module: 'ESNext', moduleResolution: 'Bundler', strict: false },
        include: ['./**/*', '../shared/**/*'],
      }),
    );
    await fs.writeFile(path.join(shared, 'x.ts'), 'export function sharedFn() { return 1; }\n');
    await fs.writeFile(path.join(proj, 'a.ts'), 'export function greet() { return 1; }\n');
    const res = await renameSymbol({ file: 'a.ts', symbol: 'greet', newName: 'greet2', rootDir: proj });
    assert.strictEqual(res.success, false);
    assert.match(res.error ?? '', /outside the working directory/);
    assert.strictEqual(await fs.readFile(path.join(proj, 'a.ts'), 'utf-8'), 'export function greet() { return 1; }\n');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

await check('M5 control: an inside-only tsconfig renames fine', async () => {
  const base = await mkTmp();
  try {
    const proj = path.join(base, 'proj');
    await fs.mkdir(proj, { recursive: true });
    await fs.writeFile(
      path.join(proj, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { target: 'ES2020', module: 'ESNext', moduleResolution: 'Bundler', strict: false },
        include: ['./**/*'],
      }),
    );
    await fs.writeFile(path.join(proj, 'a.ts'), 'export function greet() { return 1; }\n');
    const res = await renameSymbol({ file: 'a.ts', symbol: 'greet', newName: 'greet2', rootDir: proj });
    assert.strictEqual(res.success, true);
    assert.strictEqual(await fs.readFile(path.join(proj, 'a.ts'), 'utf-8'), 'export function greet2() { return 1; }\n');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

// --- M4: addFile degrades instead of throwing -------------------------------
await check('M4: addFile returns a status for missing / oversized files', async () => {
  const base = await mkTmp();
  try {
    const out = new PassThrough();
    out.on('data', () => {});
    const zip = new StreamingZipWriter(out);
    assert.strictEqual(await zip.addFile('gone.txt', path.join(base, 'gone.txt')), 'skipped-missing');
    const big = path.join(base, 'big.bin');
    await fs.writeFile(big, Buffer.alloc(ZIP_ENTRY_MAX_BYTES + 1));
    assert.strictEqual(await zip.addFile('big.bin', big), 'skipped-too-large');
    await zip.finish();
    out.end();
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

// --- L6: destroyed stream rejects instead of hanging ------------------------
await check('L6: adding to a writer over a destroyed stream rejects promptly', async () => {
  const out = new PassThrough();
  out.on('data', () => {});
  out.destroy();
  await new Promise((r) => setTimeout(r, 50));
  const zip = new StreamingZipWriter(out);
  const settled = await Promise.race([
    zip.addBuffer('a.txt', Buffer.from('hello')).then(
      () => 'resolved',
      (e: unknown) => `rejected: ${e instanceof Error ? e.message : String(e)}`,
    ),
    new Promise<string>((resolve) => setTimeout(() => resolve('TIMEOUT-HANG'), 5000)),
  ]);
  assert.match(settled, /^rejected: /);
});

// --- L1: >100 matches list every changed file (needs ast-grep) --------------
await check('L1: rewrite with >100 matches lists every changed file', async () => {
  if (!(await isAstGrepAvailable())) {
    // R2-P1-S29-L2: the old version returned here with zero assertions,
    // so the file reported PASS with the >100-match behaviour unverified
    // on this host. The skip is honest ONLY when the binary is genuinely
    // absent from PATH — a broken isAstGrepAvailable() that always
    // returns false must fail instead. `which` is an independent PATH
    // lookup, not a second call to the function under test.
    await assert.rejects(
      execFilePromise('which', [AST_GREP_BIN]),
      'L1 skip is only honest when the ast-grep binary is absent from PATH',
    );
    skip('L1: rewrite with >100 matches lists every changed file (ast-grep binary not installed on this host)');
    return;
  }
  const base = await mkTmp();
  try {
    for (let i = 0; i < 150; i++) {
      // One identifier match per file (ast-grep patterns match AST
      // nodes, so the marker must be an identifier, not a string).
      await fs.writeFile(path.join(base, `f${String(i)}.ts`), `const v${String(i)} = FOO_MARKER;\n`);
    }
    const res = await runAstGrepRewrite({ pattern: 'FOO_MARKER', rewrite: 'BAR_MARKER', target: '.', cwd: base });
    assert.strictEqual(res.available, true);
    assert.strictEqual(res.applied, 150);
    assert.strictEqual(res.changedFiles.length, 150);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

if (failures.length > 0) {
  console.error(`s13-edit-scaffold-fixes: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  if (skipped.length > 0) {
    console.log(`${String(skipped.length)} skipped (not verified in this run — see SKIP lines above):`);
    for (const note of skipped) console.log(`  - ${note}`);
  }
  process.exit(1);
}
console.log(`s13-edit-scaffold-fixes: all ${String(checks)} checks passed`);
if (skipped.length > 0) {
  console.log(`${String(skipped.length)} skipped (not verified in this run — see SKIP lines above):`);
  for (const note of skipped) console.log(`  - ${note}`);
}
