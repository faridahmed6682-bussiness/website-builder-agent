// RAM two-service integration wiring (P05 §6.3 + P12 §3 + P15).
//
// Run: npx tsx server/agent/__tests__/test-ram-wiring.ts
// Exit 0 on pass, non-zero on failure. Dummy secret only.
//
// Covers the seam S05/S06/S07 left unwired: wireWorkerExecutors
// behind createWorkerApp (501 tripwire gone, error mapping
// BUSY->503{errorCode:BUSY} / validation->400 / abort->499 /
// generic->500 scrubbed, tsFiles+jobId+spawnArgs passthrough,
// POST /internal/mcp/close route), plus P15 hardening units
// (WORKER_URL allowlist, role=worker health preflight before any
// secret send, circuit breaker cooldown + loud fallback).
// Real-executor end-to-end lives in test-ram-verify-rpc /
// test-ram-mcp-rpc; this file tests only the seam + hardening.

delete process.env.WORKER_URL;
delete process.env.WORKER_SHARED_SECRET;
delete process.env.SERVICE_ROLE;

import assert from 'node:assert';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createWorkerApp, validateMcpBody, validateVerifyBody } from '../../worker/internalRoutes.ts';
import { wireWorkerExecutors } from '../../worker/wireExecutors.ts';
import {
  VerifyAbortedError,
  VerifyBusyError,
  VerifyValidationError,
  remoteVerify,
  type VerifyResult,
} from '../../worker/verifyExecutor.ts';
import {
  probeWorkerHealth,
  recordWorkerFailure,
  recordWorkerSuccess,
  resetWorkerClientStateForTests,
  validateWorkerUrl,
  workerCircuitOpenMs,
  WORKER_CIRCUIT_COOLDOWN_MS,
} from '../../worker/workerClient.ts';
import { purgeWorkerMcp } from '../../mcp/remoteTransport.ts';

// The validated body types are module-local in internalRoutes
// (knip:prod); derive them from the exported validators instead
// of importing the types.
type VerifyRequestBody = Extract<ReturnType<typeof validateVerifyBody>, { ok: true }>['body'];
type McpRequestBody = Extract<ReturnType<typeof validateMcpBody>, { ok: true }>['body'];

const SECRET = 'dummy-worker-secret-for-wiring-test-0123456789';

let passed = 0;
const failures: string[] = [];
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    console.error(`FAIL - ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function serve(app: ReturnType<typeof createWorkerApp>): Promise<{ base: string; close: () => Promise<void> }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');
  return {
    base: `http://127.0.0.1:${String(address.port)}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function post(
  base: string,
  route: string,
  body: unknown,
  secret: string | null = SECRET,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${base}${route}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(secret === null ? {} : { 'x-worker-secret': secret }),
    },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({})) as Record<string, unknown>;
  return { status: res.status, json };
}

const verifyBody = {
  jobId: '123e4567-e89b-12d3-a456-426614174000',
  kind: 'tsc',
  files: [{ path: 'src/a.ts', contentB64: Buffer.from('export const a = 1;').toString('base64') }],
  tsFiles: ['src/a.ts'],
  timeoutMs: 30_000,
};

// --- 501 tripwire before wiring -------------------------------------

const app = createWorkerApp({ secret: SECRET, logger: () => undefined });
const srv = await serve(app);

await check('unwired worker answers 501 on verify/mcp/close (tripwire)', async () => {
  assert.strictEqual((await post(srv.base, '/internal/verify', verifyBody)).status, 501);
  assert.strictEqual((await post(srv.base, '/internal/mcp/list', {
    serverId: 'context7', runtimeKey: 'u::p::0123456789abcdef', env: {},
  })).status, 501);
  assert.strictEqual((await post(srv.base, '/internal/mcp/close', { pairingId: 'pair1' })).status, 501);
});

// --- Wired stubs ------------------------------------------------------

let seenVerify: VerifyRequestBody | null = null;
let seenMcp: McpRequestBody | null = null;
let seenClose: unknown = null;
let verifyBehaviour: 'ok' | 'validation' | 'busy' | 'aborted' | 'generic' = 'ok';

const okResult: VerifyResult = {
  exitCode: 0, stdout: 'ok', stderr: '', stdoutCapped: 'ok', stderrCapped: '', durationMs: 3,
};
const unwire = wireWorkerExecutors({
  executeVerifyJob: async (body) => {
    seenVerify = body as VerifyRequestBody;
    if (verifyBehaviour === 'validation') throw new VerifyValidationError('bad path');
    if (verifyBehaviour === 'busy') throw new VerifyBusyError('queue full');
    if (verifyBehaviour === 'aborted') throw new VerifyAbortedError('client gone');
    if (verifyBehaviour === 'generic') throw new Error(`boom ${SECRET} boom`);
    return okResult;
  },
  mcpHandler: async (_op, body) => {
    seenMcp = body;
    return { ok: false, error: 'refused in envelope' };
  },
  mcpCloseHandler: async (body) => {
    seenClose = body;
    return { ok: true };
  },
});

await check('wired verify happy path is 200 (not 501), tsFiles+jobId survive validation', async () => {
  verifyBehaviour = 'ok';
  const out = await post(srv.base, '/internal/verify', verifyBody);
  assert.strictEqual(out.status, 200);
  assert.strictEqual(out.json.exitCode, 0);
  assert.ok(seenVerify);
  assert.deepStrictEqual(seenVerify.tsFiles, ['src/a.ts']);
  assert.strictEqual(seenVerify.jobId, verifyBody.jobId);
});

await check('verify error mapping: validation 400 / BUSY 503+errorCode / abort 499 / generic 500 scrubbed', async () => {
  verifyBehaviour = 'validation';
  let out = await post(srv.base, '/internal/verify', verifyBody);
  assert.strictEqual(out.status, 400);
  assert.strictEqual(out.json.errorCode, 'VERIFY_VALIDATION');

  verifyBehaviour = 'busy';
  out = await post(srv.base, '/internal/verify', verifyBody);
  assert.strictEqual(out.status, 503);
  assert.strictEqual(out.json.errorCode, 'BUSY');

  verifyBehaviour = 'aborted';
  out = await post(srv.base, '/internal/verify', verifyBody);
  assert.strictEqual(out.status, 499);
  assert.strictEqual(out.json.errorCode, 'ABORTED');

  verifyBehaviour = 'generic';
  out = await post(srv.base, '/internal/verify', verifyBody);
  assert.strictEqual(out.status, 500);
  assert.ok(!JSON.stringify(out.json).includes(SECRET), 'secret must be scrubbed from 500 body');
  verifyBehaviour = 'ok';
});

await check('mcp envelope {ok:false} passes through as 200; spawnArgs survive (absent vs [])', async () => {
  let out = await post(srv.base, '/internal/mcp/list', {
    serverId: 'supabase', runtimeKey: 'u::p::0123456789abcdef', env: {}, spawnArgs: ['--read-only'],
  });
  assert.strictEqual(out.status, 200);
  assert.strictEqual(out.json.ok, false);
  assert.deepStrictEqual(seenMcp?.spawnArgs, ['--read-only']);

  out = await post(srv.base, '/internal/mcp/list', {
    serverId: 'supabase', runtimeKey: 'u::p::0123456789abcdef', env: {}, spawnArgs: [],
  });
  assert.strictEqual(out.status, 200);
  assert.deepStrictEqual(seenMcp?.spawnArgs, []);

  out = await post(srv.base, '/internal/mcp/list', {
    serverId: 'supabase', runtimeKey: 'u::p::0123456789abcdef', env: {},
  });
  assert.strictEqual(out.status, 200);
  assert.strictEqual(seenMcp?.spawnArgs, undefined);
});

await check('close route: pairing/uid/server reach handler; validation + auth enforced', async () => {
  let out = await post(srv.base, '/internal/mcp/close', { pairingId: 'pair1', serverId: 'github' });
  assert.strictEqual(out.status, 200);
  assert.deepStrictEqual(seenClose, { pairingId: 'pair1', serverId: 'github' });

  out = await post(srv.base, '/internal/mcp/close', { uid: 'user1', serverId: 'supabase' });
  assert.strictEqual(out.status, 200);
  assert.deepStrictEqual(seenClose, { uid: 'user1', serverId: 'supabase' });

  out = await post(srv.base, '/internal/mcp/close', { serverId: 'github' });
  assert.strictEqual(out.status, 400, 'pairingId or uid required');

  out = await post(srv.base, '/internal/mcp/close', { pairingId: 'pair1', serverId: 'evil' });
  assert.strictEqual(out.status, 400, 'serverId allowlist');

  out = await post(srv.base, '/internal/mcp/close', { pairingId: 'bad::pairing' });
  assert.strictEqual(out.status, 400, 'pairingId shape');

  out = await post(srv.base, '/internal/mcp/close', { pairingId: 'pair1' }, null);
  assert.strictEqual(out.status, 401, 'secret required');

  out = await post(srv.base, '/internal/mcp/close', { pairingId: 'pair1' }, 'wrong-secret-wrong-secret-wrong-12');
  assert.strictEqual(out.status, 401, 'wrong secret refused');
});

await check('unwire restores the 501 tripwire', async () => {
  unwire();
  assert.strictEqual((await post(srv.base, '/internal/verify', verifyBody)).status, 501);
  assert.strictEqual((await post(srv.base, '/internal/mcp/close', { pairingId: 'pair1' })).status, 501);
});
await srv.close();

// --- P15: WORKER_URL validation ---------------------------------------

await check('validateWorkerUrl: onrender/loopback only, https, no path/userinfo', () => {
  assert.strictEqual(validateWorkerUrl('https://website-builder-worker-de86.onrender.com')?.base,
    'https://website-builder-worker-de86.onrender.com');
  assert.strictEqual(validateWorkerUrl('https://x.onrender.com/')?.hostname, 'x.onrender.com');
  assert.ok(validateWorkerUrl('http://127.0.0.1:8123'));
  assert.ok(validateWorkerUrl('http://localhost:3000'));
  for (const bad of [
    'https://evil.example.com',
    'https://onrender.com',
    'https://x.onrender.com.evil.example',
    'https://evil-onrender.com',
    'http://x.onrender.com',
    'https://x.onrender.com/internal',
    'https://x.onrender.com/?q=1',
    'https://user:pass@x.onrender.com',
    'https://x.onrender.com:8443',
    'ftp://x.onrender.com',
    'not a url',
    '',
  ]) {
    assert.strictEqual(validateWorkerUrl(bad), null, `must refuse ${bad}`);
  }
});

// --- P15: circuit breaker ----------------------------------------------

await check('circuit breaker: opens after 3 failures, cooldown, success closes', () => {
  resetWorkerClientStateForTests();
  const base = 'https://w.onrender.com';
  const logs: string[] = [];
  const log = (m: string) => logs.push(m);
  const t0 = 1_000_000;
  assert.strictEqual(recordWorkerFailure(base, 'http-502', log, t0), false);
  assert.strictEqual(recordWorkerFailure(base, 'http-502', log, t0), false);
  assert.strictEqual(workerCircuitOpenMs(base, t0), 0);
  assert.strictEqual(recordWorkerFailure(base, 'http-502', log, t0), true);
  assert.ok(workerCircuitOpenMs(base, t0) > WORKER_CIRCUIT_COOLDOWN_MS - 1_000);
  assert.strictEqual(workerCircuitOpenMs(base, t0 + WORKER_CIRCUIT_COOLDOWN_MS + 1), 0);
  assert.ok(logs.some((l) => l.includes('[worker-fallback]') && l.includes('circuit open')),
    'trip must log loudly');
  recordWorkerSuccess(base);
  assert.strictEqual(workerCircuitOpenMs(base, t0), 0);
  resetWorkerClientStateForTests();
});

// --- P15: health preflight + circuit through remoteVerify -------------

await check('remoteVerify: wrong-role health never receives secret; circuit stops retries', async () => {
  resetWorkerClientStateForTests();
  let healthHits = 0;
  let postHits = 0;
  let sawSecret = false;
  const stub = http.createServer((req, res) => {
    if (req.headers['x-worker-secret']) sawSecret = true;
    if (req.url === '/internal/health') {
      healthHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, role: 'api' }));
      return;
    }
    postHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ exitCode: 0, stdout: '', stderr: '' }));
  });
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
  const address = stub.address();
  assert(address && typeof address === 'object');
  const url = `http://127.0.0.1:${String(address.port)}`;
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'ram-wiring-'));
  try {
    await fs.writeFile(path.join(proj, 'package.json'), '{"name":"x"}');
    const logs: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const out = await remoteVerify(
        { kind: 'build', projectDir: proj },
        { workerUrl: url, secret: SECRET, wakeBudgetMs: 5_000, log: (m) => logs.push(m) },
      );
      assert.strictEqual(out, null, 'wrong-role worker must fall back local');
    }
    assert.strictEqual(postHits, 0, 'secret-bearing POST must never be sent');
    assert.strictEqual(sawSecret, false, 'secret header must never be sent');
    assert.strictEqual(healthHits, 3, '4th call must be circuit-skipped without a health hit');
    assert.ok(logs.some((l) => l.includes('[worker-fallback]')), 'fallback must be loud');
    assert.strictEqual(await probeWorkerHealth(url), 'not-worker');
  } finally {
    stub.close();
    await fs.rm(proj, { recursive: true, force: true });
    resetWorkerClientStateForTests();
  }
});

await check('purgeWorkerMcp: preflight blocks secret send to wrong-role service', async () => {
  resetWorkerClientStateForTests();
  let postHits = 0;
  let sawSecret = false;
  const stub = http.createServer((req, res) => {
    if (req.headers['x-worker-secret']) sawSecret = true;
    if (req.url === '/internal/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, role: 'api' }));
      return;
    }
    postHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
  const address = stub.address();
  assert(address && typeof address === 'object');
  try {
    await purgeWorkerMcp('pair1', 'github', {
      env: {
        WORKER_URL: `http://127.0.0.1:${String(address.port)}`,
        WORKER_SHARED_SECRET: SECRET,
      },
    });
    assert.strictEqual(postHits, 0);
    assert.strictEqual(sawSecret, false);
  } finally {
    stub.close();
    resetWorkerClientStateForTests();
  }
});

if (failures.length > 0) {
  console.error(`\nFAIL ${String(failures.length)}/${String(passed + failures.length)} checks:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`\nPASS all ${String(passed)} checks (test-ram-wiring)`);
