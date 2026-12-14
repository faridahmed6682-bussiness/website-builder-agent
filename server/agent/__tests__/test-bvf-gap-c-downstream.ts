/**
 * Gap C — downstream-shape assertions (Swapnopur build-verify review
 * change #3, 2026-12-10).
 *
 * The PARSE-level assertions already exist elsewhere and are NOT
 * duplicated here:
 *   - test-r1-coders-fixes.ts BVF-1: the live Swapnopur PARTS entry
 *     survives splitPlanIntoParts in session-target form, bare scaffold
 *     names are refused with no session id, and
 *     parsePlanParts / extractPlanFiles / buildPlanFiles thread the
 *     session id (incl. tasks.md listing the session-target package.json).
 *   - test-bvf-gate.ts §C: the same live entry parses with the finder
 *     safety net empty, plus the note wording.
 *   - test-parallel-coders-audit20.ts L37 + C1 guard: bare
 *     `package.json` / `projects/package.json` are refused as protected
 *     (never re-routed), while `projects/<session>/package.json` writes.
 *
 * What was MISSING — and what this file pins — is the BLOCKING
 * end-to-end shape: a part containing projects/<session>/package.json
 * flows through the coder prompt, parseCoderOutput/resolveAllowedPath,
 * and mergePart to a file on disk at projects/<session>/package.json.
 * The pieces were only ever tested separately (parseCoderOutput cases
 * and stubbed-coder runParallelCoders scenarios in
 * test-parallel-coders-audit20.ts; sessionFileTarget/mergePart parity in
 * test-main-agent-session-paths.ts), so a regression that dropped the
 * bare scaffold name anywhere downstream of the parse would have
 * passed every existing test while shipping a build with no
 * package.json — exactly the live Swapnopur failure.
 *
 * Pre-fix behaviour this test would have caught: splitPlanIntoParts
 * dropped bare package.json / vite.config.ts / tsconfig.json (the L37
 * drop), so (a) the scaffold coder prompt never named
 * projects/<session>/package.json, (b) parseCoderOutput with an
 * allowed list lacking it returned nothing for the block
 * (resolveAllowedPath: no exact match, no basename hit), and (c)
 * mergePart wrote nothing — the file never reached disk. The (a) /
 * (b) / (c) checks below fail on that shape and pass on the fixed
 * code. The (§d) refusal checks do NOT fail pre-fix — they pass by
 * design, pinning the guard that makes the positive flow safe — and
 * the (§5 step 5) [memory] checks likewise pin adjacent
 * instrumentation rather than the pre-fix shape.
 *
 * Also pinned here (BVF §5 step 5, trivial via this harness): the
 * per-parallel-coder-spawn `[memory]` lines. The spawn instrumentation
 * already exists in parallelBuild.ts (pre-spawn summary + one line per
 * coder spawn); no test asserted it fired, so this file captures
 * console output around the stubbed run and asserts both lines appear.
 *
 * One deliberate overlap: the REFUSAL half (§d) is pinned here on the
 * live Swapnopur text even though the normalizePlanFile-level unit
 * checks live in test-r1-coders-fixes.ts BVF-1 / audit20 L37. The
 * positive flow above is only safe because the refusal holds — a bare
 * name that survived the split would land at the repo root or in the
 * global projects/ dir — so this file keeps the refusal next to the
 * flow it guards.
 *
 * Repo style: standalone `npx tsx server/agent/__tests__/test-bvf-gap-c-downstream.ts`,
 * node:assert. Run from the repo root. Fresh temp cwd per run scenario.
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Env is read at call time by some imported modules — set inert test values
// before the imports (same pattern as test-parallel-coders-audit20.ts).
process.env.SERVER_AUTH_TOKEN = 'test-token';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.NODE_ENV = 'test';

const {
  parseCoderOutput, runParallelCoders, splitPlanIntoParts, coderUserPrompt,
} = await import('../parallelBuild.js');

let checks = 0;
function check(name: string, fn: () => void): void {
  fn();
  checks++;
  console.log(`ok - ${name}`);
}

const fakeKey = (id: string, provider: 'gemini' | 'groq' | 'openrouter'): { id: string; provider: 'gemini' | 'groq' | 'openrouter'; name: string; key: string; source: 'env'; cooldownUntil: number; uses: number } => (
  { id, provider, name: id, key: `fake-${id}`, source: 'env', cooldownUntil: 0, uses: 0 }
);

// The live Swapnopur PARTS entry, verbatim (same text as
// test-bvf-gate.ts LIVE_PARTS / test-r1-coders-fixes.ts LIVE_SCAFFOLD_PLAN).
const LIVE_PARTS = [
  'Swapnopur Supershop — React + TypeScript + Tailwind e-commerce build.',
  '',
  'PARTS:',
  '1. Scaffold & Core Types — files: package.json, vite.config.ts, tsconfig.json, index.html, src/index.css, src/main.tsx, src/types/index.ts, src/data/mockData.ts',
  '2. Shop Components — files: src/App.tsx, src/components/Header.tsx, src/components/Footer.tsx',
].join('\n');
const SESSION_ID = 'session_de30';
const PKG_TARGET = `projects/${SESSION_ID}/package.json`;
// As PARSED by splitPlanIntoParts: only the three bare scaffold config
// names are session-targeted at parse time; the bare site-asset names
// (index.html, src/…) stay bare by design (C1/H12) and are re-rooted
// into the session by sessionFileTarget at merge/write time.
const SCAFFOLD_FILES = [
  'index.html',
  PKG_TARGET,
  `projects/${SESSION_ID}/vite.config.ts`,
  `projects/${SESSION_ID}/tsconfig.json`,
  'src/index.css',
  'src/main.tsx',
  'src/types/index.ts',
  'src/data/mockData.ts',
];
// Where each scaffold file must land on disk after mergePart.
const SCAFFOLD_DISK_FILES = SCAFFOLD_FILES.map((f) => `projects/${SESSION_ID}/${f.replace(/^projects\/[^/]+\//, '')}`);
const PKG_BODY = '{\n  "name": "swapnopur-supershop",\n  "private": true,\n  "version": "1.0.0"\n}';

// --- (a) the scaffold part's coder prompt names the session target --------
// (Split is the pipeline input here, not the assertion — the parse
// shape itself is pinned by test-r1-coders-fixes.ts BVF-1 and
// test-bvf-gate.ts §C. What is new: the session-targeted scaffold file
// reaches a coder prompt, i.e. a coder is actually asked to write it.)
const parts = splitPlanIntoParts(LIVE_PARTS, 4, SESSION_ID);
assert.ok(parts && parts.length === 2, `expected exactly 2 parts, got ${JSON.stringify(parts?.map((p) => p.title))}`);
const scaffoldPart = parts[0];
assert.deepStrictEqual(
  [...scaffoldPart.files].sort(),
  [...SCAFFOLD_FILES].sort(),
  'scaffold part must own exactly the 8 files (3 session-targeted config names + 5 bare site-asset names)',
);
check('Gap-C (a): scaffold coder prompt names projects/<session>/package.json', () => {
  const prompt = coderUserPrompt('Build Swapnopur Supershop', 'Swapnopur Supershop e-commerce, React + TypeScript + Tailwind', 0, parts.length, scaffoldPart);
  assert.ok(prompt.includes(`- ${PKG_TARGET}`), `prompt must list the session-target package.json, got:\n${prompt}`);
  for (const f of SCAFFOLD_FILES) assert.ok(prompt.includes(`- ${f}`), `prompt must list ${f}`);
  // The prompt must never ask for the bare / global form.
  assert.ok(!prompt.split('\n').some((l) => l.trim() === '- package.json'), 'prompt must not list bare package.json');
  assert.ok(!prompt.includes('projects/package.json'), 'prompt must not list global projects/package.json');
});

// --- (b) parseCoderOutput accepts the session-target block ------------------
check('Gap-C (b): parseCoderOutput accepts --- FILE: projects/<session>/package.json ---', () => {
  const out = parseCoderOutput(
    `--- FILE: ${PKG_TARGET} ---\n${PKG_BODY}\n--- END FILE ---`,
    scaffoldPart.files,
  );
  assert.strictEqual(out.size, 1, `exactly one file must parse, got ${JSON.stringify([...out.keys()])}`);
  assert.strictEqual(out.get(PKG_TARGET), PKG_BODY);
});
check('Gap-C (b): parseCoderOutput also resolves a coder-emitted bare package.json to the session target', () => {
  // A coder that spells the header bare still lands on the one file in
  // the part whose basename matches (resolveAllowedPath basename
  // fallback) — the same drop would have made this resolve to nothing.
  const out = parseCoderOutput(
    `--- FILE: package.json ---\n${PKG_BODY}\n--- END FILE ---`,
    scaffoldPart.files,
  );
  assert.strictEqual(out.size, 1);
  assert.strictEqual(out.get(PKG_TARGET), PKG_BODY);
});
check('Gap-C (b): a block for a file outside the part is still discarded', () => {
  const out = parseCoderOutput(
    `--- FILE: projects/${SESSION_ID}/package.json ---\n${PKG_BODY}\n--- END FILE ---\n--- FILE: src/App.tsx ---\nexport default function App() { return null; }\n--- END FILE ---`,
    ['src/App.tsx'],
  );
  assert.strictEqual(out.size, 1, 'only the owned file may parse');
  assert.ok(!out.has(PKG_TARGET), 'package.json must not leak into a part that does not own it');
});

// --- (d) refusal half: bare names are still refused with no session id,
// and the projects/<file> form never re-routes ----------------------------
// (Existing audit20 L37 behaviour: the live Swapnopur drop was the
// parse dropping bare scaffold names; the fix session-targets them ONLY
// when a session id exists. Without the refusal half, the e2e flow
// above could write package.json at the repo root or in the global
// projects/ dir instead of the session dir.)
check('Gap-C (d): bare scaffold names are refused with no session id', () => {
  const noSession = splitPlanIntoParts(LIVE_PARTS, 4);
  assert.ok(noSession, 'plan must still split without a session');
  assert.strictEqual(noSession.length, 2, `no union part expected, got ${JSON.stringify(noSession.map((p) => p.title))}`);
  assert.deepStrictEqual(
    noSession[0].files,
    ['index.html', 'src/index.css', 'src/main.tsx', 'src/types/index.ts', 'src/data/mockData.ts'],
    'no-session scaffold part must keep only the 5 bare site-asset names',
  );
  assert.ok(
    !noSession.flatMap((p) => p.files).some((f) => f.includes('package.json') || f.includes('vite.config') || f.includes('tsconfig')),
    'no scaffold config name may survive without a session',
  );
});
check('Gap-C (d): projects/<file> form is refused even with a session', () => {
  const globalForm = LIVE_PARTS.replace(
    'package.json, vite.config.ts, tsconfig.json',
    'projects/package.json, projects/vite.config.ts, projects/tsconfig.json',
  );
  const partsG = splitPlanIntoParts(globalForm, 4, SESSION_ID);
  assert.ok(partsG);
  const allG = partsG.flatMap((p) => p.files);
  assert.ok(
    !allG.some((f) => f.includes('package.json') || f.includes('vite.config') || f.includes('tsconfig')),
    `global projects/<file> names must be dropped, got ${JSON.stringify(allG)}`,
  );
});
check('Gap-C (d): parseCoderOutput refuses a bare package.json block when no part owns it', () => {
  const out = parseCoderOutput(
    `--- FILE: package.json ---\n${PKG_BODY}\n--- END FILE ---`,
    ['src/App.tsx'],
  );
  assert.strictEqual(out.size, 0, 'a bare package.json block with no matching allowed file must parse to nothing');
});

// --- (c) end-to-end: stubbed coder run writes package.json to disk ---------
const strictFor = (files: string[], bodies: Record<string, string>): string => files.map((f) => {
  const body = bodies[f] ?? `// ${f}`;
  return `--- FILE: ${f} ---\n${body}\n--- END FILE ---`;
}).join('\n');

{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bvf-gap-c-downstream-'));
  process.chdir(tmpDir);
  // Capture console output around the run: BVF §5 step 5 pins the
  // per-coder-spawn [memory] lines, which previously had no test.
  const logLines: string[] = [];
  const origLog = console.log;
  const origInfo = console.info;
  console.log = (...args: unknown[]): void => { logLines.push(args.map(String).join(' ')); };
  console.info = (...args: unknown[]): void => { logLines.push(args.map(String).join(' ')); };
  let result: Awaited<ReturnType<typeof runParallelCoders>>;
  let calls: Array<{ user: string }> = [];
  try {
    const callCounts = [0, 0];
    const coderFn = (o: { system: string; user: string; chain: string[]; pinKeyId?: string; maxTokens: number; timeoutMs: number }): Promise<{ text: string; model: string }> => {
      const partMatch = /YOUR PART \((\d+) of/.exec(o.user);
      const partIndex = partMatch ? Number.parseInt(partMatch[1], 10) - 1 : 0;
      callCounts[partIndex]++;
      calls.push({ user: o.user });
      const partFiles = parts[partIndex].files;
      const bodies: Record<string, string> = { [PKG_TARGET]: PKG_BODY };
      return Promise.resolve({ text: strictFor(partFiles, bodies), model: 'test-model' });
    };
    result = await runParallelCoders({
      task: 'Build Swapnopur Supershop',
      architecture: 'Swapnopur Supershop e-commerce, React + TypeScript + Tailwind',
      parts,
      keys: [fakeKey('test-key-1', 'gemini'), fakeKey('test-key-2', 'groq'), fakeKey('test-key-3', 'openrouter'), fakeKey('test-key-4', 'gemini')],
      spareKeys: [fakeKey('spare-key-1', 'groq'), fakeKey('spare-key-2', 'openrouter')],
      sessionId: SESSION_ID,
      execCtx: { sessionId: SESSION_ID },
      coderFn,
    });
  } finally {
    console.log = origLog;
    console.info = origInfo;
  }
  checks++;
  console.log('ok - Gap-C (c): stubbed parallel run over the live Swapnopur parts');

  check('Gap-C (a/run): the scaffold coder prompt in the live run names the session target', () => {
    assert.strictEqual(calls.length, 2, `exactly 2 coder calls expected, got ${String(calls.length)}`);
    const scaffoldCall = calls.find((c) => c.user.includes('package.json'));
    assert.ok(scaffoldCall?.user.includes(`- ${PKG_TARGET}`), 'scaffold prompt must name projects/session_de30/package.json');
    assert.ok(!scaffoldCall?.user.split('\n').some((l) => l.trim() === '- package.json'), 'scaffold prompt must not name bare package.json');
  });
  check('Gap-C (c): mergePart writes projects/<session>/package.json to disk with the emitted content', () => {
    assert.ok(result.writtenFiles.includes(PKG_TARGET), `writtenFiles must include ${PKG_TARGET}, got ${JSON.stringify(result.writtenFiles)}`);
    assert.strictEqual(fs.readFileSync(PKG_TARGET, 'utf-8'), PKG_BODY, 'on-disk package.json must equal the emitted content byte for byte');
    for (const f of SCAFFOLD_DISK_FILES) {
      assert.ok(fs.existsSync(f), `${f} must exist on disk`);
      assert.ok(result.writtenFiles.includes(f), `writtenFiles must include ${f}`);
    }
    assert.ok(!fs.existsSync('projects/package.json'), 'no package.json may land in the global projects/ dir');
    assert.ok(!fs.existsSync('package.json'), 'no package.json may land at the repo root');
    assert.strictEqual(result.parts[0].status, 'done', `scaffold part must complete, got ${String(result.parts[0].status)}: ${String(result.parts[0].failureReason ?? '')}`);
  });
  check('Gap-C (§5 step 5): per-parallel-coder-spawn [memory] lines are emitted', () => {
    const spawnLines = logLines.filter((l) => l.includes('[memory] parallel-build'));
    assert.ok(
      // S02 wave spawn line: "spawning N coders in memory-capped
      // waves, <titles> heapLimit=<n>MB heapUsed=<n>% rss=…".
      spawnLines.some((l) => /\[memory\] parallel-build session=session_de30 spawning 2 coders in memory-capped waves, Scaffold & Core Types \| Shop Components heapLimit=\d+MB heapUsed=\d+%/.test(l)),
      `pre-spawn summary line missing, got: ${JSON.stringify(spawnLines)}`,
    );
    assert.ok(
      spawnLines.some((l) => /\[memory\] parallel-build session=session_de30 coder 1\/2 spawn part=/.test(l)),
      `coder 1 spawn line missing, got: ${JSON.stringify(spawnLines)}`,
    );
    assert.ok(
      spawnLines.some((l) => /\[memory\] parallel-build session=session_de30 coder 2\/2 spawn part=/.test(l)),
      `coder 2 spawn line missing, got: ${JSON.stringify(spawnLines)}`,
    );
    for (const l of spawnLines) {
      assert.match(l, /rss=\d+ MB heapUsed=\d+ MB heapTotal=\d+ MB external=\d+ MB/, `spawn line must carry RSS/heap, got: ${l}`);
    }
  });
}

console.log(`\n${String(checks)} checks passed — test-bvf-gap-c-downstream`);
