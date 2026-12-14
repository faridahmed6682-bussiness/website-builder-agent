// S4 visual-QA proof — mocks/stubs ONLY, no real API keys, no network.
// Run: npx tsx scripts/visual-qa-proof.mts
// Proves the verify-loop visual QA (server/agent/apiOrchestrator.ts
// runVisualQA + server/agent/vision.ts visualQACheck):
//  1. No public URL for the preview (no request origin, no
//     RENDER_EXTERNAL_URL/SITE_URL/PUBLIC_URL) -> skipped ({ ran: false }),
//     no throw, no vision call.
//  2. Public URL via request origin but the browser worker is not
//     configured -> skipped ({ ran: false }), no throw.
//  3. Worker configured (stubbed /api/screenshot) + vision stub answers
//     ISSUES: -> { ran: true, passed: false }, the finding is in the
//     brief, and a "Visual QA found issues" action event is emitted.
//  4. Same setup but vision answers PASS -> { ran: true, passed: true },
//     empty brief, no issues event.
//  5. Worker screenshot endpoint fails (HTTP 500) -> skipped
//     ({ ran: false }), no throw — visual QA never breaks a build turn.
//  6. visualQACheck verdict parsing: a PASS reply passes, an ISSUES:
//     reply fails with the marker stripped from the findings.
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { KeyConfig } from '../server/agent/apiOrchestrator.ts';
import { asRecord, fetchInputUrl, makeSseSink, parseJsonObject } from './proof-helpers.ts';

// --- Fake keys (obviously not real) ---------------------------------------
process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYONE';
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;
delete process.env.GEMINI_API_KEY; // no studio fallback
process.env.FREE_LLM_API_ROUTING = 'off'; // routeTurnModel -> configured model
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;
delete process.env.BROWSER_WORKER_URL;
delete process.env.BROWSER_WORKER_KEY;

// --- Isolation (R2-P3-S29 pattern) ------------------------------------------
// The server modules pin data/ (keyState, modelChain, usage, chats,
// checkpoints, lessons, ...) and projects/ from process.cwd() at import
// time. Running from the repo root made this proof read AND write the
// checkout's accumulated runtime state: prior suite runs share this
// proof's fake OpenRouter key, so data/key-state.json eventually held
// usesToday=50 for it plus a shared providerDayCounts openrouter count
// of 50 — both equal to the 50/day OpenRouter budget — and the e2e
// turn's coder key was gated out before any write, ending exhausted
// with 0 vision calls. Chdir to a fresh tmp dir BEFORE importing the
// server modules so every state file starts empty and lands in tmp,
// never in the repo. public/ is symlinked in (read-only site chrome
// the fetch stub serves, e.g. /icon.svg); data/ and projects/ are NOT
// linked — they are the state being isolated from.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ISOLATED_CWD = await fs.mkdtemp(path.join(os.tmpdir(), 'visual-qa-proof-'));
process.chdir(ISOLATED_CWD);
await fs.symlink(path.join(REPO_ROOT, 'public'), path.join(ISOLATED_CWD, 'public'), 'dir').catch(() => {});
assert.ok(ISOLATED_CWD.startsWith(os.tmpdir()), `isolated cwd must be under tmpdir, got ${ISOLATED_CWD}`);
assert.notEqual(process.cwd(), REPO_ROOT, 'proof must not run from the repo root (data/ contamination)');

const { runVisualQA } = await import('../server/agent/apiOrchestrator.ts');
const { registerPairing } = await import('../server/agent/pairingRegistry.ts');
registerPairing('visual-qa-proof-owner');
const { visualQACheck } = await import('../server/agent/vision.ts');

// Tiny 1x1 white JPEG (base64) — the vision call is stubbed, so the pixels
// do not matter; it only has to pass the size cap and be non-empty.
const FAKE_JPEG_B64 =
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AvwH/2Q==';

let passed = 0;
const ok = async (name: string, fn: () => Promise<void> | void) => {
  await fn();
  passed++;
  console.log(`  PASS ${name}`);
};

const realFetch = globalThis.fetch;

function collectEvents(): { events: Array<Record<string, unknown>>; sendEvent: (data: unknown) => void } {
  const events: Array<Record<string, unknown>> = [];
  return { events, sendEvent: (e: unknown): void => { events.push(asRecord(e)); } };
}

// Stub fetch: the worker screenshot endpoint + the Gemini OpenAI-compatible
// endpoint the embedded router calls for the vision chain. Anything else is
// an error — the proof must not touch the real network.
function makeFetchStub(opts: { screenshot?: 'ok' | 'fail'; visionText: string; visionCalls: { n: number } }): (input: string | URL | Request) => Promise<Response> {
  return (input: string | URL | Request): Promise<Response> => {
    const url = fetchInputUrl(input);
    if (url.startsWith('https://worker.test/api/screenshot')) {
      if (opts.screenshot === 'fail') {
        return Promise.resolve(new Response('worker exploded', { status: 500 }));
      }
      return Promise.resolve(new Response(JSON.stringify({ jpegBase64: FAKE_JPEG_B64, width: 1280, height: 800 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }));
    }
    if (url.startsWith('https://generativelanguage.googleapis.com/v1beta/openai/')) {
      if (url.includes('/models')) {
        return Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      opts.visionCalls.n++;
      return Promise.resolve(new Response(JSON.stringify({
        choices: [{ message: { content: opts.visionText }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1100, completion_tokens: 25, total_tokens: 1125 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    }
    return Promise.reject(new Error('Unexpected fetch: ' + url));
  };
}

// Cleanup for the end-to-end section's tracked files (module-level so the
// finally block below can run it even if a section throws).
let visualQaProofCleanup: (() => Promise<void>) | null = null;

// --- agent-usage backup (H2) ------------------------------------------------
// The end-to-end turn calls recordTurnUsage, which fire-and-forget
// persists to data/agent-usage.json (inside the isolated tmp cwd —
// see the isolation block above). Back it up before the turn
// and restore it in the cleanup below.
let agentUsageBackup: Buffer | null = null;
let agentUsageExisted = false;
const AGENT_USAGE_PATH = path.resolve(process.cwd(), 'data/agent-usage.json');

// H2 (router-usage): the e2e turn routes model calls through the router
// (GEMINI_API_KEYS is set to a fake key at the top of this file), which
// records usage to data/router-usage.json on a 5 s debounce —
// back it up too, or the proof leaves fake rows in the dashboard Usage
// tab (the failover-proof H1 pattern).
let routerUsageBackup: Buffer | null = null;
let routerUsageExisted = false;
const ROUTER_USAGE_PATH = path.resolve(process.cwd(), 'data/router-usage.json');
async function restoreRouterUsageBackup(): Promise<void> {
  // Settle the router's 5 s debounced usage write first, or a late
  // write re-pollutes the file with the fake proof turn.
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
  // recordTurnUsage persists fire-and-forget: wait until this run's turn
  // has landed on disk before restoring, or a late write re-pollutes
  // the file with the fake proof turn. The proof session must
  // appear once more than it did in the backup.
  const backupText = agentUsageBackup ? agentUsageBackup.toString('utf-8') : '';
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const current = await fs.readFile(AGENT_USAGE_PATH, 'utf-8').catch(() => '');
    if (countOccurrences(current, 'visual-qa-proof-turn') > countOccurrences(backupText, 'visual-qa-proof-turn')) break;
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

// M2: run-all-tests kills this proof with SIGTERM on timeout, which skips
// finally blocks — run the e2e cleanup if it was installed, then exit
// non-zero.
process.once('SIGTERM', () => {
  if (visualQaProofCleanup) {
    void visualQaProofCleanup().finally(() => process.exit(1));
  } else {
    process.exit(1);
  }
});

try {
  // --- 1. No public URL -> skipped -----------------------------------------
  console.log('runVisualQA degradation:');
  await ok('no public URL (no origin, no env) -> { ran: false }, no fetch at all', async () => {
    const calls = { n: 0 };
    globalThis.fetch = makeFetchStub({ screenshot: 'ok', visionText: 'PASS', visionCalls: calls });
    const { events, sendEvent } = collectEvents();
    const r = await runVisualQA('/projects/proof/index.html', sendEvent, { sessionId: 'proof' });
    // H48 (round-2): a skip is an honest non-pass, never passed:true.
    assert.deepEqual(r, { ran: false, passed: false, brief: 'visual QA skipped: no public URL for the preview (no request origin and no RENDER_EXTERNAL_URL/SITE_URL/PUBLIC_URL)', skippedReasons: ['no public URL for the preview (no request origin and no RENDER_EXTERNAL_URL/SITE_URL/PUBLIC_URL)'] });
    assert.equal(calls.n, 0, 'vision must not be called when there is no public URL');
    assert.equal(events.length, 0);
  });

  // --- 2. Worker not configured -> skipped ----------------------------------
  await ok('public URL via origin but worker unconfigured -> { ran: false }, no throw', async () => {
    const calls = { n: 0 };
    globalThis.fetch = makeFetchStub({ screenshot: 'ok', visionText: 'PASS', visionCalls: calls });
    const { events, sendEvent } = collectEvents();
    const r = await runVisualQA('/projects/proof/index.html', sendEvent, { sessionId: 'proof', pairingId: 'visual-qa-proof-owner', origin: 'https://site.test' });
    // M41: both passes fail independently and both reasons are recorded.
    assert.deepEqual(r, { ran: false, passed: false, brief: 'visual QA skipped: desktop screenshot unavailable; mobile 360px screenshot unavailable', skippedReasons: ['desktop screenshot unavailable', 'mobile 360px screenshot unavailable'] });
    assert.equal(calls.n, 0, 'vision must not be called when the worker is down/unconfigured');
    assert.equal(events.length, 0);
  });

  // Worker configured from here on (stubbed URL + fake key).
  process.env.BROWSER_WORKER_URL = 'https://worker.test';
  process.env.BROWSER_WORKER_KEY = 'fake-key-for-proof-only';

  // --- 3. Vision finds issues -> repair signal ------------------------------
  await ok('ISSUES verdict -> { ran: true, passed: false }, finding in brief + action event', async () => {
    const calls = { n: 0 };
    globalThis.fetch = makeFetchStub({
      screenshot: 'ok',
      visionText: 'ISSUES:\n- hero heading overlaps the nav button\n- footer text is clipped on the right edge',
      visionCalls: calls,
    });
    const { events, sendEvent } = collectEvents();
    const r = await runVisualQA('/projects/proof/index.html', sendEvent, { sessionId: 'proof', pairingId: 'visual-qa-proof-owner', origin: 'https://site.test' });
    assert.equal(r.ran, true);
    assert.equal(r.passed, false);
    assert.ok(r.brief.includes('hero heading overlaps the nav button'), `brief missing finding: ${r.brief}`);
    assert.ok(r.brief.includes('footer text is clipped'), `brief missing finding: ${r.brief}`);
    assert.equal(calls.n, 1, `expected exactly 1 vision call, got ${String(calls.n)}`);
    assert.ok(
      events.some((e) => e.type === 'action' && typeof e.action === 'string' && e.action.includes('Visual QA found issues')),
      'expected a "Visual QA found issues" action event',
    );
  });

  // --- 4. Vision passes -> no repair -----------------------------------------
  await ok('PASS verdict -> { ran: true, passed: true }, empty brief, no event', async () => {
    const calls = { n: 0 };
    globalThis.fetch = makeFetchStub({ screenshot: 'ok', visionText: 'PASS', visionCalls: calls });
    const { events, sendEvent } = collectEvents();
    const r = await runVisualQA('/projects/proof/index.html', sendEvent, { sessionId: 'proof', pairingId: 'visual-qa-proof-owner', origin: 'https://site.test' });
    // M41: the stub returns a desktop-wide shot (1280px) for the mobile
    // pass, so mobile is skipped — recorded, not silently dropped.
    assert.deepEqual(r, { ran: true, passed: true, brief: '', skippedReasons: ['mobile 360px screenshot unavailable'] });
    assert.equal(calls.n, 1);
    assert.equal(events.length, 0);
  });

  // --- 5. Worker screenshot fails -> skipped ----------------------------------
  await ok('screenshot endpoint HTTP 500 -> { ran: false }, no throw, no vision call', async () => {
    const calls = { n: 0 };
    globalThis.fetch = makeFetchStub({ screenshot: 'fail', visionText: 'PASS', visionCalls: calls });
    const { events, sendEvent } = collectEvents();
    const r = await runVisualQA('/projects/proof/index.html', sendEvent, { sessionId: 'proof', pairingId: 'visual-qa-proof-owner', origin: 'https://site.test' });
    // M41: both passes fail (each retried once) and both reasons are recorded.
    assert.deepEqual(r, { ran: false, passed: false, brief: 'visual QA skipped: desktop screenshot unavailable; mobile 360px screenshot unavailable', skippedReasons: ['desktop screenshot unavailable', 'mobile 360px screenshot unavailable'] });
    assert.equal(calls.n, 0, 'vision must not be called when the screenshot fails');
    assert.equal(events.length, 0);
  });

  // --- 6. visualQACheck verdict parsing ---------------------------------------
  console.log('visualQACheck parsing:');
  await ok('PASS reply -> passed:true, empty findings', async () => {
    const calls = { n: 0 };
    globalThis.fetch = makeFetchStub({ screenshot: 'ok', visionText: 'PASS', visionCalls: calls });
    const qa = await visualQACheck(FAKE_JPEG_B64, 'proof page');
    assert.equal(qa.passed, true);
    assert.equal(qa.findings, '');
    assert.equal(calls.n, 1);
  });
  await ok('ISSUES: reply -> passed:false, marker stripped from findings', async () => {
    const calls = { n: 0 };
    globalThis.fetch = makeFetchStub({ screenshot: 'ok', visionText: 'ISSUES:\n- text overflows the card on mobile', visionCalls: calls });
    const qa = await visualQACheck(FAKE_JPEG_B64, 'proof page');
    assert.equal(qa.passed, false);
    assert.ok(qa.findings.includes('text overflows the card on mobile'));
    assert.ok(!qa.findings.startsWith('ISSUES:'), 'ISSUES: marker must be stripped');
    assert.equal(calls.n, 1);
  });

  // --- 7. End-to-end: visual findings drive a repair round -----------------
  // Scripted model writes a small page, says done; deterministic verify
  // passes, vision says ISSUES -> a repair round runs (model writes the
  // fix); verify re-runs, vision says PASS -> done. The reviewer pass also
  // runs (verification failed-and-was-fixed) and approves. Mirrors
  // scripts/reviewer-gate-proof.mts: stubbed OpenRouter provider, fake key,
  // local 127.0.0.1 file serving for verify_live_preview.
  console.log('end-to-end turn (stubbed OpenRouter, fake key):');
  const SMALL_HTML =
    '<!DOCTYPE html>\n<html lang="en">\n<head><meta charset="utf-8"><title>Tiny proof page</title></head>\n' +
    '<body>\n<h1>Hello from the proof</h1>\n<p>' + 'Small clean build. '.repeat(20) + '</p>\n</body>\n</html>';
  const FIXED_HTML = SMALL_HTML.replace('Hello from the proof', 'Hello from the proof (fixed)');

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

  const sessionE2E = 'visual-qa-proof-turn';
  const writeCall = (html: string) =>
    sseToolCall(`call-write-${String(Date.now())}-${Math.random().toString(36).slice(2, 6)}`, 'write_to_file', {
      TargetFile: `projects/${sessionE2E}/index.html`,
      CodeContent: html,
      Description: 'Proof page write',
      // H43: a write to an existing file is refused without this — the
      // proof pre-seeds index.html ("Prior build"), so the first write
      // would otherwise be refused and no verify would ever run.
      Overwrite: true,
    });
  // The plan-first gate (R1 F-05) requires a real plan step AND, for
  // front-end builds, read_skill('frontend-design') before the first
  // write — read_skill('list') no longer satisfies it.
  const planCall = () => sseToolCall('call-plan-e2e', 'read_skill', { SkillName: 'frontend-design' });

  // Snapshot the tracked files deployHtmlFile overwrites (projects/ in the tmp cwd).
  const tracked = ['projects/index.html', 'projects/manifest.webmanifest', 'projects/sw.js'];
  const snapshots = new Map<string, string | null>();
  for (const f of tracked) {
    snapshots.set(f, await fs.readFile(path.resolve(process.cwd(), f), 'utf-8').catch(() => null));
  }
  const lessonsBefore = await fs.readFile(path.resolve(process.cwd(), 'data/lessons.md'), 'utf-8').catch(() => null);
  try {
    agentUsageBackup = await fs.readFile(AGENT_USAGE_PATH);
    agentUsageExisted = true;
  } catch { /* no agent-usage file yet */ }
  try {
    routerUsageBackup = await fs.readFile(ROUTER_USAGE_PATH);
    routerUsageExisted = true;
  } catch { /* no router-usage file yet */ }
  // Stash for the finally cleanup below.
  visualQaProofCleanup = async () => {
    for (const [f, content] of snapshots) {
      if (content !== null) await fs.writeFile(path.resolve(process.cwd(), f), content, 'utf-8').catch(() => {});
      // L19: a tracked file that did NOT exist before the proof is
      // removed again, not left behind with proof content.
      else await fs.rm(path.resolve(process.cwd(), f), { force: true }).catch(() => {});
    }
    await fs.rm(path.resolve(process.cwd(), 'projects', sessionE2E), { recursive: true, force: true }).catch(() => {});
    // CHAT CLEANUP (T28 hang audit): the turn persists its chat as
    // data/chats/<session>-<hash>.json plus <session>-<hash>.memory.json
    // — NOT data/chats/<session>.json, so the old single-file rm missed
    // them and history accumulated across runs (same session id). Once
    // the per-chat summary lag hit 5 turns, the end-of-turn summariser
    // fired on every run — state-dependent flakiness. Remove every chat
    // file for this session, plus its turn checkpoint, so each proof
    // run starts from a clean session.
    const chatsDir = path.resolve(process.cwd(), 'data', 'chats');
    const chatFiles = await fs.readdir(chatsDir).catch(() => [] as string[]);
    for (const f of chatFiles.filter((name) => name.startsWith(sessionE2E))) {
      await fs.rm(path.join(chatsDir, f), { force: true }).catch(() => {});
    }
    await fs.rm(path.resolve(process.cwd(), 'data', 'turn-checkpoints', `${sessionE2E}.json`), { force: true }).catch(() => {});
    await fs.rm(path.resolve(process.cwd(), 'data', 'versions', sessionE2E), { recursive: true, force: true }).catch(() => {});
    if (lessonsBefore !== null) {
      await fs.writeFile(path.resolve(process.cwd(), 'data/lessons.md'), lessonsBefore, 'utf-8').catch(() => {});
    } else {
      // L19: lessons.md created by the proof turn is removed again.
      await fs.rm(path.resolve(process.cwd(), 'data/lessons.md'), { force: true }).catch(() => {});
    }
    await restoreRouterUsageBackup();
    await restoreAgentUsageBackup();
  };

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
      // HANG AUDIT (T28): the turn legitimately takes ~30s quiet and
      // ~66s+ under VM load (aislop gate spawns twice, model rounds,
      // end-of-turn summary refresh) — the old 120s bound fired on
      // loaded runs and looked like a hang, though no await in the turn
      // is unbounded (model fetches abort at 120s, gates at 30s,
      // summariser at 30s). 240s keeps a real bound with load headroom
      // AND stays below run-all-tests' 300 s per-file budget (M2): the
      // proof's own bound must fire first, or the runner kills the
      // process and the finally cleanup never runs.
      const timer = setTimeout(() => { reject(new Error(`turn "${text}" timed out after 240s`)); }, 240_000);
      const { res, events } = makeSseSink(() => { clearTimeout(timer); resolve(events); });
      handleOrchestratedChat(
        // bypassCache: the build cache is keyed by normalised prompt, and
        // the reviewer-gate proof runs the same prompt ('build a tiny
        // landing page') — without this, this turn would be served that
        // proof's cached build with zero model calls, never write, and
        // never reach visual QA.
        { messages: [{ role: 'user', parts: [{ text }] }], userKeys: [fakeKey], sessionId, pairingId: 'visual-qa-proof-owner', origin: 'https://site.test', bypassCache: true },
        res,
      ).catch((err: unknown) => { clearTimeout(timer); reject(err instanceof Error ? err : new Error('turn failed')); });
    });
  }

  // Prior build so the reviewer gate's "first build" condition stays off;
  // the reviewer still runs because verification failed-and-was-fixed.
  await fs.mkdir(path.resolve(process.cwd(), 'projects', sessionE2E), { recursive: true });
  await fs.writeFile(
    path.resolve(process.cwd(), 'projects', sessionE2E, 'index.html'),
    '<!DOCTYPE html><html><head><title>Prior</title></head><body><h1>Prior build</h1></body></html>',
    'utf-8',
  );
  const reviewerE2E = { n: 0 };
  const visionE2E = { n: 0 };
  // L12: an unscripted streaming round used to be answered with a generic
  // 'Done.' and the turn could still reach `done` and pass — count it so
  // the final check fails instead of silently accepting an extra round.
  let unexpectedStreaming = 0;
  const queue = [
    planCall(),
    writeCall(SMALL_HTML),
    sseText('Done — tiny page built.'),
    writeCall(FIXED_HTML),
    sseText('Fixed the visual issues.'),
  ];
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = fetchInputUrl(input);
    if (url === 'https://openrouter.ai/api/v1/models') {
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url === 'https://openrouter.ai/api/v1/chat/completions') {
      const body = parseJsonObject(typeof init?.body === 'string' ? init.body : '{}');
      if (body.stream === false) {
        reviewerE2E.n++;
        return new Response(JSON.stringify({
          choices: [{ message: { content: 'APPROVED' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 1, total_tokens: 101 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (body.stream === true) {
        const next = queue.shift();
        if (next !== undefined) return sseResponse(next);
        unexpectedStreaming++;
        return sseResponse(sseText('Done.'));
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'Stub plan: build the page, then verify.' }, finish_reason: 'stop' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.startsWith('https://worker.test/api/screenshot')) {
      return new Response(JSON.stringify({ jpegBase64: FAKE_JPEG_B64, width: 1280, height: 800 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.startsWith('https://generativelanguage.googleapis.com/v1beta/openai/')) {
      if (url.includes('/models')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      // VISION-COUNT GUARD (T28 hang audit): this branch used to count
      // EVERY Gemini OpenAI-compatible call as a vision call — but the
      // turn's end-of-turn per-chat summary refresh (noteWork ->
      // refreshSummary -> chatOnce on cheapChain, server/router) also
      // reaches this endpoint as a TEXT-ONLY call. Once the session's
      // summary lag hits 5 turns it fires (proven: an instrumented run
      // showed a 3rd Gemini call after the reviewer call, the count went
      // to 3, and the stored chat summary became the ISSUES text). Only
      // an IMAGE-bearing request is a vision call — visualQACheck sends
      // the screenshot as an image_url part; text-only calls get a
      // neutral summary reply and are never counted, so the == 2
      // assertion below measures actual visual QA, not the summariser.
      const bodyText = typeof init?.body === 'string' ? init.body : '';
      if (!bodyText.includes('image_url')) {
        return new Response(JSON.stringify({
          choices: [{ message: { content: 'Summary: the tiny landing page was built, visually checked, and the reported issue was fixed.' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 25, total_tokens: 125 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      visionE2E.n++;
      // First visual QA (after the first build) finds an issue; the
      // re-check after the repair passes.
      const visionText = visionE2E.n === 1
        ? 'ISSUES:\n- hero heading overlaps the nav button'
        : 'PASS';
      return new Response(JSON.stringify({
        choices: [{ message: { content: visionText }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1100, completion_tokens: 25, total_tokens: 1125 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.startsWith('http://127.0.0.1:')) {
      const pathname = new URL(url).pathname;
      if (pathname.startsWith('/projects/')) {
        const file = await fs.readFile(path.resolve(process.cwd(), `.${pathname}`)).catch(() => null);
        if (file === null) return new Response('not found', { status: 404 });
        // Serve realistic static-serving content-types, mirroring
        // scripts/reviewer-gate-proof.mts. The turn's write path
        // (deployHtmlFile) injects PWA links (./icon.svg,
        // manifest.webmanifest) into the page, and checkPreviewPage's
        // H18 content-type check fails verify on a deployed icon.svg
        // served as text/html — before visual QA ever runs. With the
        // old text/html-for-everything stub the turn burned all its
        // repair rounds on that stub artifact and recorded 0 vision
        // calls, even though the visual-QA path itself is fine.
        const ct = pathname.endsWith('.js') ? 'text/javascript'
          : pathname.endsWith('.css') ? 'text/css'
          : pathname.endsWith('.svg') ? 'image/svg+xml'
          : pathname.endsWith('.png') ? 'image/png'
          : pathname.endsWith('.webmanifest') ? 'application/manifest+json'
          : 'text/html';
        return new Response(file, { status: 200, headers: { 'Content-Type': ct } });
      }
      // Site chrome (e.g. /icon.svg, injected by deployHtmlFile's PWA
      // meta) is served from public/ in production — mirror that here
      // so the verify's asset check sees the same 200 it would live.
      if (pathname === '/icon.svg') {
        const icon = await fs.readFile(path.resolve(process.cwd(), 'public/icon.svg'), 'utf-8').catch(() => null);
        if (icon !== null) return new Response(icon, { status: 200, headers: { 'Content-Type': 'image/svg+xml' } });
      }
      return new Response('', { status: 200 });
    }
    throw new Error('Unexpected fetch: ' + url);
  };

  const eventsE2E = await runTurn(sessionE2E, 'build a tiny landing page');
  await ok('visual ISSUES fail verification -> repair round runs, fix written, re-check PASS -> done', async () => {
    assert.equal(unexpectedStreaming, 0, `expected no unscripted streaming round, got ${String(unexpectedStreaming)}`);
    assert.equal(visionE2E.n, 2, `expected 2 vision calls (fail + re-check), got ${String(visionE2E.n)}`);
    assert.equal(reviewerE2E.n, 1, `expected 1 reviewer call (failed-and-fixed), got ${String(reviewerE2E.n)}`);
    assert.ok(
      eventsE2E.some((e) => e.type === 'action' && typeof e.action === 'string' && e.action.includes('Visual QA found issues')),
      'expected a "Visual QA found issues" action event',
    );
    assert.ok(
      eventsE2E.some((e) => e.type === 'action' && typeof e.action === 'string' && e.action.includes('Verification failed')),
      'expected a verification-failed repair action event',
    );
    assert.ok(eventsE2E.find((e) => e.type === 'done'), 'expected a done event');
    const finalHtml = await fs.readFile(path.resolve(process.cwd(), 'projects', sessionE2E, 'index.html'), 'utf-8');
    assert.ok(finalHtml.includes('(fixed)'), 'expected the repair round to have written the fixed page');
  });
} finally {
  globalThis.fetch = realFetch;
  delete process.env.BROWSER_WORKER_URL;
  delete process.env.BROWSER_WORKER_KEY;
  if (visualQaProofCleanup) {
    await visualQaProofCleanup();
    visualQaProofCleanup = null;
  }
}

console.log(`\nVISUAL-QA PROOF (S4): ${String(passed)} checks passed, 0 failed.`);
