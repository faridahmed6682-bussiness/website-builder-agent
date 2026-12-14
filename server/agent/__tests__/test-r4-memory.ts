// Round-4 MEMORY slice (2026-12-02): server memory bounds, round 4.
//
// Run: npx tsx server/agent/__tests__/test-r4-memory.ts
// Exit 0 on pass, non-zero on failure.
//
// No live services, no model calls: daemon tasks are real child
// processes, the usage / memory / zip / store modules run against a
// temp cwd (data/ under it), and POST /api/memory is exercised against
// a real booted server child (tsx, temp cwd).
// Every check is a NEGATIVE CONTROL — it FAILS on the old behaviour
// and passes only with the fix.
//
//   F-01  1,000 distinct junk model ids keep the modelChain usage map
//         within the 500-entry cap (first 100 visible, rest in the
//         'unknown' bucket); 600 known ids stay capped, newest survive;
//         a 404 parks a known model dead.
//   M-2   the router usage summary keeps a real uncatalogued model id
//         visible instead of hiding it in 'unknown'.
//   F-08  the router's known-model Set is reused across recordUsage
//         calls (cached, rebuilt only on catalog refresh).
//   F-02  2 MB setUserMemory / 100 x 8 KB appends never grow memory.md
//         past 512 KB (newest facts survive); a live POST over the
//         budget is rejected with 413.
//   F-03  registering 50 live-tab ids starts at most 10 frame touches.
//   F-04  a turn-abort signal whose dispose is never called leaves no
//         live timers behind once it aborts (timeout or cancel).
//   F-05  one pairing can hold at most 4 daemon slots; a second pairing
//         can still spawn while the first is at its per-pairing cap.
//   F-06  250 deploy-service records (pure cap + file fallback) keep
//         at most 200, newest survive.
//   F-07  a >5 MB addBuffer is rejected; a 20,000-entry archive refuses
//         further entries (addBuffer throws, addFile reports
//         'skipped-too-many'); the skipped list truncates at 1,000.
//   F-09  filling deploy jobs past 50 never evicts an in-flight job
//         or its guard (R2-P1-S10-L1); once jobs are terminal the cap
//         evicts the oldest evictable ones, leaving no stale guard,
//         and the newest job's guard survives.
//   F-10  rehydrateKeyStats drops stats for a deleted key.
//   F-11  50 concurrent saveStore() calls keep the last mutation, and
//         50 concurrent recordLesson() calls keep every lesson.

import assert from 'node:assert';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

process.env.SERVER_AUTH_TOKEN = '';
process.env.GEMINI_API_KEY = '';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';

const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r4-memory-'));
process.chdir(TMP_DIR);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const failures: string[] = [];
let checks = 0;

function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  return Promise.resolve()
    .then(fn)
    .catch((err: unknown) => {
      failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor(
  cond: () => boolean,
  timeoutMs = 8000,
  label = 'condition',
): Promise<void> {
  const started = Date.now();
  while (!cond()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await sleep(25);
  }
}

// ---------------------------------------------------------------------------
// F-01 — modelChain usage map bounded for client-supplied model ids
// ---------------------------------------------------------------------------
const {
  noteModelAttempt,
  recordModelFailure,
  modelChainStatus,
  modelChainUsageCountForTests,
  modelChainUsageSnapshotForTests,
  setCatalogIdsForTests,
  MODEL_USAGE_MAX_ENTRIES,
  MODEL_USAGE_MAX_UNCATALOGUED,
} = await import('../modelChain.ts');

await check('F-01 1,000 junk model ids stay within the 500-entry cap, first 100 visible, rest in unknown', () => {
  setCatalogIdsForTests(['known-a']);
  try {
    noteModelAttempt('known-a');
    for (let i = 0; i < 1000; i++) {
      noteModelAttempt(`junk-model-${String(i)}`);
      if (i % 10 === 0) recordModelFailure(`junk-model-${String(i)}`, 404);
    }
    const snap = modelChainUsageSnapshotForTests();
    assert.ok(
      modelChainUsageCountForTests() <= MODEL_USAGE_MAX_ENTRIES,
      `modelChain usage map has ${String(modelChainUsageCountForTests())} entries > ${String(MODEL_USAGE_MAX_ENTRIES)}`,
    );
    assert.ok(snap.models.includes('junk-model-0'), 'first junk id must keep its own key');
    assert.ok(snap.models.includes(`junk-model-${String(MODEL_USAGE_MAX_UNCATALOGUED - 1)}`), '100th junk id must keep its own key');
    assert.ok(!snap.models.includes(`junk-model-${String(MODEL_USAGE_MAX_UNCATALOGUED)}`), '101st junk id must collapse into unknown');
    assert.ok(snap.models.includes('known-a'), 'a catalog model must keep its own key');
    assert.strictEqual(snap.unknownDayCount, 900, `unknown bucket dayCount should be 900, got ${String(snap.unknownDayCount)}`);
  } finally {
    setCatalogIdsForTests(null);
  }
});

await check('F-01 600 known model ids stay within the 500-entry cap, newest survive', () => {
  const known = Array.from({ length: 600 }, (_v, i) => `known-cap-${String(i)}`);
  setCatalogIdsForTests(known);
  try {
    for (const id of known) noteModelAttempt(id);
    assert.ok(
      modelChainUsageCountForTests() <= MODEL_USAGE_MAX_ENTRIES,
      `modelChain usage map has ${String(modelChainUsageCountForTests())} entries > ${String(MODEL_USAGE_MAX_ENTRIES)}`,
    );
    const snap = modelChainUsageSnapshotForTests();
    assert.ok(snap.models.includes('known-cap-599'), 'newest known model must survive the cap');
    assert.ok(!snap.models.includes('known-cap-0'), 'oldest known model must have been evicted');
  } finally {
    setCatalogIdsForTests(null);
  }
});

await check('F-01 a 404 parks a known model dead in modelChainStatus', () => {
  const known = Array.from({ length: 600 }, (_v, i) => `known-cap-${String(i)}`);
  setCatalogIdsForTests(known);
  try {
    recordModelFailure('known-cap-599', 404);
    const entry = modelChainStatus().find((e) => e.model === 'known-cap-599');
    assert.ok(entry, 'known-cap-599 must appear in modelChainStatus');
    assert.strictEqual(entry.healthy, false, 'a 404-parked model must read unhealthy');
  } finally {
    setCatalogIdsForTests(null);
  }
});

await check('R2P1 L3: usage-map eviction spares a parked (404) catalog model', () => {
  const known = Array.from({ length: 600 }, (_v, i) => `known-park-${String(i)}`);
  setCatalogIdsForTests(known);
  try {
    // Park the FIRST model, then fill the map past the 500-entry cap —
    // the parked entry is the oldest, so the old oldest-first victim
    // rule would evict exactly it.
    recordModelFailure('known-park-0', 404);
    for (const id of known) noteModelAttempt(id);
    assert.ok(
      modelChainUsageCountForTests() <= MODEL_USAGE_MAX_ENTRIES,
      `modelChain usage map has ${String(modelChainUsageCountForTests())} entries > ${String(MODEL_USAGE_MAX_ENTRIES)}`,
    );
    const snap = modelChainUsageSnapshotForTests();
    assert.ok(snap.models.includes('known-park-0'), 'the parked model must survive eviction');
    const entry = modelChainStatus().find((e) => e.model === 'known-park-0');
    assert.ok(entry, 'known-park-0 must appear in modelChainStatus');
    assert.strictEqual(entry.healthy, false, 'the parked model must still read unhealthy after eviction pressure');
  } finally {
    setCatalogIdsForTests(null);
  }
});

// ---------------------------------------------------------------------------
// M-2 + F-08 — router usage keeps real ids; known Set cached
// ---------------------------------------------------------------------------
const {
  setRouterKnownModelsForTests,
  recordRouterUsageForTests,
  routerUsageSummary,
  routerKnownModelsSetForTests,
} = await import('../../router/index.ts');

await check('M-2 router summary keeps a real uncatalogued model id visible', async () => {
  setRouterKnownModelsForTests(['model-a', 'model-b']);
  try {
    recordRouterUsageForTests('r4-visible-model', 10, 5);
    recordRouterUsageForTests('r4-visible-model', 10, 5);
    const summary = await routerUsageSummary(true) /* C03-M11: byModel is owner-only */;
    const row = summary.byModel.find((m) => m.model === 'r4-visible-model');
    assert.ok(row, 'the real uncatalogued id must appear in routerUsageSummary byModel');
    assert.strictEqual(row.requests, 2, `expected 2 requests for the real id, got ${String(row.requests)}`);
  } finally {
    setRouterKnownModelsForTests(null);
  }
});

await check('F-08 router known-model Set is reused across calls', () => {
  const first = routerKnownModelsSetForTests();
  const second = routerKnownModelsSetForTests();
  assert.strictEqual(first, second, 'liveKnownModels must return the same cached Set instance');
  setRouterKnownModelsForTests(['override-model']);
  try {
    assert.notStrictEqual(routerKnownModelsSetForTests(), first, 'an override must replace the cached Set');
  } finally {
    setRouterKnownModelsForTests(null);
  }
  assert.strictEqual(routerKnownModelsSetForTests(), first, 'clearing the override must restore the cached live Set');
});

// ---------------------------------------------------------------------------
// F-02 — memory.md byte budget
// ---------------------------------------------------------------------------
const {
  appendUserMemory,
  setUserMemory,
  readUserMemory,
  memoryFileFor,
  USER_MEMORY_MAX_BYTES,
} = await import('../memory.ts');

await check('F-02 a 2 MB setUserMemory never grows memory.md past 512 KB, newest lines survive', async () => {
  const lines = Array.from({ length: 20000 }, (_v, i) => `- fact-${String(i)} ${'x'.repeat(90)}`);
  await setUserMemory(`${lines.join('\n')}\n`, 'legacy');
  const stat = await fs.stat(memoryFileFor('legacy'));
  assert.ok(stat.size <= USER_MEMORY_MAX_BYTES, `memory.md is ${String(stat.size)} bytes > ${String(USER_MEMORY_MAX_BYTES)}`);
  const text = await readUserMemory('legacy');
  assert.ok(text.includes('fact-19999'), 'the newest fact must survive the trim');
  assert.ok(!text.includes('fact-0 '), 'the oldest fact must have been trimmed');
});

await check('F-02 100 x 8 KB appends never grow memory.md past 512 KB, newest survives', async () => {
  await setUserMemory('# User memory — test\n', 'legacy');
  for (let i = 0; i < 100; i++) {
    await appendUserMemory(`append-fact-${String(i)} ${'y'.repeat(8000)}`, 'legacy');
  }
  const stat = await fs.stat(memoryFileFor('legacy'));
  assert.ok(stat.size <= USER_MEMORY_MAX_BYTES, `memory.md is ${String(stat.size)} bytes > ${String(USER_MEMORY_MAX_BYTES)} after appends`);
  const text = await readUserMemory('legacy');
  assert.ok(text.includes('append-fact-99'), 'the newest appended fact must survive');
});

// F-02 live route proof: POST /api/memory over the budget -> 413.
const BOOT_TOKEN = 'r4-memory-test-token';
const BOOT_PORT = 18200 + Math.floor(Math.random() * 700);

await check('F-02 live POST /api/memory over 512 KB is rejected with 413, small POST succeeds', async () => {
  // The server refuses to start without a built frontend in its cwd.
  await fs.mkdir(path.join(TMP_DIR, 'dist'), { recursive: true });
  await fs.writeFile(path.join(TMP_DIR, 'dist', 'index.html'), '<!doctype html><title>stub</title>\n', 'utf-8');
  const tsxCli = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const child: ChildProcess = spawn(process.execPath, [tsxCli, path.join(REPO_ROOT, 'server.ts')], {
    cwd: TMP_DIR,
    env: { ...process.env, NODE_ENV: 'production', PORT: String(BOOT_PORT), SERVER_AUTH_TOKEN: BOOT_TOKEN },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let childStderr = '';
  child.stderr?.on('data', (d: Buffer) => {
    childStderr += d.toString();
    if (childStderr.length > 20000) childStderr = childStderr.slice(-20000);
  });
  const childDone = { done: false };
  child.on('exit', () => {
    childDone.done = true;
  });
  const base = `http://127.0.0.1:${String(BOOT_PORT)}`;
  // SEC-H1 (Phase 2): /api requires a pairing id now — the Bearer
  // token alone no longer passes the gate.
  const auth = { Authorization: `Bearer ${BOOT_TOKEN}`, 'x-nexus-pairing': 'ffffffffffffffffffffffffffffffff', 'Content-Type': 'application/json' };
  try {
    const deadline = Date.now() + 120_000;
    for (;;) {
      if (childDone.done) throw new Error(`server exited during boot. stderr tail:\n${childStderr.slice(-3000)}`);
      try {
        const r = await fetch(`${base}/api/health`);
        if (r.ok) break;
      } catch { /* not up yet */ }
      if (Date.now() > deadline) throw new Error(`server did not answer /api/health within 120 s. stderr tail:\n${childStderr.slice(-3000)}`);
      await sleep(500);
    }
    const big = await fetch(`${base}/api/memory`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ content: 'z'.repeat(USER_MEMORY_MAX_BYTES + 1024) }),
    });
    assert.strictEqual(big.status, 413, `oversized POST /api/memory returned ${String(big.status)}, expected 413`);
    const small = await fetch(`${base}/api/memory`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ append: 'r4-live-fact' }),
    });
    assert.strictEqual(small.status, 200, `small POST /api/memory returned ${String(small.status)}, expected 200`);
    const got = await fetch(`${base}/api/memory`, { headers: { Authorization: `Bearer ${BOOT_TOKEN}`, 'x-nexus-pairing': 'ffffffffffffffffffffffffffffffff' } });
    assert.strictEqual(got.status, 200, `GET /api/memory returned ${String(got.status)}`);
    const body = (await got.json()) as { memory?: string };
    assert.ok(typeof body.memory === 'string' && body.memory.includes('r4-live-fact'), 'the small append must be stored');
    assert.ok(Buffer.byteLength(body.memory, 'utf-8') <= USER_MEMORY_MAX_BYTES, 'served memory must stay within the budget');
  } finally {
    child.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 5000);
      child.on('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
});

// ---------------------------------------------------------------------------
// F-03 — registerLiveTabs count cap
// ---------------------------------------------------------------------------
const { registerLiveTabs, liveKeepAliveCount, stopAllLiveKeepAlive, LIVE_KEEP_ALIVE_MAX_ENTRIES } = await import('../liveKeepAlive.ts');

await check('F-03 registering 50 live-tab ids starts at most 10 frame touches', () => {
  try {
    let touches = 0;
    const touchedIds = new Set<string>();
    const touch = (id: string): (() => void) => {
      touches++;
      touchedIds.add(id);
      return () => {};
    };
    const ids = Array.from({ length: 50 }, (_v, i) => `session-${String(i)}`);
    const count = registerLiveTabs(ids, { touch });
    assert.strictEqual(count, LIVE_KEEP_ALIVE_MAX_ENTRIES, `live keep-alive count is ${String(count)}, expected cap ${String(LIVE_KEEP_ALIVE_MAX_ENTRIES)}`);
    assert.strictEqual(touches, LIVE_KEEP_ALIVE_MAX_ENTRIES, `touch was called ${String(touches)} times, expected ${String(LIVE_KEEP_ALIVE_MAX_ENTRIES)}`);
    assert.ok(touchedIds.has('session-0') && touchedIds.has('session-9'), 'the first 10 ids must have been touched');
    assert.ok(!touchedIds.has('session-10'), 'the 11th id must not have been touched');
    assert.strictEqual(liveKeepAliveCount(), LIVE_KEEP_ALIVE_MAX_ENTRIES, 'liveKeepAliveCount must stay at the cap');
    // Re-reporting the same ids must not start new touches.
    registerLiveTabs(ids.slice(0, 10), { touch });
    assert.strictEqual(touches, LIVE_KEEP_ALIVE_MAX_ENTRIES, 're-reporting kept ids must not start new touches');
  } finally {
    stopAllLiveKeepAlive();
  }
});

// ---------------------------------------------------------------------------
// F-04 — turn-abort poll self-clears on abort
// ---------------------------------------------------------------------------
const { makeTurnAbortSignal, cancelTurn, clearTurnCancellation } = await import('../apiOrchestrator.ts');

function activeTimeoutCount(): number {
  return (process as unknown as { _getActiveHandles: () => Array<{ constructor: { name: string } }> })
    ._getActiveHandles()
    .filter((h) => h.constructor.name === 'Timeout').length;
}

await check('F-04 a timed-out abort signal leaves no live timers behind without dispose', async () => {
  await sleep(300);
  const before = activeTimeoutCount();
  const { signal } = makeTurnAbortSignal('r4-f04-timeout', 60);
  assert.strictEqual(signal.aborted, false, 'signal must start un-aborted');
  await waitFor(() => signal.aborted, 5000, 'timeout to abort the signal');
  await waitFor(() => activeTimeoutCount() <= before, 5000, 'timers to drain after the timeout abort');
  assert.ok(activeTimeoutCount() <= before, `leaked timers after timeout abort: ${String(activeTimeoutCount())} vs baseline ${String(before)}`);
});

await check('F-04 a cancelled turn aborts the signal and leaves no live timers behind without dispose', async () => {
  await sleep(300);
  const before = activeTimeoutCount();
  const { signal } = makeTurnAbortSignal('r4-f04-cancel', 120_000);
  cancelTurn('r4-f04-cancel');
  try {
    await waitFor(() => signal.aborted, 5000, 'cancel poll to abort the signal');
    await waitFor(() => activeTimeoutCount() <= before, 5000, 'timers to drain after the cancel abort');
    assert.ok(activeTimeoutCount() <= before, `leaked timers after cancel abort: ${String(activeTimeoutCount())} vs baseline ${String(before)}`);
  } finally {
    clearTurnCancellation('r4-f04-cancel');
  }
});

// ---------------------------------------------------------------------------
// F-05 — per-pairing daemon share
// ---------------------------------------------------------------------------
// R4 MERGE: run_command is owner-only since model-gates (S01 F2), so a
// pairing id that never registered is refused by the owner gate before
// the daemon cap is even consulted. Both test pairings register as
// owners here (A first-claims, B is adopted — the owner's own second
// browser), so the check exercises the per-pairing cap, not the gate.
const { setPairingRegistryFileForTests, registerPairing, adoptOwnerPairing } = await import('../pairingRegistry.ts');
setPairingRegistryFileForTests(path.join(TMP_DIR, 'data', 'pairings.json'));
registerPairing('r4-pair-a');
registerPairing('r4-pair-b');
adoptOwnerPairing('r4-pair-b');

const {
  executeServerTool,
  listBackgroundTasks,
  manageBackgroundTask,
  runningBackgroundTaskCount,
  pruneFinishedBackgroundTasks,
  BACKGROUND_TASK_MAX_RUNNING,
  BACKGROUND_TASK_MAX_RUNNING_PER_PAIRING,
  BACKGROUND_TASK_TTL_MS,
} = await import('../geminiService.ts');

async function killAllDaemonsFor(ownerKey: string): Promise<void> {
  for (const t of listBackgroundTasks(ownerKey)) {
    if (t.status === 'running') manageBackgroundTask('kill', t.id, undefined, ownerKey);
  }
  await waitFor(() => runningBackgroundTaskCount(ownerKey) === 0, 15000, `daemons of ${ownerKey} to die`);
  pruneFinishedBackgroundTasks(Date.now() + BACKGROUND_TASK_TTL_MS + 1000);
}

await check('F-05 one pairing is capped at 4 daemons while another pairing can still spawn', async () => {
  const pairA = 'r4-pair-a';
  const pairB = 'r4-pair-b';
  try {
    const acceptedA: string[] = [];
    let refusedA: Record<string, unknown> | null = null;
    for (let i = 0; i < BACKGROUND_TASK_MAX_RUNNING_PER_PAIRING + 1; i++) {
      const res = (await executeServerTool(
        'run_command',
        { CommandLine: 'sleep 120', IsDaemon: true },
        undefined,
        { pairingId: pairA },
      )) as Record<string, unknown>;
      if (res.status === 'running_in_background') acceptedA.push(String(res.taskId));
      else refusedA = res;
    }
    assert.strictEqual(
      acceptedA.length,
      BACKGROUND_TASK_MAX_RUNNING_PER_PAIRING,
      `pairing A spawned ${String(acceptedA.length)} daemons, expected cap ${String(BACKGROUND_TASK_MAX_RUNNING_PER_PAIRING)}`,
    );
    assert.ok(
      refusedA && typeof refusedA.error === 'string' && refusedA.error.includes('per browser'),
      `pairing A's 5th spawn must be refused naming the per-browser limit, got ${JSON.stringify(refusedA)}`,
    );
    assert.ok(
      runningBackgroundTaskCount() < BACKGROUND_TASK_MAX_RUNNING,
      `global cap must not be the binding limit here (running=${String(runningBackgroundTaskCount())}, global=${String(BACKGROUND_TASK_MAX_RUNNING)})`,
    );
    // Pairing B is not starved by A's full share.
    const resB = (await executeServerTool(
      'run_command',
      { CommandLine: 'sleep 120', IsDaemon: true },
      undefined,
      { pairingId: pairB },
    )) as Record<string, unknown>;
    assert.strictEqual(resB.status, 'running_in_background', `pairing B must still spawn, got ${JSON.stringify(resB)}`);
    assert.strictEqual(runningBackgroundTaskCount(pairB), 1, 'pairing B must hold exactly 1 running daemon');
  } finally {
    await killAllDaemonsFor(pairA);
    await killAllDaemonsFor(pairB);
  }
});

// ---------------------------------------------------------------------------
// F-06 — deploy-service record cap
// ---------------------------------------------------------------------------
const {
  storeDeployServiceRecord,
  capDeployServiceRecords,
  DEPLOY_SERVICES_MAX_RECORDS,
  setDeployServicesCloudHandleForTests,
} = await import('../deployService.ts');

await check('F-06 capDeployServiceRecords keeps the 200 newest records', () => {
  const records: Record<string, { serviceId: string; repo: string; branch: string; createdAtMs: number; updatedAtMs: number; schemaVersion: 1 }> = {};
  for (let i = 0; i < 500; i++) {
    records[`k-${String(i)}`] = { serviceId: `svc-${String(i)}`, repo: `acme/r-${String(i)}`, branch: 'main', createdAtMs: i, updatedAtMs: i, schemaVersion: 1 };
  }
  const capped = capDeployServiceRecords(records);
  assert.strictEqual(Object.keys(capped).length, DEPLOY_SERVICES_MAX_RECORDS, `capped records: ${String(Object.keys(capped).length)}`);
  assert.ok('k-499' in capped, 'newest record must survive');
  assert.ok(!('k-0' in capped), 'oldest record must be evicted');
});

await check('F-06 storing 250 deploy-service records keeps at most 200 on disk, newest survive', async () => {
  setDeployServicesCloudHandleForTests(null);
  for (let i = 0; i < 250; i++) {
    await storeDeployServiceRecord({
      serviceId: `svc-${String(i)}`,
      repo: `acme/repo-${String(i)}`,
      branch: 'main',
      pairingId: null,
      createdAtMs: i,
      updatedAtMs: i,
      schemaVersion: 1,
    });
  }
  const raw = await fs.readFile(path.join(TMP_DIR, 'data', 'deploy-services.json'), 'utf-8');
  const stored = JSON.parse(raw) as Record<string, unknown>;
  assert.ok(Object.keys(stored).length <= DEPLOY_SERVICES_MAX_RECORDS, `file holds ${String(Object.keys(stored).length)} records > ${String(DEPLOY_SERVICES_MAX_RECORDS)}`);
  assert.ok(JSON.stringify(stored).includes('acme/repo-249'), 'newest record must be on disk');
  assert.ok(!JSON.stringify(stored).includes('acme/repo-0'), 'oldest record must have been evicted');
});

// ---------------------------------------------------------------------------
// F-07 — streaming ZIP entry-count + addBuffer caps
// ---------------------------------------------------------------------------
const { StreamingZipWriter, ZIP_ENTRY_MAX_BYTES, ZIP_MAX_ENTRIES, ZIP_MAX_SKIPPED_LISTED } = await import('../streamZip.ts');

function discardingWritable(): Writable {
  return new Writable({
    highWaterMark: 1024 * 1024,
    write(_chunk, _encoding, cb) {
      cb();
    },
  });
}

await check('F-07 addBuffer rejects a payload over the 5 MB per-entry cap', async () => {
  const zip = new StreamingZipWriter(discardingWritable());
  await assert.rejects(
    zip.addBuffer('huge.bin', Buffer.alloc(ZIP_ENTRY_MAX_BYTES + 1, 'x')),
    /over the .*?-byte per-entry cap/,
    'addBuffer must reject an over-cap payload instead of buffering it',
  );
  await zip.finish();
});

await check('F-07 a 20,000-entry archive refuses further entries and reports them as skipped-too-many', async () => {
  const zip = new StreamingZipWriter(discardingWritable());
  for (let i = 0; i < ZIP_MAX_ENTRIES; i++) {
    await zip.addBuffer(`f-${String(i)}.txt`, Buffer.from('x', 'utf-8'));
  }
  assert.strictEqual(zip.entryCount, ZIP_MAX_ENTRIES, `entryCount is ${String(zip.entryCount)}, expected ${String(ZIP_MAX_ENTRIES)}`);
  await assert.rejects(
    zip.addBuffer('one-more.txt', Buffer.from('x', 'utf-8')),
    /entry cap/,
    'addBuffer past the cap must throw',
  );
  assert.strictEqual(
    await zip.addFile('one-more.txt', path.join(TMP_DIR, 'does-not-exist.txt')),
    'skipped-too-many',
    'addFile past the cap must report skipped-too-many',
  );
  await zip.finish();
});

await check('F-07 the skipped list truncates at 1,000 paths with a note', () => {
  const skipped = Array.from({ length: 1500 }, (_v, i) => `path/${String(i)}.bin`);
  const text = StreamingZipWriter.skippedListText('Skipped files:', skipped);
  assert.ok(text.includes('path/999.bin'), 'the 1000th path must be listed');
  assert.ok(!text.includes('path/1000.bin'), 'the 1001st path must not be listed');
  assert.ok(text.includes('500 more skipped files'), 'the truncation note must name the omitted count');
  assert.ok(text.includes(String(ZIP_MAX_SKIPPED_LISTED)), 'the truncation note must name the cap');
});

// ---------------------------------------------------------------------------
// F-09 — 50-job cap: in-flight jobs/guards survive, evictable ones go
// ---------------------------------------------------------------------------
// R2-P1-S10-L1 intentionally changed the cap this check originally
// pinned: the old hard cap evicted the oldest job whatever its stage,
// so a long deploy's record and guard vanished mid-flight and a
// re-click double-deployed. The cap now evicts only evictable jobs
// (terminal, or `triggered` past its guard hold); when every job is
// in-flight the map grows past 50. This check pins BOTH halves.
const { startDeploy, deployJobsCountForTests, deployInFlightGuardForTests, getDeployJob } = await import('../deployService.ts');

await check('F-09 past 50 in-flight jobs and guards survive; terminal jobs are evicted oldest-first, newest guard survives', async () => {
  // Seed a built project so each deploy's async body suspends at its
  // first await (fs.stat) instead of failing synchronously with no
  // session — the jobs must stay 'building' (in-flight) while the cap
  // loop runs.
  await fs.mkdir(path.join(TMP_DIR, 'projects', 'r4-deploy-proj'), { recursive: true });
  await fs.writeFile(path.join(TMP_DIR, 'projects', 'r4-deploy-proj', 'index.html'), '<html>r4</html>', 'utf-8');
  // Synchronous loop, no awaits: the deploy IIFEs cannot run past
  // their first await (and cannot clean any guard in a finally) while
  // the cap loop runs. Capture the guard values synchronously, then
  // resolve the job ids afterwards for the comparison.
  const pending: Array<Promise<{ id: string }>> = [];
  for (let i = 0; i < 51; i++) {
    pending.push(startDeploy({ sessionId: 'r4-deploy-proj', repo: `acme/proj-${String(i)}`, branch: 'main', pairingId: null }));
  }
  // S10-L1: 51 in-flight jobs, none evictable — the map holds all 51
  // and the OLDEST job's guard is still held (the old hard cap left
  // 50 jobs and dropped exactly that guard).
  assert.strictEqual(deployJobsCountForTests(), 51, `jobs map holds ${String(deployJobsCountForTests())} jobs, expected all 51 in-flight jobs kept`);
  const oldestGuard = deployInFlightGuardForTests('legacy__acme/proj-0__main');
  assert.ok(oldestGuard !== undefined, 'the oldest in-flight job’s guard must survive past the cap');
  const newestGuard = deployInFlightGuardForTests('legacy__acme/proj-50__main');
  assert.ok(newestGuard !== undefined, 'the newest job’s guard must still exist');
  const jobs = await Promise.all(pending);
  assert.strictEqual(oldestGuard, jobs[0].id, 'the oldest guard must still point at the oldest in-flight job');
  const newest = jobs.at(-1);
  assert.ok(newest, 'newest job missing');
  assert.strictEqual(newestGuard, newest.id, 'the newest job’s guard must point at it');
  // Let the background deploy attempts settle (they fail fast with no
  // GitHub token, landing in a terminal stage) — now every job is
  // evictable, so the next deploy's cap pass must evict oldest-first
  // back down to 50.
  await waitFor(
    () => jobs.every((j) => {
      const stage = getDeployJob(j.id)?.stage;
      return stage === 'live' || stage === 'setup-needed' || stage === 'error';
    }),
    15000,
    'all 51 deploy jobs to reach a terminal stage',
  );
  const pendingNew = startDeploy({ sessionId: 'r4-deploy-proj', repo: 'acme/proj-51', branch: 'main', pairingId: null });
  // Synchronous capture again: the new job is in-flight, the cap loop
  // has already run inside startDeploy.
  assert.strictEqual(deployJobsCountForTests(), 50, `jobs map holds ${String(deployJobsCountForTests())} jobs after evicting terminal jobs, expected 50`);
  assert.strictEqual(getDeployJob(jobs[0].id), undefined, 'the oldest terminal job must have been evicted');
  assert.strictEqual(getDeployJob(jobs[1].id), undefined, 'the second-oldest terminal job must have been evicted (52 jobs back down to 50)');
  assert.ok(getDeployJob(jobs[2].id), 'eviction stops at 50 — the third-oldest job must still be tracked');
  assert.strictEqual(
    deployInFlightGuardForTests('legacy__acme/proj-0__main'),
    undefined,
    'the evicted oldest job must leave no stale in-flight guard entry',
  );
  const newGuard = deployInFlightGuardForTests('legacy__acme/proj-51__main');
  assert.ok(newGuard !== undefined, 'the newest job’s guard must survive the eviction pass');
  const newJob = await pendingNew;
  assert.strictEqual(newGuard, newJob.id, 'the newest job’s guard must point at it');
  // Let the last background deploy attempt settle; a later check must
  // not see its side effects.
  await sleep(2000);
});

// ---------------------------------------------------------------------------
// F-10 — key stats pruned for deleted keys
// ---------------------------------------------------------------------------
const { getKeyPoolStatus, rehydrateKeyStats, keyStatsCountForTests } = await import('../apiOrchestrator.ts');

await check('F-10 rehydrateKeyStats drops stats for a deleted key', async () => {
  const gone: Parameters<typeof getKeyPoolStatus>[0][number] = {
    id: 'r4-gone-key',
    provider: 'gemini',
    name: 'gone',
    apiKey: 'r4-gone-key-value',
    model: 'gemini-3.8-flash',
    isActive: true,
    rpmLimit: 20,
  };
  getKeyPoolStatus([gone]);
  assert.strictEqual(keyStatsCountForTests(), 1, `key stats map should hold 1 entry, got ${String(keyStatsCountForTests())}`);
  await rehydrateKeyStats([]);
  assert.strictEqual(keyStatsCountForTests(), 0, `key stats map should be empty after rehydrate with no keys, got ${String(keyStatsCountForTests())}`);
});

// ---------------------------------------------------------------------------
// F-11 — serialised saves (nexus store + lessons)
// ---------------------------------------------------------------------------
const { loadStore, saveStore, flushStoreSave } = await import('../nexusStore.ts');
const { recordLesson, readLessons } = await import('../lessons.ts');

await check('F-11 50 concurrent saveStore() calls keep the last mutation', async () => {
  const store = await loadStore();
  store.goals = [];
  for (let i = 0; i < 50; i++) {
    store.goals.push({
      title: `r4-goal-${String(i)}`,
      progress: i,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    void saveStore();
  }
  await flushStoreSave();
  const raw = await fs.readFile(path.join(TMP_DIR, 'data', 'nexus-store.json'), 'utf-8');
  const parsed = JSON.parse(raw) as { goals?: Array<{ title?: string }> };
  assert.strictEqual(parsed.goals?.length, 50, `store file holds ${String(parsed.goals?.length ?? 0)} goals, expected 50`);
  assert.ok(parsed.goals.some((g) => g.title === 'r4-goal-49'), 'the last mutation must be in the file');
  const leftovers = (await fs.readdir(path.join(TMP_DIR, 'data'))).filter((f) => f.startsWith('nexus-store.json.tmp-'));
  assert.deepStrictEqual(leftovers, [], `leftover tmp files: ${leftovers.join(', ')}`);
});

await check('F-11 50 concurrent recordLesson() calls keep every lesson', async () => {
  await Promise.all(
    Array.from({ length: 50 }, (_v, i) => recordLesson(`r4-lesson-error-${String(i)}`, `r4-lesson-fix-${String(i)}`)),
  );
  const text = await readLessons();
  for (let i = 0; i < 50; i++) {
    assert.ok(text.includes(`r4-lesson-error-${String(i)}`), `lesson ${String(i)} was lost to a concurrent save`);
  }
});

// ---------------------------------------------------------------------------
if (failures.length > 0) {
  console.error(`test-r4-memory: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`  FAIL: ${f}`);
  console.error(`  (temp cwd left at ${TMP_DIR} for inspection)`);
  process.exit(1);
}
console.log(`test-r4-memory: all ${String(checks)} checks passed`);
