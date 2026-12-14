// Failover Phase 4A proof — stubs ONLY, no real API keys, no network.
// Run: npx tsx scripts/failover-p4a-proof.mts
// Proves:
//  1. verify-on-save (helper level, the exact code POST /api/secrets calls):
//     a key already in the pool (incl. env-seeded) is accepted WITHOUT
//     being re-verified; a new good key is accepted; a new bad key is
//     rejected with a plain-words reason that never forwards the raw
//     provider message; a throwing verify fn is a rejection, not a crash.
//  2. verifyRouterKey (the exact code POST /api/router/keys calls):
//     good -> true, bad -> false, throwing verify -> false.
//  3. Bulk sync end-to-end (helper + saveSecrets + loadSecrets): one bad
//     + one good + one known key saves only the good and known keys and
//     reports the bad one.
//  4. Router-side 401 -> permanent disable (router pool): the key is
//     'disabled' in the persisted store, listRouterKeys drops it even
//     after resetKeyStateCacheForTests() (simulated restart), and
//     routerKeyStatus shows it 'limited' with the plain-words label.
//  5. Same 401 -> disable for a secrets-pool key.
//  6. A 429 (RPM) does NOT disable: the key stays 'cooldown' in the store
//     and is still returned by listRouterKeys (parked, not dropped).
import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { KeyConfig } from '../server/agent/apiOrchestrator.ts';
import type { VerifyKeyFn } from '../server.ts';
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
const ISOLATED_CWD = await fs.mkdtemp(path.join(os.tmpdir(), 'failover-p4a-proof-'));
process.chdir(ISOLATED_CWD);
assert.ok(ISOLATED_CWD.startsWith(os.tmpdir()), `isolated cwd must be under tmpdir, got ${ISOLATED_CWD}`);
assert.notEqual(process.cwd(), REPO_ROOT, 'proof must not run from the repo root (data/ contamination)');


// --- Fake keys (obviously not real) ---------------------------------------
const ROUTER_KEY_1 = 'AIzaFAKEP4AROUTERONE';
const ROUTER_KEY_2 = 'AIzaFAKEP4AROUTERTWO';
const ROUTER_KEY_3 = 'AIzaFAKEP4AROUTERTHREE';
const SECRETS_GOOD_KEY = 'AIzaFAKEP4ASECRETSGOOD';
const SECRETS_BAD_KEY = 'AIzaFAKEP4ASECRETSBAD';
const SECRETS_KNOWN_KEY = 'AIzaFAKEP4ASECRETSKNOWN';
const SECRETS_GROQ_KEY = 'gsk_FAKEP4ASECRETSGROQ';

// Router-pool keys come from env (no router-keys.json writes in this proof).
process.env.GEMINI_API_KEYS = [ROUTER_KEY_1, ROUTER_KEY_2, ROUTER_KEY_3].join(',');
delete process.env.GROQ_API_KEYS;
delete process.env.GROQ_API_KEY;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;

// --- Backups (key-state + secrets file are written by this proof) ---------
const KEY_STATE_PATH = path.resolve(process.cwd(), 'data/key-state.json');
const SECRETS_PATH = path.resolve(process.cwd(), '.secrets.json');
async function readIfExists(p: string): Promise<Buffer | null> {
  try { return await fs.readFile(p); } catch { return null; }
}
const keyStateBackup = await readIfExists(KEY_STATE_PATH);
const secretsBackup = await readIfExists(SECRETS_PATH);
async function restoreBackups(): Promise<void> {
  try {
    if (keyStateBackup) await fs.writeFile(KEY_STATE_PATH, keyStateBackup);
    else await fs.rm(KEY_STATE_PATH, { force: true });
    if (secretsBackup) await fs.writeFile(SECRETS_PATH, secretsBackup);
    else await fs.rm(SECRETS_PATH, { force: true });
  } catch { /* best-effort cleanup */ }
}

// M2: run-all-tests kills this proof with SIGTERM on timeout, which skips
// finally blocks — run the same restore, then exit non-zero.
process.once('SIGTERM', () => {
  void restoreBackups().finally(() => process.exit(1));
});

// --- Imports (after env is set) -------------------------------------------
const { verifyNewSecretsKeys, verifyRouterKey, UNVERIFIED_KEY_MESSAGE } = await import('../server.ts');
const { listRouterKeys, recordRouterKeyFailure, routerKeyStatus } = await import('../server/router/keys.ts');
const { loadSecrets, saveSecrets } = await import('../server/agent/apiOrchestrator.ts');
const { getKeyState, resetKeyStateCacheForTests, INVALID_KEY_MESSAGE } = await import('../server/agent/keyState.ts');

// --- Stub verify fn: only the GOOD keys pass; failures carry raw provider
// text that must NEVER reach a response -------------------------------------
const GOOD_VALUES = new Set([SECRETS_GOOD_KEY, SECRETS_KNOWN_KEY, ROUTER_KEY_1, ROUTER_KEY_2, ROUTER_KEY_3, SECRETS_GROQ_KEY]);
let verifyCalls = 0;
const stubVerify: VerifyKeyFn = (_provider, apiKey) => {
  verifyCalls++;
  if (GOOD_VALUES.has(apiKey)) return Promise.resolve({ success: true, latencyMs: 1, message: 'Connected' });
  return Promise.resolve({ success: false, latencyMs: 1, message: 'API key not valid (401) — raw provider detail sk-xyz' });
};
const throwingVerify: VerifyKeyFn = () => {
  verifyCalls++;
  return Promise.reject(new Error('socket hang up'));
};

// --- Harness ----------------------------------------------------------------
let passed = 0;
let failed = 0;
const failures: string[] = [];
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`PASS ${name}`);
  } catch (e) {
    failed++;
    failures.push(name);
    console.error(`FAIL ${name}:`, e instanceof Error ? e.message : e);
  }
}

function keyCfg(id: string, provider: 'gemini' | 'groq', apiKey: string): KeyConfig {
  return {
    id,
    provider,
    name: `${provider} key ${id}`,
    apiKey,
    model: provider === 'gemini' ? 'gemini-3.1-flash-lite' : 'llama-3.3-70b-versatile',
    isActive: true,
    rpmLimit: 15,
  };
}

// Router id of the key disabled in 4a — 4c looks that exact key up,
// never just any 'limited' Gemini key.
let disabledRouterKeyId = '';

try {
  // 1. verifyNewSecretsKeys -------------------------------------------------
  await check('1a known key accepted without verify call', async () => {
    verifyCalls = 0;
    const known = new Set([SECRETS_KNOWN_KEY]);
    const { accepted, rejected } = await verifyNewSecretsKeys(
      [keyCfg('p4a-known-1', 'gemini', SECRETS_KNOWN_KEY)], known, stubVerify,
    );
    assert.strictEqual(accepted.length, 1);
    assert.strictEqual(rejected.length, 0);
    assert.strictEqual(verifyCalls, 0, 'known keys must not be re-verified');
  });

  await check('1b new good key accepted, new bad key rejected plain-words', async () => {
    verifyCalls = 0;
    const { accepted, rejected } = await verifyNewSecretsKeys(
      [keyCfg('p4a-good-1', 'gemini', SECRETS_GOOD_KEY), keyCfg('p4a-bad-1', 'gemini', SECRETS_BAD_KEY)],
      new Set<string>(), stubVerify,
    );
    assert.strictEqual(accepted.length, 1);
    assert.strictEqual(accepted[0].apiKey, SECRETS_GOOD_KEY);
    assert.strictEqual(rejected.length, 1);
    assert.strictEqual(rejected[0].provider, 'gemini');
    assert.strictEqual(rejected[0].reason, UNVERIFIED_KEY_MESSAGE);
    assert.ok(!rejected[0].reason.includes('API key not valid'), 'raw provider message must never be forwarded');
    assert.ok(!rejected[0].reason.includes('sk-xyz'), 'raw provider detail must never be forwarded');
    assert.strictEqual(verifyCalls, 2);
  });

  await check('1c throwing verify is a rejection, not a crash', async () => {
    const { accepted, rejected } = await verifyNewSecretsKeys(
      [keyCfg('p4a-throw-1', 'gemini', SECRETS_GOOD_KEY)], new Set<string>(), throwingVerify,
    );
    assert.strictEqual(accepted.length, 0);
    assert.strictEqual(rejected.length, 1);
    assert.strictEqual(rejected[0].reason, UNVERIFIED_KEY_MESSAGE);
  });

  // 2. verifyRouterKey ------------------------------------------------------
  await check('2a verifyRouterKey good/bad/throwing', async () => {
    assert.strictEqual(await verifyRouterKey('gemini', ROUTER_KEY_1, stubVerify), true);
    assert.strictEqual(await verifyRouterKey('gemini', SECRETS_BAD_KEY, stubVerify), false);
    assert.strictEqual(await verifyRouterKey('gemini', ROUTER_KEY_1, throwingVerify), false);
  });

  // 3. Bulk sync end-to-end --------------------------------------------------
  await check('3 bulk sync saves only good + known, reports bad', async () => {
    // Seed the known key first so loadSecrets() (the route's known-set
    // source) already contains it.
    await saveSecrets([keyCfg('p4a-known-1', 'gemini', SECRETS_KNOWN_KEY)]);
    const current = await loadSecrets();
    const knownValues = new Set(current.map((k) => (k.apiKey || '').trim()).filter(Boolean));
    assert.ok(knownValues.has(SECRETS_KNOWN_KEY), 'seeded known key must be in the known set');
    const incoming = [
      keyCfg('p4a-good-1', 'gemini', SECRETS_GOOD_KEY),
      keyCfg('p4a-bad-1', 'gemini', SECRETS_BAD_KEY),
      keyCfg('p4a-known-1', 'gemini', SECRETS_KNOWN_KEY),
    ];
    const { accepted, rejected } = await verifyNewSecretsKeys(incoming, knownValues, stubVerify);
    await saveSecrets(accepted);
    const saved = await loadSecrets();
    const savedValues = new Set(saved.map((k) => k.apiKey));
    assert.ok(savedValues.has(SECRETS_GOOD_KEY), 'good new key must be saved');
    assert.ok(savedValues.has(SECRETS_KNOWN_KEY), 'known key must stay saved');
    assert.ok(!savedValues.has(SECRETS_BAD_KEY), 'bad new key must NOT be saved');
    assert.strictEqual(rejected.length, 1);
    assert.strictEqual(rejected[0].reason, UNVERIFIED_KEY_MESSAGE);
  });

  // 4. Router-pool 401 -> permanent disable ----------------------------------
  await check('4a 401 disables router key in persisted store', async () => {
    const keys = await listRouterKeys('gemini', { unfiltered: true });
    const target = keys.find((k) => k.key === ROUTER_KEY_1);
    assert.ok(target, 'router key 1 must be listed before the 401');
    disabledRouterKeyId = target.id;
    await recordRouterKeyFailure(target.id, 401, null, 'API key not valid');
    const state = await getKeyState('gemini', ROUTER_KEY_1);
    assert.ok(state, 'key state must exist after the 401');
    assert.strictEqual(state.status, 'disabled');
    assert.strictEqual(state.disabledReason, INVALID_KEY_MESSAGE);
  });

  await check('4b disabled router key dropped by listRouterKeys, survives restart', async () => {
    const before = await listRouterKeys('gemini', { unfiltered: true });
    assert.ok(!before.some((k) => k.key === ROUTER_KEY_1), 'disabled key must be dropped');
    assert.ok(before.some((k) => k.key === ROUTER_KEY_2), 'healthy key must stay listed');
    resetKeyStateCacheForTests(); // simulated restart: re-read from disk
    const after = await listRouterKeys('gemini', { unfiltered: true });
    assert.ok(!after.some((k) => k.key === ROUTER_KEY_1), 'disabled key must stay dropped after restart');
    const state = await getKeyState('gemini', ROUTER_KEY_1);
    assert.strictEqual(state?.status, 'disabled');
  });

  await check('4c routerKeyStatus shows disabled router key as limited', async () => {
    const status = await routerKeyStatus(undefined, undefined, { unfiltered: true }) /* C03-L8: unscoped status fails closed; internal listing is explicit */;
    // Pin the exact key disabled in 4a by its router id — the old
    // fallback passed if ANY other disabled Gemini key was 'limited'.
    const target = status.find((k) => k.id === disabledRouterKeyId);
    assert.ok(target, 'disabled router key must appear in routerKeyStatus');
    assert.strictEqual(target.status, 'limited');
    assert.strictEqual(target.limitLabel, INVALID_KEY_MESSAGE);
  });

  // 5. Secrets-pool 401 -> permanent disable ----------------------------------
  // R3 L1 (fail-closed owner scoping): an unscoped listRouterKeys read is
  // ENV-ONLY, so the legacy owner's unstamped secrets key needs
  // ownerKey 'legacy' — a bare call drops it before any 401 is recorded.
  await check('5a 401 disables secrets key, dropped + limited after restart', async () => {
    await saveSecrets([
      keyCfg('p4a-good-1', 'gemini', SECRETS_GOOD_KEY),
      keyCfg('p4a-known-1', 'gemini', SECRETS_KNOWN_KEY),
      keyCfg('p4a-groq-1', 'groq', SECRETS_GROQ_KEY),
    ]);
    const keys = await listRouterKeys('groq', { unfiltered: true });
    const target = keys.find((k) => k.key === SECRETS_GROQ_KEY);
    assert.ok(target, 'secrets groq key must be listed before the 401');
    assert.strictEqual(target.source, 'secrets');
    await recordRouterKeyFailure(target.id, 401, null, 'API key not valid');
    const state = await getKeyState('groq', SECRETS_GROQ_KEY);
    assert.strictEqual(state?.status, 'disabled');
    resetKeyStateCacheForTests(); // simulated restart
    const after = await listRouterKeys('groq', { unfiltered: true });
    assert.ok(!after.some((k) => k.key === SECRETS_GROQ_KEY), 'disabled secrets key must stay dropped after restart');
    const status = await routerKeyStatus(undefined, undefined, { unfiltered: true }) /* C03-L8: unscoped status fails closed; internal listing is explicit */;
    const entry = status.find((k) => k.source === 'secrets' && k.provider === 'groq');
    assert.ok(entry, 'secrets key must still appear in routerKeyStatus');
    assert.strictEqual(entry.status, 'limited');
    assert.strictEqual(entry.limitLabel, INVALID_KEY_MESSAGE);
  });

  // 6. 429 does NOT disable ----------------------------------------------------
  await check('6 429 RPM parks but does not disable', async () => {
    const keys = await listRouterKeys('gemini', { unfiltered: true });
    const target = keys.find((k) => k.key === ROUTER_KEY_3);
    assert.ok(target, 'router key 3 must be listed before the 429');
    await recordRouterKeyFailure(target.id, 429, '30', 'Quota exceeded');
    const state = await getKeyState('gemini', ROUTER_KEY_3);
    assert.ok(state, 'key state must exist after the 429');
    assert.notStrictEqual(state.status, 'disabled', 'a 429 must never disable a key');
    assert.strictEqual(state.status, 'cooldown');
    const after = await listRouterKeys('gemini', { unfiltered: true });
    assert.ok(after.some((k) => k.key === ROUTER_KEY_3), 'parked (non-disabled) key must stay selectable');
  });
} finally {
  await restoreBackups();
  resetKeyStateCacheForTests();
}

console.log(`\nPhase 4A proof: ${String(passed)} passed, ${String(failed)} failed${failures.length ? ` — ${failures.join(', ')}` : ''}`);
process.exit(failed ? 1 : 0);
