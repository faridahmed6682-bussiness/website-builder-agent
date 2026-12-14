// Round 3 browser fixes — L-2 (adopted popups carry createdOnSecondary),
// L-3 (browse_resume empty jobId), L-4 (failed cookie-store clear mirror
// is recorded, retried, and surfaced).
//
// Run: npx tsx server/agent/__tests__/test-r3-browser-fixes.ts
// Exit 0 on pass, non-zero on failure.
//
// No live worker needed: global fetch is stubbed for the worker's
// /health, /api/live/:id (status), /api/live/:id/popups,
// /api/live/google-cookies, /api/live/site-cookies, /api/live/start
// and /api/job/:id/resume. The secondary worker is switchable between
// ok/refuse so a failed mirror can be recorded and then retried.
//
// Cases:
//   L-2 — adoptLiveSession from a secondary opener returns
//     createdOnSecondary: true (and records the popup on the
//     secondary); from a primary opener it returns no flag. Static:
//     the popups route forwards it, the panel sets it from the
//     response (falling back to the opener tab's flag), and the
//     agent's surfaceLiveResult carries it onto the adopted tab.
//   L-3 — resumeBrowseJob('') throws before any fetch (no
//     /api/job//resume); a real id still resumes. Static:
//     execBrowseResume refuses an empty jobId before the registry
//     lookup, the cookie harvest, and the worker call.
//   L-4 — a clear whose secondary mirror fails returns
//     secondaryMirrorFailed: true AND records a pending mirror; the
//     retry lands it on the secondary once it is back; a failed
//     import mirror is flushed by the next successful mirror write;
//     a session created on the secondary flushes pending mirrors;
//     with no secondary configured nothing is pending. Static: the
//     clear/import routes surface secondaryMirrorFailed + warning,
//     and the cookie-import UI reads the flag.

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
  adoptLiveSession,
  getLiveSessionWorkerUrl,
  setLiveSessionOwnerForTests,
  setLiveSessionOwnersFileForTests,
  resetLiveSessionOwnersForTests,
  resumeBrowseJob,
  importGoogleCookies,
  importSiteCookies,
  clearGoogleCookies,
  clearSiteCookies,
  getPendingCookieStoreMirrorsForTests,
  resetPendingCookieStoreMirrorsForTests,
  retryPendingCookieStoreMirrors,
  startLiveSession,
} = await import('../browserWorker.ts');

setLiveSessionOwnersFileForTests(path.join(tmpdir(), `r3-fixes-live-owners-${String(process.pid)}.json`));

const HERE = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(HERE, '..', '..', '..');
const serverSrc = readFileSync(path.join(repoRoot, 'server.ts'), 'utf8');
const workerSrc = readFileSync(path.join(repoRoot, 'server', 'agent', 'browserWorker.ts'), 'utf8');
const toolsSrc = readFileSync(path.join(repoRoot, 'server', 'agent', 'nexusTools.ts'), 'utf8');
const panelSrc = readFileSync(path.join(repoRoot, 'src', 'components', 'LiveBrowserPanel.tsx'), 'utf8');
const cookieImportSrc = readFileSync(path.join(repoRoot, 'src', 'components', 'GoogleCookieImport.tsx'), 'utf8');

// ---------------------------------------------------------------------------
// Fetch stub (worker, primary + secondary, secondary switchable)
// ---------------------------------------------------------------------------
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

let secondaryMode: 'ok' | 'refuse' = 'ok';
let primaryStartMode: 'ok' | 'refuse' = 'ok';
const calls: string[] = [];

globalThis.fetch = (input: unknown, init?: { body?: unknown; method?: string }): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method || 'GET').toUpperCase();
  const base = url.startsWith(SECONDARY) ? SECONDARY : PRIMARY;
  const pathOnly = url.slice(base.length);
  calls.push(`${method} ${base}${pathOnly}`);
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
  const popupsMatch = pathOnly.match(/^\/api\/live\/([^/]+)\/popups$/);
  if (popupsMatch && method === 'GET') {
    const opener = decodeURIComponent(popupsMatch[1]);
    const popupId = opener === 'op-sec' ? 'popup-1' : 'popup-2';
    return Promise.resolve(jsonResponse({ ok: true, sessionId: opener, popups: [{ sessionId: popupId, url: 'https://popup.example/', title: 'Popup' }] }));
  }
  const resumeMatch = pathOnly.match(/^\/api\/job\/([^/]+)\/resume$/);
  if (resumeMatch && method === 'POST') {
    return Promise.resolve(jsonResponse({ ok: true }));
  }
  const statusMatch = pathOnly.match(/^\/api\/live\/([^/]+)$/);
  if (statusMatch && method === 'GET') {
    const id = decodeURIComponent(statusMatch[1]);
    return Promise.resolve(jsonResponse({ ok: true, sessionId: id, url: id === 'popup-1' || id === 'popup-2' ? 'https://popup.example/' : 'https://a.example/page' }));
  }
  return Promise.resolve(jsonResponse({ ok: false, error: `unexpected fetch ${method} ${url}` }, 404));
};

// ---------------------------------------------------------------------------
// R3 L-2 — adopted popups carry createdOnSecondary
// ---------------------------------------------------------------------------
await check('L-2: adopting a popup from a secondary opener returns createdOnSecondary and records the popup on the secondary', async () => {
  resetLiveSessionOwnersForTests();
  resetPendingCookieStoreMirrorsForTests();
  setLiveSessionOwnerForTests('op-sec', 'legacy', undefined, SECONDARY);
  const adopted = await adoptLiveSession('popup-1', 'op-sec', 'legacy');
  assert.strictEqual(adopted.id, 'popup-1', 'adopt must return the popup id');
  assert.strictEqual(adopted.createdOnSecondary, true, 'a popup adopted from a secondary opener must carry createdOnSecondary');
  assert.strictEqual(getLiveSessionWorkerUrl('popup-1'), SECONDARY, 'the adopted popup must be recorded on the opener\'s (secondary) worker');
  resetLiveSessionOwnersForTests();
});

await check('L-2: adopting a popup from a primary opener carries no flag', async () => {
  resetLiveSessionOwnersForTests();
  setLiveSessionOwnerForTests('op-prim', 'legacy');
  const adopted = await adoptLiveSession('popup-2', 'op-prim', 'legacy');
  assert.strictEqual(adopted.id, 'popup-2', 'adopt must return the popup id');
  assert.strictEqual(adopted.createdOnSecondary, undefined, 'a popup adopted from a primary opener must NOT carry the flag');
  assert.strictEqual(getLiveSessionWorkerUrl('popup-2'), undefined, 'a primary-adopted popup has no recorded worker (primary is the default)');
  resetLiveSessionOwnersForTests();
});

await check('L-2 static: the popups route forwards the flag, the panel sets it (with the opener-tab fallback), and the agent carries it', () => {
  const route = serverSrc.slice(
    serverSrc.indexOf("app.post('/api/browser/live/popups'"),
    serverSrc.indexOf("app.get('/api/browser/live/permissions'", serverSrc.indexOf("app.post('/api/browser/live/popups'")),
  );
  assert.ok(route.includes('createdOnSecondary: true'), 'the popups route must forward createdOnSecondary to the panel');
  const handler = panelSrc.slice(panelSrc.indexOf('const handleOpenPopup'), panelSrc.indexOf('const handleDismissPopup', panelSrc.indexOf('const handleOpenPopup')));
  assert.ok(handler.includes('json.createdOnSecondary === true'), 'handleOpenPopup must read the flag from the adopt response');
  assert.ok(handler.includes('openerSecondary'), 'handleOpenPopup must fall back to the opener tab\'s flag');
  assert.ok(handler.includes('createdOnSecondary: true as const'), 'handleOpenPopup must set the flag on the new tab');
  const surface = toolsSrc.slice(toolsSrc.indexOf('async function surfaceLiveResult('), toolsSrc.indexOf('async function surfaceLiveResult(') + 4000);
  assert.ok(surface.includes('adopted.createdOnSecondary'), 'surfaceLiveResult must carry the adopted popup\'s flag onto the turn tab list');
});

// ---------------------------------------------------------------------------
// R3 L-3 — empty jobId never reaches the worker
// ---------------------------------------------------------------------------
await check('L-3: resumeBrowseJob with an empty jobId throws before any fetch', async () => {
  calls.length = 0;
  await assert.rejects(() => resumeBrowseJob('', []), /needs a jobId/, 'an empty jobId must throw before the worker is called');
  assert.ok(!calls.some((c) => c.includes('/api/job/')), `no resume call may reach the worker, got: ${JSON.stringify(calls)}`);
});

await check('L-3: resumeBrowseJob with a real jobId still posts to /api/job/<id>/resume', async () => {
  calls.length = 0;
  assert.strictEqual(await resumeBrowseJob('job-1', []), true, 'a real resume must succeed');
  assert.ok(calls.some((c) => c === `POST ${PRIMARY}/api/job/job-1/resume`), `the resume must POST to the job path, got: ${JSON.stringify(calls)}`);
});

await check('L-3 static: execBrowseResume refuses an empty jobId before the registry lookup, the harvest, and the worker call', () => {
  const from = toolsSrc.indexOf('async function execBrowseResume(');
  assert.ok(from >= 0, 'execBrowseResume must exist');
  const fn = toolsSrc.slice(from, toolsSrc.indexOf('async function execBrowserGoto(', from));
  const guardAt = fn.indexOf("if (!jobId) {");
  assert.ok(guardAt >= 0, 'execBrowseResume must guard the empty jobId');
  assert.ok(fn.slice(guardAt, guardAt + 200).includes('browse_resume needs a jobId from a paused browse_job.'), 'the guard must name the missing jobId plainly');
  assert.ok(guardAt < fn.indexOf('getBrowseJob(jobId)'), 'the guard must run BEFORE the registry lookup');
  assert.ok(guardAt < fn.indexOf('getLiveSessionCookies(sessionId)'), 'the guard must run BEFORE the cookie harvest');
  assert.ok(guardAt < fn.indexOf('resumeBrowseJob(jobId'), 'the guard must run BEFORE the worker call');
  assert.ok(workerSrc.includes("if (!jobId) throw new Error('resumeBrowseJob needs a jobId"), 'resumeBrowseJob itself must guard the empty id too');
});

// ---------------------------------------------------------------------------
// R3 L-4 — a failed cookie-store clear mirror is recorded, retried, surfaced
// ---------------------------------------------------------------------------
await check('L-4: a clear whose secondary mirror fails reports it and records a pending mirror', async () => {
  resetPendingCookieStoreMirrorsForTests();
  secondaryMode = 'refuse';
  calls.length = 0;
  try {
    const result = await clearGoogleCookies();
    assert.deepStrictEqual(result, { cleared: true, secondaryMirrorFailed: true }, 'the clear must say the mirror failed instead of answering a clean success');
    assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [{ store: 'google', method: 'DELETE' }], 'the failed clear mirror must be recorded as pending');
    assert.ok(calls.some((c) => c === `DELETE ${PRIMARY}/api/live/google-cookies`), 'the primary must still be cleared');
    assert.ok(calls.some((c) => c === `DELETE ${SECONDARY}/api/live/google-cookies`), 'the secondary clear must still be attempted');
  } finally {
    secondaryMode = 'ok';
  }
});

await check('L-4: retrying the pending mirror lands it on the secondary once it is back', async () => {
  assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [{ store: 'google', method: 'DELETE' }], 'precondition: the google DELETE mirror must still be pending');
  calls.length = 0;
  const outcome = await retryPendingCookieStoreMirrors();
  assert.deepStrictEqual(outcome, { retried: 1, succeeded: 1, failed: 0 }, 'the retry must land the one pending mirror');
  assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [], 'a landed mirror must leave nothing pending');
  assert.ok(calls.some((c) => c === `DELETE ${SECONDARY}/api/live/google-cookies`), 'the retry must DELETE the secondary store');
  // A retry with nothing pending is a no-op, not an error.
  assert.deepStrictEqual(await retryPendingCookieStoreMirrors(), { retried: 0, succeeded: 0, failed: 0 }, 'an empty retry must report zero work');
});

await check('L-4: a failed import mirror is recorded, and the next successful mirror write flushes it', async () => {
  resetPendingCookieStoreMirrorsForTests();
  secondaryMode = 'refuse';
  calls.length = 0;
  try {
    const status = await importGoogleCookies('google.com\tTRUE\t/\tTRUE\t0\tSID\tsecret');
    assert.strictEqual(status.stored, true, 'the import must still succeed on the primary when the mirror fails');
    assert.strictEqual(status.secondaryMirrorFailed, true, 'the import status must report the failed mirror');
    assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [{ store: 'google', method: 'POST' }], 'the failed import mirror must be recorded as pending');
  } finally {
    secondaryMode = 'ok';
  }
  // The next successful mirror write (a site import, here) flushes
  // the pending Google mirror — the fire-and-forget flush needs a
  // tick to land.
  await importSiteCookies('example.com\tTRUE\t/\tTRUE\t0\tSID\tsecret');
  await sleep(200);
  assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [], 'the pending import mirror must be flushed by the next successful secondary contact');
  assert.ok(calls.some((c) => c === `POST ${SECONDARY}/api/live/google-cookies`), 'the flush must re-POST the Google import to the secondary');
});

await check('L-4: a session created on the secondary flushes a pending clear mirror', async () => {
  resetLiveSessionOwnersForTests();
  resetPendingCookieStoreMirrorsForTests();
  secondaryMode = 'refuse';
  try {
    await clearSiteCookies();
  } finally {
    secondaryMode = 'ok';
  }
  assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [{ store: 'site', method: 'DELETE' }], 'precondition: the site DELETE mirror must be pending');
  // Primary down at create time, secondary up: the session is created
  // on the secondary, which is the next contact with it.
  primaryStartMode = 'refuse';
  calls.length = 0;
  try {
    const session = await startLiveSession('https://example.com', 'legacy');
    assert.strictEqual(session.id, 'new-sec-1', 'the session must be created on the answering worker');
    assert.strictEqual(session.createdOnSecondary, true, 'the session must be flagged as secondary-created');
  } finally {
    primaryStartMode = 'ok';
  }
  await sleep(200);
  assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [], 'creating on the secondary must flush the pending clear mirror');
  assert.ok(calls.some((c) => c === `DELETE ${SECONDARY}/api/live/site-cookies`), 'the flush must DELETE the secondary site store');
  resetLiveSessionOwnersForTests();
});

await check('L-4: with no secondary configured a clear reports no mirror failure and records nothing', async () => {
  resetPendingCookieStoreMirrorsForTests();
  const savedUrl2 = process.env.BROWSER_WORKER_URL2 || '';
  delete process.env.BROWSER_WORKER_URL2;
  try {
    assert.deepStrictEqual(await clearSiteCookies(), { cleared: true, secondaryMirrorFailed: false }, 'no secondary means no mirror to fail');
    assert.deepStrictEqual(getPendingCookieStoreMirrorsForTests(), [], 'no secondary means nothing pending');
  } finally {
    if (savedUrl2) process.env.BROWSER_WORKER_URL2 = savedUrl2;
  }
});

await check('L-4 static: the clear/import routes surface secondaryMirrorFailed + warning, and the cookie-import UI reads the flag', () => {
  const googleDelete = serverSrc.slice(
    serverSrc.indexOf("app.delete('/api/browser/live/google-cookies'"),
    serverSrc.indexOf("app.get('/api/browser/live/site-cookies'"),
  );
  assert.ok(googleDelete.includes('secondaryMirrorFailed'), 'the Google DELETE must surface a failed secondary mirror');
  assert.ok(googleDelete.includes('warning:'), 'the Google DELETE must carry a warning when the mirror fails');
  const googlePost = serverSrc.slice(
    serverSrc.indexOf("app.post('/api/browser/live/google-cookies'"),
    serverSrc.indexOf("app.delete('/api/browser/live/google-cookies'"),
  );
  assert.ok(googlePost.includes('status.secondaryMirrorFailed'), 'the Google POST must surface a failed import mirror');
  const siteDelete = serverSrc.slice(
    serverSrc.indexOf("app.delete('/api/browser/live/site-cookies'"),
    serverSrc.indexOf('// Secrets: Get stored keys'),
  );
  assert.ok(siteDelete.includes('secondaryMirrorFailed'), 'the site DELETE must surface a failed secondary mirror');
  // BRW-M5: startLiveSession is now a thin serialiser wrapper; the
  // pending-mirror retry lives in startLiveSessionInner — slice that.
  const startFn = workerSrc.slice(workerSrc.indexOf('async function startLiveSessionInner('), workerSrc.indexOf('async function startLiveSessionInner(') + 12000);
  assert.ok(startFn.includes('retryPendingCookieStoreMirrors()'), 'a secondary-created session must retry pending mirrors');
  assert.ok(cookieImportSrc.includes('secondaryMirrorFailed'), 'the cookie-import UI must read the mirror flag');
  assert.ok(cookieImportSrc.includes('ব্যাকআপ worker-এ পৌঁছায়নি'), 'the UI must tell the user the backup worker was not reached');
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
if (failures.length > 0) {
  console.error(`\ntest-r3-browser-fixes: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`FAIL: ${f}`);
  process.exit(1);
} else {
  console.log(`test-r3-browser-fixes: all ${String(checks)} checks passed`);
}
