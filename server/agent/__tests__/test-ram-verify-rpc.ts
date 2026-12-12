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
  VERIFY_MAX_FILES,
  VERIFY_OUTPUT_CAP_BYTES,
} = await import('../../worker/verifyExecutor.ts');

let passed = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  await fn();
  passed += 1;
  console.log(`ok ${String(passed)} - ${name}`);
}
const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');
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
  assert.deepEqual(paths, ['package.json', 'src/a.ts']);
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
    { workerUrl: 'http://127.0.0.1:9', secret: 'test-secret', wakeBudgetMs: 1500, log: () => undefined },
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
    { workerUrl: stubUrl, secret: 'test-secret', wakeBudgetMs: 30_000, log: () => undefined },
  );
  assert.ok(r);
  assert.equal(r.exitCode, 0);
  assert.equal(r.stdout, 'built');
  assert.equal(seenSecret, 'test-secret');
  assert.equal(seenKind, 'build');
  assert.equal(verifyHits, 3);
});
await check('remoteVerify 401 (bad secret) falls back immediately, no retry storm', async () => {
  const authStub = http.createServer((req, res) => {
    if (req.url === '/internal/health') { res.writeHead(200); res.end('{}'); return; }
    res.writeHead(401);
    res.end('unauthorized');
  });
  await new Promise<void>((resolve) => authStub.listen(0, '127.0.0.1', resolve));
  const a = authStub.address();
  assert.ok(a && typeof a === 'object');
  const started = Date.now();
  const r = await remoteVerify(
    { kind: 'build', projectDir: proj },
    { workerUrl: `http://127.0.0.1:${String(a.port)}`, secret: 'wrong', wakeBudgetMs: 30_000, log: () => undefined },
  );
  assert.equal(r, null);
  assert.ok(Date.now() - started < 10_000);
  authStub.close();
});
stub.close();
await fs.rm(proj, { recursive: true, force: true });

console.log(`\nPASS ${String(passed)} checks`);
