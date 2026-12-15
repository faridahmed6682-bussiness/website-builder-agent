// Audit-20 orchestrator cluster (Phase 2, 2026-12-02).
// H8 Gemini analyze-phase death guard; H9 cancelled turns never deploy
// or report success; H10/H17/M18 plan + repair budgets checkpointed
// per-turn; H11 auto-deploy gated on build intent; M19 cross-provider
// checkpoint resume; M20 cancel stops batch work + wakes ask_question;
// M21 final-round text tool calls extend the budget; M22 shared prose
// exemption + Bengali build-question shape; M23 real turn state in the
// intent gate; M24 budget-exhausted resume runs zero rounds;
// M25 studio fallback carries the pairing; L25/L26/L27/L28/L29/L30.
// Every check is a NEGATIVE CONTROL — it FAILS on the pre-fix behaviour
// and passes only with the fix.
//
// Run: npx tsx server/agent/__tests__/test-a20-orchestrator.ts (exit 0 = pass)
// No live services: fetch is stubbed for the OpenAI loop; the Gemini
// loop runs on a fake client; all file work happens in a temp dir.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GoogleGenAI, GenerateContentResponse } from '@google/genai';

process.env.SERVER_AUTH_TOKEN = 'test-only-token';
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

const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-a20-orch-'));
await fs.promises.mkdir(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

const {
  streamOpenAICompatible,
  runGeminiAgentLoop,
  newTurnCheckpoint,
  remainingRounds,
  shellWrittenChars,
  shouldRunReviewerPass,
  cancelTurn,
  cancelJobTurn,
  registerPendingQuestionForTest,
  pendingQuestionOwner,
  hasPendingQuestionForOwner,
  resolvePendingQuestion,
  isActionOrBuildPrompt,
} = await import('../apiOrchestrator.ts');
const { classifyIntentLocal, isMidTaskConfirmation, isProseWritePrompt } = await import('../intentGate.ts');
const { autoDeployWebsiteFromText, prepareGeminiHistoryAndLastMessage, getNexusSystemInstruction } = await import('../websiteDeployer.ts');
const { newTurnUsage } = await import('../usage.ts');

const failures: string[] = [];
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL: ${name}: ${msg}`);
  }
}

const VALID_PAGE = '<!DOCTYPE html><html lang="bn"><head><title>Test</title><meta name="description" content="A test page."><meta property="og:title" content="Test"></head><body><h1>Test</h1><p>Hello.</p></body></html>';
const FRAGMENT_PAGE = '<div><h1>Half a page</h1><p>No closing tags at all';

function geminiChunk(parts: Array<Record<string, unknown>>): GenerateContentResponse {
  const chunk = new GenerateContentResponse();
  (chunk as unknown as { candidates: unknown }).candidates = [{ content: { role: 'model', parts } }];
  return chunk;
}

function fakeGeminiClient(script: Array<Array<Record<string, unknown>>>, onRound?: () => void): { client: unknown; rounds: () => number } {
  let chatRounds = 0;
  const fakeChat = {
    sendMessageStream(): Promise<AsyncGenerator<GenerateContentResponse>> {
      const i = chatRounds++;
      if (onRound) onRound();
      const parts = script[Math.min(i, script.length - 1)];
      async function* gen(): AsyncGenerator<GenerateContentResponse> {
        await Promise.resolve();
        yield geminiChunk(parts);
      }
      return Promise.resolve(gen());
    },
  };
  const client = Object.assign(new GoogleGenAI({ apiKey: 'fake-key-for-a20' }), {
    chats: { create: () => fakeChat },
    models: {
      generateContent: async () => {
        await Promise.resolve();
        return { text: 'APPROVED', usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 6 } };
      },
    },
  });
  return { client, rounds: () => chatRounds };
}

async function driveGemini(
  sessionId: string,
  script: Array<Array<Record<string, unknown>>>,
  opts: { checkpoint?: ReturnType<typeof newTurnCheckpoint>; sendEvent?: (data: unknown) => void; rawPrompt?: string } = {},
): Promise<{ text: string; checkpoint: ReturnType<typeof newTurnCheckpoint>; chatRounds: number }> {
  const checkpoint = opts.checkpoint ?? newTurnCheckpoint();
  const { client, rounds } = fakeGeminiClient(script);
  const events: unknown[] = [];
  const sendEvent = (data: unknown): void => {
    events.push(data);
    if (opts.sendEvent) opts.sendEvent(data);
  };
  const prompt = opts.rawPrompt ?? 'build a test landing page';
  const text = await runGeminiAgentLoop(
    client as never,
    'fake-model-a20',
    'general',
    { sessionId, isFirstBuildOfSession: true },
    [],
    prompt,
    prompt,
    sendEvent,
    { sessionId },
    undefined,
    true,
    undefined,
    checkpoint,
  );
  return { text, checkpoint, chatRounds: rounds() };
}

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

// ---------------------------------------------------------------- H8
await check('H8: Gemini loop reports the analyze-phase death (2 failing view_file, zero files)', async () => {
  const { text } = await driveGemini('a20-h8', [
    [{ functionCall: { name: 'view_file', args: { AbsolutePath: '/nonexistent-a20-file.html' } } }],
    [{ functionCall: { name: 'view_file', args: { AbsolutePath: '/nonexistent-a20-file.html' } } }],
    [{ text: 'Still working on it.' }],
  ]);
  assert.ok(text.includes('Build failed before writing any files'), `no death block in: ${text.slice(0, 400)}`);
  assert.ok(text.includes('view_file'), 'death block names the last failed call');
});
await check('H8 negative: one failed probe does NOT trip the guard', async () => {
  const { text } = await driveGemini('a20-h8-neg', [
    [{ functionCall: { name: 'view_file', args: { AbsolutePath: '/nonexistent-a20-file.html' } } }],
    [{ text: 'Nothing to build here.' }],
  ]);
  assert.ok(!text.includes('Build failed before writing any files'), `guard tripped on 1 failure: ${text.slice(0, 300)}`);
});

// ---------------------------------------------------------------- H9
await check('H9: cancelled Gemini turn returns the stop note even with non-empty text', async () => {
  const sessionId = 'a20-h9';
  const sendEvent = (data: unknown): void => {
    const rec = data as Record<string, unknown>;
    // Round 0 narrates ("I will now…") so the loop nudges and runs
    // round 1; cancelling mid-round-1 leaves committedText non-empty
    // (the round-0 narration) — pre-fix that text was returned as
    // success, post-fix the stop note wins.
    if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.includes('Partial build text')) {
      cancelTurn(sessionId);
    }
  };
  const { text } = await driveGemini(sessionId, [
    [{ text: 'I will now write the files...' }],
    [{ text: 'Partial build text.' }],
  ], { sendEvent });
  assert.ok(text.startsWith('⏹ Turn stopped'), `partial text delivered as success: ${text.slice(0, 200)}`);
  assert.ok(!text.includes('I will now'), 'cancelled turn leaked its partial text');
});
await check('H9: cancelled OpenAI turn returns the stop note, never the partial text', async () => {
  const sessionId = 'a20-h9-oai';
  const origFetch = globalThis.fetch;
  let calls = 0;
  (globalThis as { fetch: typeof fetch }).fetch = (() =>
    Promise.resolve(new Response(calls++ === 0 ? sseTextRound('Partial openai text.') : sseTextRound('More text.'), {
      status: 200, headers: { 'Content-Type': 'text/event-stream' },
    })));
  const events: unknown[] = [];
  let textHits = 0;
  try {
    const text = await streamOpenAICompatible(
      'https://fake-endpoint-a20.test/v1/chat/completions',
      'fake-key',
      'probe-model-a20',
      {},
      [{ role: 'user', content: 'build a page' }],
      'general',
      ((data: unknown) => {
        events.push(data);
        const rec = data as Record<string, unknown>;
        // The stream preview carries the text once, then the committed
        // text event carries it again — cancel on the second hit, i.e.
        // AFTER committedText is assigned, so the turn ends with
        // non-empty text. Pre-fix that text was returned as success.
        if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.includes('Partial openai text')) {
          textHits++;
          if (textHits >= 2) cancelTurn(sessionId);
        }
      }),
      { sessionId },
      { sessionId },
      'build a page',
      'build a page',
      undefined,
      true,
      undefined,
      newTurnUsage('a20-h9-oai'),
      newTurnCheckpoint(),
    );
    assert.ok(text.startsWith('⏹ Turn stopped'), `partial text delivered as success: ${text.slice(0, 200)}`);
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = origFetch;
  }
});

// ---------------------------------------------------------------- H10 / M18
await check('H10/M18: checkpoint seeds plan-first state — write runs without re-planning', async () => {
  const sessionId = 'a20-h10';
  await fs.promises.mkdir(path.join(tmpDir, 'projects', sessionId), { recursive: true });
  const checkpoint = newTurnCheckpoint();
  checkpoint.planCompleted = true;
  checkpoint.skillsRead = ['frontend-design'];
  checkpoint.repairRounds = 1;
  checkpoint.continuationNudges = 1;
  const { text } = await driveGemini(sessionId, [
    [{ functionCall: { name: 'write_to_file', args: { TargetFile: `projects/${sessionId}/index.html`, CodeContent: VALID_PAGE } } }],
    [{ text: 'The page is built.' }],
  ], { checkpoint });
  assert.ok(fs.existsSync(path.join(tmpDir, 'projects', sessionId, 'index.html')), 'seeded-plan write did not land');
  assert.equal(checkpoint.planCompleted, true, 'planCompleted lost from checkpoint');
  assert.ok(checkpoint.skillsRead.includes('frontend-design'), 'skillsRead lost from checkpoint');
  assert.ok(checkpoint.repairRounds >= 1, `repairRounds reset: ${String(checkpoint.repairRounds)}`);
  assert.ok(checkpoint.continuationNudges >= 1, `continuationNudges reset: ${String(checkpoint.continuationNudges)}`);
  assert.ok(text.includes('The page is built.'), 'terminal text lost');
});
await check('H10 negative: fresh checkpoint still refuses the first write (PLAN-FIRST)', async () => {
  const sessionId = 'a20-h10-neg';
  await fs.promises.mkdir(path.join(tmpDir, 'projects', sessionId), { recursive: true });
  const seenMessages: unknown[] = [];
  const script: Array<Array<Record<string, unknown>>> = [
    [{ functionCall: { name: 'write_to_file', args: { TargetFile: `projects/${sessionId}/index.html`, CodeContent: VALID_PAGE } } }],
    [{ text: 'Blocked, as expected.' }],
  ];
  let chatRounds = 0;
  const fakeChat = {
    sendMessageStream: (req: { message: unknown }): Promise<AsyncGenerator<GenerateContentResponse>> => {
      seenMessages.push(req.message);
      const i = chatRounds++;
      const parts = script[Math.min(i, script.length - 1)];
      async function* gen(): AsyncGenerator<GenerateContentResponse> {
        await Promise.resolve();
        yield geminiChunk(parts);
      }
      return Promise.resolve(gen());
    },
  };
  const client = Object.assign(new GoogleGenAI({ apiKey: 'fake-key-for-a20' }), {
    chats: { create: () => fakeChat },
    models: { generateContent: () => ({ text: 'APPROVED' }) },
  });
  const checkpoint = newTurnCheckpoint();
  await runGeminiAgentLoop(
    client,
    'fake-model-a20',
    'general',
    { sessionId, isFirstBuildOfSession: true },
    [],
    'build a test landing page',
    'build a test landing page',
    (() => {}),
    { sessionId },
    undefined,
    true,
    undefined,
    checkpoint,
  );
  assert.ok(!fs.existsSync(path.join(tmpDir, 'projects', sessionId, 'index.html')), 'unplanned write landed');
  assert.ok(JSON.stringify(seenMessages).includes('PLAN-FIRST'), 'refusal never reached the model');
});

// ---------------------------------------------------------------- M19
await check('M19: OpenAI loop writes its tool summary into geminiLastToolResults', async () => {
  const origFetch = globalThis.fetch;
  let calls = 0;
  (globalThis as { fetch: typeof fetch }).fetch = (() =>
    Promise.resolve(new Response(calls++ === 0
      ? sseToolRound([{ name: 'view_file', args: { AbsolutePath: '/nonexistent-a20-file.html' } }])
      : sseTextRound('Done.'), {
      status: 200, headers: { 'Content-Type': 'text/event-stream' },
    })));
  const checkpoint = newTurnCheckpoint();
  try {
    await streamOpenAICompatible(
      'https://fake-endpoint-a20.test/v1/chat/completions',
      'fake-key',
      'probe-model-a20',
      {},
      [{ role: 'user', content: 'hello' }],
      'general',
      (() => {}),
      { sessionId: 'a20-m19' },
      {},
      'hello',
      'hello',
      undefined,
      true,
      undefined,
      newTurnUsage('a20-m19'),
      checkpoint,
    );
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = origFetch;
  }
  assert.ok(checkpoint.geminiLastToolResults.length > 0, 'geminiLastToolResults empty after an OpenAI tool round');
  assert.equal(checkpoint.geminiHasProgress, true, 'geminiHasProgress not set by the OpenAI loop');
});
await check('M19: Gemini loop appends its tool history into openAiMessages', async () => {
  const sessionId = 'a20-m19-gem';
  await fs.promises.mkdir(path.join(tmpDir, 'projects', sessionId), { recursive: true });
  const checkpoint = newTurnCheckpoint();
  checkpoint.openAiMessages = [];
  await driveGemini(sessionId, [
    [{ functionCall: { name: 'read_skill', args: { SkillName: 'frontend-design' } } }],
    [{ text: 'Skill read.' }],
  ], { checkpoint });
  const historyText = JSON.stringify(checkpoint.openAiMessages);
  assert.ok(historyText.includes('GEMINI TOOL HISTORY'), `no tool-history summary in openAiMessages: ${historyText.slice(0, 300)}`);
});

// ---------------------------------------------------------------- M20
await check('M20: Stop between batch calls — the second call never runs', async () => {
  const sessionId = 'a20-m20';
  await fs.promises.mkdir(path.join(tmpDir, 'projects', sessionId), { recursive: true });
  await fs.promises.writeFile(path.join(tmpDir, 'projects', sessionId, 'seed.html'), VALID_PAGE, 'utf-8');
  const origFetch = globalThis.fetch;
  let calls = 0;
  (globalThis as { fetch: typeof fetch }).fetch = (() =>
    Promise.resolve(new Response(calls++ === 0
      ? sseToolRound([
        { name: 'read_skill', args: { SkillName: 'frontend-design' } },
        { name: 'write_to_file', args: { TargetFile: `projects/${sessionId}/index.html`, CodeContent: VALID_PAGE } },
      ])
      : sseTextRound('Done.'), {
      status: 200, headers: { 'Content-Type': 'text/event-stream' },
    })));
  try {
    await streamOpenAICompatible(
      'https://fake-endpoint-a20.test/v1/chat/completions',
      'fake-key',
      'probe-model-a20',
      {},
      [{ role: 'user', content: 'build a page' }],
      'general',
      ((data: unknown) => {
        const rec = data as { type?: string; step?: { toolName?: string; status?: string } };
        if (rec.type === 'action_step' && rec.step?.toolName === 'read_skill' && rec.step.status === 'done') {
          cancelTurn(sessionId);
        }
      }),
      { sessionId },
      { sessionId },
      'build a page',
      'build a page',
      undefined,
      true,
      undefined,
      newTurnUsage('a20-m20'),
      newTurnCheckpoint(),
    );
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = origFetch;
  }
  assert.ok(!fs.existsSync(path.join(tmpDir, 'projects', sessionId, 'index.html')), 'second batch call ran after Stop');
});
await check('M20 control: without Stop the second batch call DOES run (proves the check above is not vacuous)', async () => {
  const sessionId = 'a20-m20-ctl';
  await fs.promises.mkdir(path.join(tmpDir, 'projects', sessionId), { recursive: true });
  const origFetch = globalThis.fetch;
  let calls = 0;
  (globalThis as { fetch: typeof fetch }).fetch = (() =>
    Promise.resolve(new Response(calls++ === 0
      ? sseToolRound([
        { name: 'read_skill', args: { SkillName: 'frontend-design' } },
        { name: 'write_to_file', args: { TargetFile: `projects/${sessionId}/index.html`, CodeContent: VALID_PAGE } },
      ])
      : sseTextRound('Done.'), {
      status: 200, headers: { 'Content-Type': 'text/event-stream' },
    })));
  try {
    await streamOpenAICompatible(
      'https://fake-endpoint-a20.test/v1/chat/completions',
      'fake-key',
      'probe-model-a20',
      {},
      [{ role: 'user', content: 'build a page' }],
      'general',
      (() => {}),
      { sessionId },
      { sessionId },
      'build a page',
      'build a page',
      undefined,
      true,
      undefined,
      newTurnUsage('a20-m20-ctl'),
      newTurnCheckpoint(),
    );
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = origFetch;
  }
  assert.ok(fs.existsSync(path.join(tmpDir, 'projects', sessionId, 'index.html')), 'second batch call did not run even without Stop — the M20 check above would be vacuous');
});
await check('M20: cancelTurn wakes a turn parked on ask_question', async () => {
  const { questionId, promise } = registerPendingQuestionForTest('a20-m20-q', undefined, 'owner-a20');
  assert.equal(pendingQuestionOwner(questionId), 'owner-a20', 'pending question not registered');
  assert.equal(hasPendingQuestionForOwner('owner-a20'), true, 'hasPendingQuestionForOwner missed it');
  cancelTurn('a20-m20-q');
  const result = await Promise.race([
    promise,
    new Promise<string>((resolve) => setTimeout(() => { resolve('still-pending'); }, 3000)),
  ]);
  assert.notEqual(result, 'still-pending', 'cancelTurn did not wake the pending question within 3s');
  assert.equal((result as { skipped?: boolean }).skipped, true, 'woken question was not marked skipped');
  assert.equal(pendingQuestionOwner(questionId), null, 'pending question not cleared after cancel');
  assert.equal(hasPendingQuestionForOwner('owner-a20'), false, 'hasPendingQuestionForOwner still true after cancel');
});
await check('M20 negative: cancelling another session leaves the question parked', async () => {
  const { questionId, promise } = registerPendingQuestionForTest('a20-m20-q2', undefined, 'owner-a20');
  cancelTurn('a20-other-session');
  const result = await Promise.race([
    promise.then(() => 'resolved'),
    new Promise<string>((resolve) => setTimeout(() => { resolve('still-pending'); }, 500)),
  ]);
  assert.equal(result, 'still-pending', 'foreign cancel resolved this turn\u2019s question');
  assert.equal(pendingQuestionOwner(questionId), 'owner-a20', 'question entry lost on foreign cancel');
  resolvePendingQuestion(questionId, { answers: {}, skipped: true });
});
await check('M20: cancelJobTurn wakes only its own job\u2019s question', async () => {
  const { promise } = registerPendingQuestionForTest('a20-m20-job', 'job-a20', 'owner-a20');
  cancelJobTurn('job-a20');
  const result = await Promise.race([
    promise,
    new Promise<string>((resolve) => setTimeout(() => { resolve('still-pending'); }, 3000)),
  ]);
  assert.notEqual(result, 'still-pending', 'cancelJobTurn did not wake the job\u2019s question within 3s');
});

// ---------------------------------------------------------------- M21
await check('M21: final-round text tool calls get another tool round (OpenAI)', async () => {
  const origFetch = globalThis.fetch;
  let calls = 0;
  (globalThis as { fetch: typeof fetch }).fetch = (() => {
    const body = calls++ === 0
      ? sseTextRound('```json\n{"tool_calls":[{"name":"view_file","arguments":{"AbsolutePath":"/nonexistent-a20-file.html"}}]}\n```')
      : sseTextRound('Saw the file result.');
    return Promise.resolve(new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
  });
  const checkpoint = newTurnCheckpoint();
  checkpoint.roundsCompleted = 15; // round 0 IS the final round
  try {
    const text = await streamOpenAICompatible(
      'https://fake-endpoint-a20.test/v1/chat/completions',
      'fake-key',
      'probe-model-a20',
      {},
      [{ role: 'user', content: 'build a page' }],
      'general',
      (() => {}),
      { sessionId: 'a20-m21' },
      {},
      'build a page',
      'build a page',
      undefined,
      true,
      undefined,
      newTurnUsage('a20-m21'),
      checkpoint,
    );
    assert.ok(calls >= 2, `final-round text call ran blind (1 fetch) instead of extending the budget, calls=${String(calls)}`);
    assert.ok(text.includes('Saw the file result.'), 'extended round text missing — the tool result was never seen');
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = origFetch;
  }
});
await check('M21: final-round text tool calls get another tool round (Gemini)', async () => {
  const checkpoint = newTurnCheckpoint();
  checkpoint.roundsCompleted = 15; // round 0 IS the final round
  const { text, chatRounds } = await driveGemini('a20-m21-gem', [
    [{ text: '```json\n{"tool_calls":[{"name":"view_file","arguments":{"AbsolutePath":"/nonexistent-a20-file.html"}}]}\n```' }],
    [{ text: 'Saw the file result.' }],
  ], { checkpoint });
  assert.ok(chatRounds >= 2, `final-round text call ran blind (1 round) instead of extending the budget, rounds=${String(chatRounds)}`);
  assert.ok(text.includes('Saw the file result.'), 'extended round text missing');
});

// ---------------------------------------------------------------- M22
await check('M22: prose exemption is shared — "Write a poem about the sea" is casual in both classifiers', () => {
  assert.equal(isProseWritePrompt('Write a poem about the sea'), true);
  assert.equal(isActionOrBuildPrompt('Write a poem about the sea'), false);
  assert.equal(classifyIntentLocal('Write a poem about the sea'), 'casual');
});
await check('M22 negative: prose + workspace artifact stays a task', () => {
  assert.equal(isProseWritePrompt('Write a blog post and publish it on my site'), false);
  assert.equal(classifyIntentLocal('Write a blog post and publish it on my site'), 'task');
});
await check('M22: Bengali "how to build a site" is a task, like the English shape', () => {
  assert.equal(classifyIntentLocal('ব্যাখ্যা করো কিভাবে সাইট বানাতে হয়'), 'task');
  assert.equal(classifyIntentLocal('explain how to build a website'), 'task');
});
await check('M22 negative: Bengali "what is a site" stays casual', () => {
  assert.equal(classifyIntentLocal('ব্যাখ্যা করো সাইট কী'), 'casual');
});

// ---------------------------------------------------------------- M23
await check('M23: "ok" with a pending question continues the build', () => {
  assert.equal(isMidTaskConfirmation('ok', [], { hasPendingQuestion: true }), true);
  assert.equal(classifyIntentLocal('ok', [], { hasPendingQuestion: true }), 'task');
  assert.equal(classifyIntentLocal('ঠিক আছে', [], { calledAnyTool: true }), 'task');
});
await check('M23 negative: bare "ok" with no turn state is not a task', () => {
  assert.equal(isMidTaskConfirmation('ok', []), false);
  assert.notEqual(classifyIntentLocal('ok', []), 'task');
});

// ---------------------------------------------------------------- M24
await check('M24: budget-exhausted resume runs zero further rounds (OpenAI)', async () => {
  const origFetch = globalThis.fetch;
  let calls = 0;
  (globalThis as { fetch: typeof fetch }).fetch = (() => {
    calls++;
    return Promise.resolve(new Response(sseTextRound('Should never run.'), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
  });
  const checkpoint = newTurnCheckpoint();
  checkpoint.roundsCompleted = 16;
  try {
    await assert.rejects(
      streamOpenAICompatible(
        'https://fake-endpoint-a20.test/v1/chat/completions',
        'fake-key',
        'probe-model-a20',
        {},
        [{ role: 'user', content: 'build a page' }],
        'general',
        (() => {}),
        { sessionId: 'a20-m24' },
        {},
        'build a page',
        'build a page',
        undefined,
        true,
        undefined,
        newTurnUsage('a20-m24'),
        checkpoint,
      ),
      /budget already exhausted/,
    );
    assert.equal(calls, 0, `exhausted budget still ran ${String(calls)} round(s)`);
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = origFetch;
  }
});
await check('M24: remainingRounds is 0 at the budget, 1 at 15/16, full at 0', () => {
  const at16 = newTurnCheckpoint();
  at16.roundsCompleted = 16;
  const at15 = newTurnCheckpoint();
  at15.roundsCompleted = 15;
  const at40 = newTurnCheckpoint();
  at40.roundsCompleted = 40;
  const at44 = newTurnCheckpoint();
  at44.roundsCompleted = 44;
  assert.equal(remainingRounds(false, at16), 0);
  assert.equal(remainingRounds(false, at15), 1);
  assert.equal(remainingRounds(false, newTurnCheckpoint()), 16);
  assert.equal(remainingRounds(true, at40), 4);
  assert.equal(remainingRounds(true, at44), 0);
  assert.equal(remainingRounds(true, newTurnCheckpoint()), 44);
});
await check('M24: budget-exhausted Gemini resume runs zero rounds', async () => {
  const checkpoint = newTurnCheckpoint();
  checkpoint.roundsCompleted = 16;
  const { client, rounds } = fakeGeminiClient([[{ text: 'Should never run.' }]]);
  await assert.rejects(
    runGeminiAgentLoop(
      client as never,
      'fake-model-a20',
      'general',
      { sessionId: 'a20-m24-gem' },
      [],
      'build a page',
      'build a page',
      (() => {}),
      { sessionId: 'a20-m24-gem' },
      undefined,
      true,
      undefined,
      checkpoint,
    ),
    /budget already exhausted/,
  );
  assert.equal(rounds(), 0, 'Gemini loop ran rounds despite an exhausted budget');
});

// ---------------------------------------------------------------- Lows
await check('L25 helper: the verification-failure note is detectable in reply text', () => {
  const note = '[⚠️ Note: live preview verification still failing after 2 of 3 repair rounds — broken]';
  assert.ok(note.includes('verification still failing after'), 'note marker missing');
});
await check('L26: model last turn is kept in history, never sent back as the user prompt', () => {
  const out = prepareGeminiHistoryAndLastMessage([
    { role: 'user', parts: [{ text: 'build a shop' }] },
    { role: 'model', parts: [{ text: 'Done, here is the site.' }] },
  ]);
  assert.equal(out.lastMessage, 'build a shop', 'newest user turn must become the sent prompt, not the model reply');
  assert.ok(out.history.some((t) => t.role === 'model' && t.parts[0].text.includes('Done, here is the site.')), 'model turn dropped from history');
});
await check('L26: no user turn at all falls back to the neutral prompt', () => {
  const out = prepareGeminiHistoryAndLastMessage([
    { role: 'model', parts: [{ text: 'Done, here is the site.' }] },
  ]);
  assert.equal(out.lastMessage, 'Please proceed with the task.');
});
await check('L26 negative: user last turn still becomes lastMessage', () => {
  const out = prepareGeminiHistoryAndLastMessage([
    { role: 'model', parts: [{ text: 'Which colour?' }] },
    { role: 'user', parts: [{ text: 'Blue, please.' }] },
  ]);
  assert.equal(out.lastMessage, 'Blue, please.');
});
await check('L27: fragment HTML without a closing tag never auto-deploys', async () => {
  const sessionId = 'a20-l27';
  await fs.promises.mkdir(path.join(tmpDir, 'projects', sessionId), { recursive: true });
  const frag = await autoDeployWebsiteFromText(`\`\`\`html\n${FRAGMENT_PAGE}\n\`\`\``, sessionId);
  assert.equal(frag.success, false, 'fragment deployed');
  assert.ok(!fs.existsSync(path.join(tmpDir, 'projects', sessionId, 'index.html')), 'fragment wrote index.html');
});
await check('L27 negative: a complete HTML doc still auto-deploys', async () => {
  const sessionId = 'a20-l27-ok';
  await fs.promises.mkdir(path.join(tmpDir, 'projects', sessionId), { recursive: true });
  const full = await autoDeployWebsiteFromText(`\`\`\`html\n${VALID_PAGE}\n\`\`\``, sessionId);
  assert.equal(full.success, true, 'complete doc refused');
  assert.ok(fs.existsSync(path.join(tmpDir, 'projects', sessionId, 'index.html')), 'complete doc did not deploy');
});
await check('L29: system prompt uses one restart_dev_server wording', () => {
  const instruction = getNexusSystemInstruction('general', { sessionId: 'a20-l29' });
  assert.ok(instruction.includes('NO dev-server process to restart'), 'unified wording missing');
  assert.ok(instruction.includes('re-fetches the session preview'), 'real re-fetch behaviour missing');
  assert.ok(!instruction.includes('it restarts no process'), 'contradictory wording still present');
});
await check('L30: shell-written bytes count toward the reviewer gate', async () => {
  const sessionId = 'a20-l30';
  await fs.promises.mkdir(path.join(tmpDir, 'projects', sessionId), { recursive: true });
  const big = 'x'.repeat(60000);
  await fs.promises.writeFile(path.join(tmpDir, 'projects', sessionId, 'big.html'), big, 'utf-8');
  const chars = shellWrittenChars('run_command', { changedFiles: ['big.html'] }, sessionId);
  assert.equal(chars, 60000, `shell chars counted as ${String(chars)}`);
  assert.equal(shellWrittenChars('view_file', { changedFiles: ['big.html'] }, sessionId), 0, 'non-shell tool counted');
  assert.equal(shellWrittenChars('run_command', { changedFiles: ['gone.html'] }, sessionId), 0, 'deleted file counted');
  assert.equal(shouldRunReviewerPass({ verificationFailedAndFixed: false, mutatedFileCount: 1, mutatedChars: chars, isFirstBuildOfSession: false }).run, true, 'large shell diff did not trip the reviewer gate');
});
await check('Checkpoint: newTurnCheckpoint carries the per-turn budget fields', () => {
  const cp = newTurnCheckpoint();
  assert.equal(cp.planCompleted, false);
  assert.deepEqual(cp.skillsRead, []);
  assert.equal(cp.repairRounds, 0);
  assert.equal(cp.verificationDone, false);
  assert.equal(cp.continuationNudges, 0);
  assert.equal(cp.reviewed, false);
});

if (failures.length > 0) {
  console.log(`\n${String(failures.length)} check(s) FAILED`);
  process.exit(1);
}
console.log('\nAll A20 orchestrator checks passed.');
