// Audit Pass 2 group F3 regression tests (B04/B09/B18/B19 Highs + key Medium/Low helpers).
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';
for (const k of ['GEMINI_API_KEYS','GEMINI_API_KEY','GROQ_API_KEYS','OPENROUTER_API_KEYS','GITHUB_TOKEN','RENDER_API_KEY']) process.env[k] = '';
const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'pass2-f3-home-'));
process.chdir(isolated);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn(); checks++; console.log(`ok - ${name}`);
}

const orchestrator = await import('../apiOrchestrator.ts');
const turnState = await import('../turnState.ts');
const jobs = await import('../jobs.ts');
const { CoalescingMirrorSaver } = await import('../cloudMirror.ts');
const parallel = await import('../parallelBuild.ts');
const { collectSnapshotFiles } = await import('../antigravityCoder.ts');
const gemini = await import('../geminiService.ts');
const { collectProjectFiles } = await import('../../worker/verifyExecutor.ts');

await check('B04-H3/B09-H2 detached queue bounded + wait bounded', async () => {
  assert.equal(orchestrator.MAX_QUEUED_DETACHED_TURNS, 16);
  assert.equal(orchestrator.MAX_QUEUED_DETACHED_TURNS_PER_OWNER, 6);
  const t0 = Date.now();
  assert.equal(await orchestrator.waitForDetachedTurnActive('turn_missing_f3', 60), null);
  assert.ok(Date.now() - t0 < 2000);
});

await check('B04-H1 heartbeat stop paths present', () => {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../..');
  const src = fs.readFileSync(path.join(repoRoot, 'server/agent/apiOrchestrator.ts'), 'utf8');
  assert.ok((src.match(/stopFreeHeartbeat/g) ?? []).length >= 4, 'heartbeat cleared on multiple settle paths');
  assert.ok(src.includes('ensureFreeHeartbeat'), 'heartbeat created lazily on admission');
});

await check('B04-H2 force-finalize refuses a different turn', async () => {
  const turn = turnState.createActiveTurn({
    sessionId: 'f3-force-session', ownerKey: 'legacy', mode: 'general',
    prompt: 'hi', turnId: 'turn_f3_right', jobId: 'job_f3',
  });
  assert.equal(await turnState.forceFinalizeStuckTurn('f3-force-session', 'job_f3', 'x', 'turn_f3_wrong'), false);
  assert.equal(turn.record.status, 'running');
  assert.equal(await turnState.forceFinalizeStuckTurn('f3-force-session', 'job_f3', 'x', 'turn_f3_right'), true);
  assert.notEqual(turn.record.status, 'running');
});

await check('B04-M2 tool-call count key hashes file body', () => {
  const body = 'SECRET_BODY_SHOULD_NOT_APPEAR'.repeat(100);
  const key = orchestrator.toolCallCountKey('write_to_file', { TargetFile: 'a.ts', CodeContent: body });
  assert.ok(!key.includes('SECRET_BODY'));
  assert.ok(key.length < 80);
});

await check('B09-H1 coalescing saver serialises and keeps latest', async () => {
  const saved: number[] = [];
  let active = 0; let maxActive = 0;
  const mirror = {
    load: async () => null,
    save: async (data: number) => {
      active++; maxActive = Math.max(maxActive, active);
      await sleep(data === 1 ? 60 : 5);
      saved.push(data); active--; return true;
    },
  };
  const saver = new CoalescingMirrorSaver<number>();
  saver.enqueue(mirror, 1, 1);
  saver.enqueue(mirror, 2, 2);
  saver.enqueue(mirror, 3, 3);
  assert.equal(await saver.flush(2000), 'saved');
  assert.deepEqual(saved, [1, 3]);
  assert.equal(maxActive, 1);
});

await check('B09-M1 cloud jobs sanitised/deduped/capped', () => {
  const rows = jobs.sanitizeCloudJobs([
    { id: 'job1', prompt: 'x'.repeat(20000), sessionId: 's1', status: 'queued', createdAt: 1, filesChanged: Array.from({length: 500}, (_, i) => `f${i}.ts`) },
    { id: 'job1', prompt: 'dup', sessionId: 's1', status: 'queued', createdAt: 2 },
    { id: 'bad id!', prompt: 'no', sessionId: 's1', status: 'queued', createdAt: 3 },
    { id: 'job2', prompt: 'ok', sessionId: 's2', status: 'nonsense', createdAt: 4 },
  ] as never[]);
  assert.equal(rows.length, 2);
  assert.ok(rows[0].prompt.length <= 8000);
  assert.ok((rows[0].filesChanged?.length ?? 0) <= 200);
});

await check('B18-H1/M1 seeds skip secret/symlink and cap large files', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pass2-f3-seeds-'));
  const sess = path.join(root, 'projects', 'sess1', 'src');
  fs.mkdirSync(sess, { recursive: true });
  fs.writeFileSync(path.join(root, 'projects', 'sess1', '.env'), 'API_KEY=should-not-seed');
  fs.writeFileSync(path.join(root, 'outside.ts'), 'outside-secret');
  fs.symlinkSync(path.join(root, 'outside.ts'), path.join(sess, 'config.ts'));
  fs.writeFileSync(path.join(sess, 'big.ts'), 'a'.repeat(30000));
  fs.writeFileSync(path.join(sess, 'app.ts'), 'export const x = 1;');
  const seeds = await parallel.readExistingSeedsForFiles(
    ['.env', 'src/config.ts', 'src/big.ts', 'src/app.ts'], 'sess1', root,
  );
  const byFile = new Map(seeds.map((s) => [s.file, s]));
  assert.equal(byFile.get('.env')?.omitted, true);
  assert.equal(byFile.get('src/config.ts')?.omitted, true);
  assert.equal(byFile.get('src/big.ts')?.truncated, true);
  assert.ok((byFile.get('src/big.ts')?.content.length ?? 0) <= 20000);
  assert.match(byFile.get('src/app.ts')?.content ?? '', /export const x/);
  assert.ok(!JSON.stringify(seeds).includes('should-not-seed'));
  assert.ok(!JSON.stringify(seeds).includes('outside-secret'));
});

await check('B18-M3/L3 snapshot assigned collect suffix + secret/skip dirs', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pass2-f3-snap-'));
  fs.mkdirSync(path.join(root, 'projects', 'sess1', 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, '.docker'), { recursive: true });
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(root, 'projects', 'sess1', 'src', 'App.tsx'), 'export default 1;');
  fs.writeFileSync(path.join(root, '.docker', 'config.json'), '{"auths":{}}');
  fs.writeFileSync(path.join(root, 'node_modules', 'x.js'), 'x');
  const got = await collectSnapshotFiles(root, root, ['src/App.tsx', '.docker/config.json', 'node_modules/x.js']);
  assert.deepEqual(got.files.map((f) => f.rel), ['projects/sess1/src/App.tsx']);
  assert.ok(got.skippedFiles >= 2);
});

await check('B18-M4/L12 usage normalisation', () => {
  assert.deepEqual(
    parallel.normalizeCoderUsage({ total_input_tokens: -5, total_output_tokens: 0, total_tokens: 123 }),
    { prompt_tokens: 123, completion_tokens: 0, total_tokens: 123 },
  );
  assert.equal(parallel.normalizeCoderUsage({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }), undefined);
});

await check('B19-L3/L4 watch + vite-build detection', () => {
  assert.equal(gemini.scriptUsesWatchMode('vitest run --watch=false'), false);
  assert.equal(gemini.scriptUsesWatchMode('vitest --watchAll=false'), false);
  assert.equal(gemini.scriptUsesWatchMode('tsc -w'), true);
  assert.equal(gemini.scriptUsesWatchMode('vite'), true);
  assert.equal(gemini.scriptUsesWatchMode('nodemon server.js'), true);
  assert.equal(gemini.scriptUsesWatchMode('tsx watch src/index.ts'), true);
  assert.equal(gemini.scriptUsesWatchMode('vite build'), false);
  assert.equal(gemini.scriptInvokesViteBuild('echo vite build'), false);
  assert.equal(gemini.scriptInvokesViteBuild('tsc && vite build'), true);
  assert.equal(gemini.scriptInvokesViteBuild('npx vite build'), true);
});

await check('B19-M4 root dist drop only when referenced', async () => {
  const mk = (referenced: boolean) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pass2-f3-dist-'));
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'main.ts'),
      referenced ? "import data from '../dist/data.json';\nexport default data;" : 'export default 1;');
    fs.writeFileSync(path.join(root, 'dist', 'data.json'), '{}');
    fs.writeFileSync(path.join(root, 'package.json'), '{"scripts":{"build":"tsc"}}');
    return root;
  };
  let drops: string[] = [];
  await collectProjectFiles(mk(true), undefined, { onFidelityDrop: (d) => { drops = d; } });
  assert.ok(drops.includes('skipped-dir'), `referenced dist must drop, got ${drops.join(',')}`);
  drops = [];
  await collectProjectFiles(mk(false), undefined, { onFidelityDrop: (d) => { drops = d; } });
  assert.ok(!drops.includes('skipped-dir'), `unreferenced dist exempt, got ${drops.join(',')}`);
});

await check('B09-H3 daemon kill kills grandchild process group', async () => {
  const started = await gemini.executeServerTool('run_command', {
    CommandLine: 'sleep 30 & echo $! > grandchild.pid; wait',
    IsDaemon: true,
  }, undefined, undefined) as Record<string, unknown>;
  const taskId = String(started.taskId ?? '');
  assert.ok(taskId.startsWith('task_'), `daemon started: ${JSON.stringify(started)}`);
  const pid = Number(fs.readFileSync(path.join(isolated, 'grandchild.pid'), 'utf8').trim());
  assert.ok(pid > 0);
  const killed = gemini.manageBackgroundTask('kill', taskId) as Record<string, unknown>;
  assert.equal(killed.status, 'killed');
  let dead = false;
  for (let i = 0; i < 30; i++) {
    try { process.kill(pid, 0); } catch { dead = true; break; }
    await sleep(100);
  }
  assert.ok(dead, `grandchild ${pid} must die with the daemon group`);
  await gemini.stopAllBackgroundTasks(2000);
});

console.log(`pass2-f3: ${checks} checks passed`);
