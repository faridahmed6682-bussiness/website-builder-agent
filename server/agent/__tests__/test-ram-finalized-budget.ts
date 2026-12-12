// RAM Wave2 S09 — finalized-record budget guarantee + SSE backpressure.
//
// 1. A 2 MB developerPersona (+ oversized instruction) finalizes to a
//    retained/persisted record <= 256 KB, with resume-critical fields
//    (prompt, checkpoint mutatedFiles/compileVerdict, doneFiles,
//    terminal event, compile step output) intact.
// 2. Adversarial everything-at-once record still finalizes <= 256 KB
//    and the newest step's output survives (output is the FINAL trim).
// 3. sanitizeRecordForDisk caps unknown extras / keyInfo / usage /
//    teamStatuses instead of spreading them whole.
// 4. SSE: a backpressured subscriber queues bounded (text coalesces,
//    overflow drops with a stream_gap marker), terminal is never
//    dropped, and finalize ends the socket only after the queue
//    (terminal included) flushes on drain.
// 5. Subscriber cap per turn refuses the new attach, never evicts.
// 6. Snapshot replay under backpressure delivers terminal before end;
//    a fast subscriber sees unchanged order with no gap marker.
// 7. AUDIT3 H5 load path: normalize caps extras + id fields and
//    budget-enforces terminal records; a hand-grown checkpoint file
//    and an older-build cloud doc load within 256 KB; an over-cap
//    checkpoint file reads as absent instead of being slurped whole.
//
// Run: npx tsx server/agent/__tests__/test-ram-finalized-budget.ts

import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-ram-s09-'));
await fs.promises.mkdir(path.join(tmpDir, 'data', 'turn-checkpoints'), { recursive: true });

process.env.SERVER_AUTH_TOKEN = 'test-ram-s09-token';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';
process.env.NEXUS_TURN_CHECKPOINTS_DIR = path.join(tmpDir, 'data', 'turn-checkpoints');
process.chdir(tmpDir);

const {
  createActiveTurn,
  attachTurnSubscriber,
  emitTurnEvent,
  finalizeActiveTurn,
  getTurnRecordForSession,
  loadTurnCheckpoint,
  markTurnCheckpointInterrupted,
  normalizePersistedTurnRecord,
  saveTurnCheckpoint,
  setDurableTurnStore,
  streamPersistedTurnSnapshot,
  syncTurnCheckpointData,
  MAX_CHECKPOINT_FILE_BYTES,
  MAX_FINALIZED_RECORD_BYTES,
  MAX_SSE_QUEUED_BYTES,
  MAX_TURN_SUBSCRIBERS,
} = await import('../turnState.ts');
type PersistedTurnRecord = import('../turnState.ts').PersistedTurnRecord;

function recordBytes(rec: unknown): number {
  return Buffer.byteLength(JSON.stringify(rec), 'utf8');
}

class MockSseResponse extends EventEmitter {
  headers: Record<string, string> = {};
  chunks: string[] = [];
  ended = false;
  blocked = false;

  setHeader(name: string, value: string): void {
    this.headers[name.toLowerCase()] = value;
  }

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return !this.blocked;
  }

  end(): void {
    this.ended = true;
    this.emit('finish');
  }

  drain(): void {
    this.blocked = false;
    this.emit('drain');
  }

  parsedEvents(): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    for (const chunk of this.chunks) {
      for (const line of chunk.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        try {
          out.push(JSON.parse(trimmed.replace(/^data:\s*/, '')) as Record<string, unknown>);
        } catch {
          // ignore ping
        }
      }
    }
    return out;
  }

  receivedBytes(): number {
    return this.chunks.reduce((sum, c) => sum + Buffer.byteLength(c, 'utf8'), 0);
  }
}

const failures: string[] = [];
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    const msg = err instanceof Error ? err.stack || err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL: ${name}: ${msg}`);
  }
}

function checkpointData(overrides: Record<string, unknown> = {}): never {
  return {
    roundsCompleted: 3,
    mutatedFiles: ['src/App.tsx'],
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
    compileVerdict: { ok: false, brief: 'TS2322 in src/App.tsx', atMs: Date.now() },
    ...overrides,
  } as never;
}

// ---------------------------------------------------------------------------
// 1. 2 MB persona -> <=256 KB, resume fields survive
// ---------------------------------------------------------------------------
await check('1. 2MB persona finalizes <=256KB with resume fields intact', async () => {
  const sessionId = 'sess_ram_persona';
  const turn = createActiveTurn({
    sessionId,
    ownerKey: 'legacy',
    mode: 'coding',
    prompt: 'Build a shop page',
    developerPersona: `PERSONA_START ${'P'.repeat(2_000_000)}`,
    customSystemInstruction: `INSTRUCTION_START ${'I'.repeat(500_000)}`,
  });
  syncTurnCheckpointData(turn, checkpointData());
  emitTurnEvent(turn, {
    type: 'action_step',
    step: {
      id: 'step_compile',
      kind: 'command',
      label: 'Compile check',
      status: 'error',
      output: 'TS2322: Type string is not assignable (src/App.tsx)',
    },
  });
  emitTurnEvent(turn, { type: 'done', fullText: 'Shop page built.' });
  await finalizeActiveTurn(turn, { status: 'done', doneFiles: ['src/App.tsx'] });

  const saved = await getTurnRecordForSession(sessionId, 'legacy');
  assert.ok(saved, 'retained record must exist');
  assert.ok(
    recordBytes(saved) <= MAX_FINALIZED_RECORD_BYTES,
    `retained record ${String(recordBytes(saved))} bytes over budget`,
  );
  assert.ok(saved.developerPersona?.startsWith('PERSONA_START'), 'persona prefix survives');
  assert.ok((saved.developerPersona?.length ?? 0) <= 8000, 'persona capped at 8000');
  assert.ok((saved.customSystemInstruction?.length ?? 0) <= 8000, 'instruction capped at 8000');
  assert.strictEqual(saved.prompt, 'Build a shop page');
  assert.deepStrictEqual(saved.checkpoint?.mutatedFiles, ['src/App.tsx']);
  assert.strictEqual(saved.checkpoint?.compileVerdict?.ok, false);
  assert.ok(saved.checkpoint?.compileVerdict?.brief.includes('TS2322'));
  assert.deepStrictEqual(saved.doneFiles, ['src/App.tsx']);
  assert.strictEqual(saved.terminalEvent?.type, 'done');
  assert.strictEqual(saved.terminalEvent?.fullText, 'Shop page built.');
  const compileStep = saved.actionSteps.find((s) => s.id === 'step_compile');
  assert.ok(compileStep?.output?.includes('TS2322'), 'compile step output survives');

  const disk = await loadTurnCheckpoint(sessionId);
  assert.ok(disk, 'disk checkpoint must exist');
  assert.ok(
    recordBytes(disk) <= MAX_FINALIZED_RECORD_BYTES,
    `disk record ${String(recordBytes(disk))} bytes over budget`,
  );
});

// ---------------------------------------------------------------------------
// 2. Adversarial everything -> <=256 KB, newest output survives
// ---------------------------------------------------------------------------
await check('2. adversarial record finalizes <=256KB, newest step output survives', async () => {
  const sessionId = 'sess_ram_adversarial';
  const turn = createActiveTurn({
    sessionId,
    ownerKey: 'legacy',
    mode: 'coding',
    prompt: 'x'.repeat(8000),
    developerPersona: 'P'.repeat(2_000_000),
    customSystemInstruction: 'I'.repeat(2_000_000),
  });
  for (let i = 0; i < 250; i++) {
    emitTurnEvent(turn, {
      type: 'action_step',
      step: {
        id: `step_${String(i)}`,
        kind: 'command',
        label: 'L'.repeat(300),
        detail: 'D'.repeat(1000),
        details: 'E'.repeat(1000),
        output: i === 249 ? `BUILD_SUCCEEDED_MARKER ${'o'.repeat(1900)}` : 'o'.repeat(2000),
        status: 'done',
        toolName: 'T'.repeat(500),
        filePath: `src/${'f'.repeat(5000)}.tsx`,
      },
    });
  }
  for (let i = 0; i < 200; i++) emitTurnEvent(turn, { type: 'action', action: 'A'.repeat(1000) });
  emitTurnEvent(turn, { type: 'text', text: 't'.repeat(40000) });
  emitTurnEvent(turn, { type: 'image', imageUrl: `data:image/png;base64,${'a'.repeat(500_000)}` });
  emitTurnEvent(turn, { type: 'preview_ready', url: `https://example.test/${'u'.repeat(100_000)}` });
  emitTurnEvent(turn, {
    type: 'key_info',
    keyInfo: { blob: 'k'.repeat(500_000), nested: { deep: ['x'.repeat(100_000)] } },
  });
  emitTurnEvent(turn, { type: 'usage_summary', usage: { blob: 'u'.repeat(500_000) } });
  for (let i = 0; i < 100; i++) {
    emitTurnEvent(turn, {
      type: 'agent_status',
      agent: `agent_${String(i)}_${'a'.repeat(500)}`,
      status: 'working',
      detail: 'd'.repeat(1000),
    });
  }
  for (let i = 0; i < 200; i++) {
    emitTurnEvent(turn, { type: 'file_modified', filePath: `src/${'f'.repeat(5000)}_${String(i)}.tsx` });
  }
  syncTurnCheckpointData(
    turn,
    checkpointData({
      mutatedFiles: Array.from({ length: 200 }, (_, i) => `src/${'m'.repeat(5000)}_${String(i)}.tsx`),
      openAiTailMessages: Array.from({ length: 16 }, () => ({
        role: 'assistant',
        content: 'c'.repeat(2000),
        tool_calls: Array.from({ length: 16 }, (_, i) => ({
          id: `call_${String(i)}`,
          type: 'function',
          function: { name: 'write_file', arguments: 'g'.repeat(8000) },
        })),
      })),
    }),
  );
  emitTurnEvent(turn, { type: 'done', fullText: 'f'.repeat(40000) });
  await finalizeActiveTurn(turn, {
    status: 'done',
    doneFiles: Array.from({ length: 500 }, (_, i) => `src/${'d'.repeat(5000)}_${String(i)}.tsx`),
  });

  const saved = await getTurnRecordForSession(sessionId, 'legacy');
  assert.ok(saved, 'retained record must exist');
  assert.ok(
    recordBytes(saved) <= MAX_FINALIZED_RECORD_BYTES,
    `retained record ${String(recordBytes(saved))} bytes over budget`,
  );
  assert.strictEqual(saved.terminalEvent?.type, 'done', 'terminal event survives');
  assert.ok(
    saved.actionSteps.some((s) => s.output?.includes('BUILD_SUCCEEDED_MARKER')),
    'newest step output survives (dropped only as the final trim)',
  );
  assert.ok((saved.latestImageUrl?.length ?? 0) <= 2000, 'image URL capped or dropped');
  assert.ok((saved.previewUrl?.length ?? 0) <= 2000, 'preview URL capped or dropped');
  assert.ok(saved.teamStatuses.length <= 32, 'teamStatuses count capped');
  assert.ok(
    saved.doneFiles.every((f) => f.length <= 512),
    'file entry lengths capped',
  );
});

// ---------------------------------------------------------------------------
// 3. Sanitize caps spreads (unknown extras, keyInfo, usage)
// ---------------------------------------------------------------------------
await check('3. sanitize caps unknown extras/keyInfo/usage/teamStatuses', async () => {
  const sessionId = 'sess_ram_sanitize';
  const record = {
    turnId: 'turn_ram_sanitize',
    sessionId,
    ownerKey: 'legacy',
    mode: 'coding',
    prompt: 'hi',
    developerPersona: 'P'.repeat(2_000_000),
    status: 'done',
    startedAt: Date.now(),
    updatedAt: Date.now(),
    actionSteps: [],
    activityLogs: [],
    actionLog: null,
    modifiedFiles: [],
    committedText: '',
    latestImageUrl: 'a'.repeat(500_000),
    keyInfo: { blob: 'k'.repeat(500_000) },
    teamStatuses: Array.from({ length: 500 }, (_, i) => ({
      agent: `agent_${String(i)}`,
      status: 'done',
      detail: 'd'.repeat(1000),
    })),
    pendingQuestion: null,
    usage: { blob: 'u'.repeat(500_000) },
    failedApis: [],
    doneFiles: [],
    pendingFiles: [],
    failedFiles: [],
    hugeExtra: 'e'.repeat(2_000_000),
    checkpoint: {
      roundsCompleted: 1,
      mutatedFiles: [],
      didMutateFiles: false,
      calledAnyTool: false,
      planCompleted: false,
      skillsRead: [],
      repairRounds: 0,
      repairOutputTokens: 0,
      turnStartedAtMs: Date.now(),
      verificationDone: false,
      continuationNudges: 0,
      reviewed: false,
      geminiNextPayload: 'g'.repeat(2_000_000),
    },
  } as unknown as PersistedTurnRecord;
  await saveTurnCheckpoint(record);
  const loaded = (await loadTurnCheckpoint(sessionId)) as unknown as Record<string, unknown> | null;
  assert.ok(loaded, 'checkpoint must load');
  assert.ok(
    recordBytes(loaded) <= MAX_FINALIZED_RECORD_BYTES,
    `sanitized record ${String(recordBytes(loaded))} bytes over budget`,
  );
  assert.ok(String(loaded.hugeExtra ?? '').length <= 1024, 'unknown extra bounded');
  assert.ok(String(loaded.developerPersona ?? '').length <= 8000, 'persona bounded');
  assert.ok(String(loaded.latestImageUrl ?? '').length <= 2000, 'image URL bounded');
  assert.ok(
    String((loaded.keyInfo as Record<string, unknown>)?.blob ?? '').length <= 256,
    'keyInfo bounded',
  );
  assert.ok(
    String((loaded.usage as Record<string, unknown>)?.blob ?? '').length <= 256,
    'usage bounded',
  );
  assert.ok((loaded.teamStatuses as unknown[]).length <= 32, 'teamStatuses bounded');
  const cp = loaded.checkpoint as Record<string, unknown>;
  assert.ok(String(cp.geminiNextPayload ?? '').length <= 1024, 'checkpoint extra bounded');
});

// ---------------------------------------------------------------------------
// 4. SSE queue bound: coalesce/drop + marker, terminal kept
// ---------------------------------------------------------------------------
await check('4. backpressured subscriber queue is bounded, terminal delivered', async () => {
  const turn = createActiveTurn({
    sessionId: 'sess_ram_sse_queue',
    ownerKey: 'legacy',
    mode: 'coding',
    prompt: 'stream',
  });
  const client = new MockSseResponse();
  client.blocked = true;
  attachTurnSubscriber(turn, client, { replayState: false });
  for (let i = 0; i < 100; i++) {
    emitTurnEvent(turn, { type: 'text', text: `${'t'.repeat(39990)}${String(i)}` });
  }
  for (let i = 0; i < 200; i++) {
    emitTurnEvent(turn, { type: 'action', action: `${'A'.repeat(990)}${String(i)}` });
  }
  emitTurnEvent(turn, { type: 'done', fullText: 'final answer' });

  // While blocked, only the first chunk reached the socket buffer;
  // everything else is in the bounded in-memory queue.
  assert.strictEqual(client.chunks.length, 1, 'blocked socket receives nothing more');
  assert.strictEqual(client.ended, false);

  client.drain();
  const events = client.parsedEvents();
  assert.ok(
    client.receivedBytes() <= MAX_SSE_QUEUED_BYTES + 4096,
    `delivered ${String(client.receivedBytes())} bytes, queue bound not enforced`,
  );
  const gap = events.find((e) => e.type === 'stream_gap');
  assert.ok(gap, 'stream_gap marker delivered');
  assert.ok(Number(gap.dropped) > 0, 'marker reports dropped/coalesced count');
  assert.ok(
    events.filter((e) => e.type === 'text').length <= 1,
    'queued text snapshots coalesced/dropped to at most one',
  );
  assert.strictEqual(events.at(-1)?.type, 'done', 'terminal delivered last, never dropped');
  assert.strictEqual(events.at(-1)?.fullText, 'final answer');

  await finalizeActiveTurn(turn, { status: 'done' });
  assert.strictEqual(client.ended, true, 'finalize ends the drained subscriber');
});

// ---------------------------------------------------------------------------
// 4b. Throwing writableLength getter must not crash the emit path
// ---------------------------------------------------------------------------
await check('4b. mock res with throwing writableLength getter still receives events', async () => {
  const turn = createActiveTurn({
    sessionId: 'sess_ram_sse_throwing_writable',
    ownerKey: 'legacy',
    mode: 'coding',
    prompt: 'stream',
  });
  const client = new MockSseResponse();
  Object.defineProperty(client, 'writableLength', {
    get(): number { throw new Error('mock getter'); },
  });
  attachTurnSubscriber(turn, client, { replayState: false });
  emitTurnEvent(turn, { type: 'text', text: 'hello' });
  emitTurnEvent(turn, { type: 'done', fullText: 'hello world' });
  await finalizeActiveTurn(turn, { status: 'done' });
  const events = client.parsedEvents();
  assert.ok(events.some((e) => e.type === 'text'), 'text delivered despite throwing getter');
  assert.strictEqual(events.at(-1)?.type, 'done', 'terminal delivered despite throwing getter');
  assert.strictEqual(client.ended, true);
});

// ---------------------------------------------------------------------------
// 5. Finalize flushes queued terminal before ending the socket
// ---------------------------------------------------------------------------
await check('5. finalize ends socket only after queued terminal flushes', async () => {
  const turn = createActiveTurn({
    sessionId: 'sess_ram_sse_finalize',
    ownerKey: 'legacy',
    mode: 'coding',
    prompt: 'stream',
  });
  const client = new MockSseResponse();
  client.blocked = true;
  attachTurnSubscriber(turn, client, { replayState: false });
  emitTurnEvent(turn, { type: 'text', text: 'partial' });
  emitTurnEvent(turn, { type: 'done', fullText: 'complete' });
  await finalizeActiveTurn(turn, { status: 'done' });

  assert.strictEqual(client.ended, false, 'socket stays open while terminal is queued');
  assert.ok(
    !client.parsedEvents().some((e) => e.type === 'done'),
    'terminal not yet delivered while blocked',
  );
  client.drain();
  const events = client.parsedEvents();
  assert.strictEqual(events.at(-1)?.type, 'done', 'terminal flushed on drain');
  assert.strictEqual(client.ended, true, 'socket ends after terminal flush');
});

// ---------------------------------------------------------------------------
// 6. Subscriber cap refuses the new attach
// ---------------------------------------------------------------------------
await check('6. subscriber cap refuses new attach, established keep terminal', async () => {
  const turn = createActiveTurn({
    sessionId: 'sess_ram_sse_cap',
    ownerKey: 'legacy',
    mode: 'coding',
    prompt: 'stream',
  });
  const clients: MockSseResponse[] = [];
  for (let i = 0; i < MAX_TURN_SUBSCRIBERS; i++) {
    const client = new MockSseResponse();
    clients.push(client);
    attachTurnSubscriber(turn, client, { replayState: false });
  }
  assert.strictEqual(turn.subscribers.size, MAX_TURN_SUBSCRIBERS);
  const refused = new MockSseResponse();
  attachTurnSubscriber(turn, refused, { replayState: false });
  assert.strictEqual(turn.subscribers.size, MAX_TURN_SUBSCRIBERS, 'refused attach not registered');
  assert.strictEqual(refused.ended, true, 'refused attach ended');
  assert.ok(
    refused.parsedEvents().some((e) => e.type === 'stream_gap' && e.reason === 'subscriber_cap'),
    'refused attach gets subscriber_cap marker',
  );
  emitTurnEvent(turn, { type: 'done', fullText: 'done for all' });
  for (const client of clients) {
    assert.ok(
      client.parsedEvents().some((e) => e.type === 'done'),
      'established subscriber receives terminal',
    );
  }
  await finalizeActiveTurn(turn, { status: 'done' });
});

// ---------------------------------------------------------------------------
// 7. Snapshot replay under backpressure + fast subscriber unchanged
// ---------------------------------------------------------------------------
await check('7. snapshot replay queues under backpressure; fast path unchanged', async () => {
  const sessionId = 'sess_ram_sse_snapshot';
  const turn = createActiveTurn({
    sessionId,
    ownerKey: 'legacy',
    mode: 'coding',
    prompt: 'stream',
  });
  const fast = new MockSseResponse();
  attachTurnSubscriber(turn, fast, { replayState: false });
  emitTurnEvent(turn, { type: 'action_step', step: { id: 's1', kind: 'plan', label: 'Plan', status: 'done' } });
  emitTurnEvent(turn, { type: 'text', text: 'hello' });
  emitTurnEvent(turn, { type: 'done', fullText: 'hello world' });
  await finalizeActiveTurn(turn, { status: 'done' });
  const fastTypes = fast.parsedEvents().map((e) => e.type);
  assert.deepStrictEqual(fastTypes, ['turn_started', 'action_step', 'text', 'done']);
  assert.strictEqual(fast.ended, true);

  const saved = await getTurnRecordForSession(sessionId, 'legacy');
  assert.ok(saved);
  const slow = new MockSseResponse();
  slow.blocked = true;
  streamPersistedTurnSnapshot(saved, slow);
  assert.strictEqual(slow.ended, false, 'snapshot socket waits for drain');
  slow.drain();
  const slowEvents = slow.parsedEvents();
  assert.strictEqual(slowEvents[0]?.type, 'turn_started');
  assert.strictEqual(slowEvents.at(-1)?.type, 'done', 'replay terminal delivered before end');
  assert.strictEqual(slow.ended, true, 'snapshot ends after flush');
});

// ---------------------------------------------------------------------------
// 8. Interrupted terminal record budgeted everywhere; duplicate terminal
//    chunks coalesce so the never-dropped terminal cannot unbound the queue
// ---------------------------------------------------------------------------
await check('8. interrupted record <=256KB returned+disk; duplicate terminal coalesces', async () => {
  const sessionId = 'sess_ram_interrupted';
  const record = {
    turnId: 'turn_ram_interrupted',
    sessionId,
    ownerKey: 'legacy',
    mode: 'coding',
    prompt: 'hi',
    developerPersona: 'P'.repeat(2_000_000),
    status: 'running',
    startedAt: Date.now(),
    updatedAt: Date.now(),
    actionSteps: Array.from({ length: 250 }, (_, i) => ({
      id: `s${String(i)}`,
      kind: 'command',
      label: 'L'.repeat(300),
      detail: 'D'.repeat(1000),
      output: 'o'.repeat(2000),
      status: 'done',
      timestamp: Date.now(),
    })),
    activityLogs: Array.from({ length: 200 }, () => 'a'.repeat(1000)),
    actionLog: null,
    modifiedFiles: [],
    committedText: 't'.repeat(40000),
    teamStatuses: [],
    pendingQuestion: null,
    failedApis: [],
    doneFiles: [],
    pendingFiles: [],
    failedFiles: [],
  } as unknown as PersistedTurnRecord;
  const returned = await markTurnCheckpointInterrupted(record);
  assert.ok(
    recordBytes(returned) <= MAX_FINALIZED_RECORD_BYTES,
    `returned interrupted record ${String(recordBytes(returned))} bytes over budget`,
  );
  const disk = await loadTurnCheckpoint(sessionId);
  assert.ok(disk && recordBytes(disk) <= MAX_FINALIZED_RECORD_BYTES, 'disk interrupted record over budget');

  const turn = createActiveTurn({
    sessionId: 'sess_ram_dup_terminal',
    ownerKey: 'legacy',
    mode: 'coding',
    prompt: 'stream',
  });
  const client = new MockSseResponse();
  client.blocked = true;
  attachTurnSubscriber(turn, client, { replayState: false });
  for (let i = 0; i < 50; i++) {
    emitTurnEvent(turn, { type: 'done', fullText: `${'f'.repeat(40000)}${String(i)}` });
  }
  client.drain();
  const dones = client.parsedEvents().filter((e) => e.type === 'done');
  assert.strictEqual(dones.length, 1, 'exactly one (latest) terminal retained');
  assert.ok(String(dones[0].fullText).endsWith('49'), 'latest terminal wins');
  await finalizeActiveTurn(turn, { status: 'done' });
});

// ---------------------------------------------------------------------------
// 7. AUDIT3 H5: load-path budget (normalize / disk file / cloud doc)
// ---------------------------------------------------------------------------
await check('7a. normalize: extras + id fields capped, terminal record within 256 KB', () => {
  const normalized = normalizePersistedTurnRecord({
    turnId: 't'.repeat(5000),
    sessionId: 'sess_ram_h5_normalize',
    ownerKey: 'o'.repeat(5000),
    googleSub: 'g'.repeat(5000),
    jobId: 'j'.repeat(5000),
    selectedModel: 'm'.repeat(5000),
    preferredProvider: 'p'.repeat(5000),
    coderEngine: 'c'.repeat(5000),
    origin: 'r'.repeat(5000),
    stickyKeyId: 'k'.repeat(5000),
    mode: 'coding',
    prompt: 'hi',
    status: 'done',
    startedAt: Date.now(),
    updatedAt: Date.now(),
    actionSteps: Array.from({ length: 250 }, (_, i) => ({
      id: `s${String(i)}`, kind: 'command', label: 'L'.repeat(300),
      detail: 'D'.repeat(1000), output: 'o'.repeat(2000),
      status: 'done', timestamp: Date.now(),
    })),
    activityLogs: [], actionLog: null, modifiedFiles: [],
    committedText: 't'.repeat(40000), teamStatuses: [],
    pendingQuestion: null, failedApis: [], doneFiles: [],
    pendingFiles: [], failedFiles: [],
    hugeExtra: 'e'.repeat(2_000_000),
    smallExtra: 'kept',
  }) as unknown as Record<string, unknown> | null;
  assert.ok(normalized, 'record must normalize');
  assert.ok(recordBytes(normalized) <= MAX_FINALIZED_RECORD_BYTES,
    `normalized terminal record ${String(recordBytes(normalized))} bytes over budget`);
  assert.ok(String(normalized.hugeExtra ?? '').length <= 1024, 'unknown extra bounded on load');
  assert.equal(normalized.smallExtra, 'kept', 'small forward-compatible extra preserved');
  assert.ok(String(normalized.turnId).length <= 200, 'turnId capped');
  assert.ok(String(normalized.ownerKey).length <= 512, 'ownerKey capped');
  assert.ok(String(normalized.googleSub ?? '').length <= 200, 'googleSub capped');
  assert.ok(String(normalized.jobId ?? '').length <= 200, 'jobId capped');
  assert.ok(String(normalized.selectedModel ?? '').length <= 200, 'selectedModel capped');
  assert.ok(String(normalized.preferredProvider ?? '').length <= 64, 'preferredProvider capped');
  assert.ok(String(normalized.coderEngine ?? '').length <= 64, 'coderEngine capped');
  assert.ok(String(normalized.origin ?? '').length <= 64, 'origin capped');
  assert.ok(String(normalized.stickyKeyId ?? '').length <= 200, 'stickyKeyId capped');
});

await check('7b. hand-grown checkpoint file loads within budget; over-cap file reads absent', async () => {
  const dir = process.env.NEXUS_TURN_CHECKPOINTS_DIR as string;
  const sessionId = 'sess_ram_h5_disk';
  const handGrown = {
    turnId: 'turn_h5_disk', sessionId, ownerKey: 'legacy', mode: 'coding',
    prompt: 'hi', status: 'done', startedAt: Date.now(), updatedAt: Date.now(),
    actionSteps: [], activityLogs: [], actionLog: null, modifiedFiles: [],
    committedText: 'done text', teamStatuses: [], pendingQuestion: null,
    failedApis: [], doneFiles: [], pendingFiles: [], failedFiles: [],
    hugeExtra: 'e'.repeat(2_000_000),
    terminalEvent: { type: 'done', fullText: 'done text' },
  };
  await fs.promises.writeFile(path.join(dir, `${sessionId}.json`), JSON.stringify(handGrown), 'utf-8');
  const loaded = await loadTurnCheckpoint(sessionId);
  assert.ok(loaded, 'hand-grown checkpoint must load');
  assert.ok(recordBytes(loaded) <= MAX_FINALIZED_RECORD_BYTES,
    `disk-loaded record ${String(recordBytes(loaded))} bytes over budget`);
  assert.ok(String((loaded as unknown as Record<string, unknown>).hugeExtra ?? '').length <= 1024,
    'disk extra bounded');

  const bigSession = 'sess_ram_h5_oversized';
  const oversized = { ...handGrown, sessionId: bigSession, hugeExtra: 'e'.repeat(MAX_CHECKPOINT_FILE_BYTES) };
  await fs.promises.writeFile(path.join(dir, `${bigSession}.json`), JSON.stringify(oversized), 'utf-8');
  assert.equal(await loadTurnCheckpoint(bigSession), null,
    'over-cap checkpoint file must read as absent, not be slurped whole');
});

await check('7c. cloud record is sanitized + budgeted on load, not returned whole', async () => {
  const sessionId = 'sess_ram_h5_cloud';
  const cloudRecord = {
    turnId: 't'.repeat(5000), sessionId, ownerKey: 'legacy', mode: 'coding',
    prompt: 'hi', status: 'done', startedAt: Date.now(), updatedAt: Date.now(),
    actionSteps: [], activityLogs: [], actionLog: null, modifiedFiles: [],
    committedText: 'cloud text', teamStatuses: [], pendingQuestion: null,
    failedApis: [], doneFiles: [], pendingFiles: [], failedFiles: [],
    hugeExtra: 'e'.repeat(2_000_000),
    terminalEvent: { type: 'done', fullText: 'cloud text' },
  } as unknown as PersistedTurnRecord;
  setDurableTurnStore({
    load: async () => ({ updatedAtMs: Date.now(), data: cloudRecord }),
    save: async () => {},
    delete: async () => {},
    list: async () => [],
  });
  try {
    const loaded = await loadTurnCheckpoint(sessionId);
    assert.ok(loaded, 'cloud record must load');
    assert.ok(recordBytes(loaded) <= MAX_FINALIZED_RECORD_BYTES,
      `cloud-loaded record ${String(recordBytes(loaded))} bytes over budget`);
    assert.ok(String((loaded as unknown as Record<string, unknown>).hugeExtra ?? '').length <= 1024,
      'cloud extra bounded');
    assert.ok(loaded.turnId.length <= 200, 'cloud turnId capped');
    assert.equal(loaded.committedText, 'cloud text');
  } finally {
    setDurableTurnStore(null);
  }
});

if (failures.length > 0) {
  console.error(`\n${String(failures.length)} check(s) failed`);
  process.exit(1);
}
console.log('\nAll RAM S09 checks passed');
