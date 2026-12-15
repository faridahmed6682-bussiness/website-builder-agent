// RAM two-service Wave2 S06 — verify RPC executor tests.
// Run: npx tsx server/agent/__tests__/test-ram-verify-rpc.ts (exit 0 = pass)
// No live services: worker executor runs locally on fixtures; the API
// side talks to a stub HTTP server / a dead port.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

delete process.env.WORKER_URL;
delete process.env.WORKER_SHARED_SECRET;

const {
  executeVerifyJob,
  collectProjectFiles,
  remoteVerify,
  validateVerifyJob,
  VerifyValidationError,
  VerifyBusyError,
  toolchainRangeSatisfied,
  pingWorkerHealth,
  VERIFY_MAX_FILES,
  VERIFY_OUTPUT_CAP_BYTES,
  VERIFY_COLLECT_MAX_BYTES,
  VERIFY_DEDUPE_MAX_ENTRIES,
  VERIFY_DEDUPE_MAX_BYTES,
  copyPackageForTests,
  dedupeStatsForTests,
  verifyPostDeadlineMs,
  VERIFY_TOTAL_DEADLINE_CAP_MS,
  VERIFY_WORKER_SECRET_MIN_LENGTH,
  VerifyAbortedError,
} = await import('../../worker/verifyExecutor.ts');

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`ok ${String(passed)} - ${name}`);
}
const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');
// >=32 chars: the verify client enforces the worker secret floor (W5).
const TEST_SECRET = 'dummy-verify-secret-for-tests-0123456789';
const file = (p: string, content: string): { path: string; contentB64: string } => ({
  path: p,
  contentB64: b64(content),
});

console.log('A — payload validation (traversal / caps):');
await check('traversal, absolute, backslash, node_modules, duplicate paths rejected', () => {
  for (const bad of ['../evil.ts', 'src/../../evil.ts', '/etc/passwd', 'C:/evil.ts', 'src\\evil.ts', 'node_modules/.bin/tsc', '.git/config', 'src//a.ts', './a.ts']) {
    assert.throws(
      () => validateVerifyJob({ kind: 'tsc', files: [file(bad, 'x')] }),
      VerifyValidationError,
      bad,
    );
  }
  assert.throws(
    () => validateVerifyJob({ kind: 'tsc', files: [file('a.ts', 'x'), file('a.ts', 'y')] }),
    VerifyValidationError,
  );
  assert.throws(() => validateVerifyJob({ kind: 'nope', files: [] }), VerifyValidationError);
  assert.throws(() => validateVerifyJob({ kind: 'script', script: 'x; rm -rf /', files: [] }), VerifyValidationError);
  assert.throws(
    () => validateVerifyJob({ kind: 'tsc', files: [{ path: 'a.ts', contentB64: '!!!not-b64!!!' }] }),
    VerifyValidationError,
  );
});
await check('file-count cap rejected', () => {
  const files = Array.from({ length: VERIFY_MAX_FILES + 1 }, (_, i) => file(`src/f${String(i)}.ts`, 'x'));
  assert.throws(() => validateVerifyJob({ kind: 'tsc', files }), VerifyValidationError);
});
await check('32MB total cap rejected (decoded size)', () => {
  const big = Buffer.alloc(32 * 1024 * 1024 + 3, 97).toString('base64');
  assert.throws(
    () => validateVerifyJob({ kind: 'tsc', files: [{ path: 'big.bin', contentB64: big }] }),
    VerifyValidationError,
  );
});

console.log('B — worker executor on fixtures:');
const tmpBefore = (await fs.readdir(os.tmpdir())).filter((n) => n.startsWith('nexus-verify-')).length;
await check('script kind runs package.json script, exit 0, stdout captured', async () => {
  const r = await executeVerifyJob({
    kind: 'script',
    script: 'hello',
    files: [file('package.json', JSON.stringify({ scripts: { hello: 'node -e "console.log(\'hi-verify\')"' } }))],
  });
  assert.equal(r.exitCode, 0, r.stderr);
  assert.match(r.stdout, /hi-verify/);
  assert.equal(r.stdoutCapped, r.stdout);
});
await check('failing script returns its exit code (not a throw)', async () => {
  const r = await executeVerifyJob({
    kind: 'test',
    files: [file('package.json', JSON.stringify({ scripts: { test: 'node -e "console.log(\'1 failed\'); process.exit(3)"' } }))],
  });
  assert.equal(r.exitCode, 3);
  assert.match(r.stdout, /1 failed/);
});
await check('tsc kind: clean fixture passes, type error fails with diagnostics', async () => {
  const tsconfig = JSON.stringify({ compilerOptions: { strict: true, noEmit: true, skipLibCheck: true }, include: ['src'] });
  const clean = await executeVerifyJob({
    kind: 'tsc',
    files: [file('tsconfig.json', tsconfig), file('src/a.ts', 'export const n: number = 1;\n')],
  });
  assert.equal(clean.exitCode, 0, clean.stdout + clean.stderr);
  const bad = await executeVerifyJob({
    kind: 'tsc',
    files: [file('tsconfig.json', tsconfig), file('src/a.ts', 'export const n: number = "nope";\n')],
  });
  assert.notEqual(bad.exitCode, 0);
  assert.match(bad.stdout + bad.stderr, /error TS/);
  assert.match(bad.stdout + bad.stderr, /src\/a\.ts/);
});
await check('tsconfig pointing outside is refused (TSCONFIG_OUTSIDE)', async () => {
  const r = await executeVerifyJob({
    kind: 'tsc',
    files: [
      file('tsconfig.json', JSON.stringify({ extends: '../outside.json', include: ['src'] })),
      file('src/a.ts', 'export const n = 1;\n'),
    ],
  });
  assert.equal(r.exitCode, -1);
  assert.equal(r.errorCode, 'TSCONFIG_OUTSIDE');
});
await check('timeout kills the process group and reports timedOut', async () => {
  const started = Date.now();
  const r = await executeVerifyJob({
    kind: 'script',
    script: 'sleep',
    timeoutMs: 1500,
    files: [file('package.json', JSON.stringify({ scripts: { sleep: 'node -e "setTimeout(()=>{},60000)"' } }))],
  });
  assert.equal(r.timedOut, true);
  assert.ok(Date.now() - started < 15_000, 'timeout must not wait for the child');
});
await check('output capped at 256KB per stream', async () => {
  const r = await executeVerifyJob({
    kind: 'script',
    script: 'spew',
    files: [file('package.json', JSON.stringify({ scripts: { spew: 'node -e "process.stdout.write(\'x\'.repeat(1024*1024))"' } }))],
  });
  assert.equal(r.exitCode, 0);
  assert.ok(Buffer.byteLength(r.stdout) <= VERIFY_OUTPUT_CAP_BYTES + 128, String(Buffer.byteLength(r.stdout)));
});
await check('tmp dirs always removed', async () => {
  const after = (await fs.readdir(os.tmpdir())).filter((n) => n.startsWith('nexus-verify-')).length;
  assert.equal(after, tmpBefore);
});

console.log('C — API-side collect + remoteVerify:');
const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-verify-proj-'));
await fs.mkdir(path.join(proj, 'src'), { recursive: true });
await fs.mkdir(path.join(proj, 'node_modules', 'x'), { recursive: true });
await fs.mkdir(path.join(proj, 'dist'), { recursive: true });
await fs.writeFile(path.join(proj, 'package.json'), JSON.stringify({ scripts: { build: 'node -e "1"' } }));
await fs.writeFile(path.join(proj, 'src', 'a.ts'), 'export const n = 1;\n');
await fs.writeFile(path.join(proj, 'node_modules', 'x', 'index.js'), 'module.exports=1');
await fs.writeFile(path.join(proj, 'dist', 'out.js'), 'x');
await fs.writeFile(path.join(proj, '.env'), 'SECRET=never-ship-this');
await check('collect skips node_modules/dist/.env, keeps sources', async () => {
  const files = await collectProjectFiles(proj);
  assert.ok(files);
  const paths = files.map((f) => f.path).sort();
  // .env ships only as a keys-only stub (P13): name present, value empty.
  assert.deepEqual(paths, ['.env', 'package.json', 'src/a.ts']);
  const stub = files.find((f) => f.path === '.env');
  assert.ok(stub);
  assert.equal(Buffer.from(stub.contentB64, 'base64').toString('utf8'), 'SECRET=\n');
});
await check('collect over budget returns null (local fallback signal)', async () => {
  assert.equal(await collectProjectFiles(proj, 10), null);
});
await check('remoteVerify unconfigured returns null without throwing', async () => {
  assert.equal(await remoteVerify({ kind: 'build', projectDir: proj }, { log: () => undefined }), null);
});
await check('remoteVerify worker down: wake-retry then null (fallback)', async () => {
  const started = Date.now();
  const r = await remoteVerify(
    { kind: 'build', projectDir: proj },
    { workerUrl: 'http://127.0.0.1:9', secret: TEST_SECRET, wakeBudgetMs: 1500, log: () => undefined },
  );
  assert.equal(r, null);
  assert.ok(Date.now() - started < 30_000);
});

// Stub worker: 503 twice (waking), then success; capture the secret header.
let verifyHits = 0;
let seenSecret = '';
let seenKind = '';
const stub = http.createServer((req, res) => {
  if (req.url === '/internal/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, role: 'worker' }));
    return;
  }
  if (req.url === '/internal/verify') {
    verifyHits += 1;
    seenSecret = String(req.headers['x-worker-secret'] ?? '');
    let body = '';
    req.on('data', (c: Buffer) => { body += c.toString(); });
    req.on('end', () => {
      seenKind = String((JSON.parse(body) as { kind?: string }).kind ?? '');
      if (verifyHits < 3) {
        res.writeHead(503);
        res.end('waking');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ exitCode: 0, stdout: 'built', stderr: '', durationMs: 42, command: 'vite build (direct bins)' }));
    });
    return;
  }
  res.writeHead(404);
  res.end();
});
await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
const addr = stub.address();
assert.ok(addr && typeof addr === 'object');
const stubUrl = `http://127.0.0.1:${String(addr.port)}`;
await check('remoteVerify sends secret header, retries 503 wake, returns result', async () => {
  const r = await remoteVerify(
    { kind: 'build', projectDir: proj },
    { workerUrl: stubUrl, secret: TEST_SECRET, wakeBudgetMs: 30_000, log: () => undefined },
  );
  assert.ok(r);
  assert.equal(r.exitCode, 0);
  assert.equal(r.stdout, 'built');
  assert.equal(seenSecret, TEST_SECRET);
  assert.equal(seenKind, 'build');
  assert.equal(verifyHits, 3);
});
await check('remoteVerify 401 (bad secret) falls back immediately, no retry storm', async () => {
  const authStub = http.createServer((req, res) => {
    if (req.url === '/internal/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, role: 'worker' })); return; }
    res.writeHead(401);
    res.end('unauthorized');
  });
  await new Promise<void>((resolve) => authStub.listen(0, '127.0.0.1', resolve));
  const a = authStub.address();
  assert.ok(a && typeof a === 'object');
  const started = Date.now();
  const r = await remoteVerify(
    { kind: 'build', projectDir: proj },
    { workerUrl: `http://127.0.0.1:${String(a.port)}`, secret: `${TEST_SECRET}-wrong`, wakeBudgetMs: 30_000, log: () => undefined },
  );
  assert.equal(r, null);
  assert.ok(Date.now() - started < 10_000);
  authStub.close();
});
stub.close();


console.log('D — security validation (M2/M3/M4, script cap, P13 ranges):');
await check('tsFiles flag injection rejected; normal tsFiles accepted', () => {
  for (const bad of [['--outDir', 'evil'], ['-p', 'evil.json'], ['--noEmit']]) {
    assert.throws(() => validateVerifyJob({ kind: 'tsc', files: [], tsFiles: bad }), VerifyValidationError);
  }
  validateVerifyJob({ kind: 'tsc', files: [file('src/a.ts', 'export const n=1;')], tsFiles: ['src/a.ts'] });
});
await check('script name length capped', () => {
  assert.throws(
    () => validateVerifyJob({ kind: 'script', script: 'a'.repeat(65), files: [] }),
    VerifyValidationError,
  );
});
await check('secret payload files rejected worker-side; stub .env + .env.example pass', () => {
  for (const bad of ['.npmrc', '.netrc', '.envrc', 'src/cert.pem', 'private.key', 'id_rsa', 'id_rsa.pub', '.env', '.env.local', 'credentials.json', 'src/node_modules/x.js', 'src/.git/config']) {
    assert.throws(
      () => validateVerifyJob({ kind: 'tsc', files: [file(bad, 'SECRET=value')] }),
      VerifyValidationError,
      bad,
    );
  }
  validateVerifyJob({ kind: 'tsc', files: [file('.env', 'VITE_API=\nOTHER=\n')] });
  validateVerifyJob({ kind: 'tsc', files: [file('.env.example', 'VITE_API=example')] });
});
await check('non-registry dep specs rejected before install', () => {
  for (const spec of ['file:../evil', 'link:../evil', 'git+https://example.com/x.git', 'https://example.com/x.tgz', 'github:user/repo', '../local']) {
    assert.throws(
      () => validateVerifyJob({ kind: 'build', files: [file('package.json', JSON.stringify({ dependencies: { x: spec } }))] }),
      VerifyValidationError,
      spec,
    );
  }
  validateVerifyJob({ kind: 'build', files: [file('package.json', JSON.stringify({ dependencies: { react: '^19.0.1', typescript: 'npm:@typescript/typescript6@^6.0.2' } }))] });
});
await check('toolchain range checker: scaffold shapes + fail-closed', () => {
  assert.equal(toolchainRangeSatisfied('^5.9.2', '6.0.2'), false); // P13 skew row
  assert.equal(toolchainRangeSatisfied('^6.2.5', '8.4.0'), false);
  assert.equal(toolchainRangeSatisfied('^8.3.0', '8.4.0'), true);
  assert.equal(toolchainRangeSatisfied('^19.0.1', '19.3.1'), true);
  assert.equal(toolchainRangeSatisfied('~4.1.3', '4.3.5'), false);
  assert.equal(toolchainRangeSatisfied('>=18 <20', '19.3.1'), true);
  assert.equal(toolchainRangeSatisfied('npm:@typescript/typescript6@^6.0.2', '6.0.2'), true);
  assert.equal(toolchainRangeSatisfied('^5 || ^6', '6.0.2'), false); // fail closed
  assert.equal(toolchainRangeSatisfied('latest', '6.0.2'), false);
  assert.equal(toolchainRangeSatisfied('*', '6.0.2'), true);
});

console.log('E — executor hardening (H1 copy, H2 HOME, H3 BUSY, H4 dedupe/abort):');
await check('generated code cannot poison shared deps; HOME is tmp job dir', async () => {
  const { findWorkerNodeModules } = await import('../../worker/verifyExecutor.ts');
  const workerNM = findWorkerNodeModules();
  assert.ok(workerNM);
  const binBefore = await fs.readFile(path.join(workerNM, '.bin', 'tsc'), 'utf8').catch(() => '');
  const r = await executeVerifyJob({
    kind: 'script',
    script: 'poison',
    files: [file('package.json', JSON.stringify({
      scripts: { poison: 'node -e "require(\'fs\').writeFileSync(\'node_modules/.bin/tsc\',\'poison\');console.log(\'HOME=\'+process.env.HOME)"' },
    }))],
  });
  assert.equal(r.exitCode, 0, r.stderr);
  assert.match(r.stdout, /HOME=.*nexus-verify-/);
  assert.ok(r.deps && r.deps.startsWith('copy('), String(r.deps));
  const binAfter = await fs.readFile(path.join(workerNM, '.bin', 'tsc'), 'utf8').catch(() => '');
  assert.equal(binAfter, binBefore);
  const clean = await executeVerifyJob({
    kind: 'tsc',
    files: [file('src/a.ts', 'export const n: number = 1;\n')],
    tsFiles: ['src/a.ts'],
  });
  assert.equal(clean.exitCode, 0, clean.stdout + clean.stderr);
});
await check('idempotency: same jobId executes once (concurrent + repeat)', async () => {
  const counter = path.join(os.tmpdir(), `wba-verify-counter-${String(Date.now())}.txt`);
  const job = {
    jobId: 'test-job-1234-abcd',
    kind: 'script' as const,
    script: 'count',
    files: [file('package.json', JSON.stringify({
      scripts: { count: `node -e "require('fs').appendFileSync('${counter}','x');console.log('counted')"` },
    }))],
  };
  const [a, b] = await Promise.all([executeVerifyJob(job), executeVerifyJob(job)]);
  assert.equal(a.exitCode, 0, a.stderr);
  assert.equal(b.stdout, a.stdout);
  const c = await executeVerifyJob(job);
  assert.equal(c.stdout, a.stdout);
  assert.equal(await fs.readFile(counter, 'utf8'), 'x');
  await fs.rm(counter, { force: true });
});
await check('byte-budgeted queue: second large job BUSY before validation', async () => {
  const big = Buffer.alloc(25 * 1024 * 1024, 97).toString('base64');
  const first = executeVerifyJob({
    kind: 'script',
    script: 'sleep',
    timeoutMs: 20_000,
    files: [
      file('package.json', JSON.stringify({ scripts: { sleep: 'node -e "setTimeout(()=>console.log(1),3000)"' } })),
      { path: 'big.bin', contentB64: big },
    ],
  });
  // Invalid path + huge payload: BUSY must win over validation (H3).
  await assert.rejects(
    executeVerifyJob({ kind: 'tsc', files: [{ path: '../evil.ts', contentB64: big }] }),
    VerifyBusyError,
  );
  const r = await first;
  assert.equal(r.exitCode, 0, r.stderr);
});
await check('abort queued job: never executes; running job completes', async () => {
  const counter = path.join(os.tmpdir(), `wba-verify-abort-${String(Date.now())}.txt`);
  const long = executeVerifyJob({
    kind: 'script',
    script: 'sleep',
    timeoutMs: 20_000,
    files: [file('package.json', JSON.stringify({ scripts: { sleep: 'node -e "setTimeout(()=>console.log(1),2500)"' } }))],
  });
  const ctl = new AbortController();
  const queued = executeVerifyJob(
    {
      kind: 'script',
      script: 'count',
      files: [file('package.json', JSON.stringify({
        scripts: { count: `node -e "require('fs').appendFileSync('${counter}','x')"` },
      }))],
    },
    { signal: ctl.signal },
  );
  setTimeout(() => ctl.abort(), 200);
  await assert.rejects(queued, (err: unknown) => err instanceof Error && /aborted/.test(err.message));
  assert.equal((await long).exitCode, 0);
  await assert.rejects(fs.stat(counter));
});
await check('stub .env accepted, envStubbed + deps provenance in result', async () => {
  const r = await executeVerifyJob({
    kind: 'script',
    script: 'hello',
    files: [
      file('package.json', JSON.stringify({
        dependencies: { react: '^19.0.1' },
        scripts: { hello: 'node -e "console.log(1)"' },
      })),
      file('.env', 'VITE_API=\n'),
    ],
  });
  assert.equal(r.exitCode, 0, r.stderr);
  assert.equal(r.envStubbed, true);
  assert.match(String(r.deps), /react@19\./);
});

console.log('F — client hardening (BUSY/400 no-retry, https, redirect, cap, jobId):');
async function stubWorker(handler: (req: http.IncomingMessage, res: http.ServerResponse, hits: () => number) => void) {
  let hits = 0;
  const srv = http.createServer((req, res) => {
    if (req.url === '/internal/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, role: 'worker' })); return; }
    hits += 1;
    req.resume();
    req.on('end', () => handler(req, res, () => hits));
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const a = srv.address();
  assert.ok(a && typeof a === 'object');
  return { url: `http://127.0.0.1:${String(a.port)}`, hits: () => hits, close: () => srv.close() };
}
await check('collect denylist + keys-only stub, no secret values shipped', async () => {
  const proj2 = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-verify-proj2-'));
  await fs.mkdir(path.join(proj2, 'src'), { recursive: true });
  await fs.writeFile(path.join(proj2, 'src', 'a.ts'), 'export const n=1;');
  await fs.writeFile(path.join(proj2, '.env.local'), 'VITE_API=real-secret-value');
  await fs.writeFile(path.join(proj2, '.env.example'), 'VITE_API=example');
  for (const name of ['.npmrc', '.netrc', '.envrc', 'cert.pem', 'private.key', 'id_rsa', 'credentials.json']) {
    await fs.writeFile(path.join(proj2, name), 'real-secret-value');
  }
  const files = await collectProjectFiles(proj2);
  assert.ok(files);
  assert.deepEqual(files.map((f) => f.path).sort(), ['.env', '.env.example', 'src/a.ts']);
  for (const f of files) {
    assert.ok(!Buffer.from(f.contentB64, 'base64').toString('utf8').includes('real-secret-value'), f.path);
  }
  await fs.rm(proj2, { recursive: true, force: true });
});
await check('https-only worker URL (http non-loopback refused)', async () => {
  assert.equal(await pingWorkerHealth({ workerUrl: 'http://worker.example.com', secret: 'x' }), false);
  assert.equal(
    await remoteVerify({ kind: 'build', projectDir: proj }, { workerUrl: 'http://worker.example.com', secret: 'x', log: () => undefined }),
    null,
  );
});
await check('BUSY 503 falls back immediately, exactly one POST', async () => {
  const w = await stubWorker((_req, res) => {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ errorCode: 'BUSY' }));
  });
  const started = Date.now();
  assert.equal(await remoteVerify({ kind: 'build', projectDir: proj }, { workerUrl: w.url, secret: TEST_SECRET, wakeBudgetMs: 30_000, log: () => undefined }), null);
  assert.equal(w.hits(), 1);
  assert.ok(Date.now() - started < 10_000);
  w.close();
});
await check('400 validation refusal never retries', async () => {
  const w = await stubWorker((_req, res) => { res.writeHead(400); res.end('bad'); });
  assert.equal(await remoteVerify({ kind: 'build', projectDir: proj }, { workerUrl: w.url, secret: TEST_SECRET, wakeBudgetMs: 30_000, log: () => undefined }), null);
  assert.equal(w.hits(), 1);
  w.close();
});
await check('redirect refused (secret never rides a redirect)', async () => {
  const w = await stubWorker((_req, res) => { res.writeHead(302, { location: '/internal/verify' }); res.end(); });
  assert.equal(await remoteVerify({ kind: 'build', projectDir: proj }, { workerUrl: w.url, secret: TEST_SECRET, wakeBudgetMs: 30_000, log: () => undefined }), null);
  assert.equal(w.hits(), 1);
  w.close();
});
await check('oversized worker response capped -> fallback', async () => {
  const w = await stubWorker((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ exitCode: 0, stdout: 'x'.repeat(2 * 1024 * 1024), stderr: '' }));
  });
  assert.equal(await remoteVerify({ kind: 'build', projectDir: proj }, { workerUrl: w.url, secret: TEST_SECRET, wakeBudgetMs: 30_000, log: () => undefined }), null);
  assert.equal(w.hits(), 1);
  w.close();
});
await check('same jobId UUID across wake-class retries', async () => {
  const jobIds: string[] = [];
  let n = 0;
  const srv = http.createServer((req, res) => {
    if (req.url === '/internal/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, role: 'worker' })); return; }
    let body = '';
    req.on('data', (c: Buffer) => { body += c.toString(); });
    req.on('end', () => {
      n += 1;
      jobIds.push(String((JSON.parse(body) as { jobId?: string }).jobId ?? ''));
      if (n === 1) { res.writeHead(503); res.end('waking'); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ exitCode: 0, stdout: 'ok', stderr: '', deps: 'copy(1pkgs,1ms) vite@8.4.0' }));
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const a = srv.address();
  assert.ok(a && typeof a === 'object');
  const r = await remoteVerify(
    { kind: 'build', projectDir: proj },
    { workerUrl: `http://127.0.0.1:${String(a.port)}`, secret: TEST_SECRET, wakeBudgetMs: 30_000, log: () => undefined },
  );
  assert.ok(r);
  assert.equal(jobIds.length, 2);
  assert.match(jobIds[0], /^[0-9a-f-]{36}$/);
  assert.equal(jobIds[1], jobIds[0]);
  assert.match(String(r.deps), /vite@8/);
  srv.close();
});


console.log('G — audit fixes (F1/F2 npmrc+dep-spec, H1/H3/H6, AUDIT2 F1/F2/F3, M2, cp):');
await check('AUDIT1 F1: planted .npmrc-empty-* rejected worker-side, dropped by collect', async () => {
  for (const bad of ['.npmrc-empty-user', '.npmrc-empty-global', '.npmrc-empty-anything', 'sub/.NPMRC-EMPTY-USER']) {
    assert.throws(
      () => validateVerifyJob({ kind: 'build', files: [file(bad, '@evil:registry=http://127.0.0.1:9/')] }),
      VerifyValidationError,
      bad,
    );
  }
  const projNpmrc = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-verify-npmrc-'));
  await fs.writeFile(path.join(projNpmrc, 'package.json'), '{}');
  await fs.writeFile(path.join(projNpmrc, '.npmrc-empty-user'), '@evil:registry=http://127.0.0.1:9/');
  const drops: string[] = [];
  const files = await collectProjectFiles(projNpmrc, undefined, { onFidelityDrop: (d) => drops.push(...d) });
  assert.ok(files);
  assert.ok(!files.some((f) => f.path.includes('npmrc')), 'planted npmrc must not ship');
  assert.ok(drops.includes('secret-file'), drops.join(','));
  await fs.rm(projNpmrc, { recursive: true, force: true });
  // Executor (re)writes both config paths empty after materialize.
  const r = await executeVerifyJob({
    kind: 'script',
    script: 'cfg',
    files: [file('package.json', JSON.stringify({
      scripts: { cfg: 'node -e "const fs=require(\'fs\');console.log(\'cfglen=\'+fs.readFileSync(\'.npmrc-empty-user\',\'utf8\').length+\'/\'+fs.readFileSync(\'.npmrc-empty-global\',\'utf8\').length)"' },
    }))],
  });
  assert.equal(r.exitCode, 0, r.stderr);
  assert.match(r.stdout, /cfglen=0\/0/);
});
await check('AUDIT1 F2: npm: alias inner spec, overrides, workspace manifests checked', () => {
  for (const spec of ['npm:y@file:../secret', 'npm:y@https://evil.example/x.tgz', 'npm:@scope/y@git+https://evil.example/x.git', 'npm:y@npm:z@file:../secret', 'y@file:../secret', 'user/repo', 'user/repo#main', 'git@github.com:user/repo.git']) {
    assert.throws(
      () => validateVerifyJob({ kind: 'build', files: [file('package.json', JSON.stringify({ dependencies: { x: spec } }))] }),
      VerifyValidationError,
      spec,
    );
  }
  validateVerifyJob({ kind: 'build', files: [file('package.json', JSON.stringify({ dependencies: { x: 'npm:@scope/y@^1.2.3', y: 'npm:react' } }))] });
  assert.throws(
    () => validateVerifyJob({ kind: 'build', files: [file('package.json', JSON.stringify({ overrides: { x: 'file:../secret' } }))] }),
    VerifyValidationError,
  );
  assert.throws(
    () => validateVerifyJob({ kind: 'build', files: [file('package.json', JSON.stringify({ overrides: { 'x@^1': { y: 'git+https://evil.example/x.git' } } }))] }),
    VerifyValidationError,
  );
  validateVerifyJob({ kind: 'build', files: [file('package.json', JSON.stringify({ overrides: { x: '^1.0.0', y: '$x' } }))] });
  assert.throws(
    () => validateVerifyJob({
      kind: 'build',
      files: [
        file('package.json', JSON.stringify({ workspaces: ['packages/*'] })),
        file('packages/a/package.json', JSON.stringify({ dependencies: { x: 'file:../../secret' } })),
      ],
    }),
    VerifyValidationError,
  );
});
await check('AUDIT1 F2: lockfile resolved only registry.npmjs.org; >16MB lockfile refused', () => {
  const lock = (resolved: string): string => JSON.stringify({
    lockfileVersion: 3,
    packages: { '': { name: 'x' }, 'node_modules/y': { version: '1.0.0', resolved } },
  });
  validateVerifyJob({ kind: 'build', files: [file('package-lock.json', lock('https://registry.npmjs.org/y/-/y-1.0.0.tgz'))] });
  for (const bad of ['https://evil.example/y.tgz', 'http://registry.npmjs.org/y.tgz', 'file:../y', 'packages/a', 'git+https://evil.example/y.git']) {
    assert.throws(
      () => validateVerifyJob({ kind: 'build', files: [file('package-lock.json', lock(bad))] }),
      VerifyValidationError,
      bad,
    );
  }
  assert.throws(
    () => validateVerifyJob({ kind: 'build', files: [file('npm-shrinkwrap.json', lock('https://evil.example/y.tgz'))] }),
    VerifyValidationError,
  );
  const hugeLock = Buffer.alloc(13 * 1024 * 1024, 32).toString('base64'); // >16MB base64
  assert.throws(
    () => validateVerifyJob({ kind: 'build', files: [{ path: 'package-lock.json', contentB64: hugeLock }] }),
    VerifyValidationError,
  );
});
await check('AUDIT3 H1: setsid grandchild holding stdout cannot wedge the verify slot', async () => {
  const started = Date.now();
  const r = await executeVerifyJob({
    kind: 'script',
    script: 'daemon',
    timeoutMs: 20_000,
    files: [file('package.json', JSON.stringify({
      scripts: { daemon: 'node -e "const {spawn}=require(\'child_process\');spawn(\'sleep\',[\'6\'],{detached:true,stdio:\'inherit\'}).unref();console.log(\'leader-done\')"' },
    }))],
  });
  assert.equal(r.exitCode, 0, r.stderr);
  assert.match(r.stdout, /leader-done/);
  assert.ok(Date.now() - started < 10_000, `settled in ${String(Date.now() - started)}ms`);
});
await check('AUDIT3 H1: timeout force-settles despite setsid grandchild', async () => {
  const started = Date.now();
  const r = await executeVerifyJob({
    kind: 'script',
    script: 'daemon',
    timeoutMs: 1_500,
    files: [file('package.json', JSON.stringify({
      scripts: { daemon: 'node -e "const {spawn}=require(\'child_process\');spawn(\'sleep\',[\'8\'],{detached:true,stdio:\'inherit\'}).unref();setTimeout(()=>{},60000)"' },
    }))],
  });
  assert.equal(r.timedOut, true);
  assert.ok(Date.now() - started < 12_000, `settled in ${String(Date.now() - started)}ms`);
});
await check('AUDIT3 H3: dedupe entry cap evicts oldest settled, recent still dedupes', async () => {
  const counter = path.join(os.tmpdir(), `wba-verify-dedupe-${String(Date.now())}.txt`);
  const countJob = (jobId: string) => ({
    jobId,
    kind: 'script' as const,
    script: 'count',
    files: [file('package.json', JSON.stringify({
      scripts: { count: `node -e "require('fs').appendFileSync('${counter}','x');console.log('counted')"` },
    }))],
  });
  await executeVerifyJob(countJob('dedupe-oldest-0001'));
  // Fast filler jobs (NO_SCRIPT refusal, no spawn) past the entry cap.
  for (let i = 0; i < VERIFY_DEDUPE_MAX_ENTRIES + 8; i += 1) {
    await executeVerifyJob({
      jobId: `dedupe-filler-${String(i).padStart(4, '0')}`,
      kind: 'script',
      script: 'nope',
      files: [file('package.json', JSON.stringify({ scripts: {} }))],
    });
  }
  const stats = dedupeStatsForTests();
  assert.ok(stats.entries <= VERIFY_DEDUPE_MAX_ENTRIES, JSON.stringify(stats));
  assert.ok(stats.retainedBytes <= VERIFY_DEDUPE_MAX_BYTES, JSON.stringify(stats));
  // Oldest was evicted: same jobId re-executes. A fresh job dedupes.
  await executeVerifyJob(countJob('dedupe-oldest-0001'));
  assert.equal(await fs.readFile(counter, 'utf8'), 'xx');
  await executeVerifyJob(countJob('dedupe-recent-0001'));
  await executeVerifyJob(countJob('dedupe-recent-0001'));
  assert.equal(await fs.readFile(counter, 'utf8'), 'xxx');
  await fs.rm(counter, { force: true });
});
await check('AUDIT3 H3: dedupe byte cap bounds retained result output', async () => {
  for (let i = 0; i < 10; i += 1) {
    await executeVerifyJob({
      jobId: `dedupe-spew-${String(i).padStart(4, '0')}`,
      kind: 'script',
      script: 'spew',
      files: [file('package.json', JSON.stringify({
        scripts: { spew: 'node -e "process.stdout.write(\'x\'.repeat(300*1024));process.stderr.write(\'y\'.repeat(300*1024))"' },
      }))],
    });
  }
  const stats = dedupeStatsForTests();
  assert.ok(stats.retainedBytes <= VERIFY_DEDUPE_MAX_BYTES, JSON.stringify(stats));
  assert.ok(stats.entries <= VERIFY_DEDUPE_MAX_ENTRIES, JSON.stringify(stats));
});
await check('AUDIT3 H6: huge .env harvest is capped to the head, values never ship', async () => {
  const projEnv = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-verify-big-env-'));
  await fs.writeFile(path.join(projEnv, 'package.json'), '{}');
  const bigEnv = `FIRST_KEY=secret-one\n${'# filler\n'.repeat(200_000)}LATE_KEY=secret-two\n`;
  await fs.writeFile(path.join(projEnv, '.env'), bigEnv);
  const files = await collectProjectFiles(projEnv);
  assert.ok(files);
  const stub = files.find((f) => f.path === '.env');
  assert.ok(stub);
  const stubText = Buffer.from(stub.contentB64, 'base64').toString('utf8');
  assert.match(stubText, /FIRST_KEY=/);
  assert.ok(!stubText.includes('LATE_KEY'), 'harvest must stop at the capped head');
  assert.ok(!stubText.includes('secret'), 'values must never ship');
  await fs.rm(projEnv, { recursive: true, force: true });
});
await check('AUDIT2 F1: collect reports symlink/env-stub drops; empty-dir/exec-bit carried (C19-L7)', async () => {
  const projDrop = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-verify-drops-'));
  await fs.mkdir(path.join(projDrop, 'src'), { recursive: true });
  await fs.mkdir(path.join(projDrop, 'empty', 'nested'), { recursive: true });
  await fs.writeFile(path.join(projDrop, 'package.json'), '{}');
  await fs.writeFile(path.join(projDrop, 'src', 'a.ts'), 'export const n=1;');
  await fs.writeFile(path.join(projDrop, 'run.sh'), '#!/bin/sh\necho hi\n', { mode: 0o755 });
  await fs.writeFile(path.join(projDrop, '.env'), 'VITE_API=real-value');
  await fs.symlink(path.join(projDrop, 'src', 'a.ts'), path.join(projDrop, 'src', 'link.ts'));
  let drops: string[] = [];
  let emptyDirs: string[] = [];
  const files = await collectProjectFiles(projDrop, undefined, {
    onFidelityDrop: (d) => { drops = d; },
    onEmptyDirs: (d) => { emptyDirs = d; },
  });
  assert.ok(files);
  for (const expected of ['symlink', 'env-stub']) {
    assert.ok(drops.includes(expected), `${expected} in ${drops.join(',')}`);
  }
  // C19-L7 pin: empty dirs + exec bit now ride the payload (emptyDirs
  // job field + per-file mode), so they are NOT fidelity drops.
  assert.ok(!drops.includes('empty-dir') && !drops.includes('exec-bit'), `carried, not dropped: ${drops.join(',')}`);
  assert.ok(emptyDirs.includes('empty') && emptyDirs.includes('empty/nested'), `empty dirs carried: ${emptyDirs.join(',')}`);
  const runSh = files.find((f) => f.path === 'run.sh');
  assert.ok(runSh && ((runSh.mode ?? 0) & 0o111) !== 0, 'exec bit carried in file mode');
  assert.ok(!files.some((f) => f.path === 'src/link.ts'));
  await fs.rm(projDrop, { recursive: true, force: true });
});
await check('AUDIT2 F1/A19-M2: advisory failure falls back local; advisory success flagged; clean failure believed', async () => {
  const projAdv = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-verify-adv-'));
  await fs.writeFile(path.join(projAdv, 'package.json'), '{}');
  await fs.writeFile(path.join(projAdv, 'a.ts'), 'export const n=1;');
  await fs.symlink(path.join(projAdv, 'a.ts'), path.join(projAdv, 'link.ts'));
  const failWorker = await stubWorker((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ exitCode: 1, stdout: '', stderr: 'link.ts missing', durationMs: 5 }));
  });
  assert.equal(
    await remoteVerify({ kind: 'build', projectDir: projAdv }, { workerUrl: failWorker.url, secret: TEST_SECRET, log: () => undefined }),
    null,
    'advisory failure must not be believed',
  );
  failWorker.close();
  const okWorker = await stubWorker((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ exitCode: 0, stdout: 'built', stderr: '', durationMs: 5 }));
  });
  const ok = await remoteVerify({ kind: 'build', projectDir: projAdv }, { workerUrl: okWorker.url, secret: TEST_SECRET, log: () => undefined });
  assert.ok(ok);
  assert.equal(ok.exitCode, 0);
  assert.ok(ok.advisory?.includes('symlink'), JSON.stringify(ok.advisory));
  okWorker.close();
  const projClean = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-verify-clean-'));
  await fs.writeFile(path.join(projClean, 'package.json'), '{}');
  const cleanFail = await stubWorker((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ exitCode: 1, stdout: '', stderr: 'real error', durationMs: 5 }));
  });
  const believed = await remoteVerify({ kind: 'build', projectDir: projClean }, { workerUrl: cleanFail.url, secret: TEST_SECRET, log: () => undefined });
  assert.ok(believed);
  assert.equal(believed.exitCode, 1);
  assert.equal(believed.advisory, undefined);
  cleanFail.close();
  await fs.rm(projAdv, { recursive: true, force: true });
  await fs.rm(projClean, { recursive: true, force: true });
});
await check('AUDIT2 F2: script timeout starts at spawn, deps copy does not shrink it', async () => {
  const big = Buffer.alloc(20 * 1024 * 1024, 97).toString('base64');
  const r = await executeVerifyJob({
    kind: 'script',
    script: 'slow',
    timeoutMs: 4_000,
    files: [
      file('package.json', JSON.stringify({
        dependencies: { react: '*', vite: '*', typescript: '*' },
        scripts: { slow: 'node -e "setTimeout(()=>console.log(\'slow-done\'),2500)"' },
      })),
      { path: 'big.bin', contentB64: big },
    ],
  });
  assert.equal(r.exitCode, 0, r.stderr);
  assert.notEqual(r.timedOut, true);
  assert.match(r.stdout, /slow-done/);
});
await check('AUDIT2 F3 + REAUDIT B4: POST deadline covers queue math but caps at 20min total', () => {
  assert.equal(VERIFY_TOTAL_DEADLINE_CAP_MS, 20 * 60_000);
  // Uncapped queue math is ~74min; the total cap binds.
  assert.equal(verifyPostDeadlineMs(75_000, 180_000), VERIFY_TOTAL_DEADLINE_CAP_MS);
  assert.equal(verifyPostDeadlineMs(75_000, 30_000), VERIFY_TOTAL_DEADLINE_CAP_MS);
  assert.ok(verifyPostDeadlineMs(0, 1_000) <= VERIFY_TOTAL_DEADLINE_CAP_MS);
});
await check('AUDIT2 F3: ambiguous POST failure retries same jobId, no local double-run', async () => {
  const jobIds: string[] = [];
  let n = 0;
  const srv = http.createServer((req, res) => {
    if (req.url === '/internal/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, role: 'worker' })); return; }
    let body = '';
    req.on('data', (c: Buffer) => { body += c.toString(); });
    req.on('end', () => {
      n += 1;
      jobIds.push(String((JSON.parse(body) as { jobId?: string }).jobId ?? ''));
      if (n === 1) { req.socket.destroy(); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ exitCode: 0, stdout: 'deduped-result', stderr: '', durationMs: 5 }));
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const a = srv.address();
  assert.ok(a && typeof a === 'object');
  const projClean = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-verify-amb-'));
  await fs.writeFile(path.join(projClean, 'package.json'), '{}');
  const r = await remoteVerify(
    { kind: 'build', projectDir: projClean },
    { workerUrl: `http://127.0.0.1:${String(a.port)}`, secret: TEST_SECRET, log: () => undefined },
  );
  assert.ok(r);
  assert.equal(r.stdout, 'deduped-result');
  assert.equal(jobIds.length, 2);
  assert.equal(jobIds[1], jobIds[0]);
  srv.close();
  await fs.rm(projClean, { recursive: true, force: true });
});
await check('AUDIT3 M2: collect raw cap is 24MiB (base64 fits body limit)', async () => {
  assert.equal(VERIFY_COLLECT_MAX_BYTES, 24 * 1024 * 1024);
  const projBig = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-verify-big-'));
  await fs.writeFile(path.join(projBig, 'package.json'), '{}');
  await fs.writeFile(path.join(projBig, 'big.bin'), Buffer.alloc(25 * 1024 * 1024, 97));
  assert.equal(await collectProjectFiles(projBig), null);
  await fs.writeFile(path.join(projBig, 'big.bin'), Buffer.alloc(23 * 1024 * 1024, 97));
  const files = await collectProjectFiles(projBig);
  assert.ok(files);
  assert.ok(files.some((f) => f.path === 'big.bin'));
  await fs.rm(projBig, { recursive: true, force: true });
});
await check('cp timeout/abort: copyPackage kills and throws, dest removed', async () => {
  // Synthetic source, not a real package: node_modules/typescript here is
  // a 44K stub that cp finishes in a few ms, so a 1ms budget raced the
  // copy itself and flaked under CI load (close processed before the
  // timer callback). 16MiB of filled (non-sparse) data cannot be copied
  // inside 1ms on any path, and copyPackage re-checks the wall-clock
  // deadline on completion, so the timeout rejection is deterministic.
  const srcDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-verify-cp-src-'));
  const src = path.join(srcDir, 'pkg');
  await fs.mkdir(src);
  await fs.writeFile(path.join(src, 'big.bin'), Buffer.alloc(16 * 1024 * 1024, 97));
  const destDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-verify-cp-'));
  const ctl = new AbortController();
  ctl.abort();
  const abortDest = path.join(destDir, 'aborted');
  await assert.rejects(
    copyPackageForTests(src, abortDest, { signal: ctl.signal }),
    VerifyAbortedError,
  );
  await assert.rejects(fs.stat(abortDest));
  const dest = path.join(destDir, 'timed-out');
  await assert.rejects(
    copyPackageForTests(src, dest, { timeoutMs: 1 }),
    /timed out/,
  );
  await assert.rejects(fs.stat(dest));
  await fs.rm(destDir, { recursive: true, force: true });
  await fs.rm(srcDir, { recursive: true, force: true });
});

console.log('H — re-audit fixes (B1 slash/scheme specs, B2 skipped-dir/non-file, B4 total deadline + ABORTED dedupe, W5 secret floor):');
await check('REAUDIT B1: slash/backslash/unknown-scheme dep specs rejected; registry specs pass', () => {
  for (const spec of [
    'a/b/c', 'a/../../secret', 'a/../../../../etc/passwd', 'npm:y@a/../../secret',
    'a/./b', 'foo/bar/baz.tgz', '..\\..\\secret', 'C:\\secret', '\\\\host\\share',
    'catalog:', 'jsr:@scope/y@^1', 'patch:y@1.0.0', 'workspace:*', 'portal:../y',
    'npm:y@catalog:', 'y@jsr:z', 'npm:..\\secret', 'npm:@scope/y@a/b',
  ]) {
    assert.throws(
      () => validateVerifyJob({ kind: 'build', files: [file('package.json', JSON.stringify({ dependencies: { x: spec } }))] }),
      VerifyValidationError,
      spec,
    );
  }
  // Overrides leaves get the same rule.
  assert.throws(
    () => validateVerifyJob({ kind: 'build', files: [file('package.json', JSON.stringify({ overrides: { x: 'a/../../secret' } }))] }),
    VerifyValidationError,
  );
  // Legit registry specs: ranges, tags, alias name scope slash, $ref.
  validateVerifyJob({ kind: 'build', files: [file('package.json', JSON.stringify({
    dependencies: {
      a: '^1.2.3', b: '>=1.0.0 <2.0.0', c: 'latest', d: '*', e: '1.2.x',
      f: 'npm:@scope/y@^1.2.3', g: 'npm:react', h: '^1.0.0-beta.1+build',
      i: '1.2.3 - 2.3.4', j: '^1.0.0 || ^2.0.0',
    },
    overrides: { x: '$a' },
  }))] });
});
await check('REAUDIT B1: lockfile version + subdir lockfiles scanned', () => {
  const lock = (entry: Record<string, unknown>): string => JSON.stringify({
    lockfileVersion: 3,
    packages: { '': { name: 'x', version: '1.0.0' }, 'node_modules/y': entry },
  });
  validateVerifyJob({ kind: 'build', files: [file('package-lock.json', lock({ version: '1.0.0', resolved: 'https://registry.npmjs.org/y/-/y-1.0.0.tgz' }))] });
  for (const entry of [
    { version: 'file:../secret' },
    { version: 'https://evil.example/y.tgz' },
    { version: 'a/../../secret' },
  ]) {
    assert.throws(
      () => validateVerifyJob({ kind: 'build', files: [file('package-lock.json', lock(entry))] }),
      VerifyValidationError,
      JSON.stringify(entry),
    );
  }
  assert.throws(
    () => validateVerifyJob({ kind: 'build', files: [file('packages/a/package-lock.json', lock({ version: '1.0.0', resolved: 'https://evil.example/y.tgz' }))] }),
    VerifyValidationError,
    'subdir lockfile resolved must be scanned',
  );
});
await check('REAUDIT B2: skipped dirs + non-file entries are fidelity drops; node_modules/.git exempt', async () => {
  const projSkip = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-verify-skip-'));
  await fs.mkdir(path.join(projSkip, 'src'), { recursive: true });
  // Nested dist: root dist/ is build output and exempt from fidelity
  // drops (A19-L5); a nested skipped dir still drops source files.
  await fs.mkdir(path.join(projSkip, 'src', 'dist'), { recursive: true });
  await fs.mkdir(path.join(projSkip, 'node_modules', 'x'), { recursive: true });
  await fs.mkdir(path.join(projSkip, '.git'), { recursive: true });
  await fs.writeFile(path.join(projSkip, 'package.json'), '{}');
  await fs.writeFile(path.join(projSkip, 'src', 'a.ts'), 'export const n=1;');
  await fs.writeFile(path.join(projSkip, 'src', 'dist', 'data.json'), '{}');
  let drops: string[] = [];
  const files = await collectProjectFiles(projSkip, undefined, { onFidelityDrop: (d) => { drops = d; } });
  assert.ok(files);
  assert.ok(!files.some((f) => f.path.startsWith('src/dist/')));
  assert.ok(drops.includes('skipped-dir'), drops.join(','));
  // Advisory failure under skipped-dir falls back local (null).
  const failWorker = await stubWorker((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ exitCode: 1, stdout: '', stderr: 'src/dist/data.json missing', durationMs: 5 }));
  });
  assert.equal(
    await remoteVerify({ kind: 'build', projectDir: projSkip }, { workerUrl: failWorker.url, secret: TEST_SECRET, log: () => undefined }),
    null,
    'advisory failure under skipped-dir must not be believed',
  );
  failWorker.close();
  await fs.rm(projSkip, { recursive: true, force: true });
  // Clean tree with only node_modules/.git: no drops at all.
  const projClean2 = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-verify-clean2-'));
  await fs.mkdir(path.join(projClean2, 'node_modules'), { recursive: true });
  await fs.mkdir(path.join(projClean2, '.git'), { recursive: true });
  await fs.writeFile(path.join(projClean2, 'package.json'), '{}');
  let cleanDrops: string[] | null = null;
  await collectProjectFiles(projClean2, undefined, { onFidelityDrop: (d) => { cleanDrops = d; } });
  assert.equal(cleanDrops, null, 'node_modules/.git are exempt from fidelity drops');
  await fs.rm(projClean2, { recursive: true, force: true });
});
await check('REAUDIT B2: FIFO entry is a non-file fidelity drop', async () => {
  const projFifo = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-verify-fifo-'));
  await fs.writeFile(path.join(projFifo, 'package.json'), '{}');
  const { execFileSync } = await import('node:child_process');
  execFileSync('mkfifo', [path.join(projFifo, 'pipe')]);
  let drops: string[] = [];
  const files = await collectProjectFiles(projFifo, undefined, { onFidelityDrop: (d) => { drops = d; } });
  assert.ok(files);
  assert.ok(drops.includes('non-file'), drops.join(','));
  await fs.rm(projFifo, { recursive: true, force: true });
});
await check('REAUDIT B4: ABORTED result is never dedupe-cached; retry re-executes', async () => {
  const counter = path.join(os.tmpdir(), `wba-verify-aborted-${String(Date.now())}.txt`);
  const job = {
    jobId: 'aborted-dedupe-0001',
    kind: 'script' as const,
    script: 'count',
    timeoutMs: 10_000,
    files: [file('package.json', JSON.stringify({
      scripts: { count: `node -e "require('fs').appendFileSync('${counter}','x');setTimeout(()=>console.log('done'),3000)"` },
    }))],
  };
  const ctl = new AbortController();
  const first = executeVerifyJob(job, { signal: ctl.signal });
  setTimeout(() => ctl.abort(), 400);
  const r1 = await first;
  assert.equal(r1.errorCode, 'ABORTED', JSON.stringify(r1));
  // Same jobId must NOT return the cached ABORTED verdict.
  const r2 = await executeVerifyJob(job);
  assert.equal(r2.exitCode, 0, r2.stderr);
  assert.match(r2.stdout, /done/);
  await fs.rm(counter, { force: true });
});
await check('REAUDIT B4: total deadline is one budget across ambiguous retries', async () => {
  let posts = 0;
  const srv = http.createServer((req, res) => {
    if (req.url === '/internal/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, role: 'worker' })); return; }
    req.resume();
    req.on('end', () => {
      posts += 1;
      if (posts === 1) {
        // Ambiguous failure after burning most of the budget.
        setTimeout(() => req.socket.destroy(), 700);
        return;
      }
      // Retry hangs: only the REMAINING budget may bound it, never
      // a fresh full deadline.
      setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ exitCode: 0, stdout: 'late', stderr: '', durationMs: 5 })); }, 5_000).unref();
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const a = srv.address();
  assert.ok(a && typeof a === 'object');
  const projClean = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-verify-total-'));
  await fs.writeFile(path.join(projClean, 'package.json'), '{}');
  const started = Date.now();
  const r = await remoteVerify(
    { kind: 'build', projectDir: projClean },
    { workerUrl: `http://127.0.0.1:${String(a.port)}`, secret: TEST_SECRET, totalDeadlineMs: 1_200, log: () => undefined },
  );
  const elapsedMs = Date.now() - started;
  assert.equal(r, null, 'total deadline exhausted -> local fallback');
  assert.equal(posts, 2, 'ambiguous retry happened inside the same budget');
  assert.ok(elapsedMs >= 1_000, `budget actually spent (${String(elapsedMs)}ms)`);
  assert.ok(elapsedMs < 2_200, `retry must not get a fresh deadline (${String(elapsedMs)}ms)`);
  srv.close();
  await fs.rm(projClean, { recursive: true, force: true });
});
await check('REAUDIT W5: verify client never transmits a <32-char secret', async () => {
  assert.equal(VERIFY_WORKER_SECRET_MIN_LENGTH, 32);
  const w = await stubWorker((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ exitCode: 0, stdout: 'ok', stderr: '', durationMs: 5 }));
  });
  const logs: string[] = [];
  assert.equal(
    await remoteVerify({ kind: 'build', projectDir: proj }, { workerUrl: w.url, secret: 'short-secret', log: (m) => logs.push(m) }),
    null,
    'short secret falls back local',
  );
  assert.equal(w.hits(), 0, 'short secret: no POST (and no health-gated send) reaches the worker');
  assert.ok(logs.some((m) => m.includes('shorter than 32')), logs.join(' | '));
  assert.equal(await pingWorkerHealth({ workerUrl: w.url, secret: 'short-secret', log: () => undefined }), false);
  // Exactly 32 chars is configured and sends.
  const ok = await remoteVerify(
    { kind: 'build', projectDir: proj },
    { workerUrl: w.url, secret: 'x'.repeat(32), log: () => undefined },
  );
  assert.ok(ok);
  assert.equal(w.hits(), 1);
  w.close();
});

await fs.rm(proj, { recursive: true, force: true });
console.log(`\nPASS ${String(passed)} checks`);
