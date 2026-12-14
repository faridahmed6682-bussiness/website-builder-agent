// ERR batch (full-code audit, Phase 2): timeouts, shutdown, SSE,
// Antigravity, abort propagation, verifier honesty.
//
// Behavioural where the code is reachable without booting the server
// (ERR-L2 chatOnce abort, ERR-L5 verifyBuiltSite noScript brief,
// ERR-L6 listFactsPaged degraded flag, ERR-L3 DNS refusal); source
// assertions where the fix is a literal at a call site (server
// timeouts, exec timeouts, Octokit timeouts, shutdown order, SSE
// error event, restart 501, /api 404 ordering, exec throttle).
// Every source check names the exact literal the fix introduced, so
// a revert fails the test.
//
// Run: npx tsx server/agent/__tests__/test-err-fixes.ts (exit 0 = pass)
// No live services: all state lives in a temp cwd; fetch is stubbed
// where the code would hit the network.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.SERVER_AUTH_TOKEN = 'test-server-token-for-err-fixes';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';

const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-err-fixes-'));
await fs.promises.mkdir(path.join(tmpDir, 'data'), { recursive: true });
await fs.promises.mkdir(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const readRepo = (rel: string): Promise<string> => fs.promises.readFile(path.join(REPO_ROOT, rel), 'utf-8');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    console.log(`  FAIL: ${name}`);
  }
}

const serverSrc = await readRepo('server.ts');
const orchSrc = await readRepo('server/agent/apiOrchestrator.ts');
const routerSrc = await readRepo('server/router/index.ts');
const providersSrc = await readRepo('server/router/providers.ts');

// ---------------------------------------------------------------- ERR-H1
console.log('ERR-H1 — server request timeout:');
await check('requestTimeout is disabled (0) and headersTimeout is set', () => {
  assert.ok(serverSrc.includes('httpServer.requestTimeout = 0;'), 'a 10-minute turn must not be cut off by the 300 s Node default');
  assert.ok(serverSrc.includes('httpServer.headersTimeout = 65_000;'), 'headersTimeout must be set above the keep-alive window');
});

// ---------------------------------------------------------------- ERR-H2
console.log('ERR-H2 — exec timeouts in server.ts:');
await check('every execPromise/execFilePromise call carries a timeout', () => {
  // Skip the promisify definitions; every real call site must have a
  // timeout in its options object (within 2000 chars of the call —
  // the longest call, git push, is ~600 chars).
  const callRe = /exec(?:File)?Promise\(/g;
  const missing: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = callRe.exec(serverSrc)) !== null) {
    const at = m.index;
    const before = serverSrc.slice(Math.max(0, at - 80), at);
    if (/const exec(?:File)?Promise\s*=/.test(before)) continue; // the promisify definition
    const window = serverSrc.slice(at, at + 2000);
    if (!/timeout\s*:/.test(window)) missing.push(at);
  }
  assert.deepEqual(missing, [], `exec calls without a timeout at offsets: ${missing.join(', ')}`);
});
await check('bash 120 s, npm install 300 s, vite build 300 s, git push 120 s', () => {
  assert.ok(serverSrc.includes("timeout: 120_000 });") || serverSrc.includes('timeout: 120_000'), 'bash/audit timeout present');
  assert.ok(serverSrc.includes('timeout: 300_000'), 'install/build 300 s timeout present');
  assert.ok(serverSrc.includes('timeout: 180_000'), 'tsc 180 s timeout present');
  assert.ok(serverSrc.includes('timeout: 60_000'), 'git plumbing 60 s timeout present');
});

// ---------------------------------------------------------------- ERR-H3
console.log('ERR-H3 — planner timeouts:');
await check('main-loop + fallback Gemini clients carry a 120 s httpOptions timeout', () => {
  const hits = orchSrc.match(/timeout: 120_000/g) || [];
  assert.ok(hits.length >= 3, `expected >= 3 planner-client 120 s timeouts, found ${hits.length}`);
});
await check('dead OpenAI-loop planner fetch is gone (R2-P2-S03-L4)', () => {
  // The 60 s-bounded raw planner fetch lived in the dead llmInvoker;
  // the real OmO planner runs through chatOnce with its own timeout +
  // overall cap (geminiService), so no unbounded planner fetch remains.
  assert.ok(!orchSrc.includes('signal: AbortSignal.timeout(60_000),'), 'the dead planner fetch must stay deleted');
});

// ---------------------------------------------------------------- ERR-H4
console.log('ERR-H4 — GitHub timeouts:');
await check('OAuth exchange + revoke fetches carry AbortSignal.timeout(30_000)', async () => {
  const gh = await readRepo('server/agent/githubAuth.ts');
  assert.equal((gh.match(/AbortSignal\.timeout\(30_000\)/g) || []).length, 2, 'both OAuth fetches must be bounded');
});
await check('every Octokit construction carries request.timeout 30_000', async () => {
  for (const rel of ['server.ts', 'server/agent/githubAuth.ts', 'server/agent/githubPush.ts', 'server/agent/nexusTools.ts']) {
    const src = await readRepo(rel);
    const constructions = (src.match(/new Octokit\(/g) || []).length;
    const bounded = (src.match(/new Octokit\([^)]*request: \{ timeout: 30_000 \}/g) || []).length;
    // The conditional construction spans a line break; count it via a looser match.
    const loose = (src.match(/request: \{ timeout: 30_000 \}/g) || []).length;
    assert.ok(constructions > 0, `${rel}: expected Octokit constructions`);
    assert.ok(loose >= constructions, `${rel}: ${constructions} Octokit constructions but only ${loose} request timeouts`);
    assert.ok(bounded + (loose - bounded) >= constructions, `${rel}: every Octokit must be bounded`);
  }
});

// ------------------------------------------------------- ERR-M1 / M5 / M6 / M7
console.log('ERR-M1 / ERR-M5 / ERR-M6 / ERR-M7:');
await check('ERR-M1: the forced-exit timer is armed before the cleanup awaits', () => {
  const i = serverSrc.indexOf('const gracefulShutdown');
  assert.ok(i >= 0, 'gracefulShutdown must exist');
  const body = serverSrc.slice(i, i + 9000); // Pass3 phased flush list lengthened the body
  const timerAt = body.indexOf('Forced exit after 10 s grace');
  const voiceAt = body.indexOf('closeAllVoiceLiveSessions');
  const storeAt = body.indexOf('flushStoreSave');
  assert.ok(timerAt >= 0 && voiceAt >= 0 && storeAt >= 0, 'shutdown pieces must exist');
  assert.ok(timerAt < voiceAt && timerAt < storeAt, 'the forced-exit timer must be armed FIRST (a hung cleanup used to block shutdown forever)');
  assert.ok(body.includes('flushPersistedUsage'), 'MEM-L6: the usage ledger must flush in gracefulShutdown too');
});
await check('ERR-M5: unhandledRejection / uncaughtException log then exit(1)', () => {
  const i = serverSrc.indexOf("process.on('unhandledRejection'");
  assert.ok(i >= 0, 'unhandledRejection handler must exist');
  const body = serverSrc.slice(i, i + 1200);
  assert.ok(body.includes('process.exit(1)'), 'the process must exit after logging a fatal process error');
  assert.ok(body.includes('scrubKeyMaterial') || body.includes('scrubbedErrorText'), 'the fatal error must be scrubbed before logging');
});
await check('ERR-M6: /api 404 JSON handler sits before the SPA catch-all, no /api routes after it', () => {
  const handlerAt = serverSrc.indexOf("app.use('/api', (_req, res) => {");
  assert.ok(handlerAt >= 0, 'the /api 404 handler must exist');
  assert.ok(serverSrc.slice(handlerAt, handlerAt + 300).includes("res.status(404).json({ error: 'API route not found.' })"), 'unknown /api paths must get a JSON 404');
  const spaAt = serverSrc.indexOf("app.get('*'");
  assert.ok(spaAt > handlerAt, 'the SPA catch-all must come after the /api 404 handler');
  const after = serverSrc.slice(handlerAt);
  assert.ok(!/app\.(get|post|put|patch|delete|use)\(\s*['"]\/api\//.test(after), 'no /api route may be registered after the 404 handler');
});
await check('ERR-M7: restart-server answers an honest 501, never a fake success', () => {
  const i = serverSrc.indexOf("app.post('/api/tools/restart-server'");
  assert.ok(i >= 0, 'restart-server route must exist');
  const body = serverSrc.slice(i, i + 1200);
  assert.ok(body.includes('status(501)'), 'restart must be a 501 (a redeploy is required)');
  assert.ok(!body.includes('Development server refreshed and ready'), 'the fake success message must be gone');
});

// ---------------------------------------------------------------- ERR-M3
console.log('ERR-M3 — router SSE metering:');
await check('upstream read failure enqueues an SSE error event instead of a silent close', () => {
  assert.ok(routerSrc.includes("controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ error:"), 'the stream must emit an SSE error event on upstream failure');
});
await check('the relay loop races each read against a 60 s stall timer', () => {
  assert.ok(routerSrc.includes('readWithStallTimeout'), 'the relay loop must bound stalled reads');
  assert.ok(routerSrc.includes('Upstream stream stalled (no data for 60 s)'), 'a stalled upstream must end the stream with an error event');
});

// ---------------------------------------------------------------- ERR-M4
console.log('ERR-M4 — Antigravity timeouts:');
await check('poll get, snapshot download, tar and factory are all bounded', async () => {
  const src = await readRepo('server/agent/antigravity.ts');
  assert.ok(src.includes('POLL_GET_TIMEOUT_MS = 30000'), 'poll GET timeout constant must exist');
  assert.ok(src.includes('get(interactionId, undefined, { timeout: Math.max(1, Math.min(POLL_GET_TIMEOUT_MS,'), 'the poll GET must pass its timeout in the options arg');
  // R2-P3-S20: the download timeout is also capped by the run's
  // remaining budget and combined with the caller signal.
  assert.ok(src.includes('Math.max(1, Math.min(SNAPSHOT_DOWNLOAD_TIMEOUT_MS, remainingMs()))'), 'the snapshot download must carry an abort signal capped by the remaining budget');
  assert.ok(src.includes('AbortSignal.any([downloadTimeout, opts.signal])'), 'the snapshot download must honour the caller abort signal');
  assert.ok(src.includes('MAX_SNAPSHOT_BYTES = 40 * 1024 * 1024'), 'the snapshot must have a byte cap');
  assert.ok(src.includes('tarBytes.byteLength > MAX_SNAPSHOT_BYTES'), 'the cap must be enforced before writing');
  assert.ok(src.includes('timeout: Math.max(1, Math.min(TAR_TIMEOUT_MS, remainingMs()))'), 'tar extraction must be bounded by TAR_TIMEOUT_MS and the remaining budget');
  assert.ok(src.includes('httpOptions: { apiVersion: "v1beta", timeout: 60000 }'), 'the factory client must carry a default request timeout');
});

// ---------------------------------------------------------------- ERR-L1
console.log('ERR-L1 — file-read size cap:');
await check('file-read / file-edit stat first and refuse over 1 MB', () => {
  assert.ok(serverSrc.includes('TOOL_FILE_READ_MAX_BYTES = 1 * 1024 * 1024'), 'the 1 MB cap constant must exist');
  assert.ok(serverSrc.includes('st.size > TOOL_FILE_READ_MAX_BYTES'), 'reads must stat first and refuse oversize files');
  assert.ok(serverSrc.includes('status(413)'), 'oversize reads must answer 413');
});
await check('find / grep exec calls carry a 30 s timeout', () => {
  assert.ok(serverSrc.includes('timeout: 30_000'), 'find/grep must be bounded');
});

// ---------------------------------------------------------------- ERR-L2
console.log('ERR-L2 — abort-signal propagation (behavioural):');
await check('RouterChatRequest carries a signal into callProvider (source)', () => {
  assert.ok(providersSrc.includes('signal?: AbortSignal;'), 'RouterChatRequest must carry the caller abort signal');
  assert.ok(providersSrc.includes('AbortSignal.any([req.signal, AbortSignal.timeout(timeoutMs)])'), 'callProvider must combine the caller signal with the per-call timeout');
  assert.ok(routerSrc.includes('if (req.signal?.aborted)'), 'a caller abort must stop the router failover loop at once');
});
await check('chatOnce with an already-aborted signal rejects fast and fetches nothing', async () => {
  process.env.GEMINI_API_KEYS = 'fake-gemini-key-for-err-l2';
  const { chatOnce } = await import('../llmClient.ts');
  const seenSignals: Array<AbortSignal | undefined> = [];
  const realFetch = globalThis.fetch;
  (globalThis as { fetch: typeof fetch }).fetch = (async (_url: unknown, init?: { signal?: AbortSignal }) => {
    seenSignals.push(init?.signal);
    if (init?.signal?.aborted) {
      const err = new Error('This operation was aborted');
      err.name = 'AbortError';
      throw err;
    }
    return new Promise<never>(() => {});
  }) as typeof fetch;
  try {
    const started = Date.now();
    let thrown: unknown = null;
    try {
      await chatOnce({ internal: true, user: 'hi', chain: ['gemini-3.8-flash'], timeoutMs: 5000, signal: AbortSignal.abort() });
    } catch (err) {
      thrown = err;
    }
    const elapsed = Date.now() - started;
    assert.ok(thrown, 'chatOnce must reject on an aborted signal');
    assert.ok(elapsed < 3000, `an aborted chatOnce must fail fast, took ${elapsed}ms`);
    // R2-P2-S03-L3: a pre-aborted call counts no phantom attempt —
    // no provider fetch may run at all (the old behaviour fetched
    // with an already-aborted signal and counted the attempt).
    assert.strictEqual(seenSignals.length, 0, 'no provider fetch may run for a pre-aborted call');
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = realFetch;
    process.env.GEMINI_API_KEYS = '';
  }
});
await check('chatOnce timeout aborts the in-flight router call (5 s)', async () => {
  process.env.GEMINI_API_KEYS = 'fake-gemini-key-for-err-l2';
  const { chatOnce } = await import('../llmClient.ts');
  let aborted = false;
  const realFetch = globalThis.fetch;
  // A faithful hanging fetch: it rejects with AbortError when its
  // signal aborts (like a real fetch), and never resolves otherwise.
  const abortErr = (): Error => {
    const err = new Error('This operation was aborted');
    err.name = 'AbortError';
    return err;
  };
  (globalThis as { fetch: typeof fetch }).fetch = ((_url: unknown, init?: { signal?: AbortSignal }) =>
    new Promise<never>((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) return; // hang forever, no signal to abort with
      if (signal.aborted) {
        aborted = true;
        reject(abortErr());
        return;
      }
      signal.addEventListener('abort', () => {
        aborted = true;
        reject(abortErr());
      }, { once: true });
    })) as typeof fetch;
  try {
    const started = Date.now();
    let thrown: unknown = null;
    try {
      await chatOnce({ internal: true, user: 'hi', chain: ['gemini-3.8-flash'], timeoutMs: 5000 });
    } catch (err) {
      thrown = err;
    }
    const elapsed = Date.now() - started;
    assert.ok(thrown, 'chatOnce must reject on timeout');
    assert.ok(elapsed >= 4500 && elapsed < 9000, `timeout must fire at ~5 s, took ${elapsed}ms`);
    assert.ok(aborted, 'the in-flight fetch signal must have been aborted by the timeout (pre-fix it kept running)');
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = realFetch;
    process.env.GEMINI_API_KEYS = '';
  }
});

// R2-P1-S03-L3: an embedded-router timeout must be distinguishable by
// name from a real caller abort (user Stop). The stub fetch below is
// faithful — it rejects with the signal's reason, like a real fetch —
// so the error surfacing from chatOnce carries the abort reason.
await check('R2-P1-S03-L3: embedded router timeout is a plain Error, not AbortError', async () => {
  process.env.GEMINI_API_KEYS = 'fake-gemini-key-for-err-l2';
  const { chatOnce } = await import('../llmClient.ts');
  const realFetch = globalThis.fetch;
  (globalThis as { fetch: typeof fetch }).fetch = ((_url: unknown, init?: { signal?: AbortSignal }) =>
    new Promise<never>((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) return; // hang forever, no signal to abort with
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      signal.addEventListener('abort', () => {
        reject(signal.reason);
      }, { once: true });
    })) as typeof fetch;
  try {
    let thrown: unknown = null;
    try {
      await chatOnce({ internal: true, user: 'hi', chain: ['gemini-3.8-flash'], timeoutMs: 5000 });
    } catch (err) {
      thrown = err;
    }
    assert.ok(thrown instanceof Error, 'chatOnce must reject on timeout');
    assert.notStrictEqual(thrown.name, 'AbortError', `a router timeout must not be named AbortError, got name=${thrown.name} message=${thrown.message}`);
    assert.match(thrown.message, /timed out/i, 'the timeout error must still say it timed out');
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = realFetch;
    process.env.GEMINI_API_KEYS = '';
  }
});

await check('R2-P1-S03-L3 (negative control): a real caller abort still surfaces as AbortError', async () => {
  process.env.GEMINI_API_KEYS = 'fake-gemini-key-for-err-l2';
  const { chatOnce } = await import('../llmClient.ts');
  const realFetch = globalThis.fetch;
  (globalThis as { fetch: typeof fetch }).fetch = ((_url: unknown, init?: { signal?: AbortSignal }) =>
    new Promise<never>((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) return;
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      signal.addEventListener('abort', () => {
        reject(signal.reason);
      }, { once: true });
    })) as typeof fetch;
  try {
    let thrown: unknown = null;
    try {
      await chatOnce({ internal: true, user: 'hi', chain: ['gemini-3.8-flash'], timeoutMs: 5000, signal: AbortSignal.abort() });
    } catch (err) {
      thrown = err;
    }
    assert.ok(thrown instanceof Error, 'chatOnce must reject on an aborted signal');
    assert.strictEqual(thrown.name, 'AbortError', `a user Stop must still surface as AbortError, got name=${thrown.name} message=${thrown.message}`);
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = realFetch;
    process.env.GEMINI_API_KEYS = '';
  }
});

// ---------------------------------------------------------------- ERR-L3
console.log('ERR-L3 — SSRF DNS timeout:');
await check('the DNS lookup races against a 5 s timeout (source)', async () => {
  const src = await readRepo('server/agent/ssrfFetch.ts');
  assert.ok(src.includes('Promise.race([') && src.includes('DNS lookup timed out'), 'the lookup must race a short timeout');
});
await check('a host resolving to a private address refuses fast (DNS path)', async () => {
  // NOTE: the sandbox resolver wildcards .invalid to a CGNAT address, so
  // an NXDOMAIN-style check cannot run here — localhost exercises the
  // same lookup path (it resolves to 127.0.0.1) and must refuse fast.
  const { fetchUrlRefusal } = await import('../ssrfFetch.ts');
  const started = Date.now();
  const refusal = await fetchUrlRefusal('https://localhost:3000/');
  assert.ok(typeof refusal === 'string' && refusal.includes('private'), `localhost must refuse as private, got: ${String(refusal)}`);
  assert.ok(Date.now() - started < 5000, 'the refusal must come back inside the DNS timeout');
});
await check('a private IP still refuses', async () => {
  const { fetchUrlRefusal } = await import('../ssrfFetch.ts');
  assert.ok(await fetchUrlRefusal('http://127.0.0.1:3000/'), 'loopback must refuse');
});

// ---------------------------------------------------------------- ERR-L5
console.log('ERR-L5 — noScript is unverified, not passing (behavioural):');
await check('verifyBuiltSite names an unverified build/test in the success brief', async () => {
  const { verifyBuiltSite } = await import('../apiOrchestrator.ts');
  const sessionId = 'session_err_l5';
  const dir = path.join(tmpDir, 'projects', sessionId);
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'plain' }), 'utf-8');
  // Same SEO-complete shape as test-run-build-tests.ts GOOD_HTML — the
  // verify gates fail a page without description/og:title/lang.
  const GOOD_HTML = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Test page</title><meta name="description" content="A test page."><meta property="og:title" content="Test page"></head><body style="color:#0f172a;background-color:#ffffff"><h1>Test page</h1><p>Real page with real visible text for testing.</p></body></html>';
  await fs.promises.writeFile(path.join(dir, 'index.html'), GOOD_HTML, 'utf-8');
  const realFetch = globalThis.fetch;
  (globalThis as { fetch: typeof fetch }).fetch = ((url: string | URL): Promise<Response> => {
    const u = new URL(String(url));
    const rel = u.pathname.replace(new RegExp(`^/projects/${sessionId}/`), '');
    const file = path.join(dir, rel);
    if (rel !== u.pathname && fs.existsSync(file) && fs.statSync(file).isFile()) {
      return Promise.resolve(new Response(fs.readFileSync(file), { status: 200, headers: { 'content-type': 'text/html' } }));
    }
    return Promise.resolve(new Response('Not found', { status: 404 }));
  }) as typeof fetch;
  try {
    const r = await verifyBuiltSite(`/projects/${sessionId}/index.html`, () => {}, { sessionId });
    assert.equal(r.ok, true, `the preview itself verifies: ${r.brief}`);
    assert.ok(r.brief.includes('NOT verified'), `the brief must say the build/test was NOT verified, got: ${r.brief}`);
    assert.ok(String(r.buildTestSkipped).includes('run_build'), `buildTestSkipped must name run_build: ${String(r.buildTestSkipped)}`);
    assert.ok(String(r.buildTestSkipped).includes('run_tests'), `buildTestSkipped must name run_tests: ${String(r.buildTestSkipped)}`);
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = realFetch;
  }
});

// ---------------------------------------------------------------- ERR-L6
console.log('ERR-L6 — listFactsPaged degraded flag:');
await check('unconfigured cloud is not degraded (empty, degraded:false)', async () => {
  delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  delete process.env.AGENT_FIRESTORE_UID;
  const dm = await import('../durableMemory.ts');
  const r = await dm.listFactsPaged('legacy');
  assert.deepEqual(r, { facts: [], total: 0, degraded: false }, 'no cloud configured is an empty list, not a failure');
});
await check('a Firestore failure is flagged degraded:true (source)', async () => {
  const src = await readRepo('server/agent/durableMemory.ts');
  assert.ok(src.includes('degraded: true'), 'the catch must flag the failure as degraded');
  assert.ok(src.includes('degraded: boolean'), 'the return type must carry the flag');
});

// ---------------------------------------------------------------- ERR-L7
console.log('ERR-L7 — exec-route throttle:');
await check('heavy exec routes carry the per-pairing exec throttle guard', () => {
  for (const route of ['/api/tools/bash', '/api/tools/install-package', '/api/tools/compile-project', '/api/tools/lint-project', '/api/tools/scan-vulnerabilities', '/api/tools/claw-doctor', '/api/tools/claw-acp', '/api/tools/claw-prompt', '/api/tools/omo-coordinate', '/api/tools/omx-protocol', '/api/tools/lazycodex', '/api/tools/verify-build']) {
    assert.ok(serverSrc.includes(`'${route}', execThrottleGuard`), `${route} must carry the exec throttle guard`);
  }
  assert.ok(serverSrc.includes('EXEC_THROTTLE_MAX = 10'), 'the exec throttle must be 10/min per pairing');
});

// ---------------------------------------------------------------- summary
console.log(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
if (failures.length > 0) {
  console.log('FAILURES:');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
