// Failover Phase 7B proof — router per-key attribution (byKey).
// Run: npx tsx scripts/failover-p7b-proof.mts
// Fake keys only, no network, no real keys.
// Proves:
//  (a) After fake routeChatCompletion turns, data/router-usage.json
//      contains byKey entries for the serving key prefixes (12-char
//      fingerprint prefixes) with correct request counts.
//  (b) A legacy router-usage.json WITHOUT byKey loads without error and
//      gains byKey on the next write; its per-model counts are preserved
//      and only incremented by the new turns.
//  (c) Per-model counts are unchanged in shape: requests/tokens still
//      accumulate per model exactly as before.
//  (d) A streaming turn is attributed to its serving key too
//      (meterStreamUsage threads the prefix through).
//  (e) No full key value and no full fingerprint ever lands in the file.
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
const ISOLATED_CWD = await fs.mkdtemp(path.join(os.tmpdir(), 'failover-p7b-proof-'));
process.chdir(ISOLATED_CWD);
assert.ok(ISOLATED_CWD.startsWith(os.tmpdir()), `isolated cwd must be under tmpdir, got ${ISOLATED_CWD}`);
assert.notEqual(process.cwd(), REPO_ROOT, 'proof must not run from the repo root (data/ contamination)');


// --- backups: data/key-state.json AND data/router-usage.json --------------
// The proof's router turns persist fake-key state to data/key-state.json
// (recordRouterKeySuccess) and usage to data/router-usage.json (the
// debounced saveUsageSoon). Back each up up front and restore at the end
// so the proof never leaves fake state behind — or clobbers real state.
// Back up if present, remove if the proof created it (p5b pattern).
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
process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYP7A,AIzaFAKEKEYP7B';
process.env.GROQ_API_KEYS = '';
delete process.env.GROQ_API_KEY;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;

const FAKE_A = 'AIzaFAKEKEYP7A';
const FAKE_B = 'AIzaFAKEKEYP7B';

// --- Global fetch stub (same shape as scripts/failover-proof.mts) ---------
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
const realFetch = globalThis.fetch;
globalThis.fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const bodyText = typeof init?.body === 'string' ? init.body : null;
  const body: unknown = bodyText ? JSON.parse(bodyText) : null;
  const model = isRecord(body) && typeof body.model === 'string' ? body.model : undefined;
  const stream = isRecord(body) && typeof body.stream === 'boolean' ? body.stream : false;
  if (url.includes('generativelanguage.googleapis.com/v1beta/openai/chat/completions')) {
    if (stream) {
      // SSE: one content chunk, then a usage chunk, then [DONE].
      const sse = [
        'data: {"choices":[{"delta":{"content":"streamed ok"}}]}',
        'data: {"choices":[{"delta":{}}],"usage":{"prompt_tokens":5,"completion_tokens":3}}',
        'data: [DONE]',
        '',
      ].join('\n');
      return Promise.resolve(new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
    }
    return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: 'ok from ' + String(model) } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  return Promise.reject(new Error('Unexpected fetch: ' + url));
};

// --- Legacy usage file (NO byKey) BEFORE the router module loads ----------
// loadUsage runs once per process (usageLoaded flag), so the legacy file
// must be in place before the first import of server/router/index.ts.
// M1: the try/finally that restores the backups starts HERE, before the
// fixture write — the write overwrites the real data/router-usage.json,
// so any throw after it (imports included) must still restore.
const LEGACY_MODEL = 'gemini-3.8-flash';
let passed = 0;
const ok = (name: string, fn: () => void) => { fn(); passed++; console.log(`  PASS ${name}`); };
const sleep = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });
try {
await fs.mkdir(path.dirname(USAGE_PATH), { recursive: true });
await fs.writeFile(USAGE_PATH, JSON.stringify({
  [LEGACY_MODEL]: { requests: 7, promptTokens: 70, completionTokens: 35 },
}, null, 2), 'utf-8');

const { routeChatCompletion } = await import('../server/router/index.ts');
const { listRouterKeys } = await import('../server/router/keys.ts');
const { keyFingerprint, fingerprintPrefix, resetKeyStateCacheForTests } = await import('../server/agent/keyState.ts');

  const geminiKeys = await listRouterKeys('gemini', { unfiltered: true });
  const keyA = geminiKeys.find((k) => k.key === FAKE_A);
  const keyB = geminiKeys.find((k) => k.key === FAKE_B);
  assert.ok(keyA, 'fake key A must be in the router pool');
  assert.ok(keyB, 'fake key B must be in the router pool');
  const prefixA = fingerprintPrefix(keyFingerprint(FAKE_A));
  const prefixB = fingerprintPrefix(keyFingerprint(FAKE_B));
  assert.equal(prefixA.length, 12, 'prefix A must be 12 chars');
  assert.equal(prefixB.length, 12, 'prefix B must be 12 chars');
  assert.notEqual(prefixA, prefixB, 'the two fake keys must have distinct prefixes');

  // (a/c) Three non-stream turns, pinned: A, B, A. Each returns usage
  // {prompt_tokens: 1, completion_tokens: 1}.
  const r1 = await routeChatCompletion({ unfiltered: true, model: LEGACY_MODEL, messages: [{ role: 'user', content: 'hi one' }], stream: false, pinKeyId: keyA.id });
  assert.equal(r1.model, LEGACY_MODEL);
  assert.equal(r1.keyName, keyA.name);
  const r2 = await routeChatCompletion({ unfiltered: true, model: LEGACY_MODEL, messages: [{ role: 'user', content: 'hi two' }], stream: false, pinKeyId: keyB.id });
  assert.equal(r2.model, LEGACY_MODEL);
  assert.equal(r2.keyName, keyB.name);
  const r3 = await routeChatCompletion({ unfiltered: true, model: LEGACY_MODEL, messages: [{ role: 'user', content: 'hi three' }], stream: false, pinKeyId: keyA.id });
  assert.equal(r3.model, LEGACY_MODEL);
  assert.equal(r3.keyName, keyA.name);
  ok('three pinned non-stream turns served by the pinned keys (A, B, A)', () => {
    assert.equal(r1.keyName, keyA.name);
    assert.equal(r2.keyName, keyB.name);
    assert.equal(r3.keyName, keyA.name);
  });

  // (d) One streaming turn pinned to B. The stream must be consumed so
  // meterStreamUsage records the turn (usage chunk: 5 prompt / 3
  // completion tokens).
  const r4 = await routeChatCompletion({ unfiltered: true, model: LEGACY_MODEL, messages: [{ role: 'user', content: 'hi stream' }], stream: true, pinKeyId: keyB.id });
  assert.equal(r4.model, LEGACY_MODEL);
  assert.equal(r4.keyName, keyB.name);
  const streamedText = await r4.response.text();
  assert.ok(streamedText.includes('streamed ok'), 'streamed body must pass through');
  ok('streaming turn pinned to B served and consumed', () => {
    assert.equal(r4.keyName, keyB.name);
  });

  // The usage save is debounced 5 s from the first recordUsage — wait it out.
  await sleep(6000);

  const fileText = await fs.readFile(USAGE_PATH, 'utf-8');
  const parsed: unknown = JSON.parse(fileText);
  assert.ok(isRecord(parsed), 'router-usage.json must be a JSON object');
  const byKey: unknown = parsed.byKey;
  assert.ok(isRecord(byKey), 'byKey must be present as an object');
  const byKeyMap = byKey;

  function isKeyUsageEntry(value: unknown): value is { requests: number; lastUsedAt: number } {
    return isRecord(value) && typeof value.requests === 'number' && typeof value.lastUsedAt === 'number';
  }

  ok('byKey has both serving prefixes with correct counts (A: 2, B: 2)', () => {
    const entryA: unknown = byKeyMap[prefixA];
    const entryB: unknown = byKeyMap[prefixB];
    assert.ok(isKeyUsageEntry(entryA), `byKey must contain prefix A (${prefixA})`);
    assert.ok(isKeyUsageEntry(entryB), `byKey must contain prefix B (${prefixB})`);
    assert.equal(entryA.requests, 2, 'key A served 2 turns');
    assert.equal(entryB.requests, 2, 'key B served 2 turns (1 plain + 1 streaming)');
    const now = Date.now();
    assert.ok(entryA.lastUsedAt > now - 60_000 && entryA.lastUsedAt <= now, 'key A lastUsedAt must be recent');
    assert.ok(entryB.lastUsedAt > now - 60_000 && entryB.lastUsedAt <= now, 'key B lastUsedAt must be recent');
  });

  // (b) Legacy per-model data preserved and only incremented: 7 + 4 turns
  // = 11 requests; tokens 70 + 3x1 + 5 = 78 prompt, 35 + 3x1 + 3 = 41
  // completion. The legacy file had no byKey and loaded without error —
  // these turns succeeding at all proves the load path.
  ok('legacy per-model counts preserved and incremented (7 -> 11 requests, 70/35 -> 78/41 tokens)', () => {
    const modelEntry: unknown = parsed[LEGACY_MODEL];
    assert.ok(isRecord(modelEntry), 'legacy model entry must survive');
    assert.equal(modelEntry.requests, 11, 'requests must be 7 legacy + 4 new turns');
    assert.equal(modelEntry.promptTokens, 78, 'prompt tokens must be 70 + 1 + 1 + 1 + 5');
    assert.equal(modelEntry.completionTokens, 41, 'completion tokens must be 35 + 1 + 1 + 1 + 3');
  });

  // (e) No secret material in the file: neither fake key value nor either
  // full 64-char fingerprint hex may appear anywhere in it.
  ok('no full key value and no full fingerprint in router-usage.json', () => {
    assert.ok(!fileText.includes(FAKE_A), 'file must not contain fake key A value');
    assert.ok(!fileText.includes(FAKE_B), 'file must not contain fake key B value');
    assert.ok(!fileText.includes(keyFingerprint(FAKE_A)), 'file must not contain the full fingerprint of key A');
    assert.ok(!fileText.includes(keyFingerprint(FAKE_B)), 'file must not contain the full fingerprint of key B');
    assert.deepEqual(Object.keys(byKeyMap).sort(), [prefixA, prefixB].sort(), 'byKey must be keyed ONLY by the two 12-char prefixes');
  });

  // Keep the key-state cache clean for any later import in this process.
  resetKeyStateCacheForTests();
} catch (err) {
  console.error('\nFAILOVER P7B PROOF: FAILED:', err);
  process.exitCode = 1;
} finally {
  globalThis.fetch = realFetch;
  await restoreAll();
}

if (!process.exitCode) {
  console.log(`\nFAILOVER P7B PROOF: ${String(passed)} checks passed, 0 failed.`);
}
