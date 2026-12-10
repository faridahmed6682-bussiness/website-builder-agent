/**
 * Tests for Item 4 (Knip dead-code gate) and Item 5 (aislop quality gate).
 * Run: npx tsx server/agent/__tests__/test-verify-gates.ts
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  AISLOP_REPAIR_THRESHOLD,
  hasScoreableJsTsFiles,
  parseAislopJsonOutput,
  parseKnipJsonOutput,
  runAislopGate,
  runKnipGate,
  runPostBuildGates,
} from '../verifyGates.ts';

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

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-gates-test-'));

try {
  // 1. Knip gate on temp Vite/React-style TypeScript project
  await check('Knip flags unusedFn and orphan.ts, keeps usedFn clean, never passes --include-entry-exports', async () => {
    const projDir = path.join(tmpRoot, 'knip-proj');
    fs.mkdirSync(path.join(projDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(projDir, 'package.json'),
      JSON.stringify({
        name: 'knip-probe',
        version: '1.0.0',
        type: 'module',
        scripts: { dev: 'vite', build: 'vite build' },
        dependencies: {},
      }, null, 2),
      'utf-8',
    );
    fs.writeFileSync(
      path.join(projDir, 'src', 'main.ts'),
      "import { usedFn } from './util';\nwindow.__probe = usedFn();\n",
      'utf-8',
    );
    fs.writeFileSync(
      path.join(projDir, 'src', 'util.ts'),
      'export function usedFn(): number { return 1; }\nexport function unusedFn(): number { return 2; }\n',
      'utf-8',
    );
    fs.writeFileSync(
      path.join(projDir, 'src', 'orphan.ts'),
      'export const orphanValue = 42;\n',
      'utf-8',
    );

    const gatesSrc = fs.readFileSync(path.resolve(process.cwd(), 'server', 'agent', 'verifyGates.ts'), 'utf-8');
    assert.ok(!gatesSrc.includes("args = ['--directory', resolvedDir, '--reporter', 'json', '--include-entry-exports']"));
    assert.ok(gatesSrc.includes("const args = ['--directory', resolvedDir, '--reporter', 'json']"));

    const res = await runKnipGate(projDir);
    assert.equal(res.ran, true, `knip should run cleanly: ${res.skippedReason || ''}`);
    assert.equal(res.skipped, false);
    assert.ok(
      res.summary.unusedFiles.some((f) => f.endsWith('orphan.ts')),
      `expected src/orphan.ts in unusedFiles, got ${JSON.stringify(res.summary.unusedFiles)}`,
    );
    assert.ok(
      res.summary.unusedExports.some((e) => e.symbol === 'unusedFn'),
      `expected unusedFn in unusedExports, got ${JSON.stringify(res.summary.unusedExports)}`,
    );
    assert.ok(
      !res.summary.unusedExports.some((e) => e.symbol === 'usedFn'),
      `usedFn must NOT be flagged as unused, got ${JSON.stringify(res.summary.unusedExports)}`,
    );
    assert.ok(res.warnings.length >= 2);
    assert.ok(res.advisory.includes('Knip dead-code check'));
  });

  // 2. Knip skips cleanly on static HTML directory without package.json
  await check('Knip skips gracefully when package.json is absent', async () => {
    const htmlDir = path.join(tmpRoot, 'html-only');
    fs.mkdirSync(htmlDir, { recursive: true });
    fs.writeFileSync(path.join(htmlDir, 'index.html'), '<!doctype html><html><body><h1>Hi</h1></body></html>', 'utf-8');

    const res = await runKnipGate(htmlDir);
    assert.equal(res.ran, false);
    assert.equal(res.skipped, true);
    assert.match(res.skippedReason || '', /no package\.json/i);
    assert.equal(res.warnings.length, 0);
  });

  // 3. aislop catches unsafe casts (`as any`) + empty catch + triggers bounded repair when below threshold
  await check('aislop returns real score, catches as any & empty catch, triggers repair below threshold', async () => {
    const slopDir = path.join(tmpRoot, 'slop-proj');
    fs.mkdirSync(path.join(slopDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(slopDir, 'package.json'),
      JSON.stringify({ name: 'slop-probe', version: '1.0.0', type: 'module' }, null, 2),
      'utf-8',
    );
    fs.writeFileSync(
      path.join(slopDir, 'src', 'bad.ts'),
      [
        '// TODO: fix this function later',
        'export function parseUser(input: any): string {',
        '  try {',
        '    console.log(input);',
        '    return (input as any).name;',
        '  } catch {}',
        '  return "";',
        '}',
      ].join('\n'),
      'utf-8',
    );

    assert.equal(AISLOP_REPAIR_THRESHOLD, 60);

    const lowBar = await runAislopGate(slopDir);
    assert.equal(lowBar.ran, true, lowBar.skippedReason);
    assert.equal(lowBar.scoreable, true);
    assert.equal(typeof lowBar.score, 'number');
    assert.ok(
      lowBar.diagnostics.some((d) => d.rule === 'eslint/no-empty'),
      `expected eslint/no-empty diagnostic, got ${JSON.stringify(lowBar.diagnostics)}`,
    );
    assert.ok(
      lowBar.diagnostics.some((d) => d.rule === 'ai-slop/unsafe-type-assertion'),
      `expected ai-slop/unsafe-type-assertion diagnostic, got ${JSON.stringify(lowBar.diagnostics)}`,
    );
    assert.ok(lowBar.repairBullets.length >= 2);

    // Force repair trigger by setting threshold strictly above measured score
    const forcedRepair = await runAislopGate(slopDir, { threshold: (lowBar.score ?? 80) + 1 });
    assert.equal(forcedRepair.needsRepair, true);

    const post = await runPostBuildGates(slopDir, { aislopThreshold: (lowBar.score ?? 80) + 1 });
    assert.ok(post.repairFindings.length >= 2, 'repairFindings populated when score < threshold');
    // Knip remains advisory only (never causes needsRepair by itself when threshold is 0)
    const advisoryOnly = await runPostBuildGates(slopDir, { aislopThreshold: 0 });
    assert.deepEqual(advisoryOnly.repairFindings, []);
    assert.ok(advisoryOnly.knip.warnings.length >= 1, 'knip still reports unused bad.ts warning');
  });

  // 4. aislop degrades gracefully when score is null (HTML-only build)
  await check('aislop handles score === null cleanly on HTML-only directory', async () => {
    const htmlDir = path.join(tmpRoot, 'html-only');
    const res = await runAislopGate(htmlDir);
    assert.equal(res.score, null);
    assert.equal(res.scoreable, false);
    assert.equal(res.skipped, true);
    assert.equal(res.needsRepair, false);
    // VER-L7: a null score means the gate did not run — ran must be
    // false, not true (the old code reported ran:true for a skipped gate).
    assert.equal(res.ran, false);
  });

  // 5. Parser unit checks for Knip and aislop edge JSON
  await check('parseKnipJsonOutput & parseAislopJsonOutput handle edge shapes safely', () => {
    const k = parseKnipJsonOutput(JSON.stringify({
      files: ['src/dead.ts'],
      issues: [{ file: 'src/a.ts', exports: [{ name: 'oldHelper', line: 12 }], dependencies: [{ name: 'unused-pkg' }] }],
    }));
    assert.deepEqual(k.unusedFiles, ['src/dead.ts']);
    assert.deepEqual(k.unusedExports, [{ file: 'src/a.ts', symbol: 'oldHelper', line: 12 }]);
    assert.deepEqual(k.unusedDependencies, ['unused-pkg']);

    const aNull = parseAislopJsonOutput(JSON.stringify({ score: null, label: 'not scored', scoreable: false, diagnostics: [] }));
    assert.ok(aNull);
    assert.equal(aNull.score, null);
    assert.equal(aNull.scoreable, false);
  });

  // 6. R2-P1-S12-L6: a .ts file 8 directories deep is still scoreable
  // (the old depth-6 bound misreported such trees as static projects
  // and the aislop gate never ran).
  await check('hasScoreableJsTsFiles finds a .ts file 8 levels deep', async () => {
    const deepDir = path.join(tmpRoot, 'deep-proj');
    const deepFile = path.join(deepDir, 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'Foo.tsx');
    fs.mkdirSync(path.dirname(deepFile), { recursive: true });
    fs.writeFileSync(deepFile, 'export const Foo = () => null;\n', 'utf-8');
    assert.equal(await hasScoreableJsTsFiles(deepDir), true, 'a .tsx file 8 levels deep must be scoreable');
    const shallowStatic = path.join(tmpRoot, 'shallow-static');
    fs.mkdirSync(shallowStatic, { recursive: true });
    fs.writeFileSync(path.join(shallowStatic, 'index.html'), '<!doctype html><html><body>Hi</body></html>', 'utf-8');
    assert.equal(await hasScoreableJsTsFiles(shallowStatic), false, 'an HTML-only dir must not be scoreable');
  });
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(`\ntest-verify-gates: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`\ntest-verify-gates: all ${String(checks)} checks passed.`);
