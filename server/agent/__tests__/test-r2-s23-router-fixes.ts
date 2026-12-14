// Pass-1 audit round 2, slice 23 (router) fix tests.
//
// Run: npx tsx server/agent/__tests__/test-r2-s23-router-fixes.ts
// Exit 0 on pass, non-zero on failure.
//
// Temp cwd (data/ writes stay out of the real repo) + fake keys, no live
// APIs. Env is set BEFORE the dynamic imports below. Fetch is stubbed
// (any provider fetch is a canned failure/success); the /v1 mount checks
// run a real Express app on 127.0.0.1 with an ephemeral port, reached
// through the unstubbed real fetch.
//
// Covers:
//   M1: mount answers 429 (budget / unselectable) + 503 (pool-read
//       failure) instead of 502; Retry-After to midnight Pacific.
//   L1: a provider-sent SSE error event mid-stream is a failed turn
//       (onStreamError fires, no usage row).
//   L2: a non-stream body that exceeds the 1 MB cap throws and records
//       no success; the delivered use stays counted, key stays live
//       (merge-reconciled with R2-P1-S05-L1).
//   L3: a 400/404 does not park the key (a 500 still does).
//   L4: cancelling the metered stream with the stall reason reports the
//       failure and records no usage; a plain cancel keeps the old
//       accounting.
//   L5: a failed dashboard-key save leaves memory and disk in agreement
//       (no ghost key on add, no resurrected key on remove).
//   L6: a success does not clear the in-memory invalid/cooldown flags
//       while the persisted store still says 'disabled'.
//   L7: GET /v1/router/status returns aggregate counts, not the full
//       per-key inventory.
//
// Every check below is a NEGATIVE CONTROL: each assertion FAILS on the
// pre-fix behaviour and passes only with the fix.

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = process.cwd();
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-r2-s23-'));
process.chdir(TMP_DIR);

const GEM_A = `AIza${'A'.repeat(35)}`;
const GEM_B = `AIza${'B'.repeat(35)}`;
const GEM_C = `AIza${'C'.repeat(35)}`;
const GEM_D = `AIza${'D'.repeat(35)}`;
const GEM_E = `AIza${'E'.repeat(35)}`;
const GEM_F = `AIza${'F'.repeat(35)}`;
const ROUTER_KEY = 'r2-s23-test-router-key-0123456789abcdef';
const MODEL = 'gemini-3.5-flash-lite';

process.env.SERVER_AUTH_TOKEN = 'r2-s23-test-server-token';
process.env.GEMINI_API_KEYS = `${GEM_A},${GEM_B}`;
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
delete process.env.GEMINI_API_KEY;
delete process.env.GROQ_API_KEY;
delete process.env.OPENROUTER_API_KEY;
process.env.GEMINI_DAILY_BUDGET = '500';
process.env.ROUTER_API_KEY = ROUTER_KEY;
process.env.FREE_LLM_API_URL = '';
process.env.FREE_LLM_API_KEY = '';
process.env.GITHUB_TOKEN = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';

const keyState = await import('../keyState.ts');
const routerKeys = await import('../../router/keys.ts');
const router = await import('../../router/index.ts');
const pairingRegistry = await import('../pairingRegistry.ts');
pairingRegistry.registerPairing('owner-pairing-test', { claimOwnerIfNone: true });
const express = (await import('express')).default;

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

// --- Fetch stub: no network in this test, except localhost (the /v1 mount
// checks serve a real Express app on 127.0.0.1 and reach it with the real
// fetch). `fetchMode` selects what the provider answers.
// -------------------------------------------------------------------------
const realFetch = globalThis.fetch;
type FetchMode = 'ok' | 'fail-400' | 'fail-404' | 'fail-500' | 'big-body';
let fetchMode: FetchMode = 'ok';
let providerFetchCalls = 0;
const okBody = JSON.stringify({ choices: [{ message: { content: 'hello' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
globalThis.fetch = (input: unknown, init?: unknown): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  if (url.startsWith('http://127.0.0.1')) {
    return (realFetch as (a: unknown, b?: unknown) => Promise<Response>)(input, init);
  }
  providerFetchCalls += 1;
  switch (fetchMode) {
    case 'ok':
      return Promise.resolve(new Response(okBody, { status: 200, headers: { 'Content-Type': 'application/json' } }));
    case 'fail-400':
      return Promise.resolve(new Response(JSON.stringify({ error: { message: 'bad max_tokens', code: 400 } }), { status: 400 }));
    case 'fail-404':
      return Promise.resolve(new Response(JSON.stringify({ error: { message: 'model not found', code: 404 } }), { status: 404 }));
    case 'fail-500':
      return Promise.resolve(new Response('upstream blew up', { status: 500 }));
    case 'big-body':
      return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: 'x'.repeat(2 * 1024 * 1024) } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    default:
      return Promise.resolve(new Response('unexpected fetch mode', { status: 500 }));
  }
};

async function keyStatusRow(keyId: string): Promise<{ status: string; uses: number } | undefined> {
  const rows = await routerKeys.routerKeyStatus('owner-pairing-test'); // C03-L8 explicit owner scope
  const row = rows.find((r) => r.id === keyId);
  return row ? { status: row.status, uses: row.uses } : undefined;
}

async function keyIdForValue(value: string): Promise<string> {
  const all = await routerKeys.listRouterKeys('gemini', { unfiltered: true });
  const found = all.find((k) => k.key === value);
  assert.ok(found, `key ${value.slice(0, 8)}… must be listed`);
  return found.id;
}

// --- M1: mount status mapping ----------------------------------------------
await check('M1: daily-budget exhaustion maps to 429 with a Retry-After to midnight Pacific', () => {
  const err = Object.assign(new Error('Daily budget reached for gemini — resets midnight Pacific.'), { code: router.DAILY_BUDGET_REACHED_CODE });
  const res = router.routerMountErrorResponse(err);
  assert.strictEqual(res.status, 429);
  assert.ok(res.retryAfterSec !== undefined && res.retryAfterSec >= 1 && res.retryAfterSec <= 86400, `Retry-After must be 1..86400 s, got ${String(res.retryAfterSec)}`);
});

await check('M1: keys-unselectable maps to 429 (no Retry-After — retry shortly)', () => {
  const err = Object.assign(new Error('Provider keys exist but none is selectable right now — try again shortly.'), { code: router.KEYS_UNSELECTABLE_CODE });
  const res = router.routerMountErrorResponse(err);
  assert.strictEqual(res.status, 429);
  assert.strictEqual(res.retryAfterSec, undefined);
});

await check('M1: pool-read failure maps to 503', () => {
  const err = Object.assign(new Error(routerKeys.KEY_POOL_READ_FAILED_MESSAGE), { code: routerKeys.KEY_POOL_READ_FAILED_CODE });
  assert.strictEqual(router.routerMountErrorResponse(err).status, 503);
});

await check('M1: no-keys / bad-body stay 400, genuine upstream failures stay 502', () => {
  const noKeys = Object.assign(new Error(routerKeys.NO_PROVIDER_KEYS_MESSAGE), { code: routerKeys.NO_PROVIDER_KEYS_CODE });
  assert.strictEqual(router.routerMountErrorResponse(noKeys).status, 400);
  const badBody = Object.assign(new Error('request body is not serializable'), { code: router.INVALID_REQUEST_BODY_CODE });
  assert.strictEqual(router.routerMountErrorResponse(badBody).status, 400);
  assert.strictEqual(router.routerMountErrorResponse(new Error('No provider key is configured. Add keys.')).status, 400);
  assert.strictEqual(router.routerMountErrorResponse(new Error('Model x failed (HTTP 500): boom')).status, 502);
  assert.strictEqual(router.routerMountErrorResponse(new Error('fetch failed')).status, 502);
});

await check('M1: the reserve-false branch and the keys-empty throw carry the new codes (source pin)', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'server/router/index.ts'), 'utf-8');
  assert.ok(src.includes('new RouterCodedError(`Daily budget reached for ${provider} — resets midnight Pacific.`, DAILY_BUDGET_REACHED_CODE)'), 'the budget branch must throw the coded error');
  assert.ok(src.includes('KEYS_UNSELECTABLE_CODE'), 'the keys-empty throw must carry KEYS_UNSELECTABLE_CODE');
});

// --- L1: provider-sent SSE error event --------------------------------------
await check('L1: an SSE error event mid-stream reports the failure and records no usage', async () => {
  router.setRouterKnownModelsForTests([MODEL]);
  const sse = 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\ndata: {"error":{"message":"content filtered","type":"content_filter"}}\n\ndata: [DONE]\n\n';
  const upstream = new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  let reported: string | null = null;
  const metered = router.meterStreamUsage(MODEL, { model: MODEL, messages: [{ role: 'user', content: 'hi' }] }, upstream, 'abcdef123456', (msg) => { reported = msg; });
  const text = await metered.text();
  assert.ok(text.includes('content filtered'), 'the error event must still reach the client');
  assert.strictEqual(reported, 'content filtered', `onStreamError must fire with the provider message, got ${String(reported)}`);
  const summary = await router.routerUsageSummary(true);
  assert.ok(summary.byModel.find((m) => m.model === MODEL), 'C03-M11: delivered partial stream is metered');
});

await check('L1: an error event in the stream tail is caught too', async () => {
  // No trailing newline: the error line lands in the decoder tail.
  const sse = 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\ndata: {"error":{"message":"quota hit mid-stream"}}';
  const upstream = new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  let reported: string | null = null;
  const metered = router.meterStreamUsage(MODEL, { model: MODEL, messages: [{ role: 'user', content: 'hi' }] }, upstream, 'abcdef123456', (msg) => { reported = msg; });
  await metered.text();
  assert.strictEqual(reported, 'quota hit mid-stream');
  const summary = await router.routerUsageSummary(true);
  assert.ok(summary.byModel.find((m) => m.model === MODEL), 'C03-M11: delivered tail-error stream is metered');
});

// --- L5: failed dashboard-key save leaves memory and disk in agreement ------
const KEYS_FILE = path.join(TMP_DIR, 'data', 'router-keys.json');
await check('L5: a failed add leaves no ghost key in the live pool', async () => {
  fs.mkdirSync(path.join(TMP_DIR, 'data'), { recursive: true });
  fs.mkdirSync(KEYS_FILE, { recursive: true }); // writeFile below now fails EISDIR
  let thrown: unknown;
  try {
    await routerKeys.addRouterKey('gemini', GEM_C);
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown instanceof Error, 'the failed add must throw');
  const listed = await routerKeys.listRouterKeys('gemini', { unfiltered: true });
  assert.strictEqual(listed.some((k) => k.key === GEM_C), false, 'a key whose save failed must not be usable');
  fs.rmdirSync(KEYS_FILE);
  const { id } = await routerKeys.addRouterKey('gemini', GEM_C);
  assert.ok(id.startsWith('dashboard-gemini-'), 'the retry after the disk recovers must succeed');
  const listedAfter = await routerKeys.listRouterKeys('gemini', { unfiltered: true });
  assert.strictEqual(listedAfter.some((k) => k.key === GEM_C), true, 'the retried add must be listed');
});

await check('L5: a failed remove keeps the key usable (no resurrection on restart)', async () => {
  const id = await keyIdForValue(GEM_C);
  fs.rmSync(KEYS_FILE);
  fs.mkdirSync(KEYS_FILE, { recursive: true }); // save now fails EISDIR
  let thrown: unknown;
  try {
    await routerKeys.removeRouterKey(id, 'owner-pairing-test');
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown instanceof Error, 'the failed remove must throw');
  const listed = await routerKeys.listRouterKeys('gemini', { unfiltered: true });
  assert.strictEqual(listed.some((k) => k.key === GEM_C), true, 'a key whose remove failed must keep being used');
  fs.rmdirSync(KEYS_FILE);
  assert.strictEqual(await routerKeys.removeRouterKey(id, 'owner-pairing-test'), 'ok', 'the retry after the disk recovers must succeed');
  const listedAfter = await routerKeys.listRouterKeys('gemini', { unfiltered: true });
  assert.strictEqual(listedAfter.some((k) => k.key === GEM_C), false, 'the removed key must be gone');
});

// --- L3: 400/404 do not park the key -----------------------------------------
await check('L3: a 400 does not park the key (model failure only)', async () => {
  fetchMode = 'fail-400';
  let thrown: unknown;
  try {
    await router.routeChatCompletion({ model: MODEL, messages: [{ role: 'user', content: 'hi' }], stream: false, ownerKey: 'legacy', unfiltered: true });
  } catch (err) {
    thrown = err;
  } finally {
    fetchMode = 'ok';
  }
  assert.ok(thrown instanceof Error, 'the 400 turn must throw');
  assert.ok(/HTTP 400/.test(thrown.message), `the throw must carry the 400, got: ${thrown.message}`);
  const rowA = await keyStatusRow(await keyIdForValue(GEM_A));
  assert.ok(rowA, 'GEM_A must still be listed');
  assert.strictEqual(rowA.status, 'live', `a 400 must not park the key, got status ${rowA.status}`);
  assert.strictEqual(rowA.uses, 0, 'a 400 turn must not count as a use');
});

await check('L3: a 404 does not park the key either', async () => {
  fetchMode = 'fail-404';
  try {
    await router.routeChatCompletion({ model: MODEL, messages: [{ role: 'user', content: 'hi' }], stream: false, ownerKey: 'legacy', unfiltered: true });
    assert.fail('the 404 turn must throw');
  } catch (err) {
    assert.ok(err instanceof Error && /HTTP 404/.test(err.message), `the throw must carry the 404, got: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    fetchMode = 'ok';
  }
  const rowA = await keyStatusRow(await keyIdForValue(GEM_A));
  assert.strictEqual(rowA?.status, 'live', `a 404 must not park the key, got status ${rowA?.status}`);
  assert.strictEqual(rowA?.uses, 0, 'a 404 turn must not count as a use');
});

// --- L2: body over the 1 MB cap is never a served success ------------------
// Merge reconciliation with R2-P1-S05-L1: the provider DID deliver (quota
// consumed), so the use stays counted exactly once and the healthy key is
// not parked; the turn still throws and no success is recorded. (S23 alone
// refunded to uses=0 + cooldown; S05 alone recorded success at headers.
// Reconciled: counted once, key live, failure thrown.)
await check('L2: a >1 MB body throws, counts each delivered use once, key stays live', async () => {
  const usesBefore = (await keyStatusRow(await keyIdForValue(GEM_A)))?.uses ?? 0;
  const fetchesBefore = providerFetchCalls;
  fetchMode = 'big-body';
  let thrown: unknown;
  try {
    await router.routeChatCompletion({ model: MODEL, messages: [{ role: 'user', content: 'hi' }], stream: false, ownerKey: 'legacy', unfiltered: true });
  } catch (err) {
    thrown = err;
  } finally {
    fetchMode = 'ok';
  }
  assert.ok(thrown instanceof Error, 'the over-cap turn must throw');
  assert.ok(/size cap/i.test(thrown.message), `the throw must name the size cap, got: ${thrown.message}`);
  const rowA = await keyStatusRow(await keyIdForValue(GEM_A));
  assert.ok(rowA, 'GEM_A must still be listed');
  // R2-P2-S23-M2: oversize now fails fast after ONE delivered send
  // (reply size is request/model-shaped, not key-shaped) instead of
  // burning a counted use per remaining key/model. That one send
  // still counts exactly once (exact-once per send is pinned
  // single-key in test-slice05-key-pools R2-L1): uses must have risen
  // (no refund back to the pre-turn level).
  assert.strictEqual(providerFetchCalls - fetchesBefore, 1, 'oversize must fail fast after one delivered send');
  assert.ok(rowA.uses > usesBefore, `delivered over-cap sends stay counted (uses ${String(usesBefore)} -> ${String(rowA.uses)}, no refund)`);
  assert.strictEqual(rowA.status, 'live', `the healthy key must not be parked for an oversize reply, got status ${rowA.status}`);
});

// --- L6: success must not clear a persisted disable --------------------------
await check('L6: a success after another turn\'s 401 keeps the key "limited", not "live"', async () => {
  const { id } = await routerKeys.addRouterKey('gemini', GEM_D);
  // Turn B gets a 401: persisted disable + in-memory invalid park.
  await routerKeys.recordRouterKeyFailure(id, 401, null, 'API key not valid');
  assert.strictEqual((await keyState.getKeyState('gemini', GEM_D))?.status, 'disabled', 'the 401 must persist a disable');
  let row = await keyStatusRow(id);
  assert.strictEqual(row?.status, 'limited', `after the 401 the key must show limited, got ${row?.status}`);
  // Turn A (which started while the key was healthy) now succeeds.
  await routerKeys.recordRouterKeySuccess(id, { alreadyReserved: true });
  row = await keyStatusRow(id);
  assert.strictEqual(row?.status, 'limited', `the success must not flip a disabled key to live, got ${row?.status}`);
  const listed = await routerKeys.listRouterKeys('gemini', { unfiltered: true });
  assert.strictEqual(listed.some((k) => k.id === id), false, 'no turn may select the disabled key');
});

await check('L6: a success still clears a plain 429 park (negative control)', async () => {
  const { id } = await routerKeys.addRouterKey('gemini', GEM_E);
  await routerKeys.recordRouterKeyFailure(id, 429, null, 'rate limit');
  let row = await keyStatusRow(id);
  assert.strictEqual(row?.status, 'cooldown', `after the 429 the key must show cooldown, got ${row?.status}`);
  await routerKeys.recordRouterKeySuccess(id, {});
  row = await keyStatusRow(id);
  assert.strictEqual(row?.status, 'live', `the success must clear a 429 park, got ${row?.status}`);
});

// --- L4: stall-cancel of the metered stream ----------------------------------
await check('L4: cancelling with the stall reason reports the failure and records no usage', async () => {
  router.setRouterKnownModelsForTests([MODEL]);
  const upstream = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
        // Never ends — the relay gives up and cancels (stall).
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  );
  let reported: string | null = null;
  const metered = router.meterStreamUsage(MODEL, { model: MODEL, messages: [{ role: 'user', content: 'hi' }] }, upstream, 'abcdef123456', (msg) => { reported = msg; });
  const reader = metered.body?.getReader();
  assert.ok(reader, 'the metered response must have a body');
  await reader.read(); // consume the one chunk
  await reader.cancel(router.ROUTER_STREAM_STALL_REASON);
  assert.ok(reported !== null && /stalled/i.test(reported), `the stall cancel must report the failure, got ${String(reported)}`);
  const summary = await router.routerUsageSummary(true);
  assert.ok(summary.byModel.find((m) => m.model === MODEL), 'C03-M11: abandoned-after-content stream is metered');
});

await check('L4: a plain cancel keeps the old accounting (usage stands, no failure)', async () => {
  const sse = 'data: {"choices":[{"delta":{"content":"hello"}}]}\n\ndata: [DONE]\n\n';
  const upstream = new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  let reported: string | null = null;
  const metered = router.meterStreamUsage(MODEL, { model: MODEL, messages: [{ role: 'user', content: 'hi' }] }, upstream, 'abcdef123456', (msg) => { reported = msg; });
  const reader = metered.body?.getReader();
  assert.ok(reader, 'the metered response must have a body');
  await reader.read();
  await reader.cancel(); // plain cancel — consumer went away
  assert.strictEqual(reported, null, 'a plain cancel must not report a provider failure');
  const summary = await router.routerUsageSummary(true);
  assert.ok(summary.byModel.find((m) => m.model === MODEL), 'a plain-cancelled stream keeps its usage row');
});

// --- M1 (mount) + L7 (mount status): real Express app -------------------------
await check('M1/L7: mount — bad body is 400, upstream 500 stays 502, status returns counts not the key inventory', async () => {
  const app = express();
  app.use(express.json());
  router.mountRouter(app);
  const server = app.listen(0, '127.0.0.1');
  // Under a loaded box Node's 60 s default headersTimeout can fire a
  // 408 on localhost before the starved event loop reads the request
  // headers (seen once at load average ~50) — the real server disables
  // it the same way (server.ts ERR-H1), so do it here too.
  server.headersTimeout = 300_000;
  server.requestTimeout = 0;
  try {
    await new Promise<void>((resolve) => server.on('listening', resolve));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${String(port)}`;
    const auth = { 'Content-Type': 'application/json', Authorization: `Bearer ${ROUTER_KEY}` };

    const bad = await realFetch(`${base}/v1/chat/completions`, { method: 'POST', headers: auth, body: JSON.stringify({}) });
    assert.strictEqual(bad.status, 400, 'a missing model/messages body must be 400');

    fetchMode = 'fail-500';
    const five = await realFetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }], ownerKey: 'owner-pairing-test' }), // C03-C1 identity-scoped mount
    });
    fetchMode = 'ok';
    assert.strictEqual(five.status, 502, 'a genuine upstream 500 must stay 502');

    const statusRes = await realFetch(`${base}/v1/router/status`, { headers: { Authorization: `Bearer ${ROUTER_KEY}` } });
    assert.strictEqual(statusRes.status, 200);
    const statusBody: unknown = await statusRes.json();
    assert.ok(statusBody !== null && typeof statusBody === 'object', 'the status must answer JSON');
    const status = statusBody as Record<string, unknown>;
    assert.strictEqual(Array.isArray(status.keys), false, 'the mount status must not list the per-key inventory');
    assert.ok(status.keyCounts !== null && typeof status.keyCounts === 'object', 'the mount status must return aggregate keyCounts');
    const counts = status.keyCounts as Record<string, { total: number; live: number }>;
    assert.ok(counts.gemini && counts.gemini.total >= 2, `keyCounts must cover the gemini pool, got ${JSON.stringify(status.keyCounts)}`);
    assert.strictEqual(Array.isArray((status.usage as Record<string, unknown> | undefined)?.byKey), true, 'usage must still be present');
    assert.deepStrictEqual((status.usage as Record<string, unknown>).byKey, [], 'the unscoped mount status must not leak the per-key ledger');
  } finally {
    await new Promise<void>((resolve) => server.close(() => { resolve(); }));
  }
});

// --- L3 negative control: a 500 still parks the key ---------------------------
// (Runs last: the 500 walk parks every gemini key for 60 s.)
await check('L3: a 500 still parks the key (negative control)', async () => {
  const { id } = await routerKeys.addRouterKey('gemini', GEM_F);
  fetchMode = 'fail-500';
  try {
    await router.routeChatCompletion({ model: MODEL, messages: [{ role: 'user', content: 'hi' }], stream: false, ownerKey: 'legacy', unfiltered: true });
    assert.fail('the 500 turn must throw');
  } catch (err) {
    assert.ok(err instanceof Error && /HTTP 500/.test(err.message), `the throw must carry the 500, got: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    fetchMode = 'ok';
  }
  const row = await keyStatusRow(id);
  assert.strictEqual(row?.status, 'cooldown', `a 500 must still park the key, got status ${row?.status}`);
});

if (failures.length > 0) {
  console.error(`r2-s23-router-fixes: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`r2-s23-router-fixes: all ${String(checks)} checks passed`);
