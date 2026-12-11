// Round 1 coders-slice fixes proof (test-r1-coders-fixes.ts).
// Covers the findings fixed on branch fix/r1-coders (base 1f0f604):
// C1 tool-failure escalation to OpenRouter :free (never Hydrogen),
// H1 verify-gated escalation retargeted to OpenRouter :free,
// H2 skipped visual QA fails verify, H3 serial-path bare writes re-root
// into the session, H4 precise-edit tools re-registered (102 core tools)
// + OCR delegation removed,
// L2 unknown tool is an error, L3 thinned planner prompt, L4 planner
// token cap, L5 foreign session-path left as-is (guard refuses), L7 byte-accurate htmlBytes,
// L8 re-dealt part titles, L9 url()/srcset asset discovery, L10 a11y
// class-blindness documented, L11 verify note names the vision bucket,
// L12 build_page writes into the session, L13 protected plan files,
// M1 dedupe + loop tracker, M2 plan-as-a-file persistence, M3 retryable
// Aider errors, M4 empty-shell detection, M6 cheap reviewer model,
// M7 byte-identical plan slices.
//
// Run: npx tsx server/agent/__tests__/test-r1-coders-fixes.ts (exit 0 = pass)
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.GEMINI_API_KEYS = '';
process.env.GROQ_API_KEYS = '';
process.env.OPENROUTER_API_KEYS = '';
process.env.GITHUB_TOKEN = '';
process.env.RENDER_API_KEY = '';
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = '';
process.env.AGENT_FIRESTORE_UID = '';

const {
  EscalateToOpenRouterError, isEscalateToOpenRouterError, reviewerCheapModel, verifyBuiltSite,
} = await import('../apiOrchestrator.ts');
const {
  MAX_VERIFY_CHEAP_RETRIES, escalationDecision, verifyRepairPrompt, escalationLogLine,
} = await import('../verifyEscalation.ts');
const {
  LOOP_DETECTION_REPEATS, toolCallFingerprint, batchFingerprint, nativeToolCallIdentity,
  dedupeToolCalls, createLoopTracker, loopDetectedNote,
} = await import('../agentLoop.ts');
const {
  normalizePlanFile, buildPlanFiles, planSliceForPart, persistPlanFiles,
  parsePlanParts, extractPlanFiles,
} = await import('../planFile.ts');
const {
  splitPlanIntoParts, sessionFileTarget, runParallelCoders,
  coderPromptSharedPrefix, coderUserPrompt,
} = await import('../parallelBuild.ts');
const { filterToolsForRole, assembleCacheStablePrompt, promptPrefixFingerprint } = await import('../roleTools.ts');
const { serverTools, CORE_TOOL_NAMES, executeServerTool, checkPreviewPage, checkA11yOfHtml, OMO_PLANNER_SYSTEM } = await import('../geminiService.ts');
const { getNexusSystemInstruction } = await import('../websiteDeployer.ts');
const { getSkillByName } = await import('../skillsRegistry.ts');
const { buildTokenBreakdown } = await import('../buildTokenBreakdown.ts');
const { newTurnUsage, usageTotals } = await import('../usage.ts');
const { CHEAP_SEED } = await import('../llmClient.ts');
const { setCatalogIdsForTests } = await import('../modelChain.ts');
const { executeNexusTool } = await import('../nexusTools.ts');

const failures: string[] = [];
let checks = 0;
async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks++;
  try {
    await fn();
    console.log(`  ok: ${name}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL: ${name}: ${msg}`);
  }
}
function errText(r: unknown): string {
  return !!r && typeof r === 'object' && typeof (r as Record<string, unknown>).error === 'string'
    ? (r as Record<string, unknown>).error as string
    : '';
}
function tmpCwd(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  process.chdir(dir);
  return dir;
}

// --- C1: the escalation error (the loops are covered by ---------------------
// test-escalation-openrouter.ts + test-a20-routing-search.ts; here the
// unit contract: the error names the OpenRouter :free target, never
// Hydrogen, and the predicate recognises only it.
{
  const err = new EscalateToOpenRouterError('google/gemma-4-31b-it:free');
  assert.ok(err instanceof Error, 'escalation error is an Error');
  assert.strictEqual(err.model, 'google/gemma-4-31b-it:free');
  assert.ok(!/hydrogen/i.test(err.message), `escalation message must never name Hydrogen, got: ${err.message}`);
  assert.ok(isEscalateToOpenRouterError(err), 'predicate recognises the error');
  assert.ok(!isEscalateToOpenRouterError(new Error('other')), 'predicate rejects a plain Error');
  assert.ok(!isEscalateToOpenRouterError(null), 'predicate rejects null');
}

// --- C1/M6: the reviewer stays cheap ---------------------------------------
// reviewerCheapModel returns the cheap chain's first gemini- model when
// one is live; on a cold boot (no verified cheap model) it returns the
// loop model unchanged — never a guessed id.
await check('M6: reviewerCheapModel returns the cheap-chain gemini head, loop model on cold boot', () => {
  try {
    setCatalogIdsForTests([...CHEAP_SEED]);
    assert.strictEqual(reviewerCheapModel('google/gemma-4-31b-it:free'), 'gemini-3.5-flash-lite');
    assert.strictEqual(reviewerCheapModel('gemini-4-hydrogen'), 'gemini-3.5-flash-lite');
  } finally {
    setCatalogIdsForTests(null);
  }
  assert.strictEqual(reviewerCheapModel('auto:fast'), 'auto:fast', 'cold boot: no gemini- live, loop model kept');
});

// --- H1: the verify-escalation decision table -------------------------------
await check('H1: escalationDecision — cheap retry, then OpenRouter :free (2nd + 3rd), then give up at 4', () => {
  assert.strictEqual(MAX_VERIFY_CHEAP_RETRIES, 2);
  assert.deepEqual(
    escalationDecision(1),
    { step: 'cheap-retry', coderChain: 'cheap', reason: 'first verify failure — cheap retry with the failing-test output only' },
  );
  assert.deepEqual(
    escalationDecision(2),
    { step: 'escalate-openrouter', coderChain: 'openrouter', reason: 'verify failed twice — coder escalates to the OpenRouter :free model' },
  );
  // VER-M1: the 3rd failure stays escalated — the 3rd repair round
  // dispatches, so "max 3 rounds" is real on the pure verify path.
  assert.deepEqual(
    escalationDecision(3),
    { step: 'escalate-openrouter', coderChain: 'openrouter', reason: 'verify failed 3 times — coder escalates to the OpenRouter :free model' },
  );
  const giveUp = escalationDecision(4);
  assert.strictEqual(giveUp.step, 'give-up');
  assert.strictEqual(giveUp.coderChain, 'openrouter');
  assert.match(giveUp.reason, /report honestly/);
  const brief = 'broken asset: /projects/x/app.js (HTTP 404)';
  assert.ok(!verifyRepairPrompt(brief, 1, 2, false).includes('ESCALATED'), 'cheap repair prompt is not marked escalated');
  assert.ok(verifyRepairPrompt(brief, 2, 2, true).includes('repair round 2/2 — ESCALATED REPAIR'), 'escalated prompt carries the marker');
  assert.ok(verifyRepairPrompt(brief, 3, 3, true, 3).includes('(verify failed 3 times)'), '3rd-failure escalated marker names the count');
  const line = escalationLogLine('session-h1', 2, escalationDecision(2));
  assert.ok(line.includes('step=escalate-openrouter coderChain=openrouter'), `log line names the retargeted step, got: ${line}`);
  assert.ok(!/hydrogen/i.test(line), 'log line never names Hydrogen');
});

// --- M1: dedupe + loop tracker ---------------------------------------------
await check('M1: dedupeToolCalls drops the duplicate and keeps the first', () => {
  const a = { name: 'view_file', args: { AbsolutePath: '/x/index.html' } };
  const b = { name: 'write_to_file', args: { TargetFile: 'index.html' } };
  const a2 = { name: 'view_file', args: { AbsolutePath: '/x/index.html' } };
  const { unique, duplicates } = dedupeToolCalls([a, b, a2], toolCallFingerprint);
  assert.strictEqual(unique.length, 2);
  assert.strictEqual(duplicates.length, 1);
  assert.strictEqual(duplicates[0].call, a2);
  assert.strictEqual(duplicates[0].first, a);
});
await check('M1: batchFingerprint is order-sensitive; tracker fires at its threshold and resets', () => {
  const batch = [{ name: 'view_file', args: { AbsolutePath: '/x' } }];
  const other = [{ name: 'write_to_file', args: { TargetFile: 'y' } }];
  assert.strictEqual(batchFingerprint(batch), batchFingerprint([{ name: 'view_file', args: { AbsolutePath: '/x' } }]));
  assert.notStrictEqual(batchFingerprint(batch), batchFingerprint([...batch, ...other]));
  const tracker = createLoopTracker();
  assert.strictEqual(tracker.noteBatch(batchFingerprint(batch)), false);
  assert.strictEqual(tracker.noteBatch(batchFingerprint(batch)), false);
  assert.strictEqual(tracker.noteBatch(batchFingerprint(batch)), true, 'default threshold is 3 identical batches');
  assert.deepStrictEqual(tracker.lastBatchToolNames(), ['view_file']);
  assert.strictEqual(tracker.noteBatch(batchFingerprint(other)), false, 'a different batch resets the streak');
  const t5 = createLoopTracker(LOOP_DETECTION_REPEATS + 2);
  for (let i = 0; i < 4; i++) assert.strictEqual(t5.noteBatch(batchFingerprint(batch)), false, `threshold-5 tracker must not fire at ${String(i + 1)}`);
  assert.strictEqual(t5.noteBatch(batchFingerprint(batch)), true, 'threshold-5 tracker fires on the 5th identical batch');
  assert.ok(loopDetectedNote(['view_file']).includes('3 rounds in a row'), 'default note says 3 rounds');
  assert.ok(loopDetectedNote(['view_file'], 5).includes('5 rounds in a row'), 'note takes the real repeat count');
  const native = nativeToolCallIdentity({ function: { name: 'view_file', arguments: '{"AbsolutePath":"/x"}' } });
  assert.ok(toolCallFingerprint(native).includes('view_file'), 'native call identity fingerprints by name');
});

// --- L3: the planner prompt is thinned, prose-only --------------------------
await check('L3: OMO_PLANNER_SYSTEM names no tool and keeps the three sections', () => {
  for (const toolName of ['write_to_file', 'view_file', 'read_skill', 'omo_coordinate', 'verify_live_preview', 'compile_applet', 'lint_applet', 'replace_file_content', 'debug_error_analysis', 'list_dir', 'search_web']) {
    assert.ok(!OMO_PLANNER_SYSTEM.includes(toolName), `planner prompt must not name ${toolName}`);
  }
  assert.match(OMO_PLANNER_SYSTEM, /architectural specification/);
  assert.match(OMO_PLANNER_SYSTEM, /file operations/);
  assert.match(OMO_PLANNER_SYSTEM, /parallel-work split/);
  assert.match(OMO_PLANNER_SYSTEM, /frontend-design/, 'front-end skill-first rule survives as plan content');
});

// --- H4: the four precise-edit tools are registered + wired (restored) -----
// R1 H4 resolution, corrected: the ab2519f refactor dropped the four tool
// declarations + executor cases while the routing-matrix test (pins 100
// core tools), the system prompt header ("102 core tools") and the
// precise-edit proof still expected them. The fix is REGISTRATION, not
// removal — the tools are declared in serverTools + CORE_TOOL_NAMES and
// executed by geminiService.executeServerTool via preciseEdit.ts. OCR
// delegation stays removed (openCodeReview.ts deleted): that half is the
// prompt/skill correction, and the skill below still says NOT AVAILABLE.
await check('H4: the four precise-edit tools are declared + registered (102 core tools)', () => {
  assert.strictEqual(CORE_TOOL_NAMES.size, 102, `CORE_TOOL_NAMES must be 102, got ${String(CORE_TOOL_NAMES.size)}`);
  for (const name of ['ast_grep_search', 'ast_grep_rewrite', 'rename_symbol', 'move_file']) {
    assert.ok(CORE_TOOL_NAMES.has(name), `CORE_TOOL_NAMES must include ${name}`);
    const decl = serverTools.find((t) => t.name === name);
    assert.ok(decl, `serverTools must declare ${name}`);
    assert.ok(decl.parameters && typeof decl.parameters === 'object', `${name} must declare parameters`);
  }
  const prompt = getNexusSystemInstruction('general');
  assert.ok(prompt.includes("102 core tools"), 'prompt header still says 102 core tools');
  for (const name of ['ast_grep_search', 'ast_grep_rewrite', 'rename_symbol', 'move_file']) {
    assert.ok(prompt.includes(name), `system prompt names the (now real) ${name}`);
  }
  // The routing matrix must no longer direct the model to the removed OCR skill.
  const matrixStart = prompt.indexOf('TOOL & SKILL ROUTING MATRIX');
  const matrixEnd = prompt.indexOf('GOLDEN EXECUTION ORDER', matrixStart);
  const matrix = matrixStart >= 0 && matrixEnd > matrixStart ? prompt.slice(matrixStart, matrixEnd) : '';
  assert.ok(matrix.length > 0, 'routing matrix section must exist');
  assert.ok(!matrix.includes('open-code-review-delegate'), 'routing matrix must not route to the removed OCR skill');
});
await check('H4: ast_grep_search executes (missing binary is an honest unavailable, not a crash)', async () => {
  const r = (await executeServerTool('ast_grep_search', { Pattern: 'oldName', SearchPath: 'projects/r1-h4-probe' }, () => {}, { sessionId: 'r1-h4' })) as Record<string, unknown>;
  // Either the binary is present (a count) or absent (available:false) —
  // both are honest outcomes; a crash or "Unknown tool" is not.
  assert.ok(typeof r.count === 'number' || r.available === false, `ast_grep_search must answer honestly, got: ${JSON.stringify(r)}`);
});
await check('H4: precise-edits skill teaches the wired tools (ast-grep first for mechanical edits)', () => {
  const skill = getSkillByName('precise-edits');
  assert.ok(skill, 'precise-edits skill still exists');
  assert.match(skill.instructions, /Use first for mechanical edits/, 'skill routes mechanical edits to ast-grep first');
  assert.match(skill.instructions, /available:false/, 'skill records the optional-binary fallback');
  assert.ok(!/NOT WIRED/.test(skill.instructions), 'old NOT WIRED claim is gone');
});
await check('H4: open-code-review-delegate skill says delegation is NOT available', () => {
  const skill = getSkillByName('open-code-review-delegate');
  assert.ok(skill, 'skill entry still exists (so a model that finds it gets the honest answer)');
  assert.match(skill.instructions, /NOT AVAILABLE/, 'skill states delegation is not available');
  assert.match(skill.instructions, /never appends OCR/, 'skill retracts the auto-append claim');
  assert.ok(!/server appends OCR's selection to the reviewer-pass brief automatically/.test(skill.instructions), 'old auto-append claim is gone');
  assert.match(skill.description, /NOT AVAILABLE/);
});

// --- L2: an unknown tool is an error -----------------------------------------
await check('L2: executeServerTool on an unknown tool returns an error, not a silent success', async () => {
  const r = await executeServerTool('definitely_not_a_tool_xyz', {}, () => {}, { sessionId: 'r1-l2' });
  assert.match(errText(r), /Unknown tool: definitely_not_a_tool_xyz/);
});

// --- L13: protected plan files ----------------------------------------------
await check('L13: normalizePlanFile refuses protected basenames, keeps bare site assets bare', () => {
  assert.strictEqual(normalizePlanFile('projects/package.json'), null);
  assert.strictEqual(normalizePlanFile('package.json'), null);
  assert.strictEqual(normalizePlanFile('package-lock.json'), null);
  assert.strictEqual(normalizePlanFile('index.html'), 'index.html');
  assert.strictEqual(normalizePlanFile('shop.js'), 'shop.js');
  assert.strictEqual(normalizePlanFile('projects/sess/index.html'), 'projects/sess/index.html');
  const parts = splitPlanIntoParts('PARTS:\n1. Pages — files: index.html, package.json\n2. Cart — files: cart.html\n', 4, 'sess-l13');
  assert.ok(parts);
  assert.ok(!parts.flatMap((p) => p.files).includes('package.json'), 'protected file never reaches a coder part');
  assert.ok(parts.flatMap((p) => p.files).includes('index.html'));
});

// --- BVF §1 step 1: bare scaffold names are session-targeted ---------------
// (Live Swapnopur PARTS entry: the planner spells the scaffold files bare
// and the old normaliser dropped all three before any coder saw them.)
const LIVE_SCAFFOLD_PLAN = [
  'ARCHITECTURE: Swapnopur Supershop e-commerce, React + TypeScript + Tailwind.',
  'FILE OPERATIONS: create the scaffold and core types, then the shop pages.',
  'PARTS:',
  '1. Scaffold & Core Types — files: package.json, vite.config.ts, tsconfig.json, index.html, src/index.css, src/main.tsx, src/types/index.ts, src/data/mockData.ts',
  '2. Shop pages — files: src/App.tsx, src/components/Header.tsx',
].join('\n');

await check('BVF-1: normalizePlanFile maps bare scaffold names to the session target when a session exists, still refuses them without one', () => {
  for (const name of ['package.json', 'tsconfig.json', 'vite.config.ts']) {
    assert.strictEqual(normalizePlanFile(name, 'sess-bvf1'), `projects/sess-bvf1/${name}`);
    assert.strictEqual(normalizePlanFile(name), null);
    assert.strictEqual(normalizePlanFile(name, ''), null);
  }
  // Not in the session-writable set: still refused with or without a session.
  assert.strictEqual(normalizePlanFile('package-lock.json', 'sess-bvf1'), null);
  assert.strictEqual(normalizePlanFile('server.ts', 'sess-bvf1'), null);
  assert.strictEqual(normalizePlanFile('projects/package.json', 'sess-bvf1'), null);
});

await check('BVF-1: live PARTS entry survives splitPlanIntoParts with all 8 files, union part empty', () => {
  const parts = splitPlanIntoParts(LIVE_SCAFFOLD_PLAN, 4, 'sess-bvf1');
  assert.ok(parts);
  assert.strictEqual(parts.length, 2, `no union part expected, got ${JSON.stringify(parts.map((p) => p.title))}`);
  const scaffold = parts[0];
  assert.strictEqual(scaffold.files.length, 8, `scaffold part must keep all 8 files, got ${JSON.stringify(scaffold.files)}`);
  for (const name of ['package.json', 'vite.config.ts', 'tsconfig.json']) {
    assert.ok(scaffold.files.includes(`projects/sess-bvf1/${name}`), `missing session-target ${name} in ${JSON.stringify(scaffold.files)}`);
  }
  for (const name of ['index.html', 'src/index.css', 'src/main.tsx', 'src/types/index.ts', 'src/data/mockData.ts']) {
    assert.ok(scaffold.files.includes(name), `missing ${name} in ${JSON.stringify(scaffold.files)}`);
  }
  // No session: the three bare scaffold names are still dropped.
  const noSession = splitPlanIntoParts(LIVE_SCAFFOLD_PLAN, 4);
  assert.ok(noSession);
  assert.strictEqual(noSession[0].files.length, 5, `no-session scaffold part must keep only 5 files, got ${JSON.stringify(noSession[0].files)}`);
  assert.ok(!noSession.flatMap((p) => p.files).some((f) => f.includes('package.json') || f.includes('vite.config') || f.includes('tsconfig')));
});

await check('BVF-1: parsePlanParts / extractPlanFiles / buildPlanFiles thread the session id', () => {
  const entries = parsePlanParts(LIVE_SCAFFOLD_PLAN, 'sess-bvf1');
  assert.strictEqual(entries.length, 2);
  assert.strictEqual(entries[0].files.length, 8);
  assert.ok(entries[0].files.includes('projects/sess-bvf1/package.json'));
  const noSessionEntries = parsePlanParts(LIVE_SCAFFOLD_PLAN);
  assert.strictEqual(noSessionEntries[0].files.length, 5);
  const extracted = extractPlanFiles(LIVE_SCAFFOLD_PLAN, 'sess-bvf1');
  assert.ok(extracted.includes('projects/sess-bvf1/package.json'), `extractPlanFiles must include the session-target package.json, got ${JSON.stringify(extracted)}`);
  assert.ok(!extractPlanFiles(LIVE_SCAFFOLD_PLAN).some((f) => f.includes('package.json')));
  const built = buildPlanFiles('Build Swapnopur Supershop', LIVE_SCAFFOLD_PLAN, 'sess-bvf1');
  assert.ok(built.tasksMd.includes('projects/sess-bvf1/package.json'), 'tasks.md must list the session-target package.json');
  assert.ok(built.tasksMd.includes('projects/sess-bvf1/vite.config.ts'), 'tasks.md must list the session-target vite.config.ts');
  assert.ok(built.sanity.ok, `sanity must not flag the session-targeted scaffold names: ${JSON.stringify(built.sanity.issues)}`);
});

await check('BVF-1 (audit probe): extractPlanFiles with a session returns bare index.html + scaffold names, and buildPlanFiles lists them under Unassigned files', () => {
  const plan = [
    'ARCHITECTURE: Swapnopur Supershop e-commerce, React + TypeScript + Tailwind.',
    'FILE OPERATIONS: create package.json, vite.config.ts, tsconfig.json, index.html, src/main.tsx, src/App.tsx.',
    'PARTS:',
    '1. App — files: src/App.tsx, src/main.tsx',
  ].join('\n');
  const extracted = extractPlanFiles(plan, 'sess-bvf1u');
  assert.deepStrictEqual(extracted, [
    'projects/sess-bvf1u/package.json',
    'projects/sess-bvf1u/vite.config.ts',
    'projects/sess-bvf1u/tsconfig.json',
    'index.html',
    'src/main.tsx',
    'src/App.tsx',
  ], `extractPlanFiles must return the bare scaffold names + index.html, got ${JSON.stringify(extracted)}`);
  // R2-P2-S17-M2: bare site-asset names (index.html) are mined with or
  // without a session, exactly like parallelBuild.minePlanFiles; bare
  // scaffold configs stay refused without a session (protected).
  assert.deepStrictEqual(extractPlanFiles(plan), ['index.html', 'src/main.tsx', 'src/App.tsx'], 'no session: bare scaffold stays unextracted, bare index.html is mined');
  const built = buildPlanFiles('Build Swapnopur Supershop', plan, 'sess-bvf1u');
  assert.ok(built.tasksMd.includes('## Unassigned files'), `tasks.md must have an Unassigned files section, got:\n${built.tasksMd}`);
  for (const f of ['projects/sess-bvf1u/package.json', 'projects/sess-bvf1u/vite.config.ts', 'projects/sess-bvf1u/tsconfig.json', 'index.html']) {
    assert.ok(built.tasksMd.includes(`- [ ] ${f}`), `tasks.md must list unassigned ${f}, got:\n${built.tasksMd}`);
  }
});

// --- BVF §1 step 2: phantom miner -------------------------------------------
await check('BVF-2: vite.config.ts in plan prose mines vite.config.ts, never a phantom config.ts', () => {
  const plan = [
    'ARCHITECTURE: React shop; the build uses vite.config.ts for the Vite setup.',
    'FILE OPERATIONS: create the Vite config (vite.config.ts) and the app entry.',
    'PARTS:',
    '1. Pages — files: index.html',
    '2. App — files: src/App.tsx',
  ].join('\n');
  const parts = splitPlanIntoParts(plan, 4, 'sess-bvf2');
  assert.ok(parts);
  const all = parts.flatMap((p) => p.files);
  assert.ok(all.some((f) => f.endsWith('vite.config.ts')), `vite.config.ts must reach a part, got ${JSON.stringify(all)}`);
  assert.ok(!all.some((f) => /(^|\/)config\.ts$/.test(f)), `phantom config.ts must never appear, got ${JSON.stringify(all)}`);
  const union = parts.find((p) => p.title.startsWith('Scaffold & remaining files:'));
  assert.ok(union, `union part must carry the mined vite.config.ts, got ${JSON.stringify(parts.map((p) => p.title))}`);
  assert.deepStrictEqual(union.files, ['projects/sess-bvf2/vite.config.ts']);
});

// --- L5: foreign session paths are left as-is --------------------------------
// (Merge R1: the coders branch's L5 clamped a foreign projects/<other>/…
// path into the current session, but that contradicts the A20 contract
// pinned by test-main-agent-session-paths (leave-as-is; the ownership
// guard refuses the write) and the executor's own H3 mirror in
// geminiService.ts. Silently redirecting a foreign write onto this
// session's same-named file is worse than refusing it.)
await check('L5: sessionFileTarget leaves a foreign projects/<other>/… path as-is (guard refuses it)', () => {
  assert.strictEqual(sessionFileTarget('projects/other/index.html', 'sess-c1'), 'projects/other/index.html');
  assert.strictEqual(sessionFileTarget('projects/sess-c1/index.html', 'sess-c1'), 'projects/sess-c1/index.html');
  assert.strictEqual(sessionFileTarget('index.html', 'sess-c1'), 'projects/sess-c1/index.html');
});

// --- L8: re-dealt part titles follow the dealt files -------------------------
await check('L8: balanceParts regenerates titles from the dealt files', () => {
  const parts = splitPlanIntoParts(
    'PARTS:\n1. A — files: a.html\n2. B — files: b.html\n3. C — files: c.html\n4. D — files: d.html\n5. E — files: e.html\n6. F — files: f.html\n',
    2, 'sess-l8',
  );
  assert.ok(parts);
  assert.strictEqual(parts.length, 2);
  assert.deepStrictEqual(parts[0].files, ['a.html', 'b.html', 'c.html']);
  assert.deepStrictEqual(parts[1].files, ['d.html', 'e.html', 'f.html']);
  assert.strictEqual(parts[0].title, 'Part 1: a.html, b.html, c.html');
  assert.strictEqual(parts[1].title, 'Part 2: d.html, e.html, f.html');
});

// --- M7: byte-identical plan slices + cache-stable helpers -------------------
await check('M7: planSliceForPart is byte-identical across parts and carries no part title', () => {
  const plan = 'ARCHITECTURE: Tea shop, warm palette, single page.\nFILE OPERATIONS: write index.html, styles.css\nPARTS:\n1. Page shell — files: index.html, styles.css\n2. Interactivity — files: app.js\n';
  const s1 = planSliceForPart(plan);
  const s2 = planSliceForPart(plan);
  assert.deepStrictEqual(s1, s2, 'slices must be byte-identical across parts');
  assert.ok(!s1.architecture.includes('Page shell') && !s1.architecture.includes('Interactivity'), 'no part title in the shared slice');
  const prefix = coderPromptSharedPrefix('Build a tea shop', 'Single-page site, warm palette.');
  const p1 = coderUserPrompt('Build a tea shop', 'Single-page site, warm palette.', 0, 2, { title: 'Page shell', files: ['index.html'] });
  const p2 = coderUserPrompt('Build a tea shop', 'Single-page site, warm palette.', 1, 2, { title: 'Interactivity', files: ['app.js'] });
  assert.ok(p1.startsWith(prefix) && p2.startsWith(prefix), 'both coder prompts share the byte-identical prefix');
  assert.strictEqual(coderPromptSharedPrefix('Build a tea shop', 'Single-page site, warm palette.'), prefix, 'shared prefix is deterministic');
});
await check('M7: roleTools helpers — role-minimal sets, stable fingerprint', () => {
  const decls = [
    { name: 'search_web' }, { name: 'write_to_file' }, { name: 'view_file' },
    { name: 'browser_goto' }, { name: 'run_command' }, { name: 'gmail_send' }, { name: 'lint_applet' },
  ];
  assert.deepStrictEqual(
    filterToolsForRole(decls, 'coder').map((d) => d.name),
    ['write_to_file', 'view_file', 'run_command', 'lint_applet'],
  );
  assert.deepStrictEqual(filterToolsForRole(decls, 'reviewer').map((d) => d.name), ['view_file']);
  const parts = { systemPrompt: 'SYS', toolSchemas: 'TOOLS', planOrRepoMap: 'PLAN', volatile: 'v1' };
  const fp1 = promptPrefixFingerprint(parts);
  const fp2 = promptPrefixFingerprint({ ...parts, volatile: 'v2' });
  assert.strictEqual(fp1, fp2, 'fingerprint is identical when only the volatile tail differs');
  assert.notStrictEqual(fp1, promptPrefixFingerprint({ ...parts, systemPrompt: 'SYS2' }), 'fingerprint changes with the system prompt');
  const { stablePrefix, full } = assembleCacheStablePrompt(parts);
  assert.ok(full.startsWith(stablePrefix) && full.endsWith('v1'), 'volatile tail is last');
});

// --- L10: a11y is blind to class-based styling (documented, not fixed) ------
await check('L10: checkA11yOfHtml gives no contrast verdict for class-styled colours', () => {
  const issues = checkA11yOfHtml('<!DOCTYPE html><html lang="en"><head><title>T</title></head><body><p class="text-slate-900 bg-white">Hello</p><button class="bg-blue-600 text-white">Go</button></body></html>');
  assert.ok(!issues.some((i) => /contrast/i.test(i)), `class-styled page must get no contrast verdict, got: ${issues.join('; ')}`);
});

// --- L11: the verify note names the vision bucket ---------------------------
await check('L11: buildTokenBreakdown verify note counts visual QA under vision, not verify', () => {
  const breakdown = buildTokenBreakdown(usageTotals(newTurnUsage('r1-l11')));
  assert.strictEqual(breakdown.verify.totalTokens, 0);
  assert.match(breakdown.verify.note, /vision/, 'note names the vision bucket');
  assert.ok(!/visual QA\) — zero/.test(breakdown.verify.note), 'old "visual QA — zero tokens" claim is gone');
});

// --- M4 / L7 / L9: checkPreviewPage ------------------------------------------
// Stubbed fetch: the page URL returns the fixture HTML, every asset URL
// returns 404 (so L9's discovered refs land in brokenAssets).
const REAL_HTML = '<!DOCTYPE html><html lang="en"><head><title>My Shop</title></head><body><h1>Welcome</h1><p>Real content here.</p></body></html>';
const EMPTY_SHELL_HTML = '<!DOCTYPE html><html lang="en"><head><title>Empty</title></head><body><div id="root"></div><script>/* app mounts here */</script></body></html>';
const MEDIA_ONLY_HTML = '<!DOCTYPE html><html lang="en"><head><title>Gallery</title></head><body><img src="/hero.png" alt="hero"></body></html>';
const BENGALI_HTML = `<!DOCTYPE html><html lang="en"><head><title>চা-বাড়ি</title></head><body><h1>চা-বাড়ি রংপুর</h1><p>গরম চা, মিষ্টি চা, দুধ চা — সবই এখানে।</p></body></html>`;
const CSS_ASSET_HTML = '<!DOCTYPE html><html lang="en"><head><title>Styled</title><style>.hero{background:url(/bg-missing.png)}</style></head><body><h1>Styled page</h1><img src="/hero.png" srcset="/a-missing.png 1x, /b-missing.png 2x" alt="hero"></body></html>';

function stubFetchForPage(pageHtml: string): () => void {
  const prevFetch = globalThis.fetch;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes('/index.html') || url.endsWith('/projects/x/index.html')) {
      return Promise.resolve(new Response(pageHtml, { status: 200, headers: { 'Content-Type': 'text/html' } }));
    }
    return Promise.resolve(new Response('not found', { status: 404, headers: { 'Content-Type': 'text/plain' } }));
  };
  return () => { globalThis.fetch = prevFetch; };
}

await check('M4: an empty shell fails verify with hasVisibleText === false', async () => {
  const restore = stubFetchForPage(EMPTY_SHELL_HTML);
  try {
    const r = await checkPreviewPage('http://127.0.0.1:3000/projects/x/index.html', '/projects/x/index.html', false);
    assert.strictEqual(r.hasVisibleText, false);
    assert.strictEqual(r.ok, false, 'empty shell must not verify as OK');
  } finally { restore(); }
});
await check('M4: real text passes; a media-only page passes via its img', async () => {
  const restore = stubFetchForPage(REAL_HTML);
  try {
    const r = await checkPreviewPage('http://127.0.0.1:3000/projects/x/index.html', '/projects/x/index.html', false);
    assert.strictEqual(r.hasVisibleText, true);
    assert.strictEqual(r.ok, true);
  } finally { restore(); }
  const restore2 = stubFetchForPage(MEDIA_ONLY_HTML);
  try {
    const r = await checkPreviewPage('http://127.0.0.1:3000/projects/x/index.html', '/projects/x/index.html', false);
    assert.strictEqual(r.hasVisibleText, true, 'substantive media counts as visible content');
  } finally { restore2(); }
});
await check('L7: htmlBytes is the UTF-8 byte length, not the JS string length', async () => {
  const restore = stubFetchForPage(BENGALI_HTML);
  try {
    const r = await checkPreviewPage('http://127.0.0.1:3000/projects/x/index.html', '/projects/x/index.html', false);
    assert.strictEqual(r.htmlBytes, Buffer.byteLength(BENGALI_HTML, 'utf-8'));
    assert.ok(r.htmlBytes > BENGALI_HTML.length, `multibyte page must be longer in bytes (${String(r.htmlBytes)}) than in chars (${String(BENGALI_HTML.length)})`);
  } finally { restore(); }
});
await check('L9: url() refs and srcset candidates are checked as assets', async () => {
  const restore = stubFetchForPage(CSS_ASSET_HTML);
  try {
    const r = await checkPreviewPage('http://127.0.0.1:3000/projects/x/index.html', '/projects/x/index.html', true);
    const broken = r.brokenAssets.map((b) => b.url);
    for (const ref of ['/bg-missing.png', '/hero.png', '/a-missing.png', '/b-missing.png']) {
      assert.ok(broken.includes(ref), `broken assets must include ${ref}, got: ${broken.join(', ')}`);
    }
    assert.strictEqual(r.ok, false, 'broken assets must fail the page');
  } finally { restore(); }
});

// --- H2: a skipped visual QA — narrowed (F-03) ------------------------------
// The audit's H2 direction ("skip = failure") is absolute, but the
// absolute reading made every verification in an env WITHOUT a public
// URL fail forever, so the loop never reached its reviewer
// (test-r1-verify-deploy F-03) — and the M41 test's original ok:true
// expectation said the same. Narrowed rule, shared by runVisualQA and
// verifyBuiltSite via previewPublicUrl:
//   - NO public URL at all -> visual QA is structurally unavailable:
//     the deterministic checks are the verification, the turn passes,
//     but the skip is REPORTED (brief names it + visualQaSkipped).
//   - Public URL EXISTS but QA still did not run (worker down, empty /
//     oversize screenshot) -> verification FAILS: unverified, not good.
await check('H2: no public URL — skipped visual QA is reported, not hidden, and verify passes', async () => {
  tmpCwd('r1-h2-');
  const saved = {
    RENDER_EXTERNAL_URL: process.env.RENDER_EXTERNAL_URL,
    SITE_URL: process.env.SITE_URL,
    PUBLIC_URL: process.env.PUBLIC_URL,
  };
  delete process.env.RENDER_EXTERNAL_URL;
  delete process.env.SITE_URL;
  delete process.env.PUBLIC_URL;
  const restore = stubFetchForPage(REAL_HTML);
  try {
    const { ok, brief, visualQaSkipped } = await verifyBuiltSite('/projects/r1-h2/index.html', () => {}, { sessionId: 'r1-h2' });
    assert.strictEqual(ok, true, `no public URL — deterministic checks are the verification, got brief: ${brief}`);
    assert.match(brief, /visual QA skipped/, 'brief still names the skip');
    assert.match(brief, /no public URL/, 'brief names the reason');
    assert.ok(visualQaSkipped !== undefined && visualQaSkipped.includes('no public URL'), `skip reason must be reported on its own channel: ${JSON.stringify(visualQaSkipped)}`);
  } finally {
    restore();
    if (saved.RENDER_EXTERNAL_URL !== undefined) process.env.RENDER_EXTERNAL_URL = saved.RENDER_EXTERNAL_URL;
    if (saved.SITE_URL !== undefined) process.env.SITE_URL = saved.SITE_URL;
    if (saved.PUBLIC_URL !== undefined) process.env.PUBLIC_URL = saved.PUBLIC_URL;
  }
});
await check('H2: public URL exists but visual QA did not run — verify FAILS', async () => {
  tmpCwd('r1-h2pub-');
  const restore = stubFetchForPage(REAL_HTML);
  try {
    // Absolute target URL = a public URL exists, so runVisualQA tries
    // the screenshot — and the worker is unconfigured in this sandbox,
    // so getScreenshot throws and the QA pass never runs.
    const { ok, brief, visualQaSkipped } = await verifyBuiltSite('http://127.0.0.1:3000/projects/r1-h2pub/index.html', () => {}, { sessionId: 'r1-h2pub' });
    assert.strictEqual(ok, false, `public URL but no QA run — must fail, got brief: ${brief}`);
    assert.match(brief, /VISUAL QA did not run/, 'brief names the skipped visual QA');
    assert.ok(visualQaSkipped !== undefined && visualQaSkipped.length > 0, `skip reason must be reported on its own channel: ${JSON.stringify(visualQaSkipped)}`);
  } finally {
    restore();
  }
});

// --- H3: serial-path bare writes re-root into the session --------------------
await check('H3: bare write_to_file lands in projects/<session>/, never global projects/', async () => {
  tmpCwd('r1-h3-');
  const r = await executeServerTool('write_to_file', { TargetFile: 'app.js', CodeContent: 'console.log("r1-h3");\n' }, () => {}, { sessionId: 'r1-h3' });
  assert.strictEqual(errText(r), '', `write must succeed, got: ${JSON.stringify(r)}`);
  assert.ok(fs.existsSync(path.join('projects', 'r1-h3', 'app.js')), 'bare app.js must land in the session dir');
  assert.ok(!fs.existsSync(path.join('projects', 'app.js')), 'bare app.js must NOT land in global projects/');
  assert.strictEqual(fs.readFileSync(path.join('projects', 'r1-h3', 'app.js'), 'utf-8'), 'console.log("r1-h3");\n');
  const r2 = await executeServerTool('write_to_file', { TargetFile: 'projects/shop.css', CodeContent: '/* r1-h3 */\n' }, () => {}, { sessionId: 'r1-h3' });
  assert.strictEqual(errText(r2), '', `bare projects/<file> write must succeed, got: ${JSON.stringify(r2)}`);
  assert.ok(fs.existsSync(path.join('projects', 'r1-h3', 'shop.css')), 'bare projects/shop.css must re-root into the session');
});
await check('H3: a protected basename stays refused even with a session', async () => {
  tmpCwd('r1-h3prot-');
  const r = await executeServerTool('replace_file_content', { TargetFile: 'package.json', TargetContent: '"name"', ReplacementContent: '"renamed"' }, () => {}, { sessionId: 'r1-h3prot' });
  assert.match(errText(r), /Protected file/, `bare package.json edit must be refused, got: ${JSON.stringify(r)}`);
  assert.ok(!fs.existsSync(path.join('projects', 'r1-h3prot', 'package.json')), 'protected file must not be re-rooted into the session');
});
await check('Session-scoped config files (package.json, tsconfig.json, vite.config.ts) are writable inside projects/<session>/ while server.ts stays protected', async () => {
  tmpCwd('r1-sesscfg-');
  assert.strictEqual(normalizePlanFile('projects/r1-sesscfg/package.json'), 'projects/r1-sesscfg/package.json');
  assert.strictEqual(normalizePlanFile('projects/r1-sesscfg/tsconfig.json'), 'projects/r1-sesscfg/tsconfig.json');
  assert.strictEqual(normalizePlanFile('projects/r1-sesscfg/vite.config.ts'), 'projects/r1-sesscfg/vite.config.ts');
  assert.strictEqual(normalizePlanFile('projects/r1-sesscfg/server.ts'), null);

  for (const [name, content] of [
    ['package.json', '{"name":"demo","private":true}\n'],
    ['tsconfig.json', '{"compilerOptions":{"strict":true}}\n'],
    ['vite.config.ts', 'export default {};\n'],
  ] as const) {
    const w = await executeServerTool('write_to_file', { TargetFile: `projects/r1-sesscfg/${name}`, CodeContent: content, Overwrite: true }, () => {}, { sessionId: 'r1-sesscfg' });
    assert.strictEqual(errText(w), '', `projects/r1-sesscfg/${name} must be writable, got: ${JSON.stringify(w)}`);
    assert.strictEqual(fs.readFileSync(path.join('projects', 'r1-sesscfg', name), 'utf-8'), content);
  }
  const srv = await executeServerTool('write_to_file', { TargetFile: 'projects/r1-sesscfg/server.ts', CodeContent: 'x', Overwrite: true }, () => {}, { sessionId: 'r1-sesscfg' });
  assert.match(errText(srv), /Protected file/, 'server.ts must stay protected even inside session dir');
  const lock = await executeServerTool('write_to_file', { TargetFile: 'projects/r1-sesscfg/package-lock.json', CodeContent: '{}', Overwrite: true }, () => {}, { sessionId: 'r1-sesscfg' });
  assert.match(errText(lock), /Protected file/, 'package-lock.json must stay protected even inside session dir');
});

// --- M2: plan-as-a-file persistence ------------------------------------------
await check('M2: persistPlanFiles writes PLAN.md + tasks.md under projects/<session>/', async () => {
  tmpCwd('r1-m2-');
  const planText = 'ARCHITECTURE: Tea shop landing page, single page.\nFILE OPERATIONS: write_to_file projects/r1-m2/index.html\nPARTS:\n1. Pages — files: index.html\n';
  const persisted = await persistPlanFiles('r1-m2', 'Build a tea shop landing page', planText);
  assert.ok(persisted, 'persist must return paths');
  assert.ok(fs.existsSync(path.join('projects', 'r1-m2', 'PLAN.md')), 'PLAN.md must exist');
  assert.ok(fs.existsSync(path.join('projects', 'r1-m2', 'tasks.md')), 'tasks.md must exist');
  assert.match(fs.readFileSync(path.join('projects', 'r1-m2', 'PLAN.md'), 'utf-8'), /Build a tea shop landing page/);
  assert.match(fs.readFileSync(path.join('projects', 'r1-m2', 'tasks.md'), 'utf-8'), /- \[ \] index\.html/);
  const built = buildPlanFiles('Build a tea shop landing page', planText);
  // R2-P2-S17-M2: bare index.html (PARTS line) is mined too, matching
  // parallelBuild; the FILE OPERATIONS path is extracted verbatim first.
  assert.deepStrictEqual(built.files, ['projects/r1-m2/index.html', 'index.html'], 'FILE OPERATIONS path is extracted verbatim');
  assert.strictEqual(await persistPlanFiles(null, 't', planText), null, 'no session: nothing persisted');
  assert.strictEqual(await persistPlanFiles('r1-m2', 't', '   '), null, 'empty plan: nothing persisted');
});

// --- M3: an Aider SEARCH miss is retryable, a write denial is not ------------
await check('M3: Aider SEARCH miss retries with the failure named; the retry writes', async () => {
  tmpCwd('r1-m3-');
  const sessionId = 'm3-session';
  const navPath = path.join('projects', sessionId, 'src', 'components', 'Navbar.tsx');
  fs.mkdirSync(path.dirname(navPath), { recursive: true });
  fs.writeFileSync(navPath, 'export default function Navbar() { return <nav>Old</nav>; }\n', 'utf-8');
  const NAV_NEW = 'export default function Navbar() { return <nav>New</nav>; }';
  const HERO = 'export default function Hero() { return <section>Welcome</section>; }';
  const MENU = 'export default function Menu() { return <section>Menu</section>; }';
  const parts = [
    { title: 'Nav + Hero', files: ['src/components/Navbar.tsx', 'src/components/Hero.tsx'] },
    { title: 'Menu + About', files: ['src/components/Menu.tsx', 'src/components/About.tsx'] },
  ];
  const fakeKey = (id: string, provider: 'gemini' | 'groq' | 'openrouter'): { id: string; provider: 'gemini' | 'groq' | 'openrouter'; name: string; key: string; source: 'env'; cooldownUntil: number; uses: number } => (
    { id, provider, name: id, key: `fake-${id}`, source: 'env', cooldownUntil: 0, uses: 0 }
  );
  const strictFor = (files: string[]): string => files.map((f) => {
    const body = f.includes('Navbar') ? NAV_NEW : f.includes('Hero') ? HERO : f.includes('Menu') ? MENU : 'export default function About() { return <section>About</section>; }';
    return `--- FILE: ${f} ---\n${body}\n--- END FILE ---`;
  }).join('\n');
  const retryPrompts: string[] = [];
  const callCounts = [0, 0];
  const coderFn = (o: { system: string; user: string; chain: string[]; pinKeyId?: string; maxTokens: number; timeoutMs: number }): Promise<{ text: string; model: string }> => {
    const partIndex = o.user.includes('Nav + Hero') ? 0 : 1;
    const callNo = ++callCounts[partIndex];
    if (callNo > 1) retryPrompts.push(o.user);
    if (partIndex === 0 && callNo === 1) {
      // Aider SEARCH/REPLACE whose SEARCH text is nowhere in the file.
      return Promise.resolve({
        text: '```tsx\nsrc/components/Navbar.tsx\n<<<<<<< SEARCH\nexport default function Navbar() { return <nav>Does Not Exist</nav>; }\n=======\nexport default function Navbar() { return <nav>New</nav>; }\n>>>>>>> REPLACE\n```',
        model: 'test-coding-model',
      });
    }
    if (partIndex === 0 && callNo === 2) {
      // The retry: the hint named the SEARCH miss, so the coder fixes
      // its SEARCH text to the line that is actually in the file. The
      // Aider apply then overwrites the patched file (R1 M3 Overwrite).
      return Promise.resolve({
        text: '```tsx\nsrc/components/Navbar.tsx\n<<<<<<< SEARCH\nexport default function Navbar() { return <nav>Old</nav>; }\n=======\nexport default function Navbar() { return <nav>New</nav>; }\n>>>>>>> REPLACE\n```\n\n' + strictFor(['src/components/Hero.tsx']),
        model: 'test-cheap-model',
      });
    }
    return Promise.resolve({ text: strictFor(parts[partIndex].files), model: callNo === 1 ? 'test-coding-model' : 'test-cheap-model' });
  };
  const result = await runParallelCoders({
    task: 'Build a small complete landing page for a tea shop in Rangpur',
    architecture: 'Cha-Bari Rangpur, mobile-first 360px',
    parts,
    keys: [fakeKey('test-key-1', 'gemini'), fakeKey('test-key-2', 'groq')],
    spareKeys: [fakeKey('spare-key-1', 'groq'), fakeKey('spare-key-2', 'openrouter')],
    sessionId,
    execCtx: { sessionId },
    coderFn,
  });
  assert.strictEqual(result.ran, true);
  assert.strictEqual(result.parts[0].retried, true, 'the SEARCH-miss part must be retried');
  assert.strictEqual(result.parts[0].status, 'done', 'the retry must write the file');
  assert.strictEqual(result.parts[1].retried, undefined, 'the clean part must not be retried');
  assert.strictEqual(retryPrompts.length, 1, 'exactly one retry prompt (part 0)');
  assert.match(retryPrompts[0], /Aider edit failed for src\/components\/Navbar\.tsx/, 'retry hint names the SEARCH miss');
  assert.strictEqual(fs.readFileSync(navPath, 'utf-8'), `${NAV_NEW}\n`, 'retry content wins on disk');
});

// --- L12: build_page writes into the session ---------------------------------
await check('L12: build_page from a session turn writes into projects/<session>/', async () => {
  tmpCwd('r1-l12-');
  const pageHtml = '<!DOCTYPE html><html><head><title>Built</title></head><body><h1>Built page</h1></body></html>';
  const prevFetch = globalThis.fetch;
  const savedUrl = process.env.FREE_LLM_API_URL;
  const savedKey = process.env.FREE_LLM_API_KEY;
  process.env.FREE_LLM_API_URL = 'https://fake-llm-r1.invalid';
  process.env.FREE_LLM_API_KEY = 'fake-key';
  (globalThis as unknown as { fetch: typeof fetch }).fetch = () => Promise.resolve(new Response(JSON.stringify({
    choices: [{ message: { content: pageHtml } }],
    usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  try {
    const r = await executeNexusTool('build_page', { description: 'A tea shop landing page' }, { sessionId: 'r1-l12' });
    assert.strictEqual(errText(r), '', `build_page must succeed, got: ${JSON.stringify(r)}`);
    const dir = path.join('projects', 'r1-l12');
    const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
    assert.strictEqual(files.length, 1, `exactly one page in the session dir, got: ${files.join(', ')}`);
    assert.match(files[0], /^page-\d+-[0-9a-f]{8}\.html$/, 'file is a timestamped page with the L8 random suffix');
    assert.strictEqual(fs.readFileSync(path.join(dir, files[0]), 'utf-8'), pageHtml);
    assert.ok(!fs.existsSync('projects') || !fs.readdirSync('projects').some((f) => /^page-\d+-[0-9a-f]{8}\.html$/.test(f)), 'no page directly under global projects/');
    const msg = (r as { message?: unknown }).message;
    assert.ok(typeof msg === 'string', 'build_page result must carry a message');
    assert.match(msg, /\/projects\/r1-l12\/page-\d+-[0-9a-f]{8}\.html/, 'message names the session path');
  } finally {
    globalThis.fetch = prevFetch;
    if (savedUrl === undefined) delete process.env.FREE_LLM_API_URL; else process.env.FREE_LLM_API_URL = savedUrl;
    if (savedKey === undefined) delete process.env.FREE_LLM_API_KEY; else process.env.FREE_LLM_API_KEY = savedKey;
  }
});
await check('L12: build_page with no session keeps the old global projects/ behaviour', async () => {
  tmpCwd('r1-l12g-');
  const pageHtml = '<!DOCTYPE html><html><head><title>Built</title></head><body><h1>Built page</h1></body></html>';
  const prevFetch = globalThis.fetch;
  const savedUrl = process.env.FREE_LLM_API_URL;
  const savedKey = process.env.FREE_LLM_API_KEY;
  process.env.FREE_LLM_API_URL = 'https://fake-llm-r1.invalid';
  process.env.FREE_LLM_API_KEY = 'fake-key';
  (globalThis as unknown as { fetch: typeof fetch }).fetch = () => Promise.resolve(new Response(JSON.stringify({
    choices: [{ message: { content: pageHtml } }],
    usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  try {
    const r = await executeNexusTool('build_page', { description: 'A tea shop landing page' });
    assert.strictEqual(errText(r), '', `build_page must succeed, got: ${JSON.stringify(r)}`);
    const files = fs.readdirSync('projects').filter((f) => /^page-\d+-[0-9a-f]{8}\.html$/.test(f));
    assert.strictEqual(files.length, 1, `one page directly under global projects/, got: ${files.join(', ')}`);
  } finally {
    globalThis.fetch = prevFetch;
    if (savedUrl === undefined) delete process.env.FREE_LLM_API_URL; else process.env.FREE_LLM_API_URL = savedUrl;
    if (savedKey === undefined) delete process.env.FREE_LLM_API_KEY; else process.env.FREE_LLM_API_KEY = savedKey;
  }
});

if (failures.length > 0) {
  console.error(`r1-coders-fixes: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`r1-coders-fixes: all ${String(checks)} checks passed`);
