// Pass-3 audit round 2, slice 23 (router) fix tests.
//
// Run: npx tsx server/agent/__tests__/test-r2p3-s23-router-fixes.ts
// Exit 0 on pass, non-zero on failure.
//
// Temp cwd (data/ writes stay out of the real repo) + fake keys, no live
// APIs. Env is set BEFORE the dynamic imports below; fetch is stubbed.
// data/router-keys.json and data/router-usage.json start as DIRECTORIES
// so the boot load hits a non-ENOENT read failure (EISDIR) — the M1/L5
// trigger — without chmod games that root would bypass.
//
// Covers:
//   M1: a transient router-keys.json read failure at boot must not let
//       the next dashboard add overwrite the unread file; once readable,
//       the stored keys merge back and the add succeeds with both.
//   L1: chain exhaustion uniformly on provider 429 -> coded
//       PROVIDER_RATE_LIMITED (mount 429 + Retry-After); uniformly on
//       400 -> PROVIDER_BAD_REQUEST (mount 400); mixed/empty stay 502.
//   L2: a 400-class error BODY (HTTP 200) breaks to the next model and
//       parks no key, mirroring the HTTP 400 path.
//   L3: the mount drain wait is bounded by a timeout.
//   L4: concurrent dashboard adds/removes serialise their saves — no
//       reported-added key is dropped from the file.
//   L5: router-usage.json saves are atomic and never overwrite a file
//       whose boot load failed; recovery merges history + post-boot.
//   L6: gate/configured-check thread the per-turn pool cache (source
//       pin; behaviour in test-r2p3-s23-router-pool-cache.ts).
//
// Every check is a NEGATIVE CONTROL: it fails on the pre-fix behaviour.

import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = process.cwd();
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-r2p3-s23-'));
process.chdir(TMP_DIR);
fs.mkdirSync(path.join(TMP_DIR, 'data', 'router-keys.json'), { recursive: true });
fs.mkdirSync(path.join(TMP_DIR, 'data', 'router-usage.json'), { recursive: true });

const gem = (ch: string): string => `AIza${ch.repeat(35)}`;
const GEM_A = gem('A');
const GEM_B = gem('B');
const GEM_C = gem('C');
const GEM_D = gem('D');
const MODEL = 'gemini-3.5-flash-lite';
const MODEL2 = 'gemini-3.6-flash';

process.env.GEMINI_API_KEYS = `${GEM_A},${GEM_B}`;
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
delete process.env.GEMINI_API_KEY;
delete process.env.GROQ_API_KEY;
delete process.env.OPENROUTER_API_KEY;
process.env.GEMINI_DAILY_BUDGET = '500';
process.env.FREE_LLM_API_URL = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';

const keyState = await import('../keyState.ts');
const routerKeys = await import('../../router/keys.ts');
const router = await import('../../router/index.ts');
const pairingRegistry = await import('../pairingRegistry.ts');
pairingRegistry.registerPairing('owner-pairing-test', { claimOwnerIfNone: true });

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

type FetchMode = 'ok' | 'error400body-then-ok' | 'errortype-then-ok' | 'all-429' | 'all-400' | 'mixed-429-500' | 'all-empty';
let fetchMode: FetchMode = 'ok';
let fetchCalls: string[] = [];
const okBody = JSON.stringify({ choices: [{ message: { content: 'hello' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
globalThis.fetch = ((_url: unknown, init?: { body?: string }): Promise<Response> => {
  const model = init?.body ? String((JSON.parse(init.body) as { model?: unknown }).model) : '';
  fetchCalls.push(model);
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Promise<Response> =>
    Promise.resolve(new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } }));
  switch (fetchMode) {
    case 'error400body-then-ok':
      return fetchCalls.length === 1
        ? json({ error: { message: 'bad max_tokens', code: 400 } })
        : json(JSON.parse(okBody) as unknown);
    case 'errortype-then-ok':
      return fetchCalls.length === 1
        ? json({ error: { message: 'context too long', type: 'invalid_request_error' } })
        : json(JSON.parse(okBody) as unknown);
    case 'all-429':
      return json({ error: { message: 'rate limited' } }, 429, { 'Retry-After': '120' });
    case 'all-400':
      return json({ error: { message: 'bad request' } }, 400);
    case 'mixed-429-500':
      return fetchCalls.length === 1
        ? json({ error: { message: 'rate limited' } }, 429)
        : json({ error: { message: 'provider exploded' } }, 500);
    case 'all-empty':
      return json({ choices: [{ message: { content: '' } }] });
    default:
      return json(JSON.parse(okBody) as unknown);
  }
}) as typeof fetch;

function codeOf(err: unknown): unknown {
  return err !== null && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
}
async function route(chain: string[]): Promise<unknown> {
  try {
    const result = await router.routeChatCompletion({ model: chain[0], chain, messages: [{ role: 'user', content: 'hi' }], stream: false, ownerKey: 'owner-pairing-test' });
    await result.response.text();
    return null;
  } catch (err) {
    return err;
  }
}
const KEYS_FILE = path.join(TMP_DIR, 'data', 'router-keys.json');
const USAGE_FILE = path.join(TMP_DIR, 'data', 'router-usage.json');
function storedDashboardValues(): string[] {
  const parsed = JSON.parse(fs.readFileSync(KEYS_FILE, 'utf-8')) as Array<{ key: string }>;
  return parsed.map((e) => e.key);
}

// --- M1: unreadable router-keys.json at boot is never overwritten ----------
await check('M1: add refuses while router-keys.json is unreadable, then merges stored keys once readable', async () => {
  let thrown: unknown;
  try {
    await routerKeys.addRouterKey('gemini', GEM_C);
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown instanceof Error && /could not be read/i.test(thrown.message),
    `the add must refuse while the file is unreadable, got: ${thrown instanceof Error ? thrown.message : String(thrown)}`);
  assert.ok(fs.statSync(KEYS_FILE).isDirectory(), 'the unread file must be left untouched (pre-fix: overwritten from env-only memory)');
  // The transient failure clears: the real file holds a stored key.
  fs.rmdirSync(KEYS_FILE);
  fs.writeFileSync(KEYS_FILE, JSON.stringify([{ id: 'dashboard-gemini-old', provider: 'gemini', key: GEM_D, addedBy: null }]));
  const { id } = await routerKeys.addRouterKey('gemini', GEM_C);
  assert.ok(id, 'the add must succeed once the file is readable again');
  const values = storedDashboardValues();
  assert.ok(values.includes(GEM_D), 'the previously stored dashboard key must survive the add (pre-fix: permanently deleted)');
  assert.ok(values.includes(GEM_C), 'the newly added key must be stored');
  const listed = await routerKeys.listRouterKeys('gemini', { unfiltered: true });
  assert.ok(listed.some((k) => k.key === GEM_D), 'the recovered key must be selectable without a restart');
});

// --- L5: usage history survives a failed boot load --------------------------
await check('L5: usage save never overwrites an unread file; recovery merges history + post-boot rows', async () => {
  router.setRouterKnownModelsForTests([MODEL]);
  await router.routerUsageSummary(); // triggers the boot load (directory -> incomplete)
  router.recordRouterUsageForTests(MODEL, 10, 5);
  await router.flushRouterUsageForTests();
  assert.ok(fs.statSync(USAGE_FILE).isDirectory(), 'the unread usage file must not be overwritten by post-boot rows');
  fs.rmdirSync(USAGE_FILE);
  fs.writeFileSync(USAGE_FILE, JSON.stringify({
    [MODEL]: { requests: 7, promptTokens: 70, completionTokens: 35, estimated: false },
    byKey: { abcdef123456: { requests: 3, lastUsedAt: 123 } },
  }));
  router.recordRouterUsageForTests(MODEL, 10, 5);
  await router.flushRouterUsageForTests();
  const parsed = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf-8')) as Record<string, { requests: number; promptTokens: number; completionTokens: number }>;
  assert.strictEqual(parsed[MODEL].requests, 9, 'history (7) + post-boot (2) requests must merge, not replace');
  assert.strictEqual(parsed[MODEL].promptTokens, 90, 'prompt tokens must merge');
  assert.strictEqual(parsed[MODEL].completionTokens, 45, 'completion tokens must merge');
  const leftovers = fs.readdirSync(path.join(TMP_DIR, 'data')).filter((f) => f.includes('.tmp-'));
  assert.deepStrictEqual(leftovers, [], `atomic usage saves must leave no tmp files, got ${leftovers.join(', ')}`);
  const src = fs.readFileSync(path.join(REPO_ROOT, 'server/router/index.ts'), 'utf-8');
  assert.ok(src.includes('fs.rename(tmp, USAGE_FILE)'), 'the usage save must write a tmp file and rename it over router-usage.json');
});

// --- L4: concurrent saves serialise -----------------------------------------
await check('L4: concurrent dashboard adds all land in the file; concurrent removes compose', async () => {
  const batch = ['E', 'F', 'G', 'H', 'I', 'J', 'K', 'L'].map(gem);
  const added = await Promise.all(batch.map((k) => routerKeys.addRouterKey('gemini', k)));
  const values = storedDashboardValues();
  for (const k of batch) {
    assert.ok(values.includes(k), 'every concurrently added key must be in router-keys.json (pre-fix: out-of-order renames dropped some)');
  }
  const removeIds = added.slice(0, 4).map((a) => a.id);
  const results = await Promise.all(removeIds.map((id) => routerKeys.removeRouterKey(id, 'owner-pairing-test')));
  assert.deepStrictEqual(results, ['ok', 'ok', 'ok', 'ok'], 'concurrent removes must all succeed');
  const after = storedDashboardValues();
  for (const k of batch.slice(0, 4)) assert.ok(!after.includes(k), 'removed keys must stay removed from the file');
  for (const k of batch.slice(4)) assert.ok(after.includes(k), 'kept keys must stay in the file');
  assert.ok(after.includes(GEM_C) && after.includes(GEM_D), 'earlier keys must survive concurrent saves');
});

// --- L2: 400-class error body mirrors HTTP 400 ------------------------------
for (const mode of ['error400body-then-ok', 'errortype-then-ok'] as FetchMode[]) {
  await check(`L2: a 400-class error body (${mode}) breaks to the next model and parks no key`, async () => {
    fetchMode = mode;
    fetchCalls = [];
    const keysBefore = await routerKeys.listRouterKeys('gemini', { unfiltered: true });
    const usesBefore = new Map<string, number>();
    for (const k of keysBefore) usesBefore.set(k.key, (await keyState.getKeyState('gemini', k.key))?.usesToday ?? 0);
    const thrown = await route([MODEL, MODEL2]);
    fetchMode = 'ok';
    assert.strictEqual(thrown, null, `the turn must fail over and succeed, got: ${thrown instanceof Error ? thrown.message : String(thrown)}`);
    // The chain may reorder by health stats between the two modes
    // (s04), so pin the L2 invariant: exactly two sends, on two
    // DIFFERENT models — never a second key of the same model.
    assert.strictEqual(fetchCalls.length, 2, `expected exactly 2 sends, got ${JSON.stringify(fetchCalls)}`);
    assert.deepStrictEqual([...fetchCalls].sort(), [MODEL, MODEL2].sort(),
      'the error body must break to the NEXT MODEL (pre-fix: next key of the same model, parking each)');
    const keysAfter = await routerKeys.listRouterKeys('gemini', { unfiltered: true });
    const now = Date.now();
    assert.ok(keysAfter.every((k) => k.cooldownUntil <= now), 'no key may be parked for a request-shaped error body');
    let delta = 0;
    for (const k of keysAfter) delta += ((await keyState.getKeyState('gemini', k.key))?.usesToday ?? 0) - (usesBefore.get(k.key) ?? 0);
    assert.strictEqual(delta, 1, 'the error-body send is refunded; only the healthy send counts');
  });
}

// --- L1: uniform exhaustion classification ----------------------------------
await check('L1: uniform provider 429 exhaustion is coded PROVIDER_RATE_LIMITED (mount 429 + Retry-After)', async () => {
  fetchMode = 'all-429';
  fetchCalls = [];
  const thrown = await route([MODEL]);
  fetchMode = 'ok';
  assert.ok(thrown instanceof Error, 'the exhausted turn must throw');
  assert.strictEqual(codeOf(thrown), router.PROVIDER_RATE_LIMITED_CODE,
    `uniform 429 exhaustion must be coded, got code ${String(codeOf(thrown))}: ${thrown.message}`);
  const mount = router.routerMountErrorResponse(thrown);
  assert.strictEqual(mount.status, 429, 'the mount must answer 429, not 502');
  assert.strictEqual(mount.retryAfterSec, 120, 'the mount must carry the provider Retry-After');
});

await check('L1: uniform provider 400 exhaustion is coded PROVIDER_BAD_REQUEST (mount 400)', async () => {
  fetchMode = 'all-400';
  fetchCalls = [];
  const thrown = await route([MODEL, MODEL2]);
  fetchMode = 'ok';
  assert.deepStrictEqual([...fetchCalls].sort(), [MODEL, MODEL2].sort(), 'a 400 breaks per model (one send each)');
  assert.ok(thrown instanceof Error, 'the exhausted turn must throw');
  assert.strictEqual(codeOf(thrown), router.PROVIDER_BAD_REQUEST_CODE,
    `uniform 400 exhaustion must be coded, got code ${String(codeOf(thrown))}: ${thrown.message}`);
  assert.strictEqual(router.routerMountErrorResponse(thrown).status, 400, 'the mount must answer 400, not 502');
});

await check('L1: mixed 429/500 exhaustion stays an uncoded 502', async () => {
  fetchMode = 'mixed-429-500';
  fetchCalls = [];
  const thrown = await route([MODEL]);
  fetchMode = 'ok';
  assert.ok(thrown instanceof Error, 'the exhausted turn must throw');
  assert.strictEqual(codeOf(thrown), undefined, 'mixed failures must not be reclassified');
  assert.strictEqual(router.routerMountErrorResponse(thrown).status, 502, 'mixed failures stay 502');
});

await check('L1: empty-reply exhaustion stays an uncoded 502', async () => {
  fetchMode = 'all-empty';
  fetchCalls = [];
  const thrown = await route([MODEL, MODEL2]);
  fetchMode = 'ok';
  assert.ok(thrown instanceof Error, 'the exhausted turn must throw');
  assert.strictEqual(router.routerMountErrorResponse(thrown).status, 502, 'empty replies stay 502');
});

// --- L3: bounded drain wait ---------------------------------------------------
await check('L3: waitForResponseDrain times out, and settles on drain/close', async () => {
  assert.strictEqual(typeof router.waitForResponseDrain, 'function', 'the bounded drain wait must exist');
  const silent = new EventEmitter();
  const started = Date.now();
  const outcome = await router.waitForResponseDrain(silent, 50);
  assert.strictEqual(outcome, 'timeout', 'a client that never drains must time out, not hang forever');
  assert.ok(Date.now() - started < 2000, 'the timeout must actually bound the wait');
  assert.strictEqual(silent.listenerCount('drain'), 0, 'listeners must be cleaned up after timeout');
  const draining = new EventEmitter();
  const drainPromise = router.waitForResponseDrain(draining, 5000);
  draining.emit('drain');
  assert.strictEqual(await drainPromise, 'drained');
  const closing = new EventEmitter();
  const closePromise = router.waitForResponseDrain(closing, 5000);
  closing.emit('close');
  assert.strictEqual(await closePromise, 'closed');
  const src = fs.readFileSync(path.join(REPO_ROOT, 'server/router/index.ts'), 'utf-8');
  assert.ok(src.includes('waitForResponseDrain(res, 60_000)'), 'the mount relay must bound its drain wait');
  assert.ok(src.includes('reader.cancel(ROUTER_STREAM_STALL_REASON)'), 'a drain timeout must cancel upstream as a stall');
});

// --- L6: pool cache threaded through gate + configured-check ----------------
await check('L6: gate and configured-check read through the per-turn pool cache (source pin)', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'server/router/index.ts'), 'utf-8');
  assert.ok(src.includes('hasAnyRouterKey(req.leaseHolder, req.ownerKey, req.googleSub, poolCache)'),
    'the gate must read through the per-turn pool cache');
  assert.ok(src.includes('hasAnyConfiguredRouterKey({ ownerKey: req.ownerKey, googleSub: req.googleSub, poolCache })'),
    'the gate configured-check must reuse the cached pool reads');
  assert.ok(src.includes('hasAnyConfiguredRouterKey({ googleSub: req.googleSub, unfiltered: true, poolCache })'),
    'the chain-build configured-check must reuse the cached pool reads');
  const cacheAt = src.indexOf('const poolCache = createPoolReadCache(req.googleSub);');
  const gateAt = src.indexOf('hasAnyRouterKey(req.leaseHolder');
  assert.ok(cacheAt !== -1 && gateAt !== -1 && cacheAt < gateAt, 'the cache must be created before the gate');
  const keysSrc = fs.readFileSync(path.join(REPO_ROOT, 'server/router/keys.ts'), 'utf-8');
  assert.ok(keysSrc.includes('opts.poolCache.read(provider as RouterProvider)'),
    'hasAnyConfiguredRouterKey must consult the threaded cache');
});

if (failures.length > 0) {
  console.error(`r2p3-s23-router-fixes: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`r2p3-s23-router-fixes: all ${String(checks)} checks passed`);
