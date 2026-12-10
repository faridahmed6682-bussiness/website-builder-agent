// Round-2 security audit fixes (2026-12-03) — N3/N4/N5.
//
// N3 (R1 M2 residual): the Antigravity coder leased Gemini keys from the
// UNFILTERED pool when the pinned key failed — another pairing's key,
// held up to the 10-min Antigravity timeout. The owner key is now
// threaded through antigravityCoderFn({ ownerKey }) into listRouterKeys.
// N4 (R1 M2 residual): the intent-gate Decision 1 call ran on the
// unfiltered pool for every unclear turn — decideIntent now takes the
// caller's ownerKey and the chat-turn path passes it.
// N5: addSystemLog stored raw provider error text; owner-readable logs
// could carry another pairing's key material. message + details are
// scrubbed before storing (the A20 M8 check covers details; this file
// also covers message).
//
// Every check below is a NEGATIVE CONTROL where the finding allows it:
// another pairing's key must NOT be leased or sent — each assertion
// FAILS on the pre-fix behaviour and passes only with the fix.
//
// Run: npx tsx server/agent/__tests__/test-r2-security-fixes.ts
// Exit 0 on pass, non-zero on failure.
//
// No live services needed: all state lives in a temp cwd's data/ dir
// (chdir BEFORE importing — the agent modules resolve data paths at
// load), keys are fake values, fetch is stubbed (the Decision endpoint
// only — any other fetch is a failure).

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AntigravityTaskResult, StartAntigravityTaskOptions } from '../antigravity.ts';

const PAIRING_A = 'aa'.repeat(16);
const PAIRING_B = 'bb'.repeat(16);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const FAKE_ROUTER_KEY_A = 'fake-router-key-a-r2';
const FAKE_ROUTER_KEY_B = 'fake-router-key-b-r2';
const FAKE_SECRET_KEY_A = 'fake-secret-key-a-r2';
const FAKE_SECRET_KEY_B = 'fake-secret-key-b-r2';
const FAKE_LOG_KEY = 'AIzaFakeLogKeyForTest000000000000000000';

process.env.SERVER_AUTH_TOKEN = 'r2-test-server-token-0123456789abcdef';
process.env.GITHUB_TOKEN_ENCRYPTION_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.GEMINI_API_KEY = '';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';

const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r2-secfix-'));
process.chdir(TMP_DIR);

// --- Fixtures ---------------------------------------------------------------
await fs.mkdir(path.join(TMP_DIR, 'data'), { recursive: true });
// Router pool: one Gemini key per pairing (addedBy stamps).
await fs.writeFile(path.join(TMP_DIR, 'data', 'router-keys.json'), JSON.stringify([
  { id: 'rk-a', provider: 'gemini', key: FAKE_ROUTER_KEY_A, addedBy: PAIRING_A },
  { id: 'rk-b', provider: 'gemini', key: FAKE_ROUTER_KEY_B, addedBy: PAIRING_B },
]), 'utf-8');
// Secrets pool: one Gemini key per pairing (addedBy stamps).
await fs.writeFile(path.join(TMP_DIR, '.secrets.json'), JSON.stringify([
  { id: 'sk-a', provider: 'gemini', name: 'A key', apiKey: FAKE_SECRET_KEY_A, isActive: true, addedBy: PAIRING_A },
  { id: 'sk-b', provider: 'gemini', name: 'B key', apiKey: FAKE_SECRET_KEY_B, isActive: true, addedBy: PAIRING_B },
]), 'utf-8');

const { antigravityCoderFn } = await import('../antigravityCoder.ts');
const { keyFingerprint } = await import('../keyState.ts');
const { decideIntent } = await import('../intentGate.ts');
const { DECISIONS_ENDPOINT } = await import('../decisionApi.ts');
const { addSystemLog, getSystemLogs } = await import('../apiOrchestrator.ts');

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

// --- Fetch stub: the Decision endpoint only ---------------------------------
const decisionKeys: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
  const url = String(input);
  if (url === DECISIONS_ENDPOINT) {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    decisionKeys.push(headers['x-goog-api-key'] || '');
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { questions?: Record<string, unknown> };
    const answers: Record<string, unknown> = {};
    for (const key of Object.keys(body.questions ?? {})) {
      answers[key] = { type: 'choice', choice: 'task', probabilities: { casual: 0.2, task: 0.8 }, confidence: 0.8 };
    }
    return new Response(JSON.stringify({ answers }), { status: 200 });
  }
  return Promise.reject(new Error(`Unexpected fetch in test: ${url}`));
};

// --- Fake Antigravity task (mirrors scripts/antigravity-coder-proof.mts) ---
const taskApiKeys: string[] = [];
function makeFakeStartTask() {
  return async (opts: StartAntigravityTaskOptions): Promise<AntigravityTaskResult> => {
    taskApiKeys.push(opts.apiKey);
    const dir = opts.snapshotDir ?? '';
    await fs.writeFile(path.join(dir, 'index.html'), '<h1>hello</h1>', 'utf-8');
    return {
      status: 'completed',
      interactionId: 'int-fake-r2',
      environmentId: 'env-fake-r2',
      outputText: 'done',
      usage: { total_tokens: 10, total_input_tokens: 8, total_output_tokens: 2, total_cached_tokens: 0 },
      files: [{ path: 'index.html', size: 14 }],
      snapshotDir: dir,
    };
  };
}

const CODER_OPTS = {
  system: 'You are a background Coder worker.',
  user: 'Task: build the shop page.\nFiles: index.html.',
  chain: ['gemini-4-hydrogen'],
  maxTokens: 8000,
  timeoutMs: 90000,
};

// ---------------------------------------------------------------------------
// N3 — Antigravity coder leases only the caller's own keys
// ---------------------------------------------------------------------------
await check('N3: Antigravity coder (default key list) leases only the caller key', async () => {
  taskApiKeys.length = 0;
  const coder = antigravityCoderFn({
    ownerKey: PAIRING_B,
    startTask: makeFakeStartTask(),
    // No listGeminiKeys injection: the DEFAULT list must be owner-scoped.
    leaseKeyFn: () => Promise.resolve(true),
    releaseKeyFn: () => Promise.resolve(undefined),
  });
  const result = await coder({ ...CODER_OPTS, leaseHolder: 'parallel-build:r2-test' });
  assert.strictEqual(taskApiKeys.length, 1, 'startTask called once');
  assert.ok(
    taskApiKeys[0] === FAKE_ROUTER_KEY_B || taskApiKeys[0] === FAKE_SECRET_KEY_B,
    `coder must run on B's key, got ${taskApiKeys[0]}`,
  );
  assert.ok(!result.text.includes(FAKE_ROUTER_KEY_A) && !result.text.includes(FAKE_SECRET_KEY_A), 'no A key material in the result');
  assert.strictEqual(result.keyId, 'rk-b', 'keyId names the B router key actually used');
});

await check('N3: Antigravity coder fails rather than falling through to another pairing key', async () => {
  taskApiKeys.length = 0;
  const coder = antigravityCoderFn({
    ownerKey: PAIRING_B,
    startTask: makeFakeStartTask(),
    // Every B key fails to lease (already leased elsewhere, or an error).
    leaseKeyFn: (apiKey: string) => Promise.resolve(apiKey !== FAKE_ROUTER_KEY_B && apiKey !== FAKE_SECRET_KEY_B),
    releaseKeyFn: () => Promise.resolve(undefined),
  });
  await assert.rejects(
    coder({
      ...CODER_OPTS,
      leaseHolder: 'parallel-build:r2-test-fallthrough',
      pinKeyFingerprint: keyFingerprint(FAKE_ROUTER_KEY_B),
    }),
    /no Gemini key could be leased/,
    'with no B key leasable the coder must fail, not spend A’s key',
  );
  assert.strictEqual(taskApiKeys.length, 0, 'startTask must never run on another pairing’s key');
});

await check('N3: Antigravity coder forwards ownerKey to the injected key list', async () => {
  const seen: Array<{ holder: string; ownerKey?: string }> = [];
  const coder = antigravityCoderFn({
    ownerKey: PAIRING_B,
    startTask: makeFakeStartTask(),
    listGeminiKeys: (holder: string, ownerKey?: string) => {
      seen.push({ holder, ownerKey });
      return Promise.resolve([]);
    },
    leaseKeyFn: () => Promise.resolve(true),
    releaseKeyFn: () => Promise.resolve(undefined),
  });
  await assert.rejects(coder({ ...CODER_OPTS, leaseHolder: 'parallel-build:r2-test-forward' }), /no Gemini key could be leased/);
  assert.strictEqual(seen.length, 1, 'key list consulted once');
  assert.strictEqual(seen[0].ownerKey, PAIRING_B, 'the key list must receive the caller’s ownerKey');
});

await check('N3: parallelBuild threads runOwnerKey into antigravityCoderFn', async () => {
  const src = await fs.readFile(path.join(REPO_ROOT, 'server', 'agent', 'parallelBuild.ts'), 'utf-8');
  // 4f59430 added googleSub alongside the owner key (the coder's default
  // key list passes both to listRouterKeys) — the ownerKey threading the
  // check pins is still there, now with the uid as well.
  assert.ok(src.includes('antigravityCoderFn({ ownerKey: runOwnerKey, googleSub: runGoogleSub })'), 'runParallelCoders must pass its owner key at construction');
});

// ---------------------------------------------------------------------------
// N4 — intent-gate Decision 1 call runs on the caller's own keys
// ---------------------------------------------------------------------------
await check('N4: decideIntent sends the Decision call on the caller’s key only', async () => {
  decisionKeys.length = 0;
  const intent = await decideIntent('some unclear message', [], undefined, PAIRING_B);
  assert.strictEqual(intent, 'task', 'the stubbed confident Decision answer classifies as task');
  assert.ok(decisionKeys.length >= 1, 'a Decision call must have been made');
  const bKeys = new Set([FAKE_ROUTER_KEY_B, FAKE_SECRET_KEY_B]);
  for (const k of decisionKeys) {
    assert.ok(bKeys.has(k), `Decision call must use B’s key, got ${k}`);
  }
});

await check('N4: decideIntent threads ownerKey to the fast-model classifier', async () => {
  const src = await fs.readFile(path.join(REPO_ROOT, 'server', 'agent', 'intentGate.ts'), 'utf-8');
  // 4f59430 added googleSub alongside the owner key through decideIntent
  // -> classifyWithFastModel (the cheap-model fallback passes the uid to
  // chatOnce so the caller's Firestore pool keys are visible); the
  // ownerKey forwarding the check pins is unchanged. The Decision-1 call
  // itself stays ownerKey-scoped (classifyWithDecision has no uid param
  // — decideWithGemini reads ownerKey-scoped stores only).
  assert.ok(src.includes('return classifyWithFastModel(prompt, ownerKey, googleSub)'), 'decideIntent must forward ownerKey to classifyWithFastModel');
  assert.ok(src.includes('classifyWithDecision(prompt, ownerKey, googleSub)'), 'classifyWithFastModel must forward ownerKey to the Decision call');
  const orch = await fs.readFile(path.join(REPO_ROOT, 'server', 'agent', 'apiOrchestrator.ts'), 'utf-8');
  assert.ok(orch.includes('decideIntent(initialLastMessage, history, midTaskState, turnOwnerKey, turnGoogleSub)'), 'the chat-turn path must pass the caller’s owner key');
});

// ---------------------------------------------------------------------------
// N5 — system logs never store key-shaped values (message as well as details)
// ---------------------------------------------------------------------------
await check('N5: addSystemLog scrubs key material from message', () => {
  addSystemLog({
    level: 'error',
    category: 'execution',
    message: `provider failed with key ${FAKE_LOG_KEY} end`,
  });
  const latest = getSystemLogs()[0];
  assert.ok(latest, 'a log entry must exist');
  assert.strictEqual(latest.message.includes(FAKE_LOG_KEY), false, 'message must not store the key');
  assert.strictEqual(latest.message.includes('AIza'), false, 'message must not store any AIza-shaped value');
  assert.ok(!getSystemLogs().some((e) => `${e.message} ${e.details || ''}`.includes(FAKE_LOG_KEY)), 'no stored entry may hold the key');
});

globalThis.fetch = realFetch;

if (failures.length > 0) {
  console.error(`r2-security-fixes: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`r2-security-fixes: all ${String(checks)} checks passed`);
