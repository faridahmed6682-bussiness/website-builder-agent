// R2P1 slice 22 — server entry: throttling + gates + queue/reporting fixes.
//
//   M1: single-key POST /api/router/keys shares the key-test budget
//       (10/min per pairing/IP, same bucket as test-key / batch /
//       secrets-save) — a one-key loop used to burn provider quota
//       with no 429 ever returned.
//   M2: web-fetch / send-http-request / test-api-endpoint share one
//       20/min per-pairing/IP fetch budget; send-http-request (POSTs
//       arbitrary bodies) is owner-only, gate before throttle.
//   L1: POST /api/jobs has a 10/min per-pairing create throttle, and
//       createJob REFUSES (429) when the 50-job queue is full instead
//       of silently evicting the oldest queued jobs; trimming drops
//       finished jobs only.
//   L2: detect-secrets stats each file first and skips anything over
//       the 1 MB file-read cap, reporting the skip count.
//   L3: an oversized batch paste is refused BEFORE the throttle, so
//       it consumes no key-test budget.
//   L4: restore-files reports skippedCount / totalRequested / partial
//       instead of a bare success:true with a truncated restore.
//
// How this file runs: it boots the REAL server as a child process
// (npx tsx server.ts) on an ephemeral port with an isolated data dir,
// seeds data/pairings.json with two owner pairings (A, B) and one
// non-owner pairing (C), then drives the routes over HTTP with fetch.
// The createJob queue-full behaviour is checked in-process via two
// `tsx -e` child runs against seeded data/jobs.json files (a fresh
// module instance per scenario — the jobs module caches its list).
//
// Run: npx tsx server/agent/__tests__/test-r2p1-s22-server-entry.ts (exit 0 = pass)
import assert from 'node:assert';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
// B24-L1: this file simulates client IPs via X-Forwarded-For; the
// runner no longer forces TRUST_PROXY for every test.
process.env.TRUST_PROXY = '1';

// Fake pairing ids (test fixtures only — 32-hex slot selectors, not secrets).
const OWNER_A = 'a'.repeat(32);
const OWNER_B = 'b'.repeat(32);
const NON_OWNER_C = 'c'.repeat(32);

// Spec numbers.
const KEY_LIMIT = 10;
const FETCH_LIMIT = 20;
const JOB_CREATE_LIMIT = 10;
const MAX_KEY_VERIFY_BATCH = 50;
const MAX_JOBS = 50;
const BOOT_TIMEOUT_MS = 150_000;
const BOOT_POLL_MS = 500;

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  console.log(`  .. ${name}`);
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface ProbeResult {
  status: number;
  retryAfter: string | null;
  body: unknown;
}

async function main(): Promise<void> {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r2p1-s22-'));
  const dataDir = path.join(tmpDir, 'data');
  await fs.mkdir(dataDir, { recursive: true });
  // Two owner pairings and one non-owner pairing, so the gates and
  // per-caller isolation are both exercisable over HTTP.
  const now = Date.now();
  await fs.writeFile(
    path.join(dataDir, 'pairings.json'),
    JSON.stringify({
      [OWNER_A]: { createdAt: now, lastSeenAt: now, isOwner: true },
      [OWNER_B]: { createdAt: now, lastSeenAt: now, isOwner: true },
      [NON_OWNER_C]: { createdAt: now, lastSeenAt: now },
    }),
    'utf-8',
  );
  // L2 fixture: a small src file with a secret line (must be reported)
  // and a >1 MB src file with a secret line (must be skipped + counted).
  // The child server runs with cwd=tmpDir, so this IS its src/.
  const srcDir = path.join(tmpDir, 'src');
  await fs.mkdir(srcDir, { recursive: true });
  await fs.writeFile(path.join(srcDir, 'small.ts'), 'export const apiKey = "abcdefghijklmnop1234";\n', 'utf-8');
  const bigSecret = 'export const apiKey = "zzzzzzzzzzzzzzzzzzzz";\n';
  await fs.writeFile(path.join(srcDir, 'big.ts'), bigSecret + '// ' + 'x'.repeat(1024 * 1024 + 100) + '\n', 'utf-8');

  // R2-P2-S29-L3: ask the OS for a free port (listen(0)) instead of
  // a random one with no collision retry — a collision used to read
  // as "server did not come up". The seeded-owner check below still
  // guards against attaching to a stale server.
  const port = await new Promise<number>((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const freePort = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => (freePort > 0 ? resolve(freePort) : reject(new Error('could not pick a free port'))));
    });
  });
  const base = `http://127.0.0.1:${String(port)}`;
  let child: ChildProcess | null = null;
  const childLog: string[] = [];
  const logTail = (): string => childLog.slice(-25).join('\n');

  try {
    const tsxBin = path.join(repoRoot, 'node_modules', '.bin', 'tsx');
    child = spawn(tsxBin, [path.join(repoRoot, 'server.ts')], {
      cwd: tmpDir,
      env: {
        ...process.env,
        PORT: String(port),
        GEMINI_API_KEYS: '',
        GEMINI_API_KEY: '',
        GROQ_API_KEYS: '',
        GROQ_API_KEY: '',
        OPENROUTER_API_KEY: '',
        FIREBASE_SERVICE_ACCOUNT_JSON: '',
        AGENT_FIRESTORE_UID: '',
        KEY_POOL_ENCRYPTION_KEY: 'aa'.repeat(32),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (d: Buffer) => {
      for (const line of d.toString('utf-8').split('\n')) if (line.trim()) childLog.push(line);
    });
    child.stderr?.on('data', (d: Buffer) => {
      for (const line of d.toString('utf-8').split('\n')) if (line.trim()) childLog.push(line);
    });

    const post = async (urlPath: string, pairingId: string | null, body: unknown, ip?: string): Promise<ProbeResult> => {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (ip) headers['X-Forwarded-For'] = ip;
      if (pairingId) headers.Cookie = `nexus_pair_id=${pairingId}`;
      const res = await fetch(`${base}${urlPath}`, { method: 'POST', headers, body: JSON.stringify(body) });
      const parsed: unknown = await res.json().catch(() => null);
      return { status: res.status, retryAfter: res.headers.get('retry-after'), body: parsed };
    };
    // C24-M4: raw-path request — fetch/URL normalises %2E dot
    // segments away before sending, so the %2E regression below
    // needs http.request with the literal path.
    const rawRequest = async (method: string, rawPath: string, pairingId: string, body?: unknown): Promise<ProbeResult> => {
      const payload = body === undefined ? '' : JSON.stringify(body);
      return new Promise<ProbeResult>((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1', port, method, path: rawPath,
          headers: {
            Cookie: `nexus_pair_id=${pairingId}`,
            ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) } : {}),
          },
        }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (d: Buffer) => chunks.push(d));
          res.on('end', () => {
            let parsed: unknown = null;
            try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8')); } catch { /* non-JSON */ }
            resolve({ status: res.statusCode ?? 0, retryAfter: null, body: parsed });
          });
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
      });
    };
    const get = async (urlPath: string, pairingId: string | null): Promise<number> => {
      const headers: Record<string, string> = {};
      if (pairingId) headers.Cookie = `nexus_pair_id=${pairingId}`;
      const res = await fetch(`${base}${urlPath}`, { headers });
      await res.text().catch(() => undefined);
      return res.status;
    };

    // --- boot -------------------------------------------------------
    const bootDeadline = Date.now() + BOOT_TIMEOUT_MS;
    let booted = false;
    while (Date.now() < bootDeadline) {
      try {
        if ((await get('/api/health', null)) === 200) {
          booted = true;
          break;
        }
      } catch {
        // Server not listening yet.
      }
      if (child.exitCode !== null) break;
      await sleep(BOOT_POLL_MS);
    }
    await check('boot: real server starts and /api/health answers 200', () => {
      assert.equal(booted, true, `server did not come up on port ${String(port)} (exit=${String(child?.exitCode)}):\n${logTail()}`);
    });
    // NOTE: no early return on boot failure — the HTTP checks below
    // are skipped, but the failure is still reported in the final
    // summary (with a non-zero exit) and the L1-unit checks still run.
    if (booted) {
    await check('boot: seeded owner pairing is recognised (guards against a stale server on this port)', async () => {
      const res = await fetch(`${base}/api/auth/me`, { headers: { Cookie: `nexus_pair_id=${OWNER_A}` } });
      const body = (await res.json().catch(() => null)) as { pairingId?: unknown; isOwner?: unknown } | null;
      assert.equal(res.status, 200);
      assert.equal(body?.pairingId, OWNER_A);
      assert.equal(body?.isOwner, true);
    });

    // --- L3: oversized batch refused before the throttle ------------
    // 11 oversized pastes (51 keys each) as owner B, then one test-key
    // probe as B: if the pastes had consumed budget, the probe would
    // 429. A test-key probe with an unknown provider answers from the
    // fast no-network path ({ success: false, 'Unknown provider' }).
    const oversized = Array.from({ length: MAX_KEY_VERIFY_BATCH + 1 }, (_, i) => ({ key: `gsk_${'q'.repeat(48)}${String(i)}` }));
    await check('l3: oversized batch pastes are refused with 400 (not 429)', async () => {
      for (let i = 0; i < KEY_LIMIT + 1; i += 1) {
        const r = await post('/api/router/keys', OWNER_B, { keys: oversized });
        assert.equal(r.status, 400, `oversized paste ${String(i + 1)} got ${String(r.status)} instead of 400`);
        const b = r.body as { error?: unknown } | null;
        assert.ok(typeof b?.error === 'string' && b.error.includes('At most 50 keys'), `oversized paste ${String(i + 1)} error was ${JSON.stringify(r.body)}`);
      }
    });
    await check('l3: test-key probe after 11 oversized pastes is NOT throttled (pastes consumed no budget)', async () => {
      const r = await post('/api/secrets/test-key', OWNER_B, { provider: 'no-such-provider', apiKey: 'x' });
      assert.notEqual(r.status, 429, `test-key probe after oversized pastes was 429 — the pastes consumed budget (body: ${JSON.stringify(r.body)})`);
      assert.equal(r.status, 200);
    });

    // --- M1: single-key save shares the key-test budget -------------
    // Exhaust owner A's shared bucket with 10 fast test-key probes
    // (unknown provider = no network, no real key), then a single-key
    // save as A must 429 without ever reaching verify.
    await check('m1: 10 test-key probes exhaust owner A shared budget', async () => {
      for (let i = 0; i < KEY_LIMIT; i += 1) {
        const r = await post('/api/secrets/test-key', OWNER_A, { provider: 'no-such-provider', apiKey: 'x' }, '198.51.100.21');
        assert.notEqual(r.status, 429, `test-key probe ${String(i + 1)} was throttled early (got 429)`);
      }
    });
    await check('m1: single-key save past the shared budget is 429 with Retry-After', async () => {
      const r = await post('/api/router/keys', OWNER_A, { provider: 'groq', key: `gsk_${'f'.repeat(48)}` }, '198.51.100.21');
      assert.equal(r.status, 429, `single-key save past the budget got ${String(r.status)} instead of 429 (body: ${JSON.stringify(r.body)})`);
      assert.ok(r.retryAfter !== null, '429 is missing the Retry-After header');
      const secs = Number(r.retryAfter);
      assert.ok(Number.isInteger(secs) && secs > 0 && secs <= 3600, `Retry-After must be a positive integer of seconds, got ${String(r.retryAfter)}`);
    });
    await check('m1: single-key save within budget is not 429 (fake key fails verify → 400)', async () => {
      // One live provider call with a fake key: Groq answers 401 fast,
      // and with no network the call fails fast too — either way the
      // route answers 400 "unverified", never 429.
      const r = await post('/api/router/keys', OWNER_B, { provider: 'groq', key: `gsk_${'f'.repeat(48)}` }, '198.51.100.22');
      assert.equal(r.status, 400, `single-key save within budget got ${String(r.status)} instead of 400 (body: ${JSON.stringify(r.body)})`);
    });

    // --- M2: fetch routes — owner gate + shared 20/min throttle -----
    await check('m2: send-http-request is owner-only (non-owner 403 OWNER_PAIRING_REQUIRED)', async () => {
      const r = await post('/api/tools/send-http-request', NON_OWNER_C, { url: 'http://127.0.0.1:9/x' });
      assert.equal(r.status, 403);
      const b = r.body as { code?: unknown } | null;
      assert.equal(b?.code, 'OWNER_PAIRING_REQUIRED');
    });
    await check('m2: send-http-request is owner-only (anonymous 403)', async () => {
      const r = await post('/api/tools/send-http-request', null, { url: 'http://127.0.0.1:9/x' });
      assert.equal(r.status, 403);
    });
    await check('m2: non-owner hammer on send-http-request stays 403 (gate before throttle, no budget consumed)', async () => {
      for (let i = 0; i < 15; i += 1) {
        const r = await post('/api/tools/send-http-request', NON_OWNER_C, { url: 'http://127.0.0.1:9/x' });
        assert.equal(r.status, 403, `non-owner probe ${String(i + 1)} got ${String(r.status)} instead of 403`);
        assert.equal(r.retryAfter, null, `non-owner probe ${String(i + 1)} carried a Retry-After header — the throttle ran before the gate`);
      }
    });
    // web-fetch probes use a loopback URL: the SSRF refusal answers
    // 400 fast with no DNS and no network, so the burst measures the
    // throttle, not the network.
    await check('m2: 20 web-fetch probes are within the limit (400 SSRF refusal, not 429)', async () => {
      for (let i = 0; i < FETCH_LIMIT; i += 1) {
        const r = await post('/api/tools/web-fetch', OWNER_A, { url: 'http://127.0.0.1:9/x' });
        assert.equal(r.status, 400, `web-fetch probe ${String(i + 1)} got ${String(r.status)} instead of 400 (body: ${JSON.stringify(r.body)})`);
      }
    });
    await check('m2: 21st web-fetch probe is 429', async () => {
      const r = await post('/api/tools/web-fetch', OWNER_A, { url: 'http://127.0.0.1:9/x' });
      assert.equal(r.status, 429, `21st web-fetch probe got ${String(r.status)} instead of 429`);
    });
    await check('m2: shared budget — send-http-request is 429 for A after the web-fetch burst', async () => {
      const r = await post('/api/tools/send-http-request', OWNER_A, { url: 'http://127.0.0.1:9/x', method: 'GET' });
      assert.equal(r.status, 429, `send-http-request after the burst got ${String(r.status)} instead of 429`);
    });
    await check('m2: shared budget — test-api-endpoint is 429 for A after the web-fetch burst', async () => {
      const r = await post('/api/tools/test-api-endpoint', OWNER_A, { url: 'http://127.0.0.1:9/x' });
      assert.equal(r.status, 429, `test-api-endpoint after the burst got ${String(r.status)} instead of 429`);
    });
    // R2P2-S22-L3: pairing AND ip buckets — B from the same ip stays
    // throttled after A's burst; B from a different ip is not.
    await check('m2: same-ip pairing rotation uses the 6x ip cap; different ip isolated', async () => {
      // Pass1 A28: the IP half is max*6 (CGNAT neighbours must not
      // spend each other's budget), so B is not throttled by A's 20.
      const sameIp = await post('/api/tools/web-fetch', OWNER_B, { url: 'http://127.0.0.1:9/x' });
      assert.equal(sameIp.status, 400, `owner B same-ip web-fetch got ${String(sameIp.status)} instead of 400`);
      const r = await post('/api/tools/web-fetch', OWNER_B, { url: 'http://127.0.0.1:9/x' }, '198.51.100.79');
      assert.equal(r.status, 400, `owner B different-ip web-fetch got ${String(r.status)} instead of 400`);
    });

    // --- L2: detect-secrets skips the >1 MB file --------------------
    await check('l2: detect-secrets reports the small-file secret, skips the >1 MB file and counts it', async () => {
      const r = await post('/api/tools/detect-secrets', OWNER_A, {});
      assert.equal(r.status, 200, `detect-secrets got ${String(r.status)} (body: ${JSON.stringify(r.body)})`);
      const b = r.body as { safe?: unknown; detectedCount?: unknown; detected?: Array<{ file?: unknown }>; skippedOversizeFiles?: unknown } | null;
      assert.equal(b?.detectedCount, 1, `expected exactly 1 detected secret (small.ts), got ${JSON.stringify(r.body)}`);
      assert.equal(b?.detected?.[0]?.file, 'src/small.ts');
      assert.equal(b?.skippedOversizeFiles, 1, `expected skippedOversizeFiles 1, got ${JSON.stringify(r.body)}`);
      assert.equal(b?.safe, false);
    });

    // --- L4: restore-files reports the capped restore ---------------
    await check('l4: over-cap restore reports partial with skipped/total counts', async () => {
      const files: Record<string, string> = {};
      for (let i = 0; i < 121; i += 1) files[`f${String(i)}.txt`] = 'x';
      const r = await post('/api/projects/s22-restore-over/restore-files', OWNER_A, { files });
      assert.equal(r.status, 200, `restore-files got ${String(r.status)} (body: ${JSON.stringify(r.body)})`);
      const b = r.body as { success?: unknown; restoredCount?: unknown; skippedCount?: unknown; totalRequested?: unknown; partial?: unknown } | null;
      assert.equal(b?.success, true);
      assert.equal(b?.restoredCount, 120, `expected restoredCount 120, got ${JSON.stringify(r.body)}`);
      assert.equal(b?.skippedCount, 1, `expected skippedCount 1, got ${JSON.stringify(r.body)}`);
      assert.equal(b?.totalRequested, 121, `expected totalRequested 121, got ${JSON.stringify(r.body)}`);
      assert.equal(b?.partial, true);
    });
    await check('l4: under-cap restore reports no skips', async () => {
      const r = await post('/api/projects/s22-restore-under/restore-files', OWNER_A, { files: { 'a.txt': 'hello', 'b.txt': 'world', 'c.txt': '!' } });
      assert.equal(r.status, 200);
      const b = r.body as { restoredCount?: unknown; skippedCount?: unknown; totalRequested?: unknown; partial?: unknown } | null;
      assert.equal(b?.restoredCount, 3);
      assert.equal(b?.skippedCount, 0);
      assert.equal(b?.totalRequested, 3);
      assert.equal(b?.partial, false);
    });

    // --- C24-M4: %2E project id must not resolve to projects/ root --
    // Pass-2 Critical B22-C1 over real HTTP on BOTH routes (unit
    // projectDirStem coverage alone let a route revert ship green).
    await check('c24-m4: POST /api/projects/%2E/restore-files is refused 400, writes nothing at root', async () => {
      const r = await rawRequest('POST', '/api/projects/%2E/restore-files', OWNER_A, { files: { 'pwned.txt': 'x' } });
      assert.equal(r.status, 400, `%2E restore-files got ${String(r.status)} (body: ${JSON.stringify(r.body)})`);
      const rootFile = path.join(tmpDir, 'projects', 'pwned.txt');
      await assert.rejects(fs.stat(rootFile), 'restore wrote into the projects/ root');
    });
    await check('c24-m4: GET /api/projects/%2E/files is refused 400, lists nothing', async () => {
      const r = await rawRequest('GET', '/api/projects/%2E/files', OWNER_A);
      assert.equal(r.status, 400, `%2E files got ${String(r.status)} (body: ${JSON.stringify(r.body)})`);
    });

    // --- L1 (HTTP): job creation throttle ---------------------------
    // Last: each create queues a background turn (no keys, so the
    // turns fail fast), and the child is killed at the end anyway.
    await check('l1: 10 job creates are within the limit (202 each)', async () => {
      for (let i = 0; i < JOB_CREATE_LIMIT; i += 1) {
        const r = await post('/api/jobs', OWNER_A, { prompt: `s22 probe job ${String(i + 1)}` });
        assert.equal(r.status, 202, `job create ${String(i + 1)} got ${String(r.status)} instead of 202 (body: ${JSON.stringify(r.body)})`);
      }
    });
    await check('l1: 11th job create is 429', async () => {
      const r = await post('/api/jobs', OWNER_A, { prompt: 's22 probe job 11' });
      assert.equal(r.status, 429, `11th job create got ${String(r.status)} instead of 429`);
    });
    } // end: if (booted)
  } finally {
    if (child) {
      child.kill('SIGTERM');
      const killDeadline = Date.now() + 10_000;
      while (child.exitCode === null && Date.now() < killDeadline) await sleep(200);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  // --- L1 (unit): createJob refuses a full queue, trims finished only
  // Two fresh `tsx -e` runs (fresh module instance per scenario — the
  // jobs module caches its loaded list). No top-level await in -e
  // (esbuild CJS), so the scenario uses .then() chains.
  const tsxBin = path.join(repoRoot, 'node_modules', '.bin', 'tsx');
  const jobsAbs = path.join(repoRoot, 'server', 'agent', 'jobs.ts').replace(/\\/g, '/');
  const runJobsScenario = async (seeded: Array<Record<string, unknown>>): Promise<{ stdout: string; status: number | null }> => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r2p1-s22-jobs-'));
    try {
      await fs.mkdir(path.join(dir, 'data'), { recursive: true });
      await fs.writeFile(path.join(dir, 'data', 'jobs.json'), JSON.stringify(seeded), 'utf-8');
      const code = [
        `import('${jobsAbs}').then(async (m) => {`,
        `  try { const job = await m.createJob('unit probe', 'sess_unit', null, null); console.log('CREATED ' + job.id); }`,
        `  catch (e) { console.log('THREW ' + (e && e.message)); }`,
        `  const fsp = await import('node:fs/promises');`,
        `  const list = JSON.parse(await fsp.readFile('data/jobs.json', 'utf-8'));`,
        `  console.log('COUNT ' + String(list.length));`,
        `  console.log('IDS ' + list.map((j) => j.id).join(','));`,
        `}).catch((e) => { console.error(e); process.exit(1); });`,
      ].join('\n');
      const run = spawnSync(tsxBin, ['-e', code], { cwd: dir, encoding: 'utf-8', timeout: 120_000 });
      return { stdout: `${run.stdout || ''}\n${run.stderr || ''}`, status: run.status };
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  };
  // R2-P2-S17-L6: seeded queued jobs carry DISTINCT pairings — with
  // one shared pairing the per-pairing live quota (10) would refuse
  // the probe create before the global-cap behaviour under test here.
  const queuedJob = (i: number): Record<string, unknown> => ({
    id: `job_seed_${String(i)}`, prompt: 'seed', sessionId: 'sess_seed', pairingId: `pair_seed_${String(i)}`,
    googleSub: null, status: 'queued', createdAt: 1000 + i,
  });
  const doneJob = (id: string): Record<string, unknown> => ({
    id, prompt: 'seed done', sessionId: 'sess_seed', pairingId: null,
    googleSub: null, status: 'done', createdAt: 1, finishedAt: 2,
  });

  await check('l1-unit: createJob refuses when 50 live jobs are queued and evicts nothing', async () => {
    const seeded = Array.from({ length: MAX_JOBS }, (_, i) => queuedJob(i));
    const out = await runJobsScenario(seeded);
    assert.equal(out.status, 0, `jobs scenario exited ${String(out.status)}:\n${out.stdout}`);
    assert.ok(out.stdout.includes('THREW Job queue is full'), `expected a full-queue refusal, got:\n${out.stdout}`);
    assert.ok(out.stdout.includes('COUNT 50'), `expected the list to stay at 50, got:\n${out.stdout}`);
    for (let i = 0; i < MAX_JOBS; i += 1) {
      assert.ok(out.stdout.includes(`job_seed_${String(i)}`), `seeded job_seed_${String(i)} was evicted:\n${out.stdout}`);
    }
  });
  await check('l1-unit: createJob trims only the finished job when the list is full', async () => {
    const seeded = [...Array.from({ length: MAX_JOBS - 1 }, (_, i) => queuedJob(i)), doneJob('job_done_old')];
    const out = await runJobsScenario(seeded);
    assert.equal(out.status, 0, `jobs scenario exited ${String(out.status)}:\n${out.stdout}`);
    assert.ok(out.stdout.includes('CREATED job_'), `expected the new job to be created, got:\n${out.stdout}`);
    assert.ok(out.stdout.includes('COUNT 50'), `expected the list to stay at 50, got:\n${out.stdout}`);
    assert.ok(!out.stdout.includes('job_done_old'), `the finished job should have been trimmed, got:\n${out.stdout}`);
    for (let i = 0; i < MAX_JOBS - 1; i += 1) {
      assert.ok(out.stdout.includes(`job_seed_${String(i)}`), `queued job_seed_${String(i)} was evicted:\n${out.stdout}`);
    }
  });

  if (failures.length > 0) {
    console.error(`\ntest-r2p1-s22-server-entry: ${String(checks - failures.length)}/${String(checks)} checks passed`);
    for (const f of failures) console.error(`  FAIL: ${f}`);
    process.exit(1);
  }
  console.log(`test-r2p1-s22-server-entry: ${String(checks)}/${String(checks)} checks passed`);
}

await main();
