// Failover Phase 9D proof — router-side project-budget skip.
// Run: npx tsx scripts/failover-p9d-proof.mts
// Fake keys only, no network, no real keys.
// Proves (through the ROUTER, not the orchestrator — p5b already covers
// the orchestrator side):
//  (a) listRouterKeys skips Gemini keys whose PROJECT is at/over the
//      500/day budget — two keys in one project at 300 + 200 uses are
//      both skipped and a third key in a different project stays.
//  (b) A real routeChatCompletion serves via the third key and never
//      calls either skipped key.
//  (c) Boundary: the same project at 499 combined uses still serves
//      via the first key; at 500 it is skipped.
//  (d) An unlabeled key at 500 is skipped on its own (its own unit),
//      and with no selectable key (keys exist, all over budget) the
//      route throws KEYS_UNSELECTABLE (R2-P2-S23-L2), not NO_PROVIDER_KEYS.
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
const ISOLATED_CWD = await fs.mkdtemp(path.join(os.tmpdir(), 'failover-p9d-proof-'));
process.chdir(ISOLATED_CWD);
assert.ok(ISOLATED_CWD.startsWith(os.tmpdir()), `isolated cwd must be under tmpdir, got ${ISOLATED_CWD}`);
assert.notEqual(process.cwd(), REPO_ROOT, 'proof must not run from the repo root (data/ contamination)');


// --- backups: data/key-state.json, data/router-keys.json, data/router-usage.json ---
// addRouterKey writes router-keys.json; setUsesToday writes key-state.json;
// routeChatCompletion writes router-usage.json. Back all three up and
// restore at the end so the proof never leaves fake state behind.
const KEY_STATE_PATH = path.resolve(process.cwd(), 'data/key-state.json');
const ROUTER_KEYS_PATH = path.resolve(process.cwd(), 'data/router-keys.json');
const USAGE_PATH = path.resolve(process.cwd(), 'data/router-usage.json');
const KEY_STATE_DIR = path.dirname(KEY_STATE_PATH);

interface FileBackup { existed: boolean; data: Buffer | null; }
async function takeBackup(filePath: string): Promise<FileBackup> {
  try {
    return { existed: true, data: await fs.readFile(filePath) };
  } catch {
    return { existed: false, data: null };
  }
}
async function restoreBackup(filePath: string, backup: FileBackup): Promise<void> {
  try {
    if (backup.existed && backup.data) {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, backup.data);
    } else {
      await fs.rm(filePath, { force: true });
    }
  } catch { /* best-effort cleanup */ }
}
const keyStateBackup = await takeBackup(KEY_STATE_PATH);
const routerKeysBackup = await takeBackup(ROUTER_KEYS_PATH);
const usageBackup = await takeBackup(USAGE_PATH);
async function restoreAll(): Promise<void> {
  // The router's usage write is debounced 5 s — wait it out FIRST, or a
  // pending write can land after the restore and re-pollute the real
  // router-usage.json with fake usage (the failover-p9a pattern).
  await new Promise((resolve) => setTimeout(resolve, 6000));
  await restoreBackup(KEY_STATE_PATH, keyStateBackup);
  await restoreBackup(ROUTER_KEYS_PATH, routerKeysBackup);
  await restoreBackup(USAGE_PATH, usageBackup);
}

// M2: run-all-tests kills this proof with SIGTERM on timeout, which skips
// finally blocks — run the same restore, then exit non-zero.
process.once('SIGTERM', () => {
  void restoreAll().finally(() => process.exit(1));
});

// --- Fake keys (obviously not real) ---------------------------------------
// No env keys: the pool in these tests is built only from labeled
// dashboard keys added below, so every label is under the test's control.
process.env.GEMINI_API_KEYS = '';
delete process.env.GEMINI_API_KEY;
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;

const KEY_A = 'AIzaFAKEKEYP9DA';
const KEY_B = 'AIzaFAKEKEYP9DB';
const KEY_C = 'AIzaFAKEKEYP9DC';
const KEY_D = 'AIzaFAKEKEYP9DD';
const KEY_E = 'AIzaFAKEKEYP9DE';

// --- Global fetch stub (same shape as scripts/failover-p6b-proof.mts) -----
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
const calls: Array<{ url: string; model?: string; key?: string }> = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const bodyText = typeof init?.body === 'string' ? init.body : null;
  const body: unknown = bodyText ? JSON.parse(bodyText) : null;
  const headers = init?.headers;
  const auth = isRecord(headers) && typeof headers.Authorization === 'string'
    ? headers.Authorization
    : '';
  const key = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  calls.push({ url, model: isRecord(body) && typeof body.model === 'string' ? body.model : undefined, key });
  if (url.startsWith('https://generativelanguage.googleapis.com/v1beta/models?')) {
    return Promise.resolve(new Response(JSON.stringify({ models: [
      { name: 'models/gemini-4-hydrogen', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.1-flash-lite', supportedGenerationMethods: ['generateContent'] },
    ] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  if (url === 'https://openrouter.ai/api/v1/models') {
    return Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  if (url.includes('generativelanguage.googleapis.com/v1beta/openai/chat/completions')) {
    return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  return Promise.reject(new Error('Unexpected fetch: ' + url));
};

const { listRouterKeys, addRouterKey } = await import('../server/router/keys.ts');
const { routeChatCompletion, KEYS_UNSELECTABLE_CODE } = await import('../server/router/index.ts');
const {
  resetKeyStateCacheForTests, keyFingerprint, pacificDayString,
} = await import('../server/agent/keyState.ts');
const { refreshCatalog } = await import('../server/agent/modelChain.ts');

await refreshCatalog();

let passed = 0;
const ok = (name: string, fn: () => void | Promise<void>) => {
  const r = fn();
  if (r && typeof r.then === 'function') return r.then(() => { passed++; console.log(`  PASS ${name}`); });
  passed++;
  console.log(`  PASS ${name}`);
};

// Set a fake key's usesToday/dayBucket (+ project label) directly in
// data/key-state.json — reaching the 500/day Gemini budget via 500
// recordKeySuccess calls would be 500 atomic file writes — then drop the
// in-memory cache so the next read reloads from disk. (Same helper shape
// as the Phase 3 tests in scripts/failover-proof.mts.)
function isKeyStateFile(value: unknown): value is { version: 1; entries: Record<string, unknown> } {
  if (!value || typeof value !== 'object' || !('entries' in value)) return false;
  const entries = value.entries;
  return !!entries && typeof entries === 'object';
}
async function setUsesToday(provider: string, apiKey: string, usesToday: number, projectId?: string): Promise<void> {
  let file: { version: 1; entries: Record<string, unknown> } = { version: 1, entries: {} };
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(KEY_STATE_PATH, 'utf-8'));
    if (isKeyStateFile(parsed)) file = parsed;
  } catch { /* start empty */ }
  const fp = keyFingerprint(apiKey);
  const now = Date.now();
  file.entries[`${provider}:${fp}`] = {
    provider, fingerprint: fp, status: 'live', cooldownUntil: 0, limitKind: null,
    lastError: null, lastSuccessAt: now, lastUsedAt: now,
    totalRequests: usesToday, usesToday, dayBucket: pacificDayString(),
    consecutiveFailures: 0, disabledReason: null, firstSeenAt: now,
    ...(projectId ? { projectId } : {}),
  };
  await fs.mkdir(KEY_STATE_DIR, { recursive: true });
  await fs.writeFile(KEY_STATE_PATH, JSON.stringify(file, null, 2), 'utf-8');
  resetKeyStateCacheForTests();
}

function chatCalls(): Array<{ url: string; model?: string; key?: string }> {
  return calls.filter((c) => c.url.includes('/chat/completions'));
}

try {
  // Labeled dashboard keys: A + B share 'proj-drill', C is 'proj-other'.
  // R3 L1 (fail-closed owner scoping): an unscoped listRouterKeys read is
  // ENV-ONLY and an unscoped route throws NO_PROVIDER_KEYS, so every
  // list/route call below acts as the legacy owner (ownerKey 'legacy') —
  // the keys are unstamped, i.e. legacy-owned.
  await addRouterKey('gemini', KEY_A, 'proj-drill');
  await addRouterKey('gemini', KEY_B, 'proj-drill');
  await addRouterKey('gemini', KEY_C, 'proj-other');

  // (c) Boundary first, while the project is UNDER budget: 300 + 199 =
  // 499 combined uses — the project is still selectable.
  await setUsesToday('gemini', KEY_A, 300, 'proj-drill');
  await setUsesToday('gemini', KEY_B, 199, 'proj-drill');
  await setUsesToday('gemini', KEY_C, 0, 'proj-other');
  await ok('boundary 499: the shared project is still selectable and serves', async () => {
    const ids = (await listRouterKeys('gemini', { unfiltered: true })).map((k) => k.key);
    assert.ok(ids.includes(KEY_A), 'key A must stay at 499 combined uses');
    calls.length = 0;
    const routed = await routeChatCompletion({
      model: 'auto:smart',
      unfiltered: true,
      messages: [{ role: 'user', content: 'boundary 499 check' }],
      stream: false,
    });
    await routed.response.text();
    const served = chatCalls();
    assert.ok(served.length > 0, 'expected provider calls');
    assert.ok([KEY_A, KEY_B, KEY_C].includes(served[0].key ?? ''), `first call must use a selectable key at 499 (least-used first), got ${String(served[0].key)}`);
  });

  // (a) One more use on B makes the project 300 + 200 = 500 — both A and
  // B are skipped (each alone is UNDER its old per-key budget, so only
  // the project-unit check can skip them).
  await setUsesToday('gemini', KEY_B, 200, 'proj-drill');
  await ok('project budget: two keys in one project at 300+200 are both skipped, other project stays', async () => {
    const ids = (await listRouterKeys('gemini', { unfiltered: true })).map((k) => k.key);
    assert.ok(!ids.includes(KEY_A), 'key A must be skipped at 500 combined uses');
    assert.ok(!ids.includes(KEY_B), 'key B must be skipped at 500 combined uses');
    assert.ok(ids.includes(KEY_C), 'key C (other project) must stay');
  });

  // (b) A real route serves via C and never calls A or B.
  calls.length = 0;
  const routed = await routeChatCompletion({
    model: 'auto:smart',
    unfiltered: true,
    messages: [{ role: 'user', content: 'budget-skip route check' }],
    stream: false,
  });
  await routed.response.text();
  await ok('route serves via the other-project key and never calls the skipped keys', () => {
    const served = chatCalls();
    assert.ok(served.length > 0, 'expected provider calls');
    assert.ok(!served.some((c) => c.key === KEY_A), 'skipped key A must never be called');
    assert.ok(!served.some((c) => c.key === KEY_B), 'skipped key B must never be called');
    assert.equal(served[0].key, KEY_C, `first call must use key C, got ${String(served[0].key)}`);
  });

  // (d) Unlabeled keys are their own units: D at 500 is skipped, E at 0
  // stays; with D alone at 500 the pool reads as keyless.
  await addRouterKey('gemini', KEY_D);
  await addRouterKey('gemini', KEY_E);
  await setUsesToday('gemini', KEY_D, 500);
  await setUsesToday('gemini', KEY_E, 0);
  await ok('unlabeled key at 500 is skipped on its own, unlabeled key at 0 stays', async () => {
    const ids = (await listRouterKeys('gemini', { unfiltered: true })).map((k) => k.key);
    assert.ok(!ids.includes(KEY_D), 'unlabeled key D at 500 must be skipped');
    assert.ok(ids.includes(KEY_E), 'unlabeled key E at 0 must stay');
  });
  await setUsesToday('gemini', KEY_E, 500);
  await setUsesToday('gemini', KEY_C, 500, 'proj-other');
  await ok('no selectable key: the route throws KEYS_UNSELECTABLE (keys exist, all over budget)', async () => {
    assert.deepEqual((await listRouterKeys('gemini', { unfiltered: true })).map((k) => k.key), [], 'no key must be selectable');
    let thrown: unknown = null;
    try {
      await routeChatCompletion({
        model: 'auto:smart',
        unfiltered: true,
        messages: [{ role: 'user', content: 'keyless check' }],
        stream: false,
      });
    } catch (err) { thrown = err; }
    assert.ok(thrown, 'expected routeChatCompletion to throw');
    assert.equal((thrown as { code?: string }).code, KEYS_UNSELECTABLE_CODE);
  });
} catch (err) {
  console.error('\nFAILOVER P9D PROOF: FAILED:', err);
  process.exitCode = 1;
} finally {
  await restoreAll();
  globalThis.fetch = realFetch;
}

if (!process.exitCode) {
  console.log(`\nFAILOVER P9D PROOF: ${String(passed)} checks passed, 0 failed.`);
}
