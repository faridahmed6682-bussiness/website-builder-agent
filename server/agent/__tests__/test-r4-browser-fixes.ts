// Round 4 browser fixes — M-1 (stale pending mirror replayed after a
// newer successful write to the same store), L-1 (GET status routes
// never report a pending mirror), L-2 (failover-session flush ran
// after the session was already created on the secondary), L-3
// (stale test-browser-navigation-ui literal — fixed in that file).
//
// Run: npx tsx server/agent/__tests__/test-r4-browser-fixes.ts
// Exit 0 on pass, non-zero on failure.
//
// No live worker needed: global fetch is stubbed for the worker's
// /health, /api/live/google-cookies, /api/live/site-cookies and
// /api/live/start. The secondary worker is switchable between
// ok/refuse so a failed mirror can be recorded and then a newer
// write can land while the secondary is back.
//
// Cases:
//   M-1 — pending DELETE google + later successful POST google: the
//     secondary's last call for the store is the fresh POST, no
//     DELETE replays after it, and nothing stays pending. Pending
//     POST v1 + later successful POST v2: the secondary's last call
//     is POST v2, v1 never replays after it. A pending mirror for
//     ANOTHER store is still flushed by the successful write.
//   L-1 — getGoogleCookiesStatus / getSiteCookiesStatus report
//     secondaryMirrorFailed while a mirror is pending for that
//     store (and not for the other store, and not once it lands).
//     Static: both GET routes forward the flag + warning, and the
//     cookie-import panel's refreshStatus shows the warning.
//   L-2 — a failover session flushes the pending mirror BEFORE the
//     secondary /api/live/start (call order asserted); a
//     primary-created session does not flush (it never waits on a
//     possibly-down secondary) and leaves the mirror pending for
//     the next secondary contact. Static: the flush is awaited in
//     startLiveSession and no post-create fire-and-forget flush
//     remains.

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

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// Fake keys (obviously not real) — env is read at call time by the
// worker helpers, so set it before the imports below.
process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYONE';
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;
delete process.env.GEMINI_API_KEY;
process.env.FREE_LLM_API_ROUTING = 'off';
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;
const PRIMARY = 'http://primary.example';
const SECONDARY = 'http://secondary.example';
process.env.BROWSER_WORKER_URL = PRIMARY;
process.env.BROWSER_WORKER_URL2 = SECONDARY;
process.env.BROWSER_WORKER_KEY = 'fake-worker-key-for-tests-only';

const {
  setLiveSessionOwnersFileForTests,
  resetLiveSessionOwnersForTests,
  importGoogleCookies,
  importSiteCookies,
  clearGoogleCookies,
  clearSiteCookies,
  getGoogleCookiesStatus,
  getSiteCookiesStatus,
  getPendingCookieStoreMirrorsForTests,
  resetPendingCookieStoreMirrorsForTests,
  hasPendingCookieStoreMirror,
  retryPendingCookieStoreMirrors,
  startLiveSession,
} = await import('../browserWorker.ts');

setLiveSessionOwnersFileForTests(path.join(tmpdir(), `r4-fixes-live-owners-${String(process.pid)}.json`));

const HERE = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(HERE, '..', '..', '..');
const serverSrc = readFileSync(path.join(repoRoot, 'server.ts'), 'utf8');
const workerSrc = readFileSync(path.join(repoRoot, 'server', 'agent', 'browserWorker.ts'), 'utf8');
const cookieImportSrc = readFileSync(path.join(repoRoot, 'src', 'components', 'GoogleCookieImport.tsx'), 'utf8');

// ---------------------------------------------------------------------------
// Fetch stub (worker, primary + secondary, secondary switchable)
// ---------------------------------------------------------------------------
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

let secondaryMode: 'ok' | 'refuse' = 'ok';
let primaryStartMode: 'ok' | 'refuse' = 'ok';
// Calls record the request body too, so a stale POST v1 can be told
// apart from the fresh POST v2 for the same store.
const calls: string[] = [];

globalThis.fetch = (input: unknown, init?: { body?: unknown; method?: string }): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method || 'GET').toUpperCase();
  const base = url.startsWith(SECONDARY) ? SECONDARY : PRIMARY;
  const pathOnly = url.slice(base.length);
  const body = typeof init?.body === 'string' ? ` ${init.body}` : '';
  calls.push(`${method} ${base}${pathOnly}${body}`);
  if (url.includes('/health')) return Promise.resolve(jsonResponse({ ok: true }));
  if (pathOnly === '/api/live/start' && method === 'POST') {
    if (base === PRIMARY && primaryStartMode === 'refuse') {
      return Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:1'));
    }
    return Promise.resolve(jsonResponse({ sessionId: 'new-sec-1', url: 'https://example.com' }));
  }
  const storeMatch = pathOnly.match(/^\/api\/live\/(google-cookies|site-cookies)$/);
  if (storeMatch) {
    if (base === SECONDARY && secondaryMode === 'refuse') {
      return Promise.reject(new Error('connect ECONNREFUSED secondary'));
    }
    if (method === 'DELETE') return Promise.resolve(jsonResponse({ stored: false, domains: [], count: 0 }));
    return Promise.resolve(jsonResponse({ stored: true, domains: ['.example.com'], count: 2 }));
  }
  return Promise.resolve(jsonResponse({ ok: false, error: `unexpected fetch ${method} ${url}` }, 404));
};

const V1 = 'google.com\tTRUE\t/\tTRUE\t0\tSID\tv1-secret';
const V2 = 'google.com\tTRUE\t/\tTRUE\t0\tSID\tv2-secret';

// ---------------------------------------------------------------------------
// R4 M-1 — a successful write supersedes every pending mirror for
// the SAME store (the R3 claim was false for the success path)
// ---------------------------------------------------------------------------
await check('M-1: pending DELETE + later successful import — the fresh POST is the secondary\'s last call, no DELETE replays after it', async () => {
  resetPendingCookieStoreMirrorsForTests();
  secondaryMode = 'refuse';
  try {
    const cleared = await clearGoogleCookies();
    assert.deepStrictEqual(cleared, { cleared: true, secondaryMirrorFailed: true }, 'the clear must record the failed mirror');
  } finally {
    secondaryMode = 'ok';
  }
  assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [{ store: 'google', method: 'DELETE' }], 'precondition: the google DELETE mirror must be pending');
  calls.length = 0;
  const status = await importGoogleCookies(V2);
  assert.strictEqual(status.stored, true, 'the import must succeed on the primary');
  assert.strictEqual(status.secondaryMirrorFailed, undefined, 'the import must report a clean mirror — no stale replay may undo it');
  // The successful write's flush is fire-and-forget; let it land.
  await sleep(200);
  assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [], 'the stale pending DELETE must be dropped, not replayed');
  const secondaryGoogle = calls.filter((c) => c.includes(`${SECONDARY}/api/live/google-cookies`));
  assert.deepStrictEqual(
    secondaryGoogle,
    [`POST ${SECONDARY}/api/live/google-cookies ${JSON.stringify({ cookiesText: V2 })}`],
    `the secondary must see ONLY the fresh POST after the import, got: ${JSON.stringify(secondaryGoogle)}`,
  );
});

await check('M-1: pending POST v1 + later successful POST v2 — stale v1 never overwrites fresh v2 on the secondary', async () => {
  resetPendingCookieStoreMirrorsForTests();
  secondaryMode = 'refuse';
  try {
    const status = await importGoogleCookies(V1);
    assert.strictEqual(status.secondaryMirrorFailed, true, 'the v1 import must record the failed mirror');
  } finally {
    secondaryMode = 'ok';
  }
  assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [{ store: 'google', method: 'POST' }], 'precondition: the google POST v1 mirror must be pending');
  calls.length = 0;
  await importGoogleCookies(V2);
  await sleep(200);
  assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [], 'the stale pending POST v1 must be dropped, not replayed');
  const secondaryGoogle = calls.filter((c) => c.includes(`${SECONDARY}/api/live/google-cookies`));
  assert.deepStrictEqual(
    secondaryGoogle,
    [`POST ${SECONDARY}/api/live/google-cookies ${JSON.stringify({ cookiesText: V2 })}`],
    `the secondary must see ONLY the fresh POST v2, got: ${JSON.stringify(secondaryGoogle)}`,
  );
});

await check('M-1: a successful write still flushes a pending mirror for ANOTHER store', async () => {
  resetPendingCookieStoreMirrorsForTests();
  secondaryMode = 'refuse';
  try {
    await importGoogleCookies(V1);
  } finally {
    secondaryMode = 'ok';
  }
  assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [{ store: 'google', method: 'POST' }], 'precondition: the google POST mirror must be pending');
  calls.length = 0;
  // A site import is a different store — its success must NOT drop
  // the google mirror; the flush must replay it.
  await importSiteCookies('example.com\tTRUE\t/\tTRUE\t0\tSID\tsecret');
  await sleep(200);
  assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [], 'the other-store pending mirror must be flushed by the successful write');
  assert.ok(
    calls.some((c) => c === `POST ${SECONDARY}/api/live/google-cookies ${JSON.stringify({ cookiesText: V1 })}`),
    `the flush must re-POST the pending google import, got: ${JSON.stringify(calls)}`,
  );
});

// ---------------------------------------------------------------------------
// R4 L-1 — GET status reads report a pending mirror
// ---------------------------------------------------------------------------
await check('L-1: a pending mirror is reported by the status read for that store only, and clears once it lands', async () => {
  resetPendingCookieStoreMirrorsForTests();
  secondaryMode = 'refuse';
  try {
    await clearGoogleCookies();
  } finally {
    secondaryMode = 'ok';
  }
  assert.strictEqual(hasPendingCookieStoreMirror('google'), true, 'the google mirror must be pending');
  assert.strictEqual(hasPendingCookieStoreMirror('site'), false, 'no site mirror is pending');
  const googleStatus = await getGoogleCookiesStatus();
  assert.strictEqual(googleStatus.secondaryMirrorFailed, true, 'the google status read must report the pending mirror');
  const siteStatus = await getSiteCookiesStatus();
  assert.strictEqual(siteStatus.secondaryMirrorFailed, undefined, 'the site status read must NOT report another store\'s pending mirror');
  assert.deepStrictEqual(await retryPendingCookieStoreMirrors(), { retried: 1, succeeded: 1, failed: 0 }, 'the retry must land the pending mirror');
  assert.strictEqual((await getGoogleCookiesStatus()).secondaryMirrorFailed, undefined, 'once the mirror lands the status read must go clean again');
  resetPendingCookieStoreMirrorsForTests();
});

await check('L-1 static: both GET routes forward secondaryMirrorFailed + warning, and the panel refreshStatus shows the warning', () => {
  const googleGet = serverSrc.slice(
    serverSrc.indexOf("app.get('/api/browser/live/google-cookies'"),
    serverSrc.indexOf("app.post('/api/browser/live/google-cookies'"),
  );
  assert.ok(googleGet.includes('status.secondaryMirrorFailed'), 'the Google GET must forward the pending-mirror flag');
  assert.ok(googleGet.includes('warning:'), 'the Google GET must carry a warning while a mirror is pending');
  const siteGet = serverSrc.slice(
    serverSrc.indexOf("app.get('/api/browser/live/site-cookies'"),
    serverSrc.indexOf("app.post('/api/browser/live/site-cookies'"),
  );
  assert.ok(siteGet.includes('status.secondaryMirrorFailed'), 'the site GET must forward the pending-mirror flag');
  assert.ok(siteGet.includes('warning:'), 'the site GET must carry a warning while a mirror is pending');
  const refresh = cookieImportSrc.slice(cookieImportSrc.indexOf('const refreshStatus'), cookieImportSrc.indexOf('useEffect', cookieImportSrc.indexOf('const refreshStatus')));
  assert.ok(refresh.includes('s.secondaryMirrorFailed'), 'refreshStatus must read the flag from the GET response');
  // R5 L-1: the warning text lives in the shared MIRROR_WARNING_TEXT
  // constant (so refreshStatus can also clear exactly that banner on
  // a clean refresh) — either the literal or the constant reference
  // in refreshStatus proves the warning is shown.
  assert.ok(
    refresh.includes('ব্যাকআপ worker-এ পৌঁছায়নি') || refresh.includes('MIRROR_WARNING_TEXT'),
    'refreshStatus must show the Bengali backup-worker warning while a mirror is pending',
  );
  assert.ok(
    cookieImportSrc.includes("const MIRROR_WARNING_TEXT = 'ব্যাকআপ worker-এ পৌঁছায়নি"),
    'MIRROR_WARNING_TEXT must hold the Bengali backup-worker warning',
  );
});

// ---------------------------------------------------------------------------
// R4 L-2 — the failover flush runs BEFORE the secondary session
// is created, not after
// ---------------------------------------------------------------------------
await check('L-2: a failover session flushes the pending mirror BEFORE the secondary /api/live/start', async () => {
  resetLiveSessionOwnersForTests();
  resetPendingCookieStoreMirrorsForTests();
  secondaryMode = 'refuse';
  try {
    await clearSiteCookies();
  } finally {
    secondaryMode = 'ok';
  }
  assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [{ store: 'site', method: 'DELETE' }], 'precondition: the site DELETE mirror must be pending');
  primaryStartMode = 'refuse';
  calls.length = 0;
  try {
    const session = await startLiveSession('https://example.com', 'legacy');
    assert.strictEqual(session.id, 'new-sec-1', 'the session must be created on the answering worker');
    assert.strictEqual(session.createdOnSecondary, true, 'the session must be flagged as secondary-created');
  } finally {
    primaryStartMode = 'ok';
  }
  assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [], 'the failover must flush the pending mirror');
  const deleteAt = calls.findIndex((c) => c === `DELETE ${SECONDARY}/api/live/site-cookies`);
  const startAt = calls.findIndex((c) => c.startsWith(`POST ${SECONDARY}/api/live/start {`)); // payload carries idempotencyKey (pass1 A07-M5)
  assert.ok(deleteAt >= 0, `the flush must DELETE the secondary site store, got: ${JSON.stringify(calls)}`);
  assert.ok(startAt >= 0, `the session must be created on the secondary, got: ${JSON.stringify(calls)}`);
  assert.ok(deleteAt < startAt, `the mirror flush (call ${String(deleteAt)}) must land BEFORE the secondary session create (call ${String(startAt)}), got: ${JSON.stringify(calls)}`);
  resetLiveSessionOwnersForTests();
});

await check('L-2: a primary-created session does not wait on the secondary — the pending mirror stays for the next secondary contact', async () => {
  resetLiveSessionOwnersForTests();
  resetPendingCookieStoreMirrorsForTests();
  secondaryMode = 'refuse';
  try {
    await clearGoogleCookies();
  } finally {
    secondaryMode = 'ok';
  }
  assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [{ store: 'google', method: 'DELETE' }], 'precondition: the google DELETE mirror must be pending');
  calls.length = 0;
  const session = await startLiveSession('https://example.com', 'legacy');
  assert.strictEqual(session.id, 'new-sec-1', 'the session must be created');
  assert.strictEqual(session.createdOnSecondary, undefined, 'a primary-created session carries no secondary flag');
  assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [{ store: 'google', method: 'DELETE' }], 'a primary-created session must leave the pending mirror for the next secondary contact');
  assert.ok(!calls.some((c) => c.includes(`${SECONDARY}/api/live/google-cookies`)), `no secondary mirror call may run on the primary path, got: ${JSON.stringify(calls)}`);
  resetLiveSessionOwnersForTests();
  resetPendingCookieStoreMirrorsForTests();
});

await check('L-2 static: the flush is awaited before the secondary create, and no post-create fire-and-forget flush remains', () => {
  // BRW-M5: startLiveSession is now a thin serialiser wrapper; the
  // awaited flush lives in startLiveSessionInner — slice that.
  const startFn = workerSrc.slice(workerSrc.indexOf('async function startLiveSessionInner('), workerSrc.indexOf('/** A20 M43', workerSrc.indexOf('async function startLiveSessionInner(')));
  assert.ok(startFn.includes('await retryPendingCookieStoreMirrors();'), 'startLiveSession must await the pending-mirror flush on the failover path');
  assert.ok(!startFn.includes('void retryPendingCookieStoreMirrors()'), 'startLiveSession must NOT keep a post-create fire-and-forget flush');
  assert.ok(
    startFn.indexOf('await retryPendingCookieStoreMirrors();') < startFn.lastIndexOf("'/api/live/start'"),
    'the awaited flush must sit before the secondary session create',
  );
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
if (failures.length > 0) {
  console.error(`\ntest-r4-browser-fixes: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`FAIL: ${f}`);
  process.exit(1);
} else {
  console.log(`test-r4-browser-fixes: all ${String(checks)} checks passed`);
}
