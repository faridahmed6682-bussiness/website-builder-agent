// Step 6 (P0) proof — mocks/stubs ONLY, no real API keys, no network.
// Run: npx tsx scripts/casual-failure-proof.mts
// Proves:
//  1. A failing CASUAL turn ("hi") ends with a short friendly Bengali error
//     and makes ZERO further model calls after the casual answer fails —
//     no fall-through into the agent retry loop (no key_active events,
//     no "Routing via" actions, provider-call count frozen once the error
//     event is emitted).
//  2. A failing TASK turn still retries normally — the agent loop runs
//     (key_active events emitted, pool attempts made) and only then fails.
import assert from 'node:assert';
import type { KeyConfig } from '../server/agent/apiOrchestrator.ts';
import { asString, fetchInputUrl, makeSseSink, parseJsonObject } from './proof-helpers.ts';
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
const ISOLATED_CWD = await fs.mkdtemp(path.join(os.tmpdir(), 'casual-failure-proof-'));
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

const providerCalls: Array<{ url: string; model?: string }> = [];

// --- Global fetch stub: every provider call fails --------------------------
const realFetch = globalThis.fetch;
globalThis.fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = fetchInputUrl(input);
  const body = typeof init?.body === 'string' ? parseJsonObject(init.body) : null;

  // Catalog discovery (router + chain verification).
  if (url.startsWith('https://generativelanguage.googleapis.com/v1beta/models?')) {
    return Promise.resolve(new Response(JSON.stringify({ models: [
      { name: 'models/gemini-4-hydrogen', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.1-flash-lite', supportedGenerationMethods: ['generateContent'] },
    ] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  if (url === 'https://openrouter.ai/api/v1/models') {
    return Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }

  // Every real model call fails (500) — the casual answer AND the loop.
  if (/generativelanguage\.googleapis\.com|api\.groq\.com|openrouter\.ai/.test(url)) {
    const model = body !== null && typeof body.model === 'string' ? body.model : undefined;
    providerCalls.push({ url, model });
    return Promise.resolve(new Response(JSON.stringify({ error: { message: 'Simulated provider outage', code: 500 } }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }));
  }
  return Promise.reject(new Error('Unexpected fetch: ' + url));
};

const { handleOrchestratedChat } = await import('../server/agent/apiOrchestrator.ts');
const { registerPairing } = await import('../server/agent/pairingRegistry.ts');
registerPairing('casual-proof-owner');

const fakeKey: KeyConfig = {
  id: 'fake-gemini-1',
  provider: 'gemini',
  name: 'Fake Gemini',
  apiKey: 'AIzaFAKEKEYONE',
  model: 'gemini-3.1-flash-lite',
  isActive: true,
  rpmLimit: 60,
};

type Captured = { events: Array<Record<string, unknown>>; callsAtError: number | null };

function runTurn(sessionId: string, text: string): Promise<Captured> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error(`turn "${text}" timed out after 180s`)); }, 180_000);
    let callsAtError: number | null = null;
    const sink = makeSseSink(
      () => { clearTimeout(timer); resolve({ events: sink.events, callsAtError }); },
      (ev) => {
        if (ev.type === 'error' && callsAtError === null) {
          callsAtError = providerCalls.length;
        }
      },
    );
    handleOrchestratedChat(
      {
        messages: [{ role: 'user', parts: [{ text }] }],
        userKeys: [fakeKey],
        pairingId: 'casual-proof-owner',
        sessionId,
      },
      sink.res,
    ).catch((err: unknown) => {
      clearTimeout(timer);
      reject(err instanceof Error ? err : new Error('turn failed'));
    });
  });
}

let passed = 0;
const ok = (name: string, fn: () => void) => { fn(); passed++; console.log(`  PASS ${name}`); };

// 1. Failing casual turn ------------------------------------------------------
console.log('casual turn ("hi", all providers failing):');
const casual = await runTurn('step6-proof-casual', 'hi');
const casualErrors = casual.events.filter((e) => e.type === 'error');
const casualKeyActive = casual.events.filter((e) => e.type === 'key_active');
const casualRouting = casual.events.filter((e) => e.type === 'action' && /Routing via/.test(asString(e.action)));
console.log(`  events: ${casual.events.map((e) => asString(e.type)).join(', ')}`);
console.log(`  provider model calls total: ${String(providerCalls.length)} (chatOnce's own cheap-chain walk)`);
console.log(`  provider calls at error event: ${String(casual.callsAtError)}, at end: ${String(providerCalls.length)}`);
ok('casual failure ends with the friendly Bengali error, not a raw rotation error', () => {
  assert.equal(casualErrors.length, 1, `expected exactly 1 error event, got ${String(casualErrors.length)}`);
  assert.ok(asString(casualErrors[0].error).includes('দুঃখিত'), 'error must be Bengali-first');
  assert.ok(asString(casualErrors[0].error).includes('Keys ট্যাবে'), 'error must point at the Keys tab');
});
ok('no fall-through: zero key_active events (agent loop never started)', () => {
  assert.equal(casualKeyActive.length, 0, `expected 0 key_active, got ${String(casualKeyActive.length)}`);
  assert.equal(casualRouting.length, 0, `expected 0 "Routing via" actions, got ${String(casualRouting.length)}`);
});
ok('no fall-through: zero provider calls after the casual error event', () => {
  assert.notEqual(casual.callsAtError, null, 'an error event must have been emitted');
  assert.equal(providerCalls.length, casual.callsAtError,
    `expected no calls after the error event (${String(casual.callsAtError)}), got ${String(providerCalls.length)}`);
});

// 2. Failing task turn still retries ------------------------------------------
console.log('task turn ("build a landing page for a bakery", all providers failing):');
providerCalls.length = 0;
const task = await runTurn('step6-proof-task', 'build a landing page for a bakery');
const taskKeyActive = task.events.filter((e) => e.type === 'key_active');
const taskErrors = task.events.filter((e) => e.type === 'error');
console.log(`  key_active events: ${String(taskKeyActive.length)}, provider model calls: ${String(providerCalls.length)}`);
console.log(`  events: ${task.events.map((e) => asString(e.type)).join(', ')}`);
ok('task turn still enters the agent loop (key_active events emitted)', () => {
  assert.ok(taskKeyActive.length >= 1, `expected >= 1 key_active, got ${String(taskKeyActive.length)}`);
});
ok('task turn still retries (provider calls made by the loop)', () => {
  assert.ok(providerCalls.length >= 1, `expected loop provider calls, got ${String(providerCalls.length)}`);
});
ok('task turn ends with an error event after the loop exhausts', () => {
  assert.ok(taskErrors.length >= 1, 'expected an error event at the end of the failed task turn');
});

globalThis.fetch = realFetch;
console.log(`\nCASUAL-FAILURE PROOF (STEP 6): ${String(passed)} checks passed, 0 failed.`);
