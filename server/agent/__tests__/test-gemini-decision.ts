// Gemini Decision 1 (gemini-decision-1) + intent-gate fast path.
//
// Proves, with fetch stubbed (no live keys, no network):
//   (a) the request goes to POST /v1beta/decisions with model
//       gemini-decision-1 and the right shape (shared input + typed
//       questions, x-goog-api-key header, at most 2 keys — L1 rotation);
//   (b) the top-probability choice is picked from the response;
//   (c) any failure (404 / 429 / timeout / malformed / low confidence)
//       falls back to the old cheap-model classifier with identical
//       behavior — the Decision path can never change the outcome, only
//       skip the chat call when it answers confidently.
//
// Run: npx tsx server/agent/__tests__/test-gemini-decision.ts (exit 0 = pass)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'wba-decision-')));

process.env.GEMINI_API_KEYS = 'test-decision-key';
process.env.GEMINI_API_KEY = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
// Force chatOnce onto the external (stubbed) path, not the embedded router.
process.env.FREE_LLM_API_URL = 'https://router.example.test';
process.env.FREE_LLM_API_KEY = 'router-test-key';
process.env.GEMINI_DECISION_ENABLED = '';

const { decideWithGemini, topChoice, DecisionError, DECISIONS_ENDPOINT, DECISION_MODEL_ID } = await import('../decisionApi.ts');
const { clearModelUsageForTests } = await import('../modelChain.ts');
const { enableKey } = await import('../keyState.ts');
const { classifyWithDecision, classifyWithFastModel } = await import('../intentGate.ts');
const pairingReg = await import('../pairingRegistry.ts');
const OWNER_PAIRING = 'aa'.repeat(16);
pairingReg.registerPairing(OWNER_PAIRING);
const { enterTurnIdentity } = await import('../turnIdentity.ts');
enterTurnIdentity({ ownerKey: OWNER_PAIRING, isOwnerOrAdmin: true });


type FetchCall = { url: string; method?: string; headers: Record<string, string>; body: string };
const calls: FetchCall[] = [];
let decisionMode: 'ok-task' | 'ok-casual' | 'http404' | 'http429' | 'retry-then-ok' | 'hang' | 'malformed' | 'low-confidence' = 'ok-task';
let chatAnswer = 'TASK';

const realFetch = globalThis.fetch;
globalThis.fetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
  const url = String(input);
  const headers = (init?.headers ?? {}) as Record<string, string>;
  const body = typeof init?.body === 'string' ? init.body : '';
  calls.push({ url, method: init?.method, headers, body });
  if (url === DECISIONS_ENDPOINT) {
    if (decisionMode === 'hang') {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const e = new Error('The operation was aborted');
          e.name = 'AbortError';
          reject(e);
        });
      });
    }
    if (decisionMode === 'http404') return new Response('{"error":{"message":"not found"}}', { status: 404 });
    if (decisionMode === 'http429') return new Response('{"error":{"message":"quota"}}', { status: 429 });
    // L1: first Decision call 429s, the retry (second key) succeeds.
    if (decisionMode === 'retry-then-ok' && decisionCalls().length === 1) {
      return new Response('{"error":{"message":"quota"}}', { status: 429 });
    }
    if (decisionMode === 'malformed') return new Response('{"nope":true}', { status: 200 });
    // One answer per question the request asked for (decideWithGemini
    // rejects a response that omits any requested question). The intent
    // answer follows decisionMode; the other types get plausible
    // defaults so multi-question requests are answered in full.
    const req = JSON.parse(body) as { questions?: Record<string, { type?: string }> };
    const answers: Record<string, unknown> = {};
    for (const [key, q] of Object.entries(req.questions ?? {})) {
      if (key === 'intent') {
        const casual = decisionMode === 'ok-casual';
        const conf = decisionMode === 'low-confidence' ? 0.4 : casual ? 0.85 : 0.8;
        answers[key] = {
          type: 'choice',
          choice: casual ? 'casual' : 'task',
          probabilities: { casual: casual ? 0.85 : 0.2, task: casual ? 0.15 : 0.8 },
          confidence: conf,
        };
      } else if (q.type === 'noul') {
        answers[key] = { type: 'noul', noul: 0.9, confidence: 0.9 };
      } else if (q.type === 'score') {
        answers[key] = {
          type: 'score',
          score: 1.12,
          probabilities: { '0': 0.1, '1': 0.7, '2': 0.2 },
          legend: { '0': 'Low urgency.', '1': 'Medium urgency.', '2': 'High urgency.' },
          confidence: 0.7,
        };
      } else {
        answers[key] = { type: q.type ?? 'noul', confidence: 0.8 };
      }
    }
    return new Response(
      JSON.stringify({ answers, usage: { total_input_tokens: 42, total_output_tokens: 0, total_tokens: 42 } }),
      { status: 200 },
    );
  }
  // The old cheap-model classifier's chat completion (external path).
  return new Response(
    JSON.stringify({ choices: [{ message: { content: chatAnswer } }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
};

const failures: string[] = [];
let checks = 0;
function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  // R2P2 S04 L5: decideWithGemini honours the recorded park/cooldown,
  // so each check starts from a clean usage record (a failure in one
  // check must not short-circuit the next check's Decision call).
  clearModelUsageForTests(DECISION_MODEL_ID);
  return Promise.resolve()
    .then(async () => { for (const k of ['test-decision-key','test-decision-key-one','test-decision-key-two']) await enableKey('gemini', k).catch(() => undefined); })
    .then(fn)
    .catch((e: unknown) => {
      failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    });
}

function decisionCalls(): FetchCall[] {
  return calls.filter((c) => c.url === DECISIONS_ENDPOINT);
}

// 1. (a) Request shape: POST /v1beta/decisions, model gemini-decision-1,
//    x-goog-api-key header, shared input + typed questions (all 3 types).
await check('request goes to /v1beta/decisions with model + key + typed questions', async () => {
  calls.length = 0;
  decisionMode = 'ok-task';
  const result = await decideWithGemini({
    input: 'Build me a landing page',
    questions: {
      intent: {
        type: 'choice',
        instructions: 'Is this work or casual chat?',
        criteria: { casual: 'Casual chat.', task: 'Work requested.' },
      },
      is_build: {
        type: 'noul',
        instructions: 'Does the user ask to build something?',
        criteria: { true_description: 'Asks to build.', false_description: 'Does not ask to build.' },
      },
      urgency: {
        type: 'score',
        instructions: 'How urgent is this?',
        criteria: ['Low urgency.', 'Medium urgency.', 'High urgency.'],
      },
    },
  });
  assert.strictEqual(decisionCalls().length, 1, 'exactly one attempt, one key');
  const call = decisionCalls()[0];
  assert.strictEqual(call.url, DECISIONS_ENDPOINT);
  assert.strictEqual(call.method, 'POST');
  assert.strictEqual(call.headers['x-goog-api-key'], 'test-decision-key');
  const sent = JSON.parse(call.body) as Record<string, unknown>;
  assert.strictEqual(sent.model, 'gemini-decision-1');
  assert.strictEqual(sent.input, 'Build me a landing page');
  const questions = sent.questions as Record<string, { type: string; criteria?: unknown }>;
  assert.strictEqual(questions.intent.type, 'choice');
  assert.deepStrictEqual(questions.intent.criteria, { casual: 'Casual chat.', task: 'Work requested.' });
  assert.strictEqual(questions.is_build.type, 'noul');
  assert.strictEqual(questions.urgency.type, 'score');
  assert.deepStrictEqual(questions.urgency.criteria, ['Low urgency.', 'Medium urgency.', 'High urgency.']);
  // 0 output tokens in the usage block.
  assert.strictEqual(result.totalInputTokens, 42);
  assert.strictEqual(result.answers.intent.type, 'choice');
});

// 1b. (L1) A key-specific failure (429) rotates to the second key and
// succeeds — the two attempts use different keys; a 404 never rotates
// (covered by the fallback checks in section 7).
await check('L1: 429 on key 1 rotates to key 2 and succeeds', async () => {
  const saved = process.env.GEMINI_API_KEYS;
  process.env.GEMINI_API_KEYS = 'test-decision-key-one,test-decision-key-two';
  try {
    calls.length = 0;
    decisionMode = 'retry-then-ok';
    const result = await decideWithGemini({
      input: 'Build me a landing page',
      questions: {
        intent: {
          type: 'choice',
          instructions: 'Is this work or casual chat?',
          criteria: { casual: 'Casual chat.', task: 'Work requested.' },
        },
      },
    });
    assert.strictEqual(decisionCalls().length, 2, 'exactly two attempts');
    assert.strictEqual(decisionCalls()[0]?.headers['x-goog-api-key'], 'test-decision-key-one');
    assert.strictEqual(decisionCalls()[1]?.headers['x-goog-api-key'], 'test-decision-key-two');
    assert.strictEqual(result.answers.intent.choice, 'task');
  } finally {
    process.env.GEMINI_API_KEYS = saved;
  }
});

// 2. (b) Top-probability choice is picked — probabilities beat the
//    `choice` field, and a missing `choice` still resolves via probabilities.
await check('topChoice picks the highest-probability option', () => {
  assert.strictEqual(
    topChoice({ type: 'choice', choice: 'task', probabilities: { casual: 0.2, task: 0.8 }, confidence: 0.8 }),
    'task',
  );
  assert.strictEqual(
    topChoice({ type: 'choice', probabilities: { casual: 0.85, task: 0.15 }, confidence: 0.85 }),
    'casual',
  );
  assert.strictEqual(
    topChoice({ type: 'choice', choice: 'casual', probabilities: { casual: 0.1, task: 0.9 }, confidence: 0.9 }),
    'task',
  );
  assert.strictEqual(topChoice({ type: 'choice', choice: 'task', confidence: 0.8 }), 'task');
  assert.strictEqual(topChoice({ type: 'choice', confidence: 0.5 }), null);
});

// 3. classifyWithDecision returns the Decision answer when confident.
await check('classifyWithDecision returns task for a build prompt', async () => {
  decisionMode = 'ok-task';
  assert.strictEqual(await classifyWithDecision('Build me a landing page for my tea shop'), 'task');
});
await check('classifyWithDecision returns casual for a greeting', async () => {
  decisionMode = 'ok-casual';
  assert.strictEqual(await classifyWithDecision('hello, how are you?'), 'casual');
});

// 4. (c) Any Decision failure returns null — the caller falls back.
await check('classifyWithDecision returns null on HTTP 404', async () => {
  decisionMode = 'http404';
  assert.strictEqual(await classifyWithDecision('Build me a landing page'), null);
});
await check('classifyWithDecision returns null on HTTP 429', async () => {
  decisionMode = 'http429';
  assert.strictEqual(await classifyWithDecision('Build me a landing page'), null);
});
await check('classifyWithDecision returns null on malformed response', async () => {
  decisionMode = 'malformed';
  assert.strictEqual(await classifyWithDecision('Build me a landing page'), null);
});
await check('classifyWithDecision returns null on low confidence', async () => {
  decisionMode = 'low-confidence';
  assert.strictEqual(await classifyWithDecision('Build me a landing page'), null);
});
await check('decideWithGemini throws typed DecisionError with status on HTTP 404', async () => {
  decisionMode = 'http404';
  let caught: unknown;
  try {
    await decideWithGemini({
      input: 'x',
      questions: { q: { type: 'noul', instructions: 'Is this a test?' } },
    });
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof DecisionError);
  assert.strictEqual(caught.status, 404);
});
await check('decideWithGemini throws DecisionError on timeout', async () => {
  decisionMode = 'hang';
  let caught: unknown;
  try {
    await decideWithGemini({
      input: 'x',
      questions: { q: { type: 'noul', instructions: 'Is this a test?' } },
      timeoutMs: 50,
    });
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof DecisionError);
  assert.match((caught as Error).message, /timed out/);
});

// 5. Client-side validation fails before any network call.
await check('decideWithGemini rejects 0 questions without fetching', async () => {
  calls.length = 0;
  decisionMode = 'ok-task';
  await assert.rejects(
    decideWithGemini({ input: 'x', questions: {} }),
    /at least one question/,
  );
  assert.strictEqual(decisionCalls().length, 0);
});
await check('decideWithGemini rejects >1000 questions without fetching', async () => {
  calls.length = 0;
  const questions: Record<string, { type: 'noul'; instructions: string }> = {};
  for (let i = 0; i < 1001; i++) questions[`q${String(i)}`] = { type: 'noul', instructions: 'Is this a test?' };
  await assert.rejects(decideWithGemini({ input: 'x', questions }), /at most 1000/);
  assert.strictEqual(decisionCalls().length, 0);
});
await check('decideWithGemini rejects a choice question with <2 options', async () => {
  await assert.rejects(
    decideWithGemini({
      input: 'x',
      questions: { q: { type: 'choice', instructions: 'Pick one.', criteria: { only: 'The only option.' } } },
    }),
    /2-255/,
  );
});

// 6. No key configured -> typed error, no fetch.
await check('decideWithGemini throws when no Gemini key is configured', async () => {
  const saved = process.env.GEMINI_API_KEYS;
  process.env.GEMINI_API_KEYS = '';
  process.env.GEMINI_API_KEY = '';
  try {
    await assert.rejects(
      decideWithGemini({ input: 'x', questions: { q: { type: 'noul', instructions: 'Is this a test?' } } }),
      /no Gemini API key/,
    );
  } finally {
    process.env.GEMINI_API_KEYS = saved;
  }
});

// 7. (c) classifyWithFastModel falls back to the OLD classifier with
//     identical behavior when Decision 1 fails — the chat completion's
//     answer is what comes back, Decision or no Decision.
await check('fallback on 404: old classifier answer (CASUAL) is returned', async () => {
  decisionMode = 'http404';
  chatAnswer = 'CASUAL';
  assert.strictEqual(await classifyWithFastModel('some unclear message'), 'casual');
});
await check('fallback on 429: old classifier answer (TASK) is returned', async () => {
  decisionMode = 'http429';
  chatAnswer = 'TASK';
  assert.strictEqual(await classifyWithFastModel('some unclear message'), 'task');
});
await check('fallback on timeout: old classifier answer is returned', async () => {
  decisionMode = 'hang';
  chatAnswer = 'CASUAL';
  // classifyWithDecision waits the full 3 s Decision timeout, then the
  // cheap-model classifier answers — same as before Decision existed.
  assert.strictEqual(await classifyWithFastModel('some unclear message'), 'casual');
});
await check('fallback on low confidence: old classifier decides', async () => {
  decisionMode = 'low-confidence';
  chatAnswer = 'TASK';
  assert.strictEqual(await classifyWithFastModel('some unclear message'), 'task');
});

// 8. When Decision answers confidently, the chat classifier is never called.
await check('confident Decision answer skips the chat call entirely', async () => {
  calls.length = 0;
  decisionMode = 'ok-task';
  chatAnswer = 'CASUAL'; // would flip the answer if it ran — it must not run
  assert.strictEqual(await classifyWithFastModel('Build me a landing page'), 'task');
  assert.strictEqual(decisionCalls().length, 1);
  assert.strictEqual(calls.filter((c) => c.url.includes('/chat/completions')).length, 0);
});

// 9. Kill-switch: GEMINI_DECISION_ENABLED=0 disables the fast path.
await check('GEMINI_DECISION_ENABLED=0 disables Decision, old classifier runs', async () => {
  calls.length = 0;
  process.env.GEMINI_DECISION_ENABLED = '0';
  try {
    decisionMode = 'ok-task';
    chatAnswer = 'CASUAL';
    assert.strictEqual(await classifyWithDecision('Build me a landing page'), null);
    assert.strictEqual(decisionCalls().length, 0);
    assert.strictEqual(await classifyWithFastModel('some unclear message'), 'casual');
  } finally {
    process.env.GEMINI_DECISION_ENABLED = '';
  }
});

// 10. R2P1 L2: a key-pool read failure throws a DecisionError carrying
// the pool code — never a raw coded error escaping the documented
// contract. The fake Firestore throws on every pool-doc read (the
// pool branch runs even with env keys present: a failed pool read is
// not an empty pool).
await check('R2P1 L2: key-pool read failure throws DecisionError with KEY_POOL_READ_FAILED code', async () => {
  const { setUserKeyPoolsCloudHandleForTests } = await import('../userKeyPools.ts');
  const UID = 'firebase-uid-test-decision-0000000000000001';
  const failingDb = {
    collection: () => ({
      doc: () => ({
        collection: () => ({
          doc: () => ({
            get: async (): Promise<never> => {
              throw new Error('Firestore unavailable (test double)');
            },
          }),
        }),
      }),
    }),
  };
  setUserKeyPoolsCloudHandleForTests({ db: failingDb as never, uid: UID } as never);
  try {
    calls.length = 0;
    let caught: unknown;
    try {
      await decideWithGemini({
        input: 'x',
        questions: { q: { type: 'noul', instructions: 'Is this a test?' } },
        googleSub: UID,
      });
    } catch (e) {
      caught = e;
    }
    assert.ok(caught instanceof DecisionError, `must throw DecisionError, got: ${caught instanceof Error ? caught.message : String(caught)}`);
    assert.equal((caught as InstanceType<typeof DecisionError>).code, 'KEY_POOL_READ_FAILED');
    assert.match((caught as Error).message, /key pool read failed/i);
    assert.strictEqual(decisionCalls().length, 0, 'no Decisions API call may happen when the pool read fails');
  } finally {
    setUserKeyPoolsCloudHandleForTests(null);
  }
});

globalThis.fetch = realFetch;

if (failures.length) {
  console.error(`FAIL (${String(failures.length)}/${String(checks)}):\n- ${failures.join('\n- ')}`);
  process.exit(1);
}
console.log(`PASS: test-gemini-decision ${String(checks)}/${String(checks)}`);
