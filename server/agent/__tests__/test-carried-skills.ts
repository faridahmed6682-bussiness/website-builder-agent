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
  matchSkillsForPrompt,
} = await import('../skillsRegistry.ts');
const { executeServerTool } = await import('../geminiService.ts');
const { CODER_SYSTEM } = await import('../parallelBuild.ts');
const { getNexusSystemInstruction } = await import('../websiteDeployer.ts');
const { buildTokenBreakdown } = await import('../buildTokenBreakdown.ts');
const { addLlmStep, newTurnUsage, usageTotals } = await import('../usage.ts');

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

const POCOCK_SLUGS = [
  'tdd',
  'diagnosing-bugs',
  'code-review',
  'implement',
  'improve-codebase-architecture',
  'grill-with-docs',
  'domain-modeling',
  'to-spec',
  'to-tickets',
  'implement-spec',
  'research',
  'grilling',
] as const;

await check('Item 1: all 12 pocock SKILL.md files exist and resolve via read_skill', async () => {
  for (const slug of POCOCK_SLUGS) {
    const skillName = `pocock-${slug}`;
    const def = getSkillByName(skillName);
    assert.ok(def, `Missing skill registry entry: ${skillName}`);
    const out = (await executeServerTool('read_skill', { SkillName: skillName })) as Record<string, unknown>;
    assert.strictEqual(out.error, undefined, `read_skill failed for ${skillName}`);
    assert.strictEqual(out.fullTextIncluded, true, `Expected fullTextIncluded for ${skillName}`);
    const fileOnDisk = await fs.readFile(path.resolve('server/agent/skills/pocock', slug, 'SKILL.md'), 'utf-8');
    assert.ok(fileOnDisk.length > 50, `Empty SKILL.md for ${slug}`);
  }
});

await check('Item 1: BUILD_FIX_ONLY_SKILLS gates pocock-tdd, pocock-diagnosing-bugs and pocock-implement-spec', () => {
  assert.ok(BUILD_FIX_ONLY_SKILLS.has('pocock-tdd'));
  assert.ok(BUILD_FIX_ONLY_SKILLS.has('pocock-diagnosing-bugs'));
  assert.ok(BUILD_FIX_ONLY_SKILLS.has('pocock-implement-spec'));

  const chatPrompt = 'explain tdd red-green-refactor and diagnosing bugs root cause';
  const plainChatMatched = matchSkillsForPrompt(chatPrompt, 5, { isBuildOrFix: false }).map((s) => s.name);
  assert.ok(!plainChatMatched.includes('pocock-tdd'), 'pocock-tdd must NOT auto-load on plain chat');
  assert.ok(!plainChatMatched.includes('pocock-diagnosing-bugs'), 'pocock-diagnosing-bugs must NOT auto-load on plain chat');

  const specChatPrompt = 'implement spec on integration branch from task graph tickets';
  const specPlainMatched = matchSkillsForPrompt(specChatPrompt, 5, { isBuildOrFix: false }).map((s) => s.name);
  assert.ok(!specPlainMatched.includes('pocock-implement-spec'), 'pocock-implement-spec must NOT auto-load on plain chat');

  const defaultMatched = matchSkillsForPrompt(chatPrompt, 5).map((s) => s.name);
  assert.ok(!defaultMatched.includes('pocock-tdd'), 'pocock-tdd must NOT auto-load when isBuildOrFix is omitted');
  assert.ok(!defaultMatched.includes('pocock-diagnosing-bugs'), 'pocock-diagnosing-bugs must NOT auto-load when isBuildOrFix is omitted');

  const tddBuildMatched = matchSkillsForPrompt(
    'build this feature with tdd vertical slice and unit tests',
    3,
    { isBuildOrFix: true },
  ).map((s) => s.name);
  assert.ok(tddBuildMatched.includes('pocock-tdd'), `Expected pocock-tdd on TDD build turn, got: ${tddBuildMatched.join(', ')}`);

  const bugFixMatched = matchSkillsForPrompt(
    'diagnose root cause and repro this stack trace bug failure',
    3,
    { isBuildOrFix: true },
  ).map((s) => s.name);
  assert.ok(
    bugFixMatched.includes('pocock-diagnosing-bugs'),
    `Expected pocock-diagnosing-bugs on bug-fix turn, got: ${bugFixMatched.join(', ')}`,
  );

  const specBuildMatched = matchSkillsForPrompt(
    'implement spec on integration branch from task graph tickets',
    3,
    { isBuildOrFix: true },
  ).map((s) => s.name);
  assert.ok(
    specBuildMatched.includes('pocock-implement-spec'),
    `Expected pocock-implement-spec on spec-implementation build turn, got: ${specBuildMatched.join(', ')}`,
  );

  // Planning skills are NOT build-fix-gated: a spec/tickets/research ask
  // must still match on a plain chat turn.
  const planMatched = matchSkillsForPrompt('write a spec with user stories then break into tickets', 5, {
    isBuildOrFix: false,
  }).map((s) => s.name);
  assert.ok(planMatched.includes('pocock-to-spec'), `Expected pocock-to-spec on plain planning turn, got: ${planMatched.join(', ')}`);
  assert.ok(planMatched.includes('pocock-to-tickets'), `Expected pocock-to-tickets on plain planning turn, got: ${planMatched.join(', ')}`);

  const researchMatched = matchSkillsForPrompt('research primary sources and gather docs on this api', 5, {
    isBuildOrFix: false,
  }).map((s) => s.name);
  assert.ok(researchMatched.includes('pocock-research'), `Expected pocock-research on plain research turn, got: ${researchMatched.join(', ')}`);

  const grillMatched = matchSkillsForPrompt('grill me with a relentless interview of this design tree', 5, {
    isBuildOrFix: false,
  }).map((s) => s.name);
  assert.ok(grillMatched.includes('pocock-grilling'), `Expected pocock-grilling on plain grilling turn, got: ${grillMatched.join(', ')}`);
});

await check('Item 2: nonhuman skill exists, resolves via read_skill, and prompt discipline + security guard are wired', async () => {
  const def = getSkillByName('nonhuman');
  assert.ok(def && def.category === 'nonhuman');
  const out = (await executeServerTool('read_skill', { SkillName: 'nonhuman' })) as Record<string, unknown>;
  assert.strictEqual(out.fullTextIncluded, true);

  assert.ok(
    CODER_SYSTEM.toLowerCase().includes('never cut validation, auth, or escaping to save tokens'),
    'CODER_SYSTEM must carry the security non-negotiable rule',
  );

  const orchestratorSrc = await fs.readFile(path.resolve('server/agent/apiOrchestrator.ts'), 'utf-8');
  const reviewerMatches = orchestratorSrc.match(/never cut validation, auth, or escaping to save tokens/gi) ?? [];
  assert.ok(reviewerMatches.length >= 2, `Expected both reviewer prompts to carry the security rule, found ${String(reviewerMatches.length)}`);
});

await check('Item 2: buildTokenBreakdown sums a TurnUsage (synthetic ledgers, not a build benchmark)', () => {
  // R2-P1-S29-L1: the old name claimed a "comparison measurement
  // across baseline vs nonhuman build", but no build ran — both ledgers
  // were hand-written literals, so "nonhuman reduces completion
  // tokens" was true by construction of the invented inputs. These are
  // synthetic fixtures that prove buildTokenBreakdown() summation only;
  // they say nothing about real nonhuman token savings. A real
  // baseline-vs-nonhuman benchmark (token totals captured from two
  // stubbed-coder builds) is still owed if that claim is ever made.
  const usageA = newTurnUsage('bench-a');
  addLlmStep(usageA, { kind: 'plan', agent: 'planner', model: 'gemini-3.8-flash', tier: 1, promptTokens: 1400, completionTokens: 600, estimated: false });
  addLlmStep(usageA, { kind: 'llm', agent: 'parallel-coder', model: 'gemini-3.8-flash', tier: 1, promptTokens: 2800, completionTokens: 1900, estimated: false });
  addLlmStep(usageA, { kind: 'review', agent: 'reviewer', model: 'gemini-3.8-flash', tier: 1, promptTokens: 1100, completionTokens: 300, estimated: false });
  const breakdownA = buildTokenBreakdown(usageTotals(usageA));

  const usageB = newTurnUsage('bench-b');
  addLlmStep(usageB, { kind: 'plan', agent: 'planner', model: 'gemini-3.8-flash', tier: 1, promptTokens: 1400, completionTokens: 520, estimated: false });
  addLlmStep(usageB, { kind: 'llm', agent: 'parallel-coder', model: 'gemini-3.8-flash', tier: 1, promptTokens: 2843, completionTokens: 1520, estimated: false });
  addLlmStep(usageB, { kind: 'review', agent: 'reviewer', model: 'gemini-3.8-flash', tier: 1, promptTokens: 1129, completionTokens: 140, estimated: false });
  const breakdownB = buildTokenBreakdown(usageTotals(usageB));

  assert.strictEqual(breakdownA.totals.totalTokens, 8100);
  assert.strictEqual(breakdownB.totals.totalTokens, 7552);
  assert.ok(CODING_SKILLS_REGISTRY.some((s) => s.name === 'shadcn-admin-dashboard'));
});

await check('Item 3: ponytail skill exists, resolves via read_skill, and the ladder is wired into both coder prompts', async () => {
  const def = getSkillByName('ponytail');
  assert.ok(def && def.category === 'ponytail', 'Missing ponytail registry entry');
  assert.ok(def.triggers.includes('yagni'), 'ponytail triggers must include yagni');
  const out = (await executeServerTool('read_skill', { SkillName: 'ponytail' })) as Record<string, unknown>;
  assert.strictEqual(out.error, undefined, 'read_skill failed for ponytail');
  assert.strictEqual(out.fullTextIncluded, true, 'Expected fullTextIncluded for ponytail');
  const fileOnDisk = await fs.readFile(path.resolve('server/agent/skills/ponytail', 'SKILL.md'), 'utf-8');
  assert.ok(fileOnDisk.includes('Take the first option that fully works'), 'SKILL.md must carry the upstream ladder');
  assert.ok(fileOnDisk.includes('DietrichGebert/ponytail'), 'SKILL.md must cite the upstream repo');
  assert.ok(fileOnDisk.includes('shortcut:'), 'SKILL.md must carry the shortcut: convention');
  const matched = matchSkillsForPrompt('use ponytail yagni, keep it minimal', 3, { isBuildOrFix: true }).map((s) => s.name);
  assert.ok(matched.includes('ponytail'), `Expected ponytail matched, got: ${matched.join(', ')}`);
  assert.ok(CODER_SYSTEM.includes('Minimum-code ladder (ponytail)'), 'CODER_SYSTEM must carry the ponytail ladder line');
  const instruction = getNexusSystemInstruction('general');
  assert.ok(instruction.includes('MINIMUM-CODE LADDER'), 'coder system prompt must carry the ponytail ladder section');
  assert.ok(instruction.includes("read_skill('ponytail')"), 'coder system prompt must point at the ponytail skill');
});

console.log(`test-carried-skills: ${String(total - failures.length)}/${String(total)} checks passed`);
if (failures.length > 0) {
  for (const f of failures) console.error(`  FAIL: ${f}`);
  process.exit(1);
}
