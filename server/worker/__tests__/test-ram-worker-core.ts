/**
 * RAM/two-service Wave 2 S05 — worker core (security-critical).
 *
 * Run: npx tsx server/worker/__tests__/test-ram-worker-core.ts
 * Repo style: standalone, node:assert, in-process HTTP on ephemeral
 * ports. The secret below is a test dummy, not a real credential.
 *
 * Covers: SERVICE_ROLE resolution, constant-time secret compare
 * (accept / wrong / wrong-length / empty / unconfigured), health
 * shape, worker-role 404 surface, api/all internal 404s, body caps
 * (verify 34 MB, MCP 2 MB), kind/serverId allowlists, path-traversal
 * refusal, handler hooks (S06/S07) + 501 stub, log scrubbing, no CORS.
 * P02 M1-M3: secret >=32 fail-closed, spoof-proof rate/failed-auth
 * brakes, script + MCP env allowlists, tsFiles/spawnArgs passthrough
 * (absent vs []), success-result scrubbing, duck-typed {status}.
 * Runner: scripts/run-all-tests.mts scans server/worker/__tests__
 * (P05) and scrubs worker env vars from the test env.
 */
import assert from 'node:assert';
import http from 'node:http';
import express from 'express';
import {
  bodyInFlightForTests,
  createWorkerApp,
  registerInternalRoutes,
  registerMcpHandler,
  registerVerifyHandler,
  resolveServiceRole,
  resolveWorkerSecret,
  scrubWorkerText,
  timingSafeSecretEqual,
  validateMcpBody,
  validateVerifyBody,
  WORKER_FAILED_AUTH_MAX,
  WORKER_RATE_MAX,
  WORKER_SECRET_MIN_LENGTH,
} from '../internalRoutes.ts';

// The validated body/operation types are module-local in
// internalRoutes (knip:prod); derive them from the exported
// validators instead of importing the types.
type VerifyRequestBody = Extract<ReturnType<typeof validateVerifyBody>, { ok: true }>['body'];
type McpRequestBody = Extract<ReturnType<typeof validateMcpBody>, { ok: true }>['body'];
type McpOperation = Parameters<typeof validateMcpBody>[1];

const DUMMY_SECRET = 'test-dummy-worker-secret-0123456789';
const DUMMY_CRED = 'dummy-mcp-cred-value-do-not-log';

let passed = 0;
function check(name: string, fn: () => void): void {
  fn();
  passed += 1;
  console.log(`ok - ${name}`);
}

async function serve(app: express.Express): Promise<{ base: string; close: () => Promise<void> }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');
  return {
    base: `http://127.0.0.1:${String(address.port)}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

interface Reply {
  status: number;
  json: Record<string, unknown> | null;
  headers: Headers;
}

async function call(
  base: string,
  method: string,
  path: string,
  opts: {
    secret?: string; body?: unknown; rawBody?: string; origin?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.secret !== undefined) headers['x-worker-secret'] = opts.secret;
  if (opts.origin) headers.origin = opts.origin;
  let body: string | undefined;
  if (opts.rawBody !== undefined) {
    body = opts.rawBody;
    headers['content-type'] = 'application/json';
  } else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers['content-type'] = 'application/json';
  }
  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: method === 'GET' || method === 'HEAD' ? undefined : body,
  });
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch { /* non-JSON body — assertions use status */ }
  return { status: res.status, json, headers: res.headers };
}

const validVerify = { kind: 'tsc', files: [{ path: 'src/a.ts', contentB64: 'aGVsbG8=' }], timeoutMs: 60_000 };
const validMcpList = { serverId: 'context7', runtimeKey: 'uid-1::context7', env: { SOME_TOKEN: DUMMY_CRED } };
const validMcpCall = { ...validMcpList, tool: 'query-docs', args: { q: 'x' } };

async function main(): Promise<void> {
  // --- role resolution -------------------------------------------------
  check('role defaults to all', () => {
    assert.equal(resolveServiceRole({}), 'all');
    assert.equal(resolveServiceRole({ SERVICE_ROLE: '' }), 'all');
    assert.equal(resolveServiceRole({ SERVICE_ROLE: 'all' }), 'all');
  });
  check('role api/worker, case + whitespace tolerant', () => {
    assert.equal(resolveServiceRole({ SERVICE_ROLE: 'api' }), 'api');
    assert.equal(resolveServiceRole({ SERVICE_ROLE: ' Worker ' }), 'worker');
  });
  check('unknown role throws (fail closed, never defaults wide)', () => {
    assert.throws(() => resolveServiceRole({ SERVICE_ROLE: 'workr' }));
    assert.throws(() => resolveServiceRole({ SERVICE_ROLE: 'public' }));
  });

  // --- secret comparison ------------------------------------------------
  check('timingSafeSecretEqual accept/reject/wrong-length/empty', () => {
    assert.equal(timingSafeSecretEqual(DUMMY_SECRET, DUMMY_SECRET), true);
    assert.equal(timingSafeSecretEqual('test-dummy-worker-secret-012345678X', DUMMY_SECRET), false);
    assert.equal(timingSafeSecretEqual('short', DUMMY_SECRET), false);
    assert.equal(timingSafeSecretEqual(`${DUMMY_SECRET}-and-then-some-more`, DUMMY_SECRET), false);
    assert.equal(timingSafeSecretEqual('', DUMMY_SECRET), false);
    assert.equal(timingSafeSecretEqual(undefined, DUMMY_SECRET), false);
    assert.equal(timingSafeSecretEqual(['a', 'b'], DUMMY_SECRET), false);
    assert.equal(timingSafeSecretEqual(DUMMY_SECRET, ''), false);
    assert.equal(timingSafeSecretEqual(DUMMY_SECRET, undefined), false);
    assert.equal(timingSafeSecretEqual('', ''), false);
  });
  check('scrubWorkerText removes secret + key material', () => {
    const scrubbed = scrubWorkerText(`boom ${DUMMY_SECRET} and Bearer abcdefghij0123456789`, DUMMY_SECRET);
    assert(!scrubbed.includes(DUMMY_SECRET));
    // Opaque (digit-bearing) Bearer tokens scrub; a short alpha-only
    // word after Bearer is prose and survives by design (B23-M5).
    assert(!scrubbed.includes('abcdefghij0123456789'));
  });
  check('M3: scrub covers sbp_/sk_live_/sentry/railway/jwt shapes, keeps ordinary text + bare UUID', () => {
    const shapes = [
      'sbp_dummy0123456789abcdef0123456789',
      'sk_live_dummy0123456789abcdef',
      'rk_test_dummy0123456789abcdef',
      'whsec_dummy0123456789abcdef',
      'sntrys_dummy0123456789abcdef',
      'https://0123456789abcdef0123456789abcdef@o123.ingest.sentry.io/456',
      'eyJdummyheader0123.eyJdummypayload0123.dummysignature0123',
    ];
    for (const shape of shapes) {
      assert(!scrubWorkerText(`err ${shape} end`, DUMMY_SECRET).includes(shape), shape);
    }
    const railway = scrubWorkerText(
      'RAILWAY_API_TOKEN=123e4567-e89b-12d3-a456-426614174000 end',
      DUMMY_SECRET,
    );
    assert(!railway.includes('123e4567-e89b-12d3-a456-426614174000'));
    const plain = 'project 123e4567-e89b-12d3-a456-426614174000 built ok in 42ms';
    assert.equal(scrubWorkerText(plain, DUMMY_SECRET), plain);
  });
  check('M1: resolveWorkerSecret enforces >=32, whitespace-only unconfigured', () => {
    assert.equal(WORKER_SECRET_MIN_LENGTH, 32);
    assert.equal(resolveWorkerSecret(undefined), undefined);
    assert.equal(resolveWorkerSecret(''), undefined);
    assert.equal(resolveWorkerSecret('   \t '), undefined);
    assert.equal(resolveWorkerSecret('x'.repeat(31)), undefined);
    assert.equal(resolveWorkerSecret('x'.repeat(32)), 'x'.repeat(32));
    assert.equal(resolveWorkerSecret(`  ${'y'.repeat(32)}  `), 'y'.repeat(32));
    assert.equal(timingSafeSecretEqual('short', 'short'), false);
  });
  check('M2: script name allowlist', () => {
    for (const script of ['build', 'build:prod', 'test-unit_2', 'a'.repeat(64)]) {
      assert(validateVerifyBody({ kind: 'script', files: [], script }).ok, script);
    }
    for (const script of ['build; rm -rf /', '$(id)', '../../evil', 'a b', 'a\nb', '', 'a'.repeat(65), 'build&&x']) {
      assert(!validateVerifyBody({ kind: 'script', files: [], script }).ok, script);
    }
  });
  check('M2: MCP env key allowlist minus dangerous keys', () => {
    const base = { serverId: 'supabase', runtimeKey: 'k' };
    assert(validateMcpBody({ ...base, env: { SUPABASE_ACCESS_TOKEN: DUMMY_CRED } }, 'list').ok);
    for (const name of [
      'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'NODE_OPTIONS',
      'NODE_PATH', 'PATH', 'HOME', 'PYTHONPATH', 'GIT_SSH_COMMAND',
      'WORKER_SHARED_SECRET', 'SERVICE_ROLE', 'lowercase_token', '__proto__',
      'A', '1ABC', 'HAS-DASH',
    ]) {
      assert(!validateMcpBody({ ...base, env: { [name]: 'x' } }, 'list').ok, name);
    }
  });
  check('P05: tsFiles/spawnArgs passthrough preserves absent vs []', () => {
    const noTs = validateVerifyBody({ kind: 'tsc', files: [] });
    assert(noTs.ok && noTs.body.tsFiles === undefined);
    const emptyTs = validateVerifyBody({ kind: 'tsc', files: [], tsFiles: [] });
    assert(emptyTs.ok && Array.isArray(emptyTs.body.tsFiles) && emptyTs.body.tsFiles.length === 0);
    const someTs = validateVerifyBody({ kind: 'tsc', files: [], tsFiles: ['src/a.ts'] });
    assert(someTs.ok && someTs.body.tsFiles?.[0] === 'src/a.ts');
    assert(!validateVerifyBody({ kind: 'tsc', files: [], tsFiles: ['../x.ts'] }).ok);
    const base = { serverId: 'supabase', runtimeKey: 'k', env: {} };
    const noArgs = validateMcpBody(base, 'list');
    assert(noArgs.ok && noArgs.body.spawnArgs === undefined);
    const emptyArgs = validateMcpBody({ ...base, spawnArgs: [] }, 'list');
    assert(emptyArgs.ok && Array.isArray(emptyArgs.body.spawnArgs) && emptyArgs.body.spawnArgs.length === 0);
    const someArgs = validateMcpBody({ ...base, spawnArgs: ['--read-only'] }, 'list');
    assert(someArgs.ok && someArgs.body.spawnArgs?.[0] === '--read-only');
    assert(!validateMcpBody({ ...base, spawnArgs: ['x'.repeat(257)] }, 'list').ok);
    assert(!validateMcpBody({ ...base, spawnArgs: 'x' }, 'list').ok);
  });

  // --- worker app --------------------------------------------------------
  const logs: string[] = [];
  const worker = await serve(createWorkerApp({ secret: DUMMY_SECRET, logger: (l) => logs.push(l) }));
  try {
    const health = await call(worker.base, 'GET', '/internal/health');
    check('health unauthenticated, exact shape', () => {
      assert.equal(health.status, 200);
      assert.deepEqual(health.json, { ok: true, role: 'worker' });
    });

    for (const [method, path] of [
      ['GET', '/'],
      ['GET', '/index.html'],
      ['GET', '/api/health'],
      ['GET', '/api/auth/me'],
      ['POST', '/api/gemini/chat'],
      ['GET', '/projects/x'],
      ['GET', '/internal'],
      ['GET', '/internal/unknown'],
      ['GET', '/internal/verify'],
      ['POST', '/internal/health'],
      ['DELETE', '/internal/mcp/call'],
    ] as const) {
      const reply = await call(worker.base, method, path, { secret: DUMMY_SECRET, body: {} });
      check(`worker 404: ${method} ${path}`, () => assert.equal(reply.status, 404));
    }

    const noSecret = await call(worker.base, 'POST', '/internal/verify', { body: validVerify });
    const wrongSecret = await call(worker.base, 'POST', '/internal/verify', { secret: 'wrong', body: validVerify });
    const wrongLength = await call(worker.base, 'POST', '/internal/verify', { secret: `${DUMMY_SECRET}x`, body: validVerify });
    check('verify rejects missing/wrong/wrong-length secret with 401', () => {
      assert.equal(noSecret.status, 401);
      assert.equal(wrongSecret.status, 401);
      assert.equal(wrongLength.status, 401);
      assert.deepEqual(noSecret.json, { error: 'unauthorized' });
    });

    const stubVerify = await call(worker.base, 'POST', '/internal/verify', { secret: DUMMY_SECRET, body: validVerify });
    const stubList = await call(worker.base, 'POST', '/internal/mcp/list', { secret: DUMMY_SECRET, body: validMcpList });
    const stubCall = await call(worker.base, 'POST', '/internal/mcp/call', { secret: DUMMY_SECRET, body: validMcpCall });
    check('correct secret reaches 501 not-wired stub (verify + mcp list/call)', () => {
      assert.equal(stubVerify.status, 501);
      assert.deepEqual(stubVerify.json, { error: 'not-wired' });
      assert.equal(stubList.status, 501);
      assert.equal(stubCall.status, 501);
    });

    const badKind = await call(worker.base, 'POST', '/internal/verify', {
      secret: DUMMY_SECRET,
      body: { kind: 'shell', files: [] },
    });
    const badServer = await call(worker.base, 'POST', '/internal/mcp/list', {
      secret: DUMMY_SECRET,
      body: { serverId: 'evil-server', runtimeKey: 'k', env: {} },
    });
    const traversal = await call(worker.base, 'POST', '/internal/verify', {
      secret: DUMMY_SECRET,
      body: { kind: 'build', files: [{ path: '../escape.ts', contentB64: 'eA==' }] },
    });
    const absolute = await call(worker.base, 'POST', '/internal/verify', {
      secret: DUMMY_SECRET,
      body: { kind: 'build', files: [{ path: '/etc/passwd', contentB64: 'eA==' }] },
    });
    const tooManyFiles = await call(worker.base, 'POST', '/internal/verify', {
      secret: DUMMY_SECRET,
      body: { kind: 'tsc', files: Array.from({ length: 2001 }, (_, i) => ({ path: `f${String(i)}.ts`, contentB64: 'eA==' })) },
    });
    const callNoTool = await call(worker.base, 'POST', '/internal/mcp/call', { secret: DUMMY_SECRET, body: validMcpList });
    check('allowlists + traversal + file-count validation (400)', () => {
      assert.equal(badKind.status, 400);
      assert.equal(badServer.status, 400);
      assert.equal(traversal.status, 400);
      assert.equal(absolute.status, 400);
      assert.equal(tooManyFiles.status, 400);
      assert.equal(callNoTool.status, 400);
    });

    // Body caps: authenticated oversized bodies are 413.
    const bigVerify = JSON.stringify({
      kind: 'build',
      files: [{ path: 'big.bin', contentB64: 'A'.repeat(35 * 1024 * 1024) }],
    });
    const cappedVerify = await call(worker.base, 'POST', '/internal/verify', { secret: DUMMY_SECRET, rawBody: bigVerify });
    const bigMcp = JSON.stringify({ ...validMcpCall, args: { blob: 'B'.repeat(3 * 1024 * 1024) } });
    const cappedMcp = await call(worker.base, 'POST', '/internal/mcp/call', { secret: DUMMY_SECRET, rawBody: bigMcp });
    check('body caps: verify >34MB and mcp >2MB are 413', () => {
      assert.equal(cappedVerify.status, 413);
      assert.equal(cappedMcp.status, 413);
    });


    // AUDIT3 H2: concurrent body budget — a held-open 32MB verify
    // body reserves the in-flight budget; a second 16MB body is
    // drained-and-discarded and answered 503 BUSY before buffering,
    // and the reservation is released when the first client vanishes.
    const workerUrl = new URL(worker.base);
    const held = http.request({
      hostname: workerUrl.hostname,
      port: workerUrl.port,
      path: '/internal/verify',
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(32 * 1024 * 1024),
        'x-worker-secret': DUMMY_SECRET,
      },
    });
    held.on('error', () => undefined);
    held.write(`{"kind":"tsc","files":[],"pad":"${'A'.repeat(1024 * 1024)}`);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const secondBody = JSON.stringify({
      kind: 'tsc',
      files: [{ path: 'big.bin', contentB64: 'B'.repeat(16 * 1024 * 1024) }],
    });
    const second = await call(worker.base, 'POST', '/internal/verify', { secret: DUMMY_SECRET, rawBody: secondBody });
    check('H2: second concurrent body over in-flight budget is 503 BUSY', () => {
      assert.equal(second.status, 503);
      assert.equal(second.json?.errorCode, 'BUSY');
      assert.ok(bodyInFlightForTests().bytes >= 32 * 1024 * 1024, JSON.stringify(bodyInFlightForTests()));
    });
    held.destroy();
    for (let i = 0; i < 40 && bodyInFlightForTests().count > 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const afterRelease = await call(worker.base, 'POST', '/internal/verify', { secret: DUMMY_SECRET, body: validVerify });
    check('H2: reservation released after client vanish; next body admitted', () => {
      assert.equal(bodyInFlightForTests().count, 0);
      assert.equal(bodyInFlightForTests().bytes, 0);
      assert.equal(afterRelease.status, 501); // unwired stub at this point
    });

    const malformed = await call(worker.base, 'POST', '/internal/verify', { secret: DUMMY_SECRET, rawBody: '{nope' });
    check('malformed JSON is 400 JSON, not HTML 500', () => {
      assert.equal(malformed.status, 400);
      assert(malformed.json && typeof malformed.json.error === 'string');
    });

    const cors = await call(worker.base, 'GET', '/internal/health', { origin: 'https://example.com' });
    check('no CORS headers on internal routes', () => {
      assert.equal(cors.headers.get('access-control-allow-origin'), null);
    });

    // --- handler hooks ---------------------------------------------------
    let seenVerify: VerifyRequestBody | null = null;
    registerVerifyHandler(async (body) => {
      seenVerify = body;
      return { exitCode: 0, stdoutCapped: 'ok', stderrCapped: '', durationMs: 5 };
    });
    const wiredVerify = await call(worker.base, 'POST', '/internal/verify', { secret: DUMMY_SECRET, body: validVerify });
    check('registerVerifyHandler wires the executor', () => {
      assert.equal(wiredVerify.status, 200);
      assert.equal(wiredVerify.json?.exitCode, 0);
      assert.equal(seenVerify?.kind, 'tsc');
      assert.equal(seenVerify?.files[0]?.path, 'src/a.ts');
    });

    let seenOp: McpOperation | null = null;
    let seenMcp: McpRequestBody | null = null;
    registerMcpHandler(async (op, body) => {
      seenOp = op;
      seenMcp = body;
      return { tools: [] };
    });
    const wiredMcp = await call(worker.base, 'POST', '/internal/mcp/list', { secret: DUMMY_SECRET, body: validMcpList });
    check('registerMcpHandler wires list/call with op', () => {
      assert.equal(wiredMcp.status, 200);
      assert.equal(seenOp, 'list');
      assert.equal(seenMcp?.serverId, 'context7');
    });

    registerVerifyHandler(async () => {
      throw new Error(`executor failed with ${DUMMY_SECRET} inside`);
    });
    const handlerError = await call(worker.base, 'POST', '/internal/verify', { secret: DUMMY_SECRET, body: validVerify });
    check('handler error is 500 with secret scrubbed from response', () => {
      assert.equal(handlerError.status, 500);
      assert(!JSON.stringify(handlerError.json).includes(DUMMY_SECRET));
    });

    // M3: success results are scrubbed (secret literal + key shapes),
    // without the 500-char error cap truncating build output.
    const longPad = 'a'.repeat(2000);
    registerVerifyHandler(async () => ({
      exitCode: 0,
      stdout: `${longPad} ${DUMMY_SECRET} sbp_dummy0123456789abcdef0123456789`,
      stderr: 'sk_live_dummy0123456789abcdef',
      stdoutCapped: `printed ${DUMMY_SECRET}`,
      stderrCapped: 'https://0123456789abcdef0123456789abcdef@o123.ingest.sentry.io/456',
      durationMs: 5,
      command: `run --token ${DUMMY_SECRET}`,
    }));
    const scrubbedVerify = await call(worker.base, 'POST', '/internal/verify', { secret: DUMMY_SECRET, body: validVerify });
    check('M3: verify success stdout/stderr scrubbed, long output not truncated', () => {
      assert.equal(scrubbedVerify.status, 200);
      const text = JSON.stringify(scrubbedVerify.json);
      assert(!text.includes(DUMMY_SECRET));
      assert(!text.includes('sbp_dummy'));
      assert(!text.includes('sk_live_dummy'));
      assert(!text.includes('ingest.sentry.io'));
      assert(String(scrubbedVerify.json?.stdout).length > 2000);
    });

    registerMcpHandler(async () => ({
      content: [{ type: 'text', text: `leak ${DUMMY_SECRET} ${DUMMY_CRED} sbp_dummy0123456789abcdef0123456789` }],
      count: 1,
    }));
    const scrubbedMcp = await call(worker.base, 'POST', '/internal/mcp/call', {
      secret: DUMMY_SECRET,
      body: { ...validMcpCall, env: { SUPABASE_ACCESS_TOKEN: DUMMY_CRED } },
    });
    check('M3: MCP success result deep-scrubbed incl. env cred literal', () => {
      assert.equal(scrubbedMcp.status, 200);
      const text = JSON.stringify(scrubbedMcp.json);
      assert(!text.includes(DUMMY_SECRET));
      assert(!text.includes(DUMMY_CRED));
      assert(!text.includes('sbp_dummy'));
      assert.equal(scrubbedMcp.json?.count, 1);
    });

    // P05 error mapping: duck-typed {status} honoured, junk -> 500.
    registerVerifyHandler(async () => {
      throw Object.assign(new Error(`busy ${DUMMY_SECRET}`), { status: 503 });
    });
    const busy = await call(worker.base, 'POST', '/internal/verify', { secret: DUMMY_SECRET, body: validVerify });
    registerVerifyHandler(async () => {
      throw Object.assign(new Error('weird'), { status: 200 });
    });
    const weird = await call(worker.base, 'POST', '/internal/verify', { secret: DUMMY_SECRET, body: validVerify });
    registerMcpHandler(async () => {
      throw Object.assign(new Error(`bad ${DUMMY_CRED}`), { status: 400 });
    });
    const mcpBad = await call(worker.base, 'POST', '/internal/mcp/call', {
      secret: DUMMY_SECRET,
      body: { ...validMcpCall, env: { SUPABASE_ACCESS_TOKEN: DUMMY_CRED } },
    });
    check('handler {status} honoured (503/400), invalid status -> 500, scrubbed', () => {
      assert.equal(busy.status, 503);
      assert(!JSON.stringify(busy.json).includes(DUMMY_SECRET));
      assert.equal(weird.status, 500);
      assert.equal(mcpBad.status, 400);
      assert(!JSON.stringify(mcpBad.json).includes(DUMMY_CRED));
    });

    // M2 over HTTP: dangerous script/env refused before the handler.
    const evilScript = await call(worker.base, 'POST', '/internal/verify', {
      secret: DUMMY_SECRET,
      body: { kind: 'script', files: [], script: 'build; rm -rf /' },
    });
    const evilEnv = await call(worker.base, 'POST', '/internal/mcp/list', {
      secret: DUMMY_SECRET,
      body: { serverId: 'supabase', runtimeKey: 'k', env: { LD_PRELOAD: '/tmp/x.so' } },
    });
    check('M2: evil script / LD_PRELOAD env are 400 over HTTP', () => {
      assert.equal(evilScript.status, 400);
      assert.equal(evilEnv.status, 400);
    });

    registerVerifyHandler(null);
    registerMcpHandler(null);
    const backToStub = await call(worker.base, 'POST', '/internal/verify', { secret: DUMMY_SECRET, body: validVerify });
    check('unwiring restores the 501 stub', () => assert.equal(backToStub.status, 501));

    check('logs never contain secret or MCP cred values', () => {
      const joined = logs.join('\n');
      assert(!joined.includes(DUMMY_SECRET), 'secret leaked into logs');
      assert(!joined.includes(DUMMY_CRED), 'mcp cred leaked into logs');
    });
  } finally {
    registerVerifyHandler(null);
    registerMcpHandler(null);
    await worker.close();
  }

  // --- worker without a usable secret: fail closed ----------------------
  // M1: unset, whitespace-only and <32-char secrets are all
  // unconfigured — health stays up, POSTs 401 even with the exact
  // configured value, and the boot error is loud without leaking it.
  for (const badSecret of ['', '   ', 'short-dummy-secret', 'x'.repeat(31)]) {
    const badLogs: string[] = [];
    const bad = await serve(createWorkerApp({ secret: badSecret, logger: (l) => badLogs.push(l) }));
    try {
      const health = await call(bad.base, 'GET', '/internal/health');
      const post = await call(bad.base, 'POST', '/internal/verify', {
        secret: badSecret.trim() || 'anything',
        body: validVerify,
      });
      check(`secret ${JSON.stringify(badSecret.slice(0, 8))}...: health ok, POST 401, loud boot log`, () => {
        assert.equal(health.status, 200);
        assert.equal(post.status, 401);
        assert(badLogs.some((l) => l.includes('ERROR') && l.includes('32')));
        if (badSecret.trim()) assert(!badLogs.join('\n').includes(badSecret.trim()));
      });
    } finally {
      await bad.close();
    }
  }
  // Exactly 32 chars works; surrounding whitespace is stripped.
  for (const [configured, provided] of [
    ['a'.repeat(32), 'a'.repeat(32)],
    [`  ${'b'.repeat(32)}  `, 'b'.repeat(32)],
  ] as const) {
    const okApp = await serve(createWorkerApp({ secret: configured, logger: () => {} }));
    try {
      const post = await call(okApp.base, 'POST', '/internal/verify', { secret: provided, body: validVerify });
      check('32-char secret (padded or not) is accepted', () => assert.equal(post.status, 501));
    } finally {
      await okApp.close();
    }
  }

  // --- M1 rate brakes -----------------------------------------------------
  // Rotating spoofed X-Forwarded-For must not reset the failed-auth
  // brake, and the brake must not lock out the real secret holder.
  const flood = await serve(createWorkerApp({ secret: DUMMY_SECRET, logger: () => {} }));
  try {
    const attempts = WORKER_FAILED_AUTH_MAX + 30;
    const replies: Reply[] = [];
    for (let i = 0; i < attempts; i += 50) {
      const batch = await Promise.all(
        Array.from({ length: Math.min(50, attempts - i) }, (_, j) => call(
          flood.base,
          'POST',
          '/internal/verify',
          {
            secret: 'wrong-dummy-secret-value-0123456789',
            body: validVerify,
            headers: { 'x-forwarded-for': `198.51.100.${String((i + j) % 250)}` },
          },
        )),
      );
      replies.push(...batch);
    }
    const legit = await call(flood.base, 'POST', '/internal/verify', { secret: DUMMY_SECRET, body: validVerify });
    check('M1: rotating XFF cannot bypass global failed-auth brake; legit secret still passes', () => {
      assert.equal(replies.filter((r) => r.status === 401).length, WORKER_FAILED_AUTH_MAX);
      assert.equal(replies.filter((r) => r.status === 429).length, 30);
      assert.equal(legit.status, 501);
    });
  } finally {
    await flood.close();
  }
  // Authenticated brake: >WORKER_RATE_MAX correct-secret POSTs from
  // one socket (spoofed XFF ignored) start answering 429.
  const burst = await serve(createWorkerApp({ secret: DUMMY_SECRET, logger: () => {} }));
  try {
    const attempts = WORKER_RATE_MAX + 5;
    const replies: Reply[] = [];
    for (let i = 0; i < attempts; i += 50) {
      const batch = await Promise.all(
        Array.from({ length: Math.min(50, attempts - i) }, (_, j) => call(
          burst.base,
          'POST',
          '/internal/mcp/list',
          {
            secret: DUMMY_SECRET,
            body: validMcpList,
            headers: { 'x-forwarded-for': `203.0.113.${String((i + j) % 250)}` },
          },
        )),
      );
      replies.push(...batch);
    }
    check('M1: authenticated brake keys on socket, spoofed XFF ignored', () => {
      assert.equal(replies.filter((r) => r.status === 501).length, WORKER_RATE_MAX);
      assert.equal(replies.filter((r) => r.status === 429).length, 5);
    });
  } finally {
    await burst.close();
  }

  // --- api/all role: internal tree is 404, app routes unaffected ---------
  for (const role of ['api', 'all'] as const) {
    const app = express();
    registerInternalRoutes(app, { role, secret: DUMMY_SECRET, logger: () => {} });
    app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));
    app.get('*', (_req, res) => res.status(200).send('<html>spa</html>'));
    const srv = await serve(app);
    try {
      const health = await call(srv.base, 'GET', '/internal/health');
      const verify = await call(srv.base, 'POST', '/internal/verify', { secret: DUMMY_SECRET, body: validVerify });
      const apiHealth = await call(srv.base, 'GET', '/api/health');
      check(`role=${role}: /internal/* 404 even with valid secret, /api unaffected`, () => {
        assert.equal(health.status, 404);
        assert.equal(verify.status, 404);
        assert.equal(apiHealth.status, 200);
      });
    } finally {
      await srv.close();
    }
  }

  console.log(`\nPASS test-ram-worker-core (${String(passed)} checks)`);
}

main().catch((err: unknown) => {
  console.error('FAIL test-ram-worker-core:', err);
  process.exit(1);
});
