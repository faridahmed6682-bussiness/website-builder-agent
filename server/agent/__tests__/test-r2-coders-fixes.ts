// Round-2 audit fixes, coders slice (2026-12-03).
//   N3: in-batch dedupe re-executes a duplicate read whose target was
//       mutated earlier in the same batch (a cached pre-write answer
//       would make the model believe the file still holds old content).
//   N4: verifyEscalation's give-up step is reachable + enforced — the
//       post-loop final check observes the 3rd consecutive verify
//       failure and reports honestly with no further repair round.
//   N5: the reviewer brief reads the persisted PLAN.md / tasks.md —
//       the reviewer checks the build against the plan instead of
//       re-reading code.
//
// Run: npx tsx server/agent/__tests__/test-r2-coders-fixes.ts
// No live services: the Gemini loop runs on a fake client; verify
// fails deterministically in the sandbox because verify_live_preview
// fetches http://127.0.0.1:<unused port>/… (connection refused); all
// file work happens in a temp dir.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GoogleGenAI, GenerateContentResponse } from '@google/genai';

process.env.SERVER_AUTH_TOKEN = 'test-token';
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
// No preview server runs in the sandbox — point verify at a port
// nothing listens on so the localhost fetch fails fast and
// deterministically (a verify failure either way, never a hang).
process.env.PORT = '59997';
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wba-r2-coders-'));
process.chdir(tmpDir);

const {
  runGeminiAgentLoop,
  newTurnCheckpoint,
  buildReviewBrief,
  normalizeBatchFilePath,
  readTargetForToolCall,
  duplicateReadIsStale,
} = await import('../apiOrchestrator.ts');
const { persistPlanFiles, readPersistedPlan } = await import('../planFile.ts');
const { escalationDecision, finalCheckGiveUpDecision } = await import('../verifyEscalation.ts');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL: ${name}: ${msg}`);
  }
}

// ---------------------------------------------------------------------------
// N3 — pure helpers
// ---------------------------------------------------------------------------
await check('N3: normalizeBatchFilePath re-roots bare + bare-projects spellings, idempotent on session paths', () => {
  assert.strictEqual(normalizeBatchFilePath('index.html', 'sess-n3'), 'projects/sess-n3/index.html');
  assert.strictEqual(normalizeBatchFilePath('projects/shop.js', 'sess-n3'), 'projects/sess-n3/shop.js');
  assert.strictEqual(normalizeBatchFilePath('projects/sess-n3/index.html', 'sess-n3'), 'projects/sess-n3/index.html');
  // R5 N1: multi-segment relative paths re-root too now — the executor
  // (resolveSafePath) re-roots `src/App.tsx` into the session, so the
  // normaliser must agree or dedupe staleness judgments drift (R5 N3).
  // The old expectation ('src/App.tsx' left alone) pinned the pre-R5
  // single-segment-only rule.
  assert.strictEqual(normalizeBatchFilePath('src/App.tsx', 'sess-n3'), 'projects/sess-n3/src/App.tsx');
  assert.strictEqual(normalizeBatchFilePath('index.html', undefined), 'index.html');
});

await check('N3: readTargetForToolCall finds the read target (AbsolutePath / filePath / SearchPath), null otherwise', () => {
  assert.strictEqual(readTargetForToolCall('view_file', { AbsolutePath: '/projects/sess-n3/index.html' }), 'projects/sess-n3/index.html');
  // Reads are never session-re-rooted by the executor, so a bare
  // filePath stays bare — it means ./index.html, not the session file.
  assert.strictEqual(readTargetForToolCall('view_file', { filePath: 'index.html' }), 'index.html');
  assert.strictEqual(readTargetForToolCall('fileRead', { filePath: 'projects/sess-n3/shop.js' }), 'projects/sess-n3/shop.js');
  assert.strictEqual(readTargetForToolCall('grep_search', { Pattern: 'OLD', SearchPath: 'projects/sess-n3/index.html' }), 'projects/sess-n3/index.html');
  assert.strictEqual(readTargetForToolCall('grep_search', { Pattern: 'OLD', SearchPath: 'projects/sess-n3' }), 'projects/sess-n3');
  assert.strictEqual(readTargetForToolCall('grep_search', { Pattern: 'OLD' }), '.');
  assert.strictEqual(readTargetForToolCall('write_to_file', { TargetFile: 'index.html' }), null);
  assert.strictEqual(readTargetForToolCall('view_file', {}), null);
});

await check('N3: duplicateReadIsStale only when the target mutated AFTER the first call', () => {
  // No mutation at all: a pure duplicate is safe to answer from cache.
  assert.strictEqual(duplicateReadIsStale(0, 'projects/s/index.html', new Map()), false);
  // Mutation BEFORE the first call is already reflected in its result.
  assert.strictEqual(duplicateReadIsStale(1, 'projects/s/index.html', new Map([['projects/s/index.html', 0]])), false);
  // Mutation AFTER the first call: the cached result is pre-write.
  assert.strictEqual(duplicateReadIsStale(0, 'projects/s/index.html', new Map([['projects/s/index.html', 1]])), true);
  // Mutation of a DIFFERENT file does not stale this read.
  assert.strictEqual(duplicateReadIsStale(0, 'projects/s/index.html', new Map([['projects/s/other.js', 1]])), false);
  // A grep over a directory is staled by a write to a file under it.
  assert.strictEqual(duplicateReadIsStale(0, 'projects/s', new Map([['projects/s/a.js', 1]])), true);
  // …but not by a write to a sibling directory with a shared prefix.
  assert.strictEqual(duplicateReadIsStale(0, 'projects/s', new Map([['projects/s2/a.js', 1]])), false);
  // A workspace-wide grep (no SearchPath) is staled by any write.
  assert.strictEqual(duplicateReadIsStale(0, '.', new Map([['projects/s/a.js', 1]])), true);
  // A non-read duplicate has no target, so it is never stale.
  assert.strictEqual(duplicateReadIsStale(0, null, new Map([['projects/s/index.html', 1]])), false);
});

// ---------------------------------------------------------------------------
// N3 + N4 — drive the Gemini loop on a fake client (harness modelled on
// test-a20-orchestrator.ts: the fake chat's sendMessageStream receives
// { message } per round, so the test can inspect the tool results the
// model was actually given).
// ---------------------------------------------------------------------------
function geminiChunk(parts: Array<Record<string, unknown>>): GenerateContentResponse {
  const chunk = new GenerateContentResponse();
  (chunk as unknown as { candidates: unknown }).candidates = [{ content: { role: 'model', parts } }];
  return chunk;
}

interface DriveOpts {
  checkpoint?: ReturnType<typeof newTurnCheckpoint>;
  rawPrompt?: string;
}

async function driveGemini(
  sessionId: string,
  script: Array<Array<Record<string, unknown>>>,
  opts: DriveOpts = {},
): Promise<{ text: string; chatRounds: number; messages: unknown[] }> {
  const checkpoint = opts.checkpoint ?? newTurnCheckpoint();
  checkpoint.planCompleted = true;
  checkpoint.skillsRead = ['frontend-design'];
  const messages: unknown[] = [];
  let chatRounds = 0;
  const fakeChat = {
    sendMessageStream: (req: { message: unknown }): Promise<AsyncGenerator<GenerateContentResponse>> => {
      messages.push(req.message);
      const i = chatRounds++;
      const parts = script[Math.min(i, script.length - 1)];
      async function* gen(): AsyncGenerator<GenerateContentResponse> {
        await Promise.resolve();
        yield geminiChunk(parts);
      }
      return Promise.resolve(gen());
    },
  };
  const client = Object.assign(new GoogleGenAI({ apiKey: 'fake-key-for-r2' }), {
    chats: { create: () => fakeChat },
    models: {
      generateContent: () => Promise.resolve({ text: 'APPROVED', usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 6 } }),
    },
  });
  const text = await runGeminiAgentLoop(
    client,
    'fake-model-r2',
    'general',
    { sessionId, isFirstBuildOfSession: true },
    [],
    opts.rawPrompt ?? 'build a test landing page',
    opts.rawPrompt ?? 'build a test landing page',
    () => {},
    { sessionId },
    undefined,
    true,
    undefined,
    checkpoint,
  );
  return { text, chatRounds, messages };
}

/** grep_search functionResponse outputs, in order, from a captured chat message.
 * The loop test observes the dedupe through grep_search, not view_file:
 * view_file returns a STRING, and executeToolWithLiveEvents narrows
 * non-record results to {} — so the model is handed '{}' for every
 * successful view through the loops (pre-existing, out of this slice;
 * the view_file half of the rule is covered by the unit checks above).
 * grep_search returns an object {pattern, count, matches}, which
 * survives the wrapper with the file content in the matches. */
function grepOutputs(message: unknown): Array<{ pattern: string; count: number; matches: string[] }> {
  const parts = Array.isArray(message) ? message : [];
  const out: Array<{ pattern: string; count: number; matches: string[] }> = [];
  for (const p of parts) {
    const rec = p as Record<string, unknown>;
    const fr = rec.functionResponse as Record<string, unknown> | undefined;
    if (!fr || fr.name !== 'grep_search') continue;
    const resp = fr.response as Record<string, unknown> | undefined;
    if (typeof resp?.output !== 'string') continue;
    try {
      const parsed = JSON.parse(resp.output) as { pattern?: unknown; count?: unknown; matches?: unknown };
      out.push({
        pattern: typeof parsed.pattern === 'string' ? parsed.pattern : '',
        count: typeof parsed.count === 'number' ? parsed.count : -1,
        matches: Array.isArray(parsed.matches) ? parsed.matches.filter((m): m is string => typeof m === 'string') : [],
      });
    } catch { /* unparseable output is not a grep result */ }
  }
  return out;
}

const VALID_PAGE = '<!DOCTYPE html><html lang="bn"><head><title>Test</title><meta name="description" content="A test page."><meta property="og:title" content="Test"></head><body><h1>Test</h1><p>Hello.</p></body></html>';

// N3 (loop): [grep(OLD in X), write(X, NEW), grep(OLD in X)] — the
// second grep must report ZERO matches (the file no longer contains
// OLD), not the first grep's cached pre-write match.
// Pre-fix the second grep was answered from the first call's result.
await check('N3: duplicate read after an in-batch write re-executes (fresh content)', async () => {
  const sessionId = 'r2-n3';
  fs.mkdirSync(path.join(tmpDir, 'projects', sessionId), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'projects', sessionId, 'index.html'), '<h1>OLD</h1>', 'utf-8');
  const target = `projects/${sessionId}/index.html`;
  const { messages } = await driveGemini(sessionId, [
    [
      { functionCall: { name: 'grep_search', args: { Pattern: 'OLD', SearchPath: target } } },
      { functionCall: { name: 'write_to_file', args: { TargetFile: target, CodeContent: '<h1>NEW</h1>', Overwrite: true } } },
      { functionCall: { name: 'grep_search', args: { Pattern: 'OLD', SearchPath: target } } },
    ],
    [{ text: 'Done.' }],
  ]);
  assert.ok(messages.length >= 2, `expected a second model round with the tool results, got ${String(messages.length)} messages`);
  const greps = grepOutputs(messages[1]);
  assert.strictEqual(greps.length, 2, `expected 2 grep_search responses, got ${String(greps.length)}`);
  assert.strictEqual(greps[0].count, 1, `first grep must find OLD once, got: ${JSON.stringify(greps[0])}`);
  assert.ok(greps[0].matches.some((m) => m.includes('<h1>OLD</h1>')), `first grep must match the pre-write line, got: ${JSON.stringify(greps[0])}`);
  assert.strictEqual(greps[1].count, 0, `second grep must find nothing after the write, got: ${JSON.stringify(greps[1])}`);
  assert.deepStrictEqual(greps[1].matches, [], 'second grep must have no stale pre-write matches');
});

// N3 (loop, negative control): a pure duplicate [grep, grep] still
// answers from the first call's result — the dedupe itself is intact.
await check('N3: pure duplicate read still answers from the first call (dedupe intact)', async () => {
  const sessionId = 'r2-n3-dup';
  fs.mkdirSync(path.join(tmpDir, 'projects', sessionId), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'projects', sessionId, 'index.html'), '<h1>OLD</h1>', 'utf-8');
  const target = `projects/${sessionId}/index.html`;
  const { messages } = await driveGemini(sessionId, [
    [
      { functionCall: { name: 'grep_search', args: { Pattern: 'OLD', SearchPath: target } } },
      { functionCall: { name: 'grep_search', args: { Pattern: 'OLD', SearchPath: target } } },
    ],
    [{ text: 'Done.' }],
  ]);
  assert.ok(messages.length >= 2, `expected a second model round, got ${String(messages.length)} messages`);
  const greps = grepOutputs(messages[1]);
  assert.strictEqual(greps.length, 2, `expected 2 grep_search responses, got ${String(greps.length)}`);
  assert.deepStrictEqual(greps[0], greps[1], 'pure duplicate must be answered from the first call\'s result');
  assert.strictEqual(greps[0].count, 1, `duplicate grep content, got: ${JSON.stringify(greps[0])}`);
});

// ---------------------------------------------------------------------------
// N4 — give-up, pure + loop level
// ---------------------------------------------------------------------------
await check('N4: finalCheckGiveUpDecision fires only at 3 prior failures (VER-M1)', () => {
  assert.strictEqual(finalCheckGiveUpDecision(0), null);
  assert.strictEqual(finalCheckGiveUpDecision(1), null);
  assert.strictEqual(finalCheckGiveUpDecision(2), null, '2 prior failures: the final-check failure is the 3rd, which still repairs');
  const d = finalCheckGiveUpDecision(3);
  assert.ok(d, '3 prior failures: the final-check failure IS the give-up (4th failure)');
  assert.strictEqual(d.step, 'give-up');
  assert.match(d.reason, /report honestly/);
  // And the underlying rule: 3 failures still escalates; 4 is give-up.
  assert.strictEqual(escalationDecision(3).step, 'escalate-openrouter');
  assert.strictEqual(escalationDecision(4).step, 'give-up');
});

// R2-P1-S12-L5: the give-up decision holds for ANY failure count at
// or past the give-up point — the old doc claimed exact equality with
// maxRounds, but escalationDecision(n) returns give-up for every
// n > maxRounds, so a 5th (or later) failure is still a give-up.
await check('L5: finalCheckGiveUpDecision also gives up on a 5th+ failure (not only the 4th)', () => {
  const d4 = finalCheckGiveUpDecision(4);
  assert.ok(d4, '4 prior failures: the final-check failure is the 5th, still a give-up');
  assert.strictEqual(d4.step, 'give-up');
  const d5 = finalCheckGiveUpDecision(5);
  assert.ok(d5, '5 prior failures: still a give-up, never null');
  assert.strictEqual(d5.step, 'give-up');
});

// N4 (loop): verify fails on every check (no preview server in the
// sandbox), so the turn burns three repair rounds and the 4th consecutive
// failure hits the rounds cap (no 4th repair — repairRounds is 3); the
// post-loop final check observes the give-up, which must be named in
// the delivered text (exactly 8 model rounds). The script alternates
// write / text rounds because the verify hook runs on TEXT rounds only
// (tool branches `continue` past it): each text round triggers one
// verify, each write round is the model's repair attempt answering the
// outstanding repair brief.
await check('N4: fourth consecutive verify failure gives up honestly, after three repairs', async () => {
  const sessionId = 'r2-n4';
  fs.mkdirSync(path.join(tmpDir, 'projects', sessionId, 'src'), { recursive: true });
  // C19-M5 fixture update: a preview FETCH error alone is now infra
  // (non-deterministic), so the old no-server fixture stops at the
  // 3rd-round gate after 2 repairs and never reaches give-up. Seed a
  // deterministic type error the repair writes never fix, so every
  // verify fails deterministically and the N4 give-up path (3 repairs
  // + 4th failure) is what this loop check exercises.
  fs.writeFileSync(path.join(tmpDir, 'projects', sessionId, 'package.json'), JSON.stringify({ name: 'r2-n4', private: true, dependencies: {} }), 'utf-8');
  fs.writeFileSync(path.join(tmpDir, 'projects', sessionId, 'src', 'broken.ts'), "export const n: number = 'oops';\n", 'utf-8');
  const target = `projects/${sessionId}/index.html`;
  const { text, chatRounds } = await driveGemini(sessionId, [
    [{ functionCall: { name: 'write_to_file', args: { TargetFile: target, CodeContent: VALID_PAGE } } }],
    [{ text: 'Still working.' }],
    [{ functionCall: { name: 'write_to_file', args: { TargetFile: target, CodeContent: VALID_PAGE, Overwrite: true } } }],
    [{ text: 'Fixed that part.' }],
    [{ functionCall: { name: 'write_to_file', args: { TargetFile: target, CodeContent: VALID_PAGE, Overwrite: true } } }],
    [{ text: 'Fixed that too.' }],
    [{ functionCall: { name: 'write_to_file', args: { TargetFile: target, CodeContent: VALID_PAGE, Overwrite: true } } }],
    [{ text: 'Done.' }],
  ]);
  assert.ok(text.includes('still failing after 3 of 3 repair rounds'), `final note must state the true repair count, got: ${text.slice(0, 600)}`);
  assert.ok(text.includes('gave up after 4 verify failures'), `give-up must be named in the delivered text, got: ${text.slice(0, 600)}`);
  assert.ok(text.includes('no further repair rounds'), `give-up note must say no further repair follows, got: ${text.slice(0, 600)}`);
  assert.strictEqual(chatRounds, 8, `three repairs need 8 model rounds, got ${String(chatRounds)} model rounds`);
});

// ---------------------------------------------------------------------------
// N5 — persisted plan is read back into the reviewer brief
// ---------------------------------------------------------------------------
const PLAN_TEXT = [
  'ARCHITECTURE: A two-page tea shop. Shared design: warm palette, system font, mobile-first.',
  'FILE OPERATIONS: create projects/index.html, projects/styles.css.',
  'PARTS:',
  '1. Page shell — files: projects/index.html, projects/styles.css',
  '2. Interactivity — files: projects/app.js',
].join('\n');

await check('N5: readPersistedPlan round-trips persistPlanFiles; null without a session or files', async () => {
  const sessionId = 'r2-n5';
  const persisted = await persistPlanFiles(sessionId, 'Build a tea-shop site', PLAN_TEXT);
  assert.ok(persisted, 'persist must succeed with a session + plan');
  const back = await readPersistedPlan(sessionId);
  assert.ok(back, 'read must find the persisted plan');
  assert.ok(back.planMd.includes('ARCHITECTURE: A two-page tea shop'), 'PLAN.md keeps the plan text');
  assert.ok(back.tasksMd.includes('## Page shell'), 'tasks.md keeps the part checklist');
  assert.ok(back.tasksMd.includes('- [ ] projects/index.html'), 'tasks.md checklists the files');
  assert.strictEqual(await readPersistedPlan(undefined), null, 'no session reads null');
  assert.strictEqual(await readPersistedPlan('r2-n5-missing'), null, 'a session with no plan files reads null');
});

await check('N5: buildReviewBrief carries the persisted plan + checklist', async () => {
  const sessionId = 'r2-n5';
  fs.writeFileSync(path.join(tmpDir, 'projects', sessionId, 'index.html'), '<h1>Tea shop</h1>', 'utf-8');
  const brief = await buildReviewBrief(sessionId, 'Build a tea-shop site');
  assert.ok(brief.includes('User request: Build a tea-shop site'), 'brief still starts with the request');
  assert.ok(brief.includes('Persisted plan (PLAN.md'), 'brief must include the persisted plan section');
  assert.ok(brief.includes('ARCHITECTURE: A two-page tea shop'), 'brief must include the plan text');
  assert.ok(brief.includes('Task checklist (tasks.md'), 'brief must include the tasks.md checklist');
  assert.ok(brief.includes('- [ ] projects/index.html'), 'brief must checklist the planned files');
  assert.ok(brief.includes('<h1>Tea shop</h1>'), 'brief still includes the built index.html');
});

await check('N5: buildReviewBrief without a persisted plan has no plan section', async () => {
  const sessionId = 'r2-n5-noplan';
  fs.mkdirSync(path.join(tmpDir, 'projects', sessionId), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'projects', sessionId, 'index.html'), '<h1>Plain</h1>', 'utf-8');
  const brief = await buildReviewBrief(sessionId, 'Build a plain page');
  assert.ok(!brief.includes('Persisted plan'), 'no plan persisted means no plan section');
  assert.ok(!brief.includes('Task checklist'), 'no plan persisted means no checklist section');
  assert.ok(brief.includes('<h1>Plain</h1>'), 'brief still includes the built index.html');
});

if (failures.length > 0) {
  console.log(`\n${String(failures.length)} of ${String(checks)} checks FAILED — test-r2-coders-fixes`);
  for (const f of failures) console.log(`  FAIL: ${f}`);
  process.exit(1);
}
console.log(`\n${String(checks)} checks passed — test-r2-coders-fixes`);
