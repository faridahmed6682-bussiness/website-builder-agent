// Pass-2 audit round 2, slice 23 (router) fix tests.
//
// Run: npx tsx server/agent/__tests__/test-r2p2-s23-router-fixes.ts
// Exit 0 on pass, non-zero on failure.
//
// Temp cwd (data/ writes stay out of the real repo) + fake keys, no live
// APIs. Env is set BEFORE the dynamic imports below; fetch is stubbed.
//
// Covers:
//   M1: a non-serializable request body refunds its daily-use
//       reservation (no phantom counted use, no provider call).
//   M2: an oversize (>1 MB) non-stream reply fails fast after ONE
//       delivered send (counted once, key live), coded
//       RESPONSE_TOO_LARGE -> mount 413, not a failover burn + 502.
//   L1: routerKeyStatus overlays persisted state for router-pool keys
//       (a store-disabled key shows limited, not live).
//   L2: keys configured but none selectable at the gate answers
//       KEYS_UNSELECTABLE (429), not NO_PROVIDER_KEYS (400); the
//       no-live-model throw is coded -> 503.
//   L3: a non-stream HTTP 200 with an error body and no choices fails
//       over (refund + next key) instead of recording a success.
//   L4: the metered stream caps total bytes and honours backpressure
//       (pull-based: a slow consumer does not drain the upstream).
//   L5: saveDashboardKeys writes atomically (tmp + rename, 0600, no
//       tmp leftovers).
//
// Every check is a NEGATIVE CONTROL: it fails on the pre-fix behaviour.

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = process.cwd();
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-r2p2-s23-'));
process.chdir(TMP_DIR);

const GEM_A = `AIza${'A'.repeat(35)}`;
const GEM_B = `AIza${'B'.repeat(35)}`;
const GEM_C = `AIza${'C'.repeat(35)}`;
const GEM_D = `AIza${'D'.repeat(35)}`;
const MODEL = 'gemini-3.5-flash-lite';

process.env.SERVER_AUTH_TOKEN = 'r2p2-s23-test-server-token';
process.env.GEMINI_API_KEYS = `${GEM_A},${GEM_B}`;
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
delete process.env.GEMINI_API_KEY;
delete process.env.GROQ_API_KEY;
delete process.env.OPENROUTER_API_KEY;
process.env.GEMINI_DAILY_BUDGET = '500';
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
const { registerPairing } = await import('../pairingRegistry.ts');
// Env keys are owner-pool only (Pass1): route as registered owner.
registerPairing('s23-router-owner');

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

type FetchMode = 'ok' | 'big-body' | 'error-body-then-ok';
let fetchMode: FetchMode = 'ok';
let providerFetchCalls = 0;
let errorBodyServed = false;
const okBody = JSON.stringify({ choices: [{ message: { content: 'hello' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
globalThis.fetch = ((): Promise<Response> => {
  providerFetchCalls += 1;
  switch (fetchMode) {
    case 'big-body':
      return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: 'x'.repeat(2 * 1024 * 1024) } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    case 'error-body-then-ok':
      if (!errorBodyServed) {
        errorBodyServed = true;
        return Promise.resolve(new Response(JSON.stringify({ error: { message: 'provider exploded politely', code: 500 } }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      return Promise.resolve(new Response(okBody, { status: 200, headers: { 'Content-Type': 'application/json' } }));
    default:
      return Promise.resolve(new Response(okBody, { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
}) as typeof fetch;

async function usesTodayOf(value: string): Promise<number> {
  return (await keyState.getKeyState('gemini', value))?.usesToday ?? 0;
}
function codeOf(err: unknown): unknown {
  return err !== null && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
}

// --- M1: non-serializable body must not burn a counted use ------------------
await check('M1: a circular request body refunds the reservation (no phantom use, no fetch)', async () => {
  const circular: Record<string, unknown> = { role: 'user', content: 'hi' };
  circular.self = circular;
  const fetchesBefore = providerFetchCalls;
  let thrown: unknown;
  try {
    await router.routeChatCompletion({ model: MODEL, messages: [circular], stream: false, ownerKey: 's23-router-owner' });
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown instanceof Error, 'the circular-body turn must throw');
  assert.strictEqual(codeOf(thrown), router.INVALID_REQUEST_BODY_CODE, 'the throw must keep the INVALID_REQUEST_BODY code');
  assert.strictEqual(providerFetchCalls, fetchesBefore, 'no provider call may be made for a client-bug body');
  assert.strictEqual(await usesTodayOf(GEM_A), 0, 'GEM_A must not keep a phantom counted use');
  assert.strictEqual(await usesTodayOf(GEM_B), 0, 'GEM_B must not keep a phantom counted use');
});

// --- L3: HTTP 200 with an error body fails over -----------------------------
await check('L3: a 200 error body (no choices) refunds and fails over to the next key', async () => {
  fetchMode = 'error-body-then-ok';
  errorBodyServed = false;
  const fetchesBefore = providerFetchCalls;
  try {
    const result = await router.routeChatCompletion({ model: MODEL, messages: [{ role: 'user', content: 'hi' }], stream: false, ownerKey: 's23-router-owner' });
    const text = await result.response.text();
    assert.ok(text.includes('hello'), `the failover reply must be the healthy body, got: ${text.slice(0, 120)}`);
  } finally {
    fetchMode = 'ok';
  }
  assert.strictEqual(providerFetchCalls - fetchesBefore, 2, 'the error body must fail over exactly once to the next key');
  assert.strictEqual(await usesTodayOf(GEM_A), 0, 'the error-body send must be refunded, not counted as served');
  assert.strictEqual(await usesTodayOf(GEM_B), 1, 'the healthy failover send counts once');
});

// --- M2: oversize reply fails fast, counted once, coded ---------------------
await check('M2: an oversize reply makes exactly one delivered send and throws coded RESPONSE_TOO_LARGE', async () => {
  const usesBefore = (await usesTodayOf(GEM_A)) + (await usesTodayOf(GEM_B));
  const fetchesBefore = providerFetchCalls;
  fetchMode = 'big-body';
  let thrown: unknown;
  try {
    await router.routeChatCompletion({ model: MODEL, messages: [{ role: 'user', content: 'hi' }], stream: false, ownerKey: 's23-router-owner' });
  } catch (err) {
    thrown = err;
  } finally {
    fetchMode = 'ok';
  }
  assert.ok(thrown instanceof Error && /size cap/i.test(thrown.message), `the throw must name the size cap, got: ${thrown instanceof Error ? thrown.message : String(thrown)}`);
  assert.strictEqual(codeOf(thrown), router.RESPONSE_TOO_LARGE_CODE, 'the oversize throw must carry RESPONSE_TOO_LARGE');
  assert.strictEqual(providerFetchCalls - fetchesBefore, 1, 'oversize must fail fast — one delivered send, not a burn through every key/model');
  const usesAfter = (await usesTodayOf(GEM_A)) + (await usesTodayOf(GEM_B));
  assert.strictEqual(usesAfter - usesBefore, 1, 'the one delivered send stays counted exactly once (no refund, no double count)');
  // GEM_B served the oversize reply (GEM_A is still parked from the
  // L3 error-body failover above) — the serving key stays live.
  const serving = (await routerKeys.listRouterKeys('gemini', { unfiltered: true })).find((k) => k.key === GEM_B);
  assert.ok(serving, 'GEM_B must still be selectable after the oversize reply');
  const rows = await routerKeys.routerKeyStatus('s23-router-owner');
  assert.strictEqual(rows.find((r) => r.id === serving.id)?.status, 'live', 'the serving key must not be parked for an oversize reply');
  assert.strictEqual(router.routerMountErrorResponse(thrown).status, 413, 'the mount must answer a non-retryable 413, not 502');
});

// --- L2: configured-but-unselectable at the gate; no-live-model coded -------
await check('L2: all keys disabled at turn start answers KEYS_UNSELECTABLE (429), not NO_PROVIDER_KEYS', async () => {
  await keyState.disableKey('gemini', GEM_A, 'test disable');
  await keyState.disableKey('gemini', GEM_B, 'test disable');
  let thrown: unknown;
  try {
    await router.routeChatCompletion({ model: MODEL, messages: [{ role: 'user', content: 'hi' }], stream: false, ownerKey: 's23-router-owner' });
  } catch (err) {
    thrown = err;
  } finally {
    await keyState.enableKey('gemini', GEM_A);
    await keyState.enableKey('gemini', GEM_B);
  }
  assert.ok(thrown instanceof Error, 'the all-disabled turn must throw');
  assert.strictEqual(codeOf(thrown), router.KEYS_UNSELECTABLE_CODE, `keys exist but none selectable must be KEYS_UNSELECTABLE, got code ${String(codeOf(thrown))}: ${thrown.message}`);
  assert.strictEqual(router.routerMountErrorResponse(thrown).status, 429, 'the mount must answer 429 for unselectable keys');
});

await check('L2: the no-live-model error is coded and maps to 503 (source + mapping pin)', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'server/router/index.ts'), 'utf-8');
  assert.ok(src.includes('NO_LIVE_MODEL_CODE'), 'the no-live-model throw must carry a code');
  const err = Object.assign(new Error('No keyed provider has a live model for this request.'), { code: router.NO_LIVE_MODEL_CODE });
  assert.strictEqual(router.routerMountErrorResponse(err).status, 503, 'no live model is routine unavailability (503), not a bad gateway');
});

// --- L4: stream byte cap + backpressure --------------------------------------
await check('L4: the metered stream caps total bytes and reports the failure', async () => {
  const cap = router.ROUTER_STREAM_MAX_BYTES;
  assert.ok(typeof cap === 'number' && cap > 0, 'a stream byte cap must be exported');
  const chunk = new Uint8Array(1024 * 1024).fill(120); // 'x', no newline
  let sent = 0;
  const upstream = new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      sent += 1;
      if (sent > 32) { controller.close(); return; }
      controller.enqueue(chunk);
    },
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  let reported: string | null = null;
  const metered = router.meterStreamUsage('gemini-stream-cap-test', { model: MODEL, messages: [{ role: 'user', content: 'hi' }] }, upstream, 'abcdef123456', (msg) => { reported = msg; });
  const text = await metered.text();
  assert.ok(reported !== null && /cap|too large|exceed/i.test(reported), `the over-cap stream must report a failure, got ${String(reported)}`);
  assert.ok(text.length <= cap + 4096, `relayed bytes must stay bounded by the cap, got ${String(text.length)} > cap ${String(cap)}`);
  assert.ok(text.includes('error'), 'the client must see an SSE error event, not a clean end');
});

await check('L4: a slow consumer does not drain the upstream (pull-based backpressure)', async () => {
  let upstreamPulls = 0;
  const upstream = new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      upstreamPulls += 1;
      if (upstreamPulls > 50) { controller.close(); return; }
      controller.enqueue(new TextEncoder().encode(`data: {"choices":[{"delta":{"content":"c${String(upstreamPulls)}"}}]}\n\n`));
    },
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  const metered = router.meterStreamUsage('gemini-stream-bp-test', { model: MODEL, messages: [{ role: 'user', content: 'hi' }] }, upstream, 'abcdef123456', () => {});
  const reader = metered.body?.getReader();
  assert.ok(reader, 'the metered response must have a body');
  const first = await reader.read();
  assert.ok(!first.done, 'the first chunk must arrive');
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  assert.ok(upstreamPulls <= 3, `the upstream must not be drained ahead of the consumer, got ${String(upstreamPulls)} pulls after one read`);
  await reader.cancel();
});

// --- L1: status overlays persisted state for router-pool keys ----------------
await check('L1: a store-disabled router-pool key shows limited in routerKeyStatus, not live', async () => {
  const { id } = await routerKeys.addRouterKey('gemini', GEM_C);
  // Disabled via another path that never touches this process's
  // RouterKey object (orchestrator / manual disable).
  await keyState.disableKey('gemini', GEM_C, 'disabled elsewhere');
  const rows = await routerKeys.routerKeyStatus('s23-router-owner');
  const row = rows.find((r) => r.id === id);
  assert.ok(row, 'the dashboard key must be listed');
  assert.strictEqual(row.status, 'limited', `a persisted-disabled key must not show live, got ${row.status}`);
});

// --- L5: atomic dashboard save ------------------------------------------------
await check('L5: saveDashboardKeys is atomic (tmp + rename), 0600, no tmp leftovers', async () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'server/router/keys.ts'), 'utf-8');
  const saveFn = src.slice(src.indexOf('async function saveDashboardKeys'));
  assert.ok(/\.tmp-/.test(saveFn.slice(0, 2000)) && saveFn.slice(0, 2000).includes('fs.rename'), 'the save must write a tmp file and rename it over router-keys.json');
  await routerKeys.addRouterKey('gemini', GEM_D);
  const keysFile = path.join(TMP_DIR, 'data', 'router-keys.json');
  const parsed: unknown = JSON.parse(fs.readFileSync(keysFile, 'utf-8'));
  assert.ok(Array.isArray(parsed) && parsed.length >= 2, 'router-keys.json must hold the saved dashboard keys');
  assert.strictEqual(fs.statSync(keysFile).mode & 0o777, 0o600, 'router-keys.json must stay 0600');
  const leftovers = fs.readdirSync(path.join(TMP_DIR, 'data')).filter((f) => f.includes('.tmp-'));
  assert.deepStrictEqual(leftovers, [], `no tmp files may be left behind, got ${leftovers.join(', ')}`);
});

if (failures.length > 0) {
  console.error(`r2p2-s23-router-fixes: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`r2p2-s23-router-fixes: all ${String(checks)} checks passed`);
