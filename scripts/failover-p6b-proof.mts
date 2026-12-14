// Failover Phase 6B proof — router lease exclusion + pin fallthrough.
// Run: npx tsx scripts/failover-p6b-proof.mts
// Fake keys only, no network, no real keys.
// Proves:
//  (a) listRouterKeys excludes a key with a live lease (no holder given);
//  (b) the same key stays selectable when the caller IS the lease holder;
//  (c) an expired lease does not exclude the key;
//  (d) a pin leased to another holder falls through to the next key;
//  (e) a pin leased to this request's holder is served first;
//  (f) hasAnyRouterKey respects the holder (all keys leased to X reads
//      as keyless without a holder, keyed with it).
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
const ISOLATED_CWD = await fs.mkdtemp(path.join(os.tmpdir(), 'failover-p6b-proof-'));
process.chdir(ISOLATED_CWD);
assert.ok(ISOLATED_CWD.startsWith(os.tmpdir()), `isolated cwd must be under tmpdir, got ${ISOLATED_CWD}`);
assert.notEqual(process.cwd(), REPO_ROOT, 'proof must not run from the repo root (data/ contamination)');


// --- backups: data/key-state.json, data/router-usage.json -----------------
// routeChatCompletion writes router-usage.json; leaseKey writes
// key-state.json. Back both up and restore at the end so the proof never
// leaves fake state behind.
const KEY_STATE_PATH = path.resolve(process.cwd(), 'data/key-state.json');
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
const usageBackup = await takeBackup(USAGE_PATH);
async function restoreAll(): Promise<void> {
  // The router's usage write is debounced 5 s — wait it out FIRST, or a
  // pending write can land after the restore and re-pollute the real
  // router-usage.json with fake usage (the failover-p9a pattern).
  await new Promise((resolve) => setTimeout(resolve, 6000));
  await restoreBackup(KEY_STATE_PATH, keyStateBackup);
  await restoreBackup(USAGE_PATH, usageBackup);
}

// M2: run-all-tests kills this proof with SIGTERM on timeout, which skips
// finally blocks — run the same restore, then exit non-zero.
process.once('SIGTERM', () => {
  void restoreAll().finally(() => process.exit(1));
});

// --- Fake keys (obviously not real) ---------------------------------------
process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYP6BA,AIzaFAKEKEYP6BB';
process.env.GROQ_API_KEYS = '';
delete process.env.GROQ_API_KEY;
process.env.OPENROUTER_API_KEYS = '';
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;

const KEY_A = 'AIzaFAKEKEYP6BA';
const KEY_B = 'AIzaFAKEKEYP6BB';

// --- Global fetch stub (same shape as scripts/failover-proof.mts) ---------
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

const { listRouterKeys, hasAnyRouterKey } = await import('../server/router/keys.ts');
const { registerPairing } = await import('../server/agent/pairingRegistry.ts');
registerPairing('p6b-proof-owner');
const { routeChatCompletion } = await import('../server/router/index.ts');
const {
  leaseKey, releaseKey, resetKeyStateCacheForTests, keyFingerprint,
} = await import('../server/agent/keyState.ts');
const { refreshCatalog } = await import('../server/agent/modelChain.ts');
import type { KeyLease } from '../server/agent/keyState.ts';

await refreshCatalog();

let passed = 0;
const ok = (name: string, fn: () => void | Promise<void>) => {
  const r = fn();
  if (r && typeof r.then === 'function') return r.then(() => { passed++; console.log(`  PASS ${name}`); });
  passed++;
  console.log(`  PASS ${name}`);
};

// Write a lease directly to data/key-state.json (the only way to plant
// an expired lease without waiting out a TTL) — same helper shape as
// the Phase 3 tests in scripts/failover-proof.mts.
function isKeyStateFile(value: unknown): value is { version: 1; entries: Record<string, unknown> } {
  if (!value || typeof value !== 'object' || !('entries' in value)) return false;
  const entries = value.entries;
  return !!entries && typeof entries === 'object';
}
async function setLeaseDirectly(provider: string, apiKey: string, lease: KeyLease): Promise<void> {
  let file: { version: 1; entries: Record<string, unknown> } = { version: 1, entries: {} };
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(KEY_STATE_PATH, 'utf-8'));
    if (isKeyStateFile(parsed)) file = parsed;
  } catch { /* start empty */ }
  const fp = keyFingerprint(apiKey);
  const now = Date.now();
  file.entries[`${provider}:${fp}`] = {
    provider, fingerprint: fp, status: 'live', cooldownUntil: 0, limitKind: null,
    lastError: null, lastSuccessAt: 0, lastUsedAt: now,
    totalRequests: 0, usesToday: 0, dayBucket: '',
    consecutiveFailures: 0, disabledReason: null, firstSeenAt: now, lease,
  };
  await fs.mkdir(KEY_STATE_DIR, { recursive: true });
  await fs.writeFile(KEY_STATE_PATH, JSON.stringify(file, null, 2), 'utf-8');
  resetKeyStateCacheForTests();
}

const allGemini = await listRouterKeys('gemini', { unfiltered: true });
const keyA = allGemini.find((k) => k.key === KEY_A);
const keyB = allGemini.find((k) => k.key === KEY_B);
assert.ok(keyA, 'expected fake key A in the router pool');
assert.ok(keyB, 'expected fake key B in the router pool');

try {
  // (a) A live lease excludes the key when no holder is given.
  assert.equal(await leaseKey('gemini', KEY_A, 'holder-x'), true);
  await ok('listRouterKeys excludes a key with a live lease (no holder)', async () => {
    const ids = (await listRouterKeys('gemini', { unfiltered: true })).map((k) => k.id);
    assert.ok(!ids.includes(keyA.id), 'leased key A must be excluded');
    assert.ok(ids.includes(keyB.id), 'unleased key B must stay');
  });

  // (b) The same key stays selectable for its own holder.
  await ok('listRouterKeys keeps a key leased to the given holder', async () => {
    const ids = (await listRouterKeys('gemini', { leaseHolder: 'holder-x', unfiltered: true })).map((k) => k.id);
    assert.ok(ids.includes(keyA.id), 'key A must stay for holder-x');
    assert.ok(ids.includes(keyB.id), 'key B must stay for holder-x');
  });

  // (c) An expired lease does not exclude the key.
  await setLeaseDirectly('gemini', KEY_B, { holder: 'holder-old', expiresAt: Date.now() - 60_000 });
  await ok('an expired lease does not exclude the key', async () => {
    const ids = (await listRouterKeys('gemini', { unfiltered: true })).map((k) => k.id);
    assert.ok(ids.includes(keyB.id), 'key B with an expired lease must stay');
    assert.ok(!ids.includes(keyA.id), 'key A (live lease) must still be excluded');
  });
  // Clean up the planted expired lease so later tests see B unleased.
  await releaseKey('gemini', KEY_B, 'holder-old');

  // (d) A pin leased to another holder falls through to the next key.
  calls.length = 0;
  const routedForeign = await routeChatCompletion({
      unfiltered: true,
    model: 'auto:smart',
    messages: [{ role: 'user', content: 'pin fallthrough check' }],
    stream: false,
    pinKeyId: keyA.id,
    leaseHolder: 'holder-y',
  });
  await routedForeign.response.text();
  await ok('pin leased to another holder falls through to the next key', () => {
    const chatCalls = calls.filter((c) => c.url.includes('/chat/completions'));
    assert.ok(chatCalls.length > 0, 'expected provider calls');
    assert.ok(!chatCalls.some((c) => c.key === KEY_A), 'leased key A must never be called');
    assert.equal(chatCalls[0].key, KEY_B, `first call must use key B, got ${String(chatCalls[0].key)}`);
  });

  // (e) A pin leased to this request's holder is served first.
  calls.length = 0;
  const routedOwn = await routeChatCompletion({
      unfiltered: true,
    model: 'auto:smart',
    messages: [{ role: 'user', content: 'pin own-holder check' }],
    stream: false,
    pinKeyId: keyA.id,
    leaseHolder: 'holder-x',
  });
  await routedOwn.response.text();
  await ok('pin leased to this request holder is served first', () => {
    const chatCalls = calls.filter((c) => c.url.includes('/chat/completions'));
    assert.ok(chatCalls.length > 0, 'expected provider calls');
    assert.equal(chatCalls[0].key, KEY_A, `first call must use the pinned key A, got ${String(chatCalls[0].key)}`);
  });
  await releaseKey('gemini', KEY_A, 'holder-x');

  // (f) hasAnyRouterKey respects the holder.
  assert.equal(await leaseKey('gemini', KEY_A, 'holder-x'), true);
  assert.equal(await leaseKey('gemini', KEY_B, 'holder-x'), true);
  await ok('hasAnyRouterKey: keyless without a holder, keyed with it', async () => {
    assert.equal(await hasAnyRouterKey(undefined, 'p6b-proof-owner'), false, 'all keys leased to holder-x must read as keyless without a holder');
    assert.equal(await hasAnyRouterKey('holder-x', 'p6b-proof-owner'), true, 'holder-x must still see its own keys');
    assert.equal(await hasAnyRouterKey('holder-y', 'p6b-proof-owner'), false, 'another holder must still read as keyless');
  });
  await releaseKey('gemini', KEY_A, 'holder-x');
  await releaseKey('gemini', KEY_B, 'holder-x');
} catch (err) {
  console.error('\nFAILOVER P6B PROOF: FAILED:', err);
  process.exitCode = 1;
} finally {
  await restoreAll();
  globalThis.fetch = realFetch;
}

if (!process.exitCode) {
  console.log(`\nFAILOVER P6B PROOF: ${String(passed)} checks passed, 0 failed.`);
}
