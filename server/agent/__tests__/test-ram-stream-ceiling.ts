// RAM Wave2 S14 — stream accumulation ceiling (R06-5 + R10 vision copy).
// Run: npx tsx server/agent/__tests__/test-ram-stream-ceiling.ts
// Mocks only: stubbed fetch + fake Gemini client, no keys, no network.
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GoogleGenAI, GenerateContentResponse, type CreateChatParameters, type SendMessageParameters } from '@google/genai';

delete process.env.GEMINI_API_KEY;
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;

// Isolate cwd (memory.ts resolves data/ from process.cwd()).
const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ram-stream-ceiling-'));
process.chdir(tmpDir);
await fs.mkdir(path.join(tmpDir, 'data', 'chats'), { recursive: true });

const orch = await import('../apiOrchestrator.ts');
const {
  STREAM_ROUND_MAX_BYTES, STREAM_LINE_MAX_BYTES, STREAM_ROUND_RAW_MAX_BYTES,
  AGENT_LOOP_MAX_OUTPUT_TOKENS_CEILING,
  createRoundStreamBudget, createStreamPreviewCoalescer, streamCeilingError,
  accumulateStreamToolCallDelta, createToolCallDeltaAccumulatorState,
  streamOpenAICompatible, runGeminiAgentLoop,
} = orch;

let passed = 0;
function test(name: string, fn: () => void): void {
  fn(); passed += 1; console.log(`PASS: ${name}`);
}

test('ceilings are generous vs honest rounds (~60KB) but bounded', () => {
  assert.strictEqual(STREAM_ROUND_MAX_BYTES, 2 * 1024 * 1024);
  assert.strictEqual(STREAM_LINE_MAX_BYTES, 256 * 1024);
  assert.strictEqual(STREAM_ROUND_RAW_MAX_BYTES, 8 * 1024 * 1024);
  assert.strictEqual(AGENT_LOOP_MAX_OUTPUT_TOKENS_CEILING, 32768);
});

test('budget counts utf8 bytes, breach is not retained and is sticky', () => {
  const b = createRoundStreamBudget(10);
  assert.strictEqual(b.add('abcd'), true);
  assert.strictEqual(b.add('éé'), true); // 4 utf8 bytes
  assert.strictEqual(b.usedBytes, 8);
  assert.strictEqual(b.add('xyz'), false); // would exceed
  assert.strictEqual(b.usedBytes, 8);
  assert.strictEqual(b.exceeded, true);
  assert.strictEqual(b.add('a'), false);
  assert.match(b.message, /per-round size cap/);
});

test('ceiling error carries 502 status (model-failure shape)', () => {
  const e = streamCeilingError();
  assert.strictEqual(e.status, 502);
  assert.match(e.message, /2 MB per-round size cap/);
  assert.match(streamCeilingError(STREAM_LINE_MAX_BYTES).message, /256 KB/);
});

test('tool-arg accumulation stops at ceiling, partial call retained under cap', () => {
  const state = createToolCallDeltaAccumulatorState();
  const budget = createRoundStreamBudget(64);
  const ok1 = accumulateStreamToolCallDelta(state,
    [{ index: 0, id: 'c1', function: { name: 'write_to_file', arguments: '{"a":"' } }], 0, undefined, budget);
  assert.strictEqual(ok1, true);
  const ok2 = accumulateStreamToolCallDelta(state,
    [{ index: 0, id: 'c1', function: { arguments: 'x'.repeat(200) } }], 0, undefined, budget);
  assert.strictEqual(ok2, false);
  const call = Array.from(state.callsBySlot.values())[0];
  assert.strictEqual(call.function.arguments, '{"a":"'); // breaching chunk not appended
});

test('tool-arg accumulation without budget is unchanged', () => {
  const state = createToolCallDeltaAccumulatorState();
  assert.strictEqual(accumulateStreamToolCallDelta(state,
    [{ index: 0, id: 'c1', function: { name: 'read_file', arguments: '{}' } }], 0), true);
  assert.strictEqual(Array.from(state.callsBySlot.values())[0].function.arguments, '{}');
});

test('preview coalescer: first immediate, then time-AND-growth gated (C14-M4)', () => {
  const c = createStreamPreviewCoalescer(100, 16384);
  assert.strictEqual(c.shouldEmit(10, 1000), true); // first
  assert.strictEqual(c.shouldEmit(20, 1010), false); // coalesced
  assert.strictEqual(c.shouldEmit(30, 1099), false);
  assert.strictEqual(c.shouldEmit(30, 1100), false); // interval alone no longer emits
  assert.strictEqual(c.shouldEmit(30 + 16384, 1110), true); // both gates pass
  assert.strictEqual(c.shouldEmit(30 + 16384 + 5, 1120), false);
  assert.strictEqual(c.shouldEmit(30 + 16384 + 20000, 1150), false); // growth alone no longer emits
  assert.strictEqual(c.shouldEmit(30 + 16384 + 20000, 1211), true);
});

// --- Behavioural: OpenAI-compatible loop with stubbed fetch ---------------
const realFetch = globalThis.fetch;
async function runOpenAi(sseBody: string): Promise<{ text: string; events: Array<Record<string, unknown>> }> {
  const events: Array<Record<string, unknown>> = [];
  globalThis.fetch = (() => Promise.resolve(
    new Response(sseBody, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
  )) as typeof fetch;
  try {
    const text = await streamOpenAICompatible(
      'https://fake-provider.example/v1/chat/completions', 'fake-key', 'fake-model', {},
      [{ role: 'user', content: 'hello' }], 'general',
      (data: unknown) => { events.push(data as Record<string, unknown>); },
      { sessionId: 'ram-s14-session' }, {}, 'hello', 'hello',
      undefined, false, undefined, undefined,
    );
    return { text, events };
  } finally {
    globalThis.fetch = realFetch;
  }
}
const sseLine = (content: string): string =>
  `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;

{
  const { text, events } = await runOpenAi(sseLine('Done — honest summary.') + 'data: [DONE]\n\n');
  assert.ok(text.includes('honest summary'));
  assert.ok(events.some((e) => e.type === 'text'), 'text event shape preserved');
  passed += 1; console.log('PASS: honest OpenAI stream unaffected, text events preserved');
}

{
  // 100 tiny chunks in one burst: previews coalesce, final text complete.
  const body = Array.from({ length: 100 }, (_, i) => sseLine(`chunk${String(i)} `)).join('') + 'data: [DONE]\n\n';
  const { text, events } = await runOpenAi(body);
  const textEvents = events.filter((e) => e.type === 'text');
  assert.ok(text.includes('chunk99'), 'final committed text carries every chunk');
  assert.ok(textEvents.length <= 3, `previews coalesced, got ${String(textEvents.length)} text events for 100 chunks`);
  passed += 1; console.log(`PASS: preview coalescing (${String(textEvents.length)} text events / 100 chunks)`);
}

{
  // >2MB accumulated content across <256KB lines: round aborts cleanly.
  const body = Array.from({ length: 24 }, () => sseLine('x'.repeat(100 * 1024))).join('') + 'data: [DONE]\n\n';
  await assert.rejects(runOpenAi(body), /2 MB per-round size cap/);
  passed += 1; console.log('PASS: OpenAI round ceiling aborts oversize accumulation');
}

{
  // Single SSE line past 256KB: rejected before parse/accumulation.
  const body = sseLine('y'.repeat(300 * 1024)) + 'data: [DONE]\n\n';
  await assert.rejects(runOpenAi(body), /256 KB per-round size cap/);
  passed += 1; console.log('PASS: SSE line ceiling aborts oversize line');
}

{
  // Reasoning counts toward the same ceiling.
  const reasoning = `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'r'.repeat(100 * 1024) } }] })}\n\n`;
  await assert.rejects(runOpenAi(reasoning.repeat(24)), /2 MB per-round size cap/);
  passed += 1; console.log('PASS: reasoning accumulation counts toward ceiling');
}

// --- Behavioural: Gemini loop with fake client ----------------------------
{
  const chunk = new GenerateContentResponse();
  chunk.candidates = [{ content: { role: 'model', parts: [{ text: 'z'.repeat(2 * 1024 * 1024 + 1024) }] } }];
  const fakeChat = {
    sendMessageStream(_params: SendMessageParameters): Promise<AsyncGenerator<GenerateContentResponse>> {
      async function* gen(): AsyncGenerator<GenerateContentResponse> {
        await Promise.resolve();
        yield chunk;
      }
      return Promise.resolve(gen());
    },
  };
  const fakeClient = Object.assign(new GoogleGenAI({ apiKey: 'fake-key' }), {
    chats: { create: (_opts: CreateChatParameters) => fakeChat },
  });
  await assert.rejects(
    runGeminiAgentLoop(fakeClient, 'fake-model', 'general', { sessionId: 'ram-s14-session' },
      [], 'hello', 'hello', () => {}, {}, undefined, false, undefined),
    /2 MB per-round size cap/,
  );
  passed += 1; console.log('PASS: Gemini round ceiling aborts oversize accumulation');
}

// --- Source pins: env clamp + vision release ------------------------------
{
  const src = await fs.readFile(new URL('../apiOrchestrator.ts', import.meta.url), 'utf-8');
  assert.ok(src.includes('Math.min(AGENT_LOOP_MAX_OUTPUT_TOKENS_CEILING, Math.floor(_loopMaxOut))'),
    'env max_tokens must be clamped to the ceiling');
  assert.ok(src.includes('imageBase64 = undefined;') && src.includes('req.imageBase64 = undefined;'),
    'vision image copies must be released after the describe block');
  passed += 1; console.log('PASS: env clamp + vision release wired');
}

console.log(`test-ram-stream-ceiling: ${String(passed)} passed`);
