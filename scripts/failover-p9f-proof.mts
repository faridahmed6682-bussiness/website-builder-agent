// Failover Phase 9F proof — 429 RPM/TPM short-cooldown drill.
// Mocks/stubs ONLY: fake keys, stubbed fetch, no network.
// Run: npx tsx scripts/failover-p9f-proof.mts
// Proves (end-to-end through routeChatCompletion, Retry-After from the
// stubbed 429 response header — the same path a real provider 429 takes):
//  1. A 429 RPM with Retry-After: 120 parks the key ~120 s
//     (cooldownUntil ≈ now + max(65, 120) s) — NOT disabled — and the
//     router rotates to the next key on the SAME model, which serves.
//  2. The park is persisted in data/key-state.json and survives a
//     simulated restart (cache dropped, re-read from disk).
//  3. A Retry-After below 65 clamps the park to 65 s: a second 429 with
//     Retry-After: 30 parks the key ~65 s, never ~30 s — and rotation
//     falls back to the first key (still parked, but attempted last).
import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

// --- Isolation (R2-P3-S29 pattern, same as visual-qa-proof) ----------------
// Server modules pin data/ (keyState, modelChain, usage, chats, ...),
// projects/ and .secrets.json from process.cwd() at import time. Running
// from the repo root made this proof read AND write the checkout's
// accumulated runtime state: prior suite runs share fake keys, so
// data/key-state.json can accumulate counters at a provider's daily
// budget and gate this proof's keys out (the visual-qa / reviewer-gate
// poisoning). Chdir to a fresh tmp dir BEFORE importing any server
// module (and before computing any cwd-relative backup path) so every
// state file starts empty and lands in tmp, never in the repo.
// data/ and projects/ are deliberately NOT linked in — they are the
// state being isolated from.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ISOLATED_CWD = await fs.mkdtemp(path.join(os.tmpdir(), 'failover-p9f-proof-'));
process.chdir(ISOLATED_CWD);
assert.ok(ISOLATED_CWD.startsWith(os.tmpdir()), `isolated cwd must be under tmpdir, got ${ISOLATED_CWD}`);
assert.notEqual(process.cwd(), REPO_ROOT, 'proof must not run from the repo root (data/ contamination)');


// --- key-state backup -------------------------------------------------------
// Same pattern as scripts/failover-proof.mts: the proof persists fake-key
// state to data/key-state.json, so back it up up front and restore at the
// end — the proof never leaves fake state behind or clobbers real state.
const KEY_STATE_PATH = path.resolve(process.cwd(), 'data/key-state.json');
const KEY_STATE_DIR = path.dirname(KEY_STATE_PATH);
let keyStateBackup: Buffer | null = null;
let keyStateExisted = false;
try {
  keyStateBackup = await fs.readFile(KEY_STATE_PATH);
  keyStateExisted = true;
} catch { /* no key-state file yet */ }
const corruptBefore = new Set(
  (await fs.readdir(KEY_STATE_DIR).catch(() => [] as string[])).filter((f) => f.startsWith('key-state.json.corrupt-')),
);
async function restoreKeyStateBackup(): Promise<void> {
  try {
    if (keyStateExisted && keyStateBackup) {
      await fs.mkdir(KEY_STATE_DIR, { recursive: true });
      await fs.writeFile(KEY_STATE_PATH, keyStateBackup);
    } else {
      await fs.rm(KEY_STATE_PATH, { force: true });
    }
    // Remove any .corrupt-* files this proof run created.
    const after = await fs.readdir(KEY_STATE_DIR).catch(() => [] as string[]);
    for (const f of after) {
      if (f.startsWith('key-state.json.corrupt-') && !corruptBefore.has(f)) {
        await fs.rm(path.join(KEY_STATE_DIR, f), { force: true }).catch(() => {});
      }
    }
  } catch { /* best-effort cleanup */ }
}

// --- router-usage backup ----------------------------------------------------
// routeChatCompletion records usage and persists it to
// data/router-usage.json on a 5 s debounce (server/router/index.ts
// saveUsageSoon). The route calls are near the end of this drill, so the
// write usually never lands before the process exits — but on a slow or
// loaded machine it can, and with no backup there is no restore. Back it
// up and settle the debounce before restoring (the failover-p9a pattern).
const ROUTER_USAGE_PATH = path.resolve(process.cwd(), 'data/router-usage.json');
let routerUsageBackup: Buffer | null = null;
let routerUsageExisted = false;
try {
  routerUsageBackup = await fs.readFile(ROUTER_USAGE_PATH);
  routerUsageExisted = true;
} catch { /* no router-usage file yet */ }
async function restoreRouterUsageBackup(): Promise<void> {
  try {
    if (routerUsageExisted && routerUsageBackup) {
      await fs.mkdir(KEY_STATE_DIR, { recursive: true });
      await fs.writeFile(ROUTER_USAGE_PATH, routerUsageBackup);
    } else {
      await fs.rm(ROUTER_USAGE_PATH, { force: true });
    }
  } catch { /* best-effort cleanup */ }
}

// Restore every real file this proof touches. The router's usage write is
// debounced 5 s, so wait it out FIRST — otherwise the pending write can
// land after the restore and re-pollute the real file with fake usage.
async function restoreAll(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 6000));
  await restoreKeyStateBackup();
  await restoreRouterUsageBackup();
}

// M2: run-all-tests kills this proof with SIGTERM on timeout, which skips
// finally blocks — run the same restore, then exit non-zero.
process.once('SIGTERM', () => {
  void restoreAll().finally(() => process.exit(1));
});

// --- Fake keys (obviously not real) ---------------------------------------
const KEY_ONE = 'AIzaFAKEKEYP9FONE';
const KEY_TWO = 'AIzaFAKEKEYP9FTWO';
process.env.GEMINI_API_KEYS = `${KEY_ONE},${KEY_TWO}`;
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;

const calls: Array<{ url: string; model: string | undefined; key: string; status: number }> = [];
let stubMode: 'case1' | 'case2' = 'case1';

// --- Global fetch stub -----------------------------------------------------
const realFetch = globalThis.fetch;
globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const parsedBody: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
  const model = typeof parsedBody === 'object' && parsedBody !== null && 'model' in parsedBody && typeof parsedBody.model === 'string'
    ? parsedBody.model
    : undefined;
  const auth = new Headers(init?.headers).get('authorization') ?? '';
  const key = auth.replace(/^Bearer /, '');
  const record = (status: number): void => { calls.push({ url, model, key, status }); };

  // Catalog discovery (same stub list as scripts/failover-proof.mts).
  if (url.startsWith('https://generativelanguage.googleapis.com/v1beta/models?')) {
    record(200);
    return Promise.resolve(new Response(JSON.stringify({ models: [
      { name: 'models/gemini-4-hydrogen', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.1-flash-lite', supportedGenerationMethods: ['generateContent'] },
    ] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  if (url === 'https://openrouter.ai/api/v1/models') {
    record(200);
    return Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }

  // Provider chat completions (router path).
  if (url.includes('generativelanguage.googleapis.com/v1beta/openai/chat/completions')) {
    // Case 1: key ONE hits the per-minute limit (Retry-After: 120);
    // key TWO serves. Case 2: the roles flip, with a sub-floor
    // Retry-After: 30 on key TWO (must clamp to 65 s).
    const limitedKey = stubMode === 'case1' ? KEY_ONE : KEY_TWO;
    const retryAfter = stubMode === 'case1' ? '120' : '30';
    if (key === limitedKey) {
      record(429);
      return Promise.resolve(new Response(JSON.stringify({ error: { message: 'Quota exceeded for quota metric generate_requests_per_minute_per_project', code: 429 } }),
        { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': retryAfter } }));
    }
    record(200);
    return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: 'ok from ' + String(model) } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  return Promise.reject(new Error('Unexpected fetch: ' + url));
};

const { refreshCatalog } = await import('../server/agent/modelChain.ts');
const { routeChatCompletion } = await import('../server/router/index.ts');
const { listRouterKeys, routerKeyStatus } = await import('../server/router/keys.ts');
const { getKeyState, isKeyUsable, resetKeyStateCacheForTests } =
  await import('../server/agent/keyState.ts');

let passed = 0;
const ok = (name: string, fn: () => void) => { fn(); passed++; console.log(`  PASS ${name}`); };

await refreshCatalog();

async function routerKeyIdFor(keyValue: string): Promise<string> {
  const keys = await listRouterKeys('gemini', { unfiltered: true });
  const found = keys.find((k) => k.key === keyValue);
  assert.ok(found, `expected ${keyValue.slice(0, 12)}… in the router pool`);
  return found.id;
}

try {
  // 1. 429 RPM, Retry-After: 120 — park ~120 s, NOT disabled, rotate. ------
  const t0 = Date.now();
  calls.length = 0;
  const result1 = await routeChatCompletion({
      unfiltered: true,
    model: 'auto:smart',
    messages: [{ role: 'user', content: 'rpm drill case 1' }],
    stream: false,
  });
  const text1 = await result1.response.text();
  const chatCalls1 = calls.filter((c) => c.url.includes('/chat/completions'));
  console.log('  case 1 provider calls:', chatCalls1.map((c) => `${String(c.model)}@${c.key.slice(0, 12)}…:${String(c.status)}`).join(' | '));
  console.log('  case 1 served model:', result1.model, '| provider:', result1.provider);

  ok('429 RPM Retry-After 120: router rotates to the next key, same model', () => {
    assert.equal(chatCalls1.length, 2, `expected 2 provider calls, got ${String(chatCalls1.length)}`);
    assert.equal(chatCalls1[0].key, KEY_ONE, 'first attempt must be key ONE');
    assert.equal(chatCalls1[0].status, 429, 'first attempt must 429');
    assert.equal(chatCalls1[1].key, KEY_TWO, 'second attempt must be key TWO');
    assert.equal(chatCalls1[1].status, 200, 'second attempt must serve');
    assert.equal(result1.provider, 'gemini');
    assert.equal(result1.model, 'gemini-4-hydrogen');
    assert.ok(text1.includes('gemini-4-hydrogen'));
  });

  const keyOneId = await routerKeyIdFor(KEY_ONE);
  const status1 = (await routerKeyStatus(undefined, undefined, { unfiltered: true }) /* C03-L8: unscoped status fails closed; internal listing is explicit */).find((k) => k.id === keyOneId);
  assert.ok(status1, 'expected a router status row for key ONE');
  console.log('  case 1 key ONE router status:', status1.status, '| limitKind:', status1.limitKind, '| retryInSec:', status1.retryInSec);
  ok('429 RPM Retry-After 120: router parks key ONE ~120 s as cooldown (not limited/disabled)', () => {
    assert.equal(status1.status, 'cooldown');
    assert.equal(status1.limitKind, 'rpm');
    assert.ok(status1.retryInSec !== undefined && status1.retryInSec >= 115 && status1.retryInSec <= 120,
      `expected retryInSec ~120, got ${String(status1.retryInSec)}`);
  });

  const state1 = await getKeyState('gemini', KEY_ONE);
  assert.ok(state1, 'expected a persisted key-state row for key ONE');
  console.log('  case 1 key ONE persisted cooldownUntil:', state1.cooldownUntil, '| now+120s ≈', t0 + 120_000);
  ok('429 RPM Retry-After 120: persisted park is ~120 s (max(65, Retry-After)), status cooldown', () => {
    assert.equal(state1.status, 'cooldown');
    assert.notEqual(state1.status, 'disabled');
    assert.equal(state1.limitKind, 'rpm');
    assert.ok(state1.cooldownUntil >= t0 + 119_000 && state1.cooldownUntil <= Date.now() + 121_000,
      `cooldownUntil ${String(state1.cooldownUntil)} not ~120 s after ${String(t0)}`);
  });
  const usableOneWhileParked = await isKeyUsable('gemini', KEY_ONE);
  ok('429 RPM Retry-After 120: parked key is NOT disabled — still listed, just unusable until the park ends', () => {
    assert.equal(usableOneWhileParked, false);
  });
  const listedAfterPark = await listRouterKeys('gemini', { unfiltered: true });
  ok('429 RPM Retry-After 120: parked key stays in the router pool (disabled keys are dropped)', () => {
    assert.ok(listedAfterPark.some((k) => k.key === KEY_ONE), 'key ONE must still be listed');
    assert.ok(listedAfterPark.some((k) => k.key === KEY_TWO), 'key TWO must still be listed');
  });
  const state1Two = await getKeyState('gemini', KEY_TWO);
  ok('429 RPM Retry-After 120: the serving key stays live', () => {
    assert.ok(state1Two);
    assert.equal(state1Two.status, 'live');
    assert.equal(state1Two.cooldownUntil, 0);
  });

  // 2. The ~120 s park survives a simulated restart (disk, not memory). -----
  resetKeyStateCacheForTests();
  const state1Reloaded = await getKeyState('gemini', KEY_ONE);
  ok('429 RPM Retry-After 120: park survives a simulated restart', () => {
    assert.ok(state1Reloaded);
    assert.equal(state1Reloaded.status, 'cooldown');
    assert.equal(state1Reloaded.limitKind, 'rpm');
    assert.equal(state1Reloaded.cooldownUntil, state1.cooldownUntil,
      'reloaded cooldownUntil must equal the persisted value');
  });

  // 3. Retry-After below 65 clamps the park to 65 s. -------------------------
  stubMode = 'case2';
  const t1 = Date.now();
  calls.length = 0;
  const result2 = await routeChatCompletion({
      unfiltered: true,
    model: 'auto:smart',
    messages: [{ role: 'user', content: 'rpm drill case 2' }],
    stream: false,
  });
  const text2 = await result2.response.text();
  const chatCalls2 = calls.filter((c) => c.url.includes('/chat/completions'));
  console.log('  case 2 provider calls:', chatCalls2.map((c) => `${String(c.model)}@${c.key.slice(0, 12)}…:${String(c.status)}`).join(' | '));
  console.log('  case 2 served model:', result2.model, '| provider:', result2.provider);

  ok('Retry-After 30: router rotates off key TWO and the parked key ONE serves', () => {
    assert.equal(chatCalls2.length, 2, `expected 2 provider calls, got ${String(chatCalls2.length)}`);
    assert.equal(chatCalls2[0].key, KEY_TWO, 'first attempt must be key TWO (live, sorted first)');
    assert.equal(chatCalls2[0].status, 429, 'first attempt must 429');
    assert.equal(chatCalls2[1].key, KEY_ONE, 'second attempt must be key ONE (parked, sorted last, still attempted)');
    assert.equal(chatCalls2[1].status, 200, 'second attempt must serve');
    assert.equal(result2.provider, 'gemini');
    assert.equal(result2.model, 'gemini-4-hydrogen');
    assert.ok(text2.includes('gemini-4-hydrogen'));
  });

  const keyTwoId = await routerKeyIdFor(KEY_TWO);
  const status2 = (await routerKeyStatus(undefined, undefined, { unfiltered: true }) /* C03-L8: unscoped status fails closed; internal listing is explicit */).find((k) => k.id === keyTwoId);
  assert.ok(status2, 'expected a router status row for key TWO');
  console.log('  case 2 key TWO router status:', status2.status, '| limitKind:', status2.limitKind, '| retryInSec:', status2.retryInSec);
  ok('Retry-After 30: router parks key TWO ~65 s (clamped up from 30), not ~30 s', () => {
    assert.equal(status2.status, 'cooldown');
    assert.equal(status2.limitKind, 'rpm');
    assert.ok(status2.retryInSec !== undefined && status2.retryInSec >= 60 && status2.retryInSec <= 66,
      `expected retryInSec ~65, got ${String(status2.retryInSec)}`);
  });

  const state2 = await getKeyState('gemini', KEY_TWO);
  assert.ok(state2, 'expected a persisted key-state row for key TWO');
  console.log('  case 2 key TWO persisted cooldownUntil:', state2.cooldownUntil, '| now+65s ≈', t1 + 65_000);
  ok('Retry-After 30: persisted park is ~65 s (the 65 s floor), status cooldown, not disabled', () => {
    assert.equal(state2.status, 'cooldown');
    assert.notEqual(state2.status, 'disabled');
    assert.equal(state2.limitKind, 'rpm');
    assert.ok(state2.cooldownUntil >= t1 + 64_000 && state2.cooldownUntil <= Date.now() + 66_000,
      `cooldownUntil ${String(state2.cooldownUntil)} not ~65 s after ${String(t1)}`);
    assert.ok(state2.cooldownUntil - t1 >= 64_000,
      'a 30 s Retry-After must clamp UP to 65 s, not park for ~30 s');
  });
  const listedAfterClamp = await listRouterKeys('gemini', { unfiltered: true });
  const usableTwoWhileParked = await isKeyUsable('gemini', KEY_TWO);
  ok('Retry-After 30: clamped key stays in the router pool (not disabled)', () => {
    assert.ok(listedAfterClamp.some((k) => k.key === KEY_TWO), 'key TWO must still be listed');
    assert.equal(usableTwoWhileParked, false);
  });
} finally {
  await restoreAll();
}

globalThis.fetch = realFetch;
console.log(`\nFAILOVER P9F PROOF: ${String(passed)} checks passed, 0 failed.`);
