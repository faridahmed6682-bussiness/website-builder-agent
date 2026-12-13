/** Audit Pass1 F3 regression checks (A04/A09/A18/A19). */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectSnapshotFiles } from '../antigravityCoder.ts';
import { elideExecutedWriteArgs, sleepUnlessCancelled } from '../apiOrchestrator.ts';
import { coderUserPrompt } from '../parallelBuild.ts';
import { resolveProjectScriptRunner } from '../geminiService.ts';
import { collectProjectFiles } from '../../worker/verifyExecutor.ts';
import { runPostBuildGates } from '../verifyGates.ts';
import { cancelDeployJob } from '../deployService.ts';

let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks++;
  await fn();
  console.log(`  PASS ${name}`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pass1-f3-'));
try {
  await check('A18-M3/M4/L3 snapshot: assigned first, artefact dirs skipped, binary counted', async () => {
    const dir = path.join(tmp, 'snap');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'const s = `--- END FILE ---`;\n');
    fs.writeFileSync(path.join(dir, 'dist', 'bundle.js'), 'x'.repeat(1000));
    fs.writeFileSync(path.join(dir, 'logo.png'), Buffer.from([0, 1, 2, 0]));
    const c = await collectSnapshotFiles(dir, dir, ['src/a.ts']);
    assert.equal(c.files[0]?.rel, 'src/a.ts');
    assert.ok(c.files[0].content.includes('--- END FILE ---'));
    assert.ok(!c.files.some((f) => f.rel.startsWith('dist/')));
    assert.ok(c.skippedFiles >= 1, 'binary counted');
  });

  await check('A18-M5 coder prompt seeds existing contents', () => {
    const p = coderUserPrompt('task', 'arch', 0, 2, { title: 'P', files: ['index.html'] }, [{ file: 'index.html', content: '<h1>old</h1>' }]);
    assert.ok(p.includes('CURRENT FILE: index.html') && p.includes('<h1>old</h1>'));
  });

  await check('A04-M7 elide executed write args', () => {
    const msgs = [{ role: 'assistant', content: '', tool_calls: [{ id: '1', type: 'function', function: { name: 'write_to_file', arguments: JSON.stringify({ TargetFile: 'a.ts', CodeContent: 'x'.repeat(5000) }) } }] }] as never[];
    elideExecutedWriteArgs(msgs as never);
    const args = (msgs[0] as { tool_calls: Array<{ function: { arguments: string } }> }).tool_calls[0].function.arguments;
    assert.ok(args.length < 1000 && args.includes('a.ts'));
    JSON.parse(args);
  });

  await check('A04-H3 sleepUnlessCancelled wakes on cancel', async () => {
    const t0 = Date.now();
    await sleepUnlessCancelled(5000, () => Date.now() - t0 > 50);
    assert.ok(Date.now() - t0 < 2000);
  });

  await check('A19-L2 watch test scripts refuse', async () => {
    for (const script of ['vitest run --watch', 'jest --watchAll', 'vitest --watch=true']) {
      const r = await resolveProjectScriptRunner('test', { scripts: { test: script } }, tmp);
      assert.ok('noRunner' in r && /--watch/.test(r.message), script);
    }
  });

  await check('A19-L5 root dist exempt from fidelity drops', async () => {
    const dir = path.join(tmp, 'proj');
    fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'src', 'dist'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), '{}');
    fs.writeFileSync(path.join(dir, 'dist', 'index.html'), '<html></html>');
    fs.writeFileSync(path.join(dir, 'src', 'dist', 'data.json'), '{}');
    let drops: string[] = [];
    const files = await collectProjectFiles(dir, undefined, { onFidelityDrop: (d) => { drops = d; } });
    assert.ok(files);
    assert.ok(drops.includes('skipped-dir'), 'nested dist still a drop');
    const dir2 = path.join(tmp, 'proj2');
    fs.mkdirSync(path.join(dir2, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(dir2, 'package.json'), '{}');
    fs.writeFileSync(path.join(dir2, 'dist', 'index.html'), '<html></html>');
    let drops2: string[] = ['unset'];
    await collectProjectFiles(dir2, undefined, { onFidelityDrop: (d) => { drops2 = d; } });
    assert.ok(!drops2.includes('skipped-dir'), `root dist exempt, got ${drops2.join(',')}`);
  });

  await check('A19-M6 gates skipped with reason', async () => {
    const g = await runPostBuildGates(tmp);
    assert.ok(g.knip.skipped && g.knip.skippedReason);
    assert.deepEqual(g.repairFindings, []);
  });

  await check('A09-L5 deploy cancel unknown id is false', () => {
    assert.equal(cancelDeployJob('no-such-job'), false);
  });

  console.log(`test-pass1-f3-fixes: ${checks} checks passed`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
