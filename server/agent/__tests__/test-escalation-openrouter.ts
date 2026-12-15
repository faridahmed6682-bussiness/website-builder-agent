// Tool-failure escalation goes to OpenRouter free, never Hydrogen
// (2026-12-02, user: "ওপেনরাউটার করে দাও হাইড্রোজেন বাদ দিয়ে").
// The guard is noteToolCall inside streamOpenAICompatible: after 3
// consecutive failed tool calls (or 3 repeats of the same call) on a
// cheap-loop model it used to switchModel to codingChain()[0]
// (gemini-4-hydrogen). Now:
// - OpenRouter / FreeLLMAPI-router keys: switchModel to the cheap chain's
//   first OpenRouter :free model (google/gemma-4-31b-it:free) in place —
//   both endpoints serve OpenRouter ids.
// - Any other provider (Groq/Cerebras/Mistral/Grok/custom): the guard
//   parks the escalation and the loop throws EscalateToOpenRouterError
//   after the tool result is recorded; the outer key loop catches it and
//   rotates to an OpenRouter key with the parked model. An OpenRouter id
//   sent to those endpoints would 404 and the escalation would be lost.
// - runGeminiAgentLoop now mirrors the guard (A20 H6 — see
//   test-a20-routing-search.ts); this file still drives the
//   OpenAI-compatible loop only.
// Every check is a NEGATIVE CONTROL — it FAILS on the pre-fix behaviour
// (any request body naming Hydrogen) and passes only with the fix.
//
// Run: npx tsx server/agent/__tests__/test-escalation-openrouter.ts (exit 0 = pass)
// No live services: global fetch is stubbed per section.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { KeyConfig } from '../apiOrchestrator.ts';

process.env.SERVER_AUTH_TOKEN = '';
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
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;

const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-esc-openrouter-'));
await fs.promises.mkdir(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

const {
  streamOpenAICompatible,
  newTurnCheckpoint,
  EscalateToOpenRouterError,
  isEscalateToOpenRouterError,
} = await import('../apiOrchestrator.ts');
const { newTurnUsage } = await import('../usage.ts');
const {
  firstCheapOpenRouterFreeModel,
  cheapChain,
  codingChain,
  planningChain,
  CHEAP_SEED,
  CODING_SEED,
  PLANNING_SEED,
} = await import('../llmClient.ts');
const { setCatalogIdsForTests } = await import('../modelChain.ts');

const GEMMA_FREE = 'google/gemma-4-31b-it:free';
const HYDROGEN = 'gemini-4-hydrogen';

const failures: string[] = [];
let total = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  total++;
  try {
    await fn();
  } catch (e) {
    failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
function summary(): void {
  if (failures.length) {
    console.error(`\nFAIL (${String(failures.length)}/${String(total)}):\n${failures.join('\n')}`);
    process.exit(1);
  }
  console.log(`\nPASS: ${String(total)} checks`);
}

const events: unknown[] = [];
const sendEvent = (data: unknown): void => { events.push(data); };

function sseText(text: string): string {
  return [
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}`,
    'data: [DONE]',
    '',
  ].join('\n');
}
function sseToolCall(name: string, args: Record<string, unknown>): string {
  return [
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_esc', type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}`,
    'data: [DONE]',
    '',
  ].join('\n');
}
const FAILING_VIEW = sseToolCall('view_file', { AbsolutePath: '/nonexistent-esc-file-xyz.html' });

// Seed the live catalog with every seed id so cheapChain()/codingChain()/
// planningChain() resolve to the real chains (unseeded, the catalog is
// empty and every chain collapses to its auto: floor).
setCatalogIdsForTests([...new Set([...CHEAP_SEED, ...CODING_SEED, ...PLANNING_SEED])]);

function makeOaStub(script: string[]) {
  let modelRounds = 0;
  const bodies: Array<Record<string, unknown>> = [];
  const stub = (url: string | URL, init?: RequestInit): Promise<Response> => {
    const u = new URL(String(url));
    if (u.pathname.startsWith('/projects/')) {
      return Promise.resolve(new Response('Not found', { status: 404 }));
    }
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
    bodies.push(body);
    if (body.stream === true) {
      const sse = script[Math.min(modelRounds++, script.length - 1)];
      return Promise.resolve(new Response(sse, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
    }
    return Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content: 'APPROVED' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  };
  return { stub: stub as typeof fetch, bodies };
}

function testKey(provider: KeyConfig['provider']): KeyConfig {
  return {
    id: `test-esc-${provider}`,
    provider,
    name: `Test ${provider}`,
    apiKey: 'fake-key',
    model: 'probe-model-esc',
    isActive: true,
    rpmLimit: 15,
  };
}

async function driveLoop(provider: KeyConfig['provider']): Promise<{ text: string | null; error: unknown; bodies: Array<Record<string, unknown>> }> {
  const script = [FAILING_VIEW, FAILING_VIEW, FAILING_VIEW, sseText('Done.')];
  const { stub, bodies } = makeOaStub(script);
  const origFetch = globalThis.fetch;
  (globalThis as { fetch: typeof fetch }).fetch = stub;
  try {
    const text = await streamOpenAICompatible(
      'https://fake-endpoint-esc.test/v1/chat/completions',
      'fake-key',
      'gemini-3.5-flash-lite',
      {},
      [{ role: 'user', content: 'hello' }],
      'general',
      sendEvent,
      { sessionId: `esc-${provider}` },
      {},
      'hello',
      'hello',
      testKey(provider),
      true,
      undefined,
      newTurnUsage(`esc-${provider}`),
      newTurnCheckpoint(),
    );
    return { text, error: null, bodies };
  } catch (e) {
    return { text: null, error: e, bodies };
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = origFetch;
  }
}

function assertNoHydrogen(bodies: Array<Record<string, unknown>>, label: string): void {
  for (const b of bodies) {
    const model = typeof b.model === 'string' ? b.model : '';
    assert.ok(!/hydrogen/i.test(model), `${label}: no request may name Hydrogen, got model=${model}`);
  }
}

// --- 1. escalation target ---------------------------------------------------
await check('firstCheapOpenRouterFreeModel() is gemma-4-31b-it:free (seeded catalog)', () => {
  assert.strictEqual(firstCheapOpenRouterFreeModel(), GEMMA_FREE);
});
await check('firstCheapOpenRouterFreeModel() is null on cold boot (empty catalog) — A20 M17: no unverified hardcoded fallback', () => {
  setCatalogIdsForTests(null);
  try {
    assert.strictEqual(firstCheapOpenRouterFreeModel(), null);
  } finally {
    setCatalogIdsForTests([...new Set([...CHEAP_SEED, ...CODING_SEED, ...PLANNING_SEED])]);
  }
});
await check('cheap chain starts with Flash-Lite, OpenRouter free sits after Groq', () => {
  const chain = cheapChain();
  assert.strictEqual(chain[0], 'gemini-3.5-flash-lite');
  assert.ok(chain.indexOf(GEMMA_FREE) > chain.indexOf('openai/gpt-oss-20b'), 'gemma comes after gpt-oss-20b');
});

// --- 2. in-loop switch: OpenRouter key --------------------------------------
await check('openrouter key: 3 failed tool calls -> 4th round on gemma, never Hydrogen', async () => {
  const { text, error, bodies } = await driveLoop('openrouter');
  assert.strictEqual(error, null, `loop must not throw, got ${String(error)}`);
  assert.strictEqual(text, 'Done.');
  assert.ok(bodies.length >= 4, `expected >= 4 model rounds, got ${String(bodies.length)}`);
  assert.strictEqual(bodies[0]?.model, 'gemini-3.5-flash-lite');
  assert.strictEqual(bodies[1]?.model, 'gemini-3.5-flash-lite');
  assert.strictEqual(bodies[2]?.model, 'gemini-3.5-flash-lite');
  assert.strictEqual(bodies[3]?.model, GEMMA_FREE);
  assertNoHydrogen(bodies, 'openrouter');
});

// --- 3. in-loop switch: FreeLLMAPI router key -------------------------------
await check('freellmapi key: 3 failed tool calls -> 4th round on gemma, never Hydrogen', async () => {
  const { text, error, bodies } = await driveLoop('freellmapi');
  assert.strictEqual(error, null, `loop must not throw, got ${String(error)}`);
  assert.strictEqual(text, 'Done.');
  assert.ok(bodies.length >= 4, `expected >= 4 model rounds, got ${String(bodies.length)}`);
  assert.strictEqual(bodies[3]?.model, GEMMA_FREE);
  assertNoHydrogen(bodies, 'freellmapi');
});

// --- 4. cross-provider rotation: Groq key -----------------------------------
await check('groq key: 3 failed tool calls -> EscalateToOpenRouterError(gemma), never Hydrogen', async () => {
  const { text, error, bodies } = await driveLoop('groq');
  assert.strictEqual(text, null);
  assert.ok(isEscalateToOpenRouterError(error), `expected EscalateToOpenRouterError, got ${String(error)}`);
  assert.ok(error instanceof EscalateToOpenRouterError);
  if (error instanceof EscalateToOpenRouterError) {
    assert.strictEqual(error.model, GEMMA_FREE);
  }
  assert.strictEqual(bodies.length, 3, `loop must stop after the 3rd failing round, got ${String(bodies.length)}`);
  assertNoHydrogen(bodies, 'groq');
});

// --- 5. marker identification ------------------------------------------------
await check('isEscalateToOpenRouterError rejects plain errors', () => {
  assert.strictEqual(isEscalateToOpenRouterError(new Error('boom')), false);
  assert.strictEqual(isEscalateToOpenRouterError(null), false);
  assert.strictEqual(isEscalateToOpenRouterError(new EscalateToOpenRouterError(GEMMA_FREE)), true);
});

// --- 6. Hydrogen uses that must NOT move --------------------------------------
await check('coding chain still starts with Hydrogen', () => {
  assert.strictEqual(codingChain()[0], HYDROGEN);
});
await check('planning chain still starts with Hydrogen', () => {
  assert.strictEqual(planningChain()[0], HYDROGEN);
});

// --- 7. free-text models (2026-12-03): 3.8/3.6 Flash + Gemma 4 26B -----
// CHEAP_SEED order is the cheap-first contract: Flash-Lites first, then
// 3.8/3.6 Flash (free on the Gemini API free tier; AI Studio 2026-12-03:
// 5 RPM / 250K TPM / 20 RPD EACH, separate buckets — the overflow path
// off the Flash-Lites, whose peak TPM is already over their 250K cap),
// then Groq, then the OpenRouter :free models last (Gemma 4 26B right
// after Gemma 4 31B; Gemma 4: 30 RPM / 16K TPM / 14.4K RPD).
const GEMMA_26B = 'google/gemma-4-26b-a4b-it:free';
await check('CHEAP_SEED order: Flash-Lites, 3.8/3.6, Groq, Gemma 4 31B then 26B', () => {
  assert.deepStrictEqual(CHEAP_SEED, [
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-3.8-flash',
    'gemini-3.6-flash',
    'openai/gpt-oss-20b',
    'google/gemma-4-31b-it:free',
    'google/gemma-4-26b-a4b-it:free',
    'nvidia/nemotron-3-ultra-550b-a55b:free',
    'auto:fast',
  ]);
});
await check('cheapChain() is cheap-first: 3.8/3.6 after the Flash-Lites, Gemma 4 26B near the tail', () => {
  const chain = cheapChain();
  assert.strictEqual(chain[0], 'gemini-3.5-flash-lite');
  assert.strictEqual(chain[1], 'gemini-3.1-flash-lite');
  assert.strictEqual(chain[2], 'gemini-3.8-flash');
  assert.strictEqual(chain[3], 'gemini-3.6-flash');
  assert.ok(chain.indexOf(GEMMA_26B) > chain.indexOf(GEMMA_FREE), 'gemma-4-26b sits after gemma-4-31b');
  assert.strictEqual(chain.at(-1), 'auto:fast');
  assert.ok(!chain.includes(HYDROGEN), 'cheap chain never burns Hydrogen');
});
await check('codingChain() contains 3.8/3.6 after Hydrogen', () => {
  const chain = codingChain();
  assert.strictEqual(chain[0], HYDROGEN);
  assert.ok(chain.includes('gemini-3.8-flash'), 'coding chain must include 3.8-flash');
  assert.ok(chain.includes('gemini-3.6-flash'), 'coding chain must include 3.6-flash');
  assert.ok(
    chain.indexOf('gemini-3.8-flash') < chain.indexOf('gemini-3.6-flash'),
    '3.8 scores above 3.6 for coding, so it comes first',
  );
});

summary();
