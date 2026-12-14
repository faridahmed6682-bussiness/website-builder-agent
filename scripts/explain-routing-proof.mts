// Step 7 (P1/F4) proof — mocks/stubs ONLY, no real API keys, no network.
// Run: npx tsx scripts/explain-routing-proof.mts
// Proves:
//  1. classifyIntentLocal: pure explanation questions ("explain X",
//     "what is X", "how does X work") -> 'casual'; anything with a
//     build/change verb or a request about the user's own code/files
//     ("explain how to build a website", "explain this code") -> 'task'.
//  2. classifyTask: a pure explain that ever reaches the loop is 'chat'
//     (cheap chain), never 'reasoning' (Hydrogen, high effort); a
//     build/fix explain is still 'coding'.
//  3. End-to-end (stubbed provider, fake key): an explain turn gets ONE
//     direct cheap-model call (provider calls == 1, model is not Hydrogen,
//     done apiCalls == 1, zero key_active / no agent loop), while a build
//     turn enters the agent loop (key_active events emitted).
import assert from 'node:assert';
import { asNumber, asString, fetchInputUrl, makeSseSink, parseJsonObject } from './proof-helpers.ts';
import type { KeyConfig } from '../server/agent/apiOrchestrator.ts';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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
const ISOLATED_CWD = await fs.mkdtemp(path.join(os.tmpdir(), 'explain-routing-proof-'));
process.chdir(ISOLATED_CWD);
assert.ok(ISOLATED_CWD.startsWith(os.tmpdir()), `isolated cwd must be under tmpdir, got ${ISOLATED_CWD}`);
assert.notEqual(process.cwd(), REPO_ROOT, 'proof must not run from the repo root (data/ contamination)');


// --- Fake keys (obviously not real) ---------------------------------------
process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYONE';
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;
delete process.env.GEMINI_API_KEY; // no studio fallback in either case

const { classifyIntentLocal } = await import('../server/agent/intentGate.ts');
const { classifyTask, turnReasoningEffort } = await import('../server/agent/llmClient.ts');

let passed = 0;
const ok = (name: string, fn: () => void) => { fn(); passed++; console.log(`  PASS ${name}`); };

// 1. Local classification ----------------------------------------------------
console.log('classifyIntentLocal:');
const explainCasual = [
  'explain what React is',
  'Explain photosynthesis',
  'what is a database',
  'how does the internet work',
  'Can you explain what an API is?',
  'tell me about black holes',
  'what is the difference between HTTP and HTTPS',
  'describe how rain forms',
  'explain what a function is',
  'ব্যাখ্যা করো, ফটোসিনথেসিস কী',
  'how does a refrigerator work',
];
for (const q of explainCasual) {
  ok(`explain -> casual: "${q}"`, () => {
    assert.equal(classifyIntentLocal(q), 'casual', `expected casual for "${q}"`);
  });
}
const buildTask = [
  'explain how to build a website',
  'explain and fix this code',
  'explain this code',
  'explain my code',
  'build a landing page for a bakery',
  'explain how to deploy my app',
  'what is the best way to create a dashboard',
  'explain how to update the homepage',
  'fix my button',
  'explain how to write a React component',
];
for (const q of buildTask) {
  ok(`build/change/code -> task: "${q}"`, () => {
    assert.equal(classifyIntentLocal(q), 'task', `expected task for "${q}"`);
  });
}

// 2. Loop-side classification (defence in depth) ----------------------------
console.log('classifyTask / turnReasoningEffort:');
ok('pure explain is chat, not reasoning', () => {
  assert.equal(classifyTask('explain photosynthesis'), 'chat');
});
ok('pure explain about a coding noun is coding, never reasoning', () => {
  // codingRe matches "database" first — still the cheap loop, not Hydrogen.
  assert.notEqual(classifyTask('explain what a database is'), 'reasoning');
});
ok('pure explain gets no high reasoning effort', () => {
  assert.equal(turnReasoningEffort('explain what a database is'), undefined);
  assert.equal(turnReasoningEffort('explain photosynthesis'), undefined);
});
ok('explain + fix stays coding', () => {
  assert.equal(classifyTask('explain and fix this code'), 'coding');
});
ok('genuine reasoning ("why ...") is still reasoning', () => {
  assert.equal(classifyTask('why is the sky blue'), 'reasoning');
});

// 3. End-to-end through handleOrchestratedChat ------------------------------
const providerCalls: Array<{ url: string; model?: string }> = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = fetchInputUrl(input);
  const body = parseJsonObject(typeof init?.body === 'string' ? init.body : '{}');
  if (url.startsWith('https://generativelanguage.googleapis.com/v1beta/models?key=')) {
    return Promise.resolve(new Response(JSON.stringify({ models: [
      { name: 'models/gemini-4-hydrogen', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.1-flash-lite', supportedGenerationMethods: ['generateContent'] },
    ] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  if (url === 'https://openrouter.ai/api/v1/models') {
    return Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  if (/generativelanguage\.googleapis\.com|api\.groq\.com|openrouter\.ai/.test(url)) {
    providerCalls.push({ url, model: typeof body.model === 'string' ? body.model : undefined });
    // Combined Gemini + OpenAI shape: whichever parser reads it, the
    // canned answer comes back. No tool calls, so any loop ends at once.
    return Promise.resolve(new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'Stub answer: a short direct explanation.' }] } }],
      choices: [{ message: { content: 'Stub answer: a short direct explanation.', tool_calls: null }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  return Promise.reject(new Error(`Unexpected fetch: ${url}`));
};

const { handleOrchestratedChat } = await import('../server/agent/apiOrchestrator.ts');
const { registerPairing } = await import('../server/agent/pairingRegistry.ts');
registerPairing('explain-proof-owner');

const fakeKey: KeyConfig = {
  id: 'fake-gemini-1',
  provider: 'gemini',
  name: 'Fake Gemini',
  apiKey: 'AIzaFAKEKEYONE',
  model: 'gemini-3.1-flash-lite',
  isActive: true,
  rpmLimit: 60,
};

function runTurn(sessionId: string, text: string): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error(`turn "${text}" timed out after 120s`)); }, 120_000);
    const { res, events } = makeSseSink(() => { clearTimeout(timer); resolve(events); });
    handleOrchestratedChat(
      { messages: [{ role: 'user', parts: [{ text }] }], userKeys: [fakeKey], sessionId, pairingId: 'explain-proof-owner' },
      res,
    ).catch((err: unknown) => {
      clearTimeout(timer);
      reject(err instanceof Error ? err : new Error(`turn "${text}" failed`));
    });
  });
}

console.log('end-to-end explain turn ("explain what React is", stubbed provider):');
providerCalls.length = 0;
const explainEvents = await runTurn('step7-proof-explain', 'explain what React is');
const explainDone = explainEvents.find((e) => e.type === 'done');
const explainKeyActive = explainEvents.filter((e) => e.type === 'key_active');
console.log(`  provider model calls: ${String(providerCalls.length)}, key_active: ${String(explainKeyActive.length)}, done: ${JSON.stringify(explainDone)}`);
ok('explain turn makes exactly 1 provider call (one direct answer, no loop)', () => {
  assert.equal(providerCalls.length, 1, `expected 1 provider call, got ${String(providerCalls.length)}`);
});
ok('explain turn never starts the agent loop (zero key_active)', () => {
  assert.equal(explainKeyActive.length, 0, `expected 0 key_active, got ${String(explainKeyActive.length)}`);
});
ok('explain turn reports apiCalls == 1 and a non-Hydrogen model', () => {
  assert.ok(explainDone, 'expected a done event');
  assert.equal(asNumber(explainDone.apiCalls), 1, `expected apiCalls 1, got ${String(asNumber(explainDone.apiCalls))}`);
  const model = asString(explainDone.model);
  assert.ok(model && !model.includes('hydrogen'),
    `expected a cheap model, got ${model}`);
});
ok('explain turn answers with the direct text', () => {
  assert.ok(explainDone, 'expected a done event');
  assert.ok(asString(explainDone.fullText).includes('Stub answer'), 'done fullText must carry the direct answer');
});

console.log('end-to-end build turn ("build a landing page for a bakery", stubbed provider):');
providerCalls.length = 0;
const buildEvents = await runTurn('step7-proof-build', 'build a landing page for a bakery');
const buildKeyActive = buildEvents.filter((e) => e.type === 'key_active');
console.log(`  provider model calls: ${String(providerCalls.length)}, key_active: ${String(buildKeyActive.length)}`);
ok('build turn still enters the agent loop (key_active events emitted)', () => {
  assert.ok(buildKeyActive.length >= 1, `expected >= 1 key_active, got ${String(buildKeyActive.length)}`);
});
ok('build turn still makes provider calls from the loop', () => {
  assert.ok(providerCalls.length >= 1, `expected loop provider calls, got ${String(providerCalls.length)}`);
});

globalThis.fetch = realFetch;
console.log(`\nEXPLAIN-ROUTING PROOF (STEP 7): ${String(passed)} checks passed, 0 failed.`);
