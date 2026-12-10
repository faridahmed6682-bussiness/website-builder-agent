// Durable turn persistence test suite (Slice B — background
// execution, diagnosis §8.2).
//
// Run: npx tsx server/agent/__tests__/test-durable-turn-persistence.ts
// Exit 0 on pass, non-zero on failure.
//
// No live services: all state lives in a temp cwd's data/ dir (chdir
// BEFORE importing), Firestore is an in-memory fake DurableTurnStore
// injected through setDurableTurnStore, and createFirestoreTurnStore
// is exercised only for its no-cloud path (empty service-account env).
// A "redeploy" is simulated by deleting data/ entirely — exactly what
// Render does to the site — while the fake cloud record stays intact.
//
// Cases:
//   V   validatePersistedTurnRecord accepts a full record, rejects a
//       missing turnId / unknown status / non-record.
//   U   stripUndefinedDeep removes undefined at every depth (objects
//       and inside arrays) and keeps every real value.
//   S   turnRecordCloudBytes: a normal record is far under the
//       900_000-byte cloud budget; a record with a 1 MB
//       geminiNextPayload is over it.
//   N   With no cloud configured createFirestoreTurnStore() is null
//       and initDurableTurnStore() returns false without throwing.
//   1   saveTurnCheckpoint writes the SAME record to disk AND cloud
//       (status running, steps, verificationDone, doneFiles,
//       checkpoint) with one updatedAt stamp.
//   2   Simulated redeploy (data/ wiped): loadTurnCheckpoint returns
//       the cloud record, and the disk cache is re-warmed; a
//       re-attaching client (getTurnRecordForSession) sees it, while
//       a foreign owner still gets null.
//   3   Merge rule, cloud-newer: a stale disk file never overrides a
//       newer cloud record.
//   4   Merge rule, disk-newer: a disk record strictly newer than the
//       cloud (a failed cloud write) is adopted UP to the cloud.
//   5   listInterruptedTurnCheckpoints merges a cloud-only running
//       record after the disk is wiped (boot resume can see it), and
//       excludes a stale cloud record older than the 24 h bound.
//   6   finalizeActiveTurn persists status done + doneFiles +
//       verificationDone to the cloud; a later load reads done.
//   7   A debounced (non-important) emitTurnEvent still reaches the
//       cloud — the 400 ms debounce is the only cadence, no extra
//       writes, no write on SSE pings (pings never emit events).
//   8   deleteTurnCheckpoint removes the disk file AND the cloud doc.
//   9   pruneDurableTurnCheckpoints deletes old terminal cloud docs,
//       keeps running turns and fresh terminal turns.
//   10  A throwing store (Firestore outage) degrades to disk-only:
//       saves resolve, loads return the disk record.
//   11  With no store installed, save/load behave exactly as before
//       (disk-only).

import assert from 'node:assert';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DurableTurnStore, PersistedTurnRecord } from '../turnState.ts';

process.env.SERVER_AUTH_TOKEN = 'durable-turn-test-token-0123456789abcdef';
process.env.GEMINI_API_KEY = 'fake-gemini-key-for-tests-only';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = 'http://127.0.0.1:1';
process.env.BROWSER_WORKER_KEY = 'fake-worker-key-for-tests-only';
process.env.NODE_ENV = 'test';

const TMP_DIR = await fsp.mkdtemp(path.join(os.tmpdir(), 'wba-durable-turn-'));
const CHECKPOINTS_DIR = path.join(TMP_DIR, 'data', 'turn-checkpoints');
await fsp.mkdir(CHECKPOINTS_DIR, { recursive: true });
process.env.NEXUS_TURN_CHECKPOINTS_DIR = CHECKPOINTS_DIR;
process.chdir(TMP_DIR);

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL: ${name}: ${msg}`);
  }
}

async function waitFor(name: string, fn: () => boolean | Promise<boolean>, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for: ${name}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const {
  createActiveTurn,
  emitTurnEvent,
  finalizeActiveTurn,
  syncTurnCheckpointData,
  getTurnRecordForSession,
  loadTurnCheckpoint,
  saveTurnCheckpoint,
  listInterruptedTurnCheckpoints,
  deleteTurnCheckpoint,
  setDurableTurnStore,
  getDurableTurnStore,
} = await import('../turnState.ts');

const {
  createFirestoreTurnStore,
  initDurableTurnStore,
  pruneDurableTurnCheckpoints,
  stripUndefinedDeep,
  turnRecordCloudBytes,
  validatePersistedTurnRecord,
  TURN_CLOUD_MAX_BYTES,
} = await import('../durableTurnStore.ts');

/** In-memory fake DurableTurnStore (same contract as the Firestore
 * one: load/save/delete/list never throw unless `throwing` is set). */
class FakeTurnStore implements DurableTurnStore {
  docs = new Map<string, { updatedAtMs: number; data: PersistedTurnRecord }>();
  saves = 0;
  throwing = false;

  async load(sessionId: string) {
    if (this.throwing) throw new Error('fake cloud outage');
    return this.docs.get(sessionId) ?? null;
  }

  async save(sessionId: string, data: PersistedTurnRecord, updatedAtMs: number) {
    if (this.throwing) throw new Error('fake cloud outage');
    this.saves += 1;
    this.docs.set(sessionId, { updatedAtMs, data: JSON.parse(JSON.stringify(data)) as PersistedTurnRecord });
  }

  async delete(sessionId: string) {
    if (this.throwing) throw new Error('fake cloud outage');
    this.docs.delete(sessionId);
  }

  async list() {
    if (this.throwing) throw new Error('fake cloud outage');
    return [...this.docs.entries()].map(([sessionId, v]) => ({ sessionId, ...v }));
  }
}

const store = new FakeTurnStore();
setDurableTurnStore(store);

function makeRecord(sessionId: string, overrides: Partial<PersistedTurnRecord> = {}): PersistedTurnRecord {
  const now = Date.now();
  return {
    turnId: `turn_${sessionId}`,
    sessionId,
    ownerKey: 'legacy',
    mode: 'general',
    prompt: 'build a shop',
    status: 'running',
    startedAt: now,
    updatedAt: now,
    actionSteps: [
      {
        id: 'step_1',
        kind: 'build',
        label: 'Built project',
        status: 'running',
        timestamp: now,
      },
    ],
    activityLogs: ['started'],
    actionLog: 'started',
    modifiedFiles: ['index.html'],
    committedText: 'partial work',
    teamStatuses: [],
    pendingQuestion: null,
    failedApis: [],
    doneFiles: ['index.html'],
    pendingFiles: [],
    failedFiles: [],
    checkpoint: {
      roundsCompleted: 2,
      mutatedFiles: ['index.html'],
      didMutateFiles: true,
      calledAnyTool: true,
      planCompleted: false,
      skillsRead: [],
      repairRounds: 0,
      repairOutputTokens: 0,
      turnStartedAtMs: now,
      verificationDone: true,
      continuationNudges: 0,
      reviewed: false,
    },
    ...overrides,
  };
}

function diskPath(sessionId: string): string {
  return path.join(CHECKPOINTS_DIR, `${sessionId}.json`);
}

async function wipeDisk(): Promise<void> {
  await fsp.rm(path.join(TMP_DIR, 'data'), { recursive: true, force: true });
  await fsp.mkdir(CHECKPOINTS_DIR, { recursive: true });
}

await check('V. validatePersistedTurnRecord accepts a full record, rejects bad shapes', () => {
  const good = validatePersistedTurnRecord(makeRecord('session_validate'));
  assert.ok(good);
  assert.equal(good!.turnId, 'turn_session_validate');
  assert.equal(good!.status, 'running');
  assert.equal(good!.checkpoint?.verificationDone, true);
  assert.deepEqual(good!.doneFiles, ['index.html']);
  assert.equal(validatePersistedTurnRecord(null), null);
  assert.equal(validatePersistedTurnRecord('nope'), null);
  assert.equal(validatePersistedTurnRecord({ ...makeRecord('x'), turnId: '' }), null);
  assert.equal(validatePersistedTurnRecord({ ...makeRecord('x'), status: 'bogus' }), null);
  // A record missing optional fields still validates, with defaults.
  const bare = validatePersistedTurnRecord({ turnId: 't1', sessionId: 's1', status: 'done' });
  assert.ok(bare);
  assert.equal(bare!.ownerKey, 'legacy');
  assert.deepEqual(bare!.actionSteps, []);
  assert.equal(bare!.committedText, '');
});

await check('U. stripUndefinedDeep removes undefined at every depth, keeps real values', () => {
  const cleaned = stripUndefinedDeep({
    a: 1,
    b: undefined,
    nested: { c: 'x', d: undefined },
    steps: [{ id: 's1', detail: undefined, output: 'ok' }],
    keepNull: null,
    keepFalse: false,
    keepZero: 0,
  });
  assert.deepEqual(cleaned, {
    a: 1,
    nested: { c: 'x' },
    steps: [{ id: 's1', output: 'ok' }],
    keepNull: null,
    keepFalse: false,
    keepZero: 0,
  });
  assert.equal(JSON.stringify(cleaned).includes('undefined'), false);
});

await check('S. turnRecordCloudBytes: normal record under budget, 1 MB payload over it', () => {
  const small = turnRecordCloudBytes(makeRecord('session_size_small'));
  assert.ok(small > 0 && small < TURN_CLOUD_MAX_BYTES, `small record ${small} bytes`);
  const huge = makeRecord('session_size_huge');
  huge.checkpoint = {
    ...huge.checkpoint!,
    geminiNextPayload: 'x'.repeat(1024 * 1024),
  } as PersistedTurnRecord['checkpoint'];
  const big = turnRecordCloudBytes(huge);
  assert.ok(big > TURN_CLOUD_MAX_BYTES, `huge record ${big} bytes`);
});

await check('N. no cloud configured: createFirestoreTurnStore() is null, init returns false', () => {
  assert.equal(createFirestoreTurnStore(), null);
  // initDurableTurnStore installs null (disk-only) and never throws.
  assert.equal(initDurableTurnStore(), false);
  assert.equal(getDurableTurnStore(), null);
  // Re-install the fake store for the rest of the suite.
  setDurableTurnStore(store);
});

await check('1. saveTurnCheckpoint writes the same record to disk AND cloud', async () => {
  const rec = makeRecord('session_both');
  await saveTurnCheckpoint(rec);
  const diskRaw = JSON.parse(await fsp.readFile(diskPath('session_both'), 'utf-8')) as PersistedTurnRecord;
  assert.equal(diskRaw.status, 'running');
  assert.equal(diskRaw.checkpoint?.verificationDone, true);
  const cloud = await store.load('session_both');
  assert.ok(cloud, 'cloud record missing');
  assert.equal(cloud!.data.status, 'running');
  assert.equal(cloud!.data.checkpoint?.verificationDone, true);
  assert.deepEqual(cloud!.data.doneFiles, ['index.html']);
  assert.equal(cloud!.data.actionSteps[0].label, 'Built project');
  assert.equal(cloud!.updatedAtMs, diskRaw.updatedAt, 'disk and cloud share one updatedAt stamp');
});

await check('2. simulated redeploy: load + re-attach read the cloud record, disk re-warmed', async () => {
  await saveTurnCheckpoint(makeRecord('session_redeploy'));
  await wipeDisk();
  assert.equal(fs.existsSync(diskPath('session_redeploy')), false);
  const loaded = await loadTurnCheckpoint('session_redeploy');
  assert.ok(loaded, 'cloud record not returned after disk wipe');
  assert.equal(loaded!.status, 'running');
  assert.equal(loaded!.committedText, 'partial work');
  assert.equal(loaded!.checkpoint?.verificationDone, true);
  // The disk cache is re-warmed by the load.
  assert.equal(fs.existsSync(diskPath('session_redeploy')), true);
  // A re-attaching client sees it through the normal status path…
  const viaStatus = await getTurnRecordForSession('session_redeploy', 'legacy');
  assert.ok(viaStatus);
  assert.equal(viaStatus!.status, 'running');
  // …while a foreign owner still gets nothing.
  const foreign = await getTurnRecordForSession('session_redeploy', 'ff'.repeat(16));
  assert.equal(foreign, null);
});

await check('3. merge rule, cloud-newer: a stale disk file never overrides the cloud', async () => {
  const now = Date.now();
  const staleDisk = makeRecord('session_merge_cloud', { updatedAt: now - 60000, startedAt: now - 60000 });
  staleDisk.committedText = 'stale disk text';
  await fsp.writeFile(diskPath('session_merge_cloud'), JSON.stringify(staleDisk), 'utf-8');
  const freshCloud = makeRecord('session_merge_cloud', { updatedAt: now, startedAt: now - 60000 });
  freshCloud.committedText = 'fresh cloud text';
  await store.save('session_merge_cloud', freshCloud, now);
  const loaded = await loadTurnCheckpoint('session_merge_cloud');
  assert.ok(loaded);
  assert.equal(loaded!.committedText, 'fresh cloud text');
});

await check('4. merge rule, disk-newer: a newer disk record is adopted UP to the cloud', async () => {
  const now = Date.now();
  const oldCloud = makeRecord('session_merge_disk', { updatedAt: now - 60000, startedAt: now - 60000 });
  oldCloud.committedText = 'old cloud text';
  await store.save('session_merge_disk', oldCloud, now - 60000);
  const newDisk = makeRecord('session_merge_disk', { updatedAt: now, startedAt: now - 60000 });
  newDisk.committedText = 'newer disk text';
  await fsp.writeFile(diskPath('session_merge_disk'), JSON.stringify(newDisk), 'utf-8');
  const loaded = await loadTurnCheckpoint('session_merge_disk');
  assert.ok(loaded);
  assert.equal(loaded!.committedText, 'newer disk text');
  // The adopt-up is fire-and-forget: poll until the cloud holds it.
  await waitFor('cloud adopted the newer disk record', async () => {
    const c = await store.load('session_merge_disk');
    return c?.data.committedText === 'newer disk text';
  });
});

await check('5. listInterruptedTurnCheckpoints merges cloud-only running records, excludes stale ones', async () => {
  const now = Date.now();
  await saveTurnCheckpoint(makeRecord('session_list_cloud', { updatedAt: now, startedAt: now }));
  const stale = makeRecord('session_list_stale', { updatedAt: now - 25 * 60 * 60 * 1000, startedAt: now - 25 * 60 * 60 * 1000 });
  await store.save('session_list_stale', stale, now - 25 * 60 * 60 * 1000);
  await wipeDisk();
  const listed = await listInterruptedTurnCheckpoints();
  const ids = listed.map((r) => r.sessionId);
  assert.ok(ids.includes('session_list_cloud'), `cloud-only running turn missing from list: ${ids.join(',')}`);
  assert.ok(!ids.includes('session_list_stale'), 'stale cloud turn must be excluded by the 24 h bound');
});

await check('6. finalizeActiveTurn persists done status + doneFiles + verificationDone to the cloud', async () => {
  const turn = createActiveTurn({
    sessionId: 'session_finalize',
    ownerKey: 'legacy',
    mode: 'general',
    prompt: 'build a shop',
  });
  syncTurnCheckpointData(turn, {
    roundsCompleted: 3,
    mutatedFiles: ['a.html', 'b.html'],
    didMutateFiles: true,
    calledAnyTool: true,
    planCompleted: true,
    skillsRead: [],
    repairRounds: 0,
    repairOutputTokens: 0,
    turnStartedAtMs: Date.now(),
    verificationDone: true,
    continuationNudges: 0,
    reviewed: false,
  });
  emitTurnEvent(turn, {
    type: 'action_step',
    step: { id: 'step_1', kind: 'build', label: 'Built project', status: 'done', timestamp: Date.now() },
  });
  await finalizeActiveTurn(turn, { status: 'done', doneFiles: ['a.html', 'b.html'] });
  const cloud = await store.load('session_finalize');
  assert.ok(cloud, 'finalized turn missing from cloud');
  assert.equal(cloud!.data.status, 'done');
  assert.deepEqual([...cloud!.data.doneFiles].sort(), ['a.html', 'b.html']);
  assert.equal(cloud!.data.checkpoint?.verificationDone, true);
  assert.equal(cloud!.data.actionSteps[0].status, 'done');
  // A later load (e.g. after a redeploy) reads done, not running.
  await wipeDisk();
  const loaded = await loadTurnCheckpoint('session_finalize');
  assert.ok(loaded);
  assert.equal(loaded!.status, 'done');
});

await check('7. a debounced (non-important) event still reaches the cloud', async () => {
  const before = store.saves;
  const turn = createActiveTurn({
    sessionId: 'session_debounced',
    ownerKey: 'legacy',
    mode: 'general',
    prompt: 'debounce probe',
  });
  emitTurnEvent(turn, { type: 'text', text: 'debounced text landed' });
  // Nothing written yet: the 400 ms debounce has not fired.
  assert.equal(store.saves, before);
  await waitFor('debounced cloud save', async () => {
    const c = await store.load('session_debounced');
    return c?.data.committedText === 'debounced text landed';
  });
});

await check('8. deleteTurnCheckpoint removes the disk file AND the cloud doc', async () => {
  await saveTurnCheckpoint(makeRecord('session_delete'));
  assert.equal(fs.existsSync(diskPath('session_delete')), true);
  assert.ok(await store.load('session_delete'));
  await deleteTurnCheckpoint('session_delete');
  assert.equal(fs.existsSync(diskPath('session_delete')), false);
  assert.equal(await store.load('session_delete'), null);
  assert.equal(await loadTurnCheckpoint('session_delete'), null);
});

await check('9. pruneDurableTurnCheckpoints deletes old terminal docs, keeps running + fresh', async () => {
  const now = Date.now();
  const oldDone = makeRecord('session_prune_old', { status: 'done', updatedAt: now - 8 * 24 * 60 * 60 * 1000, startedAt: now - 8 * 24 * 60 * 60 * 1000 });
  await store.save('session_prune_old', oldDone, now - 8 * 24 * 60 * 60 * 1000);
  const freshDone = makeRecord('session_prune_fresh', { status: 'done', updatedAt: now, startedAt: now });
  await store.save('session_prune_fresh', freshDone, now);
  const running = makeRecord('session_prune_running', { status: 'running', updatedAt: now - 8 * 24 * 60 * 60 * 1000, startedAt: now - 8 * 24 * 60 * 60 * 1000 });
  await store.save('session_prune_running', running, now - 8 * 24 * 60 * 60 * 1000);
  const removed = await pruneDurableTurnCheckpoints(7 * 24 * 60 * 60 * 1000, now);
  assert.equal(removed, 1);
  assert.equal(await store.load('session_prune_old'), null);
  assert.ok(await store.load('session_prune_fresh'));
  assert.ok(await store.load('session_prune_running'));
});

await check('10. a throwing store (Firestore outage) degrades to disk-only', async () => {
  store.throwing = true;
  try {
    await saveTurnCheckpoint(makeRecord('session_outage'));
    const diskRaw = JSON.parse(await fsp.readFile(diskPath('session_outage'), 'utf-8')) as PersistedTurnRecord;
    assert.equal(diskRaw.status, 'running');
    const loaded = await loadTurnCheckpoint('session_outage');
    assert.ok(loaded, 'disk fallback missing during outage');
    assert.equal(loaded!.status, 'running');
    const listed = await listInterruptedTurnCheckpoints();
    assert.ok(listed.some((r) => r.sessionId === 'session_outage'), 'disk list missing during outage');
  } finally {
    store.throwing = false;
  }
});

await check('11. with no store installed, save/load behave exactly as before (disk-only)', async () => {
  setDurableTurnStore(null);
  try {
    await saveTurnCheckpoint(makeRecord('session_nostore'));
    const loaded = await loadTurnCheckpoint('session_nostore');
    assert.ok(loaded);
    assert.equal(loaded!.status, 'running');
    assert.equal(loaded!.checkpoint?.verificationDone, true);
  } finally {
    setDurableTurnStore(store);
  }
});

if (failures.length > 0) {
  console.log(`\nFAIL: ${failures.length}/${checks} checks failed`);
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
console.log(`\nPASS: ${checks}/${checks} durable turn persistence checks`);
