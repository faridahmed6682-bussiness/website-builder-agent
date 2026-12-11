/**
 * Parallel-coder live failure (2026-12-02): the user's tea-shop prompt
 * ended with zero files because all three coders' outputs contained no
 * parseable `--- FILE: ---` blocks. Covers:
 *  (a) parseCoderOutput — every shape models actually produce: strict
 *      (primary), fenced + prose, path in the fence info string,
 *      heading + fenced, strict + fenced content (fences stripped),
 *      tolerant paths (./ prefix, leading /, quotes, case, basename),
 *      bold markers, no-space END marker, prose-wrapped strict.
 *      Negative controls: truncated (single + multi — an unclosed block
 *      must NOT swallow the next file), empty, whitespace-only,
 *      wrong-path (a file from another part), an Aider SEARCH/REPLACE
 *      fence (never a whole file), an empty block.
 *  (b) diagnoseCoderOutput — empty / unparseable / truncated / parsed.
 *  (c) CHEAP_SEED (OpenRouter last fallback, 2026-12-02): the two
 *      OpenRouter free models sit after Groq gpt-oss-20b and before
 *      auto:fast; verifyLive drops a dead ID; cheapChain() always ends
 *      with auto:fast.
 *
 * Repo style: standalone `npx tsx server/agent/__tests__/test-parallel-coder-failure.ts`,
 * node:assert. Run from the repo root.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Env is read at call time by some imported modules — set inert test values
// before the imports (same pattern as test-shop-phase.ts).
process.env.SERVER_AUTH_TOKEN = 'test-token';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.NODE_ENV = 'test';

const { parseCoderOutput, diagnoseCoderOutput, runParallelCoders } = await import('../parallelBuild.js');
const { CHEAP_SEED, cheapChain, codingChain } = await import('../llmClient.js');
const { verifyLive } = await import('../modelChain.js');
const { parallelBuildFailureNudge, formatParallelBuildFailureError } = await import('../apiOrchestrator.js');
const { BROWSER_VISION_SEED, browserVisionChain } = await import('../vision.js');
const { setCatalogIdsForTests } = await import('../modelChain.js');
const { ensureSessionAccess } = await import('../sessionOwnership.js');

const FILES = ['src/components/Navbar.tsx', 'src/components/Hero.tsx'];
const NAV = "import React from 'react';\nexport default function Navbar() { return <nav>Cha-Bari</nav>; }";
const HERO = "import React from 'react';\nexport default function Hero() { return <section>Welcome</section>; }";

let checks = 0;
function check(name: string, fn: () => void): void {
  fn();
  checks++;
  console.log(`ok - ${name}`);
}

// --- (a) parseCoderOutput: accepted shapes ---------------------------------
check('strict format accepted, exact content', () => {
  const out = parseCoderOutput(
    `--- FILE: src/components/Navbar.tsx ---\n${NAV}\n--- END FILE ---\n--- FILE: src/components/Hero.tsx ---\n${HERO}\n--- END FILE ---`,
    FILES,
  );
  assert.strictEqual(out.size, 2);
  assert.strictEqual(out.get('src/components/Navbar.tsx'), NAV);
  assert.strictEqual(out.get('src/components/Hero.tsx'), HERO);
});

check('prose-wrapped strict accepted', () => {
  const out = parseCoderOutput(
    `Sure! Here are the files:\n\n--- FILE: src/components/Navbar.tsx ---\n${NAV}\n--- END FILE ---\n\n--- FILE: src/components/Hero.tsx ---\n${HERO}\n--- END FILE ---\n\nHope this helps!`,
    FILES,
  );
  assert.strictEqual(out.size, 2);
  assert.strictEqual(out.get('src/components/Navbar.tsx'), NAV);
});

check('fenced + prose, no markers (most likely live shape) — content lands in the right file', () => {
  const out = parseCoderOutput(
    `Here is the Navbar component:\n\n\`\`\`tsx\n${NAV}\n\`\`\`\n\nAnd the Hero component:\n\n\`\`\`tsx\n${HERO}\n\`\`\``,
    FILES,
  );
  assert.strictEqual(out.size, 2);
  assert.strictEqual(out.get('src/components/Navbar.tsx'), NAV);
  assert.strictEqual(out.get('src/components/Hero.tsx'), HERO);
});

check('path in fence info string accepted', () => {
  const out = parseCoderOutput(
    `\`\`\`src/components/Navbar.tsx\n${NAV}\n\`\`\`\n\n\`\`\`src/components/Hero.tsx\n${HERO}\n\`\`\``,
    FILES,
  );
  assert.strictEqual(out.size, 2);
  assert.strictEqual(out.get('src/components/Navbar.tsx'), NAV);
});

check('heading + fenced (### path) accepted', () => {
  const out = parseCoderOutput(
    `### src/components/Navbar.tsx\n\n\`\`\`tsx\n${NAV}\n\`\`\`\n\n### src/components/Hero.tsx\n\n\`\`\`tsx\n${HERO}\n\`\`\``,
    FILES,
  );
  assert.strictEqual(out.size, 2);
  assert.strictEqual(out.get('src/components/Hero.tsx'), HERO);
});

check('strict markers + fenced content — fences stripped, not written into the file', () => {
  const out = parseCoderOutput(
    `--- FILE: src/components/Navbar.tsx ---\n\`\`\`tsx\n${NAV}\n\`\`\`\n--- END FILE ---\n--- FILE: src/components/Hero.tsx ---\n\`\`\`tsx\n${HERO}\n\`\`\`\n--- END FILE ---`,
    FILES,
  );
  assert.strictEqual(out.size, 2);
  assert.strictEqual(out.get('src/components/Navbar.tsx'), NAV);
  assert.ok(!String(out.get('src/components/Navbar.tsx')).includes('```'));
});

check('./ prefix path accepted', () => {
  const out = parseCoderOutput(
    `--- FILE: ./src/components/Navbar.tsx ---\n${NAV}\n--- END FILE ---\n--- FILE: ./src/components/Hero.tsx ---\n${HERO}\n--- END FILE ---`,
    FILES,
  );
  assert.strictEqual(out.size, 2);
});

check('leading / path accepted', () => {
  const out = parseCoderOutput(
    `--- FILE: /src/components/Navbar.tsx ---\n${NAV}\n--- END FILE ---\n--- FILE: /src/components/Hero.tsx ---\n${HERO}\n--- END FILE ---`,
    FILES,
  );
  assert.strictEqual(out.size, 2);
});

check('quoted path accepted', () => {
  const out = parseCoderOutput(
    `--- FILE: "src/components/Navbar.tsx" ---\n${NAV}\n--- END FILE ---\n--- FILE: "src/components/Hero.tsx" ---\n${HERO}\n--- END FILE ---`,
    FILES,
  );
  assert.strictEqual(out.size, 2);
});

check('lowercase path accepted (case-insensitive match)', () => {
  const out = parseCoderOutput(
    `--- FILE: src/components/navbar.tsx ---\n${NAV}\n--- END FILE ---\n--- FILE: src/components/hero.tsx ---\n${HERO}\n--- END FILE ---`,
    FILES,
  );
  assert.strictEqual(out.size, 2);
  assert.strictEqual(out.get('src/components/Navbar.tsx'), NAV);
});

check('bold markers accepted', () => {
  const out = parseCoderOutput(
    `**--- FILE: src/components/Navbar.tsx ---**\n${NAV}\n--- END FILE ---\n**--- FILE: src/components/Hero.tsx ---**\n${HERO}\n--- END FILE ---`,
    FILES,
  );
  assert.strictEqual(out.size, 2);
});

check('no-space END marker accepted', () => {
  const out = parseCoderOutput(
    `--- FILE: src/components/Navbar.tsx ---\n${NAV}\n---END FILE---\n--- FILE: src/components/Hero.tsx ---\n${HERO}\n---END FILE---`,
    FILES,
  );
  assert.strictEqual(out.size, 2);
});

check('basename fallback: path missing the src/ prefix accepted', () => {
  const out = parseCoderOutput(
    `--- FILE: components/Navbar.tsx ---\n${NAV}\n--- END FILE ---\n--- FILE: components/Hero.tsx ---\n${HERO}\n--- END FILE ---`,
    FILES,
  );
  assert.strictEqual(out.size, 2);
  assert.strictEqual(out.get('src/components/Navbar.tsx'), NAV);
});

check('content signal: export default function names the file, no path anywhere', () => {
  const out = parseCoderOutput(
    `Here is the code:\n\n\`\`\`tsx\n${NAV}\n\`\`\``,
    ['src/components/Navbar.tsx'],
  );
  assert.strictEqual(out.size, 1);
  assert.strictEqual(out.get('src/components/Navbar.tsx'), NAV);
});

check('single fence + single missing file accepted (last resort)', () => {
  const out = parseCoderOutput(
    `Here is the code:\n\n\`\`\`css\nbody { margin: 0; }\n\`\`\``,
    ['src/index.css'],
  );
  assert.strictEqual(out.size, 1);
  assert.strictEqual(out.get('src/index.css'), 'body { margin: 0; }');
});

check('prose line containing a filename token accepted', () => {
  const out = parseCoderOutput(
    `Here is the index.css file:\n\n\`\`\`css\nbody { margin: 0; }\n\`\`\``,
    ['src/index.css', 'src/App.tsx'],
  );
  assert.strictEqual(out.size, 1);
  assert.strictEqual(out.get('src/index.css'), 'body { margin: 0; }');
});

// --- (a) parseCoderOutput: negative controls --------------------------------
check('truncated single block rejected', () => {
  const out = parseCoderOutput(`--- FILE: src/components/Navbar.tsx ---\n${NAV}\n`, FILES);
  assert.strictEqual(out.size, 0);
});

check('truncated multi: unclosed block discarded, next file parsed CLEANLY (no swallowing)', () => {
  const out = parseCoderOutput(
    `--- FILE: src/components/Navbar.tsx ---\n${NAV}\n--- FILE: src/components/Hero.tsx ---\n${HERO}\n--- END FILE ---`,
    FILES,
  );
  assert.strictEqual(out.size, 1);
  assert.strictEqual(out.has('src/components/Navbar.tsx'), false);
  assert.strictEqual(out.get('src/components/Hero.tsx'), HERO);
  assert.ok(!String(out.get('src/components/Hero.tsx')).includes('Navbar'));
});

check('empty response rejected', () => {
  assert.strictEqual(parseCoderOutput('', FILES).size, 0);
});

check('whitespace-only response rejected', () => {
  assert.strictEqual(parseCoderOutput('  \n\n  ', FILES).size, 0);
});

check('wrong path (a file from another part) rejected — never mis-assigned', () => {
  const out = parseCoderOutput(
    `--- FILE: src/components/Footer.tsx ---\nexport default function Footer() { return <footer />; }\n--- END FILE ---`,
    FILES,
  );
  assert.strictEqual(out.size, 0);
});

check('Aider SEARCH/REPLACE fence is never assigned as a whole file', () => {
  const out = parseCoderOutput(
    `Here is the edit:\n\n\`\`\`diff\n<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> REPLACE\n\`\`\``,
    FILES,
  );
  assert.strictEqual(out.size, 0);
});

check('empty strict block IS an explicit empty file (L31: header parsed = explicit signal)', () => {
  const out = parseCoderOutput(
    `--- FILE: src/components/Navbar.tsx ---\n--- END FILE ---`,
    FILES,
  );
  assert.strictEqual(out.size, 1);
  assert.strictEqual(out.get('src/components/Navbar.tsx'), '');
});

check('empty fenced block is still not a written file (L31 negative control)', () => {
  const out = parseCoderOutput(
    `Here is the file:\n\n\`\`\`tsx\n\`\`\``,
    ['src/components/Navbar.tsx'],
  );
  assert.strictEqual(out.size, 0);
});

// --- (b) diagnoseCoderOutput -------------------------------------------------
check('diagnose: empty response', () => {
  assert.strictEqual(diagnoseCoderOutput('', FILES).kind, 'empty');
});

check('diagnose: fenced output with no markers is unparseable', () => {
  const d = diagnoseCoderOutput(`Here it is:\n\n\`\`\`tsx\nconst x = 1;\n\`\`\``, FILES);
  assert.strictEqual(d.kind, 'unparseable');
  assert.ok(d.hint.includes('fences'));
});

check('diagnose: unclosed block is truncated', () => {
  const d = diagnoseCoderOutput(`--- FILE: src/components/Navbar.tsx ---\n${NAV}\n`, FILES);
  assert.strictEqual(d.kind, 'truncated');
});

check('diagnose: strict output is parsed', () => {
  const d = diagnoseCoderOutput(`--- FILE: src/components/Navbar.tsx ---\n${NAV}\n--- END FILE ---`, FILES);
  assert.strictEqual(d.kind, 'parsed');
});

// --- (c) CHEAP_SEED: OpenRouter free models last ----------------------------
check('CHEAP_SEED: OpenRouter free models sit after Groq and before auto:fast', () => {
  const groq = CHEAP_SEED.indexOf('openai/gpt-oss-20b');
  const gemma = CHEAP_SEED.indexOf('google/gemma-4-31b-it:free');
  const nemotron = CHEAP_SEED.indexOf('nvidia/nemotron-3-ultra-550b-a55b:free');
  const autoFast = CHEAP_SEED.indexOf('auto:fast');
  assert.ok(groq >= 0 && gemma > groq && nemotron > gemma && autoFast > nemotron);
  // R1 L1: three :free models, in this exact order — the gemma-4-26b
  // addition is deliberate (it is the second OpenRouter fallback after
  // gemma-4-31b, before nemotron); asserting the list pins the order.
  assert.deepStrictEqual(
    CHEAP_SEED.filter((m: string) => m.includes(':free')),
    ['google/gemma-4-31b-it:free', 'google/gemma-4-26b-a4b-it:free', 'nvidia/nemotron-3-ultra-550b-a55b:free'],
  );
  assert.strictEqual(CHEAP_SEED[0], 'gemini-3.5-flash-lite');
});

check('verifyLive drops a dead/non-free ID', () => {
  assert.deepStrictEqual(verifyLive(['definitely-not-a-real-model-xyz:free']), []);
});

check('cheapChain() always ends with auto:fast', () => {
  const chain = cheapChain();
  assert.strictEqual(chain[chain.length - 1], 'auto:fast');
});

// --- (d) runParallelCoders: coding chain first, one cheap-chain retry ------
// Each scenario runs in a FRESH temp cwd (write_to_file refuses an existing
// file without Overwrite, so scenarios must not share a workspace).
const CODER_PARTS = [
  { title: 'Nav + Hero', files: ['src/components/Navbar.tsx', 'src/components/Hero.tsx'] },
  { title: 'Menu + About', files: ['src/components/Menu.tsx', 'src/components/About.tsx'] },
];
const NAV2 = "export default function Navbar() { return <nav>Cha-Bari</nav>; }";
const HERO2 = "export default function Hero() { return <section>Welcome</section>; }";
const MENU2 = "export default function Menu() { return <section>Menu</section>; }";
const ABOUT2 = "export default function About() { return <section>About</section>; }";
const strictFor = (files: string[]): string => files.map((f) => {
  const body = f.includes('Navbar') ? NAV2 : f.includes('Hero') ? HERO2 : f.includes('Menu') ? MENU2 : ABOUT2;
  return `--- FILE: ${f} ---\n${body}\n--- END FILE ---`;
}).join('\n');
const fakeKey = (id: string, provider: 'gemini' | 'groq' | 'openrouter'): { id: string; provider: 'gemini' | 'groq' | 'openrouter'; name: string; key: string; source: 'env'; cooldownUntil: number; uses: number } => (
  { id, provider, name: id, key: `fake-${id}`, source: 'env', cooldownUntil: 0, uses: 0 }
);

async function runScenario(name: string, script: (partIndex: number, callNo: number) => string, opts: { pairingId?: string; sessionId?: string; parts?: Array<{ title: string; files: string[] }>; setup?: () => void } = {}): Promise<{ calls: Array<{ chain: string[]; pinKeyId?: string; user: string }>; result: Awaited<ReturnType<typeof runParallelCoders>> }> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parallel-coder-failure-'));
  process.chdir(tmpDir);
  opts.setup?.();
  const parts = opts.parts ?? CODER_PARTS;
  const sessionId = opts.sessionId ?? 'test-session';
  const calls: Array<{ chain: string[]; pinKeyId?: string; user: string }> = [];
  const callCounts = [0, 0];
  const coderFn = (o: { system: string; user: string; chain: string[]; pinKeyId?: string; maxTokens: number; timeoutMs: number }): Promise<{ text: string; model: string }> => {
    const partIndex = o.user.includes('Nav + Hero') ? 0 : 1;
    const callNo = ++callCounts[partIndex];
    calls.push({ chain: [...o.chain], pinKeyId: o.pinKeyId, user: o.user });
    return Promise.resolve({ text: script(partIndex, callNo), model: callNo === 1 ? 'test-coding-model' : 'test-cheap-model' });
  };
  const result = await runParallelCoders({
    task: 'Build a small complete landing page for a tea shop in Rangpur',
    architecture: 'Cha-Bari Rangpur, mobile-first 360px',
    parts,
    keys: [fakeKey('test-key-1', 'gemini'), fakeKey('test-key-2', 'groq')],
    spareKeys: [fakeKey('spare-key-1', 'groq'), fakeKey('spare-key-2', 'openrouter')],
    sessionId,
    execCtx: { sessionId, ...(opts.pairingId ? { pairingId: opts.pairingId } : {}) },
    coderFn,
  });
  checks++;
  console.log(`ok - ${name}`);
  return { calls, result };
}

// 1. Fenced first-attempt output parses — first attempt runs on the CODING
// chain, no retry needed.
{
  const { calls, result } = await runScenario(
    'run: first attempt on the coding chain; fenced output parses, no retry',
    (partIndex) => {
      const files = CODER_PARTS[partIndex].files;
      return files.map((f) => {
        const body = f.includes('Navbar') ? NAV2 : f.includes('Hero') ? HERO2 : f.includes('Menu') ? MENU2 : ABOUT2;
        const name = f.split('/').pop() ?? f;
        return `Here is the ${name} component:\n\n\`\`\`tsx\n${body}\n\`\`\``;
      }).join('\n\n');
    },
  );
  assert.strictEqual(calls.length, 2);
  assert.deepStrictEqual(calls[0].chain, codingChain());
  assert.deepStrictEqual(calls[1].chain, codingChain());
  assert.strictEqual(result.ran, true);
  assert.strictEqual(result.writtenFiles.length, 4);
  assert.strictEqual(result.failedFiles.length, 0);
  assert.strictEqual(result.parts[0].status, 'done');
  assert.strictEqual(result.parts[0].retried, undefined);
  assert.strictEqual(fs.readFileSync('projects/test-session/src/components/Navbar.tsx', 'utf-8'), NAV2);
}

// 2. Empty first attempt, strict retry — the retry runs on the CHEAP chain
// with a DIFFERENT (spare) key, and the files get written.
{
  const { calls, result } = await runScenario(
    'run: empty first attempt retried once on the cheap chain with a spare key',
    (partIndex, callNo) => (callNo === 1 ? '' : strictFor(CODER_PARTS[partIndex].files)),
  );
  assert.strictEqual(calls.length, 4);
  assert.deepStrictEqual(calls[0].chain, codingChain());
  assert.deepStrictEqual(calls[2].chain, cheapChain());
  assert.strictEqual(calls[0].pinKeyId, 'test-key-1');
  assert.strictEqual(calls[2].pinKeyId, 'spare-key-1');
  assert.notStrictEqual(calls[2].pinKeyId, calls[0].pinKeyId);
  assert.ok(calls[2].user.includes('previous attempt produced no usable files'));
  assert.ok(calls[2].user.includes('empty response'));
  assert.strictEqual(result.writtenFiles.length, 4);
  assert.strictEqual(result.failedFiles.length, 0);
  assert.strictEqual(result.parts[0].status, 'done');
  assert.strictEqual(result.parts[0].retried, true);
  assert.strictEqual(fs.readFileSync('projects/test-session/src/components/Menu.tsx', 'utf-8'), MENU2);
}

// 3. Unparseable output twice — zero files, but the failure is diagnosable:
// status failed, failureReason + rawPreview populated on every part.
{
  const { calls, result } = await runScenario(
    'run: unparseable output twice — zero files, failureReason + rawPreview set',
    () => 'hello world, no files here, just prose',
  );
  assert.strictEqual(calls.length, 4);
  assert.strictEqual(result.ran, true);
  assert.strictEqual(result.writtenFiles.length, 0);
  assert.deepStrictEqual([...result.failedFiles].sort(), [
    'src/components/About.tsx', 'src/components/Hero.tsx',
    'src/components/Menu.tsx', 'src/components/Navbar.tsx',
  ]);
  for (const p of result.parts) {
    assert.strictEqual(p.status, 'failed');
    assert.strictEqual(p.retried, true);
    assert.ok(p.failureReason && p.failureReason.includes('unparseable'));
    assert.strictEqual(p.rawPreview, 'hello world, no files here, just prose');
  }
}

// 4. Partial success is NOT retried — the part wrote one file, so the
// missing file is the main agent's job (one call only for that part).
{
  const { calls, result } = await runScenario(
    'run: partial success is not retried',
    (partIndex, callNo) => {
      assert.strictEqual(callNo, 1);
      return partIndex === 0
        ? strictFor(['src/components/Navbar.tsx'])
        : strictFor(CODER_PARTS[1].files);
    },
  );
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(result.writtenFiles.length, 3);
  assert.deepStrictEqual(result.failedFiles, ['src/components/Hero.tsx']);
  assert.strictEqual(result.parts[0].status, 'done');
  assert.strictEqual(result.parts[0].retried, undefined);
}

// 5. Paired turn (non-legacy pairingId) — the live failure (2026-12-02
// 18:38, dashboard build): strict coder output, but every write was
// refused by the S18 ownership guard because mergePart wrote bare
// src/... paths to the repo root instead of projects/<session>/. The
// files must land under projects/<session>/ with status done.
// NOTE: the session id must be fresh — the session-owner registry is
// cached per process, and the legacy scenarios above already claimed
// 'test-session' for the legacy owner; a fresh id mirrors production,
// where every chat gets a fresh 128-bit session id first-claimed by the
// owner's pairing.
{
  const { calls, result } = await runScenario(
    'run: paired turn writes land in projects/<session>/, not the repo root',
    (partIndex) => strictFor(CODER_PARTS[partIndex].files),
    { pairingId: 'test-pairing-nonlegacy', sessionId: 'test-session-paired' },
  );
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(result.writtenFiles.length, 4);
  assert.deepStrictEqual([...result.writtenFiles].sort(), [
    'projects/test-session-paired/src/components/About.tsx',
    'projects/test-session-paired/src/components/Hero.tsx',
    'projects/test-session-paired/src/components/Menu.tsx',
    'projects/test-session-paired/src/components/Navbar.tsx',
  ]);
  assert.strictEqual(result.failedFiles.length, 0);
  assert.strictEqual(result.parts[0].status, 'done');
  assert.strictEqual(result.parts[1].status, 'done');
  assert.strictEqual(fs.readFileSync('projects/test-session-paired/src/components/Navbar.tsx', 'utf-8'), NAV2);
  assert.strictEqual(fs.readFileSync('projects/test-session-paired/src/components/Menu.tsx', 'utf-8'), MENU2);
  assert.ok(!fs.existsSync('src/components/Navbar.tsx'), 'no repo-root write may happen');
}

// 6. Parse succeeded but the write failed — failureReason must carry the
// WRITE error, not the parser diagnosis. The part files sit under another
// pairing's session (pre-claimed for 'someone-else'), so write_to_file
// refuses them; the reason must name the denial.
const OTHER_PARTS = [
  { title: 'Nav + Hero', files: ['projects/other-session/src/components/Navbar.tsx', 'projects/other-session/src/components/Hero.tsx'] },
  { title: 'Menu + About', files: ['projects/other-session/src/components/Menu.tsx', 'projects/other-session/src/components/About.tsx'] },
];
{
  const { result } = await runScenario(
    'run: write denial surfaces in failureReason, not the parser diagnosis',
    (partIndex) => strictFor(OTHER_PARTS[partIndex].files),
    {
      pairingId: 'test-pairing-nonlegacy',
      parts: OTHER_PARTS,
      setup: () => { ensureSessionAccess('other-session', 'someone-else'); },
    },
  );
  assert.strictEqual(result.writtenFiles.length, 0);
  assert.strictEqual(result.parts[0].status, 'failed');
  assert.strictEqual(result.parts[1].status, 'failed');
  for (const p of result.parts) {
    assert.ok(p.failureReason && /belongs to another browser/i.test(p.failureReason), `failureReason must name the write denial, got: ${String(p.failureReason)}`);
    assert.ok(!/parsed/i.test(p.failureReason ?? ''), 'failureReason must not fall back to the parser diagnosis when the write failed');
  }
}

// 7. M95: paired variant of scenario 1 — the same fenced first attempt,
// but with a non-legacy pairingId. The ownership guard must not change
// the outcome: same 4 files, same content, under projects/<session>/.
// (Scenarios 1–4 ran legacy-only; if the guard were removed, nothing
// in those files would notice — this paired run exercises the guard path.)
{
  const { calls, result } = await runScenario(
    'run: paired variant of scenario 1 — fenced first attempt, non-legacy pairing, same outcome',
    (partIndex) => strictFor(CODER_PARTS[partIndex].files),
    { pairingId: 'test-pairing-nonlegacy', sessionId: 'test-session-paired-s1' },
  );
  assert.strictEqual(calls.length, 2);
  assert.deepStrictEqual(calls[0].chain, codingChain());
  assert.deepStrictEqual(calls[1].chain, codingChain());
  assert.strictEqual(result.ran, true);
  assert.strictEqual(result.writtenFiles.length, 4);
  assert.strictEqual(result.failedFiles.length, 0);
  assert.strictEqual(result.parts[0].status, 'done');
  assert.strictEqual(result.parts[0].retried, undefined);
  assert.strictEqual(fs.readFileSync('projects/test-session-paired-s1/src/components/Navbar.tsx', 'utf-8'), NAV2);
  assert.ok(!fs.existsSync('src/components/Navbar.tsx'), 'no repo-root write may happen');
}

// --- (e) enforced fallback: nudge + user-facing error ----------------------
const FAILURE = {
  failedFiles: ['src/components/Navbar.tsx', 'src/components/Hero.tsx'],
  parts: [
    { title: 'Nav + Hero', reason: 'empty response', rawPreview: '' },
    { title: 'Menu + About', reason: 'unparseable output — no file blocks found', rawPreview: 'hello world, no files here' },
  ],
};

check('nudge: names the files + reasons when nothing was written', () => {
  const nudge = parallelBuildFailureNudge({ parallelBuildFailure: FAILURE }, false);
  assert.ok(nudge);
  assert.ok(nudge.includes('src/components/Navbar.tsx'));
  assert.ok(nudge.includes('empty response'));
  assert.ok(nudge.includes('write_to_file'));
});

check('nudge: null when files were written (fallback already succeeded)', () => {
  assert.strictEqual(parallelBuildFailureNudge({ parallelBuildFailure: FAILURE }, true), null);
});

check('nudge: null when no parallel build failed', () => {
  assert.strictEqual(parallelBuildFailureNudge({}, false), null);
});

check('error: reports the failure WITH the coder raw output attached', () => {
  const err = formatParallelBuildFailureError(FAILURE);
  assert.ok(err.includes('Build failed'));
  assert.ok(err.includes('src/components/Navbar.tsx'));
  assert.ok(err.includes('empty response'));
  assert.ok(err.includes('hello world, no files here'));
});

check('error: no raw output section when every preview is empty', () => {
  const err = formatParallelBuildFailureError({
    failedFiles: ['src/components/Navbar.tsx'],
    parts: [{ title: 'Nav + Hero', reason: 'empty response', rawPreview: '' }],
  });
  assert.ok(err.includes('Build failed'));
  assert.ok(!err.includes("raw output"));
});

// --- (f) browser vision chain: cheap only, OpenRouter free LAST -----------
check('vision seed: 3.8-flash, Flash-Lite, Gemma 4 free — no Hydrogen', () => {
  assert.deepStrictEqual(BROWSER_VISION_SEED, [
    'gemini-3.8-flash', 'gemini-3.5-flash-lite', 'google/gemma-4-31b-it:free',
  ]);
  assert.ok(!BROWSER_VISION_SEED.some((m: string) => m.includes('hydrogen')));
});

check('vision chain: seeded catalog yields the seed order + auto:fast floor', () => {
  setCatalogIdsForTests(['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'google/gemma-4-31b-it:free']);
  try {
    assert.deepStrictEqual(browserVisionChain(), [
      'gemini-3.8-flash', 'gemini-3.5-flash-lite', 'google/gemma-4-31b-it:free', 'auto:fast',
    ]);
  } finally {
    setCatalogIdsForTests(null);
  }
});

check('vision chain: an ID missing from the live catalog is dropped', () => {
  setCatalogIdsForTests(['gemini-3.8-flash', 'google/gemma-4-31b-it:free']);
  try {
    // Flash-Lite is not in the catalog here, so verification drops it;
    // Gemma 4 free (last) still follows 3.8-flash.
    assert.deepStrictEqual(browserVisionChain(), [
      'gemini-3.8-flash', 'google/gemma-4-31b-it:free', 'auto:fast',
    ]);
    assert.deepStrictEqual(verifyLive(['definitely-not-a-real-model-xyz:free']), []);
  } finally {
    setCatalogIdsForTests(null);
  }
});

console.log(`\n${String(checks)} checks passed — test-parallel-coder-failure`);
