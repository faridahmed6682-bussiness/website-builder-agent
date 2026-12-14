// Step 17 (P2/F6) proof — mocks/stubs ONLY, no real API keys, no network.
// Run: npx tsx scripts/vision-intent-gate-proof.mts
// Proves:
//  1. asksAboutImage (local, no model call): messages that ask about the
//     image itself ("what's in this image?", "describe this image",
//     "is this design good?", "এই ছবিটা কেমন?") -> true; a bare greeting
//     or praise with an image ("hi", "nice pic!") -> false.
//  2. End-to-end (stubbed provider, fake key, fake image bytes): a CASUAL
//     turn with an image ("hi" + image) makes ZERO vision calls — no
//     provider request carries the image bytes — and still gets its one
//     direct cheap-model answer. A TASK turn with an image still gets its
//     vision description (a provider request carries the image bytes, and
//     the brief reaches the agent loop). A casual turn that ASKS about the
//     image ("what's in this image?") DOES get a vision call, and the
//     brief is fed to the cheap casual answer (the answer request carries
//     the brief text). A plain casual turn without an image is unchanged
//     (1 cheap call, 0 vision calls).
import assert from 'node:assert';
import type { KeyConfig } from '../server/agent/apiOrchestrator.ts';
import { asString, fetchInputUrl, makeSseSink } from './proof-helpers.ts';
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
const ISOLATED_CWD = await fs.mkdtemp(path.join(os.tmpdir(), 'vision-intent-gate-proof-'));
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
const { asksAboutImage } = await import('../server/agent/vision.ts');

let passed = 0;
const ok = (name: string, fn: () => void) => { fn(); passed++; console.log(`  PASS ${name}`); };

// 1. Local image-question check ---------------------------------------------
console.log('asksAboutImage:');
for (const q of [
  "what's in this image?",
  'describe this image',
  'is this design good?',
  'what do you think of this photo',
  'এই ছবিটা কেমন?',
  'ছবিটা দেখো',
  // R2-P1-S11-M2: deictic questions — no image noun, the pronoun is
  // the reference to the attached image.
  'what is this?',
  "what's that?",
  'describe this',
  'is this real?',
  'এইটা কী?',
  'এটা কেমন?',
  // R2-P2-S11-M2: imperative verbs, more Bengali deictics, bare shapes.
  'read this',
  'translate this',
  'এটা পড়ো',
  'ওটা কী?',
  'এটি কী?',
  'সেটা কী?',
  'এখানে কী লেখা?',
  'কী লেখা আছে?',
  'what color?',
  'explain',
  'describe it',
]) {
  ok(`asks about the image -> true: "${q}"`, () => {
    assert.equal(asksAboutImage(q), true, `expected true for "${q}"`);
  });
}
for (const q of [
  'hi',
  'nice pic!',
  'nice, this!',
  'thanks',
  'this picture is beautiful',
  'build a site like this design',
  '',
  // R2-P2-S11-L2: bare "it" / unrelated tell+this must not over-trigger.
  'what time is it?',
  'how is it going?',
  'tell me a joke, this is boring',
]) {
  ok(`does not ask about the image -> false: "${q}"`, () => {
    assert.equal(asksAboutImage(q), false, `expected false for "${q}"`);
  });
}

// 2. Intent classification of the same turns (cheap/local, no model call) ---
console.log('classifyIntentLocal:');
ok('"hi" is casual', () => { assert.equal(classifyIntentLocal('hi'), 'casual'); });
ok('"what\'s in this image?" is casual (explain-style question)', () => { assert.equal(classifyIntentLocal("what's in this image?"), 'casual'); });
ok('"describe this image" is casual', () => { assert.equal(classifyIntentLocal('describe this image'), 'casual'); });
ok('"build a landing page like this design" is a task', () => { assert.equal(classifyIntentLocal('build a landing page like this design'), 'task'); });

// 3. End-to-end through handleOrchestratedChat ------------------------------
const FAKE_IMAGE = 'FAKEIMAGEBYTES';
const VISION_BRIEF = 'STUB-VISION-BRIEF: red hero, white cards, blue buttons.';

interface ProviderCall { url: string; body: string }
const providerCalls: ProviderCall[] = [];
const visionCalls = () => providerCalls.filter((c) => c.body.includes(FAKE_IMAGE));
const briefUses = () => providerCalls.filter((c) => c.body.includes(VISION_BRIEF));

const realFetch = globalThis.fetch;
globalThis.fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = fetchInputUrl(input);
  const body = typeof init?.body === 'string' ? init.body : '';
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
    providerCalls.push({ url, body });
    // A vision call (request carries the image bytes) gets the distinctive
    // design brief; every other call gets the canned direct answer. The
    // combined Gemini + OpenAI shape is readable by either parser.
    const text = body.includes(FAKE_IMAGE)
      ? VISION_BRIEF
      : 'Stub answer: a short direct reply.';
    return Promise.resolve(new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text }] } }],
      choices: [{ message: { content: text, tool_calls: null }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  return Promise.reject(new Error('Unexpected fetch: ' + url));
};

const { handleOrchestratedChat } = await import('../server/agent/apiOrchestrator.ts');
const { registerPairing } = await import('../server/agent/pairingRegistry.ts');
registerPairing('vision-proof-owner');

const fakeKey: KeyConfig = {
  id: 'fake-gemini-1',
  provider: 'gemini',
  name: 'Fake Gemini',
  apiKey: 'AIzaFAKEKEYONE',
  model: 'gemini-3.1-flash-lite',
  isActive: true,
  rpmLimit: 60,
};

function runTurn(sessionId: string, text: string, imageBase64?: string): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error(`turn "${text}" timed out after 120s`)); }, 120_000);
    const sink = makeSseSink(() => { clearTimeout(timer); resolve(sink.events); });
    handleOrchestratedChat(
      { messages: [{ role: 'user', parts: [{ text }] }], userKeys: [fakeKey], sessionId, pairingId: 'vision-proof-owner', imageBase64, imageMime: 'image/jpeg' },
      sink.res,
    ).catch((err: unknown) => { clearTimeout(timer); reject(err instanceof Error ? err : new Error('turn failed')); });
  });
}

console.log('end-to-end casual turn with an image ("hi" + image):');
providerCalls.length = 0;
const casualImgEvents = await runTurn('step17-proof-casual-img', 'hi', FAKE_IMAGE);
const casualImgDone = casualImgEvents.find((e) => e.type === 'done');
const casualImgKeyActive = casualImgEvents.filter((e) => e.type === 'key_active');
console.log(`  provider calls: ${String(providerCalls.length)}, vision calls: ${String(visionCalls().length)}, key_active: ${String(casualImgKeyActive.length)}, done: ${JSON.stringify(casualImgDone)}`);
ok('casual + image makes ZERO vision calls (no request carries the image bytes)', () => {
  assert.equal(visionCalls().length, 0, `expected 0 vision calls, got ${String(visionCalls().length)}`);
});
ok('casual + image still gets its one direct cheap-model answer', () => {
  assert.equal(providerCalls.length, 1, `expected 1 provider call, got ${String(providerCalls.length)}`);
  assert.ok(casualImgDone, 'expected a done event');
  assert.ok(asString(casualImgDone.model) && !asString(casualImgDone.model).includes('hydrogen'),
    `expected a cheap model, got ${asString(casualImgDone.model)}`);
});
ok('casual + image never starts the agent loop (zero key_active)', () => {
  assert.equal(casualImgKeyActive.length, 0, `expected 0 key_active, got ${String(casualImgKeyActive.length)}`);
});

console.log('end-to-end task turn with an image ("build a landing page like this design" + image):');
providerCalls.length = 0;
const taskImgEvents = await runTurn('step17-proof-task-img', 'build a landing page like this design', FAKE_IMAGE);
const taskImgKeyActive = taskImgEvents.filter((e) => e.type === 'key_active');
console.log(`  provider calls: ${String(providerCalls.length)}, vision calls: ${String(visionCalls().length)}, brief uses: ${String(briefUses().length)}, key_active: ${String(taskImgKeyActive.length)}`);
ok('task + image still gets its vision description (a request carries the image bytes)', () => {
  assert.ok(visionCalls().length >= 1, `expected >= 1 vision call, got ${String(visionCalls().length)}`);
});
ok('task + image feeds the vision brief into the agent loop', () => {
  assert.ok(briefUses().length >= 1, `expected the brief in a later call, got ${String(briefUses().length)} uses`);
});
ok('task + image still enters the agent loop (key_active events emitted)', () => {
  assert.ok(taskImgKeyActive.length >= 1, `expected >= 1 key_active, got ${String(taskImgKeyActive.length)}`);
});

console.log('end-to-end image-question casual turn ("what\'s in this image?" + image):');
providerCalls.length = 0;
const askImgEvents = await runTurn('step17-proof-ask-img', "what's in this image?", FAKE_IMAGE);
const askImgDone = askImgEvents.find((e) => e.type === 'done');
console.log(`  provider calls: ${String(providerCalls.length)}, vision calls: ${String(visionCalls().length)}, brief uses: ${String(briefUses().length)}, done: ${JSON.stringify(askImgDone)}`);
ok('image question DOES get a vision call (the answer needs the image content)', () => {
  assert.equal(visionCalls().length, 1, `expected exactly 1 vision call, got ${String(visionCalls().length)}`);
});
ok('image question feeds the brief to the cheap casual answer', () => {
  assert.ok(briefUses().length >= 1, `expected the brief in the casual answer call, got ${String(briefUses().length)} uses`);
  assert.ok(askImgDone, 'expected a done event');
  assert.ok(asString(askImgDone.fullText).includes('Stub answer'), 'done fullText must carry the direct answer');
});
ok('image question costs exactly 2 provider calls (vision + one cheap answer, no loop)', () => {
  assert.equal(providerCalls.length, 2, `expected 2 provider calls, got ${String(providerCalls.length)}`);
  assert.equal(askImgEvents.filter((e) => e.type === 'key_active').length, 0, 'agent loop must not start');
});

console.log('end-to-end plain casual turn without an image ("hi", regression check):');
providerCalls.length = 0;
const casualEvents = await runTurn('step17-proof-casual', 'hi');
const casualDone = casualEvents.find((e) => e.type === 'done');
console.log(`  provider calls: ${String(providerCalls.length)}, vision calls: ${String(visionCalls().length)}`);
ok('plain casual turn is unchanged (1 cheap call, 0 vision calls)', () => {
  assert.equal(providerCalls.length, 1, `expected 1 provider call, got ${String(providerCalls.length)}`);
  assert.equal(visionCalls().length, 0, `expected 0 vision calls, got ${String(visionCalls().length)}`);
  assert.ok(casualDone, 'expected a done event');
});

globalThis.fetch = realFetch;
console.log(`\nVISION-INTENT-GATE PROOF (STEP 17): ${String(passed)} checks passed, 0 failed.`);
