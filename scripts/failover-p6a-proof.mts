// Failover Phase 6A proof — key-lease contract.
// Run: npx tsx scripts/failover-p6a-proof.mts
// Fake keys only, no network, no real keys.
// Proves:
//  (a) acquire succeeds;
//  (b) a second holder is blocked while the lease is live;
//  (c) the same holder refreshes (new expiresAt);
//  (d) release by the holder frees the key;
//  (e) release by another holder is a no-op;
//  (f) an expired lease allows acquisition;
//  (g) a lease survives a simulated restart (cache drop + re-read from disk);
//  (h) the default TTL is ~now + 600000 (KEY_LEASE_TTL_MS);
//  (i) a short ttlMs is respected.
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
const ISOLATED_CWD = await fs.mkdtemp(path.join(os.tmpdir(), 'failover-p6a-proof-'));
process.chdir(ISOLATED_CWD);
assert.ok(ISOLATED_CWD.startsWith(os.tmpdir()), `isolated cwd must be under tmpdir, got ${ISOLATED_CWD}`);
assert.notEqual(process.cwd(), REPO_ROOT, 'proof must not run from the repo root (data/ contamination)');


// --- backup: data/key-state.json ---
// The proof persists fake-key state to data/key-state.json (Phase 2 store).
// Back it up up front and restore at the end so the proof never leaves
// fake state behind — or clobbers real state. The worktree may not have
// a data/key-state.json: back up if present, remove if the proof created
// it.
const KEY_STATE_PATH = path.resolve(process.cwd(), 'data/key-state.json');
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
async function restoreAll(): Promise<void> {
  await restoreBackup(KEY_STATE_PATH, keyStateBackup);
}

// M2: run-all-tests kills this proof with SIGTERM on timeout, which skips
// finally blocks — run the same restore, then exit non-zero.
process.once('SIGTERM', () => {
  void restoreAll().finally(() => process.exit(1));
});

const {
  leaseKey, releaseKey, getKeyLease, resetKeyStateCacheForTests,
  keyFingerprint, KEY_LEASE_TTL_MS,
} = await import('../server/agent/keyState.ts');
import type { KeyLease } from '../server/agent/keyState.ts';

let passed = 0;
const ok = (name: string, fn: () => void) => { fn(); passed++; console.log(`  PASS ${name}`); };

// Set a fake key's lease directly in data/key-state.json — writing an
// expired lease this way is the only way to test (f) without waiting out
// a TTL — then drop the in-memory cache so the next read reloads from
// disk. Reads the current file first so earlier fake entries survive.
// (Same helper shape as the Phase 3 tests in scripts/failover-proof.mts.)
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

const P6_A = 'AIzaFAKEKEYP6A';
const P6_B = 'AIzaFAKEKEYP6B';
const P6_C = 'AIzaFAKEKEYP6C';
const P6_D = 'AIzaFAKEKEYP6D';
const P6_E = 'AIzaFAKEKEYP6E';
const P6_F = 'AIzaFAKEKEYP6F';
const P6_G = 'AIzaFAKEKEYP6G';
const P6_H = 'AIzaFAKEKEYP6H';
const P6_I = 'AIzaFAKEKEYP6I';

try {
  // (a) Acquire succeeds on an unleased key.
  assert.equal(await leaseKey('gemini', P6_A, 'holder-a'), true);
  const leaseA = await getKeyLease('gemini', P6_A);
  ok('acquire succeeds on an unleased key', () => {
    assert.ok(leaseA, 'expected a lease to be readable after acquiring');
    assert.equal(leaseA.holder, 'holder-a');
  });
  passed++; console.log('  PASS getKeyLease returns the acquired lease with the right holder');

  // (b) A second holder is blocked while the lease is live, and the first
  // holder's lease is untouched.
  assert.equal(await leaseKey('gemini', P6_A, 'holder-b'), false);
  const leaseAfterBlock = await getKeyLease('gemini', P6_A);
  ok('second holder blocked while the lease is live', () => {
    assert.ok(leaseAfterBlock, 'the first holder lease must survive a blocked attempt');
    assert.equal(leaseAfterBlock.holder, 'holder-a');
    assert.equal(leaseAfterBlock.expiresAt, leaseA?.expiresAt, 'a blocked attempt must not move expiresAt');
  });
  passed++; console.log('  PASS blocked attempt leaves the first holder lease untouched');

  // (c) The same holder refreshes: a new expiresAt, still held by them.
  assert.equal(await leaseKey('gemini', P6_B, 'holder-c', 5000), true);
  const shortLease = await getKeyLease('gemini', P6_B);
  assert.ok(shortLease, 'expected the short lease to be readable');
  assert.equal(await leaseKey('gemini', P6_B, 'holder-c'), true);
  const refreshed = await getKeyLease('gemini', P6_B);
  assert.ok(refreshed, 'expected the refreshed lease to be readable');
  ok('same holder refreshes with a new expiresAt', () => {
    assert.equal(refreshed.holder, 'holder-c');
    assert.ok(refreshed.expiresAt > shortLease.expiresAt, `refreshed expiresAt (${String(refreshed.expiresAt)}) must be later than the short one (${String(shortLease.expiresAt)})`);
  });

  // (d) Release by the holder frees the key — a new holder can acquire.
  assert.equal(await leaseKey('gemini', P6_C, 'holder-d'), true);
  await releaseKey('gemini', P6_C, 'holder-d');
  const afterRelease = await getKeyLease('gemini', P6_C);
  assert.equal(afterRelease, null, 'getKeyLease must return null after the holder releases');
  assert.equal(await leaseKey('gemini', P6_C, 'holder-d2'), true, 'a new holder must be able to acquire after release');
  ok('release by the holder frees the key', () => {
    assert.equal(afterRelease, null);
  });

  // (e) Release by another holder is a no-op: the lease stays, and the
  // real holder can still release afterwards.
  assert.equal(await leaseKey('gemini', P6_D, 'holder-e'), true);
  await releaseKey('gemini', P6_D, 'holder-not-e');
  const leaseAfterWrongRelease = await getKeyLease('gemini', P6_D);
  assert.ok(leaseAfterWrongRelease, 'the lease must survive a release by another holder');
  assert.equal(leaseAfterWrongRelease.holder, 'holder-e');
  await releaseKey('gemini', P6_D, 'holder-e');
  assert.equal(await getKeyLease('gemini', P6_D), null, 'the real holder must still be able to release');
  ok('release by another holder is a no-op', () => {
    assert.ok(leaseAfterWrongRelease, 'the lease must survive a release by another holder');
    assert.equal(leaseAfterWrongRelease.holder, 'holder-e');
  });
  // Releasing a key with no lease at all is also a no-op (no throw).
  await releaseKey('gemini', P6_E, 'holder-nobody');
  assert.equal(await getKeyLease('gemini', P6_E), null);
  passed++; console.log('  PASS releasing a key with no lease is a no-op');

  // (f) An expired lease allows acquisition — the expired lease is
  // written directly to the file (past expiresAt), then a new holder
  // acquires and the old holder is gone.
  await setLeaseDirectly('gemini', P6_F, { holder: 'holder-old', expiresAt: Date.now() - 60_000 });
  assert.equal(await getKeyLease('gemini', P6_F), null, 'an expired lease must read as no lease');
  assert.equal(await leaseKey('gemini', P6_F, 'holder-new'), true, 'a new holder must acquire over an expired lease');
  const leaseAfterExpiry = await getKeyLease('gemini', P6_F);
  assert.ok(leaseAfterExpiry, 'expected a lease after acquiring over the expired one');
  ok('expired lease allows acquisition', () => {
    assert.equal(leaseAfterExpiry.holder, 'holder-new');
  });

  // (g) A lease survives a simulated restart: lease, drop the in-memory
  // cache, re-read from disk — the lease is still there.
  assert.equal(await leaseKey('gemini', P6_G, 'holder-g'), true);
  resetKeyStateCacheForTests(); // simulated restart: drop the in-memory cache
  const leaseAfterRestart = await getKeyLease('gemini', P6_G);
  assert.ok(leaseAfterRestart, 'the lease must survive a simulated restart');
  ok('lease survives a simulated restart (cache drop + re-read from disk)', () => {
    assert.equal(leaseAfterRestart.holder, 'holder-g');
  });

  // (h) The default TTL is ~now + KEY_LEASE_TTL_MS (10 min = 600000 ms).
  assert.equal(KEY_LEASE_TTL_MS, 600_000, 'KEY_LEASE_TTL_MS must be 10 minutes');
  const beforeH = Date.now();
  assert.equal(await leaseKey('gemini', P6_H, 'holder-h'), true);
  const afterH = Date.now();
  const leaseH = await getKeyLease('gemini', P6_H);
  assert.ok(leaseH, 'expected the default-TTL lease to be readable');
  ok('default TTL is now + KEY_LEASE_TTL_MS', () => {
    assert.ok(leaseH.expiresAt >= beforeH + KEY_LEASE_TTL_MS, `expiresAt (${String(leaseH.expiresAt)}) must be >= now + 600000`);
    assert.ok(leaseH.expiresAt <= afterH + KEY_LEASE_TTL_MS, `expiresAt (${String(leaseH.expiresAt)}) must be <= now + 600000`);
  });

  // (i) A short ttlMs is respected: expiresAt lands ~now + ttlMs, not
  // at the default.
  const beforeI = Date.now();
  assert.equal(await leaseKey('gemini', P6_I, 'holder-i', 5000), true);
  const afterI = Date.now();
  const leaseI = await getKeyLease('gemini', P6_I);
  assert.ok(leaseI, 'expected the short-TTL lease to be readable');
  ok('short ttlMs is respected', () => {
    assert.ok(leaseI.expiresAt >= beforeI + 5000, `expiresAt (${String(leaseI.expiresAt)}) must be >= now + 5000`);
    assert.ok(leaseI.expiresAt <= afterI + 5000, `expiresAt (${String(leaseI.expiresAt)}) must be <= now + 5000`);
    assert.ok(leaseI.expiresAt < beforeI + KEY_LEASE_TTL_MS, 'a short ttlMs must not fall back to the default TTL');
  });
} catch (err) {
  console.error('\nFAILOVER P6A PROOF: FAILED:', err);
  process.exitCode = 1;
} finally {
  await restoreAll();
}

if (!process.exitCode) {
  console.log(`\nFAILOVER P6A PROOF: ${String(passed)} checks passed, 0 failed.`);
}
