// Audit Pass 3 group F3b regression tests (C18/C19 High + false-clean paths).
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
for (const k of ['GEMINI_API_KEYS', 'GEMINI_API_KEY', 'GROQ_API_KEYS', 'OPENROUTER_API_KEYS', 'GITHUB_TOKEN', 'RENDER_API_KEY']) process.env[k] = '';
const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'pass3-f3b-home-'));
process.chdir(isolated);

let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn(); checks++; console.log(`ok - ${name}`);
}

const parallel = await import('../parallelBuild.ts');
const aider = await import('../aiderEditFormat.ts');
const gemini = await import('../geminiService.ts');
const worker = await import('../../worker/verifyExecutor.ts');
const { repairBudgetCheck } = await import('../verifyEscalation.ts');
const { typeGateResultFromCheck } = await import('../typeGate.ts');
const { collectSnapshotFiles } = await import('../antigravityCoder.ts');

await check('C18-H1 session-prefixed duplicate basenames resolve by suffix', () => {
  const allowed = ['src/components/index.tsx', 'src/pages/index.tsx'];
  const text = [
    'FILE: projects/sess1/src/components/index.tsx',
    '```tsx', 'export const A = 1;', '```',
    'FILE: projects/sess1/src/pages/index.tsx',
    '```tsx', 'export const B = 2;', '```',
  ].join('\n');
  const parsed = parallel.parseCoderOutput(text, allowed);
  assert.match(parsed.get('src/components/index.tsx') ?? '', /const A/);
  assert.match(parsed.get('src/pages/index.tsx') ?? '', /const B/);
});

await check('C18-H1 aider duplicate basenames resolve by suffix', () => {
  const allowed = ['src/components/index.tsx', 'src/pages/index.tsx'];
  const text = [
    '```tsx',
    'projects/sess1/src/pages/index.tsx',
    '<<<<<<< SEARCH', 'old', '=======', 'new', '>>>>>>> REPLACE',
    '```',
  ].join('\n');
  const edits = aider.parseAiderEdits(text, allowed);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].file, 'src/pages/index.tsx');
});

await check('C19-M6 vite build masking never counts as invoking vite', () => {
  for (const fn of [gemini.scriptInvokesViteBuild, worker.scriptInvokesViteBuild]) {
    assert.equal(fn('vite build || true'), false);
    assert.equal(fn('true || vite build'), false);
    assert.equal(fn('vite build | tee log'), false);
    assert.equal(fn('tsc --noEmit && vite build'), true);
    assert.equal(fn('cross-env NODE_ENV=production vite build'), true);
    assert.equal(fn('echo vite build'), false);
  }
  assert.equal(gemini.scriptInvokesTsc('echo tsc'), false);
  assert.equal(gemini.scriptInvokesTsc('tsc --noEmit && vite build'), true);
  assert.equal(gemini.scriptInvokesTsc('tsc --noEmit || true'), false);
});

await check('C19-L2 watch detection shapes', () => {
  for (const fn of [gemini.scriptUsesWatchMode, worker.scriptUsesWatchMode]) {
    assert.equal(fn('npx tsc -w'), true);
    assert.equal(fn('vite --host'), true);
    assert.equal(fn('next dev'), true);
    assert.equal(fn('npm run dev'), true);
    assert.equal(fn('echo --watch'), false);
    assert.equal(fn('vite build'), false);
    assert.equal(fn('cross-env NODE_ENV=production vite build'), false);
  }
});

await check('C19-M6 parsed failed count is a failure verdict input', () => {
  assert.equal(worker.parseFailedTestCount('Tests  2 failed | 5 passed'), 2);
  assert.equal(worker.parseFailedTestCount('5 passed'), 0);
});

await check('C19-M3 ordinary dep range mismatch fails closed', () => {
  assert.equal(worker.toolchainRangeSatisfied('^3.0.0', '4.1.0'), false);
  assert.equal(worker.toolchainRangeSatisfied('^3.0.0', '3.2.0'), true);
  assert.equal(worker.toolchainRangeSatisfied('latest', '3.2.0'), false);
});

await check('C19-M1 repair budget: 3 dispatched rounds allowed, detail splits charges', () => {
  const base = { verifyFailures: 3, repairOutputTokens: 0, turnStartedAtMs: 0 };
  // Two dispatched + one repeated charge = cap, named honestly.
  const capped = repairBudgetCheck({ ...base, repairRounds: 3, repeatedCompileFailures: 1 }, { nowMs: Date.now(), deterministicFailure: true });
  assert.equal(capped.allowed, false);
  assert.match(capped.detail, /2 dispatched/);
  assert.match(capped.detail, /1 repeated-compile/);
  const third = repairBudgetCheck({ ...base, repairRounds: 2, repeatedCompileFailures: 0 }, { nowMs: Date.now(), deterministicFailure: true });
  assert.equal(third.allowed, true);
});

await check('C19-M1 verify-seen failure does not re-charge on compile repeat', () => {
  const dir = fs.mkdtempSync(path.join(isolated, 'proj-'));
  const out = 'src/a.ts(1,1): error TS2304: Cannot find name x';
  assert.equal(gemini.noteCompileFailure(dir, out, { fromVerify: true }), false);
  assert.equal(gemini.noteCompileFailure(dir, out, { fromVerify: true }), true);
  assert.equal(gemini.noteCompileFailure(dir, out), false, 'compile between verifies must not double-charge');
});

await check('C19-M2 type gate suppressed pass is qualified advisory', () => {
  const gate = typeGateResultFromCheck({
    ok: true, filesChecked: 3, issues: [], typeCheckRan: true,
    suppressedUninstalledPackages: ['zod'],
  });
  assert.equal(gate.ok, true);
  assert.match(gate.brief, /NOT fully type-verified/);
  assert.deepEqual(gate.suppressedUninstalledPackages, ['zod']);
});

await check('C18-M3 snapshot collect prefers assigned path over stray basename', async () => {
  const dir = fs.mkdtempSync(path.join(isolated, 'snap-'));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'App.tsx'), 'stray');
  fs.writeFileSync(path.join(dir, 'src', 'App.tsx'), 'assigned');
  fs.writeFileSync(path.join(dir, 'src', 'build'), 'plain file named build');
  const collected = await collectSnapshotFiles(dir, dir, ['src/App.tsx', 'src/build']);
  const byRel = new Map(collected.files.map((f) => [f.rel, f.content]));
  assert.equal(byRel.get('src/App.tsx'), 'assigned');
  assert.equal(byRel.get('src/build'), 'plain file named build', 'C18-L7 skip-dir name file kept');
});

await check('C19-M4 dist reference shapes flag fidelity drop', async () => {
  for (const [name, content] of [
    ['a.ts', 'import x from "./dist";'],
    ['b.ts', 'const p = require("../dist");'],
    ['c.mts', 'fs.readFile("dist");'],
    ['d.html', '<script src="/dist/app.js"></script>'],
    ['package.json', JSON.stringify({ scripts: { test: 'node dist/x.test.js' } })],
  ] as const) {
    const dir = fs.mkdtempSync(path.join(isolated, 'dist-'));
    fs.mkdirSync(path.join(dir, 'dist'));
    fs.writeFileSync(path.join(dir, 'dist', 'x.js'), 'x');
    fs.writeFileSync(path.join(dir, name), content);
    let drops: string[] = [];
    await worker.collectProjectFiles(dir, undefined, { onFidelityDrop: (d) => { drops = d; } });
    assert.ok(drops.includes('skipped-dir'), `${name} should flag dist reference, got ${drops.join(',')}`);
  }
  const dir = fs.mkdtempSync(path.join(isolated, 'dist-ok-'));
  fs.mkdirSync(path.join(dir, 'dist'));
  fs.writeFileSync(path.join(dir, 'dist', 'x.js'), 'x');
  fs.writeFileSync(path.join(dir, 'a.ts'), 'import x from "./distribution/util";');
  let drops: string[] = [];
  await worker.collectProjectFiles(dir, undefined, { onFidelityDrop: (d) => { drops = d; } });
  assert.ok(!drops.includes('skipped-dir'), 'distribution/ is not dist/');
});

await check('C19-L7 empty dirs + exec bit carried, not dropped', async () => {
  const dir = fs.mkdtempSync(path.join(isolated, 'fid-'));
  fs.mkdirSync(path.join(dir, 'public'));
  fs.writeFileSync(path.join(dir, 'run.sh'), '#!/bin/sh\n');
  fs.chmodSync(path.join(dir, 'run.sh'), 0o755);
  let drops: string[] = [];
  let emptyDirs: string[] = [];
  const files = await worker.collectProjectFiles(dir, undefined, {
    onFidelityDrop: (d) => { drops = d; },
    onEmptyDirs: (d) => { emptyDirs = d; },
  });
  assert.ok(files);
  assert.deepEqual(emptyDirs, ['public']);
  assert.ok(!drops.includes('empty-dir') && !drops.includes('exec-bit'));
  const sh = files.find((f) => f.path === 'run.sh');
  assert.equal((sh?.mode ?? 0) & 0o111, 0o111);
});

await check('C18-M1 seed reader refuses cross-session and garbled seeds', async () => {
  const sess = 'seedtest1';
  const sessDir = path.join(isolated, 'projects', sess);
  fs.mkdirSync(path.join(sessDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(sessDir, 'src', 'a.ts'), 'export const a = 1;');
  fs.writeFileSync(path.join(sessDir, 'src', 'bin.ts'), Buffer.from([0xff, 0xfe, 0x41]));
  const otherDir = path.join(isolated, 'projects', 'other99', 'src');
  fs.mkdirSync(otherDir, { recursive: true });
  fs.writeFileSync(path.join(otherDir, 'secret.ts'), 'other session content');
  const seeds = await parallel.readExistingSeedsForFiles(
    ['src/a.ts', 'src/bin.ts'], sess, isolated,
  );
  assert.ok(seeds.some((s) => s.file === 'src/a.ts' && s.content.includes('const a')));
  assert.ok(!seeds.some((s) => s.content.includes('\uFFFD')), 'no garbled seed presented');
  const cross = await parallel.readExistingSeedsForFiles(
    ['projects/other99/src/secret.ts'], undefined, isolated,
  );
  assert.ok(!cross.some((s) => s.content.includes('other session')), 'cross-session seed refused');
});

console.log(`pass3-f3b: ${String(checks)} checks passed`);
