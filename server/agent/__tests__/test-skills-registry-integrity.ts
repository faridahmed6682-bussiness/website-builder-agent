// Skills registry integrity + R2-P1-S15 fixes (M1, L1, L4, L6).
//
// Run: npx tsx server/agent/__tests__/test-skills-registry-integrity.ts
// Exit 0 on pass, non-zero on failure.
//
// L6: the registry has no load-time validation — a typo'd entry would
// fail silently (read_skill returns a stub or the STOP stub, a
// duplicated name makes getSkillByName return whichever comes first).
// This test is the loud check: 674 unique names, no empty
// description/instructions/triggers, every category inside the
// SkillDefinition union, every BUILD_FIX_ONLY name present, and every
// SKILL.md pointer in an entry's instructions resolving to a real file
// under server/agent/skills/.
//
// M1: the BUILD_FIX_ONLY gate detector in apiOrchestrator.ts must fire
// on the launch/quality phrases the gated skills trigger on ('ship to
// production', 'go live', 'rollback plan', 'staged rollout',
// 'pre-launch checklist', 'set up constraints', 'quality bar'), or
// shipping-and-launch and constraint-driven-development can never
// auto-load. The detector regex is extracted from the shipped source
// and run against the phrases — not a copy of it.
//
// L1: matchesWordBoundary must be case-insensitive on the text, not
// just on the needle — a caller passing mixed-case text ('Add OG:Image
// tags') must still match 'og:'.
//
// L4: the bare single-word triggers ('research', 'investigate',
// 'spec', 'ticket', 'constraints') are dropped — everyday words must
// not pre-load a procedure with sharp side effects (background-worker
// spawn, spec-first gate, quality-bar interview). The multi-word
// triggers ('research this', 'write a spec', 'implement spec', 'set up
// constraints') still fire. Note the trigger drop alone is NOT the
// whole fix: the hyphen-split name parts score the same words, so
// GENERIC_NAME_PARTS in matchSkillsForPrompt guards those too — the
// bare-word prompts below fail without both halves.

import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';

process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYONE';
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.OPENROUTER_API_KEY;
process.env.FREE_LLM_API_ROUTING = 'off';

const {
  BUILD_FIX_ONLY_SKILLS,
  CODING_SKILLS_REGISTRY,
  getSkillByName,
  matchesWordBoundary,
  matchSkillsForPrompt,
} = await import('../skillsRegistry.ts');

const failures: string[] = [];
let total = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  total++;
  try {
    await fn();
    console.log(`  PASS ${name}`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    failures.push(`${name}: ${msg}`);
    console.log(`  FAIL ${name}: ${msg}`);
  }
}

const CATEGORIES = new Set([
  'design', 'migration', 'backend', 'ai', 'realtime', 'spatial',
  'workflow', 'superpowers', 'aitmpl', 'voltagent', 'anthropic',
  'aitmpl-agents', 'agent-skills', 'cal1888', 'ok-skills', 'code-review',
  'pocock', 'addyosmani', 'nonhuman', 'ponytail', 'gemini',
]);

await check('L6: registry holds 674 skills with unique names', () => {
  assert.strictEqual(CODING_SKILLS_REGISTRY.length, 674,
    `registry must hold 674 skills, got ${String(CODING_SKILLS_REGISTRY.length)}`);
  const names = CODING_SKILLS_REGISTRY.map((s) => s.name);
  assert.strictEqual(new Set(names).size, names.length, 'duplicate skill names in registry');
  for (const name of BUILD_FIX_ONLY_SKILLS) {
    assert.ok(getSkillByName(name), `BUILD_FIX_ONLY skill missing from registry: ${name}`);
  }
});

await check('L6: every entry has non-empty description/instructions/triggers in a known category', () => {
  for (const skill of CODING_SKILLS_REGISTRY) {
    assert.ok(skill.name.trim(), 'skill with empty name');
    assert.ok(CATEGORIES.has(skill.category),
      `${skill.name}: category ${skill.category} outside the SkillDefinition union`);
    assert.ok(skill.description.trim(), `${skill.name}: empty description`);
    assert.ok(skill.instructions.trim(), `${skill.name}: empty instructions`);
    assert.ok(Array.isArray(skill.triggers) && skill.triggers.length > 0,
      `${skill.name}: empty triggers`);
    for (const t of skill.triggers) {
      assert.ok(typeof t === 'string' && t.trim(), `${skill.name}: empty trigger`);
    }
    assert.strictEqual(new Set(skill.triggers).size, skill.triggers.length,
      `${skill.name}: duplicate triggers`);
  }
});

await check('L6: every SKILL.md pointer in the registry resolves to a real file', async () => {
  const pointerRe = /server\/agent\/skills\/[A-Za-z0-9_./-]+\/SKILL\.md/g;
  const pointers: string[] = [];
  for (const skill of CODING_SKILLS_REGISTRY) {
    for (const rel of skill.instructions.match(pointerRe) ?? []) {
      pointers.push(rel);
      const abs = path.resolve(process.cwd(), rel);
      const allowedRoot = path.resolve(process.cwd(), 'server', 'agent', 'skills');
      assert.ok(abs.startsWith(allowedRoot + path.sep),
        `${skill.name}: pointer escapes the skills dir: ${rel}`);
      await fs.access(abs);
    }
  }
  // R2-P2-S15-L4: pin the exact count + distinctness (mirroring the
  // exact 674 registry pin) — a >=600 floor let a typo'd/deleted/
  // duplicated pointer pass silently. Update deliberately when
  // skills are added or removed.
  assert.strictEqual(pointers.length, 633,
    `expected exactly 633 SKILL.md pointers, got ${String(pointers.length)}`);
  assert.strictEqual(new Set(pointers).size, pointers.length,
    'duplicate SKILL.md pointers in registry (a copied pointer inlines the wrong procedure)');
});

await check('M1: build/fix detector fires on launch/quality phrases', async () => {
  const src = await fs.readFile(path.resolve('server/agent/apiOrchestrator.ts'), 'utf-8');
  const m = src.match(/const isBuildOrFixTurn = isBuildTurn \|\| (\/[^/\n]+\/[a-z]*)\.test\(initialLastMessage\)/);
  assert.ok(m, 'isBuildOrFixTurn detector not found in apiOrchestrator.ts');
  const detector = new Function(`return ${m[1]};`)() as RegExp;
  for (const phrase of [
    'ship to production',
    'go live with the site',
    'give me a launch checklist',
    'prepare a rollback plan for the release',
    'plan a staged rollout',
    'set up constraints for this project',
    'define our standards',
    'what should the quality bar be',
    'pre-launch checklist before we deploy',
  ]) {
    assert.ok(detector.test(phrase), `detector must fire on: ${phrase}`);
  }
  assert.ok(!detector.test('explain shipping logistics'),
    'detector must NOT fire on "shipping" (word-boundary: shipping is not ship)');
  // R2-P2-S15-M1: EVERY trigger phrase (and the exact name) of every
  // BUILD_FIX_ONLY skill must open the gate on its own — 19 of 47
  // gated triggers ('thin slices', 'unit tests', 'root cause',
  // 'incremental implementation', 'stop shipping junk', ...) were
  // gate-dead because the detector vocabulary drifted from the
  // trigger lists. Pinning the full set means the next trigger added
  // to a gated skill cannot silently be gate-dead.
  for (const name of BUILD_FIX_ONLY_SKILLS) {
    const skill = getSkillByName(name);
    assert.ok(skill, `gated skill missing: ${name}`);
    assert.ok(detector.test(name), `detector must fire on gated skill name: ${name}`);
    for (const trigger of skill.triggers) {
      assert.ok(detector.test(trigger),
        `detector must fire on gated trigger of ${name}: ${trigger}`);
    }
  }
});

await check('R2-P3-S15-M1: every gated trigger phrase preloads its skill within the production limit of 3', () => {
  // Opening the gate is not preloading: apiOrchestrator preloads only
  // matchSkillsForPrompt(message, 3, { isBuildOrFix })'s top 3. A
  // multi-word trigger that exactly matches the phrase must outscore
  // skills matching one generic word of it ('production', 'quality',
  // 'integration') plus that word as a name part — 9 of 47 gated
  // phrases ('ship to production', 'quality bar', 'integration
  // branch', ...) were crowded out of the top 3 by that scoring.
  for (const name of BUILD_FIX_ONLY_SKILLS) {
    const skill = getSkillByName(name);
    assert.ok(skill, `gated skill missing: ${name}`);
    for (const phrase of [...skill.triggers, name]) {
      const top = matchSkillsForPrompt(phrase, 3, { isBuildOrFix: true }).map((s) => s.name);
      assert.ok(top.includes(name),
        `"${phrase}" must preload ${name} in top 3, got [${top.join(', ')}]`);
    }
  }
});

await check('L1: matchesWordBoundary is case-insensitive on the text', () => {
  assert.ok(matchesWordBoundary('Add OG:Image tags', 'og:'),
    'mixed-case text must match a lowercased needle');
  assert.ok(matchesWordBoundary('ADD OG:IMAGE TAGS', 'og:'),
    'upper-case text must match');
  assert.ok(matchesWordBoundary('add og:image tags', 'OG:'),
    'mixed-case needle must match lower-case text');
  assert.ok(!matchesWordBoundary('catalogue', 'og:'),
    'no match where the trigger is absent');
  assert.ok(!matchesWordBoundary('', 'og:'), 'empty text must not match');
});

await check('L4: bare everyday words no longer pre-load the procedures', () => {
  const research = getSkillByName('pocock-research');
  assert.ok(research && !research.triggers.includes('research') && !research.triggers.includes('investigate'),
    'pocock-research must not carry the bare research/investigate triggers');
  const spec = getSkillByName('spec-driven-development');
  assert.ok(spec && !spec.triggers.includes('spec'),
    'spec-driven-development must not carry the bare spec trigger');
  const implement = getSkillByName('pocock-implement');
  assert.ok(implement && !implement.triggers.includes('ticket'),
    'pocock-implement must not carry the bare ticket trigger');
  const constraints = getSkillByName('constraint-driven-development');
  assert.ok(constraints && !constraints.triggers.includes('constraints'),
    'constraint-driven-development must not carry the bare constraints trigger');

  const names = (prompt: string, isBuildOrFix = true): string[] =>
    matchSkillsForPrompt(prompt, 5, { isBuildOrFix }).map((s) => s.name);
  assert.ok(!names('research the best chart library', false).includes('pocock-research'),
    'bare "research" must not pre-load pocock-research');
  assert.ok(!names('fix the bug per the spec').includes('spec-driven-development'),
    'bare "spec" must not pre-load spec-driven-development');
  assert.ok(!names('add a support ticket page').includes('pocock-implement'),
    'bare "ticket" must not pre-load pocock-implement');
  assert.ok(!names('the constraints are tight on this project').includes('constraint-driven-development'),
    'bare "constraints" must not pre-load constraint-driven-development');
});

await check('L4: the multi-word triggers still fire', () => {
  const names = (prompt: string, isBuildOrFix = true): string[] =>
    matchSkillsForPrompt(prompt, 5, { isBuildOrFix }).map((s) => s.name);
  assert.ok(names('research this api and gather docs', false).includes('pocock-research'),
    'multi-word "research this" must still match pocock-research');
  assert.ok(names('write a spec before coding this feature').includes('spec-driven-development'),
    'multi-word "write a spec" must still match spec-driven-development');
  assert.ok(names('implement spec on the integration branch').includes('pocock-implement'),
    '"implement spec" must still match pocock-implement');
  assert.ok(names('set up constraints and a quality bar for this project').includes('constraint-driven-development'),
    '"set up constraints" must still match constraint-driven-development');
  assert.ok(names('prepare a pre-launch checklist and rollback plan to ship to production').includes('shipping-and-launch'),
    'launch phrases must still match shipping-and-launch on a build/fix turn');
});

await check('R2-P2-S15-L2: bare "look into" no longer pre-loads pocock-research', () => {
  const research = getSkillByName('pocock-research');
  assert.ok(research && !research.triggers.includes('look into'),
    'pocock-research must not carry the bare "look into" trigger');
  const names = matchSkillsForPrompt('look into this error', 5, { isBuildOrFix: false }).map((s) => s.name);
  assert.ok(!names.includes('pocock-research'),
    '"look into this error" must not pre-load the background-worker procedure');
});

await check('R2-P2-S15-L1 + R2-P3-S15-L1: no SKILL.md anywhere carries disable-model-invocation (view_file path)', async () => {
  // The pre-loaded stubs direct the model to read the full text with
  // view_file, which returns the raw file — frontmatter stripping
  // only happens on the read_skill path. The vendored files must not
  // carry the line at all (Nexus has no such concept). R2-P3-S15-L1:
  // the invariant is tree-wide (stubs in every category direct the
  // model to view_file), so walk ALL of server/agent/skills/, not
  // just pocock/ — a future import in any category carrying the
  // upstream line must fail here. Count pinned to the 633 pointers
  // above so the walk cannot silently cover fewer files.
  const skillsRoot = path.resolve('server/agent/skills');
  const skillFiles: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(abs);
      else if (entry.name === 'SKILL.md') skillFiles.push(abs);
    }
  };
  await walk(skillsRoot);
  assert.strictEqual(skillFiles.length, 633,
    `expected exactly 633 SKILL.md files under server/agent/skills, got ${String(skillFiles.length)}`);
  for (const abs of skillFiles) {
    const text = await fs.readFile(abs, 'utf-8');
    assert.ok(!text.includes('disable-model-invocation'),
      `${path.relative(process.cwd(), abs)} must not carry disable-model-invocation`);
  }
});

console.log(`test-skills-registry-integrity: ${String(total - failures.length)}/${String(total)} checks passed`);
if (failures.length > 0) {
  for (const f of failures) console.error(`  FAIL: ${f}`);
  process.exit(1);
}
