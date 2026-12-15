// Step 15 proof — mocks/stubs ONLY, no real API keys, no network.
// Run: npx tsx scripts/step15-proof.mts
// Proves (Step 15, P2):
//  (a) Checkpoint resumes across a key rotation: a Gemini turn that writes
//      a file then 429s mid-turn resumes on the next key from a compact
//      brief (no re-write, text + file list preserved, round budget shared).
//  (b) Real tokens on the streaming path: the router parses the SSE usage
//      chunk (OpenAI + Gemini-native shapes) and records real numbers —
//      never (0, 0); the orchestrator ledger uses provider-reported usage
//      when present, and toolsSchemaTokensEstimate() is wired into the
//      estimate path on both loops.
//  (c) The OpenAI-compatible loop's final (16th) round sends NO tools.
//  (d) The reference scrape is capped at REFERENCE_SCRAPE_MAX_CHARS (6,000).
import assert from 'node:assert';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { GoogleGenAI, GenerateContentResponse, type SendMessageParameters } from '@google/genai';
import { parseJsonObject } from './proof-helpers.ts';

// --- Fake keys (obviously not real) / no keys at all ------------------------
delete process.env.GEMINI_API_KEY;
delete process.env.GEMINI_API_KEYS;
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;
// SSRF test-suffix allowance (ssrfFetch): the fake-endpoint-*.test
// model hosts below skip DNS only under NODE_ENV=test on a
// non-deployed host. The suite runner pins this; set it here too
// so the proof also passes standalone.
process.env.NODE_ENV = 'test';
delete process.env.RENDER;
delete process.env.RENDER_EXTERNAL_URL;

// --- Isolated data dir (memory.ts resolves data/ from process.cwd()) --------
const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'step15-proof-'));
process.chdir(tmpDir);
await fs.mkdir(path.join(tmpDir, 'data', 'chats'), { recursive: true });

// Dynamic imports AFTER chdir, so server modules bind to the temp dir.
const { newTurnUsage } = await import('../server/agent/usage.ts');
const { toolsSchemaTokensEstimate, estimateTokens } = await import('../server/agent/usage.ts');
const { parseSseUsageChunk, meterStreamUsage, routerUsageSummary, estimateTokensFromChars, setRouterKnownModelsForTests } = await import('../server/router/index.ts');
// R3 merge: the memory branch's M2 normalises uncatalogued model ids to
// the shared 'unknown' usage bucket, so the proof's fake probe models
// must be registered as known first (the test-only override the M2
// change itself provides for exactly this).
setRouterKnownModelsForTests(['probe-model-step15', 'probe-model-step15-est']);
const { runGeminiAgentLoop, streamOpenAICompatible, newTurnCheckpoint, REFERENCE_SCRAPE_MAX_CHARS } = await import('../server/agent/apiOrchestrator.ts');
const { serverTools, filterCoreTools } = await import('../server/agent/geminiService.ts');

const events: unknown[] = [];
const sendEvent = (data: unknown): void => { events.push(data); };

// --- (d) Scrape cap ---------------------------------------------------------
assert.strictEqual(REFERENCE_SCRAPE_MAX_CHARS, 6000, `scrape cap should be 6000 chars, got ${String(REFERENCE_SCRAPE_MAX_CHARS)}`);
const orchSrc = await fs.readFile(new URL('../server/agent/apiOrchestrator.ts', import.meta.url), 'utf-8');
assert.ok(orchSrc.includes('pageMarkdown.slice(0, REFERENCE_SCRAPE_MAX_CHARS)'), 'scrape must slice with REFERENCE_SCRAPE_MAX_CHARS');
assert.ok(!orchSrc.includes('slice(0, 14000)'), 'old 14,000-char slice must be gone');
console.log(`(d) reference scrape capped at ${String(REFERENCE_SCRAPE_MAX_CHARS)} chars (~1,200 tokens, was 14,000 / ~2,750)`);

// --- (b) Router: SSE usage parsing ------------------------------------------
assert.deepStrictEqual(
  parseSseUsageChunk({ usage: { prompt_tokens: 123, completion_tokens: 45, total_tokens: 168 } }),
  { promptTokens: 123, completionTokens: 45 }, 'OpenAI usage shape');
assert.deepStrictEqual(
  parseSseUsageChunk({ usageMetadata: { promptTokenCount: 77, candidatesTokenCount: 11 } }),
  { promptTokens: 77, completionTokens: 11 }, 'Gemini-native usageMetadata shape');
assert.strictEqual(parseSseUsageChunk({ choices: [{ delta: { content: 'hi' } }] }), null, 'content chunk has no usage');
assert.strictEqual(parseSseUsageChunk(null), null, 'null chunk has no usage');
console.log('(b) parseSseUsageChunk: OpenAI + Gemini-native shapes OK, no-usage -> null');

// --- (b) Router: metered stream records REAL numbers, never (0, 0) ---------
const sseWithUsage = [
  'data: {"choices":[{"delta":{"content":"Hello "}}]}',
  'data: {"choices":[{"delta":{"content":"world"}}]}',
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":123,"completion_tokens":45}}',
  'data: [DONE]',
  '',
].join('\n');
const metered = meterStreamUsage('probe-model-step15', { model: 'probe-model-step15', messages: [{ role: 'user', content: 'hi' }] },
  new Response(sseWithUsage, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
const relayed = await metered.text();
assert.ok(relayed.includes('Hello '), 'metered stream must pass content through unchanged');
assert.ok(relayed.includes('"prompt_tokens":123'), 'metered stream must pass the usage chunk through unchanged');
let summary = await routerUsageSummary(true) /* C03-M11: byModel is owner-only */;
let row = summary.byModel.find((m) => m.model === 'probe-model-step15');
assert.ok(row, 'metered model must appear in router usage');
assert.strictEqual(row.requests, 1, 'one streamed request recorded');
assert.strictEqual(row.promptTokens, 123, `real prompt tokens recorded, got ${String(row.promptTokens)}`);
assert.strictEqual(row.completionTokens, 45, `real completion tokens recorded, got ${String(row.completionTokens)}`);
console.log(`(b) metered stream with usage chunk: recorded 123 prompt / 45 completion (was 0, 0)`);

// Fallback when the provider sends NO usage chunk: estimates, still not (0, 0).
const sseNoUsage = [
  'data: {"choices":[{"delta":{"content":"hello world"}}]}',
  'data: [DONE]',
  '',
].join('\n');
const metered2 = meterStreamUsage('probe-model-step15-est', { model: 'probe-model-step15-est', messages: [{ role: 'user', content: 'hello there, this is a longer prompt' }] },
  new Response(sseNoUsage, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
await metered2.text();
summary = await routerUsageSummary(true) /* C03-M11: byModel is owner-only */;
row = summary.byModel.find((m) => m.model === 'probe-model-step15-est');
assert.ok(row && row.promptTokens > 0 && row.completionTokens > 0,
  `no-usage fallback must record estimates > 0, got ${JSON.stringify(row)}`);
assert.strictEqual(row.completionTokens, estimateTokensFromChars('hello world'.length), 'completion estimate = streamed chars / 4');
console.log(`(b) metered stream without usage chunk: estimated ${String(row.promptTokens)} prompt / ${String(row.completionTokens)} completion (never 0, 0)`);

// --- (b) toolsSchemaTokensEstimate is wired, not dead ------------------------
const coreToolCount = filterCoreTools(serverTools).length;
const schemaTokens = toolsSchemaTokensEstimate(JSON.stringify(filterCoreTools(serverTools)).length);
assert.ok(schemaTokens > 0, 'schema estimate must be > 0');
assert.strictEqual(schemaTokens, estimateTokens(' '.repeat(JSON.stringify(filterCoreTools(serverTools)).length)),
  'schema estimate must match the chars/4 rule');
assert.ok(orchSrc.includes('toolsSchemaTokensEstimate('), 'orchestrator must call toolsSchemaTokensEstimate');
const schemaUses = (orchSrc.match(/toolsSchemaTokensEstimate\(/g) || []).length;
assert.ok(schemaUses >= 2, `schema estimate must be wired on both loops, found ${String(schemaUses)} call sites`);
const routerSrc = await fs.readFile(new URL('../server/router/index.ts', import.meta.url), 'utf-8');
assert.ok(!/^\s*recordUsage\(model, 0, 0\);/m.test(routerSrc), 'router must no longer record (model, 0, 0)');
console.log(`(b) toolsSchemaTokensEstimate wired on both loops: ${String(coreToolCount)} core tools = ~${String(schemaTokens)} tokens/round`);

// --- (a) Checkpoint: Gemini turn writes a file, 429s, resumes --------------
const checkpoint = newTurnCheckpoint();
// The stub writes the session's index page: the resumed turn's H3
// verify-then-fix fetches /projects/<sessionId>/index.html as its preview
// target, so the proof's file must be that page (a full HTML document).
const writtenRel = 'projects/proof-session/index.html';
// The fixture must pass the server's own verify_live_preview as-is
// (R1 S06 F-02/F-03): a real title + exactly one <h1>, a meta
// description, og:title, and <html lang> — otherwise the resumed turn
// burns its repair rounds on SEO/a11y findings instead of finishing
// in one round.
const writtenHtml = '<!doctype html><html lang="en"><head><title>proof</title><meta name="description" content="proof page"><meta property="og:title" content="proof"></head><body><h1>proof</h1></body></html>';

let attempt1Rounds = 0;
const fakeChat1 = {
  sendMessageStream(): Promise<AsyncGenerator<GenerateContentResponse>> {
    const i = attempt1Rounds++;
    if (i >= 2) return Promise.reject(new Error('429 quota exceeded for this key'));
    // A real SDK response instance: text/functionCalls are getters the
    // loop reads, computed from candidates[0].content.parts.
    const chunk = new GenerateContentResponse();
    if (i === 0) {
      // Plan-first (H3 guard): the loop refuses a file write until a plan
      // step runs, so the stub plans first like a real model would —
      // read_skill('frontend-design'): a REAL skill read (H35: 'list'
      // returns only summaries, no instructions, so it no longer counts
      // as a plan step; and R1 F-05 requires frontend-design before the
      // first write of a front-end build anyway).
      chunk.candidates = [{
        content: {
          role: 'model',
          parts: [
            { text: 'Planning the landing page.' },
            { functionCall: { name: 'read_skill', args: { SkillName: 'frontend-design' } } },
          ],
        },
      }];
    } else {
      chunk.candidates = [{
        content: {
          role: 'model',
          parts: [
            { text: 'Wrote the hero section.' },
            { functionCall: { name: 'write_to_file', args: { TargetFile: writtenRel, CodeContent: writtenHtml } } },
          ],
        },
      }];
    }
    async function* gen(): AsyncGenerator<GenerateContentResponse> {
      // Async generator by contract (the loop pulls chunks via
      // Symbol.asyncIterator); the stub has no I/O to await.
      await Promise.resolve();
      yield chunk;
    }
    return Promise.resolve(gen());
  },
};
// A real GoogleGenAI instance (fake key, never makes a request) whose chats
// member is replaced with the stub: the loop only ever calls
// client.chats.create() + chat.sendMessageStream(), so the stub is a real
// stand-in for those two calls, not a cast.
const fakeClient1 = Object.assign(new GoogleGenAI({ apiKey: 'fake-key-for-proof' }), {
  chats: { create: () => fakeChat1 },
});

let threw429 = false;
try {
  await runGeminiAgentLoop(fakeClient1, 'fake-model-for-proof', 'general',
    { sessionId: 'proof-session' }, [], 'build a test landing page', 'build a test landing page',
    sendEvent, {}, undefined, true, undefined, checkpoint);
} catch (err) {
  threw429 = err instanceof Error && /429/.test(err.message);
}
assert.ok(threw429, 'attempt 1 must throw the stubbed 429');
assert.strictEqual(checkpoint.roundsCompleted, 2, `checkpoint counts completed rounds only (B04-L5: 429 round never established), got ${String(checkpoint.roundsCompleted)}`);
assert.ok(checkpoint.committedText.includes('Wrote the hero section.'), 'checkpoint must keep text produced before the 429');
assert.ok(checkpoint.didMutateFiles, 'checkpoint must record the file write');
assert.ok(checkpoint.mutatedFiles.includes(writtenRel), `checkpoint file list must include ${writtenRel}, got ${checkpoint.mutatedFiles.join(', ')}`);
assert.ok(checkpoint.geminiHasProgress, 'checkpoint must flag real progress');
const written = await fs.readFile(path.join(tmpDir, writtenRel), 'utf-8');
assert.ok(written.includes('<h1>proof</h1>'), 'attempt 1 must actually have written the file');
// Sentinel: if the resumed attempt re-ran the write, the file would be
// overwritten back to the original content and the sentinel would vanish.
await fs.appendFile(path.join(tmpDir, writtenRel), '\n<!-- SENTINEL-NOT-REWRITTEN -->');

const resumeMessages: string[] = [];
let attempt2Rounds = 0;
const fakeChat2 = {
  sendMessageStream(params: SendMessageParameters): Promise<AsyncGenerator<GenerateContentResponse>> {
    resumeMessages.push(typeof params.message === 'string' ? params.message : JSON.stringify(params.message));
    attempt2Rounds++;
    // A real SDK response instance: text is a getter the loop reads,
    // computed from candidates[0].content.parts.
    const chunk = new GenerateContentResponse();
    chunk.candidates = [{ content: { role: 'model', parts: [{ text: 'Resumed and done.' }] } }];
    async function* gen(): AsyncGenerator<GenerateContentResponse> {
      // Async generator by contract (the loop pulls chunks via
      // Symbol.asyncIterator); the stub has no I/O to await.
      await Promise.resolve();
      yield chunk;
    }
    return Promise.resolve(gen());
  },
};
const fakeClient2 = Object.assign(new GoogleGenAI({ apiKey: 'fake-key-for-proof' }), {
  chats: { create: () => fakeChat2 },
});
// H3 verify-then-fix: a resumed turn that wrote files re-verifies the live
// preview, and verify_live_preview fetches http://127.0.0.1:$PORT/<target>.
// The proof serves its temp dir on a local port so the verification can
// pass; without it the loop burns its 2 repair rounds and the resumed
// attempt takes 3 rounds instead of 1.
const previewServer = http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  const filePath = path.join(tmpDir, urlPath.replace(/^\/+/, ''));
  // Serve the real content type per extension, like the production
  // /projects static mount (express.static) does: the write path
  // auto-injects PWA tags referencing ./icon.svg + manifest.webmanifest,
  // and verify_live_preview's H18 content-type check fails an .svg
  // served as text/html — the old blanket text/html made the resumed
  // attempt burn a repair round on a MIME lie, not a real defect.
  const ext = path.extname(filePath).toLowerCase();
  const contentType = ext === '.svg' ? 'image/svg+xml'
    : ext === '.webmanifest' ? 'application/manifest+json'
    : ext === '.js' || ext === '.mjs' ? 'text/javascript; charset=utf-8'
    : ext === '.css' ? 'text/css; charset=utf-8'
    : ext === '.png' ? 'image/png'
    : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
    : ext === '.webp' ? 'image/webp'
    : ext === '.gif' ? 'image/gif'
    : ext === '.avif' ? 'image/avif'
    : ext === '.ico' ? 'image/x-icon'
    : ext === '.woff' ? 'font/woff'
    : ext === '.woff2' ? 'font/woff2'
    : ext === '.mp4' ? 'video/mp4'
    : ext === '.json' ? 'application/json; charset=utf-8'
    : ext === '.txt' ? 'text/plain; charset=utf-8'
    : ext === '.html' || ext === '.htm' ? 'text/html; charset=utf-8'
    // Unknown types are NOT text/html: claiming html for a binary
    // asset is the same MIME lie the .svg fix above removed, and it
    // makes verify_live_preview's content-type check fail the resumed
    // attempt on the stub instead of the build.
    : 'application/octet-stream';
  fs.readFile(filePath).then((body) => {
    res.writeHead(200, { 'Content-Type': contentType });
    res.end(body);
  }).catch(() => {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });
});
await new Promise<void>((resolve) => { previewServer.listen(0, '127.0.0.1', () => { resolve(); }); });
previewServer.unref();
const previewAddr = previewServer.address();
process.env.PORT = String(typeof previewAddr === 'object' && previewAddr !== null ? previewAddr.port : 3000);
const resumedText = await runGeminiAgentLoop(fakeClient2, 'fake-model-for-proof', 'general',
  { sessionId: 'proof-session' }, [], 'build a test landing page', 'build a test landing page',
  sendEvent, {}, undefined, true, undefined, checkpoint);
assert.strictEqual(attempt2Rounds, 1, 'resumed attempt should finish in one round');
const brief = resumeMessages[0];
assert.ok(brief.includes('RESUMED AFTER KEY ROTATION'), 'resumed attempt must start with the resume brief');
assert.ok(brief.includes(writtenRel), 'resume brief must name the file already written');
assert.ok(brief.includes('Wrote the hero section.'), 'resume brief must carry the text produced so far');
assert.ok(brief.includes('do NOT redo'), 'resume brief must tell the model not to redo completed work');
assert.ok(resumedText.includes('Wrote the hero section.') && resumedText.includes('Resumed and done.'),
  `resumed turn must keep prior text + new text, got: ${resumedText.slice(0, 200)}`);
assert.strictEqual(checkpoint.roundsCompleted, 3, 'round budget is shared across rotations (2 completed + 1, B04-L5), not reset to 16');
const afterResume = await fs.readFile(path.join(tmpDir, writtenRel), 'utf-8');
assert.ok(afterResume.includes('SENTINEL-NOT-REWRITTEN'), 'resumed attempt must NOT have re-executed the file write');
console.log(`(a) checkpoint resume: 429 after round 2 (plan, file written, text kept) -> resumed on next key in 1 round, write not repeated, rounds 2 + 1 = 3`);

// --- (b)+(c) OpenAI loop: final round sends NO tools, ledger is REAL ------
const fetchBodies: Array<Record<string, unknown>> = [];
const origFetch = globalThis.fetch;
let fetchCalls = 0;
const sseToolRound = (usagePrompt: number, roundIdx: number): string => [
  'data: {"choices":[{"delta":{"content":"Working on it."}}]}',
  `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_x","type":"function","function":{"name":"view_file","arguments":"{\\"AbsolutePath\\":\\"/nonexistent-proof-file-xyz-${String(roundIdx)}.html\\"}"}}]}}]}`,
  `data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":${String(usagePrompt)},"completion_tokens":10}}`,
  'data: [DONE]',
  '',
].join('\n');
const sseTextRound = (usagePrompt: number): string => [
  'data: {"choices":[{"delta":{"content":"Final summary text."}}]}',
  `data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":${String(usagePrompt)},"completion_tokens":10}}`,
  'data: [DONE]',
  '',
].join('\n');
globalThis.fetch = (...args: Parameters<typeof fetch>): Promise<Response> => {
  // Stub ignores the endpoint URL (args[0]): the response is canned per round.
  const init = args[1];
  const i = fetchCalls++;
  fetchBodies.push(parseJsonObject(typeof init?.body === 'string' ? init.body : '{}'));
  const body = i < 15 ? sseToolRound(100 + i, i) : sseTextRound(200);
  return Promise.resolve(new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
};
const oaLedger = newTurnUsage('proof-session');
const oaCheckpoint = newTurnCheckpoint();
let oaText = '';
try {
  oaText = await streamOpenAICompatible(
    'https://fake-endpoint-step15.test/v1/chat/completions',
    'fake-key-for-proof',
    'probe-model-step15',
    {},
    [{ role: 'user', content: 'build a test landing page' }],
    'general',
    sendEvent,
    { sessionId: 'proof-session' },
    {},
    'build a test landing page',
    'build a test landing page',
    undefined,
    true,
    undefined,
    oaLedger,
    oaCheckpoint,
  );
} finally {
  globalThis.fetch = origFetch;
}
assert.ok(oaText.includes('Final summary text.'), `OA loop must return the final text, got: ${oaText.slice(0, 200)}`);
assert.strictEqual(fetchCalls, 16, `OA loop must run 16 rounds, got ${String(fetchCalls)}`);
const { selectTurnTools } = await import('../server/agent/geminiService.ts');
const expectedOaToolCount = selectTurnTools(serverTools, {
  pairingId: null,
  mode: 'general',
  prompt: 'build a test landing page',
  browserWork: false,
  isBuildOrAction: true,
}).length;
for (let r = 0; r < 15; r++) {
  const body = fetchBodies[r];
  const tools = Array.isArray(body.tools) ? body.tools : [];
  assert.ok(tools.length === expectedOaToolCount,
    `round ${String(r)} must send the ${String(expectedOaToolCount)} turn-scoped tools, got ${String(tools.length)}`);
}
assert.ok(!('tools' in fetchBodies[15]), `final round must send NO tools, got keys: ${Object.keys(fetchBodies[15]).join(', ')}`);
assert.ok(!('tool_choice' in fetchBodies[15]), 'final round must not set tool_choice either');
assert.strictEqual(oaCheckpoint.roundsCompleted, 16, 'OA checkpoint must count all 16 rounds');
assert.ok(oaCheckpoint.openAiMessages && oaCheckpoint.openAiMessages.length > 10,
  `OA checkpoint must keep the accumulated messages, got ${String(oaCheckpoint.openAiMessages?.length)}`);
assert.ok(oaCheckpoint.calledAnyTool, 'OA checkpoint must record tool calls');
// Ledger: EVERY round records a step now (R1 F-02: tool-call rounds are
// metered too, not just the terminal text round) — 15 tool rounds + the
// final text round = 16 steps — and each must be REAL provider usage,
// not an estimate.
assert.strictEqual(oaLedger.steps.length, 16, `OA ledger should hold one step per round, got ${String(oaLedger.steps.length)}`);
for (let r = 0; r < 15; r++) {
  const s = oaLedger.steps[r];
  assert.strictEqual(s.estimated, false, `round ${String(r)} ledger step must be provider-reported, not estimated`);
  assert.strictEqual(s.promptTokens, 100 + r, `round ${String(r)} prompt tokens must be the real ${String(100 + r)}, got ${String(s.promptTokens)}`);
  assert.strictEqual(s.completionTokens, 10, `round ${String(r)} completion tokens must be the real 10, got ${String(s.completionTokens)}`);
}
const step = oaLedger.steps[15];
assert.strictEqual(step.estimated, false, 'final-round ledger step must be provider-reported, not estimated');
assert.strictEqual(step.promptTokens, 200, `final-round prompt tokens must be the real 200, got ${String(step.promptTokens)}`);
assert.strictEqual(step.completionTokens, 10, `final-round completion tokens must be the real 10, got ${String(step.completionTokens)}`);
console.log(`(c) OA loop: rounds 0-14 sent ${String(expectedOaToolCount)} turn-scoped tools (of ${String(coreToolCount)} core), final round 15 sent NO tools; (b) ledger step is real usage 200/10, estimated=false`);

// --- (a) OA checkpoint resume: a second drive reuses the messages --------
let resumeFetchCalls = 0;
globalThis.fetch = (): Promise<Response> => {
  // Stub ignores the endpoint URL: the response is always the canned text round.
  resumeFetchCalls++;
  return Promise.resolve(new Response(sseTextRound(300), { status: 200, headers: { 'Content-Type': 'text/event-stream' } }));
};
// A20-M24: the resumed drive gets ZERO further rounds — the checkpoint
// already used the whole 16-round budget, and the old Math.max(1, 0)
// granted a 17th round on every budget-exhausted resume. The first
// drive already completed and committed its text, so the resume returns
// that text with no fetch (a spent budget with no committed text
// throws the budget-exhausted state instead).
let oaResumedText = '';
try {
  oaResumedText = await streamOpenAICompatible(
    'https://fake-endpoint-step15.test/v1/chat/completions',
    'fake-key-for-proof',
    'probe-model-step15',
    {},
    [{ role: 'user', content: 'build a test landing page' }],
    'general',
    sendEvent,
    { sessionId: 'proof-session' },
    {},
    'build a test landing page',
    'build a test landing page',
    undefined,
    true,
    undefined,
    newTurnUsage('proof-session'),
    oaCheckpoint,
  );
} finally {
  globalThis.fetch = origFetch;
}
// R4 L-5: the M2 test override reset used to sit after this point with
// no finally around it, so a throwing assertion above left the
// override set for any in-process importer. The reset (and the preview
// server close) now run in a finally, whatever the assertions do.
try {
  assert.strictEqual(resumeFetchCalls, 0, `resumed OA turn at a spent budget runs zero further rounds, got ${String(resumeFetchCalls)} fetches`);
  assert.ok(oaResumedText.includes('Final summary text.'), `resumed OA turn must return the first drive's committed text, got: ${oaResumedText.slice(0, 200)}`);
  assert.strictEqual(oaCheckpoint.roundsCompleted, 16, 'resumed OA turn shares the round budget (16 + 0, no 17th round)');
  assert.ok(oaCheckpoint.openAiMessages.length > 10,
    `resumed OA turn must keep the accumulated messages in the checkpoint, got ${String(oaCheckpoint.openAiMessages.length)}`);
  console.log('(a) OA checkpoint resume: second drive at a spent budget returns the committed text, 0 fetches, rounds stay 16');
} finally {
  previewServer.close();
  setRouterKnownModelsForTests(null);
}

console.log('step15 proof: PASS');
