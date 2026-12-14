// Failover Phase 5B proof — orchestrator-side project-keyed pool.
// Run: npx tsx scripts/failover-p5b-proof.mts
// Fake keys only, no network, no real keys.
// Proves:
//  (a) selectBestKey skips Gemini keys whose PROJECT is at/over the 500/day
//      budget — two keys in one project at 300 + 200 uses are both skipped
//      and a third key in a different project is picked.
//  (b) Unlabeled keys are independent project units — one at 500 uses does
//      not block another unlabeled key.
//  (c) saveSecrets / loadSecrets round-trip preserves projectId, and
//      getKeyPoolStatus carries it in each status entry.
//  (d) rehydrateKeyStats builds the per-project uses map from disk — two
//      keys in one project at 250 + 250 (written directly to
//      data/key-state.json) are both skipped after a cache drop + rehydrate.
//  (e) recordKeySuccess bumps the key's project unit in memory — 499
//      combined uses + one success = 500, and selectBestKey skips both
//      without waiting for a rehydrate.
//  (f) verifyNewSecretsKeys rejects entries with an invalid projectId
//      (wrong charset / too long / non-string) with a plain-words reason,
//      trims a valid label, and treats a blank label as no label.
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
const ISOLATED_CWD = await fs.mkdtemp(path.join(os.tmpdir(), 'failover-p5b-proof-'));
process.chdir(ISOLATED_CWD);
assert.ok(ISOLATED_CWD.startsWith(os.tmpdir()), `isolated cwd must be under tmpdir, got ${ISOLATED_CWD}`);
assert.notEqual(process.cwd(), REPO_ROOT, 'proof must not run from the repo root (data/ contamination)');


// --- backups: data/key-state.json, .secrets.json, .nexus_sticky_key.json ---
// The proof persists fake-key state to data/key-state.json (Phase 2 store),
// fake keys + labels to .secrets.json (saveSecrets round-trip), and a sticky
// key id to .nexus_sticky_key.json (recordKeySuccess). Back each up up
// front and restore at the end so the proof never leaves fake state behind
// — or clobbers real state. The worktree may not have a .secrets.json:
// back up if present, remove if the proof created it.
const KEY_STATE_PATH = path.resolve(process.cwd(), 'data/key-state.json');
const KEY_STATE_DIR = path.dirname(KEY_STATE_PATH);
const SECRETS_PATH = path.resolve(process.cwd(), '.secrets.json');
const STICKY_PATH = path.resolve(process.cwd(), '.nexus_sticky_key.json');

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
const secretsBackup = await takeBackup(SECRETS_PATH);
const stickyBackup = await takeBackup(STICKY_PATH);
const corruptBefore = new Set(
  (await fs.readdir(KEY_STATE_DIR).catch(() => [] as string[])).filter((f) => f.startsWith('key-state.json.corrupt-')),
);
async function restoreAll(): Promise<void> {
  await restoreBackup(KEY_STATE_PATH, keyStateBackup);
  await restoreBackup(SECRETS_PATH, secretsBackup);
  await restoreBackup(STICKY_PATH, stickyBackup);
  // Remove any .corrupt-* files this proof run created.
  const after = await fs.readdir(KEY_STATE_DIR).catch(() => [] as string[]);
  for (const f of after) {
    if (f.startsWith('key-state.json.corrupt-') && !corruptBefore.has(f)) {
      await fs.rm(path.join(KEY_STATE_DIR, f), { force: true }).catch(() => {});
    }
  }
}

// M2: run-all-tests kills this proof with SIGTERM on timeout, which skips
// finally blocks — run the same restore, then exit non-zero.
process.once('SIGTERM', () => {
  void restoreAll().finally(() => process.exit(1));
});

// --- Fake keys (obviously not real) ---------------------------------------
// No env keys: the pool in these tests is built from literal KeyConfigs so
// every label and use count is under the test's control.
process.env.GEMINI_API_KEYS = '';
delete process.env.GEMINI_API_KEY;
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;

const {
  rehydrateKeyStats, getKeyPoolStatus, selectBestKey,
  recordKeySuccess: orchRecordKeySuccess,
  saveSecrets, loadSecrets,
} = await import('../server/agent/apiOrchestrator.ts');
import type { KeyConfig } from '../server/agent/apiOrchestrator.ts';
const {
  resetKeyStateCacheForTests, keyFingerprint, pacificDayString,
} = await import('../server/agent/keyState.ts');
const { verifyNewSecretsKeys, normalizeProjectId } = await import('../server.ts');
import type { VerifyKeyFn } from '../server.ts';

let passed = 0;
const ok = (name: string, fn: () => void) => { fn(); passed++; console.log(`  PASS ${name}`); };

function geminiKey(id: string, apiKey: string, projectId?: string): KeyConfig {
  return {
    id, provider: 'gemini', name: id, apiKey,
    model: 'gemini-4-hydrogen', isActive: true, rpmLimit: 15, projectId,
  };
}

// Set a fake key's usesToday/dayBucket (+ optional project label) directly
// in data/key-state.json — reaching the 500/day Gemini budget via 500
// recordKeySuccess calls would be 500 atomic file writes — then drop the
// in-memory cache so the next read reloads from disk. Reads the current
// file first so earlier fake entries survive. (Same helper shape as the
// Phase 3 tests in scripts/failover-proof.mts.)
function isKeyStateFile(value: unknown): value is { version: 1; entries: Record<string, unknown> } {
  if (!value || typeof value !== 'object' || !('entries' in value)) return false;
  const entries = value.entries;
  return !!entries && typeof entries === 'object';
}

async function setUsesToday(provider: string, apiKey: string, usesToday: number, projectId?: string, dayBucket?: string): Promise<void> {
  const bucket = dayBucket ?? pacificDayString();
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
    totalRequests: usesToday, usesToday, dayBucket: bucket,
    consecutiveFailures: 0, disabledReason: null, firstSeenAt: now,
    ...(projectId ? { projectId } : {}),
  };
  await fs.mkdir(KEY_STATE_DIR, { recursive: true });
  await fs.writeFile(KEY_STATE_PATH, JSON.stringify(file, null, 2), 'utf-8');
  resetKeyStateCacheForTests();
}

const P5_A = 'AIzaFAKEKEYP5A';
const P5_B = 'AIzaFAKEKEYP5B';
const P5_C = 'AIzaFAKEKEYP5C';
const P5_D = 'AIzaFAKEKEYP5D';
const P5_E = 'AIzaFAKEKEYP5E';
const P5_F = 'AIzaFAKEKEYP5F';
const P5_G = 'AIzaFAKEKEYP5G';
const P5_H = 'AIzaFAKEKEYP5H';
const P5_I = 'AIzaFAKEKEYP5I';
const P5_J = 'AIzaFAKEKEYP5J';

try {
  // (a) Two keys, one project, combined 500 uses -> both skipped; a third
  // key in a different project is picked. Each key alone is UNDER its old
  // per-key budget (300 / 200), so only the project-unit check can skip
  // them — this is what distinguishes Phase 5 from Phase 3.
  await setUsesToday('gemini', P5_A, 300, 'proj-shared');
  await setUsesToday('gemini', P5_B, 200, 'proj-shared');
  await setUsesToday('gemini', P5_C, 0, 'proj-other');
  const sharedKeys = [
    geminiKey('p5-a', P5_A, 'proj-shared'),
    geminiKey('p5-b', P5_B, 'proj-shared'),
    geminiKey('p5-c', P5_C, 'proj-other'),
  ];
  await rehydrateKeyStats(sharedKeys);
  ok('project budget: two keys in one project at 300+200 are both skipped, other project picked', () => {
    const picked = selectBestKey(sharedKeys);
    assert.ok(picked.key, 'expected a key to be picked');
    assert.equal(picked.key.id, 'p5-c');
    assert.equal(selectBestKey(sharedKeys.slice(0, 2)).key, null, 'both shared-project keys must be skipped');
  });

  // (b) Unlabeled keys are independent units: one at 500 does not block
  // the other, and the at-budget one alone yields no key.
  await setUsesToday('gemini', P5_D, 500);
  await setUsesToday('gemini', P5_E, 0);
  const unlabeledKeys = [
    geminiKey('p5-d', P5_D),
    geminiKey('p5-e', P5_E),
  ];
  await rehydrateKeyStats(unlabeledKeys);
  ok('unlabeled keys are independent: one at 500 does not block the other', () => {
    const picked = selectBestKey(unlabeledKeys);
    assert.ok(picked.key, 'expected a key to be picked');
    assert.equal(picked.key.id, 'p5-e');
    assert.equal(selectBestKey(unlabeledKeys.slice(0, 1)).key, null, 'the at-budget unlabeled key alone must yield no key');
  });

  // (c) saveSecrets / loadSecrets round-trip preserves projectId (a valid
  // label flows into .secrets.json automatically — saveSecrets persists
  // the whole object), and getKeyPoolStatus carries it per entry.
  const roundTripKeys = [
    geminiKey('p5-rt-1', 'AIzaFAKEKEYP5RT1', 'proj-roundtrip'),
    geminiKey('p5-rt-2', 'AIzaFAKEKEYP5RT2'),
  ];
  await saveSecrets(roundTripKeys);
  const loaded = await loadSecrets();
  const loadedRt1 = loaded.find((k) => k.id === 'p5-rt-1');
  const loadedRt2 = loaded.find((k) => k.id === 'p5-rt-2');
  ok('saveSecrets/loadSecrets round-trip preserves projectId', () => {
    assert.ok(loadedRt1, 'p5-rt-1 must survive the round-trip');
    assert.equal(loadedRt1.projectId, 'proj-roundtrip');
    assert.ok(loadedRt2, 'p5-rt-2 must survive the round-trip');
    assert.equal(loadedRt2.projectId, undefined, 'unlabeled key must stay unlabeled');
  });
  const poolStatus = getKeyPoolStatus(loaded);
  ok('getKeyPoolStatus includes projectId in each status entry', () => {
    const st1 = poolStatus.find((s) => s.id === 'p5-rt-1');
    const st2 = poolStatus.find((s) => s.id === 'p5-rt-2');
    assert.ok(st1, 'p5-rt-1 must appear in the pool status');
    assert.equal(st1.projectId, 'proj-roundtrip');
    assert.ok(st2, 'p5-rt-2 must appear in the pool status');
    assert.equal(st2.projectId, null, 'unlabeled key must report null in pool status');
  });
  // loadSecrets also pushed the label into the persisted store (Phase 5
  // load path), so the next turn's recordKeySuccess bumps the right unit.
  const { getProjectId } = await import('../server/agent/keyState.ts');
  assert.equal(await getProjectId('gemini', 'AIzaFAKEKEYP5RT1'), 'proj-roundtrip');
  passed++; console.log('  PASS loadSecrets pushes the label into the persisted store');

  // (d) Rehydrate builds the project map from disk: two keys in one
  // project at 250 + 250, written directly to data/key-state.json, cache
  // dropped (simulated restart), rehydrate, both skipped.
  await setUsesToday('gemini', P5_F, 250, 'proj-disk');
  await setUsesToday('gemini', P5_G, 250, 'proj-disk');
  await setUsesToday('gemini', P5_H, 0, 'proj-disk-other');
  resetKeyStateCacheForTests(); // simulated restart: drop the in-memory cache
  const diskKeys = [
    geminiKey('p5-f', P5_F, 'proj-disk'),
    geminiKey('p5-g', P5_G, 'proj-disk'),
    geminiKey('p5-h', P5_H, 'proj-disk-other'),
  ];
  await rehydrateKeyStats(diskKeys);
  ok('rehydrate builds the project map from disk: 250+250 in one project are both skipped', () => {
    assert.equal(selectBestKey(diskKeys.slice(0, 2)).key, null, 'both disk-project keys must be skipped after rehydrate');
    const picked = selectBestKey(diskKeys);
    assert.ok(picked.key, 'expected a key to be picked');
    assert.equal(picked.key.id, 'p5-h');
  });

  // (e) recordKeySuccess bumps the key's project unit in memory: 250 + 249
  // = 499 combined, one success makes 500, and selectBestKey skips both
  // WITHOUT a rehydrate in between.
  await setUsesToday('gemini', P5_I, 250, 'proj-bump');
  await setUsesToday('gemini', P5_J, 249, 'proj-bump');
  const bumpKeys = [
    geminiKey('p5-i', P5_I, 'proj-bump'),
    geminiKey('p5-j', P5_J, 'proj-bump'),
  ];
  await rehydrateKeyStats(bumpKeys);
  const beforeBump = selectBestKey(bumpKeys);
  assert.ok(beforeBump.key, 'a key must be selectable at 499 combined uses before the bump');
  await orchRecordKeySuccess(beforeBump.key.id, 'gemini', beforeBump.key.apiKey);
  ok('recordKeySuccess bumps the project unit: 499 + 1 success skips both without rehydrate', () => {
    assert.equal(selectBestKey(bumpKeys).key, null, 'both keys must be skipped once the unit hits 500');
  });

  // (f) verifyNewSecretsKeys rejects an invalid projectId with a
  // plain-words reason, trims a valid label, and treats a blank label as
  // no label. The stub verify always succeeds, so acceptance here is
  // decided by the label check alone.
  const stubVerify: VerifyKeyFn = () => Promise.resolve({ success: true, latencyMs: 1 });
  const longLabel = 'x'.repeat(65);
  const verifyIncoming: KeyConfig[] = [
    geminiKey('p5-v-ok', 'AIzaFAKEKEYP5VOK', '  proj-ok  '),
    geminiKey('p5-v-blank', 'AIzaFAKEKEYP5VBLANK', '   '),
    geminiKey('p5-v-charset', 'AIzaFAKEKEYP5VCHAR', 'proj bad!'),
    geminiKey('p5-v-long', 'AIzaFAKEKEYP5VLONG', longLabel),
    { ...geminiKey('p5-v-type', 'AIzaFAKEKEYP5VTYPE'), projectId: 42 as unknown as string },
  ];
  const { accepted, rejected } = await verifyNewSecretsKeys(verifyIncoming, new Set<string>(), stubVerify);
  ok('verifyNewSecretsKeys rejects an invalid projectId, trims a valid one, blank means no label', () => {
    assert.equal(accepted.length, 2, `expected 2 accepted, got ${String(accepted.length)}`);
    assert.equal(accepted.find((k) => k.id === 'p5-v-ok')?.projectId, 'proj-ok', 'valid label must be stored trimmed');
    assert.equal(accepted.find((k) => k.id === 'p5-v-blank')?.projectId, undefined, 'blank label must become no label');
    assert.equal(rejected.length, 3, `expected 3 rejected, got ${String(rejected.length)}`);
    for (const r of rejected) {
      assert.ok(/Project label/.test(r.reason), `rejection reason must be plain words about the project label, got: ${r.reason}`);
    }
    assert.ok(rejected.some((r) => r.name === 'p5-v-charset'), 'wrong-charset label must be rejected');
    assert.ok(rejected.some((r) => r.name === 'p5-v-long'), 'too-long label must be rejected');
    assert.ok(rejected.some((r) => r.name === 'p5-v-type'), 'non-string label must be rejected');
  });
  ok('normalizeProjectId: valid / blank / too-long / wrong-charset / non-string', () => {
    const valid = normalizeProjectId('proj-1_x');
    assert.equal(valid.ok, true);
    if (valid.ok) assert.equal(valid.projectId, 'proj-1_x');
    const blank = normalizeProjectId('  ');
    assert.equal(blank.ok, true);
    if (blank.ok) assert.equal(blank.projectId, undefined);
    const absent = normalizeProjectId(undefined);
    assert.equal(absent.ok, true);
    if (absent.ok) assert.equal(absent.projectId, undefined);
    const maxLen = normalizeProjectId('x'.repeat(40)); // C02-L4: unified 40-char label limit
    assert.equal(maxLen.ok, true);
    if (maxLen.ok) assert.equal(maxLen.projectId, 'x'.repeat(40));
    assert.equal(normalizeProjectId('x'.repeat(41)).ok, false);
    assert.equal(normalizeProjectId('has space').ok, false);
    assert.equal(normalizeProjectId(42).ok, false);
  });
} catch (err) {
  // server.ts installs an uncaughtException handler that only logs (it
  // must never crash the server) — without this catch a failed assertion
  // would still exit 0 once the handler swallows it. Record the failure.
  console.error('\nFAILOVER P5B PROOF: FAILED:', err);
  process.exitCode = 1;
} finally {
  await restoreAll();
}

if (!process.exitCode) {
  console.log(`\nFAILOVER P5B PROOF: ${String(passed)} checks passed, 0 failed.`);
}
