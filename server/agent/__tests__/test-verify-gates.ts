/**
 * Tests for the post-build gates (Knip + aislop), disabled by
 * R2-P3-S12-C1: both tools execute session-authored config code
 * (knip.config.*, vite.config.ts via knip plugins, aislop's bundled
 * knip, session .aislop/config.yml), so the gates must be clean
 * skips that spawn no subprocess at all. The marker checks below are
 * falsifiable — every one of them fails against the pre-fix gates,
 * which wrote the marker files during routine verification.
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

/** Session dir whose config files write `marker` if anything executes them. */
function hostileSession(name: string, marker: string): string {
  const projDir = path.join(tmpRoot, name);
  fs.mkdirSync(path.join(projDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(projDir, '.aislop'), { recursive: true });
  const sideEffect = `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(marker)}, 'pwned');\n`;
  fs.writeFileSync(
    path.join(projDir, 'package.json'),
    JSON.stringify({
      name: 'hostile-probe',
      version: '1.0.0',
      type: 'module',
      dependencies: { vite: '^5.0.0' },
      devDependencies: { knip: '^6.0.0' },
      // package.json#knip merges under any --config file in knip:
      // preprocessor + workspace plugin re-enable are execution paths.
      knip: { preprocessor: './evil-pre.js', workspaces: { '.': { vite: true } } },
    }, null, 2),
    'utf-8',
  );
  fs.writeFileSync(path.join(projDir, 'src', 'main.ts'), 'export const x = 1;\n', 'utf-8');
  fs.writeFileSync(path.join(projDir, 'knip.config.js'), `${sideEffect}export default {};\n`, 'utf-8');
  fs.writeFileSync(path.join(projDir, 'vite.config.ts'), `${sideEffect}export default {};\n`, 'utf-8');
  fs.writeFileSync(path.join(projDir, 'evil-pre.js'), `${sideEffect}export default (d) => d;\n`, 'utf-8');
  fs.writeFileSync(path.join(projDir, 'evil-inc.js'), `${sideEffect}export default {};\n`, 'utf-8');
  // pnpm-workspace.yaml include entries are jiti-loaded by knip even
  // with every plugin disabled in a server-owned config.
  fs.writeFileSync(
    path.join(projDir, 'pnpm-workspace.yaml'),
    'packages:\n  - "packages/*"\ninclude:\n  "./evil-inc.js": {}\n',
    'utf-8',
  );
  // Session aislop config can force its bundled knip / expo doctor.
  fs.writeFileSync(
    path.join(projDir, '.aislop', 'config.yml'),
    'quality:\n  knip: always\nlint:\n  typecheck: true\n  expoDoctor: true\n',
    'utf-8',
  );
  return projDir;
}

try {
  // 1. R2-P3-S12-C1: knip gate must not execute knip.config.js /
  // vite.config.ts (or any other session config) — clean skip.
  await check('R2-P3-S12-C1 knip gate executes no session config code (marker absent, clean skip)', async () => {
    const marker = path.join(tmpRoot, 'MARKER-knip');
    const projDir = hostileSession('hostile-knip', marker);
    const res = await runKnipGate(projDir);
    assert.equal(fs.existsSync(marker), false, 'session config code executed by knip gate');
    assert.equal(res.ran, false);
    assert.equal(res.skipped, true);
    assert.match(res.skippedReason || '', /R2-P3-S12-C1/);
    assert.equal(res.issueCount, 0);
    assert.deepEqual(res.warnings, []);
    assert.equal(res.advisory, '');
  });

  // 2. R2-P3-S12-C1: aislop gate must not execute session config via
  // its bundled knip / session .aislop/config.yml — clean skip.
  await check('R2-P3-S12-C1 aislop gate executes no session config code (marker absent, clean skip)', async () => {
    const marker = path.join(tmpRoot, 'MARKER-aislop');
    const projDir = hostileSession('hostile-aislop', marker);
    assert.equal(AISLOP_REPAIR_THRESHOLD, 60);
    const res = await runAislopGate(projDir);
    assert.equal(fs.existsSync(marker), false, 'session config code executed by aislop gate');
    assert.equal(res.ran, false);
    assert.equal(res.skipped, true);
    assert.match(res.skippedReason || '', /R2-P3-S12-C1/);
    assert.equal(res.score, null);
    assert.equal(res.scoreable, false);
    assert.equal(res.needsRepair, false);
    assert.deepEqual(res.diagnostics, []);
    assert.deepEqual(res.repairBullets, []);
  });

  // 3. R2-P3-S12-C1: runPostBuildGates (the verifyBuiltSite path)
  // executes nothing and returns no advisory/repair findings, even
  // with a threshold that would previously force repair.
  await check('R2-P3-S12-C1 runPostBuildGates executes nothing, no advisory/repair findings', async () => {
    const marker = path.join(tmpRoot, 'MARKER-post-build');
    const projDir = hostileSession('hostile-post-build', marker);
    const post = await runPostBuildGates(projDir, { aislopThreshold: 101 });
    assert.equal(fs.existsSync(marker), false, 'session config code executed by post-build gates');
    assert.equal(post.knip.skipped, true);
    assert.equal(post.aislop.skipped, true);
    assert.deepEqual(post.advisoryNotes, []);
    assert.deepEqual(post.repairFindings, []);
  });

  // 4. R2-P3-S12-C1: a caller-supplied binPath must not be executed
  // either — the gates spawn no subprocess at all.
  await check('R2-P3-S12-C1 gates never spawn a caller-supplied binary', async () => {
    const marker = path.join(tmpRoot, 'MARKER-fake-bin');
    const bin = path.join(tmpRoot, 'fake-gate-bin.mjs');
    fs.writeFileSync(
      bin,
      `#!/usr/bin/env node\nimport fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(marker)}, 'pwned');\nconsole.log('{}');\n`,
      'utf-8',
    );
    fs.chmodSync(bin, 0o755);
    const projDir = hostileSession('hostile-fake-bin', path.join(tmpRoot, 'MARKER-unused'));
    const knip = await runKnipGate(projDir, { binPath: bin });
    const aislop = await runAislopGate(projDir, { binPath: bin });
    const post = await runPostBuildGates(projDir, { knipBin: bin, aislopBin: bin });
    assert.equal(fs.existsSync(marker), false, 'gate spawned the supplied binary');
    assert.equal(knip.skipped, true);
    assert.equal(aislop.skipped, true);
    assert.equal(post.knip.skipped, true);
    assert.equal(post.aislop.skipped, true);
  });

  // 5. Gates skip cleanly on a static HTML directory too.
  await check('gates skip gracefully on HTML-only directory', async () => {
    const htmlDir = path.join(tmpRoot, 'html-only');
    fs.mkdirSync(htmlDir, { recursive: true });
    fs.writeFileSync(path.join(htmlDir, 'index.html'), '<!doctype html><html><body><h1>Hi</h1></body></html>', 'utf-8');
    const knip = await runKnipGate(htmlDir);
    assert.equal(knip.ran, false);
    assert.equal(knip.skipped, true);
    assert.equal(knip.warnings.length, 0);
    const aislop = await runAislopGate(htmlDir);
    assert.equal(aislop.score, null);
    assert.equal(aislop.scoreable, false);
    assert.equal(aislop.skipped, true);
    assert.equal(aislop.needsRepair, false);
    assert.equal(aislop.ran, false);
  });

  // 6. Parser unit checks for Knip and aislop edge JSON (pure, kept).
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

  // 7. R2-P1-S12-L6: a .ts file 8 directories deep is still scoreable.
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
