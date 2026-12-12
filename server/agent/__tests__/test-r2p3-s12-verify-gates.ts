/**
 * R2-P3-S12 (verify gates) regression tests — Pass 3 slice 12 findings
 * M1-M5, L1-L7 (C1 excluded, separate hotfix).
 * Run: npx tsx server/agent/__tests__/test-r2p3-s12-verify-gates.ts
 */
import assert from 'node:assert';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  checkProjectImportsAndTypes,
  clearProjectCheckCache,
  getTsconfigParseError,
} from '../projectTypeCheck.ts';
import { parseAislopJsonOutput, parseKnipJsonOutput } from '../verifyGates.ts';
import { gatePreviewOnTypeCheck, listFilesWithExtension } from '../geminiService.ts';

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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r2p3-s12-'));
const TSCONFIG = JSON.stringify({
  compilerOptions: {
    target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler',
    jsx: 'react-jsx', strict: true, esModuleInterop: true,
    skipLibCheck: true, noEmit: true, isolatedModules: true,
  },
  include: ['src'],
});
async function proj(name: string, pkg: Record<string, unknown> = {}): Promise<string> {
  const dir = path.join(tmp, name);
  await fsp.mkdir(path.join(dir, 'src'), { recursive: true });
  await fsp.writeFile(path.join(dir, 'package.json'), JSON.stringify({
    name, private: true, type: 'module', dependencies: {}, ...pkg,
  }));
  await fsp.writeFile(path.join(dir, 'tsconfig.json'), TSCONFIG);
  return dir;
}
async function write(dir: string, rel: string, content: string): Promise<void> {
  const abs = path.join(dir, rel);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, content);
}
async function run(dir: string) {
  clearProjectCheckCache();
  return checkProjectImportsAndTypes(dir);
}

// M1: workspace copy must not judge a declared-but-not-installed-in-project deep import.
await check('M1: deep import of declared pkg present only in workspace node_modules passes', async () => {
  const dir = await proj('m1', { dependencies: { clsx: '^2.0.0' } });
  await write(dir, 'src/main.ts', "import { x } from 'clsx/some-future-subpath';\nexport const y = x;\n");
  const res = await run(dir);
  assert.equal(res.ok, true, JSON.stringify(res.issues));
});

// M2: symlinked file escaping the project is not read/rooted.
await check('M2: symlinked file to outside is not leaked via diagnostics', async () => {
  const outside = path.join(tmp, 'm2-outside');
  await fsp.mkdir(outside, { recursive: true });
  await fsp.writeFile(path.join(outside, 'secret.ts'), "export const s: number = 'SECRET_LITERAL_XYZ';\n");
  const dir = await proj('m2-symlink');
  await fsp.symlink(path.join(outside, 'secret.ts'), path.join(dir, 'src/leak.ts'));
  await write(dir, 'src/main.ts', "import { s } from './leak';\nconst n: number = s;\nexport { n };\n");
  const res = await run(dir);
  assert.ok(!JSON.stringify(res.issues).includes('SECRET_LITERAL_XYZ'), JSON.stringify(res.issues));
});

// M2: compilerOptions paths escaping the project do not load outside files.
await check('M2: tsconfig paths outside project do not leak outside types', async () => {
  const outside = path.join(tmp, 'm2b-outside');
  await fsp.mkdir(outside, { recursive: true });
  await fsp.writeFile(path.join(outside, 'secret.ts'), "export const s: 'SECRET_LITERAL_ABC' = 'SECRET_LITERAL_ABC';\n");
  const dir = await proj('m2-paths');
  await fsp.writeFile(path.join(dir, 'tsconfig.json'), JSON.stringify({
    compilerOptions: {
      target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true,
      skipLibCheck: true, noEmit: true, baseUrl: '.',
      paths: { '@x/*': ['../m2b-outside/*'] },
    },
    include: ['src'],
  }));
  await write(dir, 'src/main.ts', "import { s } from '@x/secret';\nconst n: 'OTHER_LITERAL' = s;\nexport { n };\n");
  const res = await run(dir);
  assert.ok(!JSON.stringify(res.issues).includes('SECRET_LITERAL_ABC'), JSON.stringify(res.issues));
});

// M2: extends through an in-project symlink to an outside config is refused.
await check('M2: extends symlink to outside config is a config error', async () => {
  const outside = path.join(tmp, 'm2c-outside');
  await fsp.mkdir(outside, { recursive: true });
  await fsp.writeFile(path.join(outside, 'base.json'), JSON.stringify({ compilerOptions: { strict: true } }));
  const dir = await proj('m2-extends-link');
  await fsp.symlink(path.join(outside, 'base.json'), path.join(dir, 'base.json'));
  await fsp.writeFile(path.join(dir, 'tsconfig.json'), JSON.stringify({ extends: './base.json', include: ['src'] }));
  await write(dir, 'src/main.ts', 'export const x = 1;\n');
  const res = await run(dir);
  assert.equal(res.ok, false, JSON.stringify(res.issues));
  assert.ok(res.issues.some((i) => i.code === 'TSCONFIG_ERROR'), JSON.stringify(res.issues));
});

// M4: ambient .d.ts declarations are rooted.
await check('M4: ambient .d.ts global + module declarations are visible', async () => {
  const dir = await proj('m4');
  await write(dir, 'src/types.d.ts', "declare global { interface Window { __myFlag: string } }\ndeclare module 'untyped-xyz-pkg' { const v: number; export default v; }\nexport {};\n");
  await write(dir, 'src/main.ts', "import v from 'untyped-xyz-pkg';\nconst f: string = window.__myFlag;\nexport const out = f + String(v);\n");
  const res = await run(dir);
  assert.equal(res.ok, true, JSON.stringify(res.issues));
});

// M5: alias prefix to a real dir already walked still resolves.
await check('M5: imports through both real and alias dir prefixes resolve', async () => {
  const dir = await proj('m5');
  await write(dir, 'packages/app/src/Foo.ts', 'export const Foo = 1;\n');
  await fsp.symlink(path.join(dir, 'packages/app'), path.join(dir, 'link'));
  await write(dir, 'src/main.ts', "import { Foo as A } from '../packages/app/src/Foo';\nimport { Foo as B } from '../link/src/Foo';\nexport const out = A + B;\n");
  const res = await run(dir);
  assert.ok(!res.issues.some((i) => i.code === 'MISSING_IMPORT'), JSON.stringify(res.issues));
});

// L1: non-object compilerOptions is an error, not a silent downgrade.
await check('L1: non-object compilerOptions surfaces as config error', async () => {
  const dir = await proj('l1-bogus');
  await fsp.writeFile(path.join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: 'bogus', include: ['src'] }));
  await write(dir, 'src/main.ts', 'export const x = 1;\n');
  assert.ok((await getTsconfigParseError(dir)) !== null, 'expected parse error');
  const res = await run(dir);
  assert.ok(res.issues.some((i) => i.code === 'TSCONFIG_ERROR'), JSON.stringify(res.issues));
});

// L1: paths target exactly "*" in a subdirectory base rebases with a slash.
await check('L1: paths "*" target in subdir base resolves aliased imports', async () => {
  const dir = await proj('l1-star');
  await write(dir, 'config/base.json', JSON.stringify({
    compilerOptions: { baseUrl: '../src', paths: { '@/*': ['*'] } },
  }));
  await fsp.writeFile(path.join(dir, 'tsconfig.json'), JSON.stringify({
    extends: './config/base.json',
    compilerOptions: {
      target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true,
      skipLibCheck: true, noEmit: true,
    },
    include: ['src'],
  }));
  await write(dir, 'src/Foo.ts', 'export const Foo = 1;\n');
  await write(dir, 'src/main.ts', "import { Foo } from '@/Foo';\nexport const out = Foo;\n");
  const res = await run(dir);
  assert.equal(res.ok, true, JSON.stringify(res.issues));
});

// L2: patching an installed package at the same version invalidates the cache.
await check('L2: same-version package patch invalidates cached verdict', async () => {
  const dir = await proj('l2', { dependencies: { 'fake-pkg': '^1.0.0' } });
  await write(dir, 'node_modules/fake-pkg/package.json', JSON.stringify({
    name: 'fake-pkg', version: '1.0.0', types: './index.d.ts', main: './index.js',
  }));
  await write(dir, 'node_modules/fake-pkg/index.js', 'export const v = 1;\n');
  await write(dir, 'node_modules/fake-pkg/index.d.ts', 'export declare const v: number;\n');
  await write(dir, 'src/main.ts', "import { v } from 'fake-pkg';\nconst n: number = v;\nexport { n };\n");
  clearProjectCheckCache();
  const first = await checkProjectImportsAndTypes(dir);
  assert.equal(first.ok, true, JSON.stringify(first.issues));
  await write(dir, 'node_modules/fake-pkg/index.d.ts', "export declare const v: 'now-a-string';\n");
  const second = await checkProjectImportsAndTypes(dir);
  assert.equal(second.ok, false, 'patched types must invalidate the cached ok verdict');
});

// L3: knip summary + aislop strings are bounded.
await check('L3: knip summary arrays and aislop strings are capped', () => {
  const files = Array.from({ length: 300 }, (_, i) => `src/f${String(i)}.ts`);
  const summary = parseKnipJsonOutput(JSON.stringify({ files, issues: [] }));
  assert.ok(summary.unusedFiles.length <= 200, `unusedFiles ${String(summary.unusedFiles.length)}`);
  const report = parseAislopJsonOutput(JSON.stringify({
    score: 50, diagnostics: [{ filePath: 'x'.repeat(5000), rule: 'r', severity: 'error', message: 'm'.repeat(5000) }],
  }));
  assert.ok(report !== null && report.diagnostics[0].message.length <= 500);
  assert.ok(report !== null && report.diagnostics[0].filePath.length <= 500);
});

// L3: preview gate names truncation instead of presenting the cap as the whole.
await check('L3: gatePreviewOnTypeCheck reports truncated issue list', async () => {
  const dir = await proj('l3-gate');
  const lines = Array.from({ length: 30 }, (_, i) => `import './missing-${String(i)}';`).join('\n');
  await write(dir, 'src/main.ts', `${lines}\nexport const x = 1;\n`);
  clearProjectCheckCache();
  const res = await gatePreviewOnTypeCheck(dir);
  assert.ok(res.typeErrors.some((e) => /more issue|truncat/i.test(e.error)), JSON.stringify(res.typeErrors.slice(-3)));
});

// L4: dependency-section shape, bundled deps, virtual/#imports/self/protocol-relative, namespace export.
await check('L4: non-object dependencies section is a PACKAGE_JSON_ERROR', async () => {
  const dir = await proj('l4-bogus-deps');
  await fsp.writeFile(path.join(dir, 'package.json'), JSON.stringify({
    name: 'l4-bogus-deps', private: true, dependencies: 'react',
  }));
  await write(dir, 'src/main.ts', 'export const x = 1;\n');
  const res = await run(dir);
  assert.ok(res.issues.some((i) => i.code === 'PACKAGE_JSON_ERROR'), JSON.stringify(res.issues));
});
await check('L4: bundled/virtual/#imports/self/protocol-relative/namespace are not false failures', async () => {
  const dir = await proj('l4-specifiers', {
    bundleDependencies: ['bundled-pkg'],
    imports: { '#utils/*': './src/utils/*' },
  });
  await write(dir, 'src/utils/helper.ts', 'export const h = 1;\n');
  await write(dir, 'src/ns.ts', 'export namespace Foo { export const bar = 1; }\n');
  await write(dir, 'src/main.ts', [
    "import { a } from 'bundled-pkg';",
    "import { registerSW } from 'virtual:pwa-register';",
    "import { h } from '#utils/helper';",
    "import { selfThing } from 'l4-specifiers';",
    "import { cdn } from '//cdn.example.com/lib.js';",
    "import { Foo } from './ns';",
    'export const out = [a, registerSW, h, selfThing, cdn, Foo.bar];',
    '',
  ].join('\n'));
  const res = await run(dir);
  assert.ok(!res.issues.some((i) => i.code === 'UNLISTED_DEP' || i.code === 'MISSING_IMPORT' || i.code === 'MISSING_NAMED_EXPORT'),
    JSON.stringify(res.issues));
});

// L5: extension matching is case-insensitive.
await check('L5: listFilesWithExtension matches .TSX case-insensitively', async () => {
  const dir = await proj('l5-case');
  await write(dir, 'src/App.TSX', 'export const App = 1;\n');
  const found = await listFilesWithExtension(dir, ['.ts', '.tsx'], Number.POSITIVE_INFINITY);
  assert.ok(found.some((f) => f.endsWith('App.TSX')), JSON.stringify(found));
});

// L6: exports map is authoritative (null block, types-only condition).
await check('L6: exports null-block and types-only subpaths do not resolve', async () => {
  const dir = await proj('l6', { dependencies: { 'fake-pkg': '^1.0.0' } });
  await write(dir, 'node_modules/fake-pkg/package.json', JSON.stringify({
    name: 'fake-pkg', version: '1.0.0',
    exports: {
      '.': './index.js',
      './blocked': null,
      './types-only': { types: './types-only.d.ts' },
    },
  }));
  await write(dir, 'node_modules/fake-pkg/index.js', 'export const root = 1;\n');
  await write(dir, 'node_modules/fake-pkg/blocked.js', 'export const b = 1;\n');
  await write(dir, 'node_modules/fake-pkg/types-only.d.ts', 'export declare const t: number;\n');
  await write(dir, 'src/main.ts', "import { b } from 'fake-pkg/blocked';\nimport { t } from 'fake-pkg/types-only';\nexport const out = b + t;\n");
  const res = await run(dir);
  const missing = res.issues.filter((i) => i.code === 'MISSING_IMPORT');
  assert.equal(missing.length, 2, JSON.stringify(res.issues));
});

// L7: stale-build check sees past 500 sources and .mts inputs.
await check('L7: stale dist detected past 500 sources / .mts edit', async () => {
  const dir = await proj('l7-stale');
  await write(dir, 'src/main.ts', 'export const x = 1;\n');
  for (let i = 0; i < 600; i++) {
    await write(dir, `src/gen/f${String(i).padStart(3, '0')}.ts`, `export const v${String(i)} = ${String(i)};\n`);
  }
  await write(dir, 'dist/index.html', '<html></html>\n');
  const past = new Date(Date.now() - 120_000);
  const distTime = new Date(Date.now() - 60_000);
  for (const rel of ['src/main.ts', 'package.json', 'tsconfig.json']) {
    await fsp.utimes(path.join(dir, rel), past, past);
  }
  for (let i = 0; i < 600; i++) {
    await fsp.utimes(path.join(dir, `src/gen/f${String(i).padStart(3, '0')}.ts`), past, past);
  }
  await fsp.utimes(path.join(dir, 'dist/index.html'), distTime, distTime);
  await write(dir, 'src/zzz-late.mts', 'export const late = 1;\n');
  clearProjectCheckCache();
  const res = await gatePreviewOnTypeCheck(dir);
  assert.ok(res.typeErrors.some((e) => /[Ss]tale build/.test(e.error)), JSON.stringify(res.typeErrors.slice(-3)));
});

console.log(`\n${String(checks - failures.length)}/${String(checks)} passed`);
if (failures.length > 0) {
  console.log(failures.map((f) => `FAIL ${f}`).join('\n'));
  process.exit(1);
}
