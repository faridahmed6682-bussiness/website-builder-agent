// Slice 8c (PLAN-AS-A-FILE ARCHITECT/EDITOR SPLIT) proof — stubs ONLY,
// no real API keys, no network.
// Run: npx tsx scripts/cp-plan-file-proof.mts
// Proves:
//  1. buildPlanFiles renders PLAN.md (raw plan verbatim + task) and
//     tasks.md (per-part checklists of the files each part must write).
//  2. sanityCheckPlan passes a good plan and flags a plan with no files,
//     an absolute path, a traversal, or a protected repo file — while a
//     bare prose filename is NOT flagged (ambiguous, not unsafe).
//  3. planSliceForPart gives a coder its shared architecture —
//     byte-identical across parts (R1 M7: the per-part title lives in
//     coderUserPrompt's YOUR PART tail, never in the slice) — never
//     another part's files, never the full plan.
//  4. persistPlanFiles writes PLAN.md + tasks.md under
//     projects/<session>/ (and returns null with no session id).
//  5. End-to-end handoff: tryRunParallelBuild hands each stub coder only
//     its slice — the prompt for part 1 contains its own files but none
//     of part 2's, and never the FILE OPERATIONS list — and the files
//     still merge. A one-file / "PARTS: none" plan stays serial (null).
import assert from 'node:assert';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ToolExecutionContext } from '../server/agent/geminiService.ts';
import type { CoderFn } from '../server/agent/parallelBuild.ts';

// --- Fake keys (obviously not real) ---------------------------------------
process.env.GEMINI_API_KEYS = 'AIzaFAKEGEMINIONE,AIzaFAKEGEMINITWO,AIzaFAKEGEMINITHREE';
process.env.GROQ_API_KEYS = 'gsk_FAKEGROQONE,gsk_FAKEGROQTWO';
process.env.OPENROUTER_API_KEYS = 'sk-or-v1-FAKEORONE,sk-or-v1-FAKEORTWO';
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;
delete process.env.PARALLEL_CODERS_MAX; // default cap (4)

const tmp = await mkdtemp(path.join(tmpdir(), 'cp-plan-proof-'));
process.chdir(tmp);

const { buildPlanFiles, sanityCheckPlan, planSliceForPart, persistPlanFiles, extractPlanFiles } =
  await import('../server/agent/planFile.ts');
const { tryRunParallelBuild, clearParallelBuildForSession } =
  await import('../server/agent/parallelBuild.ts');

const PLAN_2_PARTS = [
  'ARCHITECTURE: A two-page tea shop. Shared design: warm palette, system font, single-page feel per page.',
  'FILE OPERATIONS: create projects/index.html, projects/styles.css, projects/app.js.',
  'PARTS:',
  '1. Page shell — files: projects/index.html, projects/styles.css',
  '2. Interactivity — files: projects/app.js',
].join('\n');

// --- 1. PLAN.md + tasks.md --------------------------------------------------
const built = buildPlanFiles('Build a tea-shop site', PLAN_2_PARTS);
assert.ok(built.planMd.startsWith('# Plan\n\nTask: Build a tea-shop site'), 'PLAN.md header + task');
assert.ok(built.planMd.includes(PLAN_2_PARTS), 'PLAN.md keeps the plan text verbatim');
assert.ok(built.tasksMd.includes('## Page shell\n- [ ] projects/index.html\n- [ ] projects/styles.css'), 'tasks.md checklists part 1');
assert.ok(built.tasksMd.includes('## Interactivity\n- [ ] projects/app.js'), 'tasks.md checklists part 2');
assert.deepEqual(built.files, ['projects/index.html', 'projects/styles.css', 'projects/app.js'], 'extracted files in plan order');
assert.equal(built.sanity.ok, true, 'good plan passes sanity');

// --- 2. Sanity check ---------------------------------------------------------
assert.equal(sanityCheckPlan(PLAN_2_PARTS).ok, true, 'good plan is sane');
const noFiles = sanityCheckPlan('ARCHITECTURE: nice idea.\nFILE OPERATIONS: think about it.\nPARTS: none');
assert.equal(noFiles.ok, false, 'plan naming no files fails sanity');
assert.ok(noFiles.issues.some((i) => i.includes('no files')), 'names the missing-files issue');
const badPaths = sanityCheckPlan([
  'ARCHITECTURE: shop.',
  'FILE OPERATIONS: create projects/index.html, /etc/passwd, ../escape.html, server.ts.',
  'PARTS:',
  '1. Page — files: projects/index.html',
].join('\n'));
assert.equal(badPaths.ok, false, 'unsafe paths fail sanity');
assert.ok(badPaths.issues.some((i) => i.includes('/etc/passwd')), 'absolute path flagged');
assert.ok(badPaths.issues.some((i) => i.includes('../escape.html')), 'traversal flagged');
assert.ok(badPaths.issues.some((i) => i.includes('server.ts')), 'protected file flagged');
const proseName = sanityCheckPlan([
  'ARCHITECTURE: shop with app.js behaviour.',
  'FILE OPERATIONS: create projects/index.html, projects/app.js.',
  'PARTS:',
  '1. Page — files: projects/index.html, projects/app.js',
].join('\n'));
assert.equal(proseName.ok, true, 'bare prose filename is not flagged');

// --- 3. Per-part slice --------------------------------------------------------
// R1 M7: the slice is the SHARED architecture only — byte-identical across
// parts. The per-part title lives in coderUserPrompt's YOUR PART tail, never
// in this slice (the old code appended it here and duplicated it).
// L11: comparing planSliceForPart(PLAN) with itself was tautological —
// the function takes no part argument, so the same call can never
// differ. Compare instead against a plan with the SAME architecture but
// DIFFERENT parts/files: if the slice leaked any per-part content, the
// two slices would differ.
const PLAN_SAME_ARCH_OTHER_PARTS = [
  'ARCHITECTURE: A two-page tea shop. Shared design: warm palette, system font, single-page feel per page.',
  'FILE OPERATIONS: create projects/menu.html, projects/cart.js.',
  'PARTS:',
  '1. Menu — files: projects/menu.html',
  '2. Cart — files: projects/cart.js',
].join('\n');
const slice1 = planSliceForPart(PLAN_2_PARTS);
const sliceOther = planSliceForPart(PLAN_SAME_ARCH_OTHER_PARTS);
assert.ok(slice1.architecture.includes('warm palette'), 'slice keeps the shared design');
assert.deepStrictEqual(slice1, sliceOther, 'slices are identical for plans sharing the architecture but differing in parts/files');
assert.deepStrictEqual(planSliceForPart(PLAN_2_PARTS), slice1, 'slice is deterministic for the same plan');
assert.ok(!slice1.architecture.includes('YOUR PART'), 'slice never carries a part title');
assert.ok(!slice1.architecture.includes('projects/app.js'), 'slice never carries another part\'s files');
assert.ok(!slice1.architecture.includes('FILE OPERATIONS'), 'slice never carries the full file list');

// --- 4. Persist into the session dir ------------------------------------------
const persisted = await persistPlanFiles('cp-plan-session', 'Build a tea-shop site', PLAN_2_PARTS);
assert.ok(persisted, 'persist returns a record');
assert.equal(await readFile(path.join(tmp, 'projects', 'cp-plan-session', 'PLAN.md'), 'utf-8'), built.planMd, 'PLAN.md on disk matches the render');
assert.ok((await readFile(path.join(tmp, 'projects', 'cp-plan-session', 'tasks.md'), 'utf-8')).includes('- [ ] projects/app.js'), 'tasks.md on disk');
assert.equal(await persistPlanFiles(undefined, 't', PLAN_2_PARTS), null, 'no session -> nothing persisted');
assert.equal(await persistPlanFiles('cp-plan-session', 't', '   '), null, 'empty plan -> nothing persisted');
assert.deepEqual(extractPlanFiles('no files here'), [], 'extract on plan text without files');

// --- 5. End-to-end slice handoff through tryRunParallelBuild ------------------
const { registerPairing } = await import('../server/agent/pairingRegistry.ts');
registerPairing('cp-plan-proof-owner');
const execCtx: ToolExecutionContext = { sessionId: 'cp-plan-proof', pairingId: 'cp-plan-proof-owner', onAgentStep: () => {} };
const seenPrompts: string[] = [];
const stubCoder: CoderFn = (o) => {
  seenPrompts.push(o.user);
  const files = [...o.user.matchAll(/^- (projects\/\S+)$/gm)].map((m) => m[1]);
  const text = files.map((f: string) =>
    `--- FILE: ${f} ---\n/* MARKER-${f} */\n--- END FILE ---`).join('\n');
  return Promise.resolve({ text, model: 'stub-model' });
};
const pb = await tryRunParallelBuild({
  planText: PLAN_2_PARTS,
  task: 'Build a tea-shop site',
  sessionId: 'cp-plan-proof',
  execCtx,
  coderFn: stubCoder,
});
assert.ok(pb && pb.ran, 'parallel build ran for a 2-part plan');
assert.equal(seenPrompts.length, 2, 'exactly 2 coder prompts (one per part)');
// Coder launch order is not guaranteed: pick prompts by part title.
const p1 = seenPrompts.find((u) => u.includes('Page shell')) ?? '';
const p2 = seenPrompts.find((u) => u.includes('Interactivity')) ?? '';
assert.ok(p1.includes('index.html') && p1.includes('styles.css'), 'part 1 prompt has its own files');
assert.ok(!p1.includes('app.js'), 'part 1 prompt has none of part 2\'s files');
assert.ok(p2.includes('app.js'), 'part 2 prompt has its own file');
assert.ok(!p2.includes('index.html'), 'part 2 prompt has none of part 1\'s files');
assert.ok(!p1.includes('FILE OPERATIONS') && !p2.includes('FILE OPERATIONS'), 'no coder gets the full file list');
assert.deepEqual([...pb.writtenFiles].sort(), ['projects/cp-plan-proof/app.js', 'projects/cp-plan-proof/index.html', 'projects/cp-plan-proof/styles.css'], 'all files still merge (into the session dir — sessionFileTarget re-roots bare projects/<file> paths, so bare paths here would be a leak)');
clearParallelBuildForSession('cp-plan-proof');

// Trivial / one-file builds stay serial: no extra turn, no fan-out.
const serial = await tryRunParallelBuild({
  planText: 'ARCHITECTURE: one page.\nFILE OPERATIONS: create projects/index.html.\nPARTS: none',
  task: 'Build one page',
  sessionId: 'cp-plan-proof',
  execCtx,
  coderFn: stubCoder,
});
assert.equal(serial, null, 'PARTS: none stays serial');

console.log('cp-plan-file-proof: all checks passed (5 groups, stubs only — no live API call; the live end-to-end build check still needs a real model turn).');
