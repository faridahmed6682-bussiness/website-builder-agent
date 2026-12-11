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
import { ensureScaffold, ensureScaffoldForInstall, minimalPackageJson } from '../ensureScaffold.ts';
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

// --- R2-P1-S13 L1: the merge branch splices the id the same way --------
await check('R2 L1: merge path with a hostile session id still yields a parseable package.json', async () => {
  const base = await mkTmp();
  try {
    const hostile = 'we"ird\\id\n';
    const dir = path.join(base, 'projects', 'l1-sess');
    await fs.mkdir(dir, { recursive: true });
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    // A pristine stub (name === session id) forces the GAP-B merge path.
    await fs.writeFile(path.join(dir, 'package.json'), minimalPackageJson(hostile), 'utf-8');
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
    assert.ok(res.created.includes('package.json'), 'stub package.json must be merged, not skipped');
    const pkg = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf-8')) as Record<string, unknown>;
    assert.strictEqual(pkg.name, hostile);
    assert.ok((pkg.scripts as Record<string, string>).build, 'template build script must be merged in');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

// --- R2-P1-S13 L2: a corrupt package.json is repaired, never skipped ------
await check('R2 L2: ensureScaffold backs a corrupt package.json aside and writes the template', async () => {
  const base = await mkTmp();
  try {
    const corrupt = '{ "name": "l2-sess", "dependencies": ';
    const dir = path.join(base, 'projects', 'l2-sess');
    await fs.mkdir(dir, { recursive: true });
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fs.writeFile(path.join(dir, 'package.json'), corrupt, 'utf-8');
    await fs.writeFile(
      path.join(dir, 'src', 'extra.ts'),
      "import { ShoppingCart } from 'lucide-react';\nexport const cart = ShoppingCart;\n",
    );
    const res = await ensureScaffold({
      sessionDir: dir,
      sessionId: 'l2-sess',
      planText: 'ARCHITECTURE: React + TypeScript app with Vite.',
    });
    assert.strictEqual(res.isReact, true);
    assert.ok(res.created.includes('package.json'), 'template package.json must be written over the corrupt one');
    assert.strictEqual(res.corruptPackageJsonBackedUp, 'package.json.corrupt');
    assert.strictEqual(
      await fs.readFile(path.join(dir, 'package.json.corrupt'), 'utf-8'),
      corrupt,
      'the corrupt bytes must survive aside, never deleted',
    );
    const pkg = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf-8')) as Record<string, unknown>;
    assert.strictEqual(pkg.name, 'l2-sess');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

await check('R2 L2: an existing package.json.corrupt is never overwritten — the next backup takes .corrupt.1', async () => {
  const base = await mkTmp();
  try {
    const corrupt = '{ "name": "l2-num", "dependencies": ';
    const dir = path.join(base, 'projects', 'l2-num');
    await fs.mkdir(dir, { recursive: true });
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fs.writeFile(path.join(dir, 'package.json.corrupt'), 'earlier corrupt bytes', 'utf-8');
    await fs.writeFile(path.join(dir, 'package.json'), corrupt, 'utf-8');
    await fs.writeFile(
      path.join(dir, 'src', 'extra.ts'),
      "import { ShoppingCart } from 'lucide-react';\nexport const cart = ShoppingCart;\n",
    );
    const res = await ensureScaffold({
      sessionDir: dir,
      sessionId: 'l2-num',
      planText: 'ARCHITECTURE: React + TypeScript app with Vite.',
    });
    assert.strictEqual(res.corruptPackageJsonBackedUp, 'package.json.corrupt.1');
    assert.strictEqual(await fs.readFile(path.join(dir, 'package.json.corrupt'), 'utf-8'), 'earlier corrupt bytes');
    assert.strictEqual(await fs.readFile(path.join(dir, 'package.json.corrupt.1'), 'utf-8'), corrupt);
    const pkg = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf-8')) as Record<string, unknown>;
    assert.strictEqual(pkg.name, 'l2-num');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

await check('R2 L2: ensureScaffoldForInstall backs a corrupt package.json aside and writes minimal for a non-React session', async () => {
  const base = await mkTmp();
  try {
    const dir = path.join(base, 'projects', 'l2-install');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'package.json'), '{ not json', 'utf-8');
    const res = await ensureScaffoldForInstall(dir, 'l2-install');
    assert.strictEqual(res, 'minimal');
    assert.strictEqual(await fs.readFile(path.join(dir, 'package.json.corrupt'), 'utf-8'), '{ not json');
    const pkg = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf-8')) as Record<string, unknown>;
    assert.strictEqual(pkg.name, 'l2-install');
    assert.deepEqual(pkg.dependencies, {});
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

await check('R2 L2: ensureScaffoldForInstall still returns exists for a parseable stub (no back-aside)', async () => {
  const base = await mkTmp();
  try {
    const dir = path.join(base, 'projects', 'l2-exists');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'package.json'), minimalPackageJson('l2-exists'), 'utf-8');
    assert.strictEqual(await ensureScaffoldForInstall(dir, 'l2-exists'), 'exists');
    assert.strictEqual(await fs.readFile(path.join(dir, 'package.json'), 'utf-8'), minimalPackageJson('l2-exists'));
    let backupExists = true;
    try {
      await fs.stat(path.join(dir, 'package.json.corrupt'));
    } catch {
      backupExists = false;
    }
    assert.strictEqual(backupExists, false, 'a parseable stub must not gain a .corrupt backup');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

// --- R2-P1-S13 L5: symlinked .tsx files / directories count as React -----
await check('R2 L5: a symlinked src/ dir pointing inside the session counts as React', async () => {
  const base = await mkTmp();
  try {
    const dir = path.join(base, 'projects', 'l5-sess');
    // R2-P3-S13-L2 superseded the old hiding place: an alias into a
    // node_modules SUBdirectory is no longer traversed (segment
    // rule), so the real .tsx lives in a plain in-session dir and
    // src/ links to it.
    await fs.mkdir(path.join(dir, 'vendor-src'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'vendor-src', 'App.tsx'),
      "import { ShoppingCart } from 'lucide-react';\nexport default function App() { return <div/>; }\n",
    );
    await fs.symlink(path.join(dir, 'vendor-src'), path.join(dir, 'src'));
    // No React signal in the plan text — the disk walk must find it.
    const res = await ensureScaffold({ sessionDir: dir, sessionId: 'l5-sess', planText: 'Build a shop site.' });
    assert.strictEqual(res.isReact, true, 'the symlinked src/ dir must yield the React signal');
    assert.ok(res.created.includes('package.json'), 'the session must then get the template bundle');
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

await check('R2 L5: a symlinked .tsx file pointing inside the session counts as React', async () => {
  const base = await mkTmp();
  try {
    const dir = path.join(base, 'projects', 'l5-file');
    await fs.mkdir(path.join(dir, 'node_modules', '.vendor'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'node_modules', '.vendor', 'Real.tsx'),
      "import { ShoppingCart } from 'lucide-react';\nexport default function App() { return <div/>; }\n",
    );
    await fs.symlink(path.join(dir, 'node_modules', '.vendor', 'Real.tsx'), path.join(dir, 'link.tsx'));
    const res = await ensureScaffold({ sessionDir: dir, sessionId: 'l5-file', planText: 'Build a shop site.' });
    assert.strictEqual(res.isReact, true, 'the symlinked .tsx file must yield the React signal');
    assert.ok(res.created.includes('package.json'));
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

await check('R2 L5: a symlinked .tsx file escaping the session dir does NOT count as React', async () => {
  const base = await mkTmp();
  try {
    const outside = path.join(base, 'outside');
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(
      path.join(outside, 'App.tsx'),
      "import { ShoppingCart } from 'lucide-react';\nexport default function App() { return <div/>; }\n",
    );
    const dir = path.join(base, 'projects', 'l5-escape');
    await fs.mkdir(dir, { recursive: true });
    await fs.symlink(path.join(outside, 'App.tsx'), path.join(dir, 'link.tsx'));
    const res = await ensureScaffold({ sessionDir: dir, sessionId: 'l5-escape', planText: 'Build a shop site.' });
    assert.strictEqual(res.isReact, false, 'an escaping symlink must not yield the React signal');
    assert.deepEqual(res.created, []);
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

// --- R2-P1-S13 L3: the 4 GiB guard degrades instead of throwing -----------
await check('R2 L3: addFile degrades the 4 GiB ZIP32 refusal to skipped-archive-full instead of throwing', async () => {
  const base = await mkTmp();
  try {
    const out = new PassThrough();
    out.on('data', () => {});
    const zip = new StreamingZipWriter(out);
    const small = path.join(base, 'small.txt');
    await fs.writeFile(small, 'hello');
    // The 4 GiB guard is unreachable at test scale without 4 GiB of
    // archive — probe it by moving the writer's offset to just under
    // the limit, so the real addBuffer refusal fires on a small file.
    const writer = zip as unknown as { offset: number };
    writer.offset = 0xffffffff - 10;
    assert.strictEqual(await zip.addFile('small.txt', small), 'skipped-archive-full');
    writer.offset = 0;
    await zip.finish();
    out.end();
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
});

// --- R2-P1-S13 L4: the lstat→read window is re-validated ------------------
await check('R2 L4: addFile skips a symlinked file (its target never lands in the archive) and still adds a regular file', async () => {
  const base = await mkTmp();
  try {
    const out = new PassThrough();
    out.on('data', () => {});
    const zip = new StreamingZipWriter(out);
    const secret = path.join(base, 'secret.txt');
    await fs.writeFile(secret, 'top-secret-bytes');
    await fs.symlink(secret, path.join(base, 'notes.txt'));
    assert.strictEqual(await zip.addFile('notes.txt', path.join(base, 'notes.txt')), 'skipped-missing');
    const plain = path.join(base, 'plain.txt');
    await fs.writeFile(plain, 'plain-content');
    assert.strictEqual(await zip.addFile('plain.txt', plain), 'added');
    await zip.finish();
    out.end();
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
