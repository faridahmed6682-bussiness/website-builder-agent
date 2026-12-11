// Step 8 (P1) proof — mocks/stubs ONLY, no real API keys, no network.
// Run: npx tsx scripts/reviewer-gate-proof.mts
// Proves the conditional reviewer (apiOrchestrator.ts):
//  1. Unit: shouldRunReviewerPass runs ONLY when (a) verification failed
//     and was fixed, (b) the diff is large (>= 50,000 chars written or
//     >= 5 files mutated), or (c) it is the first build of the session.
//     A small clean follow-up build skips it. Boundaries checked.
//  2. Unit: writtenCharsForToolCall counts new content per write-tool
//     arg shape; sessionHasPriorBuild reads projects/<session>/index.html.
//  3. End-to-end (stubbed OpenRouter provider, fake key, local 127.0.0.1
//     file serving for verify_live_preview):
//     A. small clean build, session already has a build -> reviewer
//        SKIPPED (0 reviewer calls, "Reviewer skipped" action logged).
//     B. verification failed then fixed, session already has a build ->
//        reviewer RUNS (exactly 1 reviewer call).
//     C. large diff (55k chars), session already has a build -> reviewer
//        RUNS (exactly 1 reviewer call).
//     D. small clean build, FIRST build of session -> reviewer RUNS
//        (exactly 1 reviewer call).
//     E. (M40) reviewer REJECTS, model "fixes" with no write -> the
//        forced post-loop re-verify still runs (index fetched twice).
// Cleanup: restores the tracked projects/index.html, manifest.webmanifest
// and sw.js that deployHtmlFile overwrites, removes the proof session
// dirs/chats, and restores data/lessons.md.
import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { KeyConfig } from '../server/agent/apiOrchestrator.ts';
import { fetchInputUrl, makeSseSink, parseJsonObject } from './proof-helpers.ts';
import os from 'node:os';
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
// public/ is symlinked in (read-only site chrome the fetch stub
// serves, e.g. /icon.svg); data/ and projects/ are NOT linked — they
// are the state being isolated from.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ISOLATED_CWD = await fs.mkdtemp(path.join(os.tmpdir(), 'reviewer-gate-proof-'));
process.chdir(ISOLATED_CWD);
await fs.symlink(path.join(REPO_ROOT, 'public'), path.join(ISOLATED_CWD, 'public'), 'dir').catch(() => {});
assert.ok(ISOLATED_CWD.startsWith(os.tmpdir()), `isolated cwd must be under tmpdir, got ${ISOLATED_CWD}`);
assert.notEqual(process.cwd(), REPO_ROOT, 'proof must not run from the repo root (data/ contamination)');


// --- Fake keys (obviously not real) ---------------------------------------
process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYONE';
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;
delete process.env.GEMINI_API_KEY; // no studio fallback
process.env.FREE_LLM_API_ROUTING = 'off'; // routeTurnModel -> configured model

const {
  shouldRunReviewerPass,
  writtenCharsForToolCall,
  sessionHasPriorBuild,
  REVIEWER_LARGE_DIFF_CHARS,
  REVIEWER_LARGE_DIFF_FILES,
} = await import('../server/agent/apiOrchestrator.ts');

let passed = 0;
const ok = (name: string, fn: () => void) => { fn(); passed++; console.log(`  PASS ${name}`); };
const okAsync = async (name: string, fn: () => Promise<void>): Promise<void> => { await fn(); passed++; console.log(`  PASS ${name}`); };

// 1. Gate decision (pure function) ------------------------------------------
console.log('shouldRunReviewerPass:');
ok(`thresholds are 50000 chars / 5 files (got ${String(REVIEWER_LARGE_DIFF_CHARS)} / ${String(REVIEWER_LARGE_DIFF_FILES)})`, () => {
  assert.equal(REVIEWER_LARGE_DIFF_CHARS, 50000);
  assert.equal(REVIEWER_LARGE_DIFF_FILES, 5);
});
const clean = { verificationFailedAndFixed: false, mutatedFileCount: 1, mutatedChars: 600, isFirstBuildOfSession: false };
ok('small clean follow-up build -> skip', () => {
  const d = shouldRunReviewerPass(clean);
  assert.equal(d.run, false);
  assert.deepEqual(d.reasons, []);
});
ok('verification failed and was fixed -> run', () => {
  const d = shouldRunReviewerPass({ ...clean, verificationFailedAndFixed: true });
  assert.equal(d.run, true);
  assert.ok(d.reasons.join(' ').includes('verification failed'));
});
ok('large diff by chars (50000) -> run; 49999 -> skip', () => {
  assert.equal(shouldRunReviewerPass({ ...clean, mutatedChars: 50000 }).run, true);
  assert.equal(shouldRunReviewerPass({ ...clean, mutatedChars: 49999 }).run, false);
});
ok('large diff by files (5) -> run; 4 -> skip', () => {
  assert.equal(shouldRunReviewerPass({ ...clean, mutatedFileCount: 5 }).run, true);
  assert.equal(shouldRunReviewerPass({ ...clean, mutatedFileCount: 4 }).run, false);
});
ok('first build of session -> run', () => {
  const d = shouldRunReviewerPass({ ...clean, isFirstBuildOfSession: true });
  assert.equal(d.run, true);
  assert.ok(d.reasons.join(' ').includes('first build'));
});
ok('multiple reasons are all reported', () => {
  const d = shouldRunReviewerPass({ verificationFailedAndFixed: true, mutatedFileCount: 6, mutatedChars: 60000, isFirstBuildOfSession: true });
  assert.equal(d.run, true);
  assert.equal(d.reasons.length, 4);
});

// 2. Written-chars extraction -------------------------------------------------
console.log('writtenCharsForToolCall:');
ok('write_to_file counts CodeContent; content fallback works', () => {
  assert.equal(writtenCharsForToolCall('write_to_file', { CodeContent: 'abc' }), 3);
  assert.equal(writtenCharsForToolCall('fileWrite', { content: 'abcdef' }), 6);
});
ok('replace_file_content counts ReplacementContent; newText fallback works', () => {
  assert.equal(writtenCharsForToolCall('replace_file_content', { ReplacementContent: 'hello' }), 5);
  assert.equal(writtenCharsForToolCall('fileEdit', { newText: 'hi' }), 2);
});
ok('multi_replace sums ReplacementChunks', () => {
  assert.equal(writtenCharsForToolCall('multi_replace_file_content', {
    ReplacementChunks: [{ ReplacementContent: 'aaa' }, { ReplacementContent: 'bb' }, { TargetContent: 'x' }],
  }), 5);
});
ok('non-write tools and missing args count 0', () => {
  assert.equal(writtenCharsForToolCall('view_file', { AbsolutePath: '/x' }), 0);
  assert.equal(writtenCharsForToolCall('write_to_file', null), 0);
  assert.equal(writtenCharsForToolCall('write_to_file', {}), 0);
});

// 3. sessionHasPriorBuild ------------------------------------------------------
console.log('sessionHasPriorBuild:');
const tmpSession = 'step8-proof-tmp';
const tmpDir = path.resolve(process.cwd(), 'projects', tmpSession);
await fs.rm(tmpDir, { recursive: true, force: true });
await okAsync('missing session dir -> false', async () => {
  assert.equal(await sessionHasPriorBuild(tmpSession), false);
});
await fs.mkdir(tmpDir, { recursive: true });
await okAsync('dir without index.html -> false', async () => {
  assert.equal(await sessionHasPriorBuild(tmpSession), false);
});
await fs.writeFile(path.join(tmpDir, 'index.html'), '<html></html>', 'utf-8');
await okAsync('dir with index.html -> true', async () => {
  assert.equal(await sessionHasPriorBuild(tmpSession), true);
});
await fs.rm(tmpDir, { recursive: true, force: true });

// 4. End-to-end through handleOrchestratedChat ---------------------------------
console.log('end-to-end (stubbed OpenRouter, fake key):');

const SMALL_HTML =
  '<!DOCTYPE html>\n<html lang="en">\n<head><meta charset="utf-8"><title>Tiny proof page</title></head>\n' +
  '<body>\n<h1>Hello from the proof</h1>\n<p>' + 'Small clean build. '.repeat(20) + '</p>\n</body>\n</html>';
const BROKEN_HTML =
  '<!DOCTYPE html><html><head><title>Broken</title></head><body><h1>Oops</h1>' +
  '<script>const broken = ;</script></body></html>';
const BIG_HTML =
  '<!DOCTYPE html><html lang="en"><head><title>Big</title></head><body><h1>Big page</h1><p>' +
  'x'.repeat(55000) + '</p></body></html>';
console.log(`  SMALL_HTML=${String(SMALL_HTML.length)} chars, BIG_HTML=${String(BIG_HTML.length)} chars (threshold ${String(REVIEWER_LARGE_DIFF_CHARS)})`);
assert.ok(SMALL_HTML.length < 5000, 'small fixture must stay small');
assert.ok(BIG_HTML.length > REVIEWER_LARGE_DIFF_CHARS, 'big fixture must clear the threshold');

const sseText = (content: string): string =>
  `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}\n\n` +
  `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n` +
  `data: [DONE]\n\n`;
const sseToolCall = (id: string, name: string, args: Record<string, unknown>): string =>
  `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n` +
  `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n` +
  `data: [DONE]\n\n`;

function sseResponse(body: string): Response {
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

// One scripted model per scenario: streaming calls are consumed in order;
// the non-streaming (stream === false) call is the reviewer pass. Turns run
// sequentially, so a single shared queue per turn is enough.
// extra.reviewerText overrides the reviewer's reply (default APPROVED);
// extra.countIndexFetches/indexPath count local fetches of one page
// (M40: the forced post-loop re-verify fetches the index a second time).
function makeFetchStub(queue: string[], reviewerCalls: { n: number }, extra?: { reviewerText?: string; countIndexFetches?: { n: number }; indexPath?: string; unexpectedStreaming?: { n: number } }) {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = fetchInputUrl(input);
    if (url === 'https://openrouter.ai/api/v1/models') {
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url === 'https://openrouter.ai/api/v1/chat/completions') {
      const body = typeof init?.body === 'string' ? parseJsonObject(init.body) : {};
      if (body.stream === false) {
        reviewerCalls.n++;
        return new Response(JSON.stringify({
          choices: [{ message: { content: extra?.reviewerText ?? 'APPROVED' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 1, total_tokens: 101 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (body.stream === true) {
        const next = queue.shift();
        if (next !== undefined) return sseResponse(next);
        // L12: an unscripted streaming round used to be answered with a
        // generic 'Done.' and the turn could still reach `done` and pass
        // — count it so the case fails instead of silently accepting an
        // extra model round the proof did not script for.
        if (extra?.unexpectedStreaming) extra.unexpectedStreaming.n++;
        return sseResponse(sseText('Done.'));
      }
      // Planner sub-call (no stream flag): canned plan text.
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'Stub plan: build the page, then verify.' }, finish_reason: 'stop' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.startsWith('http://127.0.0.1:')) {
      // verify_live_preview's local fetch: serve workspace files from disk,
      // with realistic static-serving content-types (a deployed sw.js
      // served as text/html would trip the H18 content-type check).
      const pathname = new URL(url).pathname;
      if (extra?.indexPath && pathname === extra.indexPath && extra.countIndexFetches) extra.countIndexFetches.n++;
      if (pathname.startsWith('/projects/')) {
        const file = await fs.readFile(path.resolve(process.cwd(), `.${pathname}`)).catch(() => null);
        if (file === null) return new Response('not found', { status: 404 });
        const ct = pathname.endsWith('.js') ? 'text/javascript'
          : pathname.endsWith('.css') ? 'text/css'
          : pathname.endsWith('.png') ? 'image/png'
          // T27: deployHtmlFile injects ./icon.svg links (apple-touch-icon
          // + icon) into every deployed page, and copyPwaIcons copies the
          // real icon.svg into the session dir — so the verify's asset
          // check fetches /projects/<session>/icon.svg here. Production
          // static serving answers .svg as image/svg+xml; serving it as
          // the text/html fallback tripped the H18 content-type check
          // (expected an image content-type), failed verification, and
          // Case A never reached the reviewer-skip decision.
          : pathname.endsWith('.svg') ? 'image/svg+xml'
          : pathname.endsWith('.webmanifest') ? 'application/manifest+json'
          : 'text/html';
        return new Response(file, { status: 200, headers: { 'Content-Type': ct } });
      }
      // Site chrome (e.g. /icon.svg, injected by deployHtmlFile's PWA
      // meta) is served from public/ in production — mirror that here
      // so the verify's asset check sees the same 200 + image/svg+xml
      // it would live (a bare `new Response('')` defaults to
      // text/plain and trips the H18 content-type check).
      if (pathname === '/icon.svg') {
        const icon = await fs.readFile(path.resolve(process.cwd(), 'public/icon.svg')).catch(() => null);
        if (icon !== null) return new Response(icon, { status: 200, headers: { 'Content-Type': 'image/svg+xml' } });
      }
      return new Response('', { status: 200 }); // other site chrome: served by the dev server
    }
    throw new Error('Unexpected fetch: ' + url);
  };
}

const { handleOrchestratedChat } = await import('../server/agent/apiOrchestrator.ts');

const fakeKey: KeyConfig = {
  id: 'fake-openrouter-1',
  provider: 'openrouter',
  name: 'Fake OpenRouter',
  apiKey: 'sk-fake-key-for-proof-only',
  model: 'fake/test-model-free',
  isActive: true,
  rpmLimit: 60,
};

function runTurn(sessionId: string, text: string): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error(`turn "${text}" timed out after 120s`)); }, 120_000);
    const sink = makeSseSink(() => { clearTimeout(timer); resolve(sink.events); });
    handleOrchestratedChat(
      // bypassCache: the build cache is keyed by normalised prompt, and
      // cases A, B and D all use the prompt 'build a tiny landing page' —
      // without this, B and D would be served A's cached build, never
      // write the broken page, and never reach the reviewer.
      { messages: [{ role: 'user', parts: [{ text }] }], userKeys: [fakeKey], sessionId, bypassCache: true },
      sink.res,
    ).catch((err: unknown) => { clearTimeout(timer); reject(err instanceof Error ? err : new Error('turn failed')); });
  });
}

const writeCall = (sessionId: string, html: string) =>
  sseToolCall(`call-write-${sessionId}`, 'write_to_file', {
    TargetFile: `projects/${sessionId}/index.html`,
    CodeContent: html,
    Description: 'Proof page write',
    // H43: a write to an existing file is refused without this — the
    // cases pre-seed index.html ("Prior build").
    Overwrite: true,
  });
const planCall = (sessionId: string) =>
  // The plan-first gate (R1 F-05) requires a real plan step AND, for
  // front-end builds, read_skill('frontend-design') before the first
  // write — read_skill('list') no longer satisfies it.
  sseToolCall(`call-plan-${sessionId}`, 'read_skill', { SkillName: 'frontend-design' });

// Snapshot the tracked files deployHtmlFile overwrites (global projects/).
const tracked = ['projects/index.html', 'projects/manifest.webmanifest', 'projects/sw.js'];
const snapshots = new Map<string, string | null>();
for (const f of tracked) {
  snapshots.set(f, await fs.readFile(path.resolve(process.cwd(), f), 'utf-8').catch(() => null));
}
const lessonsBefore = await fs.readFile(path.resolve(process.cwd(), 'data/lessons.md'), 'utf-8').catch(() => null);

// --- agent-usage backup (H2) ------------------------------------------------
// Every finished turn calls recordTurnUsage, which fire-and-forget
// persists to the real data/agent-usage.json — the proof turns would
// otherwise accumulate as fake rows in the dashboard usage history.
// Back it up up front and restore at the end.
const AGENT_USAGE_PATH = path.resolve(process.cwd(), 'data/agent-usage.json');
let agentUsageBackup: Buffer | null = null;
let agentUsageExisted = false;
try {
  agentUsageBackup = await fs.readFile(AGENT_USAGE_PATH);
  agentUsageExisted = true;
} catch { /* no agent-usage file yet */ }

function countOccurrences(text: string, needle: string): number {
  let n = 0;
  let i = 0;
  while (true) {
    const idx = text.indexOf(needle, i);
    if (idx === -1) return n;
    n++;
    i = idx + needle.length;
  }
}
async function restoreAgentUsageBackup(): Promise<void> {
  // recordTurnUsage persists fire-and-forget: wait until this run's turns
  // have landed on disk before restoring, or a late write re-pollutes
  // the real file with the fake proof turns. Each proof session must
  // appear once more than it did in the backup.
  const sessions = ['step8-proof-skip', 'step8-proof-fixed', 'step8-proof-large', 'step8-proof-first', 'step8-proof-m40'];
  const backupText = agentUsageBackup ? agentUsageBackup.toString('utf-8') : '';
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const current = await fs.readFile(AGENT_USAGE_PATH, 'utf-8').catch(() => '');
    if (sessions.every((s) => countOccurrences(current, s) > countOccurrences(backupText, s))) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  try {
    if (agentUsageExisted && agentUsageBackup) {
      await fs.mkdir(path.dirname(AGENT_USAGE_PATH), { recursive: true });
      await fs.writeFile(AGENT_USAGE_PATH, agentUsageBackup);
    } else {
      await fs.rm(AGENT_USAGE_PATH, { force: true });
    }
  } catch { /* best-effort cleanup */ }
}

// H2 (router-usage): the same turns route model calls through the router
// (GEMINI_API_KEYS is set to a fake key at the top of this file), which
// records usage to the real data/router-usage.json on a 5 s debounce —
// back it up too, or the proof leaves fake rows in the dashboard Usage
// tab (the failover-proof H1 pattern).
const ROUTER_USAGE_PATH = path.resolve(process.cwd(), 'data/router-usage.json');
let routerUsageBackup: Buffer | null = null;
let routerUsageExisted = false;
try {
  routerUsageBackup = await fs.readFile(ROUTER_USAGE_PATH);
  routerUsageExisted = true;
} catch { /* no router-usage file yet */ }
async function restoreRouterUsageBackup(): Promise<void> {
  // Settle the router's 5 s debounced usage write first, or a late
  // write re-pollutes the real file with the fake proof turns.
  await new Promise((r) => setTimeout(r, 6000));
  try {
    if (routerUsageExisted && routerUsageBackup) {
      await fs.mkdir(path.dirname(ROUTER_USAGE_PATH), { recursive: true });
      await fs.writeFile(ROUTER_USAGE_PATH, routerUsageBackup);
    } else {
      await fs.rm(ROUTER_USAGE_PATH, { force: true });
    }
  } catch { /* best-effort cleanup */ }
}

// Restore every real file this proof touches; remove proof artifacts.
// L19: a tracked file (or lessons.md) that did NOT exist before the proof
// is removed again, not left behind with proof content.
async function cleanup(): Promise<void> {
  for (const [f, content] of snapshots) {
    if (content !== null) await fs.writeFile(path.resolve(process.cwd(), f), content, 'utf-8').catch(() => {});
    else await fs.rm(path.resolve(process.cwd(), f), { force: true }).catch(() => {});
  }
  for (const s of ['step8-proof-skip', 'step8-proof-fixed', 'step8-proof-large', 'step8-proof-first', 'step8-proof-m40', 'step8-proof-tmp']) {
    await fs.rm(path.resolve(process.cwd(), 'projects', s), { recursive: true, force: true }).catch(() => {});
    await fs.rm(path.resolve(process.cwd(), 'data', 'chats', `${s}.json`), { force: true }).catch(() => {});
  }
  if (lessonsBefore !== null) {
    await fs.writeFile(path.resolve(process.cwd(), 'data/lessons.md'), lessonsBefore, 'utf-8').catch(() => {});
  } else {
    await fs.rm(path.resolve(process.cwd(), 'data/lessons.md'), { force: true }).catch(() => {});
  }
  await restoreRouterUsageBackup();
  await restoreAgentUsageBackup();
}

// M2: run-all-tests kills this proof with SIGTERM on timeout, which skips
// finally blocks — run the same cleanup, then exit non-zero.
process.once('SIGTERM', () => {
  void cleanup().finally(() => process.exit(1));
});

const realFetch = globalThis.fetch;
try {
  // --- Case A: small clean build, session already has a build -> SKIP ------
  const sessionA = 'step8-proof-skip';
  await fs.mkdir(path.resolve(process.cwd(), 'projects', sessionA), { recursive: true });
  await fs.writeFile(
    path.resolve(process.cwd(), 'projects', sessionA, 'index.html'),
    '<!DOCTYPE html><html><head><title>Prior</title></head><body><h1>Prior build</h1></body></html>',
    'utf-8',
  );
  const reviewerA = { n: 0 };
  const unexpectedA = { n: 0 };
  globalThis.fetch = makeFetchStub([
    planCall(sessionA),
    writeCall(sessionA, SMALL_HTML),
    sseText('Done — tiny page built.'),
  ], reviewerA, { unexpectedStreaming: unexpectedA });
  const eventsA = await runTurn(sessionA, 'build a tiny landing page');
  ok('A: small clean follow-up build -> reviewer skipped (0 reviewer calls)', () => {
    assert.equal(unexpectedA.n, 0, `expected no unscripted streaming round, got ${String(unexpectedA.n)}`);
    assert.equal(reviewerA.n, 0, `expected 0 reviewer calls, got ${String(reviewerA.n)}`);
    assert.ok(eventsA.find((e) => e.type === 'done'), 'expected a done event');
    assert.ok(
      eventsA.some((e) => e.type === 'action' && typeof e.action === 'string' && e.action.includes('Reviewer skipped')),
      'expected a "Reviewer skipped" action event',
    );
  });

  // --- Case B: verification failed then fixed -> RUN -----------------------
  const sessionB = 'step8-proof-fixed';
  await fs.mkdir(path.resolve(process.cwd(), 'projects', sessionB), { recursive: true });
  await fs.writeFile(
    path.resolve(process.cwd(), 'projects', sessionB, 'index.html'),
    '<!DOCTYPE html><html><head><title>Prior</title></head><body><h1>Prior build</h1></body></html>',
    'utf-8',
  );
  const reviewerB = { n: 0 };
  const unexpectedB = { n: 0 };
  globalThis.fetch = makeFetchStub([
    planCall(sessionB),
    writeCall(sessionB, BROKEN_HTML),
    sseText('Built it.'),
    writeCall(sessionB, SMALL_HTML),
    sseText('Fixed the script error.'),
  ], reviewerB, { unexpectedStreaming: unexpectedB });
  const eventsB = await runTurn(sessionB, 'build a tiny landing page');
  ok('B: verification failed then fixed -> reviewer runs (exactly 1 reviewer call)', () => {
    assert.equal(unexpectedB.n, 0, `expected no unscripted streaming round, got ${String(unexpectedB.n)}`);
    assert.equal(reviewerB.n, 1, `expected 1 reviewer call, got ${String(reviewerB.n)}`);
    assert.ok(eventsB.find((e) => e.type === 'done'), 'expected a done event');
    assert.ok(
      eventsB.some((e) => e.type === 'action' && typeof e.action === 'string' && e.action.includes('Verification failed')),
      'expected a verification-failed repair action event',
    );
  });

  // --- Case C: large diff (55k chars) -> RUN ------------------------------
  const sessionC = 'step8-proof-large';
  await fs.mkdir(path.resolve(process.cwd(), 'projects', sessionC), { recursive: true });
  await fs.writeFile(
    path.resolve(process.cwd(), 'projects', sessionC, 'index.html'),
    '<!DOCTYPE html><html><head><title>Prior</title></head><body><h1>Prior build</h1></body></html>',
    'utf-8',
  );
  const reviewerC = { n: 0 };
  const unexpectedC = { n: 0 };
  globalThis.fetch = makeFetchStub([
    planCall(sessionC),
    writeCall(sessionC, BIG_HTML),
    sseText('Done — big page built.'),
  ], reviewerC, { unexpectedStreaming: unexpectedC });
  const eventsC = await runTurn(sessionC, 'build a very long landing page');
  ok('C: large diff (55k chars) -> reviewer runs (exactly 1 reviewer call)', () => {
    assert.equal(unexpectedC.n, 0, `expected no unscripted streaming round, got ${String(unexpectedC.n)}`);
    assert.equal(reviewerC.n, 1, `expected 1 reviewer call, got ${String(reviewerC.n)}`);
    assert.ok(eventsC.find((e) => e.type === 'done'), 'expected a done event');
  });

  // --- Case D: first build of session -> RUN -------------------------------
  const sessionD = 'step8-proof-first';
  await fs.rm(path.resolve(process.cwd(), 'projects', sessionD), { recursive: true, force: true });
  const reviewerD = { n: 0 };
  const unexpectedD = { n: 0 };
  globalThis.fetch = makeFetchStub([
    planCall(sessionD),
    writeCall(sessionD, SMALL_HTML),
    sseText('Done — tiny page built.'),
  ], reviewerD, { unexpectedStreaming: unexpectedD });
  const eventsD = await runTurn(sessionD, 'build a tiny landing page');
  ok('D: first build of session -> reviewer runs (exactly 1 reviewer call)', () => {
    assert.equal(unexpectedD.n, 0, `expected no unscripted streaming round, got ${String(unexpectedD.n)}`);
    assert.equal(reviewerD.n, 1, `expected 1 reviewer call, got ${String(reviewerD.n)}`);
    assert.ok(eventsD.find((e) => e.type === 'done'), 'expected a done event');
  });

  // --- Case E (M40): reviewer rejects, model "fixes" with no write -------
  // The repair round writes nothing, so verificationDone stays true and
  // the old post-loop check (`didMutateFiles && !verificationDone`)
  // would never re-verify — the turn would deliver as if the findings
  // were fixed, with zero evidence. The forced post-loop verify must
  // still run: the index page is fetched a second time.
  const sessionE = 'step8-proof-m40';
  await fs.rm(path.resolve(process.cwd(), 'projects', sessionE), { recursive: true, force: true });
  const reviewerE = { n: 0 };
  const indexFetchesE = { n: 0 };
  const unexpectedE = { n: 0 };
  globalThis.fetch = makeFetchStub([
    planCall(sessionE),
    writeCall(sessionE, SMALL_HTML),
    sseText('Done — tiny page built.'),
    sseText('Fixed the footer as requested.'),
  ], reviewerE, {
    reviewerText: '- the page has no footer section; add a simple footer with a copyright line',
    countIndexFetches: indexFetchesE,
    indexPath: `/projects/${sessionE}/index.html`,
    unexpectedStreaming: unexpectedE,
  });
  const eventsE = await runTurn(sessionE, 'build a tiny landing page');
  ok('E (M40): reviewer rejection + no-write fix -> post-loop re-verify still runs', () => {
    assert.equal(unexpectedE.n, 0, `expected no unscripted streaming round, got ${String(unexpectedE.n)}`);
    assert.equal(reviewerE.n, 1, `expected 1 reviewer call, got ${String(reviewerE.n)}`);
    assert.equal(indexFetchesE.n, 2, `expected the index page to be verified twice (in-loop + forced post-loop), got ${String(indexFetchesE.n)}`);
    assert.ok(eventsE.find((e) => e.type === 'done'), 'expected a done event');
  });
} finally {
  globalThis.fetch = realFetch;
  await cleanup();
}

console.log(`\nREVIEWER-GATE PROOF (STEP 8): ${String(passed)} checks passed, 0 failed.`);
