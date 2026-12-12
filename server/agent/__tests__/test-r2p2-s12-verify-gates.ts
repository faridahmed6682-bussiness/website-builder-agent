/**
 * R2-P2-S12 (verify gates) regression tests — Pass 2 slice 12 findings
 * M1-M4, L1-L8. Run: npx tsx server/agent/__tests__/test-r2p2-s12-verify-gates.ts
 */
import assert from 'node:assert';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  checkProjectImportsAndTypes,
  clearProjectCheckCache,
  hasTypeScriptCodeFiles,
} from '../projectTypeCheck.ts';
import { typeGateResultFromCheck } from '../typeGate.ts';
import {
  hasScoreableJsTsFilesDetailed,
  parseAislopJsonOutput,
  runAislopGate,
} from '../verifyGates.ts';
import { listFilesWithExtension, tscRunFingerprint } from '../geminiService.ts';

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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r2p2-s12-'));
const TSCONFIG = JSON.stringify({
  compilerOptions: {
    target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler',
    jsx: 'react-jsx', strict: true, esModuleInterop: true,
    skipLibCheck: true, noEmit: true, isolatedModules: true,
  },
  include: ['src'],
});
async function proj(name: string, pkgDeps: Record<string, string> = {}): Promise<string> {
  const dir = path.join(tmp, name);
  await fsp.mkdir(path.join(dir, 'src'), { recursive: true });
  await fsp.writeFile(path.join(dir, 'package.json'), JSON.stringify({
    name, private: true, type: 'module', dependencies: pkgDeps,
  }));
  await fsp.writeFile(path.join(dir, 'tsconfig.json'), TSCONFIG);
  return dir;
}
async function write(dir: string, rel: string, content: string): Promise<void> {
  const abs = path.join(dir, rel);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, content);
}

// M1: declared-but-uninstalled deep imports pass; exports-mapped installed pass.
await check('M1: deep import of declared uninstalled package is not a false failure', async () => {
  const dir = await proj('m1-uninstalled', { 'fake-uninstalled-pkg': '^1.0.0' });
  await write(dir, 'src/main.ts', "import { mw } from 'fake-uninstalled-pkg/middleware';\nexport const x = mw;\n");
  clearProjectCheckCache();
  const res = await checkProjectImportsAndTypes(dir);
  assert.equal(res.ok, true, JSON.stringify(res.issues));
});
await check('M1: exports-mapped (exact + pattern) installed subpaths resolve', async () => {
  const dir = await proj('m1-exports', { 'fake-pkg': '^1.0.0' });
  await write(dir, 'node_modules/fake-pkg/package.json', JSON.stringify({
    name: 'fake-pkg', version: '1.0.0',
    exports: {
      '.': { types: './index.d.ts', default: './index.js' },
      './feature': { types: './dist/feature.d.ts', default: './dist/feature.js' },
      './widgets/*': { types: './dist/widgets/*.d.ts', default: './dist/widgets/*.js' },
    },
  }));
  await write(dir, 'node_modules/fake-pkg/index.js', 'export const root = 1;\n');
  await write(dir, 'node_modules/fake-pkg/index.d.ts', 'export declare const root: number;\n');
  await write(dir, 'node_modules/fake-pkg/dist/feature.js', 'export const feature = 1;\n');
  await write(dir, 'node_modules/fake-pkg/dist/feature.d.ts', 'export declare const feature: number;\n');
  await write(dir, 'node_modules/fake-pkg/dist/widgets/button.js', 'export const button = 1;\n');
  await write(dir, 'node_modules/fake-pkg/dist/widgets/button.d.ts', 'export declare const button: number;\n');
  await write(dir, 'src/main.ts',
    "import { feature } from 'fake-pkg/feature';\nimport { button } from 'fake-pkg/widgets/button';\nexport const x = feature + button;\n");
  clearProjectCheckCache();
  const res = await checkProjectImportsAndTypes(dir);
  assert.equal(res.ok, true, JSON.stringify(res.issues));
});

// M2: tsconfig resolution.
await check('M2: directory + nested references merge (aliases honoured)', async () => {
  const dir = await proj('m2-refs');
  await write(dir, 'tsconfig.json', JSON.stringify({
    compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true, skipLibCheck: true, noEmit: true },
    references: [{ path: './packages/app' }],
  }));
  await write(dir, 'packages/app/tsconfig.json', JSON.stringify({
    compilerOptions: { strict: true },
    references: [{ path: '../shared' }],
  }));
  await write(dir, 'packages/shared/tsconfig.json', JSON.stringify({
    compilerOptions: { baseUrl: '../../', paths: { '@/*': ['src/*'] } },
  }));
  await write(dir, 'src/util.ts', 'export const util = 1;\n');
  await write(dir, 'src/main.ts', "import { util } from '@/util';\nexport const x = util;\n");
  clearProjectCheckCache();
  const res = await checkProjectImportsAndTypes(dir);
  assert.equal(res.ok, true, JSON.stringify(res.issues));
});
await check('M2: missing reference is a named config error, filesChecked 0 (M3)', async () => {
  const dir = await proj('m2-missing-ref');
  await write(dir, 'tsconfig.json', JSON.stringify({
    compilerOptions: { strict: true },
    references: [{ path: './tsconfig.app.json' }],
  }));
  await write(dir, 'src/main.ts', 'export const x = 1;\n');
  clearProjectCheckCache();
  const res = await checkProjectImportsAndTypes(dir);
  assert.equal(res.ok, false);
  assert.equal(res.filesChecked, 0);
  assert.ok(res.issues.some((i) => i.code === 'TSCONFIG_ERROR' && i.message.includes('tsconfig.app.json')),
    JSON.stringify(res.issues));
});
await check('M2: package-form extends resolves; invalid extends type errors; outside extends rejected', async () => {
  const dir = await proj('m2-extends-pkg');
  await write(dir, 'node_modules/@tsconfig/node20/package.json', JSON.stringify({ name: '@tsconfig/node20', version: '1.0.0' }));
  await write(dir, 'node_modules/@tsconfig/node20/tsconfig.json', JSON.stringify({
    compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true, skipLibCheck: true, noEmit: true },
  }));
  await write(dir, 'tsconfig.json', JSON.stringify({ extends: '@tsconfig/node20', include: ['src'] }));
  await write(dir, 'src/main.ts', 'export const x: string = 1;\n');
  clearProjectCheckCache();
  const res = await checkProjectImportsAndTypes(dir);
  assert.ok(res.issues.some((i) => i.code === 'TS2322'), `strict base must apply: ${JSON.stringify(res.issues)}`);

  const dir2 = await proj('m2-extends-invalid');
  await write(dir2, 'tsconfig.json', JSON.stringify({ extends: 42, compilerOptions: { strict: true } }));
  await write(dir2, 'src/main.ts', 'export const x = 1;\n');
  clearProjectCheckCache();
  const res2 = await checkProjectImportsAndTypes(dir2);
  assert.ok(res2.issues.some((i) => i.code === 'TSCONFIG_ERROR' && i.message.includes('extends')),
    JSON.stringify(res2.issues));

  const dir3 = await proj('m2-extends-outside');
  await fsp.writeFile(path.join(tmp, 'outside-base.json'), JSON.stringify({ compilerOptions: { strict: true } }));
  await write(dir3, 'tsconfig.json', JSON.stringify({ extends: '../outside-base.json', compilerOptions: { strict: true } }));
  await write(dir3, 'src/main.ts', 'export const x = 1;\n');
  clearProjectCheckCache();
  const res3 = await checkProjectImportsAndTypes(dir3);
  assert.ok(res3.issues.some((i) => i.code === 'TSCONFIG_ERROR' && i.message.includes('outside')),
    JSON.stringify(res3.issues));
});
await check('M2: extends paths/baseUrl rebased to declaring config dir', async () => {
  const dir = await proj('m2-rebase');
  await write(dir, 'config/tsconfig.base.json', JSON.stringify({
    compilerOptions: {
      target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler', strict: true,
      skipLibCheck: true, noEmit: true, baseUrl: '..', paths: { '@/*': ['src/*'] },
    },
  }));
  await write(dir, 'tsconfig.json', JSON.stringify({ extends: './config/tsconfig.base.json', include: ['src'] }));
  await write(dir, 'src/util.ts', 'export const util = 1;\n');
  await write(dir, 'src/main.ts', "import { util } from '@/util';\nexport const x = util;\n");
  clearProjectCheckCache();
  const res = await checkProjectImportsAndTypes(dir);
  assert.equal(res.ok, true, JSON.stringify(res.issues));
});

// M3: bounds.
await check('M3: hasTypeScriptCodeFiles bound-hit is unknown (true), not plain-JS', async () => {
  const dir = path.join(tmp, 'm3-bound');
  await fsp.mkdir(dir, { recursive: true });
  for (let i = 0; i < 10; i++) await fsp.writeFile(path.join(dir, `f${i}.txt`), 'x');
  assert.equal(await hasTypeScriptCodeFiles(dir, { maxEntries: 3 }), true);
  assert.equal(await hasTypeScriptCodeFiles(dir), false);
});
await check('M3: tscRunFingerprint past deadline returns a no-replay token', async () => {
  const dir = await proj('m3-fp-deadline');
  for (let i = 0; i < 70; i++) await write(dir, `src/f${i}.ts`, `export const v${i} = ${i};\n`);
  const fp = await tscRunFingerprint(dir, { deadlineMs: Date.now() - 1 });
  assert.ok(fp.startsWith('deadline-exceeded:'), fp.slice(0, 60));
});

// M4: uncapped compile/lint lists + .mts checked.
await check('M4: compile/lint list uncapped with .mts/.cts; .mts-only project is checked', async () => {
  const src = fs.readFileSync(path.resolve(process.cwd(), 'server/agent/geminiService.ts'), 'utf-8');
  assert.ok(src.includes("listFilesWithExtension(projectDir, ['.ts', '.tsx', '.mts', '.cts'], Number.POSITIVE_INFINITY)"));
  assert.ok(src.includes("listFilesWithExtension(lintDir, ['.ts', '.tsx', '.mts', '.cts'], Number.POSITIVE_INFINITY)"));
  const dir = await proj('m4-mts');
  await write(dir, 'src/a.mts', 'export const x: string = 1;\n');
  clearProjectCheckCache();
  const res = await checkProjectImportsAndTypes(dir);
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.ok(res.issues.some((i) => i.code === 'TS2322'), JSON.stringify(res.issues));
});

// L1: fingerprint inputs.
await check('L1: tsc fingerprint sees .js/.json/package.json same-size edits + symlinked pkg', async () => {
  const dir = await proj('l1-fp');
  await write(dir, 'src/main.ts', 'export const x = 1;\n');
  await write(dir, 'src/helper.js', 'export const h = 1;\n');
  await write(dir, 'src/data.json', '{"v":1}\n');
  const fixed = new Date('2026-01-01T00:00:00.000Z');
  for (const rel of ['src/helper.js', 'src/data.json', 'package.json']) {
    await fsp.utimes(path.join(dir, rel), fixed, fixed);
  }
  const fp1 = await tscRunFingerprint(dir);
  await write(dir, 'src/helper.js', 'export const h = 2;\n');
  await fsp.utimes(path.join(dir, 'src/helper.js'), fixed, fixed);
  const fp2 = await tscRunFingerprint(dir);
  assert.notEqual(fp1, fp2, '.js edit must invalidate');
  await write(dir, 'src/data.json', '{"v":2}\n');
  await fsp.utimes(path.join(dir, 'src/data.json'), fixed, fixed);
  const fp3 = await tscRunFingerprint(dir);
  assert.notEqual(fp2, fp3, '.json edit must invalidate');
  const pkg = JSON.parse(await fsp.readFile(path.join(dir, 'package.json'), 'utf-8')) as Record<string, unknown>;
  pkg.version = '2.0.0';
  await fsp.writeFile(path.join(dir, 'package.json'), JSON.stringify({ ...pkg, version: '1.0.0' }));
  await fsp.utimes(path.join(dir, 'package.json'), fixed, fixed);
  const fp4 = await tscRunFingerprint(dir);
  await fsp.writeFile(path.join(dir, 'package.json'), JSON.stringify({ ...pkg, version: '2.0.0' }));
  await fsp.utimes(path.join(dir, 'package.json'), fixed, fixed);
  const fp5 = await tscRunFingerprint(dir);
  assert.notEqual(fp4, fp5, 'package.json edit must invalidate');

  const realPkg = path.join(tmp, 'l1-real-pkg');
  await fsp.mkdir(realPkg, { recursive: true });
  await fsp.writeFile(path.join(realPkg, 'package.json'), JSON.stringify({ name: 'linked-pkg', version: '1.0.0' }));
  await fsp.mkdir(path.join(dir, 'node_modules'), { recursive: true });
  await fsp.symlink(realPkg, path.join(dir, 'node_modules', 'linked-pkg'), 'dir');
  const fp6 = await tscRunFingerprint(dir);
  await fsp.writeFile(path.join(realPkg, 'package.json'), JSON.stringify({ name: 'linked-pkg', version: '2.0.0' }));
  const fp7 = await tscRunFingerprint(dir);
  assert.notEqual(fp6, fp7, 'symlinked package version change must invalidate');

  const realSrc = path.join(tmp, 'l1-real-src');
  await fsp.mkdir(realSrc, { recursive: true });
  await fsp.writeFile(path.join(realSrc, 'x.ts'), 'export const x = 1;\n');
  const linkProj = path.join(tmp, 'l1-link-proj');
  await fsp.mkdir(linkProj, { recursive: true });
  await fsp.symlink(realSrc, path.join(linkProj, 'link'), 'dir');
  const listed = await listFilesWithExtension(linkProj, ['.ts'], Number.POSITIVE_INFINITY);
  // R2-P3-S12-M2 (stricter): a symlinked dir escaping the project is
  // NOT listed — its files must never become tsc roots/fingerprint
  // inputs. An in-project alias still lists under its own prefix.
  assert.equal(listed.length, 0, JSON.stringify(listed));
  await fsp.mkdir(path.join(linkProj, 'real'), { recursive: true });
  await fsp.writeFile(path.join(linkProj, 'real', 'y.ts'), 'export const y = 1;\n');
  await fsp.symlink(path.join(linkProj, 'real'), path.join(linkProj, 'alias'), 'dir');
  const listedInside = await listFilesWithExtension(linkProj, ['.ts'], Number.POSITIVE_INFINITY);
  assert.equal(listedInside.length, 2, JSON.stringify(listedInside));
});

// L2: invalid compilerOptions via checker directly.
await check('L2: invalid compilerOptions value fails the checker itself', async () => {
  const dir = await proj('l2-bad-opts');
  await write(dir, 'tsconfig.json', JSON.stringify({ compilerOptions: { target: 'bogus', strict: true } }));
  await write(dir, 'src/main.ts', 'export const x = 1;\n');
  clearProjectCheckCache();
  const res = await checkProjectImportsAndTypes(dir);
  assert.equal(res.ok, false);
  assert.ok(res.issues.some((i) => i.code === 'TSCONFIG_ERROR'), JSON.stringify(res.issues));
});

// L3: timeout-with-issues classification + verdict recording sites.
await check('L3: timeout with issues lists them; orchestrator/gemini wiring pinned', () => {
  const res = typeGateResultFromCheck({
    ok: false, filesChecked: 3, typeCheckRan: false, timedOut: true,
    typeCheckError: 'TypeScript check timed out after 30s',
    issues: [{ file: 'src/a.ts', line: 1, code: 'TS2322', message: 'bad', category: 'type-error' }],
    unlistedDependencies: [],
  });
  assert.equal(res.timedOut, true);
  assert.match(res.brief, /TS2322/);
  const orch = fs.readFileSync(path.resolve(process.cwd(), 'server/agent/apiOrchestrator.ts'), 'utf-8');
  assert.ok(orch.includes('typeGate.timedOut === true && typeGate.issues.length === 0'));
  const gem = fs.readFileSync(path.resolve(process.cwd(), 'server/agent/geminiService.ts'), 'utf-8');
  // Window 1200, widened from 400: the heavy-child busy-slot branch
  // now sits between the timeout verdict recording and the timeout
  // message (~596 chars), so the old pin went stale while the
  // behaviour (verdict recorded before either return) stayed correct.
  const scaffoldIdx = gem.indexOf("reactScaffoldGateMessage('compile')");
  assert.ok(gem.slice(Math.max(0, scaffoldIdx - 1200), scaffoldIdx).includes('recordCompileVerdict'));
  const timeoutIdx = gem.indexOf("message: 'tsc timed out after 30s'");
  assert.ok(gem.slice(Math.max(0, timeoutIdx - 1200), timeoutIdx).includes('recordCompileVerdict'));
});

// L4: true total.
await check('L4: 30 distinct issues report total 30, stored capped at 25', async () => {
  const dir = await proj('l4-total');
  for (let i = 0; i < 30; i++) {
    await write(dir, `src/f${i}.js`, `import './missing-${i}.js';\nexport const v${i} = ${i};\n`);
  }
  clearProjectCheckCache();
  const res = await checkProjectImportsAndTypes(dir);
  assert.equal(res.issues.length, 25, JSON.stringify(res.issues.length));
  assert.equal(res.totalIssues, 30);
  assert.equal(res.issuesTruncated, true);
  const gate = typeGateResultFromCheck(res);
  assert.match(gate.brief, /30 type\/import issue/);
  assert.match(gate.brief, /of 30 shown/);
});

// L5: malformed package.json + optionalDependencies.
await check('L5: malformed package.json named once, no false-import wall; optionalDeps declared', async () => {
  const dir = await proj('l5-bad-pkg');
  await fsp.writeFile(path.join(dir, 'package.json'), '{ not json');
  await write(dir, 'src/main.ts', "import { x } from 'some-pkg/deep';\nexport const y = x;\n");
  clearProjectCheckCache();
  const res = await checkProjectImportsAndTypes(dir);
  assert.ok(res.issues.some((i) => i.code === 'PACKAGE_JSON_ERROR'), JSON.stringify(res.issues));
  assert.ok(!res.issues.some((i) => i.code === 'UNLISTED_DEP'), JSON.stringify(res.issues));
  assert.ok(!res.issues.some((i) => i.code === 'TS2307'), JSON.stringify(res.issues));

  const dir2 = await proj('l5-optional');
  await fsp.writeFile(path.join(dir2, 'package.json'), JSON.stringify({
    name: 'l5-optional', private: true, optionalDependencies: { 'opt-pkg': '^1.0.0' },
  }));
  await write(dir2, 'src/main.ts', "import { x } from 'opt-pkg/deep';\nexport const y = x;\n");
  clearProjectCheckCache();
  const res2 = await checkProjectImportsAndTypes(dir2);
  assert.equal(res2.ok, true, JSON.stringify(res2.issues));
});

// L6: type-only / dynamic / require / absolute.
await check('L6: type-only, dynamic, require, absolute imports validated', async () => {
  const dir = await proj('l6-imports');
  await write(dir, 'src/real.js', 'export const foo = 1;\n');
  await write(dir, 'public/logo.png', 'png');
  await write(dir, 'src/main.js', [
    "import type { Missing } from './real.js';",
    "import logo from '/logo.png';",
    "const a = import('./missing-dyn.js');",
    "const b = require('./missing-req.js');",
    "import '/missing-abs.js';",
    'export const z = [logo, a, b];',
    '',
  ].join('\n'));
  clearProjectCheckCache();
  const res = await checkProjectImportsAndTypes(dir);
  const messages = res.issues.map((i) => i.message).join('\n');
  assert.match(messages, /Missing/, messages);
  assert.match(messages, /missing-dyn/, messages);
  assert.match(messages, /missing-req/, messages);
  assert.match(messages, /missing-abs/, messages);
  assert.ok(!messages.includes('logo.png'), messages);
});

// L7: cache copies + concurrent sharing.
await check('L7: cached result mutation does not corrupt; concurrent calls get copies', async () => {
  const dir = await proj('l7-cache');
  await write(dir, 'src/main.ts', 'export const x = 1;\n');
  clearProjectCheckCache();
  const first = await checkProjectImportsAndTypes(dir);
  first.issues.push({ file: 'x', code: 'FAKE', message: 'fake', category: 'type-error' });
  const second = await checkProjectImportsAndTypes(dir);
  assert.equal(second.issues.length, 0, JSON.stringify(second.issues));
  assert.notEqual(first, second);
  clearProjectCheckCache();
  const [a, b] = await Promise.all([
    checkProjectImportsAndTypes(dir),
    checkProjectImportsAndTypes(dir),
  ]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.notEqual(a, b);
});

// L8: verifyGates residuals.
await check('L8: aislop score clamped, diagnostics capped', () => {
  const hi = parseAislopJsonOutput(JSON.stringify({ score: 150, label: 'x', scoreable: true, diagnostics: [] }));
  assert.equal(hi?.score, 100);
  const lo = parseAislopJsonOutput(JSON.stringify({
    score: -5, label: 'x', scoreable: true,
    diagnostics: Array.from({ length: 150 }, (_, i) => ({
      filePath: 'a.ts', engine: 'e', rule: 'r', severity: 'warning', message: `m${i}`,
    })),
  }));
  assert.equal(lo?.score, 0);
  assert.equal(lo?.diagnostics.length, 100);
});
await check('L8: scoreable walk bound-hit distinguished; symlinked source found', async () => {
  const dir = path.join(tmp, 'l8-bound');
  await fsp.mkdir(dir, { recursive: true });
  for (let i = 0; i < 10; i++) await fsp.writeFile(path.join(dir, `f${i}.txt`), 'x');
  const bounded = await hasScoreableJsTsFilesDetailed(dir, { maxEntries: 3 });
  assert.deepEqual(bounded, { scoreable: false, boundHit: true });
  const dir2 = path.join(tmp, 'l8-link');
  await fsp.mkdir(path.join(dir2, '.hidden-real'), { recursive: true });
  await fsp.writeFile(path.join(dir2, '.hidden-real', 'app.ts'), 'export const x = 1;\n');
  await fsp.symlink(path.join(dir2, '.hidden-real'), path.join(dir2, 'link'), 'dir');
  const linked = await hasScoreableJsTsFilesDetailed(dir2);
  assert.equal(linked.scoreable, true);
});
await check('L8: killed aislop stdout is not a verdict', async () => {
  const dir = path.join(tmp, 'l8-killed');
  await fsp.mkdir(path.join(dir, 'src'), { recursive: true });
  await fsp.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'l8', private: true }));
  await fsp.writeFile(path.join(dir, 'src', 'a.ts'), 'export const x = 1;\n');
  const bin = path.join(tmp, 'fake-aislop.mjs');
  await fsp.writeFile(bin, [
    '#!/usr/bin/env node',
    "console.log(JSON.stringify({ score: 95, label: 'great', scoreable: true, diagnostics: [] }));",
    'setTimeout(() => {}, 5000);',
    '',
  ].join('\n'));
  await fsp.chmod(bin, 0o755);
  const res = await runAislopGate(dir, { binPath: bin, timeoutMs: 300 });
  assert.equal(res.ran, false, JSON.stringify(res));
  assert.equal(res.skipped, true);
});

console.log(`\n${checks - failures.length}/${checks} checks passed`);
if (failures.length > 0) {
  console.error(`FAILURES:\n${failures.join('\n')}`);
  process.exit(1);
}
