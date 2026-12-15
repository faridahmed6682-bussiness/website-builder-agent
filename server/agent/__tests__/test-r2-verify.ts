// Round-2 fix cluster G3 — regression tests for the verify/planner +
// model-chain + matrix/templates fixes.
// Run: npx tsx server/agent/__tests__/test-r2-verify.ts (exit 0 = pass)
// No live services: global fetch is stubbed per section. Every check is
// a NEGATIVE CONTROL — it FAILS on the pre-fix behaviour and passes
// only with the fix.
//
//   S04 R2-F01  OA tool-call rounds are metered even when the provider
//         sends NO usage chunk (stream_options.include_usage requested;
//         the estimate fallback counts the tool-call JSON); a provider
//         that rejects stream_options is retried once without it.
//   S04 R2-F02  a failure found on the LAST round (tool-call round, or
//         final-round nudge) queues a repair round WITH tools instead
//         of delivering the broken build with a note; when the repair
//         budget is spent the note states the TRUE repair count.
//   S04 R2-F03  "explain what a copy/move/update/add/build is" is
//         casual, not a task (proven live).
//   S04 R2-F04  Gemini mutatedFiles records writes only — a read-only
//         call no longer inflates the reviewer large-diff gate.
//   S04 R2-F09  checkPerfOfHtml: a correct eager hero image is lazy-ok.
//   S04 R2-F10  dirContainsSecret fails closed on budget exhaustion.
//   S04 R2-F11  pure-prose writes are not implementation turns;
//         isFrontendBuildPrompt narrows backend-only shop/store turns.
//   S04 R2-F12  providerOf returns freellmapi for uncatalogued slash ids.
//   S06 R2-F01  the bolt_actions executor comment names executeNexusTool.
//   S06 R2-F02/F-03  the shipped RSS feed carries no relative item
//         link/guid; xml:base resolves the channel link.
//   S06 R2-F05  the footer nav has no duplicate-label links.
//   S04 R2-F07  the dead handleServerGeminiChat handler is gone.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GoogleGenAI, GenerateContentResponse, type SendMessageParameters } from '@google/genai';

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

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../..');
const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wba-r2-verify-'));
await fs.promises.mkdir(path.join(tmpDir, 'projects'), { recursive: true });
process.chdir(tmpDir);

const { classifyIntentLocal } = await import('../intentGate.ts');
const {
  streamOpenAICompatible,
  runGeminiAgentLoop,
  newTurnCheckpoint,
  isActionOrBuildPrompt,
  isFrontendBuildPrompt,
  cancelTurn,
  isTurnCancelled,
  cancelJobTurn,
  isJobTurnCancelled,
} = await import('../apiOrchestrator.ts');
const { newTurnUsage } = await import('../usage.ts');
const { checkPerfOfHtml, dirContainsSecret, executeServerTool } = await import('../geminiService.ts');
const { providerOf } = await import('../modelChain.ts');
const { BLOG_RSS_XML, SEED_POSTS } = await import('../../../src/lib/blogTemplate.ts');
const { SECTION_LIBRARY } = await import('../../../src/lib/mediaTemplate.ts');
const geminiServiceSrc = await fs.promises.readFile(path.join(repoRoot, 'server/agent/geminiService.ts'), 'utf-8');

const failures: string[] = [];
let total = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  total++;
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

// ---------------------------------------------------------------- (a) F-03
// Proven-live inputs: the kept BUILD_CHANGE verbs are ordinary topic
// nouns too — "explain what a copy is" burned the full 16-round loop.
for (const q of [
  'explain what a copy is',
  'explain what a move is',
  'explain what an update is',
  'explain what an add is',
  'explain what a build is',
  'explain the difference between copy and move',
  'what does copy mean',
  'explain what a list is',
]) {
  await check(`F-03: "${q}" is casual`, () => {
    assert.equal(classifyIntentLocal(q), 'casual');
  });
}
// And the real work stays a task: a verb acting on a work object, or
// on the user's own code.
for (const q of [
  'explain how to build a website',
  'explain and fix this code',
  'explain how to test my code',
  'explain how to copy a file',
  'explain how to add a button',
  'build a shop website',
  'copy this file',
]) {
  await check(`F-03: "${q}" is still a task`, () => {
    assert.equal(classifyIntentLocal(q), 'task');
  });
}

// ---------------------------------------------------------------- (b) F-11
await check('F-11: pure-prose writes are not implementation turns', () => {
  assert.equal(isActionOrBuildPrompt('write a poem about rain'), false);
  assert.equal(isActionOrBuildPrompt('write an email to my supplier'), false);
  assert.equal(isActionOrBuildPrompt('write a story'), false);
  // A prose turn that names a workspace artifact is still a build turn.
  assert.equal(isActionOrBuildPrompt('write a blog post and publish it on my site'), true);
  assert.equal(isActionOrBuildPrompt('write a poem about my shop'), true);
  // Real verbs are untouched.
  assert.equal(isActionOrBuildPrompt('build a shop for me'), true);
  assert.equal(isActionOrBuildPrompt('hello there'), false);
});
await check('F-11: isFrontendBuildPrompt narrows backend-only shop/store turns', () => {
  assert.equal(isFrontendBuildPrompt('add a shop API endpoint'), false);
  assert.equal(isFrontendBuildPrompt('create a store API'), false);
  assert.equal(isFrontendBuildPrompt('build a shop website for me'), true);
  assert.equal(isFrontendBuildPrompt('build a game'), true);
  assert.equal(isFrontendBuildPrompt('add a shop page'), true);
  assert.equal(isFrontendBuildPrompt('what is a database?'), false);
});

// ---------------------------------------------------------------- (c) F-12
await check('F-12: providerOf returns freellmapi for uncatalogued slash ids', () => {
  assert.equal(providerOf('moonshot/kimi-k2'), 'freellmapi');
  assert.equal(providerOf('google/gemma-4-31b-it'), 'freellmapi');
  // Catalog-first behaviour for real ids is unchanged.
  assert.equal(providerOf('google/gemma-4-31b-it:free'), 'openrouter');
  assert.equal(providerOf('openai/gpt-oss-120b'), 'groq');
  // C03-L1: bare gemma-* is Gemini only when the catalog says so;
  // uncatalogued it is never guessed from shape alone.
  assert.equal(providerOf('gemma-3-27b-it'), 'freellmapi');
  assert.equal(providerOf('some-unknown-model'), 'freellmapi');
});

// ---------------------------------------------------------------- (d) F-09
await check('F-09: a correct eager hero image is lazy-ok', () => {
  const hero = '<!DOCTYPE html><html><head><title>t</title></head><body><img src="a.png" width="100" height="100" loading="eager" alt="x"></body></html>';
  assert.deepEqual(checkPerfOfHtml(hero, []).issues, [], 'eager hero must not be flagged');
  assert.equal(checkPerfOfHtml(hero, []).numbers.imagesMissingLazy, 0);
  const lazyNoDecoding = '<!DOCTYPE html><html><head><title>t</title></head><body><img src="a.png" width="100" height="100" loading="lazy" alt="x"></body></html>';
  assert.equal(checkPerfOfHtml(lazyNoDecoding, []).numbers.imagesMissingLazy, 0, 'lazy without decoding is lazy-ok');
  const noLoading = '<!DOCTYPE html><html><head><title>t</title></head><body><img src="a.png" width="100" height="100" alt="x"></body></html>';
  assert.equal(checkPerfOfHtml(noLoading, []).numbers.imagesMissingLazy, 1, 'no loading attribute is still flagged');
  assert.ok(checkPerfOfHtml(noLoading, []).issues.some((i) => i.includes('lazy loading')), 'missing loading still reported');
});

// ---------------------------------------------------------------- (e) F-10
{
  const cleanDir = path.join(tmpDir, 'projects', 'r2-clean');
  await fs.promises.mkdir(cleanDir, { recursive: true });
  await fs.promises.writeFile(path.join(cleanDir, 'page.html'), '<h1>hi</h1>\n', 'utf-8');
  await check('F-10: a small clean dir has no secret', async () => {
    assert.equal(await dirContainsSecret(cleanDir), false);
  });
  const secretDir = path.join(tmpDir, 'projects', 'r2-secret');
  await fs.promises.mkdir(secretDir, { recursive: true });
  await fs.promises.writeFile(path.join(secretDir, '.env'), 'SECRET=1\n', 'utf-8');
  await check('F-10: a small dir holding a secret is still caught', async () => {
    assert.equal(await dirContainsSecret(secretDir), true);
  });
  const bigDir = path.join(tmpDir, 'projects', 'r2-big');
  await fs.promises.mkdir(bigDir, { recursive: true });
  for (let i = 0; i < 10; i++) {
    await fs.promises.writeFile(path.join(bigDir, `file${String(i)}.txt`), 'clean\n', 'utf-8');
  }
  await check('F-10: budget exhaustion fails CLOSED (unknown, not clean)', async () => {
    assert.equal(await dirContainsSecret(bigDir, 5), true, '10 clean files with budget 5 must not read as clean');
    assert.equal(await dirContainsSecret(bigDir, 50), false, 'the same dir inside budget is clean');
  });
  const hugeDir = path.join(tmpDir, 'projects', 'r2-huge');
  await fs.promises.mkdir(hugeDir, { recursive: true });
  for (let i = 0; i < 210; i++) {
    await fs.promises.writeFile(path.join(hugeDir, `file${String(i)}.txt`), 'clean\n', 'utf-8');
  }
  await check('F-10: move of a >200-entry clean dir is refused (fail closed)', async () => {
    const r = await executeServerTool('move', { SourcePath: 'projects/r2-huge', DestinationPath: 'projects/r2-huge2' }) as Record<string, unknown>;
    assert.ok(r.error, `expected refusal, got ${JSON.stringify(r)}`);
    assert.ok(!fs.existsSync(path.join(tmpDir, 'projects', 'r2-huge2')), 'no moved copy exists');
  });
}

// ---------------------------------------------------------------- (f) S06
await check('S06 F-01: bolt_actions executor comment names executeNexusTool', () => {
  assert.ok(!geminiServiceSrc.includes('Executors for all 18 stay in executeServerTool'), 'stale "all 18" sentence must be gone');
  assert.ok(geminiServiceSrc.includes('bolt_actions lives in'), 'comment must place bolt_actions in executeNexusTool');
});
await check('S06 F-07: dead handleServerGeminiChat is gone', () => {
  assert.ok(!geminiServiceSrc.includes('function handleServerGeminiChat'), 'no handleServerGeminiChat definition may remain (the deletion note names it in prose only)');
});
await check('S06 F-03: shipped feed has no relative item link/guid', () => {
  assert.ok(BLOG_RSS_XML.includes('xml:base="./"'), 'feed must declare xml:base so the channel link resolves');
  assert.ok(BLOG_RSS_XML.includes('<link>./index.html</link>'), 'channel link (required) is kept');
  assert.ok(!BLOG_RSS_XML.includes('./post.html'), 'shipped feed must not carry relative item links');
});
await check('S06 R3-F03: shipped feed items carry a stable non-URL guid', () => {
  // One <guid isPermaLink="false">slug</guid> per seed post — the
  // dedup key readers need, without inventing an absolute URL.
  const guids = [...BLOG_RSS_XML.matchAll(/<guid isPermaLink="false">([^<]+)<\/guid>/g)].map((m) => m[1]);
  assert.equal(guids.length, SEED_POSTS.length, `expected one guid per seed post, got ${String(guids.length)}`);
  assert.equal(new Set(guids).size, guids.length, 'guids must be unique');
  for (const p of SEED_POSTS) assert.ok(guids.includes(p.slug), `missing guid for slug ${p.slug}`);
  assert.ok(!BLOG_RSS_XML.includes('<guid isPermaLink="true"'), 'no guid may claim to be a permalink URL');
});
await check('S06 F-05: footer nav has no duplicate-label links', () => {
  const footer = (SECTION_LIBRARY as Array<{ id: string; html: string; description: string }>).find((s) => s.id === 'footer');
  assert.ok(footer, 'footer section exists');
  assert.ok(footer.html.includes('<a href="./index.html">হোম</a>'), 'footer keeps the home link');
  assert.ok(!footer.html.includes('>দোকান</a>'), 'footer must not offer a Shop link to the home page');
  assert.ok(!footer.html.includes('>সম্পর্কে</a>'), 'footer must not offer an About link to the home page');
  assert.ok(footer.description.includes('আসল পেজের লিংক'), 'footer description tells the model to re-point links at real pages');
});

 // ------------------------------------------------------- shared loop harness
const VALID_PAGE = '<!DOCTYPE html><html lang="bn"><head><title>Test</title><meta name="description" content="A test page."><meta property="og:title" content="Test"></head><body><h1>Test</h1><p>Hello.</p></body></html>';
// Unlabelled input: a11y fails the page in every mode (the h1 rule
// lives in SEO, which only fails in checkAllPages mode — a page with
// no <h1> still verifies OK as a single page).
const BROKEN_PAGE = '<!DOCTYPE html><html lang="en"><head><title>Broken</title><meta name="description" content="broken page"><meta property="og:title" content="Broken"></head><body><h1>Broken</h1><p>Still broken.</p><input type="text" id="q"></body></html>';

function sseText(text: string): string {
  return [
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}`,
    'data: [DONE]',
    '',
  ].join('\n');
}
function sseToolCallText(name: string, args: Record<string, unknown>): string {
  return sseText(`<tool_call>${JSON.stringify({ name, arguments: args })}</tool_call>`);
}
function writeFileCall(targetFile: string, code: string): string {
  // H43: write_to_file refuses to overwrite an existing file unless
  // Overwrite is set — a repair write must pass it, like a real model
  // would after the "already exists" error.
  return sseToolCallText('write_to_file', { TargetFile: targetFile, CodeContent: code, Overwrite: true });
}

/** Fetch stub for the OA loop: serves the session dir for preview
 * fetches, plays the scripted SSE bodies for model rounds
 * (body.stream === true), and APPROVEs reviewer calls (stream: false). */
function makeOaStub(sessionId: string, script: string[]) {
  const sessionDir = path.join(tmpDir, 'projects', sessionId);
  let modelRounds = 0;
  const bodies: Array<Record<string, unknown>> = [];
  const stub = (url: string | URL, init?: RequestInit): Promise<Response> => {
    const u = new URL(String(url));
    if (u.pathname === '/icon.svg') {
      return Promise.resolve(new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>', { status: 200, headers: { 'content-type': 'image/svg+xml' } }));
    }
    if (u.pathname.startsWith(`/projects/${sessionId}/`)) {
      const rel = u.pathname.replace(`/projects/${sessionId}/`, '');
      const file = path.join(sessionDir, rel);
      if (fs.existsSync(file) && fs.statSync(file).isFile()) {
        // R4 L5 (merge fix): the deployer links the icon relatively
        // (./icon.svg), so the session copy is fetched — serve files
        // with their real MIME type like the real static server does,
        // or the H18 content-type check flags the icon as broken.
        const buf = fs.readFileSync(file);
        const ct = rel.endsWith('.svg') ? 'image/svg+xml' : rel.endsWith('.png') ? 'image/png' : rel.endsWith('.js') ? 'text/javascript' : rel.endsWith('.css') ? 'text/css' : rel.endsWith('.webmanifest') ? 'application/manifest+json' : 'text/html';
        return Promise.resolve(new Response(buf, { status: 200, headers: { 'content-type': ct } }));
      }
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
  return { stub: stub as typeof fetch, getModelRounds: () => modelRounds, bodies };
}

async function driveOaLoop(sessionId: string, script: string[]): Promise<{ text: string; modelRounds: number; bodies: Array<Record<string, unknown>> }> {
  const { stub, getModelRounds, bodies } = makeOaStub(sessionId, script);
  const origFetch = globalThis.fetch;
  (globalThis as { fetch: typeof fetch }).fetch = stub;
  try {
    const checkpoint = newTurnCheckpoint();
    checkpoint.roundsCompleted = 15; // maxRounds = 1: round 0 IS the final round
    // The build prompt below declares write_to_file (audit-pass3
    // declared-tool enforcement refuses it on a 'hello' turn), and a
    // turn already 15 rounds in has run its plan step + mandatory
    // frontend-design read — preset both, or PLAN-FIRST refuses the
    // scripted write before the repair scenario can happen.
    checkpoint.planCompleted = true;
    checkpoint.skillsRead = ['frontend-design'];
    const text = await streamOpenAICompatible(
      'https://fake-endpoint-r2.test/v1/chat/completions',
      'fake-key',
      'probe-model-r2',
      {},
      [{ role: 'user', content: 'build a website' }],
      'general',
      sendEvent,
      { sessionId },
      {},
      'build a website',
      'build a website',
      undefined,
      true,
      undefined,
      newTurnUsage(sessionId),
      checkpoint,
    );
    return { text, modelRounds: getModelRounds(), bodies };
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = origFetch;
  }
}

// ---------------------------------------------------------------- (g) F-01
// Round 0: a tool call with NO usage chunk; round 1: terminal text,
// also with NO usage chunk. Pre-fix, the tool-call round recorded
// nothing (the guard dropped empty-text rounds without usage).
{
  const sseToolNoUsage = [
    `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_x', type: 'function', function: { name: 'view_file', arguments: '{"AbsolutePath":"/nonexistent-r2-file-xyz.html"}' } }] } }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}`,
    'data: [DONE]',
    '',
  ].join('\n');
  const origFetch = globalThis.fetch;
  const bodies: Array<Record<string, unknown>> = [];
  let calls = 0;
  (globalThis as { fetch: typeof fetch }).fetch = ((...args: Parameters<typeof fetch>): Promise<Response> => {
    const init = args[1];
    bodies.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>);
    return Promise.resolve(new Response(calls++ === 0 ? sseToolNoUsage : sseText('Done.'), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
  });
  const ledger = newTurnUsage('r2-f01');
  try {
    const text = await streamOpenAICompatible(
      'https://fake-endpoint-r2.test/v1/chat/completions', 'fake-key', 'probe-model-r2', {},
      [{ role: 'user', content: 'hello' }], 'general', sendEvent,
      { sessionId: 'r2-f01' }, {}, 'hello', 'hello',
      undefined, true, undefined, ledger, newTurnCheckpoint(),
    );
    await check('F-01: stream request asks for include_usage', () => {
      assert.deepEqual(
        (bodies[0] as { stream_options?: unknown }).stream_options,
        { include_usage: true },
        `round 0 body: ${JSON.stringify(bodies[0]).slice(0, 300)}`,
      );
    });
    await check('F-01: no-usage tool-call round IS metered (estimate, not dropped)', () => {
      assert.ok(text.includes('Done.'), text.slice(0, 200));
      assert.equal(ledger.steps.length, 2, `expected 2 steps, got ${String(ledger.steps.length)}`);
      assert.equal(ledger.steps[0].estimated, true, 'no usage chunk means the step is an estimate');
      assert.ok(ledger.steps[0].promptTokens > 0, `tool-call round prompt must be > 0, got ${String(ledger.steps[0].promptTokens)}`);
      assert.ok(ledger.steps[0].completionTokens > 0, `tool-call round completion must count the call JSON, got ${String(ledger.steps[0].completionTokens)}`);
      assert.equal(ledger.steps[1].estimated, true);
      assert.ok(ledger.steps[1].promptTokens > 0);
    });
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = origFetch;
  }
}
// A provider that rejects stream_options must not kill the turn (and
// must not be misread as "tools unsupported"): one retry without it.
{
  const origFetch = globalThis.fetch;
  const bodies: Array<Record<string, unknown>> = [];
  let calls = 0;
  (globalThis as { fetch: typeof fetch }).fetch = ((...args: Parameters<typeof fetch>): Promise<Response> => {
    const init = args[1];
    bodies.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>);
    if (calls++ === 0) {
      return Promise.resolve(new Response(JSON.stringify({ error: { message: 'stream_options is not supported by this provider' } }), { status: 400, headers: { 'Content-Type': 'application/json' } }));
    }
    return Promise.resolve(new Response(sseText('Done without usage reporting.'), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
  });
  events.length = 0;
  try {
    const text = await streamOpenAICompatible(
      'https://fake-endpoint-r2.test/v1/chat/completions', 'fake-key', 'probe-model-r2', {},
      [{ role: 'user', content: 'hello' }], 'general', sendEvent,
      { sessionId: 'r2-f01-retry' }, {}, 'hello', 'hello',
      undefined, true, undefined, newTurnUsage('r2-f01-retry'), newTurnCheckpoint(),
    );
    await check('F-01: stream_options rejection retries once without it', () => {
      assert.ok(text.includes('Done without usage reporting.'), text.slice(0, 200));
      assert.equal(calls, 2, `expected 1 retry, got ${String(calls)} fetches`);
      assert.ok(!('stream_options' in bodies[1]), 'retry must drop stream_options');
      assert.ok(events.some((e) => typeof e === 'object' && e !== null && ((e as { action?: string }).action || '').includes('does not accept stream usage reporting')), 'retry must be announced');
    });
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = origFetch;
  }
}

// ---------------------------------------------------------------- (h) F-02 OA
// The R1 F-10 scenario: the model spends its LAST round writing
// files. Pre-fix the loop exited, the post-loop check failed, and the
// broken build was delivered with a note — even with 0 repair rounds
// spent. Now the final tool-call round verifies in-loop and queues a
// repair round that actually offers tools.
{
  const sessionId = 'r2-f02-oa';
  await fs.promises.mkdir(path.join(tmpDir, 'projects', sessionId), { recursive: true });
  const { text, modelRounds } = await driveOaLoop(sessionId, [
    writeFileCall(`projects/${sessionId}/index.html`, BROKEN_PAGE),
    writeFileCall(`projects/${sessionId}/index.html`, VALID_PAGE),
    sseText('Fixed and verified.'),
  ]);
  await check('F-02 (OA): last-round breakage is repaired, not delivered broken', () => {
    assert.equal(modelRounds, 3, `expected plan-free 3 rounds (write, repair write, summary), got ${String(modelRounds)}`);
    assert.ok(text.includes('Fixed and verified.'), text.slice(0, 300));
    assert.ok(!text.includes('still failing'), `broken-build note must not appear: ${text.slice(0, 300)}`);
    const written = fs.readFileSync(path.join(tmpDir, 'projects', sessionId, 'index.html'), 'utf-8');
    assert.ok(written.includes('<h1>Test</h1>'), 'the repaired page is on disk');
  });
}
// When the repair budget IS spent, the turn reports honestly: the note
// states the TRUE repair count (the old text always claimed all ran).
// With MAX_REPAIR_ROUNDS = 3 the 3rd repair dispatches (VER-M1: the
// give-up fires at the 4th failure, not the 3rd): three repairs dispatch
// (one from the final-round hook, two from the text hook); the next text
// round answers the outstanding 3rd repair brief with no tools, so the
// in-loop hook breaks to the final check, which observes the 4th
// consecutive failure and names the give-up — 6 rounds total, with the
// true count in the note.
{
  const sessionId = 'r2-f02-oa-spent';
  await fs.promises.mkdir(path.join(tmpDir, 'projects', sessionId), { recursive: true });
  const { text, modelRounds } = await driveOaLoop(sessionId, [
    writeFileCall(`projects/${sessionId}/index.html`, BROKEN_PAGE),
    writeFileCall(`projects/${sessionId}/index.html`, BROKEN_PAGE),
    sseText('Still broken.'),
    writeFileCall(`projects/${sessionId}/index.html`, BROKEN_PAGE),
    sseText('Still broken.'),
  ]);
  await check('F-02 (OA): spent budget reports the true repair count', () => {
    assert.equal(modelRounds, 6, `expected 6 rounds (write, write, text, write, text, text), got ${String(modelRounds)}`);
    assert.ok(text.includes('after 3 of 3 repair rounds'), `note must state the true count: ${text.slice(0, 400)}`);
    assert.ok(text.includes('gave up after 4 verify failures'), `give-up must be named: ${text.slice(0, 400)}`);
    assert.ok(!text.includes('after 2 repair rounds'), 'old always-max wording must be gone');
    const written = fs.readFileSync(path.join(tmpDir, 'projects', sessionId, 'index.html'), 'utf-8');
    assert.ok(written.includes('<h1>Broken</h1>'), 'the page is still broken, honestly reported');
  });
}

// ---------------------------------------------------------------- (i) F-02 Gemini
// Same scenario on the primary Gemini path: the last-round write is
// verified in-loop, the repair brief rides WITH the tool results to
// the next round, and the repaired page is delivered.
{
  const sessionId = 'r2-f02-gem';
  const sessionDir = path.join(tmpDir, 'projects', sessionId);
  await fs.promises.mkdir(sessionDir, { recursive: true });
  const origFetch = globalThis.fetch;
  (globalThis as { fetch: typeof fetch }).fetch = ((url: string | URL) => {
    const u = new URL(String(url));
    if (u.pathname === '/icon.svg') {
      return Promise.resolve(new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>', { status: 200, headers: { 'content-type': 'image/svg+xml' } }));
    }
    const rel = u.pathname.replace(new RegExp(`^/projects/${sessionId}/`), '');
    const file = path.join(sessionDir, rel);
    if (rel !== u.pathname && fs.existsSync(file) && fs.statSync(file).isFile()) {
      // R4 L5 (merge fix): the deployer links the icon relatively
      // (./icon.svg), so the session copy is fetched — serve files
      // with their real MIME type like the real static server does,
      // or the H18 content-type check flags the icon as broken.
      const buf = fs.readFileSync(file);
      const ct = rel.endsWith('.svg') ? 'image/svg+xml' : rel.endsWith('.png') ? 'image/png' : rel.endsWith('.js') ? 'text/javascript' : rel.endsWith('.css') ? 'text/css' : rel.endsWith('.webmanifest') ? 'application/manifest+json' : 'text/html';
      return Promise.resolve(new Response(buf, { status: 200, headers: { 'content-type': ct } }));
    }
    return Promise.resolve(new Response('Not found', { status: 404 }));
  }) as typeof fetch;
  function geminiChunk(parts: Array<Record<string, unknown>>): GenerateContentResponse {
    const chunk = new GenerateContentResponse();
    (chunk as unknown as { candidates: unknown }).candidates = [{ content: { role: 'model', parts } }];
    return chunk;
  }
  let chatRounds = 0;
  let reviewCalls = 0;
  const messages: string[] = [];
  const script: Array<Array<Record<string, unknown>>> = [
    [{ text: 'Writing the page.' }, { functionCall: { name: 'write_to_file', args: { TargetFile: `projects/${sessionId}/index.html`, CodeContent: BROKEN_PAGE } } }],
    [{ text: 'Fixed the page.' }, { functionCall: { name: 'write_to_file', args: { TargetFile: `projects/${sessionId}/index.html`, CodeContent: VALID_PAGE, Overwrite: true } } }],
    [{ text: 'Fixed and verified.' }],
  ];
  const fakeChat = {
    sendMessageStream(params: SendMessageParameters): Promise<AsyncGenerator<GenerateContentResponse>> {
      messages.push(typeof params.message === 'string' ? params.message : JSON.stringify(params.message));
      const i = chatRounds++;
      const parts = script[Math.min(i, script.length - 1)];
      async function* gen(): AsyncGenerator<GenerateContentResponse> {
        await Promise.resolve();
        yield geminiChunk(parts);
      }
      return Promise.resolve(gen());
    },
  };
  const fakeClient = Object.assign(new GoogleGenAI({ apiKey: 'fake-key-for-r2' }), {
    chats: { create: () => fakeChat },
    models: {
      generateContent: async () => {
        await Promise.resolve();
        reviewCalls++;
        return { text: 'APPROVED', usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 6 } };
      },
    },
  });
  try {
    const checkpoint = newTurnCheckpoint();
    checkpoint.roundsCompleted = 15; // maxRounds = 1: round 0 IS the final round
    // Build prompt + plan preset, as in driveOaLoop: declared-tool
    // enforcement and PLAN-FIRST both refuse the scripted write
    // otherwise; 15 rounds in, the plan step has already run.
    checkpoint.planCompleted = true;
    checkpoint.skillsRead = ['frontend-design'];
    const text = await runGeminiAgentLoop(
      fakeClient, 'fake-model-r2', 'general',
      { sessionId }, [], 'build a website', 'build a website', sendEvent,
      { sessionId }, undefined, true, newTurnUsage(sessionId), checkpoint,
    );
    await check('F-02 (Gemini): last-round breakage is repaired, not delivered broken', () => {
      assert.equal(chatRounds, 3, `expected 3 rounds (write, repair write, summary), got ${String(chatRounds)}`);
      assert.equal(reviewCalls, 1, 'reviewer ran once (failed-and-fixed gate)');
      assert.ok(text.includes('Fixed and verified.'), text.slice(0, 300));
      assert.ok(!text.includes('still failing'), `broken-build note must not appear: ${text.slice(0, 300)}`);
      assert.ok(messages[1].includes('BUILD VERIFICATION FAILED'), 'repair brief must ride with the tool results to the next round');
      const written = fs.readFileSync(path.join(sessionDir, 'index.html'), 'utf-8');
      assert.ok(written.includes('<h1>Test</h1>'), 'the repaired page is on disk');
    });
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = origFetch;
  }
}

// ---------------------------------------------------------------- (j) F-04
// A read-only fileRead must NOT join mutatedFiles: pre-fix it did
// (its filePath arg was added unconditionally), so a turn that read 5
// files then wrote 1 tripped the reviewer large-diff gate and listed
// read files as "written" in the checkpoint.
{
  const sessionId = 'r2-f04';
  const sessionDir = path.join(tmpDir, 'projects', sessionId);
  await fs.promises.mkdir(sessionDir, { recursive: true });
  await fs.promises.writeFile(path.join(sessionDir, 'notes.txt'), 'hello notes\n', 'utf-8');
  const origFetch = globalThis.fetch;
  (globalThis as { fetch: typeof fetch }).fetch = ((url: string | URL) => {
    const u = new URL(String(url));
    if (u.pathname === '/icon.svg') {
      return Promise.resolve(new Response('<svg xmlns="http://www.w3.org/2000/svg"></svg>', { status: 200, headers: { 'content-type': 'image/svg+xml' } }));
    }
    const rel = u.pathname.replace(new RegExp(`^/projects/${sessionId}/`), '');
    const file = path.join(sessionDir, rel);
    if (rel !== u.pathname && fs.existsSync(file) && fs.statSync(file).isFile()) {
      // R4 L5 (merge fix): the deployer links the icon relatively
      // (./icon.svg), so the session copy is fetched — serve files
      // with their real MIME type like the real static server does,
      // or the H18 content-type check flags the icon as broken.
      const buf = fs.readFileSync(file);
      const ct = rel.endsWith('.svg') ? 'image/svg+xml' : rel.endsWith('.png') ? 'image/png' : rel.endsWith('.js') ? 'text/javascript' : rel.endsWith('.css') ? 'text/css' : rel.endsWith('.webmanifest') ? 'application/manifest+json' : 'text/html';
      return Promise.resolve(new Response(buf, { status: 200, headers: { 'content-type': ct } }));
    }
    return Promise.resolve(new Response('Not found', { status: 404 }));
  }) as typeof fetch;
  function geminiChunk(parts: Array<Record<string, unknown>>): GenerateContentResponse {
    const chunk = new GenerateContentResponse();
    (chunk as unknown as { candidates: unknown }).candidates = [{ content: { role: 'model', parts } }];
    return chunk;
  }
  let chatRounds = 0;
  const script: Array<Array<Record<string, unknown>>> = [
    [
      { text: 'Reading notes, then writing.' },
      { functionCall: { name: 'fileRead', args: { filePath: `projects/${sessionId}/notes.txt` } } },
      { functionCall: { name: 'write_to_file', args: { TargetFile: `projects/${sessionId}/index.html`, CodeContent: VALID_PAGE } } },
    ],
    [{ text: 'Done.' }],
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
  const fakeClient = Object.assign(new GoogleGenAI({ apiKey: 'fake-key-for-r2' }), {
    chats: { create: () => fakeChat },
    models: {
      generateContent: async () => {
        await Promise.resolve();
        return { text: 'APPROVED', usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 6 } };
      },
    },
  });
  try {
    events.length = 0;
    const checkpoint = newTurnCheckpoint();
    // Build prompt + plan preset (see driveOaLoop): without them
    // declared-tool enforcement / PLAN-FIRST refuse the write and
    // mutatedFiles stays empty for the wrong reason.
    checkpoint.planCompleted = true;
    checkpoint.skillsRead = ['frontend-design'];
    const text = await runGeminiAgentLoop(
      fakeClient, 'fake-model-r2', 'general',
      { sessionId }, [], 'build a website', 'build a website', sendEvent,
      { sessionId }, undefined, true, newTurnUsage(sessionId), checkpoint,
    );
    await check('F-04: read-only calls do not pollute mutatedFiles', () => {
      assert.ok(text.includes('Done.'), text.slice(0, 200));
      assert.deepEqual(
        [...checkpoint.mutatedFiles].sort(),
        [`projects/${sessionId}/index.html`],
        `mutatedFiles must list only the written file, got ${JSON.stringify(checkpoint.mutatedFiles)}`,
      );
      assert.ok(
        events.some((e) => typeof e === 'object' && e !== null && ((e as { action?: string }).action || '').includes('1 file(s)')),
        'reviewer skip must report a 1-file diff, not a 2-file one',
      );
    });
  } finally {
    (globalThis as { fetch: typeof fetch }).fetch = origFetch;
  }
}

// R2 MEMORY F6 (second half, merge branch): the cancellation flag sets
// are capped — a flood of distinct session/job ids must evict the oldest
// flag instead of growing the sets without bound.
await check('F6: cancelledTurns/cancelledJobTurns evict the oldest flag over the cap', () => {
  cancelTurn('r2-f6-first-session');
  for (let i = 0; i < 600; i++) cancelTurn(`r2-f6-flood-${String(i)}`);
  assert.strictEqual(isTurnCancelled('r2-f6-first-session'), false, 'oldest session flag must be evicted over the cap');
  assert.strictEqual(isTurnCancelled('r2-f6-flood-599'), true, 'newest session flag must survive');
  cancelJobTurn('r2-f6-first-job');
  for (let i = 0; i < 600; i++) cancelJobTurn(`r2-f6-job-${String(i)}`);
  assert.strictEqual(isJobTurnCancelled('r2-f6-first-job'), false, 'oldest job flag must be evicted over the cap');
  assert.strictEqual(isJobTurnCancelled('r2-f6-job-599'), true, 'newest job flag must survive');
});

console.log(`test-r2-verify: ${String(total - failures.length)}/${String(total)} checks passed`);
if (failures.length > 0) {
  for (const f of failures) console.log(`  FAIL: ${f}`);
  process.exit(1);
}
