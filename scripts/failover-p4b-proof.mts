// Failover Phase 4B proof — orchestrator-side 401 -> permanent disable +
// re-enable on successful test. Stubs ONLY, fake keys, no network, no real
// API keys. Run: npx tsx scripts/failover-p4b-proof.mts
// Proves:
//  1. A 401 recorded by the orchestrator (recordKeyCooldown with status 401
//     — the exact call the agent loop makes) DISABLES the key in the
//     persisted store (status 'disabled', plain-words reason), not a 24 h
//     temporary park; the disable survives a simulated restart and
//     selectBestKey keeps excluding the key after rehydrate.
//  2. A successful testApiKey (stubbed fetch) on that disabled key
//     re-enables it in the persisted store, and it becomes selectable by
//     selectBestKey again after rehydrate.
//  3. A normal turn success (orchestrator recordKeySuccess) does NOT
//     re-enable a disabled key.
//  4. 429 rules are unchanged: RPD parks until midnight Pacific, RPM honours
//     the max(65, Retry-After) floor.
//  5. reenableIfDisabled no-ops on a live / never-recorded key (no entry
//     created, no write).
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
const ISOLATED_CWD = await fs.mkdtemp(path.join(os.tmpdir(), 'failover-p4b-proof-'));
process.chdir(ISOLATED_CWD);
assert.ok(ISOLATED_CWD.startsWith(os.tmpdir()), `isolated cwd must be under tmpdir, got ${ISOLATED_CWD}`);
assert.notEqual(process.cwd(), REPO_ROOT, 'proof must not run from the repo root (data/ contamination)');


// --- key-state backup -------------------------------------------------------
// Back up the real data/key-state.json (if any) and restore it at the end,
// so this proof never leaves fake state behind — or clobbers real state.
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
// orchRecordKeySuccess also writes .nexus_sticky_key.json (fire-and-forget)
// — back it up too so the proof leaves no trace.
const STICKY_PATH = path.resolve(process.cwd(), '.nexus_sticky_key.json');
let stickyBackup: Buffer | null = null;
let stickyExisted = false;
try {
  stickyBackup = await fs.readFile(STICKY_PATH);
  stickyExisted = true;
} catch { /* no sticky file yet */ }
async function restoreStickyBackup(): Promise<void> {
  try {
    if (stickyExisted && stickyBackup) await fs.writeFile(STICKY_PATH, stickyBackup);
    else await fs.rm(STICKY_PATH, { force: true });
  } catch { /* best-effort cleanup */ }
}
async function restoreKeyStateBackup(): Promise<void> {
  try {
    if (keyStateExisted && keyStateBackup) {
      await fs.mkdir(KEY_STATE_DIR, { recursive: true });
      await fs.writeFile(KEY_STATE_PATH, keyStateBackup);
    } else {
      await fs.rm(KEY_STATE_PATH, { force: true });
    }
    const after = await fs.readdir(KEY_STATE_DIR).catch(() => [] as string[]);
    for (const f of after) {
      if (f.startsWith('key-state.json.corrupt-') && !corruptBefore.has(f)) {
        await fs.rm(path.join(KEY_STATE_DIR, f), { force: true }).catch(() => {});
      }
    }
  } catch { /* best-effort cleanup */ }
}

// M2: run-all-tests kills this proof with SIGTERM on timeout, which skips
// finally blocks — run the same restore, then exit non-zero.
process.once('SIGTERM', () => {
  void (async () => {
    await restoreStickyBackup();
    await restoreKeyStateBackup();
  })().finally(() => process.exit(1));
});

// --- Fake keys (obviously not real) ----------------------------------------
const KEY_A = 'gsk_FAKEP4BKEYAAAA';
const KEY_B = 'gsk_FAKEP4BKEYBBBB';
const KEY_RPD = 'gsk_FAKEP4BKEYRPD';
const KEY_RPM = 'gsk_FAKEP4BKEYRPM';
const KEY_LIVE = 'gsk_FAKEP4BKEYLIVE';

const keyA = { id: 'p4b-groq-a', provider: 'groq' as const, name: 'P4B Groq A', apiKey: KEY_A, model: 'llama-3.3-70b-versatile', isActive: true, rpmLimit: 15 };
const keyB = { id: 'p4b-groq-b', provider: 'groq' as const, name: 'P4B Groq B', apiKey: KEY_B, model: 'llama-3.3-70b-versatile', isActive: true, rpmLimit: 15 };

// --- Global fetch stub ------------------------------------------------------
// Only the Groq chat-completions endpoint used by testApiKey is answered
// (200 = the key works). Anything else is an unexpected network call.
const fetchCalls: string[] = [];
const stubFetch: typeof fetch = (input) => {
  const url = input instanceof Request ? input.url : String(input);
  fetchCalls.push(url);
  if (url === 'https://api.groq.com/openai/v1/chat/completions') {
    return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  return Promise.reject(new Error('Unexpected fetch (proof must not hit the network): ' + url));
};
globalThis.fetch = stubFetch;

const {
  recordKeyCooldown, recordKeyRateLimit, recordKeySuccess: orchRecordKeySuccess,
  selectBestKey, rehydrateKeyStats, testApiKey,
} = await import('../server/agent/apiOrchestrator.ts');
const {
  getKeyState, isKeyUsable, resetKeyStateCacheForTests, keyFingerprint,
  reenableIfDisabled,
} = await import('../server/agent/keyState.ts');
const { nextMidnightPacificMs: midnightMs } = await import('../server/agent/modelChain.ts');

let passed = 0;
const ok = (name: string, fn: () => void) => { fn(); passed++; console.log(`  PASS ${name}`); };

try {
  // 1. Orchestrator 401 -> persisted permanent disable ----------------------
  // Baseline: both fake keys are selectable.
  ok('baseline: both fake keys selectable', () => {
    const sel = selectBestKey([keyA, keyB]);
    assert.ok(sel.key, 'expected a key to be selected');
  });
  // The exact call the agent loop makes on an auth error (apiOrchestrator
  // line ~4468): recordKeyCooldown(key.id, 86400, 'Invalid API key', ..., 401).
  await recordKeyCooldown(keyA.id, 86400, 'Invalid API key', keyA.provider, keyA.apiKey, 401);
  let st = await getKeyState('groq', KEY_A);
  console.log('  key A state after orchestrator 401:', st?.status, '| reason:', st?.disabledReason);
  ok('401 disables the key in the persisted store (status disabled)', () => {
    assert.ok(st, 'expected a stored entry for key A');
    assert.equal(st.status, 'disabled');
    assert.ok(st.disabledReason && /invalid/i.test(st.disabledReason), `reason must say invalid key, got: ${String(st.disabledReason)}`);
    assert.ok(!/limited|cooldown/.test(st.status), 'must NOT be a temporary park');
  });
  const usableAfter401 = await isKeyUsable('groq', KEY_A);
  ok('disabled key is not usable', () => {
    assert.equal(usableAfter401, false);
  });
  // The disable is on disk, not just in memory.
  const onDiskRaw: unknown = JSON.parse(await fs.readFile(KEY_STATE_PATH, 'utf-8'));
  const diskEntries = typeof onDiskRaw === 'object' && onDiskRaw !== null && 'entries' in onDiskRaw && typeof onDiskRaw.entries === 'object' && onDiskRaw.entries !== null
    ? (onDiskRaw.entries as Record<string, { status?: string } | undefined>)
    : {};
  const diskEntry = diskEntries[`groq:${keyFingerprint(KEY_A)}`];
  ok('disable is persisted to data/key-state.json on disk', () => {
    assert.ok(diskEntry, 'expected the entry in the file on disk');
    assert.equal(diskEntry.status, 'disabled');
  });
  // Simulated restart: drop the in-memory cache, rehydrate from disk.
  resetKeyStateCacheForTests();
  await rehydrateKeyStats([keyA, keyB]);
  st = await getKeyState('groq', KEY_A);
  ok('disabled key rehydrates as disabled after a simulated restart', () => {
    assert.equal(st?.status, 'disabled');
  });
  ok('selectBestKey excludes the disabled key after restart', () => {
    const sel = selectBestKey([keyA, keyB]);
    assert.ok(sel.key, 'expected the other key to be selected');
    assert.equal(sel.key.id, keyB.id, `expected key B, got ${sel.key.id}`);
  });

  // 2. Successful testApiKey re-enables the disabled key --------------------
  fetchCalls.length = 0;
  const testRes = await testApiKey('groq', KEY_A, 'llama-3.3-70b-versatile');
  console.log('  testApiKey result:', JSON.stringify(testRes), '| fetch calls:', fetchCalls.join(', '));
  ok('stubbed testApiKey succeeds on the disabled key', () => {
    assert.equal(testRes.success, true);
    assert.equal(fetchCalls.length, 1, 'test must make exactly one provider call');
  });
  st = await getKeyState('groq', KEY_A);
  ok('successful test re-enables the disabled key in the store', () => {
    assert.equal(st?.status, 'live');
    assert.equal(st?.disabledReason, null);
    assert.equal(st?.cooldownUntil, 0);
  });
  resetKeyStateCacheForTests();
  await rehydrateKeyStats([keyA, keyB]);
  ok('re-enabled key is selectable again after rehydrate', () => {
    const sel = selectBestKey([keyA, keyB]);
    assert.ok(sel.key, 'expected a key to be selected');
    assert.equal(sel.key.id, keyA.id, `expected key A back, got ${sel.key.id}`);
  });

  // 3. Normal turn success does NOT re-enable a disabled key ----------------
  await recordKeyCooldown(keyA.id, 86400, 'Invalid API key', keyA.provider, keyA.apiKey, 401);
  st = await getKeyState('groq', KEY_A);
  assert.equal(st?.status, 'disabled', 'setup: key A must be disabled again');
  await orchRecordKeySuccess(keyA.id, keyA.provider, keyA.apiKey);
  st = await getKeyState('groq', KEY_A);
  console.log('  key A state after normal turn success:', st?.status);
  ok('recordKeySuccess does NOT re-enable a disabled key', () => {
    assert.equal(st?.status, 'disabled');
    assert.ok(st);
    assert.ok(st.disabledReason && /invalid/i.test(st.disabledReason));
  });
  ok('selectBestKey still excludes it after the turn success', () => {
    const sel = selectBestKey([keyA, keyB]);
    assert.ok(sel.key, 'expected key B to be selected');
    assert.equal(sel.key.id, keyB.id);
  });

  // 4. 429 rules unchanged ----------------------------------------------------
  const now = Date.now();
  await recordKeyRateLimit('p4b-groq-rpd', 'rpd', null, 'daily limit', 'groq', KEY_RPD);
  const stRpd = await getKeyState('groq', KEY_RPD);
  console.log('  RPD key:', stRpd?.status, '| cooldownUntil:', stRpd?.cooldownUntil, '| midnightPacific:', midnightMs(now));
  ok('429 RPD still parks until midnight Pacific (status limited)', () => {
    assert.equal(stRpd?.status, 'limited');
    assert.equal(stRpd?.limitKind, 'rpd');
    assert.ok(Math.abs((stRpd?.cooldownUntil || 0) - midnightMs(now)) < 60_000,
      `RPD park must be midnight Pacific, got ${String(stRpd?.cooldownUntil)} vs ${String(midnightMs(now))}`);
  });
  await recordKeyRateLimit('p4b-groq-rpm', 'rpm', 30, 'rate limit', 'groq', KEY_RPM);
  const stRpm = await getKeyState('groq', KEY_RPM);
  const rpmWaitSec = ((stRpm?.cooldownUntil || 0) - Date.now()) / 1000;
  console.log('  RPM key:', stRpm?.status, '| park seconds:', rpmWaitSec.toFixed(1));
  ok('429 RPM still honours the max(65, Retry-After) floor (30s -> ~65s)', () => {
    assert.equal(stRpm?.status, 'cooldown');
    assert.equal(stRpm?.limitKind, 'rpm');
    assert.ok(rpmWaitSec >= 60 && rpmWaitSec <= 70, `expected ~65 s park, got ${rpmWaitSec.toFixed(1)} s`);
  });
  ok('429 keys are not disabled', () => {
    assert.notEqual(stRpd?.status, 'disabled');
    assert.notEqual(stRpm?.status, 'disabled');
  });

  // 5. reenableIfDisabled no-ops on a live / never-recorded key --------------
  const reenabled = await reenableIfDisabled('groq', KEY_LIVE);
  const stLive = await getKeyState('groq', KEY_LIVE);
  ok('reenableIfDisabled no-ops on a never-recorded key (no entry created)', () => {
    assert.equal(reenabled, false);
    assert.equal(stLive, null);
  });
  const reenabledB = await reenableIfDisabled('groq', KEY_B);
  ok('reenableIfDisabled no-ops on a live key', () => {
    assert.equal(reenabledB, false);
  });

  console.log(`\nPhase 4B proof: ${String(passed)} checks passed.`);
} finally {
  await restoreKeyStateBackup();
  await restoreStickyBackup();
}
