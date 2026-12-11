// Browser-parity Phase 2 — navigation: back / forward / reload tools,
// history route, session-gone signal, background-tab keep-alive.
//
// Run: npx tsx server/agent/__tests__/test-browser-navigation.ts
// Exit 0 on pass, non-zero on failure.
//
// No live worker needed: global fetch is stubbed for the worker's
// /api/live/:id/history and /api/live/:id/action endpoints. The
// keep-alive registry is tested with a fake touch (no fetch at all).
//
// Cases:
//   getLiveHistory — returns url + canGoBack/canGoForward from the stub.
//   getLiveHistory on a gone session — throws a 404 and
//     isWorkerSessionGoneError(err) is true (the panel's Restore signal).
//   liveAction back/forward/reload — posts the right verb; back at the
//     start is navigated:false (a no-op, not an error); reload re-fetches.
//   Tool definitions — browser_back / browser_forward / browser_reload
//     exist in serverTools, each with a `tab` parameter.
//   CORE_TOOL_NAMES — contains all three; size is 102 (100 before run_tests/run_build).
//   executeNexusTool browser_back/forward/reload — drives the active
//     tab via the stub, syncs the tab URL, says plainly where it landed;
//     no tabs -> clear error; unknown tab number -> clear error.
//   registerLiveTabs — one touch per new id, re-reporting starts none;
//     stopAll stops every touch; entries the client stops reporting
//     expire (sweep) and are stopped — bounded, never 24/7.
//   Static — BROWSER_DRIVE_TOOLS (apiOrchestrator) includes the three
//     new tools (12-action drive cap applies to them); server.ts has the
//     /history + /keepalive routes and the sessionGone error flag.

import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(
  cond: () => boolean,
  timeoutMs = 5000,
  label = 'condition',
): Promise<void> {
  const started = Date.now();
  while (!cond()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await sleep(10);
  }
}

// Fake credentials — never real values.
const TEST_WORKER_KEY = 'fake-worker-key-for-tests-only';

// Env is read at call time by browserWorker (getWorkerConfig) — set it
// before the imports.
process.env.BROWSER_WORKER_URL = 'http://127.0.0.1:1';
process.env.BROWSER_WORKER_KEY = TEST_WORKER_KEY;

const {
  getLiveHistory,
  liveAction,
  isWorkerSessionGoneError,
} = await import('../browserWorker.ts');
const {
  registerLiveTabs,
  liveKeepAliveCount,
  stopAllLiveKeepAlive,
} = await import('../liveKeepAlive.ts');
const { nexusTools, executeNexusTool } = await import('../nexusTools.ts');
const { CORE_TOOL_NAMES } = await import('../geminiService.ts');

// ---------------------------------------------------------------------------
// Fetch stub (worker /api/live/:id/history + /api/live/:id/action)
// ---------------------------------------------------------------------------
interface StubAction {
  action: string;
  url?: string;
}

function stubActionResult(action: string, sessionId: string): Record<string, unknown> {
  if (action === 'back') {
    return { ok: true, sessionId, url: 'https://a.example/page-a', navigated: true, canGoBack: false, canGoForward: true };
  }
  if (action === 'forward') {
    // At the latest page: a no-op, not an error.
    return { ok: true, sessionId, url: 'https://a.example/page-b', navigated: false, canGoBack: true, canGoForward: false };
  }
  if (action === 'reload') {
    return { ok: true, sessionId, url: 'https://a.example/page-b', navigated: true, canGoBack: true, canGoForward: false };
  }
  if (action === 'goto') {
    return { ok: true, sessionId, url: 'https://a.example/page-b', navigated: true, canGoBack: true, canGoForward: false };
  }
  return { ok: false, error: `unknown action: ${action}` };
}

globalThis.fetch = (input: unknown, init?: { body?: unknown }): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const match = url.match(/\/api\/live\/([^/]+)\/(history|action)$/);
  if (!match) {
    return Promise.resolve(new Response('not found (test stub)', { status: 404 }));
  }
  const sessionId = decodeURIComponent(match[1]);
  const endpoint = match[2];
  if (endpoint === 'history') {
    if (sessionId === 'gone-session') {
      return Promise.resolve(new Response(JSON.stringify({ ok: false, error: 'live session not found' }), { status: 404, headers: { 'Content-Type': 'application/json' } }));
    }
    return Promise.resolve(new Response(JSON.stringify({
      ok: true, sessionId, url: 'https://a.example/page-b', canGoBack: true, canGoForward: false,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  // action
  let parsed: StubAction = { action: '' };
  try {
    const bodyText = typeof init?.body === 'string' ? init.body : '{}';
    parsed = JSON.parse(bodyText) as StubAction;
  } catch {
    parsed = { action: '' };
  }
  const result = stubActionResult(parsed.action, sessionId);
  if (result.ok === false) {
    return Promise.resolve(new Response(JSON.stringify(result), { status: 500, headers: { 'Content-Type': 'application/json' } }));
  }
  return Promise.resolve(new Response(JSON.stringify(result), { status: 200, headers: { 'Content-Type': 'application/json' } }));
};

// ---------------------------------------------------------------------------
// getLiveHistory + session-gone signal
// ---------------------------------------------------------------------------
await check('getLiveHistory: returns url + canGoBack/canGoForward', async () => {
  const history = await getLiveHistory('s1');
  assert.strictEqual(history.sessionId, 's1');
  assert.strictEqual(history.url, 'https://a.example/page-b');
  assert.strictEqual(history.canGoBack, true);
  assert.strictEqual(history.canGoForward, false);
});

await check('getLiveHistory: gone session throws a 404 (session-gone signal)', async () => {
  let caught: unknown = null;
  try {
    await getLiveHistory('gone-session');
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'getLiveHistory must throw for a gone session');
  assert.strictEqual(isWorkerSessionGoneError(caught), true, 'the thrown error must be a session-gone (404) error');
});

await check('isWorkerSessionGoneError: only 404s count', () => {
  assert.strictEqual(isWorkerSessionGoneError(new Error('boom')), false);
  const notFound = new Error('live session not found') as Error & { status?: number };
  notFound.status = 404;
  assert.strictEqual(isWorkerSessionGoneError(notFound), true);
});

// ---------------------------------------------------------------------------
// liveAction back / forward / reload
// ---------------------------------------------------------------------------
await check('liveAction back: posts the verb, returns navigated + new url', async () => {
  const result = await liveAction('s1', 'back', {}) as Record<string, unknown>;
  assert.strictEqual(result.navigated, true);
  assert.strictEqual(result.url, 'https://a.example/page-a');
  assert.strictEqual(result.canGoBack, false);
  assert.strictEqual(result.canGoForward, true);
});

await check('liveAction forward at the latest page: navigated:false, no error', async () => {
  const result = await liveAction('s1', 'forward', {}) as Record<string, unknown>;
  assert.strictEqual(result.navigated, false);
  assert.strictEqual(result.url, 'https://a.example/page-b');
});

await check('liveAction reload: re-fetches the same page, navigated:true', async () => {
  const result = await liveAction('s1', 'reload', {}) as Record<string, unknown>;
  assert.strictEqual(result.navigated, true);
  assert.strictEqual(result.url, 'https://a.example/page-b');
});

await check('liveAction unknown verb: throws', async () => {
  let caught: unknown = null;
  try {
    await liveAction('s1', 'teleport', {});
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'an unknown action verb must throw');
});

// ---------------------------------------------------------------------------
// Tool definitions + CORE_TOOL_NAMES
// ---------------------------------------------------------------------------
await check('nexusTools: browser_back/forward/reload exist, each with a tab param', () => {
  for (const name of ['browser_back', 'browser_forward', 'browser_reload']) {
    const tool = nexusTools.find((t) => t.name === name);
    assert.ok(tool, `nexusTools must define ${name}`);
    const props = tool.parameters?.properties as Record<string, unknown> | undefined;
    assert.ok(props && 'tab' in props, `${name} must accept a tab argument`);
  }
});

await check('CORE_TOOL_NAMES: contains the three nav tools; size is 102', () => {
  for (const name of ['browser_back', 'browser_forward', 'browser_reload']) {
    assert.ok(CORE_TOOL_NAMES.has(name), `CORE_TOOL_NAMES must include ${name}`);
  }
  assert.strictEqual(CORE_TOOL_NAMES.size, 102, `CORE_TOOL_NAMES must be 102, got ${String(CORE_TOOL_NAMES.size)}`);
});

// ---------------------------------------------------------------------------
// executeNexusTool browser_back / forward / reload
// ---------------------------------------------------------------------------
function navCtx(): { liveSessions: { id: string; url?: string }[]; liveSessionId: string; liveSessionUrl: string } {
  return {
    liveSessions: [{ id: 's1', url: 'https://a.example/page-b' }],
    liveSessionId: 's1',
    liveSessionUrl: 'https://a.example/page-b',
  };
}

await check('browser_back: drives the active tab, syncs its URL', async () => {
  const ctx = navCtx();
  const result = await executeNexusTool('browser_back', {}, ctx);
  assert.strictEqual(result.error, undefined, `browser_back must not error, got: ${String(result.error)}`);
  assert.strictEqual(result.success, true);
  assert.ok(typeof result.message === 'string' && /Went back/.test(result.message), `message must say where it went back to, got: ${String(result.message)}`);
  assert.strictEqual(result.liveSessionUrl, 'https://a.example/page-a');
  assert.strictEqual(ctx.liveSessions[0].url, 'https://a.example/page-a');
});

await check('browser_forward at the latest page: success, "already at the latest page"', async () => {
  const ctx = navCtx();
  const result = await executeNexusTool('browser_forward', {}, ctx);
  assert.strictEqual(result.error, undefined);
  assert.strictEqual(result.success, true);
  assert.ok(typeof result.message === 'string' && /already at the latest page/.test(result.message), `message must name the bound, got: ${String(result.message)}`);
});

await check('browser_reload: success, "Reloaded"', async () => {
  const ctx = navCtx();
  const result = await executeNexusTool('browser_reload', {}, ctx);
  assert.strictEqual(result.error, undefined);
  assert.strictEqual(result.success, true);
  assert.ok(typeof result.message === 'string' && /Reloaded/.test(result.message), `message must say Reloaded, got: ${String(result.message)}`);
});

await check('browser_back with no tabs: clear "no live browser session" error', async () => {
  const result = await executeNexusTool('browser_back', {}, { liveSessions: [] });
  assert.ok(typeof result.error === 'string' && /No live browser session/.test(result.error), `must name the missing session, got: ${String(result.error)}`);
});

await check('browser_back with tab "2" when only 1 is open: clear error naming the tabs', async () => {
  const ctx = navCtx();
  const result = await executeNexusTool('browser_back', { tab: '2' }, ctx);
  assert.ok(typeof result.error === 'string' && /There is no live browser tab 2/.test(result.error), `must name the missing tab, got: ${String(result.error)}`);
});

// ---------------------------------------------------------------------------
// Background-tab keep-alive registry (fake touch — no fetch)
// ---------------------------------------------------------------------------
await check('registerLiveTabs: one touch per new id, re-reporting starts none', () => {
  stopAllLiveKeepAlive();
  const starts: string[] = [];
  const stops: string[] = [];
  const fakeTouch = (id: string): (() => void) => {
    starts.push(id);
    return () => { stops.push(id); };
  };
  assert.strictEqual(registerLiveTabs(['a', 'b'], { touch: fakeTouch }), 2);
  assert.deepStrictEqual(starts, ['a', 'b']);
  assert.strictEqual(registerLiveTabs(['a', 'b'], { touch: fakeTouch }), 2);
  assert.deepStrictEqual(starts, ['a', 'b'], 're-reporting must not start a second touch');
  // R2-P2-S08-L4: returns the caller's ACCEPTED count (b already
  // registered + c new = 2), not the global registry size.
  assert.strictEqual(registerLiveTabs(['b', 'c'], { touch: fakeTouch }), 2);
  assert.deepStrictEqual(starts, ['a', 'b', 'c']);
  assert.strictEqual(liveKeepAliveCount(), 3);
  stopAllLiveKeepAlive();
  assert.deepStrictEqual(stops.sort(), ['a', 'b', 'c']);
  assert.strictEqual(liveKeepAliveCount(), 0);
});

await check('registerLiveTabs: entries the client stops reporting expire and stop', async () => {
  stopAllLiveKeepAlive();
  const stops: string[] = [];
  const fakeTouch = (id: string): (() => void) => () => { stops.push(id); };
  registerLiveTabs(['x'], { touch: fakeTouch, staleAfterMs: 50, sweepIntervalMs: 20 });
  assert.strictEqual(liveKeepAliveCount(), 1);
  await waitFor(() => liveKeepAliveCount() === 0, 3000, 'stale entry to expire');
  assert.deepStrictEqual(stops, ['x'], 'the expired entry must be stopped');
  stopAllLiveKeepAlive();
});

await check('registerLiveTabs: empty report accepts none, registry unchanged', () => {
  stopAllLiveKeepAlive();
  const fakeTouch = (): (() => void) => () => {};
  registerLiveTabs(['a'], { touch: fakeTouch });
  // R2-P2-S08-L4: accepted-count semantics — an empty report accepts
  // 0 (the route must not claim tabs it did not register).
  assert.strictEqual(registerLiveTabs([], { touch: fakeTouch }), 0);
  assert.strictEqual(liveKeepAliveCount(), 1);
  stopAllLiveKeepAlive();
});

// ---------------------------------------------------------------------------
// Static wiring checks
// ---------------------------------------------------------------------------
const HERE = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(HERE, '..', '..', '..');
await check('BROWSER_DRIVE_TOOLS includes the three nav tools (drive cap applies)', () => {
  const src = readFileSync(path.join(repoRoot, 'server', 'agent', 'apiOrchestrator.ts'), 'utf8');
  const match = src.match(/const BROWSER_DRIVE_TOOLS = new Set\(\[([^\]]+)\]\)/);
  assert.ok(match, 'BROWSER_DRIVE_TOOLS set not found in apiOrchestrator.ts');
  for (const name of ['browser_back', 'browser_forward', 'browser_reload']) {
    assert.ok(match[1].includes(`'${name}'`), `BROWSER_DRIVE_TOOLS must include ${name}`);
  }
});

await check('server.ts: /history + /keepalive routes exist, sessionGone flag sent', () => {
  const src = readFileSync(path.join(repoRoot, 'server.ts'), 'utf8');
  assert.ok(src.includes("app.get('/api/browser/live/history'"), 'GET /api/browser/live/history route missing');
  assert.ok(src.includes("app.post('/api/browser/live/keepalive'"), 'POST /api/browser/live/keepalive route missing');
  assert.ok(src.includes('sessionGone: true'), 'sessionGone flag missing from the live error JSONs');
  assert.ok(src.includes('getLiveHistory'), 'server.ts must use getLiveHistory');
  assert.ok(src.includes('registerLiveTabs'), 'server.ts must use registerLiveTabs');
  // R1 M2: both routes' owner checks, each sliced tight at the NEXT
  // route — history refuses a foreign session with 403; keepalive
  // drops foreign ids (it never 403s, it filters).
  const historyFrom = src.indexOf("app.get('/api/browser/live/history'");
  const historyTo = src.indexOf("app.post('/api/browser/live/keepalive'", historyFrom);
  assert.ok(historyFrom >= 0 && historyTo > historyFrom, 'cannot slice the /history handler');
  const historyHandler = src.slice(historyFrom, historyTo);
  assert.ok(historyHandler.includes('canAccessLiveSession(sessionId, ownerKeyForPairing(resolvePairingId(req)))'), '/history must check the session owner (S18-H8)');
  assert.ok(historyHandler.includes('belongs to another browser'), '/history must refuse a foreign session with 403');
  const keepaliveFrom = src.indexOf("app.post('/api/browser/live/keepalive'");
  const keepaliveTo = src.indexOf("app.post('/api/browser/live/find'", keepaliveFrom);
  assert.ok(keepaliveFrom >= 0 && keepaliveTo > keepaliveFrom, 'cannot slice the /keepalive handler');
  const keepaliveHandler = src.slice(keepaliveFrom, keepaliveTo);
  assert.ok(keepaliveHandler.includes('canAccessLiveSession(id, owner)'), '/keepalive must filter ids through the owner check (S18-H8)');
  assert.ok(keepaliveHandler.includes('keptAlive: registerLiveTabs(ownIds, { ownerKey: owner })'), '/keepalive must count only the caller\u2019s own tabs');
});

// ---------------------------------------------------------------------------
if (failures.length > 0) {
  console.error(`\n${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`FAIL ${f}`);
  process.exit(1);
}
console.log(`${String(checks)}/${String(checks)} checks passed`);
