// Failover Phase 9a proof — forced-429 rotation drill.
// Mocks/stubs ONLY, no real API keys, no network.
// Run: npx tsx scripts/failover-p9a-proof.mts
// Proves:
//  1. A forced 429 (RPM, Retry-After 65) on the FIRST Gemini key rotates
//     to the SECOND key on the SAME model — routeChatCompletion succeeds,
//     served by key 2 on gemini-4-hydrogen (no model drop).
//  2. The 429'd key is parked ~65 s (cooldownUntil ≈ now + 65 s,
//     status 'cooldown', limitKind 'rpm') WITHOUT being disabled — it
//     stays in the router pool (listRouterKeys) and reports 'cooldown',
//     not 'limited', in routerKeyStatus.
//  3. The next call does not retry the parked key first: the parked key
//     sorts last, so call 2 goes straight to key 2 and never touches
//     key 1 — and key 1 is still parked afterwards.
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
const ISOLATED_CWD = await fs.mkdtemp(path.join(os.tmpdir(), 'failover-p9a-proof-'));
process.chdir(ISOLATED_CWD);
assert.ok(ISOLATED_CWD.startsWith(os.tmpdir()), `isolated cwd must be under tmpdir, got ${ISOLATED_CWD}`);
assert.notEqual(process.cwd(), REPO_ROOT, 'proof must not run from the repo root (data/ contamination)');


// --- key-state backup -------------------------------------------------------
// The proof's router calls persist fake-key state to data/key-state.json
// (failover Phase 2 wiring). Back it up up front and restore at the end so
// the proof never leaves fake state behind — or clobbers real state.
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
// routeChatCompletion records usage per served model and persists it to
// data/router-usage.json on a 5 s debounce (server/router/index.ts
// saveUsageSoon). Back it up up front and restore at the end so the proof
// never leaves fake usage behind — or clobbers the real dashboard Usage
// tab. The finally below waits out the debounce first (see the settle
// sleep at the end of the drill) so a pending write cannot land after
// the restore.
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

// M2: run-all-tests kills this proof with SIGTERM on timeout, which skips
// finally blocks — settle the router's 5 s debounced usage write first
// (the in-try settle only runs if the drill reaches its end), restore
// both files, then exit non-zero.
process.once('SIGTERM', () => {
  void (async () => {
    await new Promise((resolve) => setTimeout(resolve, 6000));
    await restoreKeyStateBackup();
    await restoreRouterUsageBackup();
  })().finally(() => process.exit(1));
});

// --- Fake keys (obviously not real) ---------------------------------------
const KEY_ONE = 'AIzaFAKEKEY429ONE';
const KEY_TWO = 'AIzaFAKEKEY429TWO';
process.env.GEMINI_API_KEYS = `${KEY_ONE},${KEY_TWO}`;
delete process.env.GROQ_API_KEYS;
delete process.env.GROQ_API_KEY;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;

const calls: Array<{ model: string; key: string }> = [];

// --- Global fetch stub (properly typed — no `any`, no `as`) -----------------
function bodyModel(body: string): string | undefined {
  const parsed: unknown = JSON.parse(body);
  if (typeof parsed !== 'object' || parsed === null || !('model' in parsed)) return undefined;
  const model = parsed.model;
  return typeof model === 'string' ? model : undefined;
}

const realFetch = globalThis.fetch;
const stubFetch: typeof fetch = (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  const headers = new Headers(init?.headers);
  const auth = headers.get('authorization') ?? '';
  const key = auth.replace(/^Bearer /, '');
  const keyLabel = key === KEY_ONE ? 'key1' : key === KEY_TWO ? 'key2' : 'other';
  const model = typeof init?.body === 'string' ? bodyModel(init.body) : undefined;

  // Catalog discovery (same live list as scripts/failover-proof.mts).
  if (url.startsWith('https://generativelanguage.googleapis.com/v1beta/models?')) {
    return Promise.resolve(new Response(JSON.stringify({ models: [
      { name: 'models/gemini-4-hydrogen', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.1-flash-lite', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-4-argon', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-1.5-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-embedding-001', supportedGenerationMethods: ['embedContent'] },
    ] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  if (url === 'https://openrouter.ai/api/v1/models') {
    return Promise.resolve(new Response(JSON.stringify({ data: [
      { id: 'nvidia/nemotron-3-ultra-550b-a55b:free', context_length: 100000 },
      { id: 'google/gemma-4-31b-it:free', context_length: 100000 },
      { id: 'baidu/ernie-5.5-flash:free', context_length: 100000 },
    ] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }

  // The drill: Gemini chat completions 429 (RPM, Retry-After 65) on the
  // FIRST key, success on the SECOND key — same model, same call.
  if (url.includes('generativelanguage.googleapis.com/v1beta/openai/chat/completions')) {
    calls.push({ model: model ?? '', key: keyLabel });
    if (key === KEY_ONE) {
      return Promise.resolve(new Response(JSON.stringify({ error: { message: 'Quota exceeded for quota metric generate_requests_per_minute_per_project', code: 429 } }),
        { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '65' } }));
    }
    if (key === KEY_TWO) {
      return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: 'ok from ' + (model ?? '') } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    return Promise.reject(new Error('Unexpected Gemini key in the 429 drill'));
  }
  return Promise.reject(new Error('Unexpected fetch: ' + url));
};
globalThis.fetch = stubFetch;

const { refreshCatalog, getChainForTask } = await import('../server/agent/modelChain.ts');
const { routeChatCompletion } = await import('../server/router/index.ts');
const { listRouterKeys, routerKeyStatus } = await import('../server/router/keys.ts');
const { getKeyState } = await import('../server/agent/keyState.ts');

let passed = 0;
const ok = (name: string, fn: () => void) => { fn(); passed++; console.log(`  PASS ${name}`); };

const REQUEST = {
  unfiltered: true,
  model: 'auto:smart',
  messages: [{ role: 'user', content: 'build a landing page' }],
  stream: false,
};

try {
  // Deterministic chain: live discovery puts gemini-4-hydrogen first.
  const counts = await refreshCatalog();
  console.log('catalog counts:', JSON.stringify(counts));
  ok('live Gemini fetch ingested (geminiLive=3, hydrogen first)', () => {
    assert.equal(counts.geminiLive, 3);
    assert.equal(getChainForTask('coding', 'gemini', 12)[0]?.model, 'gemini-4-hydrogen');
  });

  // 1. Forced 429 on key 1 -> same-model rotation to key 2 ---------------
  const t429Before = Date.now();
  const result = await routeChatCompletion(REQUEST);
  const servedText = await result.response.text();
  console.log('  call 1 provider calls:', calls.map((c) => `${c.model}@${c.key}`).join(' | '));
  console.log('  call 1 served model:', result.model, '| provider:', result.provider, '| key:', result.keyName);
  ok('429 on key 1 rotates to key 2 on the SAME model (no model drop)', () => {
    assert.equal(calls.length, 2, `expected exactly 2 provider calls, got ${String(calls.length)}`);
    assert.equal(calls[0].model, 'gemini-4-hydrogen');
    assert.equal(calls[0].key, 'key1', 'first attempt must be key 1');
    assert.equal(calls[1].model, 'gemini-4-hydrogen', 'second attempt must stay on the same model');
    assert.equal(calls[1].key, 'key2', 'second attempt must be key 2');
    assert.equal(result.provider, 'gemini');
    assert.equal(result.model, 'gemini-4-hydrogen');
    assert.equal(result.keyName, 'gemini key 2 (env)');
    assert.ok(servedText.includes('gemini-4-hydrogen'));
  });

  // 2. Key 1 is parked ~65 s — cooldown, NOT disabled --------------------
  const s1 = await getKeyState('gemini', KEY_ONE);
  ok('429 key parked ~65 s as cooldown/rpm, NOT disabled', () => {
    assert.ok(s1, 'expected a key-state entry for key 1');
    assert.equal(s1.status, 'cooldown', `expected status 'cooldown', got '${s1.status}'`);
    assert.equal(s1.limitKind, 'rpm', `expected limitKind 'rpm', got '${String(s1.limitKind)}'`);
    assert.equal(s1.disabledReason, null, 'a parked key must have no disabled reason');
    assert.ok(s1.cooldownUntil >= t429Before + 64_000 && s1.cooldownUntil <= Date.now() + 66_000,
      `cooldownUntil ${String(s1.cooldownUntil)} is not ~65 s after the 429 (t429Before ${String(t429Before)})`);
  });
  const status1 = (await routerKeyStatus(undefined, undefined, { unfiltered: true }) /* C03-L8: unscoped status fails closed; internal listing is explicit */).find((k) => k.name === 'gemini key 1 (env)');
  const poolAfter429 = await listRouterKeys('gemini', { unfiltered: true });
  const poolKey1 = poolAfter429.find((k) => k.key === KEY_ONE);
  const poolKey2 = poolAfter429.find((k) => k.key === KEY_TWO);
  ok('parked key still in the pool, sorted last, reported as cooldown (~65 s)', () => {
    assert.ok(status1, 'expected key 1 in routerKeyStatus');
    assert.equal(status1.status, 'cooldown', `expected router status 'cooldown', got '${status1.status}'`);
    assert.equal(status1.limitKind, 'rpm');
    assert.ok(typeof status1.retryInSec === 'number' && status1.retryInSec > 55 && status1.retryInSec <= 65,
      `expected retryInSec ~65, got ${String(status1.retryInSec)}`);
    assert.ok(poolKey1, 'a cooldown-parked key must stay in listRouterKeys (only disabled / over-budget keys are dropped)');
    assert.ok(poolKey2, 'expected key 2 in listRouterKeys');
    assert.ok(poolAfter429.indexOf(poolKey2) < poolAfter429.indexOf(poolKey1),
      'the parked key must sort after the live key');
  });

  // 3. The next call does not retry the parked key first -----------------
  calls.length = 0;
  const result2 = await routeChatCompletion(REQUEST);
  const servedText2 = await result2.response.text();
  console.log('  call 2 provider calls:', calls.map((c) => `${c.model}@${c.key}`).join(' | '));
  console.log('  call 2 served model:', result2.model, '| provider:', result2.provider, '| key:', result2.keyName);
  ok('next call goes straight to key 2 and never retries the parked key', () => {
    assert.equal(calls.length, 1, `expected exactly 1 provider call, got ${String(calls.length)}`);
    assert.equal(calls[0].key, 'key2', 'the first (only) attempt must be key 2');
    assert.equal(calls[0].model, 'gemini-4-hydrogen');
    assert.equal(result2.provider, 'gemini');
    assert.equal(result2.model, 'gemini-4-hydrogen');
    assert.equal(result2.keyName, 'gemini key 2 (env)');
    assert.ok(servedText2.includes('gemini-4-hydrogen'));
  });
  const s1After = await getKeyState('gemini', KEY_ONE);
  ok('parked key is still parked after the second call (success on key 2 did not clear it)', () => {
    assert.ok(s1After, 'expected a key-state entry for key 1');
    assert.equal(s1After.status, 'cooldown');
    assert.ok(s1After.cooldownUntil > Date.now(),
      `cooldownUntil ${String(s1After.cooldownUntil)} must still be in the future`);
  });

  // Let the router's 5 s debounced usage write land BEFORE the finally
  // below restores data/router-usage.json — otherwise the write could
  // recreate the file with fake usage after the restore.
  await new Promise((resolve) => setTimeout(resolve, 6000));
} finally {
  await restoreKeyStateBackup();
  await restoreRouterUsageBackup();
}

globalThis.fetch = realFetch;
console.log(`\nFAILOVER P9a PROOF: ${String(passed)} checks passed, 0 failed.`);
