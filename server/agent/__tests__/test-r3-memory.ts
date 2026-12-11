// Round-3 MEMORY slice (2026-12-02): server memory bounds, round 3.
//
// Run: npx tsx server/agent/__tests__/test-r3-memory.ts
// Exit 0 on pass, non-zero on failure.
//
// No live services, no model calls: daemon tasks are real child
// processes, the usage / chat / voice / store modules run against a
// temp cwd (data/ under it), and /api/skills is exercised against a
// real booted server child (tsx, temp cwd).
// Every check is a NEGATIVE CONTROL — it FAILS on the old behaviour
// and passes only with the fix.
//
//   H2  spawning daemons past the running cap is refused (no new child
//       process appears) and a daemon that never finishes is killed by
//       the runtime TTL; the OS child count stays at the cap. R4 F-05:
//       the per-pairing share (4) binds before the global cap (8), and
//       a second pairing still fills the remaining global slots.
//   H3  200 concurrent recordTurnUsage calls lose no rows on disk and
//       emit no ENOENT.
//   M1  the streaming ZIP writer round-trips through AdmZip (CRC-checked)
//       and skips >5 MB files; streamBackup streams the same shape.
//   M2  1,000 distinct fake router model ids keep the first 100 visible
//       and collapse the rest into one 'unknown' bucket (R4 S04 M-2
//       supersedes the R3 all-in-one-bucket expectation), and 600 known
//       ids stay within the 500-entry cap.
//   M3  500 voice turns of 100 KB each keep at most 200 x 8 KB per side
//       and the newest turn survives; a never-completing turn's pending
//       text stops at 16 KB.
//   M4  200 sessions x 5 turns x 30 steps retain at most 10 steps on
//       the newest turn per session (older turns keep aggregates only)
//       and every aggregate stays exact.
//   L1  100 consecutive /api/skills polls return byte-identical bodies
//       and grow the server tree RSS by < 15 MB (old behaviour: +27 MB
//       after 30 polls). The same boot also proves the streamed
//       /api/backup and /api/projects/:id/download endpoints.
//   L2  a SIGTERM-ignoring daemon killed via manage_task is reaped by
//       SIGKILL, keeps 'killed' status, and its record is prunable
//       after the TTL with no further insert.
//   L3  60 image turns leave no orphan image files (every file on disk
//       is referenced by the chat) and the directory stays in budget.
//   L4  claiming 120 sessions with a 50-record test cap keeps the
//       registry at 50 records, oldest evicted, newest present.
//   L5  pruneKeyStates drops a 31-day-idle key state and keeps a fresh
//       one; loadSecrets is wired to run the prune.
//   L6  updateChatSummary keeps a capped chat file within 512 KB.
//   L7  100 ClawHip events with 1 MB metadata retain at most ~2 MB.
//   L8  marking 1,000 parallel-build sessions keeps the set at 500.
//   L9  250 reminders / 600 goals / 150 watches via the real tool path
//       stay within 200 / 500 / 100.
//   M5-compat  no variable-specifier dynamic import of a local module
//       survives in server/agent/* (the precompile branch's flip
//       depends on it — this branch must not reintroduce one).

import assert from 'node:assert';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import AdmZip from 'adm-zip';

process.env.SERVER_AUTH_TOKEN = 'r3-memory-test-server-token-0123456789abcdef';
process.env.GEMINI_API_KEY = 'test-gemini-key';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';

const TMP_DIR = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r3-memory-'));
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

async function waitFor(
  cond: () => boolean,
  timeoutMs = 8000,
  label = 'condition',
): Promise<void> {
  const started = Date.now();
  while (!cond()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Kill every running daemon and wait until none is left (cleanup
 * between daemon sections — a leftover `sleep 120` would hold a
 * running slot for the next section's cap test). */
async function killAllDaemons(
  manageBackgroundTask: (action: 'list' | 'status' | 'kill' | 'send_input', taskId?: string, input?: string, ownerKey?: string) => unknown,
  listBackgroundTasks: (ownerKey?: string) => Array<{ id: string; status: string }>,
  runningBackgroundTaskCount: (ownerKey?: string) => number,
  pruneFinishedBackgroundTasks: (now?: number) => number,
  ttlMs: number,
  ownerKey?: string,
): Promise<void> {
  const owner = ownerKey ?? 'legacy';
  for (const t of listBackgroundTasks(owner)) {
    if (t.status === 'running') manageBackgroundTask('kill', t.id, undefined, owner);
  }
  await waitFor(() => runningBackgroundTaskCount(owner) === 0, 15000, 'daemons to die');
  pruneFinishedBackgroundTasks(Date.now() + ttlMs + 1000);
}

// ---------------------------------------------------------------------------
// H2 + L2 — running-daemon cap, runtime TTL, kill path
// ---------------------------------------------------------------------------
// R4 MERGE: run_command is owner-only since model-gates (S01 F2), so a
// pairing id that never registered is refused by the owner gate before
// the daemon cap is even consulted. 'r3-pair-b' registers FIRST here,
// so it claims owner (first-pair-wins) and its spawns exercise the
// per-pairing share instead of the gate. The legacy spawns (no
// pairingId) pass via the legacy owner key.
const { setPairingRegistryFileForTests, registerPairing } = await import('../pairingRegistry.ts');
setPairingRegistryFileForTests(path.join(TMP_DIR, 'data', 'pairings.json'));
registerPairing('r3-pair-b');

const {
  executeServerTool,
  listBackgroundTasks,
  manageBackgroundTask,
  pruneFinishedBackgroundTasks,
  runningBackgroundTaskCount,
  setBackgroundTaskTimeoutsForTests,
  BACKGROUND_TASK_MAX_RUNNING,
  BACKGROUND_TASK_MAX_RUNNING_PER_PAIRING,
  BACKGROUND_TASK_MAX_TASKS,
  BACKGROUND_TASK_TTL_MS,
} = await import('../geminiService.ts');

async function spawnDaemon(cmd: string, pairingId?: string): Promise<Record<string, unknown>> {
  return (await executeServerTool('run_command', { CommandLine: cmd, IsDaemon: true }, undefined, pairingId ? { pairingId } : undefined)) as Record<string, unknown>;
}

await check('H2 spawning past the running cap is refused and spawns no child (R4 F-05: per-pairing share)', async () => {
  try {
    // R4 F-05: one pairing holds at most BACKGROUND_TASK_MAX_RUNNING_PER_PAIRING
    // slots — the legacy pairing is refused past 4 even though the global
    // cap (8) is not reached, and the refusal names the per-browser limit.
    const acceptedLegacy: string[] = [];
    const refusedLegacy: unknown[] = [];
    for (let i = 0; i < BACKGROUND_TASK_MAX_RUNNING_PER_PAIRING + 1; i++) {
      const res = await spawnDaemon('sleep 120');
      if (res.status === 'running_in_background') acceptedLegacy.push(String(res.taskId));
      else refusedLegacy.push(res);
    }
    assert.strictEqual(acceptedLegacy.length, BACKGROUND_TASK_MAX_RUNNING_PER_PAIRING, `expected ${String(BACKGROUND_TASK_MAX_RUNNING_PER_PAIRING)} accepted, got ${String(acceptedLegacy.length)}`);
    assert.strictEqual(refusedLegacy.length, 1, `expected 1 refusal, got ${String(refusedLegacy.length)}`);
    for (const r of refusedLegacy) {
      const errText = (r as { error?: unknown }).error;
      assert.ok(typeof errText === 'string' && errText.includes('Too many background tasks') && errText.includes('per browser'),
        `refusal must name the per-browser cap, got: ${JSON.stringify(r)}`);
    }
    // A second pairing is not starved: it fills the remaining global slots.
    const acceptedB: string[] = [];
    for (let i = 0; i < BACKGROUND_TASK_MAX_RUNNING_PER_PAIRING; i++) {
      const res = await spawnDaemon('sleep 120', 'r3-pair-b');
      if (res.status === 'running_in_background') acceptedB.push(String(res.taskId));
    }
    assert.strictEqual(acceptedB.length, BACKGROUND_TASK_MAX_RUNNING_PER_PAIRING, `pairing B should spawn ${String(BACKGROUND_TASK_MAX_RUNNING_PER_PAIRING)}, got ${String(acceptedB.length)}`);
    assert.strictEqual(runningBackgroundTaskCount(), BACKGROUND_TASK_MAX_RUNNING, 'running count exceeds the cap');
    assert.ok(listBackgroundTasks().length <= BACKGROUND_TASK_MAX_TASKS, 'task map exceeds the record cap');
    // OS-level proof: the test process must have exactly the cap's worth
    // of daemon children — no hidden extra processes. A `bash -c` daemon
    // execs its (single) command, so the child shows up as `sleep` (or
    // stays `bash` for a compound command) — count both.
    const kids = execFileSync('ps', ['--ppid', String(process.pid), '-o', 'comm='], { encoding: 'utf-8' })
      .split('\n').map((s) => s.trim()).filter((s) => s === 'bash' || s === 'sleep');
    assert.strictEqual(kids.length, BACKGROUND_TASK_MAX_RUNNING, `expected ${String(BACKGROUND_TASK_MAX_RUNNING)} daemon children, found ${String(kids.length)}`);
  } finally {
    // Always clean up — a failed assertion above must not leave 8
    // `sleep 120` daemons holding running slots for the next section.
    await killAllDaemons(manageBackgroundTask, listBackgroundTasks, runningBackgroundTaskCount, pruneFinishedBackgroundTasks, BACKGROUND_TASK_TTL_MS);
    await killAllDaemons(manageBackgroundTask, listBackgroundTasks, runningBackgroundTaskCount, pruneFinishedBackgroundTasks, BACKGROUND_TASK_TTL_MS, 'r3-pair-b');
  }
  assert.strictEqual(runningBackgroundTaskCount(), 0, 'daemons still running after cleanup kill');
});

await check('H2 a daemon that never finishes is killed by the runtime TTL', async () => {
  setBackgroundTaskTimeoutsForTests(1500, 500);
  try {
    const res = await spawnDaemon('sleep 120');
    assert.strictEqual(res.status, 'running_in_background');
    const taskId = String(res.taskId);
    await waitFor(
      () => {
        const t = listBackgroundTasks().find((x) => x.id === taskId);
        return !!t && t.status === 'killed';
      },
      10000,
      'runtime TTL to kill the daemon',
    );
    const task = listBackgroundTasks().find((x) => x.id === taskId);
    assert.ok(task && task.outputTail.includes('runtime limit'), 'killed daemon must note the runtime limit in its output');
    assert.strictEqual(runningBackgroundTaskCount(), 0, 'TTL-killed daemon still counts as running');
  } finally {
    setBackgroundTaskTimeoutsForTests(null, null);
    await killAllDaemons(manageBackgroundTask, listBackgroundTasks, runningBackgroundTaskCount, pruneFinishedBackgroundTasks, BACKGROUND_TASK_TTL_MS);
  }
});

await check('L2 SIGTERM-ignoring daemon is reaped, keeps killed status, prunes after TTL', async () => {
  setBackgroundTaskTimeoutsForTests(null, 500);
  try {
    const res = await spawnDaemon(`trap '' TERM; sleep 120`);
    assert.strictEqual(res.status, 'running_in_background');
    const taskId = String(res.taskId);
    const killed = manageBackgroundTask('kill', taskId) as { success?: boolean; status?: string };
    assert.strictEqual(killed.success, true);
    assert.strictEqual(killed.status, 'killed');
    // SIGKILL escalation (500 ms test grace) must reap the child even
    // though it ignores SIGTERM; the close handler must NOT overwrite
    // 'killed' with 'failed'.
    await waitFor(() => runningBackgroundTaskCount() === 0, 10000, 'SIGKILL escalation to reap the daemon');
    const task = listBackgroundTasks().find((x) => x.id === taskId);
    assert.ok(task, 'killed task record vanished before the TTL');
    assert.strictEqual(task.status, 'killed', `status is ${task.status}, expected killed`);
    // Prunable after the TTL with NO further insert (the old code only
    // pruned on the next daemon insert).
    const before = listBackgroundTasks().length;
    assert.ok(before >= 1);
    const removed = pruneFinishedBackgroundTasks(Date.now() + BACKGROUND_TASK_TTL_MS + 1000);
    assert.strictEqual(removed, before, `expected ${String(before)} pruned, got ${String(removed)}`);
    assert.strictEqual(listBackgroundTasks().length, 0);
  } finally {
    setBackgroundTaskTimeoutsForTests(null, null);
    await killAllDaemons(manageBackgroundTask, listBackgroundTasks, runningBackgroundTaskCount, pruneFinishedBackgroundTasks, BACKGROUND_TASK_TTL_MS);
  }
});

// ---------------------------------------------------------------------------
// H3 — concurrent usage saves lose no rows, emit no ENOENT
// ---------------------------------------------------------------------------
const {
  recordTurnUsage,
  flushPersistedUsage,
  newTurnUsage,
  addLlmStep,
  usageTotals,
  agentUsageSummary,
  byAgentPromptCompletion,
  lastTurnUsage,
  usageRetainedStepCountForTests,
  USAGE_MAX_RETAINED_STEPS,
} = await import('../usage.ts');

const USAGE_FILE = path.join(TMP_DIR, 'data', 'agent-usage.json');

await check('H3 200 concurrent usage saves lose no rows and emit no ENOENT', async () => {
  const seenErrors: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    seenErrors.push(args.map((a) => String(a)).join(' '));
  };
  try {
    const turn = newTurnUsage('h3-base');
    addLlmStep(turn, { kind: 'llm', model: 'flash-lite', tier: 1, promptTokens: 10, completionTokens: 5, estimated: false });
    const totals = usageTotals(turn);
    await Promise.all(
      Array.from({ length: 200 }, (_v, i) => {
        recordTurnUsage(`h3-session-${String(i)}`, totals, Date.now() + i);
        return Promise.resolve();
      }),
    );
    await flushPersistedUsage();
  } finally {
    console.error = origError;
  }
  assert.ok(!seenErrors.some((m) => m.includes('ENOENT')), `ENOENT logged during concurrent saves: ${seenErrors.filter((m) => m.includes('ENOENT')).join(' | ')}`);
  assert.ok(!seenErrors.some((m) => m.includes('Failed to persist turn usage')), `persist failures logged: ${seenErrors.join(' | ')}`);
  const raw = await fs.readFile(USAGE_FILE, 'utf-8');
  const rows = JSON.parse(raw) as Array<{ sessionId: string }>;
  assert.strictEqual(rows.length, 200, `expected 200 persisted rows, got ${String(rows.length)}`);
  const ids = new Set(rows.map((r) => r.sessionId));
  assert.strictEqual(ids.size, 200, `expected 200 distinct sessions on disk, got ${String(ids.size)}`);
  for (let i = 0; i < 200; i++) assert.ok(ids.has(`h3-session-${String(i)}`), `h3-session-${String(i)} missing from disk`);
});

// ---------------------------------------------------------------------------
// M1 — streaming ZIP writer + streamed backup
// ---------------------------------------------------------------------------
const { StreamingZipWriter, zipCrc32, ZIP_ENTRY_MAX_BYTES } = await import('../streamZip.ts');
const { streamBackup } = await import('../memory.ts');

async function collectZipToBuffer(write: (zip: InstanceType<typeof StreamingZipWriter>) => Promise<void>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _encoding: BufferEncoding, cb: (err?: Error) => void) {
      chunks.push(Buffer.from(chunk));
      cb();
    },
  });
  const zip = new StreamingZipWriter(sink);
  await write(zip);
  await zip.finish();
  return Buffer.concat(chunks);
}

await check('M1 streaming ZIP round-trips through AdmZip with valid CRCs', async () => {
  const big = Buffer.alloc(100 * 1024, 'a');
  const buf = await collectZipToBuffer(async (zip) => {
    await zip.addBuffer('hello.txt', Buffer.from('hello world', 'utf-8'));
    await zip.addBuffer('empty.txt', Buffer.from('', 'utf-8'));
    await zip.addBuffer('ünicode/файл.txt', Buffer.from('unicode name', 'utf-8'));
    await zip.addBuffer('big.bin', big);
  });
  const readBack = new AdmZip(buf);
  const entries = readBack.getEntries();
  assert.strictEqual(entries.length, 4, `expected 4 entries, got ${String(entries.length)}`);
  for (const e of entries) {
    const data = e.getData();
    assert.strictEqual(zipCrc32(data), e.header.crc, `CRC mismatch on ${e.entryName}`);
  }
  assert.strictEqual(readBack.readAsText('hello.txt'), 'hello world');
  assert.strictEqual(readBack.readAsText('empty.txt'), '');
  assert.strictEqual(readBack.readAsText('big.bin').length, big.length);
});

await check('M1 files over the per-file cap are skipped, not read', async () => {
  const bigPath = path.join(TMP_DIR, 'm1-big.bin');
  await fs.writeFile(bigPath, Buffer.alloc(ZIP_ENTRY_MAX_BYTES + 1024, 'b'));
  const smallPath = path.join(TMP_DIR, 'm1-small.txt');
  await fs.writeFile(smallPath, 'small', 'utf-8');
  const buf = await collectZipToBuffer(async (zip) => {
    assert.strictEqual(await zip.addFile('big.bin', bigPath), 'skipped-too-large');
    assert.strictEqual(await zip.addFile('small.txt', smallPath), 'added');
    assert.strictEqual(await zip.addFile('missing.txt', path.join(TMP_DIR, 'nope.txt')), 'skipped-missing');
  });
  const readBack = new AdmZip(buf);
  assert.deepStrictEqual(readBack.getEntries().map((e) => e.entryName), ['small.txt']);
});

await check('M1 streamBackup contains chats + projects, skips big files, no key material', async () => {
  await fs.mkdir(path.join(TMP_DIR, 'data', 'chats'), { recursive: true });
  await fs.writeFile(path.join(TMP_DIR, 'data', 'chats', 'm1-chat.json'), JSON.stringify({ id: 'm1-chat', messages: [] }), 'utf-8');
  await fs.mkdir(path.join(TMP_DIR, 'projects', 'm1-proj', 'assets'), { recursive: true });
  await fs.writeFile(path.join(TMP_DIR, 'projects', 'm1-proj', 'index.html'), '<html>hi</html>', 'utf-8');
  await fs.writeFile(path.join(TMP_DIR, 'projects', 'm1-proj', 'assets', 'a.css'), 'body{}', 'utf-8');
  await fs.writeFile(path.join(TMP_DIR, 'projects', 'm1-proj', 'big.bin'), Buffer.alloc(ZIP_ENTRY_MAX_BYTES + 1, 'c'));
  await fs.writeFile(path.join(TMP_DIR, 'data', '.secrets.json'), JSON.stringify([{ id: 'k1', apiKey: 'secret-value' }]), 'utf-8');
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _encoding: BufferEncoding, cb: (err?: Error) => void) {
      chunks.push(Buffer.from(chunk));
      cb();
    },
  });
  await streamBackup(sink);
  const readBack = new AdmZip(Buffer.concat(chunks));
  const names = readBack.getEntries().map((e) => e.entryName);
  assert.ok(names.includes('memory.md'), `backup missing memory.md: ${names.join(', ')}`);
  assert.ok(names.includes('chats/m1-chat.json'), `backup missing chat: ${names.join(', ')}`);
  assert.ok(names.includes('projects/m1-proj/index.html'), `backup missing project: ${names.join(', ')}`);
  assert.ok(names.includes('projects/m1-proj/assets/a.css'), `backup missing nested file: ${names.join(', ')}`);
  assert.ok(!names.some((n) => n.includes('big.bin')), 'backup must NOT include the >5 MB file');
  assert.ok(names.includes('_skipped-large-files.txt'), 'backup must list skipped files');
  assert.ok(readBack.readAsText('_skipped-large-files.txt').includes('projects/m1-proj/big.bin'), 'skipped list must name the big file');
  assert.ok(!names.some((n) => n.includes('.secrets.json')), 'backup must NOT include key material');
  assert.ok(!readBack.readAsText('memory.md').includes('secret-value'), 'backup must not leak key values');
});

// ---------------------------------------------------------------------------
// M2 — router usage: unknown ids bucketed, maps capped
// ---------------------------------------------------------------------------
const {
  setRouterKnownModelsForTests,
  recordRouterUsageForTests,
  routerUsageModelCountForTests,
  routerUsageKeyCountForTests,
  routerUsageSnapshotForTests,
  ROUTER_USAGE_MAX_MODELS,
  ROUTER_USAGE_MAX_KEYS,
} = await import('../../router/index.ts');

await check('M2 600 known model ids stay within the 500-entry cap, newest survive', () => {
  const known = Array.from({ length: 600 }, (_v, i) => `model-${String(i)}`);
  setRouterKnownModelsForTests(known);
  try {
    for (const id of known) recordRouterUsageForTests(id, 10, 5);
    assert.ok(
      routerUsageModelCountForTests() <= ROUTER_USAGE_MAX_MODELS,
      `usage map has ${String(routerUsageModelCountForTests())} models > ${String(ROUTER_USAGE_MAX_MODELS)}`,
    );
    const snap = routerUsageSnapshotForTests();
    assert.ok(snap.models.includes('model-599'), 'newest model must survive the cap');
    assert.ok(!snap.models.includes('model-0'), 'oldest model must have been evicted');
  } finally {
    setRouterKnownModelsForTests(null);
  }
});

await check('M2 1,000 distinct fake model ids keep the first 100 visible, rest collapse into unknown (R4 S04 M-2)', () => {
  setRouterKnownModelsForTests(['model-a', 'model-b']);
  try {
    recordRouterUsageForTests('model-a', 10, 5);
    recordRouterUsageForTests('model-a', 10, 5);
    recordRouterUsageForTests('model-a', 10, 5);
    for (let i = 0; i < 1000; i++) recordRouterUsageForTests(`fake-model-${String(i)}`, 10, 5);
    const snap = routerUsageSnapshotForTests();
    // R4 M-2 supersedes the R3 expectation (all fakes in one bucket):
    // the first MODEL_USAGE_MAX_UNCATALOGUED distinct uncatalogued ids
    // keep their own keys so the owner can see which model burned
    // quota; only past that bound do ids collapse into 'unknown'.
    assert.strictEqual(snap.unknownRequests, 900, `expected 900 unknown requests, got ${String(snap.unknownRequests)}`);
    assert.ok(snap.models.includes('fake-model-0'), 'the first fake model id must keep its own key');
    assert.ok(snap.models.includes('fake-model-99'), 'the 100th fake model id must keep its own key');
    assert.ok(!snap.models.includes('fake-model-100'), 'the 101st fake model id must collapse into unknown');
    assert.ok(snap.models.includes('model-a'), 'a known model must keep its own key');
    assert.ok(routerUsageModelCountForTests() <= ROUTER_USAGE_MAX_MODELS, 'map exceeded the cap after unknown bucketing');
  } finally {
    setRouterKnownModelsForTests(null);
  }
});

await check('M2 per-key usage map stays within its cap', () => {
  for (let i = 0; i < ROUTER_USAGE_MAX_KEYS + 100; i++) {
    recordRouterUsageForTests('model-a', 10, 5, `prefix-${String(i).padStart(4, '0')}`);
  }
  assert.ok(
    routerUsageKeyCountForTests() <= ROUTER_USAGE_MAX_KEYS,
    `key map has ${String(routerUsageKeyCountForTests())} entries > ${String(ROUTER_USAGE_MAX_KEYS)}`,
  );
});

// ---------------------------------------------------------------------------
// M3 — voice transcript byte caps
// ---------------------------------------------------------------------------
const {
  VoiceLiveSession,
  VOICE_LIVE_MAX_TRANSCRIPT_TURNS,
  VOICE_LIVE_MAX_PENDING_CHARS,
  VOICE_LIVE_MAX_TRANSCRIPT_LINE_CHARS,
} = await import('../voiceLive.ts');

type VoiceSessionProbe = {
  onLiveMessage: (msg: unknown, settle: (r: unknown) => void) => void;
  pendingUser: string;
  pendingAssistant: string;
  userLines: string[];
  assistantLines: string[];
  flushTurn: () => void;
};

function newVoiceProbe(): VoiceSessionProbe {
  const fakeSocket = { readyState: 1, send: () => {}, on: () => {}, close: () => {} };
  const session = new VoiceLiveSession(fakeSocket as never, {}, 'default', 'legacy');
  const probe = session as unknown as VoiceSessionProbe & { ready: boolean };
  // Drive the session straight to live: onLiveMessage only completes
  // setup when a setupWaiter is pending (a real connect attempt), and
  // this probe has none — set the flag the setup branch would set.
  probe.ready = true;
  return probe;
}

await check('M3 a never-completing turn stops growing at 16 KB pending', () => {
  const s = newVoiceProbe();
  s.onLiveMessage({ serverContent: { inputTranscription: { text: 'u'.repeat(100_000) } } }, () => {});
  assert.ok(
    s.pendingUser.length <= VOICE_LIVE_MAX_PENDING_CHARS + 64,
    `pendingUser is ${String(s.pendingUser.length)} chars, cap is ${String(VOICE_LIVE_MAX_PENDING_CHARS)}`,
  );
  assert.ok(s.pendingUser.includes('truncated'), 'pending turn must be marked truncated');
  // More text in the same turn is dropped, not appended.
  s.onLiveMessage({ serverContent: { inputTranscription: { text: 'v'.repeat(50_000) } } }, () => {});
  assert.ok(s.pendingUser.length <= VOICE_LIVE_MAX_PENDING_CHARS + 64, 'pending grew after truncation');
  s.flushTurn();
  const line = s.userLines.at(-1) ?? '';
  assert.ok(
    line.length <= VOICE_LIVE_MAX_TRANSCRIPT_LINE_CHARS + 64,
    `stored line is ${String(line.length)} chars, cap is ${String(VOICE_LIVE_MAX_TRANSCRIPT_LINE_CHARS)}`,
  );
});

await check('M3 500 turns of 100 KB keep at most 200 x 8 KB per side, newest survives', () => {
  const s = newVoiceProbe();
  for (let i = 0; i < 500; i++) {
    s.onLiveMessage(
      {
        serverContent: {
          inputTranscription: { text: `u${String(i)}-` + 'x'.repeat(100_000) },
          outputTranscription: { text: `a${String(i)}-` + 'y'.repeat(100_000) },
          turnComplete: true,
        },
      },
      () => {},
    );
  }
  assert.ok(s.userLines.length <= VOICE_LIVE_MAX_TRANSCRIPT_TURNS, `userLines ${String(s.userLines.length)} > ${String(VOICE_LIVE_MAX_TRANSCRIPT_TURNS)}`);
  assert.ok(s.assistantLines.length <= VOICE_LIVE_MAX_TRANSCRIPT_TURNS, `assistantLines ${String(s.assistantLines.length)} > ${String(VOICE_LIVE_MAX_TRANSCRIPT_TURNS)}`);
  const userBytes = s.userLines.reduce((n, l) => n + l.length, 0);
  const asstBytes = s.assistantLines.reduce((n, l) => n + l.length, 0);
  const budget = VOICE_LIVE_MAX_TRANSCRIPT_TURNS * (VOICE_LIVE_MAX_TRANSCRIPT_LINE_CHARS + 64);
  assert.ok(userBytes <= budget, `user transcript retains ${String(userBytes)} bytes > ${String(budget)}`);
  assert.ok(asstBytes <= budget, `assistant transcript retains ${String(asstBytes)} bytes > ${String(budget)}`);
  assert.ok((s.userLines.at(-1) ?? '').startsWith('u499-'), 'newest user turn was trimmed away');
  assert.ok((s.assistantLines.at(-1) ?? '').startsWith('a499-'), 'newest assistant turn was trimmed away');
});

// ---------------------------------------------------------------------------
// M4 — usage step retention: aggregates exact, steps bounded
// ---------------------------------------------------------------------------
function makeTotals(steps: number, agent: 'coder' | 'planner' = 'coder'): ReturnType<typeof usageTotals> {
  const turn = newTurnUsage('m4');
  for (let i = 0; i < steps; i++) {
    addLlmStep(turn, { kind: 'llm', agent, model: 'm', tier: 2, promptTokens: 10, completionTokens: 5, estimated: false });
  }
  return usageTotals(turn);
}

await check('M4 a 30-step turn retains at most 10 steps with exact aggregates', () => {
  const totals = makeTotals(30);
  recordTurnUsage('m4-session', totals, Date.now());
  const stored = lastTurnUsage('m4-session');
  assert.ok(stored, 'turn not recorded');
  assert.ok(stored.totals.steps.length <= USAGE_MAX_RETAINED_STEPS, `retained ${String(stored.totals.steps.length)} steps > ${String(USAGE_MAX_RETAINED_STEPS)}`);
  assert.strictEqual(stored.totals.stepsDropped, 20, `stepsDropped is ${String(stored.totals.stepsDropped)}, expected 20`);
  assert.strictEqual(stored.totals.requests, 30, 'requests aggregate changed by the trim');
  assert.strictEqual(stored.totals.promptTokens, 300, 'promptTokens aggregate changed by the trim');
  assert.strictEqual(stored.totals.completionTokens, 150, 'completionTokens aggregate changed by the trim');
  const pc = byAgentPromptCompletion(stored.totals);
  assert.strictEqual(pc.coder.promptTokens, 300, 'per-agent prompt split lost to the trim');
  assert.strictEqual(pc.coder.completionTokens, 150, 'per-agent completion split lost to the trim');
  // The original totals object the caller holds keeps its full steps.
  assert.strictEqual(totals.steps.length, 30, 'recordTurnUsage mutated the caller’s totals');
});

await check('M4 200 sessions x 5 turns x 30 steps retain at most 4,000 steps total', async () => {
  for (let s = 0; s < 200; s++) {
    for (let t = 0; t < 5; t++) {
      recordTurnUsage(`m4-bulk-${String(s)}`, makeTotals(30), Date.now() + s * 10 + t);
    }
  }
  await flushPersistedUsage();
  // In memory: only the newest turn per session keeps steps (10 each);
  // on disk: at most 200 rows x 10 steps. Without the fix this would be
  // 200 x 5 x 30 = 30,000 in memory + 200 x 30 = 6,000 on disk.
  const retained = usageRetainedStepCountForTests();
  assert.ok(retained <= 4000, `retained ${String(retained)} steps > 4000`);
  // Aggregates stay exact across the whole bulk run.
  const summary = await agentUsageSummary();
  assert.strictEqual(summary.turnCount, 200, `summary has ${String(summary.turnCount)} turns, expected 200`);
  assert.strictEqual(summary.totalRequests, 200 * 30, `summary requests ${String(summary.totalRequests)} != ${String(200 * 30)}`);
  assert.strictEqual(summary.byAgent.coder.requests, 200 * 30, 'per-agent summary requests lost to the trim');
});

// ---------------------------------------------------------------------------
// L3 + L6 — chat images and the summary file budget
// ---------------------------------------------------------------------------
const { saveChatTurn, loadChat, chatFileStem, updateChatSummary, CHAT_MAX_FILE_BYTES, CHAT_IMAGES_MAX_FILES } = await import('../memory.ts');

const CHAT_IMAGES_DIR = path.join(TMP_DIR, 'data', 'chat-images');

await check('L3 trimmed messages leave no orphan image files', async () => {
  const sessionId = 'l3-session';
  const tinyImage = `data:image/png;base64,${Buffer.from('fake-png-bytes').toString('base64')}`;
  // 8 KB turns: the 512 KB file budget starts trimming after ~32 turns,
  // while the image count stays well under the 200-file directory cap —
  // so any missing image must be the trim-delete working, not the cap.
  for (let i = 0; i < 60; i++) {
    await saveChatTurn(sessionId, `user ${String(i)} ` + 'u'.repeat(8000), `assistant ${String(i)} ` + 'a'.repeat(8000), tinyImage);
  }
  const chat = await loadChat(sessionId);
  assert.ok(chat, 'chat not saved');
  const refs = new Set(chat.messages.map((m) => m.image).filter((x): x is string => typeof x === 'string'));
  const onDisk = await fs.readdir(CHAT_IMAGES_DIR);
  assert.ok(onDisk.length > 0, 'no image files on disk at all');
  assert.ok(onDisk.length <= CHAT_IMAGES_MAX_FILES, `image dir has ${String(onDisk.length)} files > ${String(CHAT_IMAGES_MAX_FILES)}`);
  for (const f of onDisk) {
    assert.ok(refs.has(`chat-images/${f}`), `orphan image on disk: ${f} (no message references it)`);
  }
  assert.ok(refs.size <= chat.messages.length, 'more image refs than messages');
});

await check('L3 300 image turns keep the image directory within budget', async () => {
  const sessionId = 'l3-bulk';
  const tinyImage = `data:image/png;base64,${Buffer.from('fake-png-bytes').toString('base64')}`;
  for (let i = 0; i < 300; i++) {
    await saveChatTurn(sessionId, `u${String(i)}`, `a${String(i)}`, tinyImage);
  }
  const onDisk = await fs.readdir(CHAT_IMAGES_DIR);
  assert.ok(onDisk.length <= CHAT_IMAGES_MAX_FILES, `image dir has ${String(onDisk.length)} files > ${String(CHAT_IMAGES_MAX_FILES)}`);
});

await check('L6 updateChatSummary keeps a capped chat file within 512 KB', async () => {
  const sessionId = 'l6-session';
  for (let i = 0; i < 40; i++) {
    await saveChatTurn(sessionId, `user ${String(i)} ` + 'u'.repeat(8000), `assistant ${String(i)} ` + 'a'.repeat(8000));
  }
  const before = await fs.stat(path.join(TMP_DIR, 'data', 'chats', `${chatFileStem(sessionId)}.json`));
  assert.ok(before.size <= CHAT_MAX_FILE_BYTES, `chat file already over budget before summary: ${String(before.size)}`);
  await updateChatSummary(sessionId, 's'.repeat(8000), 10);
  const after = await fs.stat(path.join(TMP_DIR, 'data', 'chats', `${chatFileStem(sessionId)}.json`));
  assert.ok(after.size <= CHAT_MAX_FILE_BYTES, `chat file is ${String(after.size)} bytes after updateChatSummary, budget is ${String(CHAT_MAX_FILE_BYTES)}`);
});

// ---------------------------------------------------------------------------
// L4 — session-owner registry cap
// ---------------------------------------------------------------------------
const {
  claimSession,
  getSessionOwner,
  setSessionOwnersMaxRecordsForTests,
  sessionOwnerRecordCount,
  resetSessionOwnershipForTests,
} = await import('../sessionOwnership.ts');

await check('L4 claiming 120 sessions with a 50-record cap keeps 50, oldest evicted', async () => {
  resetSessionOwnershipForTests();
  setSessionOwnersMaxRecordsForTests(50);
  try {
    for (let i = 0; i < 120; i++) claimSession(`l4-s${String(i)}`, 'legacy');
    assert.ok(sessionOwnerRecordCount() <= 50, `registry has ${String(sessionOwnerRecordCount())} records > 50`);
    assert.strictEqual(getSessionOwner('l4-s0'), null, 'oldest session must have been evicted');
    assert.strictEqual(getSessionOwner('l4-s119'), 'legacy', 'newest session must be present');
    const raw = await fs.readFile(path.join(TMP_DIR, 'data', 'session-owners.json'), 'utf-8');
    assert.ok(raw.length < 20 * 1024, `registry file is ${String(raw.length)} bytes, expected < 20 KB`);
  } finally {
    setSessionOwnersMaxRecordsForTests(null);
    resetSessionOwnershipForTests();
  }
});

// ---------------------------------------------------------------------------
// L5 — key-state prune is wired up
// ---------------------------------------------------------------------------
const { recordKeySuccess, pruneKeyStates, resetKeyStateCacheForTests } = await import('../keyState.ts');

await check('L5 pruneKeyStates drops a 31-day-idle key and keeps a fresh one', async () => {
  resetKeyStateCacheForTests();
  await recordKeySuccess('gemini', 'fake-key-l5-old-001');
  const dropped = await pruneKeyStates(Date.now() + 31 * 24 * 3600 * 1000 + 1000);
  assert.strictEqual(dropped, 1, `expected 1 dropped entry, got ${String(dropped)}`);
  const raw = await fs.readFile(path.join(TMP_DIR, 'data', 'key-state.json'), 'utf-8');
  const parsed = JSON.parse(raw) as { entries: Record<string, unknown> };
  assert.strictEqual(Object.keys(parsed.entries).length, 0, 'stale entry still on disk after prune');
  await recordKeySuccess('gemini', 'fake-key-l5-fresh-002');
  assert.strictEqual(await pruneKeyStates(Date.now()), 0, 'a fresh entry must not be pruned');
  resetKeyStateCacheForTests();
});

await check('L5 loadSecrets is wired to run the key-state prune', async () => {
  const src = await fs.readFile(path.join(REPO_ROOT, 'server', 'agent', 'apiOrchestrator.ts'), 'utf-8');
  assert.ok(src.includes('pruneKeyStates,'), 'apiOrchestrator does not import pruneKeyStates');
  assert.ok(src.includes('pruneKeyStatesSoon();'), 'loadSecrets never calls the prune');
  assert.ok(src.includes('KEY_STATE_PRUNE_INTERVAL_MS'), 'the prune has no throttle guard');
});

// ---------------------------------------------------------------------------
// L7 — ClawHip event byte caps
// ---------------------------------------------------------------------------
const { routeClawHipEvent, CLAW_HIP_MAX_MESSAGE_CHARS, CLAW_HIP_MAX_METADATA_BYTES, CLAW_HIP_MAX_EVENTS } = await import('../geminiService.ts');

await check('L7 100 events with 1 MB metadata retain at most ~2 MB', () => {
  routeClawHipEvent('clear');
  for (let i = 0; i < 100; i++) {
    const emitted = routeClawHipEvent('emit', 'test', 'm'.repeat(10_000), { big: 'x'.repeat(1024 * 1024) }) as { event: { message: string; metadata: unknown } };
    assert.ok(
      emitted.event.message.length <= CLAW_HIP_MAX_MESSAGE_CHARS + 64,
      `event message is ${String(emitted.event.message.length)} chars > ${String(CLAW_HIP_MAX_MESSAGE_CHARS)}`,
    );
    assert.ok(
      typeof emitted.event.metadata === 'object' && emitted.event.metadata !== null && (emitted.event.metadata as { _truncated?: unknown })._truncated === true,
      'oversized metadata must be replaced by a truncation marker',
    );
  }
  const listed = routeClawHipEvent('list') as { totalEvents: number; events: unknown[] };
  assert.strictEqual(listed.totalEvents, CLAW_HIP_MAX_EVENTS, `expected ${String(CLAW_HIP_MAX_EVENTS)} events, got ${String(listed.totalEvents)}`);
  const bytes = Buffer.byteLength(JSON.stringify(listed.events), 'utf-8');
  assert.ok(bytes <= 50 * (CLAW_HIP_MAX_MESSAGE_CHARS + CLAW_HIP_MAX_METADATA_BYTES), `retained ${String(bytes)} bytes > 50 x 20 KB`);
  // Small metadata still passes through untouched.
  const small = routeClawHipEvent('emit', 'test', 'hi', { k: 'v' }) as { event: { metadata: unknown } };
  assert.deepStrictEqual(small.event.metadata, { k: 'v' });
  routeClawHipEvent('clear');
});

// ---------------------------------------------------------------------------
// L8 — parallel-build session set cap
// ---------------------------------------------------------------------------
const { markParallelBuildDone, hasParallelBuildRun, parallelBuildRanSessionCount, PARALLEL_BUILD_MAX_SESSIONS } = await import('../parallelBuild.ts');

await check('L8 marking 1,000 sessions keeps the set at 500, oldest evicted', () => {
  for (let i = 0; i < 1000; i++) markParallelBuildDone(`pb-session-${String(i)}`);
  assert.ok(
    parallelBuildRanSessionCount() <= PARALLEL_BUILD_MAX_SESSIONS,
    `set has ${String(parallelBuildRanSessionCount())} sessions > ${String(PARALLEL_BUILD_MAX_SESSIONS)}`,
  );
  assert.strictEqual(hasParallelBuildRun('pb-session-0'), false, 'oldest session must have been evicted');
  assert.strictEqual(hasParallelBuildRun('pb-session-999'), true, 'newest session must be present');
});

// ---------------------------------------------------------------------------
// L9 — Nexus store goals / reminders / watches caps via the tool path
// ---------------------------------------------------------------------------
const { executeNexusTool } = await import('../nexusTools.ts');
const { loadStore, enforceNexusStoreCaps, NEXUS_MAX_GOALS, NEXUS_MAX_REMINDERS, NEXUS_MAX_WATCHES } = await import('../nexusStore.ts');

await check('L9 250 reminders / 600 goals / 150 watches stay within their caps', async () => {
  for (let i = 0; i < 250; i++) {
    const res = await executeNexusTool('remind', { action: 'add', input: `in 30 minutes :: reminder ${String(i)}` });
    assert.ok(!('error' in res && res.error), `remind ${String(i)} failed: ${JSON.stringify(res)}`);
  }
  for (let i = 0; i < 600; i++) {
    const res = await executeNexusTool('goals', { action: 'add', input: `add :: goal ${String(i)}` });
    assert.ok(!('error' in res && res.error), `goal ${String(i)} failed: ${JSON.stringify(res)}`);
  }
  for (let i = 0; i < 150; i++) {
    const res = await executeNexusTool('scheduled_browse', { action: 'add', url: `https://example.com/${String(i)}`, kind: 'offer', keyword: 'sale' });
    assert.ok(!('error' in res && res.error), `watch ${String(i)} failed: ${JSON.stringify(res)}`);
  }
  const store = await loadStore();
  assert.ok(store.reminders.length <= NEXUS_MAX_REMINDERS, `reminders ${String(store.reminders.length)} > ${String(NEXUS_MAX_REMINDERS)}`);
  assert.ok(store.goals.length <= NEXUS_MAX_GOALS, `goals ${String(store.goals.length)} > ${String(NEXUS_MAX_GOALS)}`);
  assert.ok(store.watches.length <= NEXUS_MAX_WATCHES, `watches ${String(store.watches.length)} > ${String(NEXUS_MAX_WATCHES)}`);
  assert.ok(store.reminders.some((r) => r.message.includes('reminder 249')), 'newest reminder must survive');
  assert.ok(store.goals.some((g) => g.title === 'goal 599'), 'newest goal must survive');
  // The cap helper itself trims a store pushed past the cap directly.
  for (let i = 0; i < 100; i++) store.goals.push({ title: `direct-${String(i)}`, progress: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  enforceNexusStoreCaps(store);
  assert.ok(store.goals.length <= NEXUS_MAX_GOALS, `cap helper left ${String(store.goals.length)} goals`);
});

// ---------------------------------------------------------------------------
// L1 — /api/skills serves a cached payload (live boot) + streamed routes
// ---------------------------------------------------------------------------
const BOOT_TOKEN = 'r3-memory-test-server-token-0123456789abcdef';
const BOOT_PORT = 18100 + Math.floor(Math.random() * 800);

/** Total RSS (KB) of a process tree rooted at `rootPid` (Linux ps). */
function treeRssKb(rootPid: number): number {
  const out = execFileSync('ps', ['-eo', 'pid,ppid,rss'], { encoding: 'utf-8' });
  const byPid = new Map<number, { ppid: number; rss: number }>();
  for (const line of out.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3) continue;
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    const rss = Number(parts[2]);
    if (Number.isFinite(pid) && Number.isFinite(ppid) && Number.isFinite(rss)) byPid.set(pid, { ppid, rss });
  }
  let total = 0;
  const queue = [rootPid];
  const seen = new Set<number>();
  while (queue.length > 0) {
    const pid = queue.pop();
    if (pid === undefined) break;
    if (seen.has(pid)) continue;
    seen.add(pid);
    const row = byPid.get(pid);
    if (!row) continue;
    total += row.rss;
    for (const [child, info] of byPid) if (info.ppid === pid) queue.push(child);
  }
  return total;
}

await check('L1 100 /api/skills polls return identical bytes, tree RSS grows < 15 MB', async () => {
  // Seed the download fixtures BEFORE boot (the server reads them from
  // its own cwd): a project with a >5 MB file for the per-project
  // download, and the M1 chat/project already seeded above for /api/backup.
  await fs.mkdir(path.join(TMP_DIR, 'dist'), { recursive: true });
  await fs.writeFile(path.join(TMP_DIR, 'dist', 'index.html'), '<!doctype html><title>stub</title>\n', 'utf-8');
  await fs.mkdir(path.join(TMP_DIR, 'projects', 'boot-proj'), { recursive: true });
  await fs.writeFile(path.join(TMP_DIR, 'projects', 'boot-proj', 'index.html'), '<html>boot</html>', 'utf-8');
  await fs.writeFile(path.join(TMP_DIR, 'projects', 'boot-proj', 'big.bin'), Buffer.alloc(ZIP_ENTRY_MAX_BYTES + 1, 'd'));
  // SEC-H1: the backup route is owner-filtered, and the seeded m1 chat
  // + projects are unclaimed (legacy-owned) — the polling pairing must
  // be a REGISTERED owner pairing or the backup omits them. Seed the
  // registry with the polling pairing as owner (first-pair-wins).
  await fs.writeFile(
    path.join(TMP_DIR, 'data', 'pairings.json'),
    JSON.stringify({ ffffffffffffffffffffffffffffffff: { createdAt: 1, lastSeenAt: 1, isOwner: true } }),
    'utf-8',
  );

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
  const auth = { Authorization: `Bearer ${BOOT_TOKEN}`, 'x-nexus-pairing': 'ffffffffffffffffffffffffffffffff' };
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
    await sleep(2000); // let boot settle before the baseline reading
    const childPid = child.pid;
    assert.ok(childPid !== undefined, 'server child has no pid');
    const rssBeforeKb = treeRssKb(childPid);
    assert.ok(rssBeforeKb > 0, 'could not read server tree RSS');
    const bodies: string[] = [];
    for (let i = 0; i < 100; i++) {
      const r = await fetch(`${base}/api/skills`, { headers: auth });
      assert.strictEqual(r.status, 200, `/api/skills poll ${String(i)} returned ${String(r.status)}`);
      bodies.push(await r.text());
    }
    for (let i = 1; i < bodies.length; i++) {
      assert.strictEqual(bodies[i], bodies[0], `/api/skills poll ${String(i)} differs from poll 0 — the payload is not cached`);
    }
    const firstBody = bodies.at(0);
    assert.ok(firstBody !== undefined, 'no /api/skills response body');
    const first = JSON.parse(firstBody) as { skills?: unknown[]; tools?: unknown[] };
    assert.ok(Array.isArray(first.skills) && first.skills.length > 600, `skills list has ${String(first.skills?.length ?? 0)} entries`);
    assert.ok(Array.isArray(first.tools) && first.tools.length > 100, `tools list has ${String(first.tools?.length ?? 0)} entries`);
    await sleep(3000); // let any lazy GC settle before the after reading
    const rssAfterKb = treeRssKb(childPid);
    const growthKb = rssAfterKb - rssBeforeKb;
    assert.ok(
      growthKb < 15 * 1024,
      `tree RSS grew ${String(Math.round(growthKb / 1024))} MB over 100 /api/skills polls (before ${String(Math.round(rssBeforeKb / 1024))} MB, after ${String(Math.round(rssAfterKb / 1024))} MB) — old behaviour was +27 MB after 30 polls`,
    );
    // M1 route proof on the same boot: the streamed endpoints return
    // valid ZIPs with the big files skipped, not buffered.
    const backupRes = await fetch(`${base}/api/backup`, { headers: auth });
    assert.strictEqual(backupRes.status, 200, `/api/backup returned ${String(backupRes.status)}`);
    const backupZip = new AdmZip(Buffer.from(await backupRes.arrayBuffer()));
    const backupNames = backupZip.getEntries().map((e) => e.entryName);
    // MEM-L2: module-written chat files are hash-suffixed
    // (m1-chat-<hash>.json), but this seed writes the legacy name
    // directly — the backup carries whichever on-disk name exists.
    assert.ok(backupNames.some((n) => n === 'chats/m1-chat.json' || (n.startsWith('chats/m1-chat-') && n.endsWith('.json'))), `backup missing chat: ${backupNames.join(', ')}`);
    assert.ok(backupNames.includes('projects/m1-proj/index.html'), `backup missing project: ${backupNames.join(', ')}`);
    assert.ok(!backupNames.some((n) => n.includes('big.bin')), 'backup must NOT include the >5 MB file');
    assert.ok(!backupNames.some((n) => n.includes('.secrets.json')), 'backup must NOT include key material');
    const dlRes = await fetch(`${base}/api/projects/boot-proj/download`, { headers: auth });
    assert.strictEqual(dlRes.status, 200, `/api/projects/boot-proj/download returned ${String(dlRes.status)}`);
    const dlZip = new AdmZip(Buffer.from(await dlRes.arrayBuffer()));
    const dlNames = dlZip.getEntries().map((e) => e.entryName);
    assert.ok(dlNames.includes('index.html'), `project download missing index.html: ${dlNames.join(', ')}`);
    assert.ok(!dlNames.some((n) => n.includes('big.bin')), 'project download must NOT include the >5 MB file');
    assert.ok(dlNames.includes('_skipped-large-files.txt'), 'project download must list skipped files');
  } finally {
    child.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 5000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
});

// ---------------------------------------------------------------------------
// M5-compat — no NEW variable-specifier dynamic import (precompile owns
// the two known sites: handoff.ts DURABLE_MEMORY_SPEC, persona.ts
// `specifier`. This branch must not add a third.) AND no non-erasable
// TypeScript syntax (parameter properties, enums, namespaces) anywhere
// in the server tree: Node 24 type-stripping refuses it, so plain
// `node server.ts` will not boot — the R3 audit verified the tree was
// clean, and streamZip.ts originally broke it with a parameter
// property (fixed: explicit field assignment).
// ---------------------------------------------------------------------------
await check('M5-compat no variable-specifier dynamic import outside the two precompile-owned sites', async () => {
  const agentDir = path.join(REPO_ROOT, 'server', 'agent');
  const files = (await fs.readdir(agentDir)).filter((f) => f.endsWith('.ts'));
  const LITERAL_ARG = /^'[^']*'$|^"[^"]*"$|^`[^`$]*`$/;
  // Comments are not code: projectTypeCheck.ts documents collecting
  // "literal dynamic import() / require() specifiers" (S12-L6), and
  // that comment's empty import() is not a variable-specifier import.
  // Strip // and /* */ comments with a string/template-aware scan so
  // a real import() later on a line containing a string with //
  // (e.g. a URL) is still seen — the check judges code, exactly as
  // strictly as before.
  const stripComments = (src: string): string => {
    let out = '';
    let i = 0;
    while (i < src.length) {
      const c = src[i];
      const next = src[i + 1] ?? '';
      if (c === '/' && next === '/') {
        while (i < src.length && src[i] !== '\n') i += 1;
      } else if (c === '/' && next === '*') {
        i += 2;
        while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
        i += 2;
      } else if (c === "'" || c === '"' || c === '`') {
        const quote = c;
        out += c;
        i += 1;
        while (i < src.length && src[i] !== quote) {
          if (src[i] === '\\') { out += src.slice(i, i + 2); i += 2; continue; }
          out += src[i];
          i += 1;
        }
        if (i < src.length) { out += src[i]; i += 1; }
      } else {
        out += c;
        i += 1;
      }
    }
    return out;
  };
  const offenders: string[] = [];
  for (const file of files) {
    const src = stripComments(await fs.readFile(path.join(agentDir, file), 'utf-8'));
    for (const m of src.matchAll(/import\(\s*([^)]*?)\s*\)/g)) {
      const arg = m[1].trim();
      if (LITERAL_ARG.test(arg)) continue;
      if (file === 'handoff.ts' && arg === 'DURABLE_MEMORY_SPEC') continue;
      if (file === 'persona.ts' && arg === 'specifier') continue;
      offenders.push(`${file}: import(${arg})`);
    }
  }
  assert.deepStrictEqual(offenders, [], `variable-specifier dynamic imports: ${offenders.join('; ')}`);
});

await check('M5-compat no non-erasable TypeScript syntax in the server tree', async () => {
  const dirs = [
    path.join(REPO_ROOT, 'server.ts'),
    ...(await fs.readdir(path.join(REPO_ROOT, 'server', 'agent'))).filter((f) => f.endsWith('.ts')).map((f) => path.join(REPO_ROOT, 'server', 'agent', f)),
    ...(await fs.readdir(path.join(REPO_ROOT, 'server', 'router'))).filter((f) => f.endsWith('.ts')).map((f) => path.join(REPO_ROOT, 'server', 'router', f)),
  ];
  const offenders: string[] = [];
  for (const file of dirs) {
    const src = await fs.readFile(file, 'utf-8');
    // Parameter properties are the only non-erasable form this codebase
    // has ever used; enums/namespaces are checked the same way. Lines
    // inside comments do not count (strip //-comments first).
    const code = src.split('\n').map((l) => l.split('//')[0]).join('\n');
    if (/constructor\s*\(\s*(private|public|protected|readonly)\b/.test(code)) offenders.push(`${path.basename(file)}: parameter property`);
    if (/^\s*enum\s+\w/m.test(code)) offenders.push(`${path.basename(file)}: enum`);
    if (/^\s*namespace\s+\w/m.test(code)) offenders.push(`${path.basename(file)}: namespace`);
  }
  assert.deepStrictEqual(offenders, [], `non-erasable syntax: ${offenders.join('; ')}`);
});

// ---------------------------------------------------------------------------
if (failures.length > 0) {
  console.error(`test-r3-memory: ${String(checks - failures.length)}/${String(checks)} checks passed`);
  for (const f of failures) console.error(`  FAIL: ${f}`);
  console.error(`  (temp cwd left at ${TMP_DIR} for inspection)`);
  process.exit(1);
}
console.log(`test-r3-memory: all ${String(checks)} checks passed`);
