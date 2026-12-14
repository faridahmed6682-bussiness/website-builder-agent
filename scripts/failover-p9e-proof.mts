// Failover Phase 9E proof — attribution drill.
// Run: npx tsx scripts/failover-p9e-proof.mts
// Fake keys only, no network, no real keys.
// Proves:
//  (a) The parallel-coder ledger step carries the serving key: a direct
//      addLlmStep with keyName stores it on the step (and a step without
//      keyName has none). — passes on this base.
//  (b) Fake routeChatCompletion turns served by two different keys
//      produce one router-usage.json byKey entry per serving key,
//      keyed by the key's 12-char fingerprint prefix (never a key
//      value or a full fingerprint), with per-key request counts.
//  (c) A legacy router-usage.json without byKey loads fine (per-model
//      data untouched) and gains a byKey map after a turn.
//  On a base without the Phase 7 byKey work (b) and (c) fail and are
//  reported as known failures; on the integrated branch they must pass.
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
const ISOLATED_CWD = await fs.mkdtemp(path.join(os.tmpdir(), 'failover-p9e-proof-'));
process.chdir(ISOLATED_CWD);
assert.ok(ISOLATED_CWD.startsWith(os.tmpdir()), `isolated cwd must be under tmpdir, got ${ISOLATED_CWD}`);
assert.notEqual(process.cwd(), REPO_ROOT, 'proof must not run from the repo root (data/ contamination)');


// --- backups: data/key-state.json, data/router-usage.json -----------------
// routeChatCompletion writes router-usage.json; the ledger test is
// in-memory only. Back both up and restore at the end so the proof
// never leaves fake state behind.
const KEY_STATE_PATH = path.resolve(process.cwd(), 'data/key-state.json');
const USAGE_PATH = path.resolve(process.cwd(), 'data/router-usage.json');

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
const usageBackup = await takeBackup(USAGE_PATH);
async function restoreAll(): Promise<void> {
  await restoreBackup(KEY_STATE_PATH, keyStateBackup);
  await restoreBackup(USAGE_PATH, usageBackup);
}

// M2: run-all-tests kills this proof with SIGTERM on timeout, which skips
// finally blocks — settle the router's 5 s debounced usage write first
// (the in-try settle only runs if the drill reaches its end), restore,
// then exit non-zero.
process.once('SIGTERM', () => {
  void (async () => {
    await new Promise((resolve) => setTimeout(resolve, 6000));
    await restoreAll();
  })().finally(() => process.exit(1));
});

// --- Fake keys (obviously not real) ---------------------------------------
process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYP9EA,AIzaFAKEKEYP9EB';
process.env.GROQ_API_KEYS = '';
delete process.env.GROQ_API_KEY;
process.env.OPENROUTER_API_KEYS = '';
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;

const KEY_A = 'AIzaFAKEKEYP9EA';
const KEY_B = 'AIzaFAKEKEYP9EB';

// --- Global fetch stub (same shape as scripts/failover-p6b-proof.mts) -----
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
const realFetch = globalThis.fetch;
globalThis.fetch = (input: string | URL | Request): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  if (url.startsWith('https://generativelanguage.googleapis.com/v1beta/models?key=')) {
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

const { listRouterKeys } = await import('../server/router/keys.ts');
const { routeChatCompletion } = await import('../server/router/index.ts');
const { fingerprintPrefix, keyFingerprint } = await import('../server/agent/keyState.ts');
const { newTurnUsage, addLlmStep } = await import('../server/agent/usage.ts');
const { refreshCatalog } = await import('../server/agent/modelChain.ts');

// M1: the try/finally that restores the backups starts HERE, before the
// legacy-fixture write and the listRouterKeys asserts — the write
// overwrites the real data/router-usage.json, so any throw after it must
// still restore.
let passed = 0;
const failures: string[] = [];
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  PASS ${name}`);
  } catch (err) {
    failures.push(name);
    console.log(`  FAIL ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
try {
await refreshCatalog();

// A legacy router-usage.json: per-model entries at the TOP level (the
// real file shape — see saveUsageSoon), no byKey. The router must load
// it fine and gain byKey. Written BEFORE the router module loads
// (loadUsage runs once per process).
await fs.mkdir(path.dirname(USAGE_PATH), { recursive: true });
await fs.writeFile(USAGE_PATH, JSON.stringify({
  'gemini-3.8-flash': { requests: 7, promptTokens: 70, completionTokens: 7 },
}, null, 2), 'utf-8');

const allGemini = await listRouterKeys('gemini', { unfiltered: true });
const keyA = allGemini.find((k) => k.key === KEY_A);
const keyB = allGemini.find((k) => k.key === KEY_B);
assert.ok(keyA, 'expected fake key A in the router pool');
assert.ok(keyB, 'expected fake key B in the router pool');
const prefixA = fingerprintPrefix(keyFingerprint(KEY_A));
const prefixB = fingerprintPrefix(keyFingerprint(KEY_B));

  // (a) Ledger step carries keyName (direct addLlmStep check).
  await check('ledger: addLlmStep with keyName stores it on the step', () => {
    const turn = newTurnUsage('p9e-ledger');
    addLlmStep(turn, {
      kind: 'llm', model: 'gemini-3.8-flash', provider: 'gemini',
      keyName: keyA.id, tier: 0, promptTokens: 10, completionTokens: 5, estimated: false,
    });
    assert.equal(turn.steps.length, 1);
    assert.equal(turn.steps[0].keyName, keyA.id);
    const turn2 = newTurnUsage('p9e-ledger-2');
    addLlmStep(turn2, {
      kind: 'llm', model: 'gemini-3.8-flash', provider: 'gemini',
      tier: 0, promptTokens: 10, completionTokens: 5, estimated: false,
    });
    assert.equal(turn2.steps[0].keyName, undefined, 'a step without keyName must have none');
  });

  // (b) Two turns, one pinned to each key, then read router-usage.json.
  // Direct model (not auto:smart) so the served model is deterministic.
  const routedA = await routeChatCompletion({
      unfiltered: true,
    model: 'gemini-3.8-flash',
    messages: [{ role: 'user', content: 'attribution turn A' }],
    stream: false,
    pinKeyId: keyA.id,
  });
  await routedA.response.text();
  const routedB = await routeChatCompletion({
      unfiltered: true,
    model: 'gemini-3.8-flash',
    messages: [{ role: 'user', content: 'attribution turn B' }],
    stream: false,
    pinKeyId: keyB.id,
  });
  await routedB.response.text();
  // The usage file is written by a 5 s debounced save (saveUsageSoon) —
  // wait past it before reading the file, as the p7b proof does.
  await new Promise((resolve) => { setTimeout(resolve, 6000); });
  await check('router: byKey gains one entry per serving key prefix', async () => {
    const parsed: unknown = JSON.parse(await fs.readFile(USAGE_PATH, 'utf-8'));
    assert.ok(isRecord(parsed), 'router-usage.json must parse to an object');
    const byKey = parsed.byKey;
    assert.ok(isRecord(byKey), 'router-usage.json must have a byKey map');
    const entryA = byKey[prefixA];
    const entryB = byKey[prefixB];
    assert.ok(isRecord(entryA), `byKey must have an entry for key A prefix ${prefixA}`);
    assert.ok(isRecord(entryB), `byKey must have an entry for key B prefix ${prefixB}`);
    assert.equal(entryA.requests, 1, 'key A must have 1 request');
    assert.equal(entryB.requests, 1, 'key B must have 1 request');
    assert.ok(typeof entryA.lastUsedAt === 'number' && entryA.lastUsedAt > 0, 'key A entry must carry lastUsedAt');
  });

  // (c) The legacy per-model data survived the load + the turns: the
  // top-level gemini-3.8-flash entry keeps its 7 requests plus the 2
  // turns, and the file gained a byKey map.
  await check('router: legacy per-model data untouched, file gained byKey', async () => {
    const parsed: unknown = JSON.parse(await fs.readFile(USAGE_PATH, 'utf-8'));
    assert.ok(isRecord(parsed), 'router-usage.json must parse to an object');
    const flash = parsed['gemini-3.8-flash'];
    assert.ok(isRecord(flash), 'the legacy gemini-3.8-flash entry must survive');
    assert.equal(flash.requests, 9, 'legacy 7 requests + 2 turns must total 9');
    assert.ok(isRecord(parsed.byKey), 'the legacy file must have gained a byKey map');
  });
} catch (err) {
  console.error('\nFAILOVER P9E PROOF: FAILED:', err);
  process.exitCode = 1;
} finally {
  await restoreAll();
  globalThis.fetch = realFetch;
}

console.log(`\nFAILOVER P9E PROOF: ${String(passed)} checks passed, ${String(failures.length)} failed.`);
if (failures.length) {
  console.log('Failures (on the integrated branch these must all pass):');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
// L1: the outer catch above sets process.exitCode = 1 on a failure path
// where failures.length stays 0 — printing success here anyway asserts
// a pass after a failure. Only claim success when the run really passed.
if (!process.exitCode) {
  console.log('All attribution checks passed.');
}
