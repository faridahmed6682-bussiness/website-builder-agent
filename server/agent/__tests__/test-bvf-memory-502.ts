// BVF memory instrumentation (plan §5 step 5, 2026-12-06) + transient
// 502 retry (plan §5 step 7).
//
// (1) Memory instrumentation: RSS/heap lines at turn start/finish
// (handleOrchestratedChat), per parallel-coder spawn (parallelBuild),
// a 60 s periodic sampler + SIGTERM/crash memory snapshots (server.ts).
// This file asserts the lines appear on a REAL turn — a live
// handleOrchestratedChat with a mocked model fetch — plus the sampler
// and the helper formats. It does NOT assert OOM (there is no Render
// Events evidence confirming OOM in this window; the plan orders OOM
// reduction only if that evidence appears).
//
// (2) Transient 502 retry: on a 502 from POST /api/gemini/chat the
// client retries exactly once after a short delay (and re-attaches to
// the turn if the first POST started one before the proxy cut it). A
// second 502 surfaces the unchanged `Server error 502: …` message —
// no infinite retry.
//
// Repo style: standalone `npx tsx server/agent/__tests__/test-bvf-memory-502.ts`,
// node:assert. Run from the repo root. No live services, no network:
// the model fetch is stubbed, the chat POST is stubbed, all file work
// happens in temp dirs.
import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-bvf-mem502-'));
await fs.promises.mkdir(path.join(tmpDir, 'projects'), { recursive: true });
await fs.promises.mkdir(path.join(tmpDir, 'data', 'turn-checkpoints'), { recursive: true });

process.env.SERVER_AUTH_TOKEN = 'test-token';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = 'test-token';
process.env.RENDER_API_KEY = 'test-key';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.BROWSER_WORKER_URL = '';
process.env.BROWSER_WORKER_KEY = '';
process.env.NODE_ENV = 'test';
process.env.NEXUS_TURN_CHECKPOINTS_DIR = path.join(tmpDir, 'data', 'turn-checkpoints');
process.chdir(tmpDir);

// ---- helpers under test (imported before the heavy modules) ----
const {
  formatMemoryUsage,
  memoryUsageLine,
  logMemoryUsage,
  logTurnMemory,
  startMemorySampler,
  MEMORY_SAMPLER_INTERVAL_MS,
} = await import('../memoryInstrumentation.ts');

const {
  handleOrchestratedChat,
  clearTurnCancellation,
} = await import('../apiOrchestrator.ts');
const { ownerKeyForPairing, ensureSessionAccess } = await import('../sessionOwnership.ts');

const { chatWithAI, CHAT_502_RETRY_DELAY_MS } = await import('../../../src/lib/gemini.ts');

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

// Capture console.log lines for a block, restoring afterwards.
async function captureLogLines(fn: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(' '));
  };
  try {
    await fn();
  } finally {
    console.log = orig;
  }
  return lines;
}

function sseTextRound(text: string): string {
  return [
    `data: {"choices":[{"delta":{"content":${JSON.stringify(text)}}}]}`,
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":200,"completion_tokens":10}}',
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
}

// ---------------------------------------------------------------------------
// 1. Memory helper formats
// ---------------------------------------------------------------------------
await check('1. formatMemoryUsage/memoryUsageLine/logMemoryUsage shape', async () => {
  const line = formatMemoryUsage();
  assert.match(line, /^rss=\d+ MB heapUsed=\d+ MB heapTotal=\d+ MB external=\d+ MB$/);
  assert.match(memoryUsageLine('turn t1 started'), /^\[memory\] turn t1 started rss=\d+ MB heapUsed=\d+ MB/);
  const lines = await captureLogLines(async () => {
    logMemoryUsage('probe-tag');
    logTurnMemory('started', 'turn_probe', 'sess_probe', 'mode=coding');
    logTurnMemory('finished', 'turn_probe', 'sess_probe', 'status=done');
  });
  assert.ok(lines.some((l) => /^\[memory\] probe-tag rss=\d+ MB/.test(l)), 'logMemoryUsage must emit one [memory] line');
  assert.ok(lines.some((l) => /^\[memory\] turn turn_probe started session=sess_probe mode=coding rss=/.test(l)), 'turn start line');
  assert.ok(lines.some((l) => /^\[memory\] turn turn_probe finished session=sess_probe status=done rss=/.test(l)), 'turn finish line');
  assert.strictEqual(MEMORY_SAMPLER_INTERVAL_MS, 60_000, 'sampler interval is 60 s per plan §5 step 5');
  assert.ok(CHAT_502_RETRY_DELAY_MS >= 1000 && CHAT_502_RETRY_DELAY_MS <= 5000, '502 retry delay is a short delay (default 2 s)');
});

// ---------------------------------------------------------------------------
// 2. 60 s sampler runs (short interval override) and stop() halts it
// ---------------------------------------------------------------------------
await check('2. startMemorySampler emits periodic lines and stop() halts it', async () => {
  const seen: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => {
    const line = args.map((a) => String(a)).join(' ');
    if (line.startsWith('[memory] periodic')) seen.push(line);
  };
  const stop = startMemorySampler(25);
  try {
    const deadline = Date.now() + 2000;
    while (seen.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(seen.length >= 2, `sampler must tick at least twice, got ${seen.length}`);
    assert.match(seen[0], /^\[memory\] periodic rss=\d+ MB heapUsed=\d+ MB/);
    const countAfterStop = seen.length;
    stop();
    await new Promise((r) => setTimeout(r, 120));
    assert.strictEqual(seen.length, countAfterStop, 'no periodic lines after stop()');
  } finally {
    console.log = orig;
    stop();
  }
});

// ---------------------------------------------------------------------------
// 3. Live turn logs [memory] at start AND finish
// ---------------------------------------------------------------------------
await check('3. handleOrchestratedChat logs turn start + finish memory lines', async () => {
  const pairingId = 'pair_bvf_mem';
  const sessionId = 'sess_bvf_mem';
  const ownerKey = ownerKeyForPairing(pairingId);
  ensureSessionAccess(sessionId, ownerKey);
  clearTurnCancellation(sessionId);

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(sseTextRound('Hello from the memory test turn.'), {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  })) as typeof fetch;

  try {
    const lines = await captureLogLines(async () => {
      const res = new MockSseResponse();
      await handleOrchestratedChat({
        messages: [{ role: 'user', parts: [{ text: 'Say hello in one short sentence.' }] }],
        mode: 'general',
        multiAgent: false,
        sessionId,
        pairingId,
        userKeys: [{ id: 'k_groq_mem', name: 'Groq1', provider: 'groq', apiKey: 'gsk_test1234567890abcdefghij', model: 'llama-3.3-70b-versatile', rpmLimit: 30, isActive: true }],
        preferOnlyCustomKeys: true,
      }, res);
      assert.ok(res.ended, 'turn response must end');
    });
    const started = lines.filter((l) => /^\[memory\] turn \S+ started session=sess_bvf_mem mode=general rss=\d+ MB/.test(l));
    const finished = lines.filter((l) => /^\[memory\] turn \S+ finished session=sess_bvf_mem status=done rss=\d+ MB/.test(l));
    assert.strictEqual(started.length, 1, `exactly one turn-start memory line, got ${started.length}: ${JSON.stringify(lines.filter((l) => l.startsWith('[memory]')))}`);
    assert.strictEqual(finished.length, 1, `exactly one turn-finish memory line, got ${finished.length}`);
    // Start and finish lines belong to the same turn id.
    const startId = started[0].match(/^\[memory\] turn (\S+) started/)?.[1];
    const finishId = finished[0].match(/^\[memory\] turn (\S+) finished/)?.[1];
    assert.ok(startId && startId === finishId, 'start/finish lines must share the turn id');
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ---------------------------------------------------------------------------
// 4. 502 retry — client unit tests (stubbed fetch)
// ---------------------------------------------------------------------------
const NOOP = (): void => {};
const noopCallbacks = {
  onUpdateText: NOOP,
  onAction: NOOP,
  onRotateKey: NOOP,
  onPreviewReady: NOOP,
  onKeyInfo: NOOP,
  onActionStep: NOOP,
  onFileModified: NOOP,
  onAskQuestion: NOOP,
} as const;

// Minimal SSE `done` payload consumeTurnSseResponse accepts.
function sseDone(text = 'ok'): string {
  return `data: {"type":"text","text":${JSON.stringify(text)}}\n\ndata: {"type":"done","fullText":${JSON.stringify(text)}}\n\n`;
}

type FetchStub = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
function runChatWithStubbedFetch(stub: FetchStub, sessionId = 'sess_bvf_502', extraOptions: Record<string, unknown> = {}): Promise<{ posts: string[]; actions: string[] }> {
  const origFetch = globalThis.fetch;
  const posts: string[] = [];
  const actions: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/gemini/chat' && init?.method === 'POST') posts.push(url);
    return stub(input, init);
  }) as typeof fetch;
  return chatWithAI(
    [{ role: 'user' }],
    noopCallbacks.onUpdateText,
    (a: string) => { actions.push(a); },
    'general',
    noopCallbacks.onRotateKey,
    noopCallbacks.onPreviewReady,
    sessionId,
    noopCallbacks.onKeyInfo,
    noopCallbacks.onActionStep,
    { retry502DelayMs: 5, ...extraOptions },
    noopCallbacks.onFileModified,
    noopCallbacks.onAskQuestion,
  ).then(
    () => ({ posts, actions }),
    (err: unknown) => {
      (err as { __posts?: string[] }).__posts = posts;
      throw err;
    },
  ).finally(() => {
    globalThis.fetch = origFetch;
  });
}

await check('4. 502 then success: exactly one retry, user told, turn completes', async () => {
  let chatCalls = 0;
  const { posts, actions } = await runChatWithStubbedFetch(async (input) => {
    if (String(input) === '/api/gemini/chat') {
      chatCalls++;
      if (chatCalls === 1) {
        return new Response('<html>Bad Gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } });
      }
      return new Response(sseDone('recovered after 502'), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return new Response('not found', { status: 404 });
  });
  assert.strictEqual(chatCalls, 2, 'exactly two chat POSTs: original + one retry');
  assert.strictEqual(posts.length, 2);
  assert.ok(actions.some((a) => /retrying/i.test(a)), `user must be told a retry is in flight, got: ${JSON.stringify(actions)}`);
});

await check('5. 502 then 502: error surfaces honestly, no infinite retry', async () => {
  let chatCalls = 0;
  let caught: unknown;
  try {
    await runChatWithStubbedFetch(async (input) => {
      if (String(input) === '/api/gemini/chat') {
        chatCalls++;
        return new Response('<html>Bad Gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } });
      }
      return new Response('not found', { status: 404 });
    });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error, 'second 502 must reject');
  assert.strictEqual(chatCalls, 2, 'exactly two chat POSTs — retry budget is one, not infinite');
  // The `Server error …` message format itself is unchanged (plan §5 step 7).
  assert.match((caught as Error).message, /সার্ভার এখন সাড়া দিচ্ছে না/);
});

await check('6. 200 first try: no retry, no retrying message', async () => {
  let chatCalls = 0;
  const { posts, actions } = await runChatWithStubbedFetch(async (input) => {
    if (String(input) === '/api/gemini/chat') {
      chatCalls++;
      return new Response(sseDone('first try ok'), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return new Response('not found', { status: 404 });
  });
  assert.strictEqual(chatCalls, 1, 'healthy first POST must not retry');
  assert.strictEqual(posts.length, 1);
  assert.ok(!actions.some((a) => /retrying/i.test(a)), 'no retrying message on a healthy first try');
});

await check('7. 502 with a surviving running turn: re-attach, no second POST', async () => {
  let chatCalls = 0;
  let statusCalls = 0;
  let streamCalls = 0;
  const { posts, actions } = await runChatWithStubbedFetch(async (input) => {
    const url = String(input);
    if (url === '/api/gemini/chat') {
      chatCalls++;
      return new Response('<html>Bad Gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } });
    }
    if (url === '/api/gemini/turns/sess_bvf_502') {
      statusCalls++;
      return new Response(JSON.stringify({
        exists: true, turnId: 'turn_survivor', sessionId: 'sess_bvf_502',
        status: 'running', startedAt: Date.now(), updatedAt: Date.now(),
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url === '/api/gemini/turns/sess_bvf_502/stream') {
      streamCalls++;
      return new Response(sseDone('survived turn finished'), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    return new Response('not found', { status: 404 });
  });
  assert.strictEqual(chatCalls, 1, 'surviving turn must be re-attached, not re-POSTed');
  assert.strictEqual(statusCalls, 1, 'turn status must be polled once after the 502');
  assert.strictEqual(streamCalls, 1, 'must attach to the surviving turn stream');
  assert.strictEqual(posts.length, 1);
  assert.ok(actions.some((a) => /retrying/i.test(a)));
});

await check('8. 502 with only a STALE running turn: re-POST, do not attach to the old turn', async () => {
  let chatCalls = 0;
  const { posts } = await runChatWithStubbedFetch(async (input) => {
    const url = String(input);
    if (url === '/api/gemini/chat') {
      chatCalls++;
      if (chatCalls === 1) {
        return new Response('<html>Bad Gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } });
      }
      return new Response(sseDone('fresh turn after stale snapshot'), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    if (url === '/api/gemini/turns/sess_bvf_502') {
      // A turn from 10 minutes ago — not the one this POST started.
      return new Response(JSON.stringify({
        exists: true, turnId: 'turn_old', sessionId: 'sess_bvf_502',
        status: 'running', startedAt: Date.now() - 600_000, updatedAt: Date.now() - 600_000,
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('not found', { status: 404 });
  });
  assert.strictEqual(chatCalls, 2, 'stale snapshot must not swallow the prompt — retry the POST');
  assert.strictEqual(posts.length, 2);
});

// ---------------------------------------------------------------------------
if (failures.length > 0) {
  console.error(`\n${failures.length} failure(s):\n${failures.map((f) => ` - ${f}`).join('\n')}`);
  process.exit(1);
}
console.log('\nAll BVF memory + 502 checks passed.');
