// Audit round 2, Pass 1 — slice 08 (browser worker): R2-P1-S08-H1,
// M1, L1–L8.
//
// Run: npx tsx server/agent/__tests__/test-r2p1-s08-browser-worker.ts
// Exit 0 on pass, non-zero on failure.
//
// No live worker needed: global fetch is stubbed. The H1 checks assert
// a file:// navigation is refused BEFORE any worker call (fetch call
// count stays 0), so they fail on un-fixed code and pass after.

import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYONE';
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_KEY;
process.env.BROWSER_WORKER_URL = 'http://127.0.0.1:1';
process.env.BROWSER_WORKER_KEY = 'fake-worker-key-for-tests-only';
process.env.SERVER_AUTH_TOKEN = 'test-server-token-r2p1-s08';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const readSrc = (rel: string): string => readFileSync(path.join(repoRoot, rel), 'utf-8');

// ---------------------------------------------------------------------------
// Fetch stub (worker endpoints; counts every call so H1 can prove
// "no worker call was made for a rejected URL").
// ---------------------------------------------------------------------------
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

let fetchCalls = 0;
let closeMode: 'ok' | 'transport' | 'gone' = 'ok';
let pollMode: 'ok' | 'gone404' = 'ok';
let pollCalls = 0;

globalThis.fetch = (input: unknown, init?: { body?: unknown; method?: string }): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method || 'GET').toUpperCase();
  fetchCalls += 1;
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  if (url.endsWith('/api/browse') && method === 'POST') {
    if (parsed.task === 'huge-body') return Promise.resolve(new Response('x'.repeat(76_000_000), { status: 200 }));
    return Promise.resolve(jsonResponse({ result: 'hello' }));
  }
  if (url.endsWith('/api/job') && method === 'POST') return Promise.resolve(jsonResponse({ jobId: 'job-1' }));
  const pollMatch = url.match(/\/api\/job\/([^/]+)$/);
  if (pollMatch && method === 'GET') {
    pollCalls += 1;
    if (pollMode === 'gone404') return Promise.resolve(jsonResponse({ ok: false, error: 'job not found' }, 404));
    return Promise.resolve(jsonResponse({ jobId: 'job-1', status: 'done', result: 'done' }));
  }
  const closeMatch = url.match(/\/api\/live\/([^/]+)\/close$/);
  if (closeMatch && method === 'POST') {
    if (closeMode === 'transport') return Promise.reject(new Error('connect ECONNREFUSED'));
    if (closeMode === 'gone') return Promise.resolve(jsonResponse({ ok: false, error: 'live session not found' }, 404));
    return Promise.resolve(jsonResponse({ ok: true }));
  }
  const actionMatch = url.match(/\/api\/live\/([^/]+)\/action$/);
  if (actionMatch && method === 'POST') {
    // L5: the worker omits the applied field — the site must fail,
    // not echo the request.
    if (parsed.action === 'viewport') return Promise.resolve(jsonResponse({ ok: true }));
    if (parsed.action === 'adblock') return Promise.resolve(jsonResponse({ ok: true }));
    if (parsed.action === 'goto') return Promise.resolve(jsonResponse({ ok: true, sessionId: 's1', url: parsed.url }));
    return Promise.resolve(jsonResponse({ ok: true, sessionId: 's1', url: 'https://a.example/page' }));
  }
  const permsMatch = url.match(/\/api\/live\/([^/]+)\/permissions$/);
  if (permsMatch && method === 'POST') return Promise.resolve(jsonResponse({ ok: true }));
  if (url.endsWith('/health')) return Promise.resolve(jsonResponse({ ok: true }));
  return Promise.resolve(jsonResponse({ ok: false, error: `unexpected fetch ${method} ${url}` }, 404));
};

const {
  validateLiveUrl,
  validateLiveAction,
  validateLiveInput,
  runBrowseJob,
  runBrowseTask,
  isPoolFullError,
  base64DecodedByteLength,
  MAX_LIVE_UPLOAD_BYTES,
  liveSetViewport,
  liveSetAdBlock,
  decideLivePermission,
  closeLiveSession,
  getLiveSessionOwner,
  setLiveSessionOwnerForTests,
  resetLiveSessionOwnersForTests,
  setLiveSessionOwnersFileForTests,
  getCookieStoreOwner,
  tryClaimCookieStoreOwner,
  restoreCookieStoreOwner,
  sealCookieStoreIfOccupied,
  resetCookieStoreOwnersForTests,
  setCookieStoreOwnersFileForTests,
} = await import('../browserWorker.ts');
const { isPrivateOrReservedIp } = await import('../ssrfFetch.ts');
const { executeNexusTool } = await import('../nexusTools.ts');
const { registerPairing, setPairingRegistryFileForTests } = await import('../pairingRegistry.ts');

setLiveSessionOwnersFileForTests(path.join(tmpdir(), `r2p1-s08-owners-${String(process.pid)}.json`));
setCookieStoreOwnersFileForTests(path.join(tmpdir(), `r2p1-s08-claims-${String(process.pid)}.json`));
setPairingRegistryFileForTests(path.join(tmpdir(), `r2p1-s08-pairings-${String(process.pid)}.json`));
registerPairing('pair-a');

// ---------------------------------------------------------------------------
// H1 — goto / live-start accept any URL scheme
// ---------------------------------------------------------------------------
await check('H1: validateLiveUrl rejects file://, javascript:, data: and bare hosts; allows http(s) and about:blank', () => {
  for (const bad of ['file:///etc/passwd', 'file:///proc/self/environ', 'javascript:alert(1)', 'data:text/html,<h1>x</h1>', 'ftp://example.com/x', 'example.com', '']) {
    const err = validateLiveUrl(bad);
    assert.ok(err && /http/.test(err), `validateLiveUrl(${JSON.stringify(bad)}) must reject, got: ${String(err)}`);
  }
  for (const good of ['https://example.com/', 'http://example.com/a?b=c', 'about:blank']) {
    assert.strictEqual(validateLiveUrl(good), null, `validateLiveUrl(${JSON.stringify(good)}) must allow`);
  }
});

await check('H1: validateLiveAction goto rejects file:// and accepts https://', () => {
  const bad = validateLiveAction('goto', { url: 'file:///proc/self/environ' });
  assert.ok('error' in bad && /http/.test(bad.error), `file:// goto must error, got: ${JSON.stringify(bad)}`);
  const good = validateLiveAction('goto', { url: 'https://example.com', injected: 'x' });
  assert.ok(!('error' in good), `https goto must validate, got: ${JSON.stringify(good)}`);
  assert.deepStrictEqual(good.payload, { url: 'https://example.com' });
});

await check('H1: browser_goto refuses file:// with NO worker call', async () => {
  fetchCalls = 0;
  const result = await executeNexusTool('browser_goto', { url: 'file:///etc/passwd' }, {
    liveSessions: [], liveSessionId: '', liveSessionUrl: '',
  });
  assert.ok(result.error && /http/.test(result.error), `browser_goto file:// must error, got: ${JSON.stringify(result)}`);
  assert.strictEqual(fetchCalls, 0, `a rejected file:// goto must make no worker call, made ${String(fetchCalls)}`);
});

await check('H1: startLiveSession file:// is refused before any worker call (route + worker source)', async () => {
  const { startLiveSession } = await import('../browserWorker.ts');
  fetchCalls = 0;
  await assert.rejects(() => startLiveSession('file:///etc/passwd', 'legacy'), /http/, 'a file:// start must throw');
  assert.strictEqual(fetchCalls, 0, `a rejected file:// start must make no worker call, made ${String(fetchCalls)}`);
  const serverSrc = readSrc('server.ts');
  const startFrom = serverSrc.indexOf("app.post('/api/browser/live/start'");
  const startTo = serverSrc.indexOf("app.post('/api/browser/live/action'", startFrom);
  const startHandler = serverSrc.slice(startFrom, startTo);
  assert.ok(/Live browser URLs must/.test(startHandler), 'the /start route must answer a bad URL with 400');
});

// ---------------------------------------------------------------------------
// M1 — runBrowseJob poll counts HTTP 4xx as transport errors
// ---------------------------------------------------------------------------
await check('M1: runBrowseJob fails fast on a 404 poll (job gone) instead of waiting out 5 polls', async () => {
  pollMode = 'gone404';
  pollCalls = 0;
  const started = Date.now();
  const result = await runBrowseJob({ url: 'https://a.example/page', type: 'read' });
  const elapsedMs = Date.now() - started;
  assert.strictEqual(result.status, 'error', `a gone job must error, got: ${JSON.stringify(result)}`);
  assert.ok(!/unreachable/i.test(result.error || ''), `a gone job must not report "unreachable", got: ${String(result.error)}`);
  assert.ok(/404|job not found/i.test(result.error || ''), `the real 404 must surface, got: ${String(result.error)}`);
  assert.strictEqual(pollCalls, 1, `a 4xx must fail on the first poll, polled ${String(pollCalls)} times`);
  assert.ok(elapsedMs < 15000, `a 4xx must fail fast, took ${String(elapsedMs)} ms`);
  pollMode = 'ok';
});

// ---------------------------------------------------------------------------
// L1 — upload route base64 size math (exactly-512000-byte file)
// ---------------------------------------------------------------------------
await check('L1: an exactly-at-cap file decodes to exactly 512000 bytes and the route uses the helper', () => {
  const base64 = Buffer.alloc(512000).toString('base64');
  assert.strictEqual(base64.length, 682668, `exactly-512000 bytes must encode to 682668 chars, got ${String(base64.length)}`);
  assert.strictEqual(base64DecodedByteLength(base64), 512000, 'the decoded length must be exactly the cap');
  assert.ok(base64DecodedByteLength(base64) <= MAX_LIVE_UPLOAD_BYTES, 'an exactly-at-cap file must pass');
  const serverSrc = readSrc('server.ts');
  const upFrom = serverSrc.indexOf("app.post('/api/browser/live/upload'");
  const upTo = serverSrc.indexOf("app.get('/api/browser/live/downloads'", upFrom);
  const uploadHandler = serverSrc.slice(upFrom, upTo);
  assert.ok(uploadHandler.includes('base64DecodedByteLength(base64)'), 'the upload route must use base64DecodedByteLength');
  assert.ok(!uploadHandler.includes('Math.floor((base64.length * 3) / 4)'), 'the upload route must not use the padding-ignorant formula');
});

// ---------------------------------------------------------------------------
// L2 — isPoolFullError over-match
// ---------------------------------------------------------------------------
await check('L2: isPoolFullError matches only the pool message', () => {
  const poolErr = new Error('Browser worker HTTP 429: 4 browsers already running') as Error & { status: number };
  poolErr.status = 429;
  assert.strictEqual(isPoolFullError(poolErr), true, 'the pool message must count as pool-full');
  const jobErr = new Error('Browser worker HTTP 429: job already running') as Error & { status: number };
  jobErr.status = 429;
  assert.strictEqual(isPoolFullError(jobErr), false, '"job already running" must NOT count as pool-full');
});

// ---------------------------------------------------------------------------
// L3 — workerFetch success body is capped
// ---------------------------------------------------------------------------
await check('L3: a worker success body over the JSON cap is rejected; a normal body still parses', async () => {
  assert.strictEqual(await runBrowseTask('hello'), 'hello', 'a normal-size body must still parse');
  await assert.rejects(() => runBrowseTask('huge-body'), /exceeds.*cap/i, 'an over-cap success body must be rejected');
  const workerSrc = readSrc('server/agent/browserWorker.ts');
  assert.ok(workerSrc.includes('readCappedBodyText(res,'), 'workerFetch must read the success body through the capped reader');
});

// ---------------------------------------------------------------------------
// L4 — validateLiveInput mouse coordinates
// ---------------------------------------------------------------------------
await check('L4: mouse events need coordinates; out-of-viewport points are refused', () => {
  const noPoint = validateLiveInput({ type: 'mouse', kind: 'click' });
  assert.ok('error' in noPoint && /mouse click requires x and y/.test(noPoint.error), `a coordinate-less mouse click must error, got: ${JSON.stringify(noPoint)}`);
  const noPointWheel = validateLiveInput({ type: 'mouse', kind: 'wheel', deltaY: -120 });
  assert.ok('error' in noPointWheel && /mouse wheel requires x and y/.test(noPointWheel.error), 'a coordinate-less mouse wheel must error');
  const negative = validateLiveInput({ type: 'click', x: -5000, y: 20 });
  assert.ok('error' in negative && /click requires x and y/.test(negative.error), 'a negative x must error');
  const far = validateLiveInput({ type: 'click', x: 10, y: 99999 });
  assert.ok('error' in far && /click requires x and y/.test(far.error), 'an off-viewport y must error');
  const edge = validateLiveInput({ type: 'click', x: 10000, y: 0 });
  assert.ok(!('error' in edge), 'the 0–10000 boundary must validate');
  const hoverBad = validateLiveAction('hover', { x: -1, y: 20 });
  assert.ok('error' in hoverBad && /hover requires/.test(hoverBad.error), 'an off-viewport hover must error');
});

// ---------------------------------------------------------------------------
// L5 — no echoing the requested value when the worker omits the field
// ---------------------------------------------------------------------------
await check('L5: liveSetViewport / liveSetAdBlock / decideLivePermission throw when the worker omits the applied field', async () => {
  await assert.rejects(() => liveSetViewport('s1', 360, 800), /did not return the applied viewport/, 'a viewport reply without width/height must throw');
  await assert.rejects(() => liveSetAdBlock('s1', true), /did not return the applied ad-block/, 'an ad-block reply without adblockEnabled must throw');
  await assert.rejects(() => decideLivePermission('s1', 'perm-1', true), /did not return the applied permission/, 'a permission reply without allowed must throw');
});

// ---------------------------------------------------------------------------
// L6 — closeLiveSession keeps the record on a transport failure
// ---------------------------------------------------------------------------
await check('L6: closeLiveSession keeps the owner record on a transport failure, drops it on success or session-gone', async () => {
  resetLiveSessionOwnersForTests();
  setLiveSessionOwnerForTests('s1', 'legacy');
  closeMode = 'transport';
  await assert.rejects(() => closeLiveSession('s1'), /ECONNREFUSED/, 'a transport failure must still throw');
  assert.strictEqual(getLiveSessionOwner('s1'), 'legacy', 'the record must survive a transport failure so the live session stays closable');
  closeMode = 'gone';
  await assert.rejects(() => closeLiveSession('s1'), /Browser worker HTTP 404/, 'a session-gone close must throw (worker body stripped from message, pass1 A07-M12)');
  assert.strictEqual(getLiveSessionOwner('s1'), undefined, 'the record must go when the session is proven gone');
  setLiveSessionOwnerForTests('s1', 'legacy');
  closeMode = 'ok';
  assert.strictEqual(await closeLiveSession('s1'), true, 'a successful close must return true');
  assert.strictEqual(getLiveSessionOwner('s1'), undefined, 'the record must go on a successful close');
  resetLiveSessionOwnersForTests();
});

// ---------------------------------------------------------------------------
// L7 — failed import after an unknown-seal reclaim restores the seal
// ---------------------------------------------------------------------------
await check('L7: restoreCookieStoreOwner puts the unknown seal back; routes use it on failed imports', async () => {
  resetCookieStoreOwnersForTests();
  await sealCookieStoreIfOccupied('google', async () => ({ stored: true }));
  assert.strictEqual(getCookieStoreOwner('google'), 'unknown', 'a store holding cookies with no claim must seal as unknown');
  assert.strictEqual(tryClaimCookieStoreOwner('google', 'pair-a'), true, 'an owner pairing must reclaim the sealed store');
  assert.strictEqual(getCookieStoreOwner('google'), 'pair-a', 'the reclaim must record the owner pairing');
  restoreCookieStoreOwner('google', 'unknown');
  assert.strictEqual(getCookieStoreOwner('google'), 'unknown', 'restoring ownerBefore must re-seal the store as unknown');
  restoreCookieStoreOwner('google', null);
  assert.strictEqual(getCookieStoreOwner('google'), null, 'restoring a null ownerBefore must release the claim');
  const serverSrc = readSrc('server.ts');
  assert.ok(serverSrc.includes("restoreCookieStoreOwner('google', ownerBefore)"), 'the Google import route must restore ownerBefore on failure');
  assert.ok(serverSrc.includes("restoreCookieStoreOwner('site', ownerBefore)"), 'the site import route must restore ownerBefore on failure');
  resetCookieStoreOwnersForTests();
});

// ---------------------------------------------------------------------------
// L8 — IPv4-mapped IPv6 forms
// ---------------------------------------------------------------------------
await check('L8: isPrivateOrReservedIp judges the embedded IPv4 in every mapped spelling', () => {
  assert.strictEqual(isPrivateOrReservedIp('::ffff:127.0.0.1'), true, 'dotted mapped loopback must be private');
  assert.strictEqual(isPrivateOrReservedIp('::ffff:7f00:1'), true, 'hex mapped loopback must be private');
  assert.strictEqual(isPrivateOrReservedIp('0:0:0:0:0:ffff:127.0.0.1'), true, 'expanded dotted mapped loopback must be private');
  assert.strictEqual(isPrivateOrReservedIp('0:0:0:0:0:ffff:7f00:1'), true, 'expanded hex mapped loopback must be private');
  assert.strictEqual(isPrivateOrReservedIp('::ffff:8.8.8.8'), false, 'mapped public IPv4 must be public');
  assert.strictEqual(isPrivateOrReservedIp('::ffff:808:808'), false, 'hex mapped public IPv4 must be public');
  assert.strictEqual(isPrivateOrReservedIp('0:0:0:0:0:ffff:8.8.8.8'), false, 'expanded mapped public IPv4 must be public');
  assert.strictEqual(isPrivateOrReservedIp('2001:4860:4860::8888'), false, 'a plain public IPv6 must stay public');
  assert.strictEqual(isPrivateOrReservedIp('::1'), true, '::1 must stay private');
});

// ---------------------------------------------------------------------------
if (failures.length > 0) {
  console.error(`\ntest-r2p1-s08-browser-worker: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`  FAIL: ${f}`);
  process.exit(1);
}
console.log(`test-r2p1-s08-browser-worker: all ${String(checks)} checks passed`);
