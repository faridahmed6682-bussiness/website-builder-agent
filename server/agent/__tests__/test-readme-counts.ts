// README / metadata counts must match the live registry (A20 H45/H46/M93/L111).
//
// Run: npx tsx server/agent/__tests__/test-readme-counts.ts
// Exit 0 on pass, non-zero on failure.
//
// The README used to say "34 skills / 98 tools" while the registry held
// 649 skills and 118 tools (100 in the model-facing allow-list). These
// numbers drift every time a skill batch lands or the tool list grows,
// so this test reads them from the live registry and fails when the
// README (or metadata.json, or index.html) still carries the old
// numbers — update the doc, not the test. The pinned seed order in README §6 is checked
// against the llmClient seeds, and the Render start command against
// render.yaml (Blueprint is the source of truth).

import assert from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';

process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYONE';
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.OPENROUTER_API_KEY;
delete process.env.FREE_LLM_API_URL;
delete process.env.FREE_LLM_API_KEY;
delete process.env.GEMINI_API_KEY;
process.env.FREE_LLM_API_ROUTING = 'off';

const { CODING_SKILLS_REGISTRY } = await import('../skillsRegistry.ts');
const { CORE_TOOL_NAMES, serverTools } = await import('../geminiService.ts');
const { CHEAP_SEED, CODING_SEED } = await import('../llmClient.ts');

const failures: string[] = [];
let checks = 0;

function check(name: string, fn: () => void): void {
  checks += 1;
  try {
    fn();
  } catch (err) {
    failures.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const readme = await fs.readFile(path.resolve(process.cwd(), 'README.md'), 'utf-8');
const indexHtml = await fs.readFile(path.resolve(process.cwd(), 'index.html'), 'utf-8');
const metadata = JSON.parse(await fs.readFile(path.resolve(process.cwd(), 'metadata.json'), 'utf-8')) as Record<string, unknown>;
const renderYaml = await fs.readFile(path.resolve(process.cwd(), 'render.yaml'), 'utf-8');

const skills = CODING_SKILLS_REGISTRY.length;
const tools = serverTools.length;
const core = CORE_TOOL_NAMES.size;

check('live counts are sane', () => {
  assert.ok(skills >= 600, `expected 600+ skills, got ${String(skills)}`);
  assert.ok(tools >= 100, `expected 100+ serverTools, got ${String(tools)}`);
  assert.ok(core >= 90, `expected 90+ core tools, got ${String(core)}`);
});

check('README states the live skill count', () => {
  assert.ok(readme.includes(`${String(skills)} skills`), `README must say "${String(skills)} skills"`);
});

check('README states the live tool counts', () => {
  assert.ok(readme.includes(`${String(tools)} tools`), `README must say "${String(tools)} tools"`);
  assert.ok(readme.includes(`${String(core)} in the model-facing`), `README must say "${String(core)} in the model-facing allow-list"`);
});

check('README carries no stale counts (negative control)', () => {
  for (const stale of ['34 skills', '98 tools', '81 in the model-facing', '25 specialized skills', '25 Coding Skills']) {
    assert.ok(!readme.includes(stale), `README must not still say "${stale}"`);
  }
  assert.ok(!String(metadata.description).includes('25 specialized skills'), 'metadata.json must not still say 25 skills');
});

check('README carries no stale tool-family breakdown (R1 L3, regressed in R2)', () => {
  // The per-family breakdown was deleted in R1 (d062ff6) and silently
  // re-introduced by a merge; it summed to 113, not the live 118. The
  // pinned totals above are the only counts the README may carry.
  assert.ok(!readme.includes('family breakdown above'), 'README must not resurrect the stale family breakdown');
  assert.ok(!readme.includes('53 Nexus-hi tools'), 'README must not resurrect the stale 53-tool family line');
  assert.ok(!readme.includes('no longer sums to the live'), 'README must not carry the stale-breakdown disclaimer');
});

check('metadata.json states the live skill count', () => {
  assert.ok(String(metadata.description).includes(`${String(skills)} specialized skills`), `metadata.json description must say "${String(skills)} specialized skills"`);
  const caps = metadata.majorCapabilities;
  assert.ok(Array.isArray(caps) && caps.some((c) => typeof c === 'string' && c.startsWith(`${String(skills)} Coding Skills`)), 'metadata.json capabilities must carry the live skill count');
});

check('README §6 names the pinned seed order', () => {
  assert.ok(readme.includes(CHEAP_SEED[0]), `README §6 must name the cheap head ${CHEAP_SEED[0]}`);
  assert.ok(readme.includes(CODING_SEED[0]), `README §6 must name the coding head ${CODING_SEED[0]}`);
  assert.ok(readme.includes('gemini-3.8-flash'), 'README §6 must name gemini-3.8-flash (coding seed #2)');
  assert.ok(readme.includes('openai/gpt-oss-20b'), 'README §6 must name openai/gpt-oss-20b (cheap seed)');
  assert.ok(readme.includes('llmClient.ts'), 'README §6 must point at llmClient.ts as the seed source of truth');
});

check('README Render start matches render.yaml (M93)', () => {
  assert.ok(renderYaml.includes('startCommand: node dist-server/server.js'), 'render.yaml must start with node dist-server/server.js');
  assert.ok(readme.includes('Start: `node dist-server/server.js`'), 'README Render steps must say Start: node dist-server/server.js');
  assert.ok(readme.toLowerCase().includes('must match `render.yaml`'), 'README must say the start command must match render.yaml');
});

check('README §4 skill-count parenthetical adds up to the live total (R2-P1-S30-L2)', () => {
  // 649 after the import batches + 12 Pocock + 6 Addy Osmani + ponytail
  // + nonhuman + shadcn-admin-dashboard = 670. The old parenthetical
  // read 649 + 6 = 655 and never named the top-3 batches.
  assert.ok(readme.includes('649 after the Nexus-hi registry'), 'README §4 must anchor the composition at 649');
  assert.ok(readme.includes('12 Pocock'), 'README §4 must name the 12 Pocock skills');
  assert.ok(readme.includes('6 Addy Osmani'), 'README §4 must name the 6 Addy Osmani skills');
  assert.ok(readme.includes('`ponytail` + `nonhuman`'), 'README §4 must name ponytail + nonhuman');
  assert.ok(readme.includes('`shadcn-admin-dashboard` = 670'), 'README §4 must close the composition at = 670');
  assert.ok(!readme.includes('grew the registry to 649 —'), 'README §4 must not carry the old broken parenthetical');
  const noSkillMd = CODING_SKILLS_REGISTRY.filter((e) => !JSON.stringify(e).includes('SKILL.md')).length;
  assert.ok(readme.includes(`${String(noSkillMd)} registry entries have`), `README §4 must say "${String(noSkillMd)} registry entries have no SKILL.md"`);
});

check('index.html states the live skill count (R2-P1-S30-L1)', () => {
  // index.html drifted to 658 when the top-3 batches grew the registry
  // to 670 — this test never read index.html, so nothing caught it.
  assert.ok(indexHtml.includes(`${String(skills)} specialized skills`), `index.html must say "${String(skills)} specialized skills"`);
  assert.ok(!indexHtml.includes('658 specialized skills'), 'index.html must not still say 658 specialized skills');
});

check('README §9 documents the Part A draft-PR button (R2-P1-S30-L3)', () => {
  assert.ok(readme.includes('Connect repo & open draft PR (Part A)'), 'README §9 must have the Part A subsection');
  assert.ok(readme.includes('Connect repo & open draft PR'), 'README §9 must name the button');
  assert.ok(readme.includes('draft pull request'), 'README §9 must describe the draft-PR flow');
});

check('README §16 is re-dated, not the stale 2026-11-27 snapshot (L111)', () => {
  assert.ok(readme.includes('## 16. Verified vs NOT verified (2026-12-02'), '§16 must be dated 2026-12-02');
  assert.ok(!readme.includes('## 16. Verified vs NOT verified (2026-11-27'), '§16 must not still carry the 2026-11-27 date');
  assert.ok(readme.includes('npm test'), '§16 must point at npm test as the living verification record');
});

check('README §16 marks the 2026-12-10 re-checks (R2-P1-S30-L4)', () => {
  assert.ok(readme.includes('re-checked 2026-12-10'), '§16 must note the 2026-12-10 re-check');
  assert.ok(readme.includes('[re-checked 2026-12-10]'), '§16 must mark which bullets were re-checked on 2026-12-10');
  assert.ok(!readme.includes('The numbers below were true\n> on 2026-12-02'), '§16 must not still claim all numbers are the 2026-12-02 snapshot');
});

if (failures.length > 0) {
  console.error(`readme-counts: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`readme-counts: all ${String(checks)} checks passed (skills=${String(skills)} tools=${String(tools)} core=${String(core)})`);
