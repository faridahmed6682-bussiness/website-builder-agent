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
 * (verify 32 MB, MCP 2 MB), kind/serverId allowlists, path-traversal
 * refusal, handler hooks (S06/S07) + 501 stub, log scrubbing, no CORS.
 */
import assert from 'node:assert';
import http from 'node:http';
import express from 'express';
import {
  createWorkerApp,
  registerInternalRoutes,
  registerMcpHandler,
  registerVerifyHandler,
  resolveServiceRole,
  scrubWorkerText,
  timingSafeSecretEqual,
  type McpOperation,
  type McpRequestBody,
  type VerifyRequestBody,
} from '../internalRoutes.ts';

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
  opts: { secret?: string; body?: unknown; rawBody?: string; origin?: string } = {},
): Promise<Reply> {
  const headers: Record<string, string> = {};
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
    const scrubbed = scrubWorkerText(`boom ${DUMMY_SECRET} and Bearer abcdefghij`, DUMMY_SECRET);
    assert(!scrubbed.includes(DUMMY_SECRET));
    assert(!scrubbed.includes('abcdefghij'));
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
      files: [{ path: 'big.bin', contentB64: 'A'.repeat(33 * 1024 * 1024) }],
    });
    const cappedVerify = await call(worker.base, 'POST', '/internal/verify', { secret: DUMMY_SECRET, rawBody: bigVerify });
    const bigMcp = JSON.stringify({ ...validMcpCall, args: { blob: 'B'.repeat(3 * 1024 * 1024) } });
    const cappedMcp = await call(worker.base, 'POST', '/internal/mcp/call', { secret: DUMMY_SECRET, rawBody: bigMcp });
    check('body caps: verify >32MB and mcp >2MB are 413', () => {
      assert.equal(cappedVerify.status, 413);
      assert.equal(cappedMcp.status, 413);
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

  // --- worker without a configured secret: fail closed -------------------
  const unconfiguredLogs: string[] = [];
  const unconfigured = await serve(createWorkerApp({ secret: '', logger: (l) => unconfiguredLogs.push(l) }));
  try {
    const health = await call(unconfigured.base, 'GET', '/internal/health');
    const post = await call(unconfigured.base, 'POST', '/internal/verify', { secret: 'anything', body: validVerify });
    check('no secret configured: health ok, POSTs 401 (fail closed)', () => {
      assert.equal(health.status, 200);
      assert.equal(post.status, 401);
    });
  } finally {
    await unconfigured.close();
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
