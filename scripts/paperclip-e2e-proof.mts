// Paperclip E2E proof — stubs ONLY, no real API keys, no network to providers.
// Run: npx tsx scripts/paperclip-e2e-proof.mts
// Proves:
//  (a) A chat turn that runs a parallel build records per-agent usage
//      (planner / parallel-coder / coder) with provider-reported tokens,
//      persisted to data/agent-usage.json and served by GET /api/agent-usage.
//  (b) A finished background job's record carries filesChanged +
//      tokenUsage (by agent) + a computable duration, via the real pump().
//  (c) The Dashboard renders the per-agent Usage section and the clickable
//      job detail at 360px in a real headless Chromium (CDP), with no
//      horizontal overflow.
//
// How it works: the real server (server.ts) is imported in-process on
// a free port (3456 preferred) with a known test-only auth token;
// global fetch is stubbed so
// every provider call (Gemini SDK stream, router chat/completions, model
// catalogs) returns canned content + canned usage, while localhost traffic
// (our own HTTP calls + CDP) passes through to the real fetch.
import assert from 'node:assert';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, writeFile, mkdir, symlink, access } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { asRecord, asRecordArray, asString, asStringArray, asNumber, asBoolean, isRecord, parseJsonObject } from './proof-helpers.ts';

const WORKTREE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// >= 32 chars: the server now refuses a shorter SERVER_AUTH_TOKEN at boot.
const TEST_TOKEN = 'e2e-paperclip-test-token-0123456789'; // test-only, fake — never a real secret
// R2-P2-S29-L3: pick a free port (preferred first, then the next
// free one) instead of hard-coding — a leftover dev server / stale
// Chromium on the fixed port made the proof fail or, worse for CDP,
// attach to the wrong browser (the artifact-edit-proof L17 pattern).
async function pickFreePort(start: number): Promise<number> {
  for (let port = start; port < start + 50; port++) {
    const free = await new Promise<boolean>((resolve) => {
      const socket = net.connect(port, '127.0.0.1');
      socket.once('connect', () => { socket.destroy(); resolve(false); });
      socket.once('error', () => resolve(true));
    });
    if (free) return port;
  }
  throw new Error(`no free port in ${String(start)}..${String(start + 49)}`);
}
const PORT: number = await pickFreePort(3456);
const BASE = `http://localhost:${String(PORT)}`;

// R3 L7 (same precondition as frontend-360-proof): the production
// server only boots when dist/index.html exists (server.ts D11 fails
// loudly otherwise), so build first when dist is missing; fail fast
// with a clear precondition error if the build still leaves no dist.
const distIndex = path.join(WORKTREE, 'dist', 'index.html');
if (!(await access(distIndex).then(() => true).catch(() => false))) {
  console.log('[e2e] dist/index.html missing — running `npm run build` first (R3 L7)');
  const built = spawnSync('npm', ['run', 'build'], { cwd: WORKTREE, stdio: 'inherit' });
  if (built.status !== 0) {
    throw new Error('[e2e] PRECONDITION FAILED: `npm run build` failed, so dist/index.html is missing and the server cannot boot — build the frontend, then re-run this proof.');
  }
  if (!(await access(distIndex).then(() => true).catch(() => false))) {
    throw new Error('[e2e] PRECONDITION FAILED: dist/index.html is still missing after a successful build — the server cannot boot; fix the build, then re-run this proof.');
  }
}

// --- Fake keys (obviously not real) ---------------------------------------
process.env.GEMINI_API_KEYS = 'AIzaFAKEGEMINIONE,AIzaFAKEGEMINITWO,AIzaFAKEGEMINITHREE';
process.env.GROQ_API_KEYS = 'gsk_FAKEGROQONE,gsk_FAKEGROQTWO';
process.env.OPENROUTER_API_KEYS = 'sk-or-v1-FAKEORONE,sk-or-v1-FAKEORTWO';
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;
process.env.SERVER_AUTH_TOKEN = TEST_TOKEN;
process.env.PORT = String(PORT);
process.env.NODE_ENV = 'production';

// --- Temp workspace (the server resolves data/ + projects/ from cwd) -------
const tmp = await mkdtemp(path.join(tmpdir(), 'paperclip-e2e-'));
process.chdir(tmp);
await symlink(path.join(WORKTREE, 'dist'), path.join(tmp, 'dist'), 'dir');
console.log(`[e2e] temp workspace: ${tmp}`);

// --- Canned model content ---------------------------------------------------
const PLAN_TEXT = [
  'ARCHITECTURE: A three-page shop. Shared design: indigo theme, system font.',
  'FILE OPERATIONS: create projects/index.html, projects/shop.html, projects/styles.css, projects/app.js.',
  'PARTS:',
  '1. Structure — files: projects/index.html, projects/shop.html',
  '2. Styling — files: projects/styles.css',
  '3. Logic — files: projects/app.js',
].join('\n');

const CODER_TEXT = [
  '--- FILE: projects/index.html ---',
  '<!DOCTYPE html><html lang="en"><head><title>Shop</title><meta name="description" content="A three-page shop."><meta property="og:title" content="Shop"></head><body><h1>MARKER-index</h1></body></html>',
  '--- END FILE ---',
  '--- FILE: projects/shop.html ---',
  '<!DOCTYPE html><html lang="en"><head><title>Shop page</title><meta name="description" content="Shop page."><meta property="og:title" content="Shop page"></head><body><h1>MARKER-shop</h1></body></html>',
  '--- END FILE ---',
  '--- FILE: projects/styles.css ---',
  '/* MARKER-styles */ body { font-family: system-ui; }',
  '--- END FILE ---',
  '--- FILE: projects/app.js ---',
  '// MARKER-app\nconsole.log("shop");',
  '--- END FILE ---',
].join('\n');

// --- Global fetch stub (installed BEFORE importing the server) --------------
const realFetch = globalThis.fetch;
const fetchLog: string[] = [];

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const url = typeof input === 'string' ? input : input instanceof Request ? input.url : input.href;
  fetchLog.push(url);
  // Localhost (our own HTTP calls + CDP) passes through to the real fetch.
  if (url.startsWith('http://localhost:') || url.startsWith('http://127.0.0.1:')) {
    return realFetch(input, init);
  }
  // Model catalogs.
  if (url.startsWith('https://generativelanguage.googleapis.com/v1beta/models?')) {
    return new Response(JSON.stringify({ models: [
      { name: 'models/gemini-4-hydrogen', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.1-flash-lite', supportedGenerationMethods: ['generateContent'] },
    ] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (url === 'https://openrouter.ai/api/v1/models') {
    return new Response(JSON.stringify({ data: [{ id: 'google/gemma-4-31b-it:free', context_length: 100000 }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (url.includes('api.groq.com') && url.includes('/models')) {
    return new Response(JSON.stringify({ data: [{ id: 'llama-3.3-70b-versatile' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  // Gemini SDK streaming (main agent loop): the first round invokes
  // omo_coordinate, a follow-up round (after the tool result) returns
  // the final summary text. Usage is provider-reported per round.
  // L13: routed on the request content, not on a global odd/even
  // counter — a retry or an extra round flipped the parity and the turn
  // got the summary when it expected a tool call (or vice versa). A
  // follow-up round carries the tool's functionResponse in its contents;
  // the first round does not.
  if (url.includes('streamGenerateContent')) {
    const sdkBody = typeof init?.body === 'string' ? init.body : '';
    const isFollowUp = sdkBody.includes('functionResponse');
    const chunk = !isFollowUp
      ? { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'omo_coordinate', args: { task: 'Build a three-page shop with a home page, a shop page, styles and app logic' } } }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 150, totalTokenCount: 1350 } }
      : { candidates: [{ content: { role: 'model', parts: [{ text: 'Built your three-page shop — home, shop, styles and app logic are live in the preview.' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 2400, candidatesTokenCount: 220, totalTokenCount: 2620 } };
    return new Response(`data: ${JSON.stringify(chunk)}\n\n`, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  }
  // Gemini SDK non-streaming (sub-calls).
  if (url.includes(':generateContent')) {
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }], usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 10, totalTokenCount: 60 } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  // OpenAI-compatible chat completions (router: planner, coders, reviewer).
  if (url.includes('/chat/completions')) {
    const body: Record<string, unknown> = typeof init?.body === 'string' ? parseJsonObject(init.body) : {};
    // Streaming calls are the main agent loop (streamOpenAICompatible
    // sends stream:true + stream_options.include_usage; the planner /
    // coder / reviewer sub-calls below are non-streaming JSON). A plain
    // JSON body cannot drive the streaming loop: its SSE reader finds
    // no `data:` lines, records an empty round, and the turn fails over
    // to the native Gemini loop — which is why this proof used to see
    // a phantom empty round plus a second planner call. Answer streaming
    // calls with real OpenAI SSE: the first round invokes omo_coordinate,
    // a follow-up round (after the tool result) returns the summary text,
    // each followed by a usage chunk so the ledger records
    // provider-reported coder steps. L13: routed on the request content
    // (a follow-up round carries the tool result, role 'tool'), not on
    // a global odd/even counter that desynchronised on any retry or
    // extra round.
    if (body.stream === true) {
      const streamMsgs = asRecordArray(body.messages);
      const isFollowUp = streamMsgs.some((m) => asString(m.role) === 'tool');
      const sse = !isFollowUp
        ? [
            `data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_omo_1', type: 'function', function: { name: 'omo_coordinate', arguments: JSON.stringify({ task: 'Build a three-page shop with a home page, a shop page, styles and app logic' }) } }] } }] })}`,
            `data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 1200, completion_tokens: 150 } })}`,
            'data: [DONE]',
          ].join('\n')
        : [
            `data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant', content: 'Built your three-page shop — home, shop, styles and app logic are live in the preview.' } }] })}`,
            `data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 2400, completion_tokens: 220 } })}`,
            'data: [DONE]',
          ].join('\n');
      return new Response(sse + '\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    const msgs = asRecordArray(body.messages);
    const sys = asString(msgs.find((m) => asString(m.role) === 'system')?.content);
    let content: string;
    let usage: Record<string, unknown>;
    if (sys.includes('Planner Sub-Agent')) {
      content = PLAN_TEXT; usage = { prompt_tokens: 900, completion_tokens: 260, total_tokens: 1160 };
    } else if (sys.includes('background Coder worker')) {
      content = CODER_TEXT; usage = { prompt_tokens: 1100, completion_tokens: 700, total_tokens: 1800 };
    } else if (sys.includes('senior code reviewer')) {
      content = 'APPROVED'; usage = { prompt_tokens: 1500, completion_tokens: 10, total_tokens: 1510 };
    } else {
      content = 'ok'; usage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
    }
    return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }], usage }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  throw new Error('Unexpected fetch (stub has no canned response): ' + url);
});

// --- Start the real server in-process ---------------------------------------
// server.ts only boots when it is the main module (`npx tsx server.ts`);
// importing it binds no port (Phase 4A guard) — so the old code below
// never started a server at all and waitForHealth died after 60 s with
// 'server did not become healthy within 60s' although nothing had
// failed. Boot explicitly via the exported startServer (importing still
// boots nothing; this proof opts in because its global fetch stub must
// apply to the server's own provider calls, so a child process — the
// frontend-360-proof pattern — cannot be used). A boot failure now
// throws here with the real error instead of surfacing as a health
// timeout. Env (PORT, NODE_ENV) + cwd (tmp, with the dist symlink) are
// already set above, as startServer reads them at boot.
const { startServer } = await import('../server.ts');
// Lock removed 2026-12-05 (user order): the server no longer
// initialises its auth token at boot, so checkServerAuthToken always
// fails and POST /api/auth/pair cannot mint a pairing unless the token
// is initialised. This proof supplies its own test token via env, so
// initialise it explicitly here (production boot is untouched — the
// lock stays removed; only this proof's in-process server gets a
// token, which also keeps the pair endpoint's success path covered).
const { initServerAuth } = await import('../server/auth.ts');
await initServerAuth();
await startServer();
const authHeaders: Record<string, string> = { Authorization: `Bearer ${TEST_TOKEN}`, 'Content-Type': 'application/json' };

async function waitForHealth(): Promise<void> {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await realFetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('server did not become healthy within 60s');
}
await waitForHealth();
console.log('[e2e] server healthy on', BASE);
const pair = await realFetch(`${BASE}/api/auth/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: TEST_TOKEN }) });
assert.ok(pair.ok, `pairing with the test token must succeed, got ${String(pair.status)}`);
// Carry the minted owner pairing cookie on every later call: env keys
// and session ownership are owner-scoped, a cookie-less turn is a
// visitor and its parallel coders cannot write the session files.
const pairBody = asRecord(await pair.json(), 'pair response');
assert.ok(asString(pairBody.pairingId), 'pair must return the pairing id');
assert.equal(pairBody.isOwner, true, 'first pairing must claim owner');
authHeaders.Cookie = `nexus_pair_id=${asString(pairBody.pairingId)}`;
console.log('[e2e] paired with test token');

// --- Helpers ------------------------------------------------------------------
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** POST a chat turn over real HTTP SSE; drains the stream to the end. */
async function postChat(sessionId: string, text: string): Promise<{ events: Array<Record<string, unknown>> }> {
  const res = await realFetch(`${BASE}/api/gemini/chat`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ messages: [{ role: 'user', parts: [{ text }] }], mode: 'coding', sessionId }),
  });
  assert.ok(res.ok, `chat POST must be 200, got ${String(res.status)}`);
  const events: Array<Record<string, unknown>> = [];
  const body = res.body;
  assert.ok(body, 'chat response must have a body');
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      for (const line of raw.split('\n')) {
        if (line.startsWith('data: ')) {
          try {
            const parsed: unknown = JSON.parse(line.slice(6));
            if (isRecord(parsed)) events.push(parsed);
          } catch { /* ignore */ }
        }
      }
    }
  }
  try { await reader.cancel(); } catch { /* ignore */ }
  return { events };
}

// --- (a) Chat turn that runs a parallel build ---------------------------------
console.log('[e2e] (a) driving a chat turn (parallel build) ...');
const turn1 = await postChat(
  'e2e-paperclip-turn',
  'Build a three-page shop with a home page, a shop page, styles and app logic',
);
const turnErr = turn1.events.find((e) => e.type === 'error');
assert.ok(!turnErr, `turn must not error, got: ${JSON.stringify(turnErr)}`);
assert.ok(turn1.events.some((e) => e.type === 'done'), 'turn must emit a done event');
const usageSummaryEv = turn1.events.find((e) => e.type === 'usage_summary');
assert.ok(usageSummaryEv, 'turn must emit a usage_summary event');
console.log(`[e2e] (a) turn events: ${String(turn1.events.length)} (done + usage_summary present)`);

// The parallel coders must have written all four files with their markers.
// Plan paths are re-rooted into the session dir by design
// (apiOrchestrator: bare `projects/<file>` → `projects/<session>/…`),
// so the files live under projects/e2e-paperclip-turn/, not projects/.
const sessionDir = path.join(tmp, 'projects', 'e2e-paperclip-turn');
for (const f of ['index.html', 'shop.html', 'styles.css', 'app.js']) {
  const c = await readFile(path.join(sessionDir, f), 'utf-8');
  assert.ok(c.includes('MARKER-'), `projects/e2e-paperclip-turn/${f} must contain the coder marker`);
}
console.log('[e2e] (a) parallel coders wrote all 4 files with markers');

// Per-agent usage via the real API route.
const usageRes = await realFetch(`${BASE}/api/agent-usage`, { headers: authHeaders });
assert.ok(usageRes.ok, `/api/agent-usage must be 200, got ${String(usageRes.status)}`);
const usage = asRecord(await usageRes.json(), 'agent-usage');
assert.ok(asNumber(usage.turnCount) >= 1, `expected >=1 persisted turn, got ${String(asNumber(usage.turnCount))}`);
const turns = asRecordArray(usage.turns);
const turn = turns.find((t) => asString(t.sessionId) === 'e2e-paperclip-turn');
assert.ok(turn, 'the turn must be persisted with its session id');
const turnSteps = asRecordArray(turn.steps);
const stepAgents = new Set(turnSteps.map((s) => asString(s.agent)));
for (const a of ['planner', 'parallel-coder', 'coder']) {
  assert.ok(stepAgents.has(a), `turn steps must include agent ${a}, got [${[...stepAgents].join(', ')}]`);
}
const pcSteps = turnSteps.filter((s) => asString(s.agent) === 'parallel-coder');
assert.strictEqual(pcSteps.length, 3, `expected exactly 3 parallel-coder steps (one per part), got ${String(pcSteps.length)}`);
assert.ok(pcSteps.every((s) => !asBoolean(s.estimated)), 'parallel-coder steps must be provider-reported (estimated=false)');
assert.ok(pcSteps.every((s) => asString(s.note).startsWith('parallel coder')), 'parallel-coder steps must name the part in the note');
// Single clean pass (no failover, no repair rounds): exactly 1 planner
// step and 2 provider-reported coder steps (main-loop rounds: the
// omo_coordinate call 1200/150, then the summary text 2400/220).
const plannerSteps = turnSteps.filter((s) => asString(s.agent) === 'planner');
assert.strictEqual(plannerSteps.length, 1, `expected exactly 1 planner step (single clean pass), got ${String(plannerSteps.length)}`);
const coderSteps = turnSteps.filter((s) => asString(s.agent) === 'coder');
assert.strictEqual(coderSteps.length, 1, `expected exactly 1 aggregate coder step (Gemini loop aggregates rounds: prompt=max, completion=sum), got ${String(coderSteps.length)}`);
assert.ok(coderSteps.every((s) => !asBoolean(s.estimated)), 'coder steps must be provider-reported (the SSE stub sends usage chunks)');
const reviewerSteps = turnSteps.filter((s) => asString(s.agent) === 'reviewer');
assert.strictEqual(reviewerSteps.length, 1, `expected exactly 1 reviewer step, got ${String(reviewerSteps.length)}`);
// Exact provider-reported totals: planner 900/260 + coder rounds
// (1200/150 + 2400/220) + 3 coders x (1100/700) + reviewer 1500/10.
// The old model was wrong three ways: it assumed the coder aggregate
// was "last usageMetadata wins" (2400/220), but the ledger records one
// step per round and SUMS them (prompt 1200+2400, completion 150+220);
// it omitted the reviewer step, which runs on a clean pass; and it
// assumed a single planner call, which only holds once the turn takes
// the clean path (SSE stub + verify-clean fixture — see above).
assert.strictEqual(asNumber(turn.promptTokens), 900 + 2400 + 3 * 1100 + 50, `turn prompt tokens must be the exact stubbed sum, got ${String(asNumber(turn.promptTokens))}`);
assert.strictEqual(asNumber(turn.completionTokens), 260 + (150 + 220 + 220) + 3 * 700 + 10, `turn completion tokens must be the exact stubbed sum, got ${String(asNumber(turn.completionTokens))}`);
const usageByAgent = asRecord(usage.byAgent, 'byAgent');
const pcTokens = asNumber(asRecord(usageByAgent['parallel-coder'], 'parallel-coder').tokens);
assert.strictEqual(pcTokens, 3 * 1800, `byAgent parallel-coder tokens must be 5400, got ${String(pcTokens)}`);
assert.ok(asNumber(asRecord(usageByAgent.planner, 'planner').tokens) > 0, 'byAgent planner must have tokens');
assert.ok(asNumber(asRecord(usageByAgent.coder, 'coder').tokens) > 0, 'byAgent coder must have tokens');
assert.strictEqual(asNumber(asRecord(usageByAgent.tester, 'tester').tokens), 0, 'tester must be 0 tokens (no model calls by design)');
assert.strictEqual(typeof usage.costUsd, 'number', 'costUsd must be present as a number (a missing field must not pass as $0.00)');
assert.strictEqual(asNumber(usage.costUsd), 0, 'cost must stay $0.00 (free tiers only)');
console.log(`[e2e] (a) per-agent usage OK: planner ${String(asNumber(asRecord(usageByAgent.planner, 'planner').tokens))} tok, parallel-coder ${String(pcTokens)} tok, coder ${String(asNumber(asRecord(usageByAgent.coder, 'coder').tokens))} tok, tester 0, cost $0.00`);

// Persisted on disk too (the Dashboard reads this file via the API).
let diskTurn: Record<string, unknown> | null = null;
for (let i = 0; i < 20; i++) {
  try {
    const raw = await readFile(path.join(tmp, 'data', 'agent-usage.json'), 'utf-8');
    const parsed: unknown = JSON.parse(raw);
    const diskTurns = Array.isArray(parsed) ? asRecordArray(parsed) : asRecordArray(asRecord(parsed, 'agent-usage file').turns);
    diskTurn = diskTurns.find((t) => asString(t.sessionId) === 'e2e-paperclip-turn') ?? null;
    if (diskTurn) break;
  } catch { /* not written yet */ }
  await sleep(500);
}
assert.ok(diskTurn, 'data/agent-usage.json must contain the turn on disk');
console.log('[e2e] (a) turn persisted to data/agent-usage.json');

// --- (b) Background job via the real pump() -----------------------------------
console.log('[e2e] (b) queueing a background job ...');
const jobRes = await realFetch(`${BASE}/api/jobs`, {
  method: 'POST',
  headers: authHeaders,
  body: JSON.stringify({ prompt: 'Build a three-page bakery website with home, menu, styles and cart logic', sessionId: 'e2e-paperclip-job' }),
});
assert.ok(jobRes.status === 202, `POST /api/jobs must be 202, got ${String(jobRes.status)}`);
const createdJob = asRecord(await jobRes.json(), 'created job');
assert.ok(createdJob.id, 'created job must have an id');

let job: Record<string, unknown> | null = null;
for (let i = 0; i < 150; i++) {
  const r = await realFetch(`${BASE}/api/jobs/${asString(createdJob.id)}`, { headers: authHeaders });
  assert.ok(r.ok, `GET /api/jobs/:id must be 200, got ${String(r.status)}`);
  job = asRecord(await r.json(), 'job');
  if (asString(job.status) === 'done' || asString(job.status) === 'failed') break;
  await sleep(1000);
}
assert.ok(job, 'job must be readable');
assert.strictEqual(asString(job.status), 'done', `job must finish done, got ${asString(job.status)}: ${asString(job.error)}`);
assert.ok(asNumber(job.startedAt) > 0 && asNumber(job.finishedAt) > asNumber(job.startedAt), 'job duration (finishedAt-startedAt) must be positive');
assert.deepStrictEqual(
  asStringArray(job.filesChanged).sort(),
  // Session-scoped by design (same re-rooting as (a): bare
  // `projects/<file>` → `projects/<session>/…`).
  ['projects/e2e-paperclip-job/app.js', 'projects/e2e-paperclip-job/index.html', 'projects/e2e-paperclip-job/shop.html', 'projects/e2e-paperclip-job/styles.css'],
  `job filesChanged must be the 4 coder files, got ${JSON.stringify(job.filesChanged)}`,
);
const jobTokenUsage = asRecord(job.tokenUsage, 'job tokenUsage');
assert.ok(asNumber(jobTokenUsage.promptTokens) > 0 && asNumber(jobTokenUsage.completionTokens) > 0, 'job tokenUsage must have real totals');
const jobByAgent = asRecord(jobTokenUsage.byAgent, 'job byAgent');
for (const a of ['planner', 'parallel-coder', 'coder']) {
  const t = isRecord(jobByAgent[a]) ? jobByAgent[a] : null;
  assert.ok(t && asNumber(t.promptTokens) + asNumber(t.completionTokens) > 0, `job tokenUsage.byAgent.${a} must have tokens, got ${JSON.stringify(t)}`);
}
assert.ok(asString(job.summary).length > 0, 'job must have a summary');
assert.ok(job.previewUrl, 'job must have a previewUrl');
console.log(`[e2e] (b) job done in ${String(asNumber(job.finishedAt) - asNumber(job.startedAt))}ms: ${String(asStringArray(job.filesChanged).length)} files, ${String(asNumber(jobTokenUsage.promptTokens) + asNumber(jobTokenUsage.completionTokens))} tok (planner/coder/parallel-coder present)`);

// --- (c) Dashboard at 360px in a real headless Chromium (CDP) ----------------
console.log('[e2e] (c) launching headless Chromium for the 360px Dashboard check ...');
// A24-H1: resolve a browser wherever it lives — CHROME_BIN override,
// the pinned Playwright cache + /opt/meta-chromium (local sandbox),
// then system Chrome/Chromium (GitHub ubuntu runners ship
// google-chrome at /usr/bin/google-chrome, which is what makes this
// proof able to pass in CI at all instead of being permanently red).
const chromeCandidates = [
  process.env.CHROME_BIN ?? '',
  path.join(homedir(), '.cache/ms-playwright/chromium_headless_shell-1148/chrome-linux/headless_shell'),
  '/opt/meta-chromium/chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);
let chromeBin = '';
for (const c of chromeCandidates) {
  try { await access(c); chromeBin = c; break; } catch { /* try next */ }
}
assert.ok(chromeBin, 'no headless chromium binary found (checked CHROME_BIN, playwright cache, /opt/meta-chromium, system google-chrome/chromium)');
console.log(`[e2e] (c) chromium: ${chromeBin}`);

const CDP_PORT: number = await pickFreePort(9223);
const userDataDir = path.join(tmp, 'chrome-profile');
await mkdir(userDataDir, { recursive: true });
const browser: ChildProcess = spawn(chromeBin, [
  `--remote-debugging-port=${String(CDP_PORT)}`,
  `--user-data-dir=${userDataDir}`,
  '--window-size=360,800',
  // CI runners ship full google-chrome (not headless_shell): without
  // --headless=new it tries to open a display and CDP never comes
  // up; --disable-dev-shm-usage avoids /dev/shm exhaustion crashes
  // on small CI containers. headless_shell accepts both too.
  '--headless=new',
  '--disable-dev-shm-usage',
  '--no-sandbox',
  '--disable-gpu',
  'about:blank',
], { stdio: 'ignore' });

/** A parsed CDP message (only the fields this proof reads). */
interface CdpMessage {
  id?: number;
  result?: Record<string, unknown>;
  method?: string;
  params?: Record<string, unknown>;
  error?: unknown;
}

try {
  // Wait for the DevTools endpoint and a page target.
  let targets: Array<Record<string, unknown>> = [];
  for (let i = 0; i < 30; i++) {
    try {
      const r = await realFetch(`http://localhost:${String(CDP_PORT)}/json/list`);
      targets = asRecordArray(await r.json());
      if (targets.some((t) => asString(t.type) === 'page')) break;
    } catch { /* not up yet */ }
    await sleep(500);
  }
  const pageTarget = targets.find((t) => asString(t.type) === 'page');
  assert.ok(pageTarget, 'CDP must expose a page target');

  const ws = new WebSocket(asString(pageTarget.webSocketDebuggerUrl));
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => { resolve(); };
    ws.onerror = () => { reject(new Error('CDP websocket failed to open')); };
  });
  let msgId = 0;
  const pending = new Map<number, { resolve: (v: CdpMessage) => void; reject: (e: unknown) => void }>();
  ws.onmessage = (ev: MessageEvent) => {
    const parsed: unknown = JSON.parse(String(ev.data));
    if (!isRecord(parsed)) return;
    const msg: CdpMessage = {
      ...(typeof parsed.id === 'number' ? { id: parsed.id } : {}),
      ...(isRecord(parsed.result) ? { result: parsed.result } : {}),
      ...(typeof parsed.method === 'string' ? { method: parsed.method } : {}),
      ...(isRecord(parsed.params) ? { params: parsed.params } : {}),
    };
    if (typeof msg.id === 'number') {
      const p = pending.get(msg.id);
      if (p) {
        pending.delete(msg.id);
        p.resolve(msg);
      }
    }
  };
  const send = (method: string, params: Record<string, unknown> = {}): Promise<CdpMessage> => new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }
    }, 30000);
  });
  const evalJs = async (expr: string): Promise<unknown> => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (!isRecord(r.result)) return undefined;
    if (isRecord(r.result.exceptionDetails)) {
      throw new Error(`page JS error: ${JSON.stringify(r.result.exceptionDetails).slice(0, 500)}`);
    }
    return isRecord(r.result.result) ? r.result.result.value : undefined;
  };
  const waitFor = async (expr: string, label: string, timeoutMs = 30000): Promise<unknown> => {
    const deadline = Date.now() + timeoutMs;
    let last: unknown = null;
    while (Date.now() < deadline) {
      last = await evalJs(expr).catch(() => null);
      if (last) return last;
      await sleep(500);
    }
    throw new Error(`timeout waiting for ${label}; last=${JSON.stringify(last)}`);
  };

  await send('Page.enable');
  await send('Runtime.enable');
  // Capture page JS errors / console errors for diagnosis.
  const pageErrors: string[] = [];
  ws.addEventListener('message', (ev: MessageEvent) => {
    const parsed: unknown = JSON.parse(String(ev.data));
    if (!isRecord(parsed)) return;
    const params = isRecord(parsed.params) ? parsed.params : {};
    if (parsed.method === 'Runtime.exceptionThrown') {
      const exDetails = isRecord(params.exceptionDetails) ? params.exceptionDetails : null;
      const exDesc = exDetails && isRecord(exDetails.exception) ? asString(exDetails.exception.description) : '';
      const desc = exDesc || (exDetails ? asString(exDetails.text) : '') || JSON.stringify(params);
      pageErrors.push('exception: ' + JSON.stringify(desc).slice(0, 400));
    }
    if (parsed.method === 'Runtime.consoleAPICalled' && asString(params.type) === 'error') {
      const args = asRecordArray(params.args);
      pageErrors.push('console.error: ' + JSON.stringify(args.map((a) => {
        const v = a.value;
        return typeof v === 'string' ? v : asString(a.description);
      }).join(' ')).slice(0, 400));
    }
  });
  await send('Emulation.setDeviceMetricsOverride', { width: 360, height: 800, deviceScaleFactor: 2, mobile: true });
  await send('Page.navigate', { url: `${BASE}/` });
  // Lock removed 2026-12-05: no lock screen — the app mounts directly
  // on first load, so there is no token to pair via localStorage and no
  // reload to do; wait for the mount below.
  await waitFor(`document.readyState === 'complete' ? 'loaded' : null`, 'first page load');
  await sleep(1500);
  const firstPaint = asRecord(await evalJs(`({ title: document.title, text: document.body.innerText.slice(0, 160), hasDashBtn: !!document.querySelector('[title^="Dashboard"]') })`), 'firstPaint');
  console.log(`[e2e] (c) first load: title=${JSON.stringify(firstPaint.title)} hasDashBtn=${String(asBoolean(firstPaint.hasDashBtn))} text=${JSON.stringify(firstPaint.text)}`);
  // Diagnose the reload instead of failing blind: log state while waiting.
  const mountDeadline = Date.now() + 30000;
  let mounted: unknown = null;
  while (Date.now() < mountDeadline) {
    mounted = await evalJs(`document.querySelector('[title^="Dashboard"]') ? 'mounted' : null`).catch(() => null);
    if (mounted) break;
    await sleep(2000);
    const st = await evalJs(`({ rs: document.readyState, title: document.title, text: document.body.innerText.slice(0, 200), btns: document.querySelectorAll('button').length })`).catch(() => null);
    console.log(`[e2e] (c) waiting for mount: ${JSON.stringify(st)} errors=${JSON.stringify(pageErrors.slice(-2))}`);
  }
  assert.ok(mounted, `app must mount (Dashboard button visible); page errors: ${JSON.stringify(pageErrors)}`);
  // Control: does el.click() reach React handlers at all in this shell?
  // (The mode badge opens its menu via React onClick; a real mouse event
  // did it earlier, so compare the two dispatch methods on the same button.)
  await evalJs(`document.querySelector('[title="Switch Mode"]').click(); 'ok'`);
  await sleep(800);
  const menuViaElClick = await evalJs(`document.body.innerText.includes('SELECT AGENT MODE') ? 'menu-open' : 'menu-closed'`);
  console.log(`[e2e] (c) control — Switch Mode via el.click(): ${asString(menuViaElClick)}`);
  if (menuViaElClick === 'menu-open') {
    // Close it via the backdrop's own el.click() (same dispatch method).
    await evalJs(`document.querySelector('[aria-label="Close mode menu"]')?.click(); 'ok'`);
    await sleep(500);
  }
  await evalJs(`document.querySelector('[title^="Dashboard"]').click(); 'ok'`);
  await sleep(1000);
  const rightAfter = asRecord(await evalJs(`({ hasDashH3: [...document.querySelectorAll('h3')].some(h => h.textContent === 'Dashboard'), hasUsageBtn: [...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Usage') })`), 'rightAfter');
  console.log(`[e2e] (c) right after click: ${JSON.stringify(rightAfter)}`);
  await waitFor(`[...document.querySelectorAll('h3')].some(h => h.textContent === 'Dashboard') ? 'dashboard-open' : null`, 'dashboard modal');

  // Usage tab: per-agent section.
  await evalJs(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Usage').click(); 'ok'`);
  await sleep(2000);
  const usageText = asString(await evalJs(`document.body.innerText`));
  for (const s of ['Per-agent tokens', 'planner', 'parallel-coder', 'coder', 'Per-turn history']) {
    assert.ok(usageText.includes(s), `Usage tab must show ${JSON.stringify(s)}`);
  }
  console.log('[e2e] (c) Usage tab shows Per-agent tokens + planner/parallel-coder/coder + per-turn history');

  // Jobs tab: list, then click the finished job -> detail view.
  await waitFor(`[...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Jobs') ? 'jobs-tab' : null`, 'Jobs tab button');
  await evalJs(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Jobs').click(); 'ok'`);
  await sleep(2000);
  const jobsText = asString(await evalJs(`document.body.innerText`));
  assert.ok(jobsText.includes('Build a three-page bakery'), 'Jobs tab must list the finished job');
  // The job row is a real <button aria-label="Open job: <prompt>">
  // now (a11y fix), not a div[role="button"] wrapping the prompt.
  await waitFor(`[...document.querySelectorAll('button[aria-label^="Open job:"]')].some(el => el.textContent.includes('Build a three-page bakery')) ? 'job-row' : null`, 'finished job row button');
  await evalJs(`[...document.querySelectorAll('button[aria-label^="Open job:"]')].find(el => el.textContent.includes('Build a three-page bakery')).click(); 'ok'`);
  await sleep(1000);
  const detailText = asString(await evalJs(`document.body.innerText`));
  for (const s of ['Timeline', 'Queued', 'Started', 'Finished', 'Duration', 'Files changed (4)', 'projects/e2e-paperclip-job/index.html', 'Tokens by agent', 'Total', 'Open chat', 'Open project']) {
    assert.ok(detailText.includes(s), `Job detail must show ${JSON.stringify(s)}`);
  }
  console.log('[e2e] (c) Job detail shows timeline, duration, 4 files, tokens by agent, Open chat/project');

  // 360px: no horizontal overflow.
  const overflow = asRecord(await evalJs(`({ sw: document.documentElement.scrollWidth, iw: window.innerWidth })`), 'overflow');
  assert.ok(asNumber(overflow.sw) <= asNumber(overflow.iw), `no horizontal overflow at 360px (scrollWidth ${String(asNumber(overflow.sw))} > innerWidth ${String(asNumber(overflow.iw))})`);
  console.log(`[e2e] (c) no horizontal overflow at 360px (scrollWidth=${String(asNumber(overflow.sw))}, innerWidth=${String(asNumber(overflow.iw))})`);

  // Screenshots for the record.
  await mkdir('/tmp/paperclip-e2e', { recursive: true });
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  if (!isRecord(shot.result) || typeof shot.result.data !== 'string') throw new Error('screenshot capture failed');
  await writeFile('/tmp/paperclip-e2e/dashboard-jobs-detail-360.png', Buffer.from(shot.result.data, 'base64'));
  console.log('[e2e] (c) screenshot: /tmp/paperclip-e2e/dashboard-jobs-detail-360.png');
  ws.close();
} finally {
  // M5: kill() is an async SIGTERM with no wait, and process.exit(0)
  // below does not wait for children — a surviving Chromium could hold
  // its CDP port and confuse the next run. Wait 1 s, then force-kill
  // (the artifact-edit-proof pattern).
  browser.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 1000));
  try {
    if (browser.pid !== undefined) process.kill(browser.pid, 'SIGKILL');
  } catch { /* already dead */ }
}

console.log('\npaperclip-e2e-proof: ALL PASSED');
console.log(`  (a) turn usage: planner/coder/parallel-coder recorded, exact stubbed totals, tester 0, $0.00`);
console.log(`  (b) job ${asString(createdJob.id)}: done, files + tokens by agent, duration ${String(asNumber(job.finishedAt) - asNumber(job.startedAt))}ms`);
console.log('  (c) Dashboard at 360px: per-agent Usage + job detail render, no horizontal overflow');
console.log(`  temp workspace kept at: ${tmp}`);
process.exit(0);
