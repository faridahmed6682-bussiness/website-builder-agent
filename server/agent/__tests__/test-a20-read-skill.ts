// read_skill inlining + inexact-name errors (A20 M56 + H25, repo cwd).
//
// Run: npx tsx server/agent/__tests__/test-a20-read-skill.ts
// Exit 0 on pass, non-zero on failure.
//
// This file runs in the REPO cwd (not a temp dir) because the SKILL.md
// files it inlines live under server/agent/skills/. No live APIs: no
// model is called — executeServerTool('read_skill', …) is driven
// directly.
//
// Covers: M56 — read_skill returns the referenced SKILL.md content
// inlined (fullTextIncluded, capped), and a skill whose pointer cannot
// be read gains an explicit STOP first line instead of a bare stub.
// H25 — an inexact name returns an error listing close matches instead
// of the wrong skill.

import assert from 'node:assert';

process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYONE';
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;
delete process.env.GEMINI_API_KEY;
process.env.FREE_LLM_API_ROUTING = 'off';

const { executeServerTool, inlineSkillFullText } = await import('../geminiService.ts');
const { getSkillByName } = await import('../skillsRegistry.ts');

const failures: string[] = [];
let checks = 0;

async function check(name: string, fn: () => Promise<void> | void): Promise<void> {
  checks += 1;
  try {
    await fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

await check('M56: read_skill inlines the referenced SKILL.md', async () => {
  // 'using-superpowers' is a stub skill pointing at a real SKILL.md.
  const skill = getSkillByName('using-superpowers');
  assert.ok(skill, 'using-superpowers must exist');
  const out = await executeServerTool('read_skill', { SkillName: 'using-superpowers' });
  assert.ok(isRecord(out), 'read_skill must return an object');
  assert.strictEqual(out.fullTextIncluded, true);
  assert.ok(typeof out.fullTextSource === 'string' && out.fullTextSource.endsWith('SKILL.md'));
  const text = typeof out.instructions === 'string' ? out.instructions : '';
  assert.ok(text.length > (skill.instructions.length || 0), 'inlined instructions must be longer than the stub');
  assert.ok(text.includes('Full skill text (inlined server-side'), 'inlined text must be marked as inlined');
});

await check('M56: a hand-written skill with no pointer returns as-is', async () => {
  const out = await executeServerTool('read_skill', { SkillName: 'frontend-design' });
  assert.ok(isRecord(out));
  assert.strictEqual(out.fullTextIncluded, false);
  assert.strictEqual(out.name, 'frontend-design');
});

await check('M56: an unreadable pointer becomes a STOP first line, not a bare stub', async () => {
  const stub = {
    name: 'fake-stub',
    category: 'workflow',
    description: 'fake',
    triggers: [],
    instructions: '# Fake Stub\n1. Do the thing.\n5. Full verbatim text: server/agent/skills/superpowers/no-such-skill/SKILL.md — read it.',
  } as never;
  const out = await inlineSkillFullText(stub);
  assert.strictEqual(out.fullTextIncluded, false);
  assert.ok(out.instructions.startsWith('STOP —'), 'stub must start with an explicit STOP instruction');
});

await check('H25: read_skill with an inexact name errors with close matches', async () => {
  const out = await executeServerTool('read_skill', { SkillName: 'frontend' });
  assert.ok(isRecord(out));
  assert.ok(typeof out.error === 'string' && out.error.includes('not found'), `expected a not-found error, got ${JSON.stringify(out)}`);
  assert.ok(Array.isArray(out.closeMatches) && (out.closeMatches as unknown[]).includes('frontend-design'), 'error must list frontend-design as a close match');
  assert.ok(Array.isArray(out.closeMatches) && (out.closeMatches as unknown[]).includes('frontend-developer'), 'error must list frontend-developer as a close match');
});

await check('H25: read_skill with an exact name still works', async () => {
  const out = await executeServerTool('read_skill', { SkillName: 'frontend-design' });
  assert.ok(isRecord(out));
  assert.strictEqual(out.name, 'frontend-design');
  assert.strictEqual(out.error, undefined);
});

await check('R2-P1-S15-L2: read_skill strips YAML frontmatter (no disable-model-invocation)', async () => {
  // The six pocock SKILL.md files open with a frontmatter block carrying
  // `disable-model-invocation: true` (Claude Code: "the model must not
  // invoke this skill"). Nexus DOES model-invoke them, so inlining the
  // line verbatim contradicts what Nexus just did — inlineSkillFullText
  // strips the whole frontmatter block instead.
  for (const slug of ['grill-with-docs', 'implement-spec', 'implement', 'improve-codebase-architecture', 'to-spec', 'to-tickets']) {
    const out = await executeServerTool('read_skill', { SkillName: `pocock-${slug}` });
    assert.ok(isRecord(out), `read_skill must return an object for pocock-${slug}`);
    assert.strictEqual(out.fullTextIncluded, true, `Expected fullTextIncluded for pocock-${slug}`);
    const text = typeof out.instructions === 'string' ? out.instructions : '';
    assert.ok(!text.includes('disable-model-invocation'),
      `pocock-${slug} inlined text must not carry disable-model-invocation`);
    assert.ok(!text.includes('---\nname: '),
      `pocock-${slug} inlined text must not carry the raw frontmatter block`);
  }
});

if (failures.length > 0) {
  console.error(`a20-read-skill: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`a20-read-skill: all ${String(checks)} checks passed`);
