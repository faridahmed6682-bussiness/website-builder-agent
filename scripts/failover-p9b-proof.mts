// Failover Phase 9b proof — 429-drill: RPD park. Mocks/stubs ONLY, no real
// API keys, no network.
// Run: npx tsx scripts/failover-p9b-proof.mts
// Proves (one drill, end to end through the real router path):
//  1. The stub's 429 carries the exact signal production treats as RPD:
//     classifyRateLimit(429, 'Quota exceeded for quota metric
//     generate_requests_per_day_per_project') === 'rpd' (modelChain.ts).
//     The per-minute form of the same message classifies 'rpm' — so the
//     drill would fail if the wrong signal were stubbed.
//  2. A stubbed 429 RPD on the first Gemini key rotates to the second key
//     on the SAME model (gemini-4-hydrogen) and serves there.
//  3. recordKeyFailure parks the hit key until midnight Pacific
//     (cooldownUntil ~= nextMidnightPacificMs, status 'limited',
//     limitKind 'rpd', isKeyUsable false) — keyState.ts.
//  4. The router pool deprioritises the parked key: listRouterKeys orders
//     the healthy key first, the parked key last with cooldownUntil ~=
//     midnight Pacific and limitKind 'rpd'; routerKeyStatus reports it
//     'limited'. NOTE: listRouterKeys sorts cooldown-parked keys last, it
//     does NOT drop them (keys.ts: only over-budget / disabled keys are
//     dropped — a cooldown park must not silently remove a key from
//     selection). The skip is real in practice because the router's inner
//     key loop tries healthy keys first and returns on first success, so
//     the parked key is never attempted while a healthy key exists.
//  5. The orchestrator hard-skips it: after rehydrateKeyStats,
//     selectBestKey picks the second key, and getKeyPoolStatus shows the
//     parked key as 'cooldown' / 'rpd' with dailyResetAt ~= midnight.
//  6. The park survives a simulated restart (key-state cache dropped):
//     the store still reports the park and selectBestKey still picks the
//     second key after rehydrating from disk.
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
const ISOLATED_CWD = await fs.mkdtemp(path.join(os.tmpdir(), 'failover-p9b-proof-'));
process.chdir(ISOLATED_CWD);
assert.ok(ISOLATED_CWD.startsWith(os.tmpdir()), `isolated cwd must be under tmpdir, got ${ISOLATED_CWD}`);
assert.notEqual(process.cwd(), REPO_ROOT, 'proof must not run from the repo root (data/ contamination)');


// --- key-state backup -------------------------------------------------------
// Same pattern as scripts/failover-proof.mts: the proof's router tests
// persist fake-key state to data/key-state.json. Back it up up front and
// restore at the end so the proof never leaves fake state behind — or
// clobbers real state.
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
// saveUsageSoon). The route call is near the end of this drill, so the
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
// Gemini only, on purpose: the drill is about one provider's two keys.
const KEY_ONE = 'AIzaFAKEKEYP9BONE';
const KEY_TWO = 'AIzaFAKEKEYP9BTWO';
process.env.GEMINI_API_KEYS = `${KEY_ONE},${KEY_TWO}`;
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;

// The RPD signal production recognises (modelChain.ts classifyRateLimit):
// the Google quota-metric name for the per-day budget.
const RPD_MESSAGE = 'Quota exceeded for quota metric generate_requests_per_day_per_project';
const RPM_MESSAGE = 'Quota exceeded for quota metric generate_requests_per_minute_per_project';

const calls: Array<{ url: string; model?: string; key?: string }> = [];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function bodyModel(body: BodyInit | null | undefined): string | undefined {
  if (typeof body !== 'string') return undefined;
  const parsed: unknown = JSON.parse(body);
  if (isRecord(parsed) && typeof parsed['model'] === 'string') return parsed['model'];
  return undefined;
}

// --- Global fetch stub -----------------------------------------------------
// No network: discovery + chat completions are answered locally. The ONLY
// failure in the whole drill is the 429 RPD on KEY_ONE for
// gemini-4-hydrogen; every other call succeeds.
const realFetch = globalThis.fetch;
const stubFetch: typeof fetch = (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  const model = bodyModel(init?.body);
  const auth = new Headers(init?.headers).get('authorization') ?? '';
  const key = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : auth;
  calls.push({ url, model, key: key.slice(0, 16) });

  // Catalog discovery (same stub list as scripts/failover-proof.mts).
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

  // Gemini chat completions: 429 RPD for KEY_ONE on hydrogen, success else.
  if (url.includes('generativelanguage.googleapis.com/v1beta/openai/chat/completions')) {
    if (model === 'gemini-4-hydrogen' && key === KEY_ONE) {
      return Promise.resolve(new Response(JSON.stringify({ error: { message: RPD_MESSAGE, code: 429 } }),
        { status: 429, headers: { 'Content-Type': 'application/json' } }));
    }
    return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: 'ok from ' + (model ?? '') } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  if (url.includes('api.groq.com')) {
    return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: 'groq ok' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  if (url.includes('openrouter.ai/api/v1/chat/completions')) {
    return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: 'or ok' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  return Promise.reject(new Error('Unexpected fetch: ' + url));
};
globalThis.fetch = stubFetch;

const { refreshCatalog, classifyRateLimit, nextMidnightPacificMs } =
  await import('../server/agent/modelChain.ts');
const { routeChatCompletion } = await import('../server/router/index.ts');
const { listRouterKeys, routerKeyStatus } = await import('../server/router/keys.ts');
const { rehydrateKeyStats, getKeyPoolStatus, selectBestKey } = await import('../server/agent/apiOrchestrator.ts');
const { getKeyState, isKeyUsable, resetKeyStateCacheForTests } = await import('../server/agent/keyState.ts');

let passed = 0;
const ok = (name: string, fn: () => void) => { fn(); passed++; console.log(`  PASS ${name}`); };

// Shared across checks: the orchestrator pool for the two fake keys.
const orchKeys = [
  { id: 'p9b-one', provider: 'gemini' as const, name: 'p9b one', apiKey: KEY_ONE, model: 'gemini-4-hydrogen', isActive: true, rpmLimit: 15 },
  { id: 'p9b-two', provider: 'gemini' as const, name: 'p9b two', apiKey: KEY_TWO, model: 'gemini-4-hydrogen', isActive: true, rpmLimit: 15 },
];

try {
  // 1. The signal: the stub's 429 message is what production calls RPD.
  ok('signal: generate_requests_per_day_per_project classifies rpd (rpm control: rpm)', () => {
    assert.equal(classifyRateLimit(429, RPD_MESSAGE), 'rpd');
    assert.equal(classifyRateLimit(429, RPM_MESSAGE), 'rpm');
  });

  // 2. The drill: 429 RPD on KEY_ONE rotates to KEY_TWO, same model.
  const counts = await refreshCatalog();
  console.log('catalog counts:', JSON.stringify(counts));
  assert.equal(counts.geminiLive, 3);
  calls.length = 0;
  const result = await routeChatCompletion({
      unfiltered: true,
    model: 'auto:smart',
    messages: [{ role: 'user', content: 'build a landing page' }],
    stream: false,
  });
  const servedText = await result.response.text();
  console.log('  served model:', result.model, '| provider:', result.provider, '| key:', result.keyName);
  console.log('  provider calls:', calls.filter((c) => c.model).map((c) => `${String(c.model)}@${String(c.key)}`).join(' | '));
  ok('drill: 429 RPD on key one rotates to key two on the SAME model and serves', () => {
    assert.equal(result.provider, 'gemini');
    assert.equal(result.model, 'gemini-4-hydrogen');
    assert.ok(servedText.includes('gemini-4-hydrogen'));
    const hydrogenCalls = calls.filter((c) => c.model === 'gemini-4-hydrogen');
    assert.equal(hydrogenCalls.length, 2, `expected 2 hydrogen attempts, got ${String(hydrogenCalls.length)}`);
    assert.equal(hydrogenCalls[0].key, KEY_ONE.slice(0, 16), 'first attempt must be the RPD key');
    assert.equal(hydrogenCalls[1].key, KEY_TWO.slice(0, 16), 'second attempt must be the healthy key');
  });

  // 3. Key-state park: KEY_ONE parked until midnight Pacific; KEY_TWO live.
  const expectedMidnight = nextMidnightPacificMs();
  const sOne = await getKeyState('gemini', KEY_ONE);
  const sTwo = await getKeyState('gemini', KEY_TWO);
  console.log('  RPD cooldownUntil vs midnight Pacific:', sOne?.cooldownUntil, 'vs', expectedMidnight);
  ok('keyState: RPD parks key one until midnight Pacific, key two stays usable', () => {
    assert.ok(sOne);
    assert.equal(sOne.status, 'limited');
    assert.equal(sOne.limitKind, 'rpd');
    assert.ok(Math.abs(sOne.cooldownUntil - expectedMidnight) < 2000,
      `cooldownUntil ${String(sOne.cooldownUntil)} != midnight Pacific ${String(expectedMidnight)}`);
    assert.ok(sTwo);
    assert.equal(sTwo.status, 'live');
  });
  const usableOne = await isKeyUsable('gemini', KEY_ONE);
  const usableTwo = await isKeyUsable('gemini', KEY_TWO);
  ok('keyState: parked key is not usable, healthy key is', () => {
    assert.equal(usableOne, false);
    assert.equal(usableTwo, true);
  });

  // 4. Router pool: healthy key first, parked key last with a midnight
  // cooldown; status view reports the parked key 'limited'.
  const routerKeys = await listRouterKeys('gemini', { unfiltered: true });
  const idxOne = routerKeys.findIndex((k) => k.key === KEY_ONE);
  const idxTwo = routerKeys.findIndex((k) => k.key === KEY_TWO);
  const routerOne = routerKeys[idxOne];
  const statuses = await routerKeyStatus(undefined, undefined, { unfiltered: true }) /* C03-L8: unscoped status fails closed; internal listing is explicit */;
  const statusOne = statuses.find((s) => s.id === routerOne.id);
  const statusTwo = statuses.find((s) => s.id === routerKeys[idxTwo].id);
  console.log('  router order:', routerKeys.map((k) => `${k.key.slice(0, 16)}:${k.limitKind ?? 'live'}`).join(' -> '));
  ok('router: listRouterKeys orders the healthy key first, parked key last with a midnight-Pacific cooldown', () => {
    assert.ok(idxTwo !== -1 && idxOne !== -1, 'both fake keys must be listed');
    assert.ok(idxTwo < idxOne, 'healthy key must sort before the parked key');
    assert.equal(routerOne.limitKind, 'rpd');
    assert.ok(Math.abs(routerOne.cooldownUntil - nextMidnightPacificMs()) < 5000,
      `router cooldownUntil ${String(routerOne.cooldownUntil)} != midnight Pacific ${String(nextMidnightPacificMs())}`);
  });
  ok("router: routerKeyStatus reports the parked key 'limited', the healthy key 'live'", () => {
    assert.ok(statusOne);
    assert.ok(statusTwo);
    assert.equal(statusOne.status, 'limited');
    assert.equal(statusOne.limitKind, 'rpd');
    assert.equal(statusTwo.status, 'live');
  });

  // 5. Orchestrator: after rehydrate, selectBestKey picks the healthy key;
  // the pool status shows the park as cooldown/rpd with a midnight reset.
  await rehydrateKeyStats(orchKeys);
  const poolStatus = getKeyPoolStatus(orchKeys);
  const stOne = poolStatus.find((s) => s.id === 'p9b-one');
  const expectedMidnight2 = nextMidnightPacificMs();
  ok('orchestrator: selectBestKey skips the parked key and picks the healthy key', () => {
    const picked = selectBestKey(orchKeys);
    assert.ok(picked.key);
    assert.equal(picked.key.id, 'p9b-two', `expected p9b-two, got ${picked.key.id}`);
  });
  ok('orchestrator: pool status shows the park as cooldown/rpd with dailyResetAt at midnight Pacific', () => {
    assert.ok(stOne);
    assert.equal(stOne.status, 'cooldown');
    assert.equal(stOne.limitKind, 'rpd');
    const resetAt = stOne.dailyResetAt;
    assert.ok(resetAt !== null && Math.abs(resetAt - expectedMidnight2) < 2000,
      `dailyResetAt ${String(resetAt)} != midnight Pacific ${String(expectedMidnight2)}`);
  });

  // 6. Simulated restart: drop the key-state cache (disk is the source of
  // truth) — the park is still there and both paths still skip the key.
  resetKeyStateCacheForTests();
  const sOneAfterRestart = await getKeyState('gemini', KEY_ONE);
  const routerKeysAfterRestart = await listRouterKeys('gemini', { unfiltered: true });
  const idxOneAfter = routerKeysAfterRestart.findIndex((k) => k.key === KEY_ONE);
  const idxTwoAfter = routerKeysAfterRestart.findIndex((k) => k.key === KEY_TWO);
  await rehydrateKeyStats(orchKeys);
  ok('restart: RPD park survives a simulated restart and both paths still skip the parked key', () => {
    assert.ok(sOneAfterRestart);
    assert.equal(sOneAfterRestart.status, 'limited');
    assert.equal(sOneAfterRestart.limitKind, 'rpd');
    assert.ok(Math.abs(sOneAfterRestart.cooldownUntil - nextMidnightPacificMs()) < 2000,
      `cooldownUntil ${String(sOneAfterRestart.cooldownUntil)} != midnight Pacific after restart`);
    assert.ok(idxTwoAfter !== -1 && idxOneAfter !== -1 && idxTwoAfter < idxOneAfter,
      'healthy key must still sort before the parked key after restart');
    assert.ok(Math.abs(routerKeysAfterRestart[idxOneAfter].cooldownUntil - nextMidnightPacificMs()) < 5000,
      'router cooldownUntil must still be ~= midnight Pacific after restart');
    const picked = selectBestKey(orchKeys);
    assert.ok(picked.key);
    assert.equal(picked.key.id, 'p9b-two', `expected p9b-two after restart, got ${picked.key.id}`);
  });
} finally {
  await restoreAll();
}

globalThis.fetch = realFetch;
console.log(`\nFAILOVER P9B PROOF: ${String(passed)} checks passed, 0 failed.`);
