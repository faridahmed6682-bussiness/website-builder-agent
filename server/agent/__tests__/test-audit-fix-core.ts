// Phase 2 full-code-audit fixes — server core (PAR / ORC / VER).
//
// Run: npx tsx server/agent/__tests__/test-audit-fix-core.ts (exit 0 = pass)
// No live services: stub coders, stub Antigravity client, stub fetch,
// stub Gemini chat; fixture projects use tiny node scripts, no network.
//
// Covers (finding ID in each check name):
//   PAR-H1  caller architecture wins; contracts appended to the slice
//   PAR-M1  nested relative plan paths (components/Navbar.tsx) accepted
//   PAR-M2  deterministic-error files are not retried; retry asks only
//           for the still-missing files
//   PAR-M3  Antigravity poll retries 3x, cancels on final failure
//   PAR-M4  Antigravity coder prompt has no --- FILE: --- / Aider format
//   PAR-L1  fallbackProviderUsed only when a fallback key is actually leased
//   PAR-L2  same-unit keys are still tried in later rounds (no slice loss)
//   ORC-M1  final-round extension capped at 1 per turn (loop terminates)
//   ORC-M2  shell-written chars grow the reviewer large-diff gate (Gemini)
//   ORC-M3  preview-failure verify also runs build/tests, brief first
//   ORC-M4  vite devDependency without a local binary is an honest noRunner
//   ORC-M5  ROUTER_CHAINS floor only when no providerFilter is set
//   ORC-M6  fetchGeminiModels follows nextPageToken
//   ORC-M7  chatOnce overall deadline + transport-failure counter
//   ORC-L1  orderGeminiChain non-cheap branch applies liveOnly
//   ORC-L2  (in test-classify-word-boundaries.ts) 'what does this code do?' -> chat
//   ORC-L3  turnDeadlineMs refuses to start a tool call past the deadline
//   ORC-L4  OpenRouter dayCount park skipped; pool exhaustion still parks
//   VER-H1  Sandpack path only with no node_modules AND no build script
//   VER-M2  checkPreviewPage caps asset refs at 100, overflow in assetsUnchecked
//   VER-M3  (in test-r3-deploy-chain.ts) live probe 404 -> stage 'error'
//   VER-L2  per-test 'timed out' stderr is not a tool timeout
//   VER-L3  compile_applet: --jsx react-jsx without a tsconfig; timeout wording
//   VER-L4  compile_applet refuses a foreign session (ownership)
//   VER-L5  PWA deploy failure surfaces as deployError + warning, file still written
//   VER-L6  vitest/jest extra args kept; build --watch is an honest noRunner
//   VER-L7  (in test-verify-gates.ts) null-score aislop gate reports ran:false
//   VER-L8  verify gates run children with the scrubbed env
//   VER-L9  lesson dedup uses the full error line, not a 120-char prefix
import assert from 'node:assert';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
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
delete process.env.RENDER_EXTERNAL_URL;
delete process.env.SITE_URL;
delete process.env.PUBLIC_URL;

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'wba-audit-fix-core-'));
const REPO_ROOT = process.cwd();
process.chdir(tmpRoot);
const realFetch = globalThis.fetch;

// Fake clock (r5 pattern): stub Date.now before importing modelChain so
// the test can advance time without waiting. Restored at the end.
const realNow = Date.now;
let fakeNow = Date.parse('2026-12-05T10:00:00Z');
Date.now = () => fakeNow;

const {
  runGeminiAgentLoop,
  newTurnCheckpoint,
  verifyBuiltSite,
  orderGeminiChain,
  executeToolWithLiveEvents,
} = await import('../apiOrchestrator.ts');
const {
  executeServerTool,
  runProjectScript,
  resolveProjectScriptRunner,
  checkPreviewPage,
  scrubbedChildEnv,
} = await import('../geminiService.ts');
const {
  runParallelCoders,
  splitPlanIntoParts,
  assignDistinctKeys,
} = await import('../parallelBuild.ts');
const { startAntigravityTask } = await import('../antigravity.ts');
const { antigravityCoderFn } = await import('../antigravityCoder.ts');
const {
  getChainForTask,
  setCatalogIdsForTests,
  modelChainStatus,
  noteModelAttempt,
  recordModelSuccess,
  noteOpenRouterServedRequest,
  modelAttemptCountForTests,
  openRouterPoolCountForTests,
  resetOpenRouterPoolDayForTests,
  fetchGeminiModels,
} = await import('../modelChain.ts');
const { chatOnce } = await import('../llmClient.ts');
const { recordLesson, lessonsFileFor } = await import('../lessons.ts');
const { addRouterKey } = await import('../../router/keys.ts');
const { releaseKey } = await import('../keyState.ts');
const { claimSession } = await import('../sessionOwnership.ts');

const failures: string[] = [];
let total = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  total++;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (e) {
    failures.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
    console.log(`  FAIL: ${name}: ${e instanceof Error ? e.message : String(e)}`);
  }
}
function summary(): void {
  Date.now = realNow;
  if (failures.length) {
    console.error(`\nFAIL (${String(failures.length)}/${String(total)}):\n${failures.join('\n')}`);
    process.exit(1);
  }
  console.log(`\nPASS: ${String(total)} checks`);
}

const VALID_PAGE = '<!DOCTYPE html><html lang="bn"><head><title>Test</title><meta name="description" content="A test page."><meta property="og:title" content="Test"></head><body><h1>Test</h1><p>Hello.</p></body></html>';

function geminiChunk(parts: Array<Record<string, unknown>>): GenerateContentResponse {
  const chunk = new GenerateContentResponse();
  (chunk as unknown as { candidates: unknown }).candidates = [{ content: { role: 'model', parts } }];
  return chunk;
}

interface DriveOpts {
  checkpoint?: ReturnType<typeof newTurnCheckpoint>;
  rawPrompt?: string;
  isFirstBuildOfSession?: boolean;
  onEvent?: (data: Record<string, unknown>) => void;
  reviewerCalls?: { count: number };
}

async function driveGemini(
  sessionId: string,
  script: Array<Array<Record<string, unknown>>>,
  opts: DriveOpts = {},
): Promise<{ text: string; chatRounds: number; messages: unknown[]; events: Array<Record<string, unknown>> }> {
  const checkpoint = opts.checkpoint ?? newTurnCheckpoint();
  checkpoint.planCompleted = true;
  checkpoint.skillsRead = ['frontend-design'];
  const messages: unknown[] = [];
  const events: Array<Record<string, unknown>> = [];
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
  const reviewerCalls = opts.reviewerCalls ?? { count: 0 };
  const client = Object.assign(new GoogleGenAI({ apiKey: 'fake-key-for-core' }), {
    chats: { create: () => fakeChat },
    models: {
      generateContent: () => {
        reviewerCalls.count++;
        return Promise.resolve({ text: 'APPROVED', usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 6 } });
      },
    },
  });
  const sendEvent = (data: Record<string, unknown>): void => {
    events.push(data);
    opts.onEvent?.(data);
  };
  const text = await runGeminiAgentLoop(
    client,
    'fake-model-core',
    'general',
    { sessionId, isFirstBuildOfSession: opts.isFirstBuildOfSession ?? true },
    [],
    opts.rawPrompt ?? 'build a test landing page',
    opts.rawPrompt ?? 'build a test landing page',
    sendEvent,
    { sessionId },
    undefined,
    true,
    undefined,
    checkpoint,
  );
  return { text, chatRounds, messages, events };
}

/** Serve files from a session dir over fetch (test-a20-verify pattern). */
function makeDiskStub(sessionId: string, sessionDir: string): typeof fetch {
  return ((url: string | URL): Promise<Response> => {
    const u = new URL(String(url));
    const rel = u.pathname.replace(new RegExp(`^/projects/${sessionId}/`), '');
    const file = path.join(sessionDir, rel);
    if (rel !== u.pathname && fs.existsSync(file) && fs.statSync(file).isFile()) {
      const buf = fs.readFileSync(file);
      const ct = rel.endsWith('.html') ? 'text/html'
        : rel.endsWith('.js') ? 'text/javascript'
        : rel.endsWith('.css') ? 'text/css'
        : /\.(png|jpe?g)$/i.test(rel) ? 'image/png'
        : rel.endsWith('.svg') ? 'image/svg+xml'
        : 'text/plain';
      return Promise.resolve(new Response(buf, { status: 200, headers: { 'content-type': ct, 'content-length': String(buf.length) } }));
    }
    return Promise.resolve(new Response('Not found', { status: 404 }));
  }) as typeof fetch;
}

function fakeRouterKey(id: string, provider: 'gemini' | 'groq' | 'openrouter'): { id: string; provider: 'gemini' | 'groq' | 'openrouter'; key: string; name: string; source: 'env' | 'dashboard'; cooldownUntil: number; uses: number } {
  return { id, provider, key: `fake-${id}`, name: `${provider} key`, source: 'env', cooldownUntil: 0, uses: 0 };
}

async function makeProject(sessionId: string, pkg: Record<string, unknown>, files: Record<string, string> = {}): Promise<string> {
  const dir = path.join(process.cwd(), 'projects', sessionId);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2), 'utf-8');
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(dir, rel);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, content, 'utf-8');
  }
  return dir;
}

// ---------------------------------------------------------------------------
// PAR — parallel coders
// ---------------------------------------------------------------------------
interface CoderCall { user: string; system: string }

async function runCodersScenario(opts: {
  parts: Array<{ title: string; files: string[] }>;
  sessionId: string;
  architecture?: string;
  planText?: string;
  script: (partIndex: number, callNo: number) => string;
  setup?: (dir: string) => void;
  spareKeys?: Array<{ id: string; provider: 'gemini' | 'groq' | 'openrouter'; key: string; name: string; source: 'env' | 'dashboard'; cooldownUntil: number; uses: number }>;
}): Promise<{ calls: CoderCall[]; result: Awaited<ReturnType<typeof runParallelCoders>>; dir: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-core-par-'));
  process.chdir(dir);
  opts.setup?.(dir);
  const calls: CoderCall[] = [];
  const callCounts = [0, 0, 0, 0];
  const coderFn = (o: { system: string; user: string }): Promise<{ text: string; model: string }> => {
    const partMatch = /YOUR PART \((\d+) of/.exec(o.user);
    const partIndex = partMatch ? Number.parseInt(partMatch[1], 10) - 1 : 0;
    callCounts[partIndex]++;
    calls.push({ user: o.user, system: o.system });
    return Promise.resolve({ text: opts.script(partIndex, callCounts[partIndex]), model: 'test-model' });
  };
  const result = await runParallelCoders({
    task: 'Build a small shop',
    architecture: opts.architecture ?? '',
    parts: opts.parts,
    keys: [fakeRouterKey('k1', 'gemini'), fakeRouterKey('k2', 'groq'), fakeRouterKey('k3', 'openrouter'), fakeRouterKey('k4', 'gemini')],
    spareKeys: opts.spareKeys ?? [fakeRouterKey('sp1', 'groq'), fakeRouterKey('sp2', 'openrouter')],
    sessionId: opts.sessionId,
    execCtx: { sessionId: opts.sessionId },
    coderFn: coderFn as never,
    ...(opts.planText ? { planText: opts.planText } : {}),
  });
  return { calls, result, dir };
}

const PAR_PLAN = [
  'ARCHITECTURE:',
  'Dark shop, mobile-first, Bengali labels.',
  'FILE OPERATIONS:',
  '- index.html — dark hero with a big headline',
  '- cart.html — cart drawer with totals',
  'PARTS:',
  '1. Pages — files: index.html',
  '2. Cart — files: cart.html',
].join('\n');

await check('PAR-H1: caller-supplied architecture wins over the plan slice', async () => {
  const { calls } = await runCodersScenario({
    parts: [{ title: 'Pages', files: ['index.html'] }, { title: 'Cart', files: ['cart.html'] }],
    sessionId: 'par-h1-a',
    architecture: 'CALLER ARCHITECTURE WINS',
    planText: PAR_PLAN,
    script: () => '--- FILE: index.html ---\n<p>hi</p>\n--- END FILE ---',
  });
  assert.ok(calls.length >= 1, 'expected at least one coder call');
  assert.ok(calls[0].user.includes('CALLER ARCHITECTURE WINS'), 'caller architecture must be in the prompt');
  assert.ok(!calls[0].user.includes('Dark shop, mobile-first'), 'plan slice must NOT replace the caller architecture');
});

await check('PAR-H1: without caller architecture the slice carries this part contracts', async () => {
  const { calls } = await runCodersScenario({
    parts: [{ title: 'Pages', files: ['index.html'] }, { title: 'Cart', files: ['cart.html'] }],
    sessionId: 'par-h1-b',
    planText: PAR_PLAN,
    script: (partIndex) => partIndex === 0
      ? '--- FILE: index.html ---\n<p>hi</p>\n--- END FILE ---'
      : '--- FILE: cart.html ---\n<p>cart</p>\n--- END FILE ---',
  });
  const part0 = calls.find((c) => /YOUR PART \(1 of/.test(c.user));
  const part1 = calls.find((c) => /YOUR PART \(2 of/.test(c.user));
  assert.ok(part0, 'part 0 call missing');
  assert.ok(part1, 'part 1 call missing');
  assert.ok(part0.user.includes('Dark shop, mobile-first'), 'slice architecture must be in the prompt');
  assert.ok(part0.user.includes('Per-file contracts from the plan:'), 'contracts header must be appended');
  assert.ok(part0.user.includes('- index.html: dark hero with a big headline'), 'this part contract must be appended');
  assert.ok(!part0.user.includes('cart drawer'), 'the OTHER part contract must not leak into this slice');
  assert.ok(part1.user.includes('- cart.html: cart drawer with totals'), 'cart part gets its own contract');
});

await check('PAR-M1: nested relative plan path (components/Navbar.tsx) is accepted', () => {
  const plan = [
    'ARCHITECTURE:',
    'React shop.',
    'FILE OPERATIONS:',
    '- components/Navbar.tsx — top nav',
    '- lib/utils.ts — helpers',
    '- index.html — home page',
    'PARTS:',
    '1. Nav — files: components/Navbar.tsx, lib/utils.ts',
    '2. Pages — files: index.html',
  ].join('\n');
  const parts = splitPlanIntoParts(plan);
  assert.ok(parts, 'plan must split');
  assert.deepEqual(parts[0].files, ['components/Navbar.tsx', 'lib/utils.ts']);
  assert.deepEqual(parts[1].files, ['index.html']);
});

await check('PAR-M2: deterministic-error file is not retried; retry asks only for the missing file', async () => {
  const { calls, result, dir } = await runCodersScenario({
    parts: [{ title: 'Pages', files: ['index.html', 'cart.html'] }, { title: 'About', files: ['about.html'] }],
    sessionId: 'par-m2',
    setup: (dir) => {
      fs.mkdirSync(path.join(dir, 'projects', 'par-m2'), { recursive: true });
      // A directory at the target path is the deterministic error:
      // an existing text file is legitimately overwritten by a build.
      fs.mkdirSync(path.join(dir, 'projects', 'par-m2', 'index.html'), { recursive: true });
    },
    script: (partIndex, callNo) => {
      if (partIndex === 1) return '--- FILE: about.html ---\n<p>about</p>\n--- END FILE ---';
      if (callNo === 1) return '--- FILE: index.html ---\n<p>new</p>\n--- END FILE ---';
      return '--- FILE: cart.html ---\n<p>cart</p>\n--- END FILE ---';
    },
  });
  assert.strictEqual(result.parts[0].status, 'done', `part must finish done, got ${result.parts[0].status}`);
  assert.ok(fs.statSync(path.join(dir, 'projects', 'par-m2', 'index.html')).isDirectory(), 'deterministically refused target must remain untouched');
  assert.equal(fs.readFileSync(path.join(dir, 'projects', 'par-m2', 'cart.html'), 'utf-8'), '<p>cart</p>', 'retryable file must be written by the retry');
  const retryCall = calls.find((c) => c.user.includes('Your previous attempt'));
  assert.ok(retryCall, 'a retry call must have happened');
  assert.ok(/YOUR PART \(1 of/.test(retryCall.user), 'the retry must be for part 1');
  const filesSection = /Files you must write \(and nothing else\):\n([\s\S]*?)\nWrite the complete content/.exec(retryCall.user);
  assert.ok(filesSection, 'retry prompt must have a files list');
  assert.ok(filesSection[1].includes('cart.html'), 'retry must ask for cart.html');
  assert.ok(!filesSection[1].includes('index.html'), 'retry must NOT ask for the deterministically refused index.html');
});

// PAR-M3: Antigravity poll retries, then cancels on final failure.
await check('PAR-M3: poll retries transient failures, then succeeds', async () => {
  let gets = 0;
  let cancels = 0;
  const client = {
    interactions: {
      create: async () => ({ interactionId: 'i-1', status: 'running' as const }),
      get: async () => {
        gets++;
        if (gets < 3) throw new Error('socket hang up');
        return { interactionId: 'i-1', status: 'completed' as const };
      },
      cancel: async () => { cancels++; },
    },
    environments: { delete: async () => {} },
  };
  const res = await startAntigravityTask({
    apiKey: 'fake-ag-key',
    prompt: 'build a page',
    pollMs: 1,
    timeoutMs: 60000,
    clientFactory: async () => client as never,
  });
  assert.equal(res.status, 'completed');
  assert.equal(gets, 3, 'get must be retried twice before succeeding');
  assert.equal(cancels, 0, 'no cancel on success');
});

await check('PAR-M3: poll failure after 3 attempts cancels the task and throws', async () => {
  let gets = 0;
  let cancels = 0;
  const client = {
    interactions: {
      create: async () => ({ interactionId: 'i-2', status: 'running' as const }),
      get: async () => { gets++; throw new Error('boom'); },
      cancel: async () => { cancels++; },
    },
    environments: { delete: async () => {} },
  };
  await assert.rejects(
    () => startAntigravityTask({
      apiKey: 'fake-ag-key',
      prompt: 'build a page',
      pollMs: 1,
      timeoutMs: 60000,
      clientFactory: async () => client as never,
    }),
    /poll failed after 3 attempts/,
  );
  assert.equal(gets, 3, 'get must be attempted exactly 3 times');
  assert.equal(cancels, 1, 'the task must be cancelled on final poll failure');
});

// PAR-M4: the Antigravity coder prompt must not carry the chat-coder format.
await check('PAR-M4: Antigravity coder prompt has no --- FILE: --- / Aider format', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-core-ag-'));
  process.chdir(dir);
  let capturedPrompt = '';
  const startTaskStub = (async (opts: { prompt: string }) => {
    capturedPrompt = opts.prompt;
    const snap = path.join(dir, 'snap');
    fs.mkdirSync(snap, { recursive: true });
    fs.writeFileSync(path.join(snap, 'index.html'), '<p>hi</p>', 'utf-8');
    return {
      status: 'completed' as const,
      interactionId: 'i-9',
      environmentId: null,
      outputText: '',
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      files: [{ path: 'index.html', size: 9 }],
      snapshotDir: snap,
    };
  }) as never;
  const fn = antigravityCoderFn({
    startTask: startTaskStub,
    listGeminiKeys: async () => [{ id: 'k1', provider: 'gemini', key: 'fake-k1', name: 'k', source: 'env' as const, cooldownUntil: 0, uses: 0 }],
    leaseKeyFn: async () => true,
    ownerKey: 'legacy',
  });
  const out = await fn({
    system: 'SYSTEM SHOULD BE REPLACED',
    user: 'Write index.html with a dark hero.\n\nOutput-format reminder (read last):\n--- FILE: index.html ---\n...',
    chain: ['gemini-3.8-flash'],
    pinKeyId: 'k1',
    maxTokens: 1000,
    timeoutMs: 10000,
  } as never);
  assert.ok(capturedPrompt.length > 0, 'startTask must receive a prompt');
  assert.ok(!capturedPrompt.includes('--- FILE:'), 'prompt must not contain the chat-coder --- FILE: --- format');
  assert.ok(!/aider/i.test(capturedPrompt), 'prompt must not mention Aider');
  assert.ok(!/SEARCH\/REPLACE/i.test(capturedPrompt), 'prompt must not mention SEARCH/REPLACE');
  assert.ok(capturedPrompt.includes('Write index.html with a dark hero.'), 'the user task must survive in the prompt');
  assert.ok(out?.files?.some((f) => f.rel === 'index.html'), 'coder fn must return the snapshot file as its result');
});

await check('PAR-L1: fallback warning names the provider that actually leased a key', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-core-keys-l1-'));
  process.chdir(dir);
  // No Gemini keys at all, so the fallback loop runs; Groq has one
  // leasable key. The warning must name groq (the provider that leased).
  await addRouterKey('groq', 'groq-free-key', 'proj-groq', 'owner-pairing-par');
  fakeNow += 1000;
  const warns: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(' ')); };
  try {
    const assigned = await assignDistinctKeys(1, 'par-l1-holder', 'owner-pairing-par');
    assert.equal(assigned.length, 1, 'one Groq key should be assigned');
    assert.equal(assigned[0].provider, 'groq', 'the leased key must come from Groq');
  } finally {
    console.warn = origWarn;
    await releaseKey('groq', 'groq-free-key', 'par-l1-holder').catch(() => {});
  }
  const fallbackWarn = warns.find((w) => /fell back to/i.test(w));
  assert.ok(fallbackWarn, `a fallback warning must fire, got: ${JSON.stringify(warns)}`);
  assert.ok(/fell back to groq\//i.test(fallbackWarn), `warning must name groq, got: ${fallbackWarn}`);
});

// PAR-L1/L2: same-unit keys via dashboard keys with a shared project label.
// NOTE: addRouterKey derives the id from Date.now() — the fake clock is
// frozen in this file, so the clock must advance between adds or all keys
// share one id and the `seen` set drops all but the first.
await check('PAR-L2: same-unit keys are still tried in later rounds (no slice loss)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-core-keys-'));
  process.chdir(dir);
  const holder = 'par-l2-holder';
  await addRouterKey('gemini', 'key-a-same-unit', 'proj-shared', 'owner-pairing-par');
  fakeNow += 1000;
  await addRouterKey('gemini', 'key-b-same-unit', 'proj-shared', 'owner-pairing-par');
  fakeNow += 1000;
  await addRouterKey('gemini', 'key-c-other-unit', 'proj-other', 'owner-pairing-par');
  fakeNow += 1000;
  try {
    const assigned = await assignDistinctKeys(3, holder, 'owner-pairing-par');
    assert.equal(assigned.length, 3, `expected 3 keys assigned, got ${assigned.length}`);
    const ids = assigned.map((k) => k.key).sort();
    assert.deepEqual(ids, ['key-a-same-unit', 'key-b-same-unit', 'key-c-other-unit']);
  } finally {
    for (const k of ['key-a-same-unit', 'key-b-same-unit', 'key-c-other-unit']) {
      await releaseKey('gemini', k, holder).catch(() => {});
    }
  }
});

await check('PAR-L1: fallback provider is recorded only when a key is actually leased (source)', async () => {
  // A non-empty fallback list whose keys are all unleasable is not a
  // fallback — listRouterKeys lease-filters, so the race window is not
  // deterministically drivable through the public API. Pin the fix
  // location instead: the assignment lives inside the `if (chosen)`
  // branch of the fallback loop, not on the bare list.
  const src = await fsp.readFile(path.join(REPO_ROOT, 'server', 'agent', 'parallelBuild.ts'), 'utf-8');
  const fallbackSection = src.split('Fallback ONLY when zero Gemini keys are available:')[1];
  assert.ok(fallbackSection, 'fallback section must exist');
  assert.ok(
    /if \(chosen\) \{\s*\n(\s*\/\/[^\n]*\n)*\s*if \(!fallbackProviderUsed\) fallbackProviderUsed = provider;/.test(fallbackSection),
    'fallbackProviderUsed must be set inside the if (chosen) branch',
  );
});

// ---------------------------------------------------------------------------
// ORC — orchestrator / agent loop
// ---------------------------------------------------------------------------
await check('ORC-M1: final-round extension fires once, then the loop terminates', async () => {
  const sessionId = 'orc-m1';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-core-m1-'));
  process.chdir(dir);
  const sessionDir = path.join(dir, 'projects', sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  // write_to_file auto-injects PWA tags (manifest + ./icon.svg + sw.js)
  // into every HTML page it writes — those references must resolve or
  // verify fails on a broken asset and the loop repairs instead of
  // exercising the final-round extension cap.
  fs.writeFileSync(path.join(sessionDir, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n', 'utf-8');
  fs.writeFileSync(path.join(sessionDir, 'manifest.webmanifest'), '{}\n', 'utf-8');
  fs.writeFileSync(path.join(sessionDir, 'sw.js'), '// service worker stub\n', 'utf-8');
  const target = `projects/${sessionId}/index.html`;
  // 18 write rounds, each with distinct content (identical batches would
  // trip the stuck-loop detector). Rounds 0-15 run under maxRounds 16;
  // the round-15 final write passes verify and extends once to 18;
  // the round-17 final write passes verify but the cap blocks a second
  // extension, so the loop ends after 18 model rounds. Without the cap
  // the loop would extend forever (the script repeats its last write).
  const script = Array.from({ length: 18 }, (_, i) => [
    { functionCall: { name: 'write_to_file', args: { TargetFile: target, CodeContent: `${VALID_PAGE}\n<!-- round ${i} -->`, Overwrite: i > 0 } } },
  ]);
  (globalThis as { fetch: typeof fetch }).fetch = makeDiskStub(sessionId, sessionDir);
  try {
    const { text, chatRounds } = await driveGemini(sessionId, script);
    assert.equal(chatRounds, 18, `loop must end after 18 rounds (16 + one +2 extension), got ${chatRounds}`);
    assert.ok(!text.includes('repeated the same tool calls'), 'loop must not end on the stuck-loop detector');
  } finally {
    globalThis.fetch = realFetch;
  }
});

await check('ORC-M2: shell-written chars trip the reviewer large-diff gate (Gemini)', async () => {
  const sessionId = 'orc-m2';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-core-m2-'));
  process.chdir(dir);
  const sessionDir = path.join(dir, 'projects', sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  // A valid index.html must already exist or verify fails and the
  // reviewer never runs (the hook repairs instead of reviewing).
  fs.writeFileSync(path.join(sessionDir, 'index.html'), VALID_PAGE, 'utf-8');
  const reviewerCalls = { count: 0 };
  // Shell write via cat-append (node -e / python -c inline code is
  // refused by the run_command guard; '<p>x</p>' trips its path scan).
  // big.txt, not big.html: a sibling .html page is itself verified and
  // 300 copies of the page would fail its SEO check.
  const bigWrite = 'for i in $(seq 1 300); do cat index.html >> big.txt; done';
  (globalThis as { fetch: typeof fetch }).fetch = makeDiskStub(sessionId, sessionDir);
  try {
    const { events } = await driveGemini(sessionId, [
      [{ functionCall: { name: 'run_command', args: { CommandLine: bigWrite } } }],
      [{ text: 'Done.' }],
    ], { isFirstBuildOfSession: false, reviewerCalls });
    const skipped = events.some((e) => typeof e.action === 'string' && /Reviewer skipped/.test(e.action));
    assert.ok(!skipped, `reviewer must NOT be skipped for a ~59KB shell write, events: ${JSON.stringify(events.map((e) => e.action))}`);
    assert.ok(reviewerCalls.count >= 1, 'the reviewer model must have been called');
    const bigSize = fs.statSync(path.join(sessionDir, 'big.txt')).size;
    assert.ok(bigSize >= 50000, `shell write must exceed the 50000-char gate, got ${bigSize}`);
  } finally {
    globalThis.fetch = realFetch;
  }
});

await check('ORC-M3: preview failure also runs build/tests and names it first', async () => {
  const sessionId = 'orc-m3';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-core-m3-'));
  process.chdir(dir);
  await makeProject(sessionId, { name: 'm3', scripts: { build: 'node -e "process.exit(1)"' } }, {});
  fs.mkdirSync(path.join(dir, 'projects', sessionId, 'node_modules'), { recursive: true });
  // Preview 404s (no fetch stub serves it) AND the build fails.
  (globalThis as { fetch: typeof fetch }).fetch = async () => new Response('Not found', { status: 404 });
  try {
    const v = await verifyBuiltSite(`/projects/${sessionId}/index.html`, () => {}, { sessionId });
    assert.equal(v.ok, false, 'verification must fail');
    assert.match(v.brief, /build/i, `brief must name the build failure, got: ${v.brief.slice(0, 400)}`);
    const buildIdx = v.brief.search(/build/i);
    const previewIdx = v.brief.search(/preview/i);
    assert.ok(previewIdx < 0 || buildIdx < previewIdx, `build failure must come before preview symptoms, got: ${v.brief.slice(0, 400)}`);
  } finally {
    globalThis.fetch = realFetch;
  }
});

await check('ORC-M4: vite devDependency without a local binary is an honest noRunner', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-core-m4-'));
  process.chdir(dir);
  const projDir = path.join(dir, 'proj');
  fs.mkdirSync(projDir, { recursive: true });
  // No build script: the project HAS a build (vite) that is just not
  // installed. With a build script the runner is `npm run build` instead.
  const pkg = {
    name: 'm4', devDependencies: { vite: '^5.0.0' },
  };
  const r = await resolveProjectScriptRunner('build', pkg, projDir);
  assert.ok('noRunner' in r && r.noRunner === true, `expected noRunner, got ${JSON.stringify(r)}`);
  assert.match(r.message, /vite is a devDependency but no local vite binary/, `message must name the missing binary, got: ${r.message}`);
  assert.match(r.message, /install_applet_dependencies/, 'message must tell the user to install first');
});

await check('ORC-L1: orderGeminiChain non-cheap branch drops a retired primary', () => {
  setCatalogIdsForTests(['gemini-3.8-flash', 'gemini-3.6-flash']);
  try {
    const chain = orderGeminiChain({
      turnTask: 'planning',
      primary: 'gemini-2.0-flash-retired',
      explicitPrimary: false,
      live: [],
      cheapGemini: [],
      failed: new Set(),
      routingOff: false,
    });
    assert.ok(!chain.includes('gemini-2.0-flash-retired'), `retired primary must be dropped, got ${JSON.stringify(chain)}`);
    assert.ok(chain.includes('gemini-3.8-flash'), 'live models must stay in the chain');
    assert.ok(!chain.includes('gemini-4-hydrogen'), 'retired hardcoded default must also be dropped');
  } finally {
    setCatalogIdsForTests(null);
  }
});

await check('ORC-L3: tool call past the turn deadline is refused, not started', async () => {
  const sessionId = 'orc-l3';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-core-l3-'));
  process.chdir(dir);
  const sessionDir = path.join(dir, 'projects', sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'index.html'), VALID_PAGE, 'utf-8');
  const out = await executeToolWithLiveEvents(
    'view_file',
    { AbsolutePath: `projects/${sessionId}/index.html` },
    () => {},
    { sessionId, turnDeadlineMs: Date.now() - 1000 },
  );
  assert.ok(out && typeof out === 'object' && 'error' in out, `expected an error result, got ${JSON.stringify(out)}`);
  assert.match(String((out as { error: unknown }).error), /Turn time budget spent/, 'refusal must name the spent turn budget');
});

await check('ORC-M5: ROUTER_CHAINS floor only when no providerFilter is set', () => {
  // C03-H2: providerOf trusts the id SHAPE over the catalog label
  // (setCatalogIdsForTests stamps providers ['test']), so filter by
  // the shape provider 'gemini'; any filter drops the auto: floor.
  setCatalogIdsForTests(['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'test-or-model:free']);
  try {
    const filtered = getChainForTask('coding', 'gemini', 40).map((e) => e.model);
    assert.ok(!filtered.some((m) => m.startsWith('auto:')), `filtered chain must have no auto: entries, got ${JSON.stringify(filtered)}`);
    assert.ok(filtered.includes('gemini-3.8-flash'), 'filtered chain keeps the catalog models');
    const unfiltered = getChainForTask('coding', undefined, 40).map((e) => e.model);
    assert.ok(unfiltered.some((m) => m.startsWith('auto:')), `unfiltered chain keeps the auto: floor, got ${JSON.stringify(unfiltered)}`);
  } finally {
    setCatalogIdsForTests(null);
  }
});

await check('ORC-M6: fetchGeminiModels follows nextPageToken', async () => {
  const calls: string[] = [];
  (globalThis as { fetch: typeof fetch }).fetch = (async (url: unknown) => {
    const u = String(url);
    calls.push(u);
    if (u.includes('pageToken=tok2')) {
      return new Response(JSON.stringify({ models: [{ name: 'models/gemini-3.6-flash', supportedGenerationMethods: ['generateContent'] }] }), { status: 200 });
    }
    return new Response(JSON.stringify({
      models: [
        { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] },
      ],
      nextPageToken: 'tok2',
    }), { status: 200 });
  }) as typeof fetch;
  try {
    const ids = await fetchGeminiModels('fake-key-m6');
    assert.deepEqual(ids, ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.6-flash']);
    assert.equal(calls.length, 2, `expected 2 paged fetches, got ${calls.length}`);
    assert.ok(calls[1].includes('pageToken=tok2'), 'second fetch must carry the page token');
  } finally {
    globalThis.fetch = realFetch;
  }
});

await check('ORC-M7: second transport failure throws instead of looping the chain', async () => {
  process.env.FREE_LLM_API_URL = 'https://router.example.test';
  process.env.FREE_LLM_API_KEY = 'fake-router-key';
  let fetchCalls = 0;
  (globalThis as { fetch: typeof fetch }).fetch = (async () => {
    fetchCalls++;
    throw new Error('fetch failed');
  }) as typeof fetch;
  try {
    await assert.rejects(
      () => chatOnce({ internal: true, user: 'hi', chain: ['model-a', 'model-b', 'model-c'], timeoutMs: 5000 }),
      /fetch failed/,
    );
    assert.equal(fetchCalls, 2, `exactly 2 attempts before throwing, got ${fetchCalls}`);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.FREE_LLM_API_URL;
    delete process.env.FREE_LLM_API_KEY;
  }
});

await check('ORC-M7: overall chain deadline stops the chain (faked clock)', async () => {
  process.env.FREE_LLM_API_URL = 'https://router.example.test';
  process.env.FREE_LLM_API_KEY = 'fake-router-key';
  let fetchCalls = 0;
  (globalThis as { fetch: typeof fetch }).fetch = (async () => {
    fetchCalls++;
    // The first attempt burns the whole budget on the fake clock.
    fakeNow += 200_000;
    return new Response(JSON.stringify({ choices: [{ message: { content: 'x' } }], usage: {} }), { status: 500 });
  }) as typeof fetch;
  try {
    // C03-M12: parked entries are dropped when a healthy entry exists —
    // the transport check above cooled model-a/model-b, so this check
    // uses fresh ids or only model-c would be attempted.
    await assert.rejects(
      () => chatOnce({ internal: true, user: 'hi', chain: ['model-dl-a', 'model-dl-b', 'model-dl-c'], timeoutMs: 5000 }),
      /deadline spent/i,
    );
    assert.equal(fetchCalls, 1, `deadline must stop the chain after the first attempt, got ${fetchCalls}`);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.FREE_LLM_API_URL;
    delete process.env.FREE_LLM_API_KEY;
    fakeNow = Date.parse('2026-12-05T10:00:00Z');
  }
});

await check('R2-P1-S03-L1: 402 and provider 408 fail over to the next model instead of aborting the chain', async () => {
  process.env.FREE_LLM_API_URL = 'https://router.example.test';
  process.env.FREE_LLM_API_KEY = 'fake-router-key';
  let fetchCalls = 0;
  (globalThis as { fetch: typeof fetch }).fetch = (async () => {
    fetchCalls++;
    if (fetchCalls === 1) return new Response('Payment Required', { status: 402 });
    if (fetchCalls === 2) return new Response('Request Timeout', { status: 408 });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'third model answered' } }] }), { status: 200 });
  }) as typeof fetch;
  try {
    // C03-M12: fresh ids — ORC-M7 cooled model-a/model-b and parked
    // entries are dropped when a healthy entry exists.
    const out = await chatOnce({ internal: true, user: 'hi', chain: ['model-l1-a', 'model-l1-b', 'model-l1-c'], timeoutMs: 5000 });
    assert.strictEqual(out.model, 'model-l1-c');
    assert.strictEqual(out.text, 'third model answered');
    assert.equal(fetchCalls, 3, `expected 3 attempts, got ${fetchCalls}`);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.FREE_LLM_API_URL;
    delete process.env.FREE_LLM_API_KEY;
  }
});

await check('R2-P1-S03-L2: request-shaped 400 fails fast without walking the chain or cooling down any model', async () => {
  // Distinct ids from the L1 check: L1's 402/408 failover legitimately
  // 60 s-cools 'model-a', which would pollute this check's cooldown
  // assertion if the same id were reused on the frozen fake clock.
  setCatalogIdsForTests(['model-l2a', 'model-l2b']);
  process.env.FREE_LLM_API_URL = 'https://router.example.test';
  process.env.FREE_LLM_API_KEY = 'fake-router-key';
  let fetchCalls = 0;
  (globalThis as { fetch: typeof fetch }).fetch = (async () => {
    fetchCalls++;
    return new Response('max_tokens exceeds the maximum allowed for this request', { status: 400 });
  }) as typeof fetch;
  try {
    await assert.rejects(
      () => chatOnce({ internal: true, user: 'hi', chain: ['model-l2a', 'model-l2b'], timeoutMs: 5000 }),
      /LLM request rejected \(HTTP 400\)/,
    );
    assert.equal(fetchCalls, 1, `a request-fault 400 must fail fast after the first attempt, got ${fetchCalls}`);
    const statusA = modelChainStatus().find((e) => e.model === 'model-l2a');
    assert.ok(statusA, 'model-l2a must be in the test catalog status');
    assert.strictEqual(statusA.cooldownRemainingSec, 0, 'no model may be cooled down by a request-fault 400');
    assert.strictEqual(statusA.healthy, true, 'model-l2a must stay healthy after a request-fault 400');
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.FREE_LLM_API_URL;
    delete process.env.FREE_LLM_API_KEY;
    setCatalogIdsForTests(null);
  }
});

await check('R2-P1-S03-L2 (negative control): model-fault 400 still walks to the next model', async () => {
  process.env.FREE_LLM_API_URL = 'https://router.example.test';
  process.env.FREE_LLM_API_KEY = 'fake-router-key';
  let fetchCalls = 0;
  (globalThis as { fetch: typeof fetch }).fetch = (async () => {
    fetchCalls++;
    if (fetchCalls === 1) return new Response('Model model-nc-a not found', { status: 400 });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'second model answered' } }] }), { status: 200 });
  }) as typeof fetch;
  try {
    const out = await chatOnce({ internal: true, user: 'hi', chain: ['model-nc-a', 'model-nc-b'], timeoutMs: 5000 });
    assert.strictEqual(out.model, 'model-nc-b');
    assert.strictEqual(out.text, 'second model answered');
    assert.equal(fetchCalls, 2, `expected 2 attempts, got ${fetchCalls}`);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.FREE_LLM_API_URL;
    delete process.env.FREE_LLM_API_KEY;
  }
});

await check('R2-P1-S03-L4/C03-M12: reasoning-effort 400 retry counts each actual send', async () => {
  setCatalogIdsForTests(['test-or-model:free']);
  resetOpenRouterPoolDayForTests();
  const savedNow = fakeNow;
  fakeNow = Date.parse('2026-12-05T10:00:00Z');
  process.env.FREE_LLM_API_URL = 'https://router.example.test';
  process.env.FREE_LLM_API_KEY = 'fake-router-key';
  let fetchCalls = 0;
  (globalThis as { fetch: typeof fetch }).fetch = (async () => {
    fetchCalls++;
    // Odd calls carry reasoning_effort and are rejected; even calls
    // (the retry without it) succeed.
    if (fetchCalls % 2 === 1) return new Response('reasoning_effort high is not supported for this model', { status: 400 });
    return new Response(JSON.stringify({ choices: [{ message: { content: 'answered' } }] }), { status: 200 });
  }) as typeof fetch;
  try {
    // C03-M12 supersedes the old one-count-per-call pin: the effort
    // retry is a second real provider send, so 10 calls record 20
    // attempts against the RPM budget (send-budget accounting).
    for (let i = 0; i < 10; i++) {
      const out = await chatOnce({ internal: true, user: 'hi', chain: ['test-or-model:free'], reasoningEffort: 'high', timeoutMs: 5000 });
      assert.strictEqual(out.text, 'answered');
    }
    assert.equal(fetchCalls, 20, `expected 20 fetches (10 x effort-400 + retry), got ${fetchCalls}`);
    assert.strictEqual(modelAttemptCountForTests('test-or-model:free'), 20, 'each of the 20 sends counts one attempt (C03-M12)');
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.FREE_LLM_API_URL;
    delete process.env.FREE_LLM_API_KEY;
    setCatalogIdsForTests(null);
    resetOpenRouterPoolDayForTests();
    // The 10 successes persisted 10 served requests to
    // data/openrouter-pool-day.json; resetOpenRouterPoolDayForTests
    // only drops the in-memory cache, so the file must go too — the
    // later ORC-L4 check counts its own 50 served requests from 0.
    await fsp.rm(path.join(tmpRoot, 'data', 'openrouter-pool-day.json'), { force: true });
    fakeNow = savedNow;
  }
});

await check('ORC-L4: OpenRouter attempts do not park the model; served count still does', () => {
  setCatalogIdsForTests(['test-or-model:free', 'qwen/qwen3.8-27b']);
  resetOpenRouterPoolDayForTests();
  try {
    // 50 attempts on the OpenRouter model, clock advanced 61s each so
    // the 20 RPM park cannot fire — only the 50/day park is in play.
    for (let i = 0; i < 50; i++) {
      noteModelAttempt('test-or-model:free');
      fakeNow += 61_000;
    }
    // S04 M5: caps count SERVED requests, not attempts — the old
    // control (a plain model parking after 50 bare attempts) encoded
    // the bug this slice fixes. A plain (freellmapi) model with the
    // same 50 attempts stays in the chain; 50 SERVED requests park it.
    for (let i = 0; i < 50; i++) {
      noteModelAttempt('qwen/qwen3.8-27b');
      fakeNow += 61_000;
    }
    const chain = getChainForTask('chat', undefined, 40).map((e) => e.model);
    assert.ok(chain.includes('test-or-model:free'), `OpenRouter model must stay in the chain after 50 attempts, got ${JSON.stringify(chain)}`);
    assert.ok(chain.includes('qwen/qwen3.8-27b'), 'non-OpenRouter model must also stay in the chain after 50 bare attempts (S04 M5: attempts do not burn the served budget)');
    for (let i = 0; i < 1000; i++) { // Groq cap 1000/day (C03-H2 shape provider)
      recordModelSuccess('qwen/qwen3.8-27b');
      // 2.1s spacing keeps served-RPM under Groq's 30 while staying
      // inside one UTC day — 61s spacing crossed midnight and the
      // day rollover reset the served count before the cap.
      fakeNow += 2_100;
    }
    const chainCapped = getChainForTask('chat', undefined, 40).map((e) => e.model);
    assert.ok(!chainCapped.includes('qwen/qwen3.8-27b'), 'non-OpenRouter model must park at its 1000/day cap after 1000 served requests');
    // But 50 SERVED OpenRouter requests exhaust the persisted pool.
    for (let i = 0; i < 50; i++) noteOpenRouterServedRequest();
    assert.equal(openRouterPoolCountForTests(), 50);
    const chain2 = getChainForTask('chat', undefined, 40).map((e) => e.model);
    assert.ok(!chain2.includes('test-or-model:free'), 'exhausted OpenRouter pool must still park the model');
  } finally {
    setCatalogIdsForTests(null);
    resetOpenRouterPoolDayForTests();
    fakeNow = Date.parse('2026-12-05T10:00:00Z');
  }
});

// ---------------------------------------------------------------------------
// VER — verification / build / test tools
// ---------------------------------------------------------------------------
async function makeSandpackProject(sessionId: string, opts: { withNodeModules?: boolean; withBuildScript?: boolean } = {}): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-core-ver-'));
  process.chdir(dir);
  const sessionDir = path.join(dir, 'projects', sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  const pkg: Record<string, unknown> = {
    name: 'sandpack-probe',
    dependencies: { react: '^18.0.0' },
  };
  if (opts.withBuildScript) pkg.scripts = { build: 'vite build' };
  fs.writeFileSync(path.join(sessionDir, 'package.json'), JSON.stringify(pkg, null, 2), 'utf-8');
  fs.writeFileSync(path.join(sessionDir, 'App.tsx'), "export const App = () => <div>Hi</div>;\n", 'utf-8');
  if (opts.withNodeModules) fs.mkdirSync(path.join(sessionDir, 'node_modules'), { recursive: true });
  return dir;
}

await check('VER-H1: dependency-free React project takes the Sandpack path', async () => {
  const sessionId = 'ver-h1-a';
  await makeSandpackProject(sessionId);
  const out = await executeServerTool('verify_live_preview', { targetUrl: `/projects/${sessionId}/index.html` }, () => {}, { sessionId }) as Record<string, unknown>;
  assert.equal(out.isSandpackReact, true, `Sandpack path must run, got ${JSON.stringify(out).slice(0, 300)}`);
});

await check('VER-H1: node_modules present falls through to the normal preview', async () => {
  const sessionId = 'ver-h1-b';
  await makeSandpackProject(sessionId, { withNodeModules: true });
  (globalThis as { fetch: typeof fetch }).fetch = async () => new Response('Not found', { status: 404 });
  try {
    const out = await executeServerTool('verify_live_preview', { targetUrl: `/projects/${sessionId}/index.html` }, () => {}, { sessionId }) as Record<string, unknown>;
    assert.notEqual(out.isSandpackReact, true, `Sandpack path must NOT run with node_modules, got ${JSON.stringify(out).slice(0, 300)}`);
    assert.equal(out.ok, false, 'fall-through preview must report the 404 honestly');
  } finally {
    globalThis.fetch = realFetch;
  }
});

await check('VER-H1: build script present falls through to the normal preview', async () => {
  const sessionId = 'ver-h1-c';
  await makeSandpackProject(sessionId, { withBuildScript: true });
  (globalThis as { fetch: typeof fetch }).fetch = async () => new Response('Not found', { status: 404 });
  try {
    const out = await executeServerTool('verify_live_preview', { targetUrl: `/projects/${sessionId}/index.html` }, () => {}, { sessionId }) as Record<string, unknown>;
    assert.notEqual(out.isSandpackReact, true, `Sandpack path must NOT run with a build script, got ${JSON.stringify(out).slice(0, 300)}`);
    assert.equal(out.ok, false, 'fall-through preview must report the 404 honestly');
  } finally {
    globalThis.fetch = realFetch;
  }
});

await check('VER-M2: asset refs past 100 land in assetsUnchecked, never dropped', async () => {
  const sessionId = 'ver-m2';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-core-m2-'));
  process.chdir(dir);
  const sessionDir = path.join(dir, 'projects', sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  const imgs = Array.from({ length: 150 }, (_, i) => `<img src="img${i}.png" alt="img ${i}">`).join('\n');
  fs.writeFileSync(path.join(sessionDir, 'index.html'), `<!DOCTYPE html><html><head><title>T</title></head><body><h1>Many images</h1><p>Visible text here.</p>${imgs}</body></html>`, 'utf-8');
  (globalThis as { fetch: typeof fetch }).fetch = makeDiskStub(sessionId, sessionDir);
  try {
    const r = await checkPreviewPage(`http://127.0.0.1:3000/projects/${sessionId}/index.html`, `/projects/${sessionId}/index.html`, true);
    assert.equal(r.assetsCheckedCount, 100, `exactly 100 assets must be checked, got ${r.assetsCheckedCount}`);
    assert.equal(r.assetsUnchecked?.length, 50, `50 overflow refs must be listed, got ${r.assetsUnchecked?.length}`);
    assert.ok(r.assetsUnchecked?.every((u) => u.includes('img')), 'unchecked entries must name the overflow assets');
  } finally {
    globalThis.fetch = realFetch;
  }
});

await check('VER-L2: per-test "timed out" stderr is not a tool timeout', async () => {
  const sessionId = 'ver-l2';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-core-l2-'));
  process.chdir(dir);
  await makeProject(sessionId, { scripts: { test: 'node ./run-tests.mjs' } }, {
    'run-tests.mjs': "console.error('Test timed out after 5s — slow assertion');\nprocess.exit(1);\n",
  });
  fs.mkdirSync(path.join(dir, 'projects', sessionId, 'node_modules'), { recursive: true });
  const r = await runProjectScript('test', { sessionId });
  assert.ok(!('error' in r), `expected a script result, got ${JSON.stringify(r)}`);
  assert.equal(r.success, false, 'the failing script must still fail');
  assert.ok(!/timed out after/i.test(r.message), `message must NOT claim a tool timeout, got: ${r.message}`);
  assert.match(r.message, /exited 1/, 'message must name the real exit code');
});

await check('VER-L3: compile_applet type-checks .tsx without a tsconfig (--jsx react-jsx)', async () => {
  const sessionId = 'ver-l3';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-core-l3-'));
  process.chdir(dir);
  const sessionDir = path.join(dir, 'projects', sessionId);
  fs.mkdirSync(path.join(sessionDir, 'node_modules', 'react'), { recursive: true });
  // Minimal react shim so tsc --jsx react-jsx can resolve react/jsx-runtime.
  fs.writeFileSync(path.join(sessionDir, 'node_modules', 'react', 'package.json'), JSON.stringify({
    name: 'react', version: '19.0.0', main: 'index.js', types: 'index.d.ts',
    exports: { '.': { types: './index.d.ts', default: './index.js' }, './jsx-runtime': { types: './jsx-runtime.d.ts', default: './jsx-runtime.js' } },
  }), 'utf-8');
  fs.writeFileSync(path.join(sessionDir, 'node_modules', 'react', 'index.js'), 'module.exports = {};\n', 'utf-8');
  fs.writeFileSync(path.join(sessionDir, 'node_modules', 'react', 'index.d.ts'), 'export declare const Fragment: any;\n', 'utf-8');
  fs.writeFileSync(path.join(sessionDir, 'node_modules', 'react', 'jsx-runtime.js'), 'exports.jsx = () => null;\nexports.jsxs = () => null;\nexports.Fragment = {};\n', 'utf-8');
  fs.writeFileSync(path.join(sessionDir, 'node_modules', 'react', 'jsx-runtime.d.ts'), [
    'export declare namespace JSX { interface IntrinsicElements { [elemName: string]: any; } }',
    'export declare function jsx(type: any, props: any, key?: any): any;',
    'export declare function jsxs(type: any, props: any, key?: any): any;',
    'export declare const Fragment: any;',
    '',
  ].join('\n'), 'utf-8');
  fs.writeFileSync(path.join(sessionDir, 'App.tsx'), "export const App = () => <div>Hi</div>;\n", 'utf-8');
  // BVF §1 step 4 hard gate (geminiService.ts compile_applet): a React
  // session (.tsx present) with no package.json fails fast with
  // reactScaffoldGateMessage('compile') BEFORE any checker runs — so
  // this fixture must carry a package.json. The point of THIS check is
  // unchanged: no tsconfig, so tsc gets --jsx react-jsx and must still
  // type-check the .tsx. Do not remove the package.json to "simplify"
  // the fixture: without it the gate fires and the test fails.
  fs.writeFileSync(path.join(sessionDir, 'package.json'), JSON.stringify({
    name: 'ver-l3', private: true, version: '1.0.0',
    dependencies: { react: '^19.0.0' },
  }, null, 2) + '\n', 'utf-8');
  const out = await executeServerTool('compile_applet', {}, () => {}, { sessionId }) as Record<string, unknown>;
  assert.equal(out.success, true, `tsx must compile without a tsconfig, got ${JSON.stringify(out).slice(0, 500)}`);
});

await check('VER-L3: timeout wording is "tsc timed out after 30s" in both applet catch blocks', async () => {
  const src = await fsp.readFile(path.join(REPO_ROOT, 'server', 'agent', 'geminiService.ts'), 'utf-8');
  const hits = src.split("'tsc timed out after 30s'").length - 1;
  assert.equal(hits, 2, `expected the timeout message in both compile_applet and lint_applet, got ${hits}`);
});

await check('VER-L4: compile_applet refuses a foreign session (ownership)', async () => {
  const sessionId = 'ver-l4';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-core-l4-'));
  process.chdir(dir);
  const sessionDir = path.join(dir, 'projects', sessionId);
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'index.ts'), 'export const x = 1;\n', 'utf-8');
  claimSession(sessionId, 'pairing-a');
  const out = await executeServerTool('compile_applet', {}, () => {}, { sessionId, pairingId: 'pairing-b' }) as Record<string, unknown>;
  assert.equal(out.success, false, 'foreign session must fail');
  assert.match(String(out.message), /belongs to another browser/, `must name the ownership refusal, got: ${String(out.message)}`);
});

await check('VER-L5: PWA deploy failure is surfaced as deployError + warning, file still written', async () => {
  const sessionId = 'ver-l5';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-core-l5-'));
  process.chdir(dir);
  const out = await executeServerTool('write_to_file', {
    TargetFile: `projects/${sessionId}/index.html`,
    CodeContent: 'x',
  }, () => {}, { sessionId }) as Record<string, unknown>;
  assert.equal(out.success, true, `the file write itself must succeed, got ${JSON.stringify(out).slice(0, 300)}`);
  assert.equal(fs.readFileSync(path.join(dir, 'projects', sessionId, 'index.html'), 'utf-8'), 'x');
  assert.ok(typeof out.deployError === 'string' && out.deployError.length > 0, `deployError must be set, got ${JSON.stringify(out).slice(0, 300)}`);
  assert.match(String(out.description), /PWA preview deploy failed/, 'description must carry the deploy warning');
});

await check('VER-L6: vitest/jest extra args kept; build --watch is an honest noRunner', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-core-l6-'));
  process.chdir(dir);
  const vitestDir = path.join(dir, 'vitest-proj');
  fs.mkdirSync(path.join(vitestDir, 'node_modules', '.bin'), { recursive: true });
  fs.writeFileSync(path.join(vitestDir, 'node_modules', '.bin', 'vitest'), '#!/bin/sh\n', 'utf-8');
  const v = await resolveProjectScriptRunner('test', { scripts: { test: 'vitest --coverage' } }, vitestDir);
  assert.ok(!('noRunner' in v) && !('noScript' in v), `vitest --coverage must resolve, got ${JSON.stringify(v)}`);
  assert.deepEqual((v as { argv: string[] }).argv, ['run', '--coverage'], 'vitest extra args must be carried after run');
  const jestDir = path.join(dir, 'jest-proj');
  fs.mkdirSync(path.join(jestDir, 'node_modules', '.bin'), { recursive: true });
  fs.writeFileSync(path.join(jestDir, 'node_modules', '.bin', 'jest'), '#!/bin/sh\n', 'utf-8');
  const j = await resolveProjectScriptRunner('test', { scripts: { test: 'jest --coverage' } }, jestDir);
  assert.deepEqual((j as { argv: string[] }).argv, ['--ci', '--coverage'], 'jest extra args must be carried after --ci');
  const w = await resolveProjectScriptRunner('test', { scripts: { test: 'vitest --watch' } }, vitestDir);
  // Pass1 A19-L2: watch test scripts are refused, never strip-and-run.
  assert.ok('noRunner' in w && w.noRunner === true, `vitest --watch must be an honest noRunner, got ${JSON.stringify(w)}`);
  const b = await resolveProjectScriptRunner('build', { scripts: { build: 'vite build --watch' } }, vitestDir);
  assert.ok('noRunner' in b && b.noRunner === true, `build --watch must be an honest noRunner, got ${JSON.stringify(b)}`);
  assert.match((b as { message: string }).message, /--watch mode, which never exits/, 'message must name the --watch problem');
});

await check('VER-L8/R2-P3-S12-C1: verify gates spawn no children at all', async () => {
  const src = await fsp.readFile(path.join(REPO_ROOT, 'server', 'agent', 'verifyGates.ts'), 'utf-8');
  // R2-P3-S12-C1: knip/aislop execute session-authored config code, so
  // the gates are disabled clean skips — no subprocess, hence no child
  // env to scrub. Pin the absence of every spawn surface.
  assert.ok(!src.includes('child_process'), 'verifyGates must not import child_process');
  assert.ok(!src.includes('execFile'), 'verifyGates must not execFile any gate binary');
  assert.ok(!src.includes('env: { ...process.env, NO_COLOR'), 'no gate may spread raw process.env into a child');
  // The helper itself strips key-shaped vars.
  process.env.GEMINI_API_KEYS = 'sk-secret-should-not-leak';
  try {
    const env = scrubbedChildEnv();
    assert.ok(!('GEMINI_API_KEYS' in env), 'scrubbed env must not carry API keys');
  } finally {
    delete process.env.GEMINI_API_KEYS;
  }
});

await check('VER-L9: lesson dedup uses the full error line, not a 120-char prefix', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-core-l9-'));
  process.chdir(dir);
  const prefix = 'x'.repeat(120);
  await recordLesson(`${prefix}AAAA`, 'fixed A', 'ver-l9');
  await recordLesson(`${prefix}BBBB`, 'fixed B', 'ver-l9');
  const text = await fsp.readFile(lessonsFileFor(), 'utf-8');
  assert.ok(text.includes(`${prefix}AAAA`), 'first error must be recorded');
  assert.ok(text.includes(`${prefix}BBBB`), 'second error (same 120-char prefix, different tail) must ALSO be recorded');
  // An exact duplicate is still deduped.
  await recordLesson(`${prefix}AAAA`, 'fixed A again', 'ver-l9');
  const text2 = await fsp.readFile(lessonsFileFor(), 'utf-8');
  const countA = text2.split(`${prefix}AAAA`).length - 1;
  assert.equal(countA, 1, `exact duplicate must still dedupe, got ${countA} copies`);
});

summary();
