// Final audit Round 3 — cluster browser-live (S03 H1/M1/L2/L3/L5/L6/L7/L8,
// S03 M2) + S05 F7.
//
// Run: npx tsx server/agent/__tests__/test-r3-browser.ts
// Exit 0 on pass, non-zero on failure.
//
// No live worker needed: global fetch is stubbed for the worker's
// /health, /api/live/:id (status probe) and /api/live/start; the
// screencast keep-alive test runs against a fake worker WebSocket
// server on localhost (same pattern as test-r2-browser-server.ts).
// Cookie claims persist to a temp file (never the real
// data/cookie-store-owners.json).
//
// Cases:
//   H1 — the claim survives a simulated restart (cache dropped, file
//     intact): the owner keeps access, a non-owner still cannot import.
//     A store that already holds cookies but has no recorded claim is
//     sealed as owned-by-unknown (negative control: the next importer
//     cannot claim it); a cookie-less unclaimed store stays claimable;
//     a failed seal probe leaves the store unclaimed (no false 403);
//     an OWNER pairing's import reclaims an unknown-sealed store (R4
//     S03-M4: the old legacy-reclaim path was dead through the routes
//     and is removed; a cookie-less caller never reclaims).
//   M1 — deleting the site store releases only the site claim (the
//     Google claim survives); the two stores are owned independently.
//   L6 — tryClaim is first-wins; the POST handlers claim before the
//     worker import (static order check).
//   L2 — isWorkerPausedError is structural-first (409 + paused code /
//     text counts; a structured 409 naming something else does not;
//     a 502 never counts); the 14 pause-gated routes answer the typed
//     409; the panel no longer regex-tests worker text for "paused";
//     the agent drive tools report the typed pause.
//   L3 — browser_screenshot is in BROWSER_DRIVE_TOOLS.
//   L5 (rewritten R3 M-1 — KEEP A20 L46): a second proxy socket on one
//     session is refused 429; the first socket's keep-alive stops
//     when it closes. The old shared-keep-alive contract (two sockets,
//     ONE keep-alive) contradicted the L46 one-WS-per-session cap, so
//     the test now pins the cap instead. The refcount is kept as
//     defence-in-depth in the proxy, capped at 1 by the slot.
//   L7 — a live probe refreshes an aged owner record (last-seen, not
//     creation): with a +30 min clock jump the probed record survives
//     while an unprobed record of the same age is pruned (negative).
//   L8 — per-entry cookie shape validation (missing name/value,
//     non-string fields, >8 KB value) + setLiveSessionCookies refuses.
//   M2 — browse_resume checks canAccessLiveSession before harvesting
//     (static order check).
//   F7 — WS onclose/onerror and startSse refuse to restart the stream
//     against a dead session (static guard check).
//   L1 — downloads/popups/permissions pollers bail out on unchanged
//     data; the 30 s timer no longer also fires fetchPermissions.
//   L4 — Restore closes the known-dead session before retrying the
//     start at a full cap (static order check).

import assert from 'node:assert';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import { initServerAuth } from '../../auth.ts';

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

async function waitFor(cond: () => boolean, timeoutMs = 5000, label = 'condition'): Promise<void> {
  const started = Date.now();
  while (!cond()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

// Fake credentials — never real values.
const TEST_SERVER_TOKEN = 'r3-test-server-token';
const TEST_WORKER_KEY = 'fake-worker-key-for-tests-only';
const TEST_SESSION_ID = 'test-session-r3browser';

process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYONE';
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_KEY;
process.env.FREE_LLM_API_URL = 'https://llm.example.test';
process.env.FREE_LLM_API_KEY = 'fake-free-llm-key';
process.env.FREE_LLM_API_ROUTING = 'off';
delete process.env.GEMINI_API_KEY;
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;
process.env.BROWSER_WORKER_URL = 'http://127.0.0.1:1';
process.env.BROWSER_WORKER_KEY = TEST_WORKER_KEY;
process.env.SERVER_AUTH_TOKEN = TEST_SERVER_TOKEN;

const {
  canAccessCookieStore,
  claimCookieStoreOwner,
  tryClaimCookieStoreOwner,
  releaseCookieStoreOwner,
  getCookieStoreOwnerForTests,
  resetCookieStoreOwnersForTests,
  dropCookieStoreOwnersCacheForTests,
  setCookieStoreOwnersFileForTests,
  sealCookieStoreIfOccupied,
  getCookieStoreOwner,
  UNKNOWN_COOKIE_STORE_OWNER,
  isWorkerPausedError,
  validateLiveSessionCookies,
  setLiveSessionCookies,
  startLiveSession,
  setLiveSessionOwnerForTests,
  setLiveSessionOwnersFileForTests,
  resetLiveSessionOwnersForTests,
  getLiveSessionOwner,
  canAccessLiveSession,
} = await import('../browserWorker.ts');
const {
  registerPairing,
  adoptOwnerPairing,
  setPairingRegistryFileForTests,
} = await import('../pairingRegistry.ts');
const {
  attachLiveScreencast,
  closeAllLiveScreencasts,
  LIVE_SCREENCAST_WS_PATH,
} = await import('../liveScreencastProxy.ts');

await initServerAuth();

// Cookie claims persist to disk — point the registry at a temp file so
// these tests never touch the real data/cookie-store-owners.json.
const CLAIMS_FILE = path.join(tmpdir(), `r3-cookie-owners-${String(process.pid)}.json`);
setCookieStoreOwnersFileForTests(CLAIMS_FILE);
// R4 S03-M5: live-session owners persist too — same temp-file treatment.
setLiveSessionOwnersFileForTests(path.join(tmpdir(), `r3-live-owners-${String(process.pid)}.json`));
// R4 S03-M4: owner-pairing reclaim needs a recorded owner pairing —
// point the pairing registry at a temp file and register pair-a first
// (first-pair-wins claims ownership).
setPairingRegistryFileForTests(path.join(tmpdir(), `r3-pairings-${String(process.pid)}.json`));
registerPairing('pair-a');

// ---------------------------------------------------------------------------
// Fetch stub (worker health / live status / start)
// ---------------------------------------------------------------------------
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const realFetch = globalThis.fetch;
globalThis.fetch = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (url.includes('/health')) return jsonResponse({ ok: true });
  // Pass3 C07-H1: non-owner live start probes the saved sign-in
  // stores first — answer stored:false so the gate allows the start
  // (an unanswered probe correctly fails closed with 503).
  if (url.includes('/api/live/google-cookies') || url.includes('/api/live/site-cookies')) return jsonResponse({ stored: false });
  if (url.includes('/api/live/aged-1')) return jsonResponse({ id: 'aged-1', url: 'https://example.com' });
  if (url.includes('/api/live/start')) return jsonResponse({ sessionId: 'new-1', url: 'https://example.com' });
  return realFetch(input, init);
};

// ---------------------------------------------------------------------------
// Source slices (static checks)
// ---------------------------------------------------------------------------
const HERE = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(HERE, '..', '..', '..');
const serverSrc = readFileSync(path.join(repoRoot, 'server.ts'), 'utf8');
const workerSrc = readFileSync(path.join(repoRoot, 'server', 'agent', 'browserWorker.ts'), 'utf8');
const panelSrc = readFileSync(path.join(repoRoot, 'src', 'components', 'LiveBrowserPanel.tsx'), 'utf8');
const orchestratorSrc = readFileSync(path.join(repoRoot, 'server', 'agent', 'apiOrchestrator.ts'), 'utf8');
const toolsSrc = readFileSync(path.join(repoRoot, 'server', 'agent', 'nexusTools.ts'), 'utf8');
const proxySrc = readFileSync(path.join(repoRoot, 'server', 'agent', 'liveScreencastProxy.ts'), 'utf8');

// ---------------------------------------------------------------------------
// S03 H1 — the persisted claim survives a restart
// ---------------------------------------------------------------------------
await check('H1: the claim survives a simulated restart (cache dropped, file intact)', () => {
  resetCookieStoreOwnersForTests();
  claimCookieStoreOwner('google', 'pair-a');
  assert.strictEqual(getCookieStoreOwnerForTests('google'), 'pair-a');
  // The claim is on disk, not just in memory.
  assert.ok(existsSync(CLAIMS_FILE), 'the claims file must exist after a claim');
  const onDisk = JSON.parse(readFileSync(CLAIMS_FILE, 'utf-8')) as Record<string, { owner?: unknown } | undefined>;
  assert.strictEqual(onDisk.google?.owner, 'pair-a', 'the persisted claim must name the owner');
  // Simulated Render sleep/wake: drop the in-memory cache only.
  dropCookieStoreOwnersCacheForTests();
  assert.strictEqual(getCookieStoreOwnerForTests('google'), 'pair-a', 'the claim must reload from disk after a restart');
  assert.strictEqual(canAccessCookieStore('google', 'pair-a'), true, 'the owner keeps access after a restart');
  assert.strictEqual(canAccessCookieStore('google', 'pair-b', { forImport: true }), false, 'a non-owner still cannot import after a restart');
  assert.strictEqual(canAccessCookieStore('google', 'pair-b'), false, 'a non-owner still cannot read after a restart');
  assert.strictEqual(canAccessCookieStore('google', 'legacy'), false, 'a cookie-less caller is refused on a pairing-owned store (R4 S03-M4: no blanket legacy pass)');
  resetCookieStoreOwnersForTests();
});

await check('H1: a store holding cookies with no recorded claim is sealed as unknown — the next importer cannot steal it', async () => {
  resetCookieStoreOwnersForTests();
  assert.strictEqual(getCookieStoreOwner('google'), null, 'precondition: no claim recorded');
  await sealCookieStoreIfOccupied('google', () => Promise.resolve({ stored: true }));
  assert.strictEqual(getCookieStoreOwnerForTests('google'), UNKNOWN_COOKIE_STORE_OWNER, 'an occupied-but-unclaimed store must seal as unknown');
  // Negative controls: no non-owner pairing may touch it now — but an
  // OWNER pairing may reclaim it by importing (R4 S03-M4), and a
  // cookie-less caller may not.
  assert.strictEqual(canAccessCookieStore('google', 'pair-b', { forImport: true }), false, 'a non-owner must NOT import into a sealed store');
  assert.strictEqual(canAccessCookieStore('google', 'pair-b'), false, 'a non-owner must NOT read a sealed store');
  assert.strictEqual(tryClaimCookieStoreOwner('google', 'pair-b'), false, 'a non-owner must NOT claim a sealed store');
  assert.strictEqual(getCookieStoreOwnerForTests('google'), UNKNOWN_COOKIE_STORE_OWNER, 'the failed claim must not overwrite the seal');
  assert.strictEqual(canAccessCookieStore('google', 'legacy'), false, 'a cookie-less caller must NOT use a sealed store (R4 S03-M4: the legacy-reclaim path is removed)');
  assert.strictEqual(tryClaimCookieStoreOwner('google', 'legacy'), false, 'a cookie-less caller must NOT reclaim a sealed store');
  assert.strictEqual(canAccessCookieStore('google', 'pair-a', { forImport: true }), true, 'the owner pairing may reclaim a sealed store by importing');
  resetCookieStoreOwnersForTests();
});

await check('H1: an owner-pairing import reclaims an unknown-sealed store as owner-owned', async () => {
  resetCookieStoreOwnersForTests();
  await sealCookieStoreIfOccupied('site', () => Promise.resolve({ stored: true }));
  assert.strictEqual(getCookieStoreOwnerForTests('site'), UNKNOWN_COOKIE_STORE_OWNER);
  assert.strictEqual(tryClaimCookieStoreOwner('site', 'pair-a'), true, 'the owner pairing reclaims the sealed store');
  assert.strictEqual(getCookieStoreOwnerForTests('site'), 'pair-a', 'the reclaim records the owner pairing');
  assert.strictEqual(canAccessCookieStore('site', 'pair-b', { forImport: true }), false, 'a pairing must not import into an owner-reclaimed store');
  resetCookieStoreOwnersForTests();
});

await check('H1: a cookie-less unclaimed store stays claimable (genuinely unclaimed)', async () => {
  resetCookieStoreOwnersForTests();
  await sealCookieStoreIfOccupied('google', () => Promise.resolve({ stored: false }));
  assert.strictEqual(getCookieStoreOwnerForTests('google'), null, 'an empty store must stay unclaimed');
  assert.strictEqual(canAccessCookieStore('google', 'pair-b', { forImport: true }), false, 'a non-owner may not claim an empty store (R1 M4: first-claim is owner-only)');
  assert.strictEqual(canAccessCookieStore('google', 'pair-a', { forImport: true }), true, 'the owner pairing may claim an empty store');
  claimCookieStoreOwner('google', 'pair-a');
  assert.strictEqual(getCookieStoreOwnerForTests('google'), 'pair-a');
  resetCookieStoreOwnersForTests();
});

await check('H1: a failed seal probe leaves the store unclaimed (no false 403)', async () => {
  resetCookieStoreOwnersForTests();
  await sealCookieStoreIfOccupied('google', () => Promise.reject(new Error('worker down')));
  assert.strictEqual(getCookieStoreOwnerForTests('google'), null, 'a worker failure must not seal the store');
  assert.strictEqual(canAccessCookieStore('google', 'pair-b', { forImport: true }), false, 'a non-owner still may not claim (R1 M4)');
  assert.strictEqual(canAccessCookieStore('google', 'pair-a', { forImport: true }), true, 'the import gate must not 403 an owner on a failed probe');
  resetCookieStoreOwnersForTests();
});

// ---------------------------------------------------------------------------
// S03 M1 — claims are per store
// ---------------------------------------------------------------------------
await check('M1: deleting the site store releases ONLY the site claim', () => {
  resetCookieStoreOwnersForTests();
  claimCookieStoreOwner('google', 'pair-a');
  claimCookieStoreOwner('site', 'pair-a');
  releaseCookieStoreOwner('site');
  assert.strictEqual(getCookieStoreOwnerForTests('google'), 'pair-a', 'the Google claim must survive a site-store delete');
  assert.strictEqual(getCookieStoreOwnerForTests('site'), null, 'the site claim must be released');
  assert.strictEqual(canAccessCookieStore('google', 'pair-b', { forImport: true }), false, 'a non-owner still cannot import Google cookies');
  assert.strictEqual(canAccessCookieStore('site', 'pair-b', { forImport: true }), false, 'a non-owner still may not claim the released site store (R1 M4)');
  assert.strictEqual(canAccessCookieStore('site', 'pair-a', { forImport: true }), true, 'the site store is claimable again — by an owner pairing');
  releaseCookieStoreOwner('google');
  assert.strictEqual(getCookieStoreOwnerForTests('google'), null, 'releasing Google afterwards must work');
  resetCookieStoreOwnersForTests();
});

await check('M1: the two stores are owned independently', () => {
  resetCookieStoreOwnersForTests();
  claimCookieStoreOwner('google', 'pair-a');
  // R1 M4: first-claim is owner-only — pair-b must be an owner pairing
  // before it can claim the site store. (No later check in this file
  // relies on pair-b being a non-owner: the L6 checks below claim
  // with pair-a first, so pair-b still loses there.)
  registerPairing('pair-b');
  adoptOwnerPairing('pair-b');
  assert.strictEqual(canAccessCookieStore('site', 'pair-b', { forImport: true }), true, 'pair-b may claim the still-unclaimed site store');
  claimCookieStoreOwner('site', 'pair-b');
  assert.strictEqual(getCookieStoreOwnerForTests('google'), 'pair-a');
  assert.strictEqual(getCookieStoreOwnerForTests('site'), 'pair-b');
  assert.strictEqual(canAccessCookieStore('google', 'pair-b'), false, 'pair-b must not read pair-a’s Google store');
  assert.strictEqual(canAccessCookieStore('site', 'pair-a'), false, 'pair-a must not read pair-b’s site store');
  resetCookieStoreOwnersForTests();
});

// ---------------------------------------------------------------------------
// S03 L6 — claim-before-import is first-wins
// ---------------------------------------------------------------------------
await check('L6: tryClaim is first-wins; the loser cannot claim or import', () => {
  resetCookieStoreOwnersForTests();
  assert.strictEqual(tryClaimCookieStoreOwner('google', 'pair-a'), true, 'the first claimer wins');
  assert.strictEqual(tryClaimCookieStoreOwner('google', 'pair-c'), false, 'a non-owner second claimer loses');
  assert.strictEqual(getCookieStoreOwnerForTests('google'), 'pair-a', 'the claim must stay with the first claimer');
  assert.strictEqual(canAccessCookieStore('google', 'pair-c', { forImport: true }), false, 'the loser must not import');
  // Pass1 A07-M3: another OWNER pairing (pair-b, adopted above) may
  // transfer the claim — owner-pool consistency, not a steal.
  assert.strictEqual(tryClaimCookieStoreOwner('google', 'pair-b'), true, 'owner-pool transfer wins');
  assert.strictEqual(getCookieStoreOwnerForTests('google'), 'pair-b');
  resetCookieStoreOwnersForTests();
});

await check('L6 static: both POST handlers seal, then try-claim, before the worker import', () => {
  const handlers: Array<[string, string, string, string]> = [
    ["app.post('/api/browser/live/google-cookies'", "app.delete('/api/browser/live/google-cookies'", 'importGoogleCookies', 'google'],
    ["app.post('/api/browser/live/site-cookies'", "app.delete('/api/browser/live/site-cookies'", 'importSiteCookies', 'site'],
  ];
  for (const [start, end, importFn, store] of handlers) {
    const s = serverSrc.indexOf(start);
    const e = serverSrc.indexOf(end, s + start.length);
    assert.ok(s >= 0 && e > s, `cannot slice the ${start} handler`);
    const fn = serverSrc.slice(s, e);
    assert.ok(fn.indexOf('sealCookieStoreIfOccupied') < fn.indexOf('forbidNonLegacyCookieStore'), `${start} must seal before the guard`);
    assert.ok(fn.indexOf('tryClaimCookieStoreOwner') >= 0, `${start} must try-claim before the import`);
    assert.ok(fn.indexOf('tryClaimCookieStoreOwner') < fn.indexOf(importFn), `${start} must claim BEFORE ${importFn}`);
    // R2-P1-S08-L7: rollback restores ownerBefore (re-sealing an
    // 'unknown' store) instead of a plain release, and only for a
    // claim this import just made (ownerBefore null/'unknown').
    assert.ok(fn.includes(`restoreCookieStoreOwner('${store}', ownerBefore)`), `${start} must roll the claim back to ownerBefore when the import fails`);
    assert.ok(fn.includes('ownerBefore !== owner'), `${start} must roll back any claim this import just made/transferred (pass1 A07-M3)`);
    assert.ok(!fn.includes('releaseCookieStoreOwner'), `${start} must not plain-release on a failed import — that would spend an 'unknown' seal (S08-L7)`);
  }
});

await check('L7 static: the stale cookie-store comment is gone; the rule says owner-only first-claim', () => {
  assert.ok(!workerSrc.includes('legacy (no pairing cookie) may always read / import / delete'), 'the stale legacy blanket-pass line must be gone');
  assert.ok(!workerSrc.includes('a non-owner pairing CAN claim an empty store first'), 'the stale first-claim limitation line must be gone');
  assert.ok(workerSrc.includes('only an OWNER pairing (or legacy) may first-claim (R1 M4)'), 'the comment must state the owner-only first-claim rule');
});

await check('M1 static: each DELETE releases only its own store', () => {
  const googleDelete = serverSrc.slice(
    serverSrc.indexOf("app.delete('/api/browser/live/google-cookies'"),
    serverSrc.indexOf("app.get('/api/browser/live/site-cookies'"),
  );
  assert.ok(googleDelete.includes("releaseCookieStoreOwner('google')"), 'the Google DELETE must release the Google claim');
  assert.ok(!googleDelete.includes("releaseCookieStoreOwner('site')"), 'the Google DELETE must NOT release the site claim');
  const siteDelete = serverSrc.slice(
    serverSrc.indexOf("app.delete('/api/browser/live/site-cookies'"),
    serverSrc.indexOf('// Secrets: Get stored keys'),
  );
  assert.ok(siteDelete.includes("releaseCookieStoreOwner('site')"), 'the site DELETE must release the site claim');
  assert.ok(!siteDelete.includes("releaseCookieStoreOwner('google')"), 'the site DELETE must NOT release the Google claim');
});

// ---------------------------------------------------------------------------
// S03 L2 — typed pause
// ---------------------------------------------------------------------------
function pausedError(message: string, status?: number): Error & { status?: number } {
  const err = new Error(message) as Error & { status?: number };
  if (status !== undefined) err.status = status;
  return err;
}

await check('L2: isWorkerPausedError is structural-first (409 + paused code/text)', () => {
  assert.strictEqual(isWorkerPausedError(pausedError('Browser worker HTTP 409: {"error":"paused","code":"paused"}', 409)), true, 'a machine paused code must count');
  assert.strictEqual(isWorkerPausedError(pausedError('Browser worker HTTP 409: {"error":"paused"}', 409)), true, 'a paused error field must count');
  assert.strictEqual(isWorkerPausedError(pausedError('Browser worker HTTP 409: Paused while you drive', 409)), true, 'prose paused text must count as fallback');
  assert.strictEqual(isWorkerPausedError(pausedError('Browser worker HTTP 409: {"error":"conflict"}', 409)), false, 'a structured 409 naming another problem must NOT count');
  assert.strictEqual(isWorkerPausedError(pausedError('Browser worker HTTP 502: paused', 502)), false, 'a 502 must never count, even with paused text');
  assert.strictEqual(isWorkerPausedError(pausedError('Browser worker HTTP 404: paused', 404)), false, 'a 404 must never count');
  assert.strictEqual(isWorkerPausedError(new Error('paused')), false, 'a bare error with no status must never count');
});

await check('L2 static: the 14 pause-gated routes answer the typed 409; the panel and tools branch on the flag', () => {
  const calls = serverSrc.match(/if \(pausedResponse\(res, err\)\) return;/g) || [];
  // 14th route: POST /api/browser/live/third-party-cookies (per-tab
  // toggle, added with the device-mode/cookie work) — a mutating
  // worker call like adblock/viewport, so it is pause-gated too.
  assert.strictEqual(calls.length, 14, `expected 14 pausedResponse calls in the live routes, got ${String(calls.length)}`);
  const thirdPartyCookies = serverSrc.slice(
    serverSrc.indexOf("app.post('/api/browser/live/third-party-cookies'"),
    serverSrc.indexOf("app.get('/api/browser/live/stream'"),
  );
  assert.ok(thirdPartyCookies.includes('if (pausedResponse(res, err)) return;'), 'the third-party-cookies route must answer the typed pause');
  assert.ok(!panelSrc.includes('/paused/i'), 'the panel must no longer regex-test worker text for "paused"');
  assert.ok(panelSrc.includes('isPausedError(err)'), 'the panel must branch on the typed postLive pause flag');
  assert.ok(panelSrc.includes('isPausedJson(json)'), 'the panel must branch on the typed JSON pause flag');
  assert.ok(workerSrc.includes('export function isWorkerPausedError'), 'isWorkerPausedError must be exported');
  const toolCalls = toolsSrc.match(/livePausedError\(err\) \?\? errMsg\(err\)/g) || [];
  assert.strictEqual(toolCalls.length, 12, `expected 12 drive-tool catches to report the typed pause, got ${String(toolCalls.length)}`);
});

// ---------------------------------------------------------------------------
// S03 L3 — screenshot counts against the drive budget
// ---------------------------------------------------------------------------
await check('L3 static: browser_screenshot is in BROWSER_DRIVE_TOOLS', () => {
  const from = orchestratorSrc.indexOf('const BROWSER_DRIVE_TOOLS');
  assert.ok(from >= 0, 'BROWSER_DRIVE_TOOLS must exist');
  const line = orchestratorSrc.slice(from, orchestratorSrc.indexOf('\n', from));
  assert.ok(line.includes("'browser_screenshot'"), 'browser_screenshot must count against the 40-action drive budget');
});

// ---------------------------------------------------------------------------
// S03 L7 — owner records refresh on a live probe (last-seen, not creation)
// ---------------------------------------------------------------------------
await check('L7: a live probe refreshes an aged owner record; an unprobed record of the same age is pruned', async () => {
  resetLiveSessionOwnersForTests();
  const realNow = Date.now;
  const t0 = realNow();
  const agedAt = t0 - 59 * 60 * 1000;
  setLiveSessionOwnerForTests('aged-1', 'pair-x', agedAt);
  // Opening a new tab probes the owned sessions — the alive probe
  // refreshes aged-1's record to now.
  const session = await startLiveSession('https://example.com', 'pair-x');
  assert.strictEqual(session.id, 'new-1', 'the stubbed worker must return the new session');
  assert.strictEqual(getLiveSessionOwner('aged-1'), 'pair-x', 'the probed session must still be owned');
  // Negative control: a record of the same age that was never probed.
  setLiveSessionOwnerForTests('aged-2', 'pair-x', agedAt);
  // Jump the clock 30 min: unrefreshed aged-2 is 89 min old (pruned),
  // refreshed aged-1 is 30 min old (alive).
  Date.now = () => t0 + 30 * 60 * 1000;
  try {
    assert.strictEqual(canAccessLiveSession('aged-1', 'pair-x'), true, 'the probed record must survive past its original 60-min deadline');
    assert.strictEqual(canAccessLiveSession('aged-2', 'pair-x'), false, 'the unprobed record of the same age must be pruned');
  } finally {
    Date.now = realNow;
  }
  resetLiveSessionOwnersForTests();
});

// ---------------------------------------------------------------------------
// S03 L8 — per-entry cookie shape validation
// ---------------------------------------------------------------------------
await check('L8: validateLiveSessionCookies refuses malformed entries, accepts good ones', () => {
  assert.strictEqual(validateLiveSessionCookies([{ name: 'SID', value: 'abc', domain: 'example.com' }]), null, 'a well-formed cookie must pass');
  assert.strictEqual(validateLiveSessionCookies([]), null, 'an empty array has no malformed entry (the route enforces non-empty separately)');
  assert.ok((validateLiveSessionCookies([{ value: 'abc' }]) || '').includes('invalid name'), 'a cookie without a name must be refused');
  assert.ok((validateLiveSessionCookies([{ name: 'SID' }]) || '').includes('no value'), 'a cookie without a value must be refused');
  assert.ok((validateLiveSessionCookies([{ name: 'SID', value: 42 }]) || '').includes('no value'), 'a non-string value must be refused');
  assert.ok((validateLiveSessionCookies([{ name: 'SID', value: 'x'.repeat(8193) }]) || '').includes('too large'), 'a value over 8 KB must be refused');
  assert.strictEqual(validateLiveSessionCookies([{ name: 'SID', value: 'x'.repeat(8192) }]), null, 'a value at exactly 8 KB must pass');
  assert.ok((validateLiveSessionCookies([{ name: 'SID', value: 'abc', domain: 7 }]) || '').includes('invalid domain'), 'a non-string domain must be refused');
  assert.ok((validateLiveSessionCookies([{ name: 'SID', value: 'abc', expires: 'soon' }]) || '').includes('invalid expires'), 'a non-number expires must be refused');
  assert.ok((validateLiveSessionCookies('nope') || '').includes('non-empty array'), 'a non-array must be refused');
  assert.ok((validateLiveSessionCookies(['junk']) || '').includes('not an object'), 'a non-object entry must be refused');
});

await check('L8: setLiveSessionCookies refuses malformed entries before touching the worker', async () => {
  await assert.rejects(
    () => setLiveSessionCookies('s1', [{ name: '', value: 'abc' }]),
    /invalid name/,
    'a nameless cookie must throw before the worker is called',
  );
  await assert.rejects(
    () => setLiveSessionCookies('s1', [{ name: 'SID', value: 'x'.repeat(9000) }]),
    /too large/,
    'an over-size value must throw before the worker is called',
  );
});

await check('L8 static: the per-session inject route validates entries before the worker call', () => {
  const from = serverSrc.indexOf("app.post('/api/browser/live/:sessionId/cookies'");
  assert.ok(from >= 0, 'the inject route must exist');
  const fn = serverSrc.slice(from, serverSrc.indexOf("app.get('/api/browser/live/popups'", from));
  assert.ok(fn.includes('validateLiveSessionCookies(cookies)'), 'the route must call the shape validator');
  assert.ok(fn.indexOf('validateLiveSessionCookies(cookies)') < fn.indexOf('setLiveSessionCookies'), 'the route must validate BEFORE the worker call');
});

// ---------------------------------------------------------------------------
// S03 M2 — browse_resume ownership check (static: exec is not exported)
// ---------------------------------------------------------------------------
await check('M2 static: browse_resume checks session ownership before harvesting cookies', () => {
  const from = toolsSrc.indexOf('async function execBrowseResume(');
  assert.ok(from >= 0, 'execBrowseResume must exist');
  const fn = toolsSrc.slice(from, toolsSrc.indexOf('async function execBrowserGoto(', from));
  const checkAt = fn.indexOf('canAccessLiveSession(sessionId, callerKey)');
  assert.ok(checkAt >= 0, 'execBrowseResume must check canAccessLiveSession');
  assert.ok(fn.includes('const callerKey = ownerKeyForPairing(execCtx?.pairingId ?? null);'), 'the check must use the turn pairing as the caller key');
  assert.ok(checkAt < fn.indexOf('getLiveSessionCookies(sessionId)'), 'the ownership check must run BEFORE the harvest');
  assert.ok(fn.includes('belongs to another browser'), 'a foreign session/job must get the standard refusal');
});

// ---------------------------------------------------------------------------
// S05 F7 + S03 L1/L4 — panel static checks
// ---------------------------------------------------------------------------
await check('F7 static: WS onclose/onerror and startSse refuse a dead session', () => {
  const guards = panelSrc.match(/if \(closed \|\| sessionGoneLocal\) return;/g) || [];
  assert.strictEqual(guards.length, 3, `expected 3 sessionGoneLocal guards (startSse, onerror, onclose), got ${String(guards.length)}`);
  const onclose = panelSrc.slice(panelSrc.indexOf('socket.onclose = () => {'), panelSrc.indexOf('startWs();', panelSrc.indexOf('socket.onclose = () => {')));
  assert.ok(onclose.includes('sessionGoneLocal'), 'onclose must check sessionGoneLocal before restarting SSE');
  assert.ok(!onclose.includes('startSse();') || onclose.indexOf('sessionGoneLocal') < onclose.indexOf('startSse();'), 'the onclose guard must come before any startSse call');
});

await check('L1 static: downloads/popups/permissions bail out on unchanged data; one permissions timer', () => {
  assert.ok(panelSrc.includes('setDownloads((prev) => (sameDownloadList(prev, next) ? prev : next))'), 'fetchDownloads must return prev when unchanged');
  assert.ok(panelSrc.includes('setPendingPermissions((prev) => (samePermissionList(prev, next) ? prev : next))'), 'fetchPermissions must return prev when unchanged');
  assert.ok(panelSrc.includes('if (added.length === 0 && kept.length === prev.length) return prev;'), 'fetchPopups must return prev when nothing was added or dropped');
  assert.ok(
    panelSrc.includes('const timer = setInterval(() => { void fetchHistory(activeTabId); void fetchDownloads(activeTabId); void fetchPopups(activeTabId); }, HISTORY_REFRESH_MS);'),
    'the 30 s timer must no longer also fire fetchPermissions (the 10 s timer owns it)',
  );
  assert.ok(panelSrc.includes('const permTimer = setInterval(() => { void fetchPermissions(activeTabId); }, PERMISSIONS_REFRESH_MS);'), 'the 10 s permissions timer must remain');
});

await check('L4 static: Restore closes the known-dead session before retrying the start', () => {
  const from = panelSrc.indexOf('const handleRestoreTab');
  assert.ok(from >= 0, 'handleRestoreTab must exist');
  const fn = panelSrc.slice(from, panelSrc.indexOf('// (Re)connect the screencast stream', from));
  const closeAt = fn.indexOf("postLive('close', { sessionId: oldId })");
  assert.ok(closeAt >= 0, 'Restore must close the dead session on a cap error');
  const retryAt = fn.indexOf("postLive('start'", closeAt);
  assert.ok(retryAt > closeAt, 'the close must come BEFORE the retry start');
  assert.ok(fn.includes('Close this dead tab first, then restore'), 'a still-failing retry must say to close the dead tab first');
  assert.ok(fn.includes('/tab limit|close a tab first|pool/i'), 'the close-first path must trigger on tab-limit / pool-full errors');
});

// ---------------------------------------------------------------------------
// S03 L5 — one WS proxy per session (A20 L46), rewritten R3 M-1
// ---------------------------------------------------------------------------
await check('L5: a second proxy socket on one session is refused 429 (A20 L46); the first socket keeps its keep-alive until it closes', async () => {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => {
    wss.on('listening', resolve);
  });
  const workerPort = (wss.address() as AddressInfo).port;
  wss.on('connection', (ws, req) => {
    const key = new URL(req.url || '', 'http://localhost').searchParams.get('key') || '';
    assert.strictEqual(key, TEST_WORKER_KEY, 'proxy must pass the worker key to the worker');
    ws.send(JSON.stringify({ type: 'hello', sessionId: TEST_SESSION_ID, width: 1366, height: 768, paused: false }));
  });
  process.env.BROWSER_WORKER_URL = `http://127.0.0.1:${String(workerPort)}`;

  const server: Server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  let starts = 0;
  let stops = 0;
  attachLiveScreencast(server, {
    workerOpenTimeoutMs: 5000,
    startKeepAlive: () => {
      starts += 1;
      return () => {
        stops += 1;
      };
    },
  });
  const port = (server.address() as AddressInfo).port;
  const url = `http://127.0.0.1:${String(port)}${LIVE_SCREENCAST_WS_PATH}?sessionId=${TEST_SESSION_ID}&token=${TEST_SERVER_TOKEN}`;
  // SEC-H1 (Phase 2): the upgrade now requires a pairing id, and the
  // slot cap is per (ownerKey, session) — both sockets present the same
  // pairing, and the session is recorded under it, so the second socket
  // still hits the 429 cap instead of the 403 gate.
  const TEST_PAIRING = 'dddddddddddddddddddddddddddddddd';
  registerPairing(TEST_PAIRING, { claimOwnerIfNone: false }); // pass1 A07-C1
  setLiveSessionOwnerForTests(TEST_SESSION_ID, TEST_PAIRING);
  const headers = { 'x-nexus-pairing': TEST_PAIRING };
  const client1 = new WebSocket(url, { headers });
  const client2 = new WebSocket(url, { headers });
  // Attach the second socket's handlers IMMEDIATELY: its 429 refusal
  // can arrive while the first socket is still opening, and an
  // 'error' with no listener crashes the process (unhandled 'error'
  // event on the WebSocket instance).
  const client2Refused = new Promise<void>((resolve, reject) => {
    client2.once('error', (err) => {
      try {
        assert.ok(/429/.test(err.message), `the second socket must be refused with 429, got: ${err.message}`);
        resolve();
      } catch (e) {
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });
    client2.once('open', () => { reject(new Error('the second socket must NOT open under the L46 cap')); });
    setTimeout(() => { reject(new Error('the second socket neither opened nor errored')); }, 5000);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      client1.once('open', resolve);
      client1.once('error', reject);
    });
    await waitFor(() => starts === 1, 5000, 'keep-alive start');
    assert.strictEqual(starts, 1, `the first socket must start exactly one keep-alive, got ${String(starts)}`);
    // The second socket on the same session must be refused with 429
    // (A20 L46) — it never opens, so it starts no second keep-alive
    // and the panel falls back to SSE polling for that window.
    await client2Refused;
    assert.strictEqual(starts, 1, `the refused second socket must not start a second keep-alive, got ${String(starts)}`);
    assert.strictEqual(stops, 0, 'the refused second socket must not stop the first socket\'s keep-alive');
    client1.close();
    await waitFor(() => stops === 1, 5000, 'keep-alive stop');
    assert.strictEqual(stops, 1, `the keep-alive must stop exactly once when the (only) socket closes, got ${String(stops)}`);
  } finally {
    try {
      client1.close();
    } catch {
      /* already closed */
    }
    try {
      client2.close();
    } catch {
      /* already closed */
    }
    closeAllLiveScreencasts();
    await new Promise<void>((resolve) => {
      server.close(() => { resolve(); });
    });
    wss.close();
  }
});

await check('L5 static: the proxy caps WS sockets at one per session (A20 L46) and refcounts the keep-alive as defence-in-depth', () => {
  assert.ok(proxySrc.includes("acquireLiveStreamSlot(ownerKey, sessionId, 'ws')"), 'the upgrade handler must take the L46 WS slot');
  assert.ok(proxySrc.includes('429'), 'an extra WS socket must be refused with 429');
  assert.ok(proxySrc.includes('acquireSessionKeepAlive(sessionId)'), 'the worker-open handler must acquire the shared keep-alive');
  assert.ok(proxySrc.includes('sessionKeepAlives'), 'the proxy must track keep-alives per session');
  assert.ok(proxySrc.includes('refs can never'), 'the comment must say the L46 slot caps the keep-alive refcount at 1');
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
globalThis.fetch = realFetch;
if (failures.length > 0) {
  console.error(`\ntest-r3-browser: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`FAIL: ${f}`);
  process.exit(1);
} else {
  console.log(`test-r3-browser: all ${String(checks)} checks passed`);
}
