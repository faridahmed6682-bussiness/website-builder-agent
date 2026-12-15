// Round-1 fix cluster F4 — regression tests for the verify/planner +
// model-chain + matrix/templates + deploy fixes.
// Run: npx tsx server/agent/__tests__/test-r1-verify-deploy.ts (exit 0 = pass)
// No live services: global fetch is stubbed per section; the Gemini-loop
// section serves its temp session dir through the same stub. Every check
// is a NEGATIVE CONTROL — it FAILS on the pre-fix behaviour and passes
// only with the fix.
//
//   F-01  BUILD_CHANGE_RE: "explain what a list/test/design is" is
//         casual, not a task (the old unbounded verbs burned a full
//         16-round agent loop on an explain question).
//   F-02  tool-call rounds are metered: a round that returns tool calls
//         records its provider-reported usage before the continue.
//   F-03  the Gemini loop runs the conditional STEP-8 reviewer pass
//         (was OpenAI-only) and accumulates mutatedChars.
//   F-05  plan-first enforces the mandatory frontend-design read for
//         front-end builds (a write before read_skill('frontend-design')
//         is refused; after it, it runs).
//   S06 F-01  move refuses whole-directory moves outside projects/ and
//         any moved directory containing a secret file.
//   S06 F-02  the real shop/blog/business template files pass
//         verify_live_preview checkAllPages as-is.
//   S02 H1  service re-attach matches by name + repo + branch — a
//         same-name service from another repo is never re-attached.
//   S02 M2  repo "owner/repo/extra" is rejected, never silently
//         truncated to "owner/repo".
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GoogleGenAI, GenerateContentResponse } from '@google/genai';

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

const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-r1-verify-deploy-'));
await fs.promises.mkdir(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

const { classifyIntentLocal } = await import('../intentGate.ts');
const {
  streamOpenAICompatible,
  runGeminiAgentLoop,
  runGeminiReviewerPass,
  newTurnCheckpoint,
  isFrontendBuildPrompt,
  skillNameFromArgs,
  writtenCharsForToolCall,
} = await import('../apiOrchestrator.ts');
const { newTurnUsage, usageTotals } = await import('../usage.ts');
const { executeServerTool } = await import('../geminiService.ts');
const { SHOP_FILES } = await import('../../../src/lib/shopTemplate.ts');
const { BLOG_FILES } = await import('../../../src/lib/blogTemplate.ts');
const { BUSINESS_FILES } = await import('../../../src/lib/businessTemplate.ts');
const { findRenderServiceByName, normalizeRepoRef } = await import('../renderApi.ts');
const { deployServiceDocKey, startDeploy, getDeployJob } = await import('../deployService.ts');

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

const events: unknown[] = [];
const sendEvent = (data: unknown): void => { events.push(data); };

// ---------------------------------------------------------------- (a) F-01
// Proven-live inputs: the old BUILD_CHANGE_RE matched "list"/"test"/
// "design"/"read" as substrings, so each of these explain questions
// classified as a task and burned the full agent loop.
for (const q of [
  'explain what a list is',
  'explain what a test is',
  'explain what a design is',
  'explain how to read a book',
  'explain what an account is',
  'explain what a credit is',
  'explain what research is',
  'explain what a database is',
]) {
  await check(`F-01: "${q}" is casual`, () => {
    assert.equal(classifyIntentLocal(q), 'casual');
  });
}
// And the real work stays a task.
for (const q of [
  'explain how to build a website',
  'explain and fix this code',
  'explain how to test my code',
  'design a logo for me',
  'build a shop website',
]) {
  await check(`F-01: "${q}" is still a task`, () => {
    assert.equal(classifyIntentLocal(q), 'task');
  });
}

// ---------------------------------------------------------------- (b) F-02
// Drive streamOpenAICompatible with a stubbed endpoint: round 0 returns
// a tool call + provider usage, round 1 returns terminal text + usage.
// The tool-call round's tokens must be in the ledger — on the old code
// only the terminal round was recorded (steps.length === 1).
const sseToolRound = [
  'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_x","type":"function","function":{"name":"view_file","arguments":"{\\"AbsolutePath\\":\\"/nonexistent-r1-file-xyz.html\\"}"}}]}}]}',
  'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":100,"completion_tokens":20}}',
  'data: [DONE]',
  '',
].join('\n');
const sseTextRound = [
  'data: {"choices":[{"delta":{"content":"Here are the files."}}]}',
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":200,"completion_tokens":10}}',
  'data: [DONE]',
  '',
].join('\n');
{
  const origFetch = globalThis.fetch;
  let calls = 0;
  (globalThis as { fetch: typeof fetch }).fetch = (() =>
    Promise.resolve(new Response(calls++ === 0 ? sseToolRound : sseTextRound, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    })));
  const ledger = newTurnUsage('r1-f02');
  try {
    const text = await streamOpenAICompatible(
      'https://fake-endpoint-r1.test/v1/chat/completions',
      'fake-key',
      'probe-model-r1',
      {},
      [{ role: 'user', content: 'hello' }],
      'general',
      sendEvent,
      { sessionId: 'r1-f02' },
      {},
      'hello',
      'hello',
      undefined,
      true,
      undefined,
      ledger,
      newTurnCheckpoint(),
    );
    await check('F-02: loop returns the terminal text', () => {
      assert.ok(text.includes('Here are the files.'), text.slice(0, 200));
    });
    await check('F-02: tool-call round is metered (2 steps, not 1)', () => {
      assert.equal(ledger.steps.length, 2, `steps: ${JSON.stringify(ledger.steps.map((s) => s.promptTokens))}`);
      assert.equal(ledger.steps[0].promptTokens, 100, 'tool-call round prompt tokens are the real 100');
      assert.equal(ledger.steps[0].completionTokens, 20);
      assert.equal(ledger.steps[0].estimated, false, 'tool-call round is provider-reported, not estimated');
      assert.equal(ledger.steps[1].promptTokens, 200, 'terminal round prompt tokens are the real 200');
    });
    await check('F-02: usage totals include the tool-call round', () => {
      assert.equal(usageTotals(ledger).promptTokens, 300);
    });
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = origFetch;
  }
}

// ---------------------------------------------------------------- (c) F-03
// runGeminiReviewerPass unit: exact bare "APPROVED" passes, anything
// else is findings, empty/failed is skipped (never approved).
{
  const stubClient = (text: string | null, throws = false): unknown => ({
    models: {
      generateContent: async () => {
        await Promise.resolve();
        if (throws) throw new Error('network down');
        return { text, usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 6 } };
      },
    },
  });
  await check('F-03: reviewer unit — bare APPROVED passes', async () => {
    const r = await runGeminiReviewerPass(stubClient('APPROVED') as never, 'm', 'brief');
    assert.equal(r.approved, true);
    assert.equal(r.findings, '');
  });
  await check('F-03: reviewer unit — findings are not a pass', async () => {
    const r = await runGeminiReviewerPass(stubClient('The hero heading is missing.') as never, 'm', 'brief');
    assert.equal(r.approved, false);
    assert.ok(r.findings.includes('hero heading'));
  });
  await check('F-03: reviewer unit — empty text is skipped, not approved', async () => {
    const r = await runGeminiReviewerPass(stubClient('') as never, 'm', 'brief');
    assert.equal(r.approved, false);
    assert.equal(r.skipped, true);
  });
  await check('F-03: reviewer unit — failure is skipped, not approved', async () => {
    const r = await runGeminiReviewerPass(stubClient(null, true) as never, 'm', 'brief');
    assert.equal(r.approved, false);
    assert.equal(r.skipped, true);
  });
  await check('F-03: reviewer unit — the pass is metered as kind review', async () => {
    const ledger = newTurnUsage('r1-f03');
    await runGeminiReviewerPass(stubClient('APPROVED') as never, 'm', 'brief', ledger);
    const reviewSteps = ledger.steps.filter((s) => s.kind === 'review');
    assert.equal(reviewSteps.length, 1, 'one review step recorded');
    assert.equal(reviewSteps[0].promptTokens, 40, 'review prompt tokens are provider-reported');
    assert.equal(reviewSteps[0].agent, 'reviewer');
  });
  await check('F-03: writtenCharsForToolCall counts only real writes', () => {
    assert.equal(writtenCharsForToolCall('write_to_file', { CodeContent: 'abc' }), 3);
    assert.equal(writtenCharsForToolCall('replace_file_content', { ReplacementContent: 'xy' }), 2);
    assert.equal(writtenCharsForToolCall('view_file', { AbsolutePath: 'x' }), 0);
    assert.equal(writtenCharsForToolCall('write_to_file', {}), 0);
  });
}

// ---------------------------------------------------------------- (c) F-03 loop
// Full Gemini loop: plan -> write -> text, then the hook verifies the
// live preview and runs the conditional reviewer (first build of
// session). The preview fetch is stubbed to serve the temp session
// dir by pathname, like the phase tests.
const GEMINI_SESSION = 'r1-gemini';
const VALID_PAGE = '<!DOCTYPE html><html lang="bn"><head><title>Test</title><meta name="description" content="A test page."><meta property="og:title" content="Test"></head><body><h1>Test</h1><p>Hello.</p></body></html>';
function geminiChunk(parts: Array<Record<string, unknown>>): GenerateContentResponse {
  const chunk = new GenerateContentResponse();
  (chunk as unknown as { candidates: unknown }).candidates = [{ content: { role: 'model', parts } }];
  return chunk;
}
async function driveGeminiLoop(reviewText: string): Promise<{ chatRounds: number; reviewCalls: number; text: string; ledger: ReturnType<typeof newTurnUsage> }> {
  const sessionDir = path.join(tmpDir, 'projects', GEMINI_SESSION);
  await fs.promises.mkdir(sessionDir, { recursive: true });
  // R3 merge: each drive is a fresh first build — the previous drive's
  // index.html must go, or this drive's write fails with "already
  // exists" and (R3 F-01, success-only mutation tracking) the turn is
  // correctly unmutated, so no verify/reviewer ever runs.
  await fs.promises.rm(path.join(sessionDir, 'index.html'), { force: true });
  const origFetch = globalThis.fetch;
  (globalThis as { fetch: typeof fetch }).fetch = ((url: string | URL) => {
    const u = new URL(String(url));
    if (u.pathname === '/icon.svg' || u.pathname.endsWith('/icon.svg') || u.pathname.endsWith('.svg')) {
      return Promise.resolve(new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>', { status: 200, headers: { 'content-type': 'image/svg+xml' } }));
    }
    const rel = u.pathname.replace(new RegExp(`^/projects/${GEMINI_SESSION}/`), '');
    const file = path.join(sessionDir, rel);
    if (rel !== u.pathname && fs.existsSync(file) && fs.statSync(file).isFile()) {
      const ct = file.endsWith('.svg') ? 'image/svg+xml'
        : file.endsWith('.webmanifest') ? 'application/manifest+json'
        : file.endsWith('.json') ? 'application/json'
        : file.endsWith('.js') ? 'application/javascript'
        : file.endsWith('.css') ? 'text/css'
        : 'text/html';
      return Promise.resolve(new Response(fs.readFileSync(file), { status: 200, headers: { 'content-type': ct } }));
    }
    return Promise.resolve(new Response('Not found', { status: 404 }));
  }) as typeof fetch;
  let chatRounds = 0;
  let reviewCalls = 0;
  const script: Array<Array<Record<string, unknown>>> = [
    [{ text: 'Planning the landing page.' }, { functionCall: { name: 'read_skill', args: { SkillName: 'frontend-design' } } }],
    [{ text: 'Wrote the page.' }, { functionCall: { name: 'write_to_file', args: { TargetFile: `projects/${GEMINI_SESSION}/index.html`, CodeContent: VALID_PAGE } } }],
    [{ text: 'The page is built.' }],
    [{ text: 'Fixed the hero heading.' }],
  ];
  const fakeChat = {
    sendMessageStream(): Promise<AsyncGenerator<GenerateContentResponse>> {
      const i = chatRounds++;
      const parts = script[Math.min(i, script.length - 1)];
      async function* gen(): AsyncGenerator<GenerateContentResponse> {
        await Promise.resolve();
        yield geminiChunk(parts);
      }
      return Promise.resolve(gen());
    },
  };
  const fakeClient = Object.assign(new GoogleGenAI({ apiKey: 'fake-key-for-r1' }), {
    chats: { create: () => fakeChat },
    models: {
      generateContent: async () => {
        await Promise.resolve();
        reviewCalls++;
        return { text: reviewText, usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 6 } };
      },
    },
  });
  const ledger = newTurnUsage('r1-gemini');
  try {
    const text = await runGeminiAgentLoop(
      fakeClient,
      'fake-model-r1',
      'general',
      { sessionId: GEMINI_SESSION, isFirstBuildOfSession: true },
      [],
      'build a test landing page',
      'build a test landing page',
      sendEvent,
      { sessionId: GEMINI_SESSION },
      undefined,
      true,
      ledger,
      newTurnCheckpoint(),
    );
    return { chatRounds, reviewCalls, text, ledger };
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = origFetch;
  }
}
await check('F-03: Gemini loop runs the reviewer on a first build (findings -> repair round)', async () => {
  const { chatRounds, reviewCalls, text } = await driveGeminiLoop('The hero heading is missing.');
  assert.equal(reviewCalls, 1, 'reviewer pass ran once');
  assert.equal(chatRounds, 4, `plan + write + text + repair round, got ${String(chatRounds)}`);
  assert.ok(text.includes('Fixed the hero heading.'), 'repair round text kept');
});
await check('F-03: Gemini loop reviewer APPROVED ends the turn (no repair round)', async () => {
  const { chatRounds, reviewCalls, text } = await driveGeminiLoop('APPROVED');
  assert.equal(reviewCalls, 1, 'reviewer pass ran once');
  assert.equal(chatRounds, 3, `plan + write + text, no repair round, got ${String(chatRounds)}`);
  assert.ok(text.includes('The page is built.'), text.slice(0, 200));
});
await check('F-03: Gemini loop reviewer pass is metered in the ledger', async () => {
  const { ledger } = await driveGeminiLoop('APPROVED');
  const reviewSteps = ledger.steps.filter((s) => s.kind === 'review');
  assert.equal(reviewSteps.length, 1, 'one review step in the loop ledger');
  assert.equal(reviewSteps[0].agent, 'reviewer');
});

// ---------------------------------------------------------------- (d) S06 F-01
// Directory moves: outside projects/ is refused, a directory holding a
// secret is refused even inside projects/, a clean directory inside
// projects/ still moves. The refused move must leave no copy behind
// for view_file to read.
{
  const dataDir = path.join(tmpDir, 'data');
  await fs.promises.mkdir(dataDir, { recursive: true });
  await fs.promises.writeFile(path.join(dataDir, '.env'), 'SECRET=1\n', 'utf-8');
  await fs.promises.writeFile(path.join(dataDir, 'notes.txt'), 'hello\n', 'utf-8');
  await check('S06 F-01: move of data/ outside projects/ is refused', async () => {
    const r = await executeServerTool('move', { SourcePath: 'data', DestinationPath: 'projects/moved-data' }) as Record<string, unknown>;
    assert.ok(r.error, `expected refusal, got ${JSON.stringify(r)}`);
    assert.ok(!fs.existsSync(path.join(tmpDir, 'projects', 'moved-data')), 'no moved copy exists');
    assert.ok(fs.existsSync(path.join(dataDir, '.env')), 'source untouched');
  });
  await check('S06 F-01: no moved secret copy is readable afterwards', async () => {
    const r = await executeServerTool('view_file', { AbsolutePath: 'projects/moved-data/.env' }) as Record<string, unknown>;
    assert.ok(r.error, `expected view_file to fail, got ${JSON.stringify(r)}`);
  });
  const goodDir = path.join(tmpDir, 'projects', 'r1-good');
  await fs.promises.mkdir(goodDir, { recursive: true });
  await fs.promises.writeFile(path.join(goodDir, '.env'), 'SECRET=1\n', 'utf-8');
  await check('S06 F-01: move of a projects/ dir holding a secret is refused', async () => {
    const r = await executeServerTool('move', { SourcePath: 'projects/r1-good', DestinationPath: 'projects/r1-good2' }) as Record<string, unknown>;
    assert.ok(r.error, `expected refusal, got ${JSON.stringify(r)}`);
    assert.ok(!fs.existsSync(path.join(tmpDir, 'projects', 'r1-good2')), 'no moved copy exists');
  });
  const okDir = path.join(tmpDir, 'projects', 'r1-ok');
  await fs.promises.mkdir(okDir, { recursive: true });
  await fs.promises.writeFile(path.join(okDir, 'page.html'), '<h1>hi</h1>\n', 'utf-8');
  await check('S06 F-01: a clean directory inside projects/ still moves', async () => {
    const r = await executeServerTool('move', { SourcePath: 'projects/r1-ok', DestinationPath: 'projects/r1-ok2' }) as Record<string, unknown>;
    assert.ok(!r.error, `expected success, got ${JSON.stringify(r)}`);
    assert.ok(fs.existsSync(path.join(tmpDir, 'projects', 'r1-ok2', 'page.html')), 'moved file present');
  });
}

// ---------------------------------------------------------------- (e) S06 F-02
// The REAL template files, written as-is into fresh session dirs, must
// pass verify_live_preview checkAllPages — the synthetic-HTML-only
// phase tests are why the render-blocking <head> scripts shipped.
{
  const origFetch = globalThis.fetch;
  const serveDir = (sessionId: string) => {
    const dir = path.join(tmpDir, 'projects', sessionId);
    return (url: string | URL): Promise<Response> => {
      const u = new URL(String(url));
      const rel = u.pathname.replace(new RegExp(`^/projects/${sessionId}/`), '');
      const file = path.join(dir, rel);
      if (rel !== u.pathname && fs.existsSync(file) && fs.statSync(file).isFile()) {
        // Realistic static-serving content-types (H18): a .css/.js file
        // served as text/plain would trip the content-type check.
        const ct = rel.endsWith('.html') ? 'text/html'
          : rel.endsWith('.js') ? 'text/javascript'
          : rel.endsWith('.css') ? 'text/css'
          : rel.endsWith('.png') ? 'image/png'
          : rel.endsWith('.webmanifest') ? 'application/manifest+json'
          : 'text/plain';
        return Promise.resolve(new Response(fs.readFileSync(file), { status: 200, headers: { 'content-type': ct } }));
      }
      return Promise.resolve(new Response('Not found', { status: 404 }));
    };
  };
  type VerifyRes = { ok: boolean; pages: Array<{ url: string; ok: boolean }> };
  for (const [name, files, sessionId] of [
    ['shop', SHOP_FILES, 'r1-shop'],
    ['blog', BLOG_FILES, 'r1-blog'],
    ['business', BUSINESS_FILES, 'r1-biz'],
  ] as const) {
    const dir = path.join(tmpDir, 'projects', sessionId);
    await fs.promises.mkdir(dir, { recursive: true });
    for (const f of files as Array<{ path: string; html: string }>) {
      await fs.promises.writeFile(path.join(dir, f.path), f.html, 'utf-8');
    }
    (globalThis as { fetch: typeof fetch }).fetch = serveDir(sessionId) as typeof fetch;
    try {
      const res = await executeServerTool('verify_live_preview', {
        // Pass3 C17-M2 pin: own-server loopback port only (3000 default);
        // the fetch stub serves the template dir regardless of port.
        targetUrl: `http://localhost:3000/projects/${sessionId}/index.html`,
        checkAllPages: true,
      }) as VerifyRes;
      await check(`S06 F-02: real ${name} template files pass checkAllPages as-is`, () => {
        assert.equal(res.ok, true, `verify failed: ${JSON.stringify(res.pages)}`);
        assert.ok(res.pages.length >= 4, `expected >= 4 pages, got ${String(res.pages.length)}`);
        assert.ok(res.pages.every((p) => p.ok), 'every page ok');
      });
    } finally {
      (globalThis as { fetch: typeof fetch }).fetch = origFetch;
    }
  }
}

// ---------------------------------------------------------------- (f) S02 H1
await check('S02 H1: normalizeRepoRef unifies URL/SSH/bare forms', () => {
  assert.equal(normalizeRepoRef('https://github.com/Alice/Shop.git'), 'alice/shop');
  assert.equal(normalizeRepoRef('git@github.com:alice/shop'), 'alice/shop');
  assert.equal(normalizeRepoRef('github.com/alice/shop/'), 'alice/shop');
  assert.equal(normalizeRepoRef('alice/shop'), 'alice/shop');
});
{
  const listFetch = (services: unknown[]): typeof fetch => (() =>
    Promise.resolve(new Response(JSON.stringify(services.map((s) => ({ service: s }))), { status: 200 })));
  await check('S02 H1: same-name service from ANOTHER repo is NOT re-attached', async () => {
    const r = await findRenderServiceByName('k', 'my-shop', { repoUrl: 'https://github.com/alice/my-shop', branch: 'main' },
      listFetch([{ id: 'srv-other', name: 'my-shop', type: 'static_site', repo: 'https://github.com/bob/my-shop', branch: 'main' }]));
    assert.equal(r, null);
  });
  await check('S02 H1: same-name service from THE repo IS re-attached (.git tolerated)', async () => {
    const r = await findRenderServiceByName('k', 'my-shop', { repoUrl: 'https://github.com/alice/my-shop', branch: 'main' },
      listFetch([{ id: 'srv-mine', name: 'my-shop', type: 'static_site', repo: 'https://github.com/alice/my-shop.git', branch: 'main' }]));
    assert.equal(r?.id, 'srv-mine');
  });
  await check('S02 H1: branch mismatch is NOT re-attached', async () => {
    const r = await findRenderServiceByName('k', 'my-shop', { repoUrl: 'https://github.com/alice/my-shop', branch: 'main' },
      listFetch([{ id: 'srv-dev', name: 'my-shop', type: 'static_site', repo: 'https://github.com/alice/my-shop', branch: 'dev' }]));
    assert.equal(r, null);
  });
  {
    // L-R2-3 (R3): a listed service with NO repo field is verified with
    // GET /v1/services/{id} before re-attaching — it no longer matches
    // by name alone (that was the R1 H1 failure mode, previously kept as
    // "legacy tolerance"). A GET that cannot confirm the repo is a miss.
    const verifyFetch = (byId: Record<string, unknown>): typeof fetch => (input: unknown) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === 'https://api.render.com/v1/services?limit=100') {
        return Promise.resolve(new Response(JSON.stringify([{ service: { id: 'srv-legacy', name: 'my-shop', type: 'static_site' } }]), { status: 200 }));
      }
      const m = url.match(/^https:\/\/api\.render\.com\/v1\/services\/([^/]+)$/);
      if (m && byId[m[1]]) {
        return Promise.resolve(new Response(JSON.stringify({ service: byId[m[1]] }), { status: 200 }));
      }
      return Promise.resolve(new Response(JSON.stringify({ message: 'not found' }), { status: 404 }));
    };
    await check('L-R2-3: a listed service with NO repo re-attaches when GET confirms the repo', async () => {
      const r = await findRenderServiceByName('k', 'my-shop', { repoUrl: 'https://github.com/alice/my-shop', branch: 'main' },
        verifyFetch({ 'srv-legacy': { id: 'srv-legacy', name: 'my-shop', type: 'static_site', repo: 'https://github.com/alice/my-shop', branch: 'main' } }));
      assert.equal(r?.id, 'srv-legacy');
    });
    await check('L-R2-3: a listed service with NO repo does NOT re-attach when GET shows a different repo', async () => {
      const r = await findRenderServiceByName('k', 'my-shop', { repoUrl: 'https://github.com/alice/my-shop', branch: 'main' },
        verifyFetch({ 'srv-legacy': { id: 'srv-legacy', name: 'my-shop', type: 'static_site', repo: 'https://github.com/bob/my-shop', branch: 'main' } }));
      assert.equal(r, null);
    });
    await check('L-R2-3: a listed service with NO repo does NOT re-attach when GET cannot confirm any repo', async () => {
      const r = await findRenderServiceByName('k', 'my-shop', { repoUrl: 'https://github.com/alice/my-shop', branch: 'main' },
        verifyFetch({ 'srv-legacy': { id: 'srv-legacy', name: 'my-shop', type: 'static_site' } }));
      assert.equal(r, null);
    });
  }
}

// ---------------------------------------------------------------- (g) S02 M2
await check('S02 M2: deployServiceDocKey rejects owner/repo/extra', () => {
  assert.throws(() => deployServiceDocKey('alice/shop/extra', 'main'), /Invalid repository name/);
  assert.equal(deployServiceDocKey('alice/shop', 'main'), deployServiceDocKey('alice/shop', 'main'));
});
await check('S02 M2: startDeploy rejects owner/repo/extra as an error job', async () => {
  const job = await startDeploy({ sessionId: 'r1-m2', repo: 'alice/shop/extra' });
  const deadline = Date.now() + 10_000;
  let done = getDeployJob(job.id);
  while (done && !['live', 'triggered', 'setup-needed', 'error'].includes(done.stage) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    done = getDeployJob(job.id);
  }
  assert.equal(done?.stage, 'error', `stage: ${String(done?.stage)}`);
  assert.ok((done?.error || '').includes('Invalid repository name'), done?.error);
});

// ---------------------------------------------------------------- (h) F-05
await check('F-05: isFrontendBuildPrompt / skillNameFromArgs helpers', () => {
  assert.equal(isFrontendBuildPrompt('build a shop website for me'), true);
  assert.equal(isFrontendBuildPrompt('build a game'), true);
  assert.equal(isFrontendBuildPrompt('what is a database?'), false);
  assert.equal(skillNameFromArgs({ SkillName: 'frontend-design' }), 'frontend-design');
  assert.equal(skillNameFromArgs({ skill: 'Frontend-Design' }), 'frontend-design');
  assert.equal(skillNameFromArgs({}), null);
});
{
  // Drive A: a front-end build write with NO prior skill read is refused.
  const origFetch = globalThis.fetch;
  const writeArgs = JSON.stringify({ TargetFile: 'projects/r1-f05/index.html', CodeContent: VALID_PAGE });
  const sseWrite = [
    `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_w","type":"function","function":{"name":"write_to_file","arguments":${JSON.stringify(writeArgs)}}}]}}]}`,
    'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":50,"completion_tokens":10}}',
    'data: [DONE]',
    '',
  ].join('\n');
  const sseDone = [
    'data: {"choices":[{"delta":{"content":"I need a plan first."}}]}',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":60,"completion_tokens":10}}',
    'data: [DONE]',
    '',
  ].join('\n');
  let calls = 0;
  (globalThis as { fetch: typeof fetch }).fetch = (() =>
    Promise.resolve(new Response(calls++ === 0 ? sseWrite : sseDone, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })));
  events.length = 0;
  try {
    await streamOpenAICompatible(
      'https://fake-endpoint-r1.test/v1/chat/completions', 'fake-key', 'probe-model-r1', {},
      [{ role: 'user', content: 'build a shop website for me' }], 'general', sendEvent,
      { sessionId: 'r1-f05' }, {}, 'build a shop website for me', 'build a shop website for me',
      undefined, true, undefined, newTurnUsage('r1-f05'), newTurnCheckpoint(),
    );
    await check('F-05: front-end write before read_skill(frontend-design) is refused', () => {
      assert.ok(events.some((e) => typeof e === 'object' && e !== null && ((e as { action?: string }).action || '').includes('Plan-first')),
        `no Plan-first event in ${JSON.stringify(events).slice(0, 500)}`);
      assert.ok(!fs.existsSync(path.join(tmpDir, 'projects', 'r1-f05', 'index.html')), 'blocked write created no file');
    });
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = origFetch;
  }
  // Drive B: read_skill('frontend-design') first, then the same write runs.
  const sseSkill = [
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_s","type":"function","function":{"name":"read_skill","arguments":"{\\"SkillName\\":\\"frontend-design\\"}"}}]}}]}',
    'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":50,"completion_tokens":10}}',
    'data: [DONE]',
    '',
  ].join('\n');
  calls = 0;
  const sessionDirB = path.join(tmpDir, 'projects', 'r1-f05');
  await fs.promises.mkdir(sessionDirB, { recursive: true });
  (globalThis as { fetch: typeof fetch }).fetch = ((url: string | URL) => {
    const u = new URL(String(url));
    if (u.pathname === '/icon.svg') {
      return Promise.resolve(new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>', { status: 200, headers: { 'content-type': 'image/svg+xml' } }));
    }
    if (u.pathname.startsWith('/projects/r1-f05/')) {
      const rel = u.pathname.replace(/^\/projects\/r1-f05\//, '');
      const file = path.join(sessionDirB, rel);
      if (fs.existsSync(file) && fs.statSync(file).isFile()) {
        return Promise.resolve(new Response(fs.readFileSync(file), { status: 200, headers: { 'content-type': 'text/html' } }));
      }
      return Promise.resolve(new Response('Not found', { status: 404 }));
    }
    const bodies = [sseSkill, sseWrite, sseDone];
    return Promise.resolve(new Response(bodies[Math.min(calls++, bodies.length - 1)], { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
  }) as typeof fetch;
  try {
    await streamOpenAICompatible(
      'https://fake-endpoint-r1.test/v1/chat/completions', 'fake-key', 'probe-model-r1', {},
      [{ role: 'user', content: 'build a shop website for me' }], 'general', sendEvent,
      { sessionId: 'r1-f05' }, {}, 'build a shop website for me', 'build a shop website for me',
      undefined, true, undefined, newTurnUsage('r1-f05'), newTurnCheckpoint(),
    );
    await check('F-05: front-end write AFTER read_skill(frontend-design) runs', () => {
      assert.ok(fs.existsSync(path.join(sessionDirB, 'index.html')), 'write ran after the skill read');
    });
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = origFetch;
  }
}

if (failures.length > 0) {
  console.log(`test-r1-verify-deploy: ${String(failures.length)} FAILURE(S)`);
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
console.log('test-r1-verify-deploy: ALL PASS');
