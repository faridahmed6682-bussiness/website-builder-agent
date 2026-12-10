// Round 3 routing fixes — H1 (resolveSafePath absolute paths), H2
// (Qwen exactly-once replace guard, restored), M1 (bare `update` in a
// definition question), M2 (adjective-qualified work objects), L1 (7
// new OpenRouter :free ids), L2 (dead ling-3.2-flash pattern), and the
// retired Groq id qwen/qwen3-32b (shut down 17 Jul 2026).
//
// Run: npx tsx server/agent/__tests__/test-r3-routing-fixes.ts
// Exit 0 on pass, non-zero on failure.
//
// Grounding (verified in the fix sandbox 2026-12-03, no keys):
// - OpenRouter /v1/models (R3-era, 2026-12-03): 11 :free ids, all $0 — the 4 from R2 plus
//   baidu/ernie-5.5-flash-preview:free, liquid/lfm-3-1.7b:free,
//   nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free,
//   nvidia/nemotron-3.5-lightning:free,
//   nvidia/nemotron-3.5-super-vl:free, recursive/flint-v1.1:free,
//   scaledown/toolcall:free. (~recursive/flint-latest:free also
//   exists but is a tilde-prefixed alias — deliberately left out.)
//   Part B: the live list was re-fetched 2026-12-10 (474 total,
//   14 $0/$0): meta/muse-ember-1.1:free is NEW, and
//   particle-ai/particle-1:free + baidu/ernie-5.5-flash-preview:free
//   are ABSENT again, so the roster is 10 entries — openrouter/free
//   plus the 9 live :free ids (ernie, toolcall and particle-1 all
//   out of the picker; toolcall is still live + $0 but never
//   generates text).
// - Groq's own changelog/deprecations: qwen/qwen3-32b shut down
//   17 Jul 2026 (announced 17 Jun 2026), replacement gpt-oss-120b.
// - H1 is pinned by test-resolve-safe-path.ts (29 checks); H2's
//   whole-file refusal is pinned by scripts/qwen-loop-proof.mts.
//   This file pins H2's ranged + multi-chunk branches (the ones no
//   main-suite test covered when ab2519f deleted the guard), plus
//   every other R3 routing item.
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.SERVER_AUTH_TOKEN = 'test-server-auth-token';
process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = 'sk-or-v1-fake-key-one';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';
process.env.NODE_ENV = 'test';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'wba-r3-routing-'));
await fs.mkdir(path.join(tmp, 'projects', 'proof-session'), { recursive: true });
process.chdir(tmp);

const { classifyIntentLocal, isCurrentQuestion } = await import('../intentGate.ts');
const { PROVIDER_CATALOG } = await import('../../../src/lib/secretsManager.ts');
const { CURATED_PROVIDER_MODELS } = await import('../apiOrchestrator.ts');
const { CONFIGURED_FREE_MODELS } = await import('../modelChain.ts');
const { costTierOfModel } = await import('../usage.ts');
const { executeServerTool } = await import('../geminiService.ts');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => void | Promise<void>): Promise<void> {
  checks += 1;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL: ${name}: ${msg}`);
  }
}

// --- M1: bare `update` in a definition question is casual ---------------
await check('M1: "explain what an update is" is casual (F-03)', () => {
  assert.equal(classifyIntentLocal('explain what an update is'), 'casual');
  assert.equal(isCurrentQuestion('explain what an update is'), false);
});
await check('M1: definition shapes about update stay casual', () => {
  assert.equal(classifyIntentLocal('what is an update'), 'casual');
  assert.equal(classifyIntentLocal('what does update mean'), 'casual');
  assert.equal(classifyIntentLocal('explain what update means'), 'casual');
});
await check('M1: genuinely time-sensitive update questions stay tasks', () => {
  assert.equal(classifyIntentLocal('what is the latest update'), 'task');
  assert.equal(isCurrentQuestion('what is the latest update'), true);
  assert.equal(classifyIntentLocal('explain what the latest update is'), 'task');
  assert.equal(classifyIntentLocal('give me an update'), 'task');
});
await check('M1: sibling definition cases still casual', () => {
  for (const q of ['explain what a copy is', 'explain what a move is', 'explain what a build is', 'what does price mean', 'what is weather']) {
    assert.equal(classifyIntentLocal(q), 'casual', q);
  }
});

// --- M2: adjective-qualified work objects stay tasks --------------------
await check('M2: qualified work objects are tasks', () => {
  for (const q of [
    'explain how to write a React component',
    'explain how to build a beautiful website',
    'explain how to write a simple function',
    'explain how to update the homepage',
    'explain how to build a simple blog post',
  ]) {
    assert.equal(classifyIntentLocal(q), 'task', q);
  }
});
await check('M2: bare topic nouns still casual (no overreach)', () => {
  for (const q of ['explain what a copy is', 'explain what a move is', 'explain what a function is', 'explain how to change a tire']) {
    assert.equal(classifyIntentLocal(q), 'casual', q);
  }
});

// --- L1: curated OpenRouter fallback is the full live :free roster -----
const LIVE_OPENROUTER_IDS: readonly string[] = [
  'openrouter/free',
  'google/gemma-4-31b-it:free',
  'google/gemma-4-26b-a4b-it:free',
  'nvidia/nemotron-3-ultra-550b-a55b:free',
  'meta/muse-ember-1.1:free',
  'liquid/lfm-3-1.7b:free',
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
  'nvidia/nemotron-3.5-lightning:free',
  'nvidia/nemotron-3.5-super-vl:free',
  'recursive/flint-v1.1:free',
];
await check('L1: server curated OpenRouter fallback is exactly the 10 live entries', () => {
  const ids = CURATED_PROVIDER_MODELS.openrouter.map((m) => m.id);
  assert.deepStrictEqual([...ids].sort(), [...LIVE_OPENROUTER_IDS].sort());
  assert.strictEqual(new Set(ids).size, ids.length, 'no duplicates');
});
await check('L1: client picker agrees with the server curated OpenRouter list', () => {
  const preset = PROVIDER_CATALOG.find((p) => p.id === 'openrouter');
  assert.ok(preset, 'openrouter preset must exist');
  assert.deepStrictEqual(
    [...preset.models.map((m) => m.id)].sort(),
    [...CURATED_PROVIDER_MODELS.openrouter.map((m) => m.id)].sort(),
  );
});

// --- Retired Groq qwen/qwen3-32b: gone from every live list ------------
await check('Groq: qwen/qwen3-32b is in no picker, curated list, or configured chain list', () => {
  const dead = 'qwen/qwen3-32b';
  assert.ok(!CURATED_PROVIDER_MODELS.groq.some((m) => m.id === dead), 'curated Groq list must not offer it');
  const groq = PROVIDER_CATALOG.find((p) => p.id === 'groq');
  assert.ok(groq && !groq.models.some((m) => m.id === dead), 'client Groq picker must not offer it');
  assert.ok(!CONFIGURED_FREE_MODELS.some((m) => m.id === dead), 'CONFIGURED_FREE_MODELS must not seed it');
  assert.ok(CURATED_PROVIDER_MODELS.groq.some((m) => m.id === 'openai/gpt-oss-120b'), 'Groq replacement gpt-oss-120b must still be offered');
});

// --- L2: dead ling-3.2-flash pattern is gone from the cheap tier -------
await check('L2: ling-3.2-flash is NOT classified cheap (dead pattern removed)', () => {
  assert.equal(costTierOfModel('inclusionai/ling-3.2-flash'), 2);
  assert.equal(costTierOfModel('qwen/ling-3.2-flash'), 2);
});
await check('L2: real cheap ids still classify cheap', () => {
  assert.equal(costTierOfModel('gemini-3.5-flash-lite'), 1);
  assert.equal(costTierOfModel('liquid/lfm-3-1.7b:free'), 1);
  assert.equal(costTierOfModel('openai/gpt-oss-20b'), 1);
});

// --- H2: exactly-once guard, ranged + multi-chunk branches -------------
// (Whole-file refusal is pinned by scripts/qwen-loop-proof.mts; these
// branches had no main-suite pin when ab2519f deleted the guard.)
const execCtx = { sessionId: 'proof-session' };
const pagePath = 'projects/proof-session/notes.txt';
const twoLines = ['line one', 'line two', 'line one', 'line three'].join('\n');
const errText = (r: unknown): string =>
  !!r && typeof r === 'object' && typeof (r as Record<string, unknown>).error === 'string'
    ? (r as Record<string, string>).error
    : '';
await fs.writeFile(path.join(tmp, pagePath), twoLines, 'utf-8');

await check('H2: replace_file_content refuses an ambiguous target inside StartLine/EndLine', async () => {
  const res = await executeServerTool('replace_file_content', {
    TargetFile: pagePath, TargetContent: 'line one', ReplacementContent: 'line ONE',
    StartLine: 1, EndLine: 3,
  }, undefined, execCtx);
  assert.ok(errText(res).includes('2 places'), `expected a 2-places error, got: ${errText(res)}`);
  assert.equal(await fs.readFile(path.join(tmp, pagePath), 'utf-8'), twoLines, 'file must be unchanged after refusal');
});
await check('H2: replace_file_content accepts the ranged ambiguous target with AllowMultiple', async () => {
  await fs.writeFile(path.join(tmp, pagePath), twoLines, 'utf-8');
  const res = await executeServerTool('replace_file_content', {
    TargetFile: pagePath, TargetContent: 'line one', ReplacementContent: 'line ONE',
    StartLine: 1, EndLine: 3, AllowMultiple: true,
  }, undefined, execCtx);
  assert.equal(errText(res), '', `unexpected error: ${errText(res)}`);
  assert.equal(await fs.readFile(path.join(tmp, pagePath), 'utf-8'), twoLines.split('line one').join('line ONE'));
});
await check('H2: replace_file_content refuses an empty target', async () => {
  await fs.writeFile(path.join(tmp, pagePath), twoLines, 'utf-8');
  const res = await executeServerTool('replace_file_content', {
    TargetFile: pagePath, TargetContent: '', ReplacementContent: 'x',
  }, undefined, execCtx);
  assert.ok(errText(res).includes('must not be empty'), `expected an empty-target error, got: ${errText(res)}`);
  assert.equal(await fs.readFile(path.join(tmp, pagePath), 'utf-8'), twoLines, 'file must be unchanged after refusal');
});
await check('H2: multi_replace_file_content refuses an ambiguous chunk target', async () => {
  await fs.writeFile(path.join(tmp, pagePath), twoLines, 'utf-8');
  const res = await executeServerTool('multi_replace_file_content', {
    TargetFile: pagePath,
    ReplacementChunks: [{ TargetContent: 'line one', ReplacementContent: 'line ONE' }],
  }, undefined, execCtx);
  assert.ok(errText(res).includes('2 places'), `expected a 2-places error, got: ${errText(res)}`);
  assert.equal(await fs.readFile(path.join(tmp, pagePath), 'utf-8'), twoLines, 'file must be unchanged after refusal');
});
await check('H2: multi_replace_file_content replaces a unique chunk target', async () => {
  await fs.writeFile(path.join(tmp, pagePath), twoLines, 'utf-8');
  const res = await executeServerTool('multi_replace_file_content', {
    TargetFile: pagePath,
    ReplacementChunks: [{ TargetContent: 'line two', ReplacementContent: 'line TWO' }],
  }, undefined, execCtx);
  assert.equal(errText(res), '', `unexpected error: ${errText(res)}`);
  assert.ok((await fs.readFile(path.join(tmp, pagePath), 'utf-8')).includes('line TWO'), 'unique chunk must be replaced');
});

// --- Cleanup ---------------------------------------------------------------
await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});

if (failures.length > 0) {
  console.error(`r3-routing-fixes: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`r3-routing-fixes: all ${String(checks)} checks passed`);
