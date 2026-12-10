// Slice A — detached turn jobs (2026-12-10, DIAGNOSIS §8.1.1):
// 1. startDetachedChatTurn returns synchronously with a 'running' job
//    (turnId minted up front, queryable before the turn record exists)
//    and its registry-owned promise settles with the turn's outcome.
// 2. A subscriber that attaches mid-turn and then disconnects never
//    cancels, pauses, or fails the detached turn.
// 3. A turn that fails to start settles the job as 'error' (promise
//    resolves, never hangs or rejects).
// 4. Sequential turns in one session stay queryable by turn id; the
//    by-session pointer follows the latest turn.
//
// Run: npx tsx server/agent/__tests__/test-bg-server-detach.ts

import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-bg-detach-'));
await fs.promises.mkdir(path.join(tmpDir, 'projects'), { recursive: true });
await fs.promises.mkdir(path.join(tmpDir, 'data', 'turn-checkpoints'), { recursive: true });

process.env.SERVER_AUTH_TOKEN = 'test-bg-detach-token';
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
  attachTurnSubscriber,
  getTurnRecordForSession,
  getActiveTurnForSession,
} = await import('../turnState.ts');

const {
  startDetachedChatTurn,
  getDetachedTurnForSession,
  getDetachedTurnById,
  clearTurnCancellation,
  isTurnCancelledFor,
} = await import('../apiOrchestrator.ts');

const { ownerKeyForPairing, ensureSessionAccess } = await import('../sessionOwnership.ts');

function sseTextRound(text: string): string {
  return [
    `data: {"choices":[{"delta":{"content":${JSON.stringify(text)}}}]}`,
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":200,"completion_tokens":10}}',
    'data: [DONE]',
    '',
  ].join('\n');
}

function sseToolRound(calls: Array<{ name: string; args: Record<string, unknown> }>): string {
  const deltas = calls.map((c, i) => ({
    index: i,
    id: `call_${String(i)}`,
    type: 'function',
    function: { name: c.name, arguments: JSON.stringify(c.args) },
  }));
  return [
    `data: {"choices":[{"delta":{"tool_calls":${JSON.stringify(deltas)}}}]}`,
    'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":100,"completion_tokens":20}}',
    'data: [DONE]',
    '',
  ].join('\n');
}

class MockSseResponse extends EventEmitter {
  headers: Record<string, string> = {};
  chunks: string[] = [];
  ended = false;
  headersSent = false;

  setHeader(name: string, value: string): void {
    this.headers[name.toLowerCase()] = value;
    this.headersSent = true;
  }

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return true;
  }

  end(): void {
    this.ended = true;
    this.emit('finish');
  }

  parsedEvents(): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    for (const chunk of this.chunks) {
      for (const line of chunk.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        try {
          const obj = JSON.parse(trimmed.replace(/^data:\s*/, '')) as Record<string, unknown>;
          out.push(obj);
        } catch {
          // ignore ping or partial
        }
      }
    }
    return out;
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

const groqKey = {
  id: 'k_groq_detach',
  name: 'GroqDetach',
  provider: 'groq' as const,
  apiKey: 'gsk_test1234567890abcdefghij',
  model: 'llama-3.3-70b-versatile',
  rpmLimit: 30,
  isActive: true,
};

// ---------------------------------------------------------------------------
// 1. Registry owns the turn synchronously; promise settles with outcome
// ---------------------------------------------------------------------------
await check('1. detached job is running immediately and settles done with no HTTP response', async () => {
  const pairingId = 'pair_detach_1';
  const sessionId = 'sess_detach_1';
  const ownerKey = ownerKeyForPairing(pairingId);
  ensureSessionAccess(sessionId, ownerKey);
  clearTurnCancellation(sessionId);

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    return new Response(sseTextRound('Detached turn complete.'), {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  }) as typeof fetch;

  try {
    // No HTTP response exists at all — the turn is started detached.
    const job = startDetachedChatTurn({
      messages: [{ role: 'user', parts: [{ text: 'Say hello in one short sentence.' }] }],
      mode: 'general',
      multiAgent: false,
      sessionId,
      pairingId,
      userKeys: [groqKey],
      preferOnlyCustomKeys: true,
    });

    // Synchronously queryable, before the turn record exists.
    assert.ok(job.turnId.startsWith('turn_'), 'registry mints a turn id up front');
    assert.strictEqual(job.sessionId, sessionId);
    assert.strictEqual(job.status, 'running', 'job is running immediately after start');
    const queried = getDetachedTurnForSession(sessionId);
    assert.ok(queried, 'job must be queryable by session right after start');
    assert.strictEqual(queried.turnId, job.turnId);
    assert.strictEqual(queried.status, 'running');
    assert.strictEqual(getDetachedTurnById(job.turnId)?.status, 'running');

    const hangGuard = new Promise<'timeout'>((resolve) => {
      const timer = setTimeout(() => resolve('timeout'), 120_000);
      timer.unref();
    });
    const outcome = await Promise.race([job.promise, hangGuard]);
    if (outcome === 'timeout') assert.fail('detached promise must settle, never hang');
    assert.strictEqual(outcome.status, 'done', 'mocked text turn must finish done');
    assert.strictEqual(outcome.turnId, job.turnId);
    assert.strictEqual(job.status, 'done', 'registry job flips to done on settle');
    assert.ok(job.finishedAt && job.finishedAt >= job.startedAt, 'finishedAt must be set');

    const record = await getTurnRecordForSession(sessionId, ownerKey);
    assert.ok(record, 'checkpoint record must exist after settle');
    assert.strictEqual(record.status, 'done');
    assert.strictEqual(record.turnId, job.turnId);
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ---------------------------------------------------------------------------
// 2. Subscriber death mid-turn never cancels the detached turn
// ---------------------------------------------------------------------------
await check('2. subscriber disconnect mid-turn leaves the detached turn running to done', async () => {
  const pairingId = 'pair_detach_2';
  const sessionId = 'sess_detach_2';
  const ownerKey = ownerKeyForPairing(pairingId);
  ensureSessionAccess(sessionId, ownerKey);
  clearTurnCancellation(sessionId);

  const origFetch = globalThis.fetch;
  let fetchCallCount = 0;
  let releaseRound2!: () => void;
  const round2Barrier = new Promise<void>((r) => { releaseRound2 = r; });
  let resolveRound2Started!: () => void;
  const round2Started = new Promise<void>((r) => { resolveRound2Started = r; });

  globalThis.fetch = (async () => {
    fetchCallCount++;
    if (fetchCallCount === 2) resolveRound2Started();
    if (fetchCallCount === 1) {
      const sse = sseToolRound([
        { name: 'read_skill', args: { SkillName: 'frontend-design' } },
        {
          name: 'write_to_file',
          args: {
            TargetFile: `projects/${sessionId}/index.html`,
            CodeContent: '<!DOCTYPE html><html lang="en"><head><title>Detached</title><meta name="description" content="Detached page"><meta property="og:title" content="Detached"></head><body><h1>Detached</h1></body></html>',
            Overwrite: true,
          },
        },
      ]);
      return new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    await round2Barrier;
    return new Response(sseTextRound('Created your detached page successfully.'), {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  }) as typeof fetch;

  try {
    const job = startDetachedChatTurn({
      messages: [{ role: 'user', parts: [{ text: 'Create a simple HTML page at projects/sess_detach_2/index.html and summarize.' }] }],
      mode: 'coding',
      multiAgent: false,
      sessionId,
      pairingId,
      userKeys: [groqKey],
      preferOnlyCustomKeys: true,
    });

    const hangGuard = new Promise<'timeout'>((resolve) => {
      const timer = setTimeout(() => resolve('timeout'), 120_000);
      timer.unref();
    });
    const turnSettled = job.promise.then(() => 'settled' as const);
    const reached = await Promise.race([
      round2Started.then(() => 'started' as const),
      turnSettled,
      hangGuard,
    ]);
    if (reached === 'settled') {
      const outcome = await job.promise;
      assert.fail(`turn settled before round 2 (status=${outcome.status}, error=${outcome.error ?? 'none'})`);
    }
    assert.strictEqual(reached, 'started', 'should reach round 2 within 120s');

    // A browser tab attaches mid-turn, then the user refreshes: the
    // subscriber dies while the turn is still running.
    const activeTurn = getActiveTurnForSession(sessionId);
    assert.ok(activeTurn, 'activeTurn must exist once round 2 starts');
    const lateSubscriber = new MockSseResponse();
    attachTurnSubscriber(activeTurn, lateSubscriber, { replayState: true });
    assert.ok(
      lateSubscriber.parsedEvents().some((e) => e.type === 'turn_started' && e.turnId === job.turnId),
      'late subscriber must get turn_started on attach',
    );
    lateSubscriber.emit('close');

    assert.strictEqual(
      getDetachedTurnForSession(sessionId)?.status,
      'running',
      'detached job must stay running after subscriber death',
    );
    assert.strictEqual(
      isTurnCancelledFor({ sessionId, turnId: job.turnId }),
      false,
      'subscriber disconnect must never cancel the turn',
    );

    releaseRound2();
    const outcome = await job.promise;
    assert.strictEqual(outcome.status, 'done', 'turn must finish done after subscriber death');

    const savedHtml = await fs.promises.readFile(path.join(tmpDir, 'projects', sessionId, 'index.html'), 'utf-8');
    assert.ok(savedHtml.includes('<h1>Detached</h1>'), 'written file must exist on disk');
    const persisted = await getTurnRecordForSession(sessionId, ownerKey);
    assert.strictEqual(persisted?.status, 'done');
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ---------------------------------------------------------------------------
// 3. A turn that fails to start settles as 'error', never hangs/rejects
// ---------------------------------------------------------------------------
await check('3. empty-message turn settles the job as error with a reason', async () => {
  const pairingId = 'pair_detach_3';
  const sessionId = 'sess_detach_3';
  ensureSessionAccess(sessionId, ownerKeyForPairing(pairingId));
  clearTurnCancellation(sessionId);

  const job = startDetachedChatTurn({
    messages: [],
    mode: 'general',
    sessionId,
    pairingId,
  });
  assert.strictEqual(job.status, 'running');

  const hangGuard = new Promise<'timeout'>((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), 30_000);
    timer.unref();
  });
  const outcome = await Promise.race([job.promise, hangGuard]);
  if (outcome === 'timeout') assert.fail('failed turn must still settle');
  assert.strictEqual(outcome.status, 'error');
  assert.ok(outcome.error && outcome.error.length > 0, 'error outcome must carry a reason');
  assert.strictEqual(job.status, 'error');
  assert.strictEqual(job.error, outcome.error);
  assert.strictEqual(getDetachedTurnForSession(sessionId)?.status, 'error');

  const record = await getTurnRecordForSession(sessionId, ownerKeyForPairing(pairingId));
  assert.strictEqual(record?.status, 'error');
});

// ---------------------------------------------------------------------------
// 4. Sequential turns stay queryable by id; by-session follows latest
// ---------------------------------------------------------------------------
await check('4. superseded turn stays queryable by id; session pointer follows latest', async () => {
  const pairingId = 'pair_detach_4';
  const sessionId = 'sess_detach_4';
  ensureSessionAccess(sessionId, ownerKeyForPairing(pairingId));
  clearTurnCancellation(sessionId);

  const first = startDetachedChatTurn({ messages: [], mode: 'general', sessionId, pairingId });
  const firstOutcome = await first.promise;
  assert.strictEqual(firstOutcome.status, 'error');

  clearTurnCancellation(sessionId);
  const second = startDetachedChatTurn({ messages: [], mode: 'general', sessionId, pairingId });
  const secondOutcome = await second.promise;
  assert.strictEqual(secondOutcome.status, 'error');
  assert.notStrictEqual(second.turnId, first.turnId, 'each detached turn mints its own id');

  assert.strictEqual(getDetachedTurnById(first.turnId)?.status, 'error', 'first turn stays queryable by id');
  assert.strictEqual(getDetachedTurnById(second.turnId)?.status, 'error');
  assert.strictEqual(getDetachedTurnForSession(sessionId)?.turnId, second.turnId, 'session pointer follows latest turn');
});

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed:\n${failures.join('\n')}`);
  process.exit(1);
}
console.log('\nAll detached-turn-job checks passed!');
