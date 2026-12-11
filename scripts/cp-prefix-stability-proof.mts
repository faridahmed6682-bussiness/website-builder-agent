// Slice 8a (THIN HARNESS + CACHE-STABLE PROMPT ORDERING) proof — stubs
// ONLY, no real API keys, no network.
// Run: npx tsx scripts/cp-prefix-stability-proof.mts
// Proves:
//  1. Role-minimal tool sets: coder gets read/edit/bash-type tools only
//     (no search/browser/mail/image/deploy tools); reviewer is read-only;
//     tester is bash+read only. filterToolsForRole preserves order.
//  2. The main loop's tool set is STABLE across turns: filterCoreTools
//     returns the same names in the same order on repeated calls — the
//     prefix is never reordered between turns (a per-round subset would
//     invalidate the implicit cache, so the loop keeps one stable set).
//  3. assembleCacheStablePrompt orders [system][tools][plan][volatile]
//     and the stable-prefix fingerprint is identical across two turns
//     that differ only in the volatile tail — and changes when the system
//     prompt or the tool order changes.
//  4. buildBasePrompt puts the volatile date line LAST (after the stable
//     identity/rules/facts/memory blocks), never at the top.
//  5. The planner system prompt is prose-only: it names no tool.
//  6. Parallel coders of one build share a byte-identical prompt prefix
//     (task + architecture); only the per-part tail differs.
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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
// data/ and projects/ are deliberately NOT linked in — they are the
// state being isolated from.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ISOLATED_CWD = await fs.mkdtemp(path.join(os.tmpdir(), 'cp-prefix-stability-proof-'));
process.chdir(ISOLATED_CWD);
assert.ok(ISOLATED_CWD.startsWith(os.tmpdir()), `isolated cwd must be under tmpdir, got ${ISOLATED_CWD}`);
assert.notEqual(process.cwd(), REPO_ROOT, 'proof must not run from the repo root (data/ contamination)');


const {
  CODER_TOOL_NAMES,
  REVIEWER_TOOL_NAMES,
  TESTER_TOOL_NAMES,
  filterToolsForRole,
  assembleCacheStablePrompt,
  promptPrefixFingerprint,
} = await import('../server/agent/roleTools.ts');
const { buildBasePrompt, defaultSnapshot } = await import('../server/agent/persona.ts');
const { OMO_PLANNER_SYSTEM, serverTools, filterCoreTools } = await import('../server/agent/geminiService.ts');
const { coderPromptSharedPrefix, coderUserPrompt } = await import('../server/agent/parallelBuild.ts');

// --- 1. Role-minimal sets ---------------------------------------------------
for (const t of ['view_file', 'write_to_file', 'replace_file_content', 'run_command', 'compile_applet', 'lint_applet', 'grep_search', 'list_dir']) {
  assert.ok(CODER_TOOL_NAMES.has(t), `coder has ${t}`);
}
for (const t of ['search_web', 'webFetch', 'browser_goto', 'browser_click', 'gmail_send', 'generate_image', 'deploy_site', 'github_push', 'desh_api']) {
  assert.ok(!CODER_TOOL_NAMES.has(t), `coder must NOT have ${t}`);
}
for (const t of ['write_to_file', 'run_command', 'delete_file', 'generate_image', 'search_web']) {
  assert.ok(!REVIEWER_TOOL_NAMES.has(t), `reviewer must NOT have ${t}`);
}
assert.ok(REVIEWER_TOOL_NAMES.has('view_file') && REVIEWER_TOOL_NAMES.has('git_diff'), 'reviewer reads');
for (const t of ['run_command', 'compile_applet', 'lint_applet', 'verify_live_preview', 'view_file']) {
  assert.ok(TESTER_TOOL_NAMES.has(t), `tester has ${t}`);
}
for (const t of ['write_to_file', 'replace_file_content', 'gmail_send', 'generate_image']) {
  assert.ok(!TESTER_TOOL_NAMES.has(t), `tester must NOT have ${t}`);
}

// filterToolsForRole: order-preserving, role-minimal.
const decls = [
  { name: 'search_web' }, { name: 'write_to_file' }, { name: 'view_file' },
  { name: 'browser_goto' }, { name: 'run_command' }, { name: 'gmail_send' },
  { name: 'lint_applet' },
];
assert.deepEqual(
  filterToolsForRole(decls, 'coder').map((d) => d.name),
  ['write_to_file', 'view_file', 'run_command', 'lint_applet'],
  'coder filter keeps only its tools, in input order',
);
assert.deepEqual(
  filterToolsForRole(decls, 'reviewer').map((d) => d.name),
  ['view_file'],
  'reviewer filter is read-only',
);
assert.deepEqual(
  filterToolsForRole(decls, 'tester').map((d) => d.name),
  ['view_file', 'run_command', 'lint_applet'],
  'tester filter is bash+read',
);

// --- 2. Main-loop tool set is stable across turns ---------------------------
const first = filterCoreTools(serverTools, null).map((t) => t.name);
const second = filterCoreTools(serverTools, null).map((t) => t.name);
assert.deepEqual(second, first, 'filterCoreTools returns identical order on repeated calls');
assert.ok(first.length >= 90, `core tool set is the full stable set (${String(first.length)} tools), not a per-round subset`);
assert.ok(new Set(first).size === first.length, 'no duplicate tool names in the stable set');

// --- 3. Cache-stable assembly + fingerprint ---------------------------------
const turnA = { systemPrompt: 'SYS-STABLE', toolSchemas: 'TOOLS-STABLE', planOrRepoMap: 'PLAN-STABLE', volatile: 'turn A content, 2026-12-03 00:00, session-aaa' };
const turnB = { ...turnA, volatile: 'turn B content, 2026-12-03 00:01, session-bbb' };
const { stablePrefix, full } = assembleCacheStablePrompt(turnA);
assert.ok(!stablePrefix.includes('session-aaa') && !stablePrefix.includes('2026-12-03'), 'volatile data never leaks into the stable prefix');
assert.ok(full.endsWith(turnA.volatile), 'volatile data is last in the full prompt');
assert.ok(full.indexOf('SYS-STABLE') < full.indexOf('TOOLS-STABLE'), 'system before tools');
assert.ok(full.indexOf('TOOLS-STABLE') < full.indexOf('PLAN-STABLE'), 'tools before plan');
assert.ok(full.indexOf('PLAN-STABLE') < full.indexOf(turnA.volatile), 'plan before volatile');
assert.equal(promptPrefixFingerprint(turnA), promptPrefixFingerprint(turnB), 'fingerprint identical across turns differing only in the volatile tail');
assert.notEqual(
  promptPrefixFingerprint(turnA),
  promptPrefixFingerprint({ ...turnA, systemPrompt: 'SYS-CHANGED' }),
  'fingerprint changes when the system prompt changes',
);
assert.notEqual(
  promptPrefixFingerprint(turnA),
  promptPrefixFingerprint({ ...turnA, toolSchemas: 'TOOLS-REORDERED' }),
  'fingerprint changes when the tool schemas change (a reorder invalidates the cache)',
);

// --- 4. Date line is last in the base prompt --------------------------------
const base = buildBasePrompt(defaultSnapshot(), new Date('2026-12-03T00:30:00+06:00'));
assert.ok(base.trimEnd().endsWith('(Asia/Dhaka).'), 'base prompt ends with the date line');
assert.ok(base.lastIndexOf('Today is') > base.lastIndexOf('Saved facts'), 'date comes after the stable facts block');
assert.ok(base.indexOf('Today is') > 0 && base.indexOf('You are') === 0, 'identity stays first, date stays last');

// --- 5. Planner prompt is prose-only ----------------------------------------
for (const toolName of ['write_to_file', 'view_file', 'read_skill', 'omo_coordinate', 'verify_live_preview', 'compile_applet', 'lint_applet', 'replace_file_content', 'debug_error_analysis', 'list_dir', 'search_web']) {
  assert.ok(!OMO_PLANNER_SYSTEM.includes(toolName), `planner prompt must not name ${toolName}`);
}
assert.match(OMO_PLANNER_SYSTEM, /architectural specification/, 'planner still asks for the architecture');
assert.match(OMO_PLANNER_SYSTEM, /file operations/, 'planner still asks for file operations');
assert.match(OMO_PLANNER_SYSTEM, /parallel-work split/, 'planner still asks for the split');

// --- 6. Parallel coders share one byte-identical prefix ---------------------
const task = 'Build a tea-shop landing page';
const arch = 'Single-page site: index.html + styles.css + app.js, warm palette.';
const prefix = coderPromptSharedPrefix(task, arch);
const part1 = { title: 'Page shell', files: ['projects/s1/index.html', 'projects/s1/styles.css'] };
const part2 = { title: 'Interactivity', files: ['projects/s1/app.js'] };
const prompt1 = coderUserPrompt(task, arch, 0, 2, part1);
const prompt2 = coderUserPrompt(task, arch, 1, 2, part2);
assert.ok(prompt1.startsWith(prefix) && prompt2.startsWith(prefix), 'both coder prompts start with the shared prefix');
assert.equal(coderPromptSharedPrefix(task, arch), prefix, 'shared prefix is deterministic');
assert.notEqual(prompt1, prompt2, 'prompts still differ in the per-part tail');
assert.equal(
  promptPrefixFingerprint({ systemPrompt: 'CODER-SYS', toolSchemas: '', planOrRepoMap: prefix, volatile: 'PART 1' }),
  promptPrefixFingerprint({ systemPrompt: 'CODER-SYS', toolSchemas: '', planOrRepoMap: prefix, volatile: 'PART 2' }),
  'coder prefix fingerprint identical across parts of one build',
);

console.log('cp-prefix-stability-proof: all checks passed (6 groups, stubs only — no live API call; live implicit-cache hit rate still needs a real build to observe via usageMetadata.cachedContentTokenCount).');
