/**
 * RAM S01 (lazy vite + ts-morph) regression tests.
 *
 * vite (~25 MB RSS) and ts-morph (~69 MB RSS) must not load at boot:
 * vite is dynamic-imported only inside server.ts's non-production
 * branch, and ts-morph is dynamic-imported on first checker use in
 * projectTypeCheck.ts (preciseEdit.ts already did this; its remaining
 * ts-morph import is type-only and erased). This suite pins that with
 * a source scan of the boot graph (server.ts + server/**, excluding
 * tests and generated-project scaffold/templates, which are not boot
 * code) and proves the typecheck path still works end to end on a
 * fixture through the now-async entry points.
 * Run: npx tsx server/agent/__tests__/test-ram-lazy-imports.ts
 */
import assert from 'node:assert';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  checkProjectImportsAndTypes,
  clearProjectCheckCache,
  findTsconfigOutsideInputs,
  getTsconfigParseError,
  readMergedTsConfigJson,
  TS_LOAD_FAILED,
  TS_LOAD_TIMED_OUT,
} from '../projectTypeCheck.ts';

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks++;
  try {
    await fn();
    console.log(`  PASS ${name}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL ${name}: ${msg}`);
  }
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** Boot-graph source files: server.ts + server/** minus tests and the
 * scaffold/template trees (generated-project files, never imported by
 * the server itself). */
function bootGraphFiles(): string[] {
  const files = [path.join(REPO_ROOT, 'server.ts')];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '__tests__' || entry.name === 'scaffold' || entry.name === 'templates') continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile() && /\.tsx?$/.test(entry.name)) files.push(abs);
    }
  };
  walk(path.join(REPO_ROOT, 'server'));
  return files;
}

// Static value import (incl. side-effect and require) of the bare
// specifier. `import type ... from 'ts-morph'` is erased at compile
// time and allowed; dynamic import('...') is the whole point.
const STATIC_LAZY_IMPORT =
  /(?:^|\n)\s*import\s+(?!type\b)(?:[^'";]*?\sfrom\s*)?['"](?:vite|ts-morph)['"]|require\(\s*['"](?:vite|ts-morph)['"]\s*\)/;

await check('no static vite/ts-morph import anywhere in the boot graph', () => {
  const offenders: string[] = [];
  for (const file of bootGraphFiles()) {
    const src = fs.readFileSync(file, 'utf-8');
    if (STATIC_LAZY_IMPORT.test(src)) offenders.push(path.relative(REPO_ROOT, file));
  }
  assert.deepEqual(offenders, [], `static vite/ts-morph import in: ${offenders.join(', ')}`);
});

await check("server.ts dynamic-imports vite only inside the non-production branch", () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'server.ts'), 'utf-8');
  // A15-M1: production static serving is the default when dist/
  // exists; Vite requires explicit NODE_ENV=development, so the
  // branch is `if (!serveProduction)`.
  const branchIdx = src.indexOf('if (!serveProduction)');
  const importIdx = src.indexOf("await import('vite')");
  assert.ok(branchIdx !== -1, 'non-production branch not found');
  assert.ok(src.includes("process.env.NODE_ENV !== 'development'"), 'Vite dev middleware must require explicit development');
  assert.ok(importIdx !== -1, "dynamic import('vite') not found");
  assert.ok(importIdx > branchIdx, "import('vite') must sit inside the non-production branch");
  assert.equal(src.split("import('vite')").length - 1, 1, 'exactly one vite dynamic import');
});

await check('projectTypeCheck dynamic-imports ts-morph via a cached loader', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'server', 'agent', 'projectTypeCheck.ts'), 'utf-8');
  assert.ok(src.includes("import('ts-morph')"), "dynamic import('ts-morph') not found");
  const valueSrc = src
    .replace(/typeof import\('ts-morph'\)/g, '')
    .replace(/import\s+type\s[^;]*?from\s+['"]ts-morph['"];?/g, '');
  assert.ok(!/from\s+['"]ts-morph['"]/.test(valueSrc),
    'no static ts-morph value import may remain (type-only aside)');
});

// ---- behaviour fixture: the lazy path still typechecks ----
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ram-lazy-'));
const TSCONFIG = JSON.stringify({
  compilerOptions: {
    target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler',
    strict: true, esModuleInterop: true, skipLibCheck: true,
    noEmit: true, isolatedModules: true,
  },
  include: ['src'],
});
async function proj(name: string): Promise<string> {
  const dir = path.join(tmp, name);
  await fsp.mkdir(path.join(dir, 'src'), { recursive: true });
  await fsp.writeFile(path.join(dir, 'package.json'), JSON.stringify({
    name, private: true, type: 'module', dependencies: {},
  }));
  await fsp.writeFile(path.join(dir, 'tsconfig.json'), TSCONFIG);
  return dir;
}

await check('clean fixture passes the lazy-loaded typecheck', async () => {
  const dir = await proj('clean');
  await fsp.writeFile(path.join(dir, 'src', 'main.ts'),
    'export const add = (a: number, b: number): number => a + b;\n');
  clearProjectCheckCache();
  const res = await checkProjectImportsAndTypes(dir);
  assert.equal(res.ok, true, JSON.stringify(res.issues));
  assert.equal(res.typeCheckRan, true, 'in-process type check must have run');
});

await check('type error in fixture is still caught after lazy load', async () => {
  const dir = await proj('broken');
  await fsp.writeFile(path.join(dir, 'src', 'main.ts'),
    'export const n: number = "not a number";\n');
  clearProjectCheckCache();
  const res = await checkProjectImportsAndTypes(dir);
  assert.equal(res.ok, false, 'type error must fail the check');
  assert.ok(res.issues.some((i) => i.category === 'type-error'), JSON.stringify(res.issues));
});

await check('async tsconfig entry points keep their verdicts', async () => {
  const dir = await proj('cfg');
  await fsp.writeFile(path.join(dir, 'src', 'main.ts'), 'export const x = 1;\n');
  assert.equal(await getTsconfigParseError(dir), null);
  assert.equal(await findTsconfigOutsideInputs(dir), null);
  const merged = await readMergedTsConfigJson(dir);
  assert.equal(merged.configError, undefined);
  assert.equal(merged.compilerOptions.strict, true);
  assert.ok(merged.extraTsConfigFiles.includes('tsconfig.json'));

  const bogus = await proj('cfg-bogus');
  await fsp.writeFile(path.join(bogus, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: 'bogus', include: ['src'] }));
  assert.ok((await getTsconfigParseError(bogus)) !== null, 'expected parse error');
});

await check('no-tsconfig dir needs no ts-morph verdicts', async () => {
  const dir = path.join(tmp, 'no-cfg');
  await fsp.mkdir(dir, { recursive: true });
  assert.equal(await getTsconfigParseError(dir), null);
  assert.equal(await findTsconfigOutsideInputs(dir), null);
  const merged = await readMergedTsConfigJson(dir);
  assert.deepEqual(merged, { compilerOptions: {}, extraTsConfigFiles: [] });
});

await check('P17 M1: load-failure sentinels are distinct infra framing', () => {
  assert.notEqual(TS_LOAD_FAILED, TS_LOAD_TIMED_OUT);
  for (const sentinel of [TS_LOAD_FAILED, TS_LOAD_TIMED_OUT]) {
    assert.match(sentinel, /infrastructure failure, not a code or tsconfig error/);
  }
});

await check('P17 M2: expired deadline bounds the load wait at every entry point', async () => {
  const dir = await proj('bounded');
  await fsp.writeFile(path.join(dir, 'src', 'main.ts'), 'export const x = 1;\n');
  const past = { deadlineMs: Date.now() - 1 };
  assert.equal(await getTsconfigParseError(dir, past), TS_LOAD_TIMED_OUT);
  assert.equal(await findTsconfigOutsideInputs(dir, past), TS_LOAD_TIMED_OUT);
  const merged = await readMergedTsConfigJson(dir, past);
  assert.equal(merged.configError, TS_LOAD_TIMED_OUT);
  assert.deepEqual(merged.extraTsConfigFiles, ['tsconfig.json']);
  // A live budget still gets the real verdict (load already cached).
  assert.equal(await getTsconfigParseError(dir, { deadlineMs: Date.now() + 30_000 }), null);
});

console.log(`\n${String(checks - failures.length)}/${String(checks)} passed`);
if (failures.length > 0) {
  console.log(failures.map((f) => `FAIL ${f}`).join('\n'));
  process.exit(1);
}
