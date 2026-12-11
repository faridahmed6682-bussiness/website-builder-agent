// Skill-list proof — mocks/stubs ONLY, no real API keys, no network.
// Run: npx tsx scripts/skill-list-proof.mts
// Proves (Step 5, P0):
//  1. The system prompt lists skill NAMES only (no descriptions): all
//     names present, zero of the descriptions present; section token
//     size before vs after, and full-prompt size before vs after. The
//     "before" prompt is reconstructed from the registry with the exact
//     old formula + old intro text + the four stale tool names. (The
//     16384-char baseline measured at 34 skills was retired 2026-12-01
//     when the registry grew to 89 — the reconstruction grows with it;
//     batch 2 (2026-12-01) grew it further to 446;
//     batch 3 (2026-12-01) grew it further to 642; 646 by 2026-12-02;
//     the coding-power upgrade (2026-12-03) grew it further past 648.)
//     M98: the count is a FLOOR (>= 642), not an exact pin — adding
//     skills must not break this proof; the shape checks below
//     (every entry has name/description/triggers) are the real guard.
//  2. Matched-skill preload intact: a prompt built with matchedSkills
//     still carries that skill's full instructions verbatim, while a
//     non-matched skill's instructions are NOT in the default prompt
//     (detail loads on demand via read_skill).
//  3. read_skill still resolves a skill by name: getSkillByName /
//     listAllSkillsSummary (the exact functions the executor calls) return
//     the skill, and the read_skill declaration still exists in serverTools.
//  4. Bonus: none of the 17 step-4-dropped tools is named (backticked) in
//     the prompt any more — the model is not told about undeclared tools.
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
const ISOLATED_CWD = await fs.mkdtemp(path.join(os.tmpdir(), 'skill-list-proof-'));
process.chdir(ISOLATED_CWD);
assert.ok(ISOLATED_CWD.startsWith(os.tmpdir()), `isolated cwd must be under tmpdir, got ${ISOLATED_CWD}`);
assert.notEqual(process.cwd(), REPO_ROOT, 'proof must not run from the repo root (data/ contamination)');


// --- Fake keys (obviously not real) / no keys at all ------------------------
delete process.env.GEMINI_API_KEY;
delete process.env.GEMINI_API_KEYS;
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;

const { getNexusSystemInstruction } = await import('../server/agent/websiteDeployer.ts');
const { CODING_SKILLS_REGISTRY, getSkillByName, listAllSkillsSummary } = await import('../server/agent/skillsRegistry.ts');
const { estimateTokens } = await import('../server/agent/usage.ts');
const { serverTools } = await import('../server/agent/geminiService.ts');

const skills = CODING_SKILLS_REGISTRY;
// M98: floor, not an exact pin — the registry held 646 on 2026-12-02
// (the old strictEqual(642) failed the moment skills were added).
// The shape checks below are what must hold for every entry.
const MIN_SKILLS = 642;
assert.ok(skills.length >= MIN_SKILLS, `registry should hold at least ${String(MIN_SKILLS)} skills, got ${String(skills.length)}`);
assert.ok(skills.every((s) => typeof s.name === 'string' && s.name.length > 0 && typeof s.description === 'string' && s.description.length > 0 && Array.isArray(s.triggers) && s.triggers.length > 0),
  'every registry entry must have a name, a description, and at least one trigger');
assert.strictEqual(new Set(skills.map((s) => s.name)).size, skills.length, 'skill names must be unique');

// --- Old (pre-step-5) section, exact formula from HEAD ----------------------
const oldSection = skills
  .map((s, i) => `${String(i + 1)}. [${s.name}]: ${s.description}`)
  .join('\n');

const newPrompt = getNexusSystemInstruction('general');

// The new names-only section: lines of comma-separated names, between the
// intro paragraph and the matched-skills/memory sections.
const sectionStart = newPrompt.indexOf('frontend-design');
assert.ok(sectionStart > 0, 'new prompt should contain the first skill name');
const sectionEnd = newPrompt.indexOf('\n\n===', sectionStart);
assert.ok(sectionEnd > sectionStart, 'could not find end of skill section');
const newSection = newPrompt.slice(sectionStart, sectionEnd);

// --- 1. Names only + size before vs after -----------------------------------
for (const s of skills) {
  assert.ok(newPrompt.includes(s.name), `prompt missing skill name ${s.name}`);
  assert.ok(!newPrompt.includes(s.description), `prompt still carries description of ${s.name}`);
}
assert.ok(!newSection.includes('[') && !newSection.includes(']:'),
  'new skill section should have no "[name]: description" lines');

// Reconstruct the exact pre-step-5 prompt from the new one and cross-check
// it against the baseline measured before the edit (16384 chars).
const OLD_INTRO = 'At the start of a NEW CODING TASK or when user prompt shifts to implementation, perform a Skill Check!\nIf any skill below is [RELEVANT] to the user\'s request, call `read_skill` with its SkillName BEFORE modifying or creating code files:';
const newIntroStart = newPrompt.indexOf('At the start of a NEW CODING TASK');
const newIntroEnd = newPrompt.indexOf(':', newPrompt.indexOf('no extra read_skill call needed for them')) + 1;
const newIntro = newPrompt.slice(newIntroStart, newIntroEnd);
const oldPrompt = newPrompt
  .replace(newSection, oldSection)
  .replace(newIntro, OLD_INTRO)
  .replace(`(${String(skills.length)} CODING SKILLS — NAMES ONLY)`, `(${String(skills.length)} CODING SKILLS)`)
  .replace('`deploy_firebase`, `cloudsql_execute_sql`).',
    '`deploy_firebase`, `set_up_oauth`, `cloudsql_execute_sql`, `figma_import`, `focus_mode`, `schedule`).');
assert.ok(oldPrompt.length > newPrompt.length,
  `reconstructed old prompt (${String(oldPrompt.length)} chars) should exceed the new names-only prompt (${String(newPrompt.length)} chars)`);
// NOTE (2026-12-01, skills import 49 -> 89): the old fixed baseline
// (16384 chars, measured when the registry held 34 skills) is retired —
// the reconstruction is built from the CURRENT registry, so it grows with
// every skill added and can never equal the 34-skill baseline again.
// The live invariant is the one above plus the token-saving assertions
// below, not the dead number.

const size = (label: string, text: string) => ({ label, chars: text.length, tokens: estimateTokens(text) });
const before = { section: size('old section', oldSection), prompt: size('old prompt', oldPrompt) };
const after = { section: size('new section', newSection), prompt: size('new prompt', newPrompt) };
assert.ok(after.section.tokens < before.section.tokens, 'skill section tokens must drop');
assert.ok(after.prompt.tokens < before.prompt.tokens, 'full prompt tokens must drop');
const savedSection = before.section.tokens - after.section.tokens;
const savedPrompt = before.prompt.tokens - after.prompt.tokens;
assert.ok(savedSection >= 1000, `expected >=1000 tokens saved in the section, got ${String(savedSection)}`);

// --- 2. Matched-skill preload intact ----------------------------------------
const frontend = skills.find((s) => s.name === 'frontend-design');
assert.ok(frontend, 'expected frontend-design skill in registry');
const matched = getNexusSystemInstruction('general', {
  matchedSkills: `### ${frontend.name}\n${frontend.instructions}`,
});
assert.ok(matched.includes('PRE-LOADED SKILLS FOR THIS REQUEST'), 'matched-skills header missing');
assert.ok(matched.includes(frontend.instructions), 'matched skill instructions must be preloaded verbatim');
const testing = skills.find((s) => s.name === 'testing');
assert.ok(testing, 'expected testing skill in registry');
assert.ok(!newPrompt.includes(testing.instructions),
  'non-matched skill instructions must NOT be in the default prompt');

// --- 3. read_skill still resolves a skill by name ---------------------------
const resolved = getSkillByName('frontend-design');
assert.ok(resolved && resolved.instructions.includes('Anti-AI Slop'),
  'getSkillByName should resolve frontend-design with full instructions');
assert.strictEqual(getSkillByName('no-such-skill'), undefined, 'unknown skill should resolve to undefined');
const summaries = listAllSkillsSummary();
assert.strictEqual(summaries.length, skills.length, `read_skill 'list' should summarise every skill (${String(skills.length)}), got ${String(summaries.length)}`);
assert.ok(summaries.every((s) => s.description && s.triggers.length > 0),
  'every list summary should carry a description + triggers');
assert.ok(serverTools.some((t) => typeof t === 'object' && 'name' in t && t.name === 'read_skill'), 'read_skill declaration missing from serverTools');

// --- 4. Bonus: no dropped tool named in the prompt --------------------------
const DROPPED_17 = [
  'fileRead', 'fileWrite', 'fileEdit', 'bash',
  'claw_doctor', 'claw_status', 'claw_acp', 'claw_prompt',
  'omx_protocol', 'clawhip_router', 'lazycodex_runner',
  'figma_import', 'focus_mode', 'set_up_oauth', 'remove_oauth',
  'cloudsql_update_schema', 'schedule',
];
for (const name of DROPPED_17) {
  assert.ok(!newPrompt.includes(`\`${name}\``), `prompt still names dropped tool \`${name}\``);
}

// --- Report ------------------------------------------------------------------
console.log('STEP 5 PROOF — all assertions passed');
console.log(`  skill section: ${String(before.section.chars)} chars / ${String(before.section.tokens)} tokens -> ${String(after.section.chars)} chars / ${String(after.section.tokens)} tokens (saved ${String(savedSection)} tokens, -${((savedSection / before.section.tokens) * 100).toFixed(1)}%)`);
console.log(`  full prompt:   ${String(before.prompt.chars)} chars / ${String(before.prompt.tokens)} tokens -> ${String(after.prompt.chars)} chars / ${String(after.prompt.tokens)} tokens (saved ${String(savedPrompt)} tokens, -${((savedPrompt / before.prompt.tokens) * 100).toFixed(1)}%)`);
console.log(`  matched preload: frontend-design instructions (${String(frontend.instructions.length)} chars) present verbatim; non-matched 'testing' instructions absent from default prompt`);
console.log(`  read_skill: resolves 'frontend-design' by name; 'list' summarises ${String(skills.length)} skills; declaration present in serverTools`);
console.log(`  stale tools: 0 of the 17 dropped tools named in the prompt`);
