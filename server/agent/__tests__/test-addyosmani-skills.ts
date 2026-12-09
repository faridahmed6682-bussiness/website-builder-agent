// Addy Osmani agent-skills batch (github.com/addyosmani/agent-skills, MIT).
//
// Run: npx tsx server/agent/__tests__/test-addyosmani-skills.ts
// Exit 0 on pass, non-zero on failure.
//
// Covers: the 6 adapted skills exist in the registry under category
// 'addyosmani', resolve via read_skill with their SKILL.md inlined
// server-side, and carry their linked reference files. The 3
// execution-phase skills (incremental-implementation,
// constraint-driven-development, shipping-and-launch) are
// BUILD_FIX_ONLY_SKILLS: never auto-loaded on plain chat turns,
// loaded on build/fix turns. The 3 front-of-pipeline skills
// (idea-refine, spec-driven-development, planning-and-task-breakdown)
// match their prompts without the build flag. No live APIs: no model
// is called — executeServerTool('read_skill', …) is driven directly.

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
  getSkillByName,
  matchSkillsForPrompt,
} = await import('../skillsRegistry.ts');
const { executeServerTool } = await import('../geminiService.ts');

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

const ADDYOSMANI_SLUGS = [
  'idea-refine',
  'spec-driven-development',
  'planning-and-task-breakdown',
  'incremental-implementation',
  'constraint-driven-development',
  'shipping-and-launch',
] as const;

const REFERENCES: Record<string, string[]> = {
  'planning-and-task-breakdown': ['references/shared/definition-of-done.md'],
  'idea-refine': ['frameworks.md', 'refinement-criteria.md', 'examples.md'],
  'incremental-implementation': ['references/shared/definition-of-done.md'],
  'constraint-driven-development': ['references/floor-guard.md'],
  'shipping-and-launch': [
    'references/shared/definition-of-done.md',
    'references/shared/security-checklist.md',
    'references/shared/performance-checklist.md',
    'references/shared/accessibility-checklist.md',
  ],
};

await check('all 6 addyosmani SKILL.md files exist and resolve via read_skill', async () => {
  for (const slug of ADDYOSMANI_SLUGS) {
    const def = getSkillByName(slug);
    assert.ok(def, `Missing skill registry entry: ${slug}`);
    assert.strictEqual(def.category, 'addyosmani', `${slug} must be category addyosmani`);
    const out = (await executeServerTool('read_skill', { SkillName: slug })) as Record<string, unknown>;
    assert.strictEqual(out.error, undefined, `read_skill failed for ${slug}`);
    assert.strictEqual(out.fullTextIncluded, true, `Expected fullTextIncluded for ${slug}`);
    const fileOnDisk = await fs.readFile(
      path.resolve('server/agent/skills/addyosmani', slug, 'SKILL.md'), 'utf-8');
    assert.ok(fileOnDisk.length > 1000, `SKILL.md too small for ${slug}`);
    assert.ok(fileOnDisk.includes('Addy Osmani'), `${slug} must carry its upstream Source line`);
    assert.ok(fileOnDisk.includes('Adapted for Nexus'), `${slug} must carry Nexus adaptation notes`);
    for (const ref of REFERENCES[slug] ?? []) {
      const refText = await fs.readFile(
        path.resolve('server/agent/skills/addyosmani', slug, ref), 'utf-8');
      assert.ok(refText.length > 100, `Missing reference ${slug}/${ref}`);
    }
  }
});

await check('BUILD_FIX_ONLY_SKILLS gates the 3 execution-phase skills', () => {
  for (const name of ['incremental-implementation', 'constraint-driven-development', 'shipping-and-launch']) {
    assert.ok(BUILD_FIX_ONLY_SKILLS.has(name), `${name} must be build/fix-only`);
  }
  for (const name of ['idea-refine', 'spec-driven-development', 'planning-and-task-breakdown']) {
    assert.ok(!BUILD_FIX_ONLY_SKILLS.has(name), `${name} must NOT be build/fix-only`);
  }

  const chatPrompt = 'explain incremental implementation thin slices and constraint-driven development quality bar and shipping-and-launch rollback plan';
  const plainChatMatched = matchSkillsForPrompt(chatPrompt, 5, { isBuildOrFix: false }).map((s) => s.name);
  for (const name of ['incremental-implementation', 'constraint-driven-development', 'shipping-and-launch']) {
    assert.ok(!plainChatMatched.includes(name), `${name} must NOT auto-load on plain chat`);
  }

  const incrementalMatched = matchSkillsForPrompt(
    'build this feature incrementally in thin slices',
    3,
    { isBuildOrFix: true },
  ).map((s) => s.name);
  assert.ok(incrementalMatched.includes('incremental-implementation'),
    `Expected incremental-implementation on build turn, got: ${incrementalMatched.join(', ')}`);

  const constraintMatched = matchSkillsForPrompt(
    'set up constraints and a quality bar for this project',
    3,
    { isBuildOrFix: true },
  ).map((s) => s.name);
  assert.ok(constraintMatched.includes('constraint-driven-development'),
    `Expected constraint-driven-development on build turn, got: ${constraintMatched.join(', ')}`);

  const shippingMatched = matchSkillsForPrompt(
    'prepare a pre-launch checklist and rollback plan to ship to production',
    3,
    { isBuildOrFix: true },
  ).map((s) => s.name);
  assert.ok(shippingMatched.includes('shipping-and-launch'),
    `Expected shipping-and-launch on build turn, got: ${shippingMatched.join(', ')}`);
});

await check('front-of-pipeline skills match their prompts', () => {
  const ideaMatched = matchSkillsForPrompt('help me refine this idea for a shop app', 5).map((s) => s.name);
  assert.ok(ideaMatched.includes('idea-refine'),
    `Expected idea-refine, got: ${ideaMatched.join(', ')}`);

  const specMatched = matchSkillsForPrompt(
    'write a spec before coding this feature',
    5,
    { isBuildOrFix: true },
  ).map((s) => s.name);
  assert.ok(specMatched.includes('spec-driven-development'),
    `Expected spec-driven-development, got: ${specMatched.join(', ')}`);

  const planningMatched = matchSkillsForPrompt(
    'break this spec into tasks with acceptance criteria and a task breakdown',
    5,
    { isBuildOrFix: true },
  ).map((s) => s.name);
  assert.ok(planningMatched.includes('planning-and-task-breakdown'),
    `Expected planning-and-task-breakdown, got: ${planningMatched.join(', ')}`);
});

console.log(`test-addyosmani-skills: ${String(total - failures.length)}/${String(total)} checks passed`);
if (failures.length > 0) {
  for (const f of failures) console.error(`  FAIL: ${f}`);
  process.exit(1);
}
