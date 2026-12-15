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
const envExample = await fs.readFile(path.resolve(process.cwd(), '.env.example'), 'utf-8');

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
  assert.ok(renderYaml.includes('startCommand: node --max-old-space-size=256 --max-semi-space-size=8 dist-server/server.js'), 'render.yaml must start heap-capped plain node on dist-server/server.js');
  assert.ok(readme.includes('Start: `node --max-old-space-size=256 --max-semi-space-size=8 dist-server/server.js`'), 'README Render steps must say the heap-capped Start command');
  assert.ok(readme.toLowerCase().includes('must match `render.yaml`'), 'README must say the start command must match render.yaml');
});

check('README §4 skill-count parenthetical adds up to the live total (R2-P1-S30-L2)', () => {
  // 649 after the import batches + 12 Pocock + 6 Addy Osmani + ponytail
  // + nonhuman + shadcn-admin-dashboard + 4 official Gemini = 674. The
  // old parenthetical
  // read 649 + 6 = 655 and never named the top-3 batches.
  assert.ok(readme.includes('649 after the Nexus-hi registry, the 5 new skills'), 'README §4 must anchor 649 AFTER the 5 new skills and import batches (R2-P2-S30-L1)');
  assert.ok(!readme.includes('649 after the Nexus-hi registry + 5'), 'README §4 must not double-count the 5 new skills on top of 649 (R2-P2-S30-L1)');
  assert.strictEqual(649 + 12 + 6 + 1 + 1 + 1 + 4, skills, 'README §4 composition must arithmetically sum to the live skill count');
  assert.ok(readme.includes('12 Pocock'), 'README §4 must name the 12 Pocock skills');
  assert.ok(readme.includes('6 Addy Osmani'), 'README §4 must name the 6 Addy Osmani skills');
  assert.ok(readme.includes('`ponytail` + `nonhuman`'), 'README §4 must name ponytail + nonhuman');
  assert.ok(readme.includes('4 official Gemini skills'), 'README §4 must name the 4 official Gemini skills');
  assert.ok(readme.includes('= 674'), 'README §4 must close the composition at = 674');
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

check('durability env vars declared on every deploy surface (R2-P2-S30-M1)', () => {
  // SERVER_AUTH_TOKEN / KEY_POOL_ENCRYPTION_KEY / VITE_FIREBASE_* were
  // each missing from at least one of render.yaml / .env.example /
  // README §2, so a fresh deploy following the repo silently lost
  // pairing durability, pool-key durability, or Google sign-in.
  const vars = [
    'SERVER_AUTH_TOKEN',
    'KEY_POOL_ENCRYPTION_KEY',
    'VITE_FIREBASE_API_KEY',
    'VITE_FIREBASE_AUTH_DOMAIN',
    'VITE_FIREBASE_PROJECT_ID',
    'VITE_FIREBASE_APP_ID',
  ];
  for (const v of vars) {
    assert.ok(renderYaml.includes(`- key: ${v}`), `render.yaml must declare ${v} so a Blueprint deploy prompts for it`);
    assert.ok(envExample.includes(`${v}=`), `.env.example must declare ${v}`);
    assert.ok(readme.includes(`\`${v}\``), `README §2 must document ${v}`);
  }
  assert.ok(readme.includes('**Build-time**'), 'README §2 must flag the VITE_FIREBASE_* vars as build-time');
});

check('README §9 Part A known limit is not stale (R2-P2-S30-L2)', () => {
  assert.ok(!readme.includes('currently fails on some repos'), 'README §9 must not call the shipped clone fix broken');
  assert.ok(!readme.includes('clone step is being fixed separately'), 'README §9 must not say the clone fix is still in flight');
  assert.ok(readme.includes('clone auth fix'), 'README §9 must state the clone auth fix shipped');
  assert.ok(readme.includes('live proof'), 'README §9 must keep the honest pending live-proof note');
});

check('FIREBASE_CONFIG_ENCRYPTION_KEY_PREVIOUS declared on every deploy surface (R2-P3-S30-L2)', () => {
  // The rotation escape hatch (decrypt under the old env key, re-encrypt
  // on read) is useless if no deploy surface mentions it: an operator
  // rotating FIREBASE_CONFIG_ENCRYPTION_KEY per the docs would orphan
  // the stored Firebase config.
  const v = 'FIREBASE_CONFIG_ENCRYPTION_KEY_PREVIOUS';
  assert.ok(renderYaml.includes(`- key: ${v}`), `render.yaml must declare ${v} (sync: false)`);
  assert.ok(envExample.includes(`${v}=`), `.env.example must declare ${v}`);
  assert.ok(readme.includes(`\`${v}\``), `README \u00a72 must document ${v}`);
  assert.ok(readme.includes('rotation-only'), 'README must flag the previous key as rotation-only');
});

check('README \u00a716 suite description names verify-templates-step11 (R2-P3-S30-L4)', () => {
  // npm test runs scripts/verify-templates-step11.ts explicitly (it is
  // not a *-proof.mts), so \u00a716 must list it or readers undercount the
  // suite gates by one.
  assert.ok(readme.includes('scripts/verify-templates-step11.ts'), 'README \u00a716 must name scripts/verify-templates-step11.ts as part of npm test');
});

check('README \u00a718 documents the two-service split without claiming live proof (RAM B3)', () => {
  // The split env names must be declared in render.yaml and documented in
  // README \u00a72/\u00a718 (names only), the worker start/health paths must be
  // stated, and the safety-critical operator steps (Auto Sync off +
  // manual-sync diff check before Blueprint adopt, shared 750h, no
  // keep-alive, rollback = unset WORKER_URL) must not be edited away.
  for (const v of ['SERVICE_ROLE', 'WORKER_URL', 'WORKER_SHARED_SECRET']) {
    assert.ok(renderYaml.includes(`- key: ${v}`), `render.yaml must declare ${v}`);
    assert.ok(readme.includes(`\`${v}\``), `README must document ${v} (names only)`);
  }
  assert.ok(readme.includes('## 18. Two-service deployment'), 'README must carry \u00a718');
  assert.ok(readme.includes('dist-server/worker.js'), 'README \u00a718 must state the worker start command');
  assert.ok(readme.includes('/internal/health'), 'README \u00a718 must state the worker health path');
  assert.ok(readme.includes('Turn Auto Sync OFF'), 'README \u00a718 must warn to turn Blueprint Auto Sync off before the adopt sync');
  assert.ok(readme.includes('manual sync and read the diff'), 'README \u00a718 must require the manual-sync diff check');
  assert.ok(readme.includes('750 free instance-hours/month are **shared**'), 'README \u00a718 must state the shared 750h pool');
  assert.ok(readme.includes('No keep-alive pingers'), 'README \u00a718 must forbid keep-alive pingers');
  assert.ok(readme.includes('unset `WORKER_URL` on the API service'), 'README \u00a718 rollback must be unset WORKER_URL');
  assert.ok(readme.includes('not**\n> a claim that the split has been live-verified'), 'README \u00a718 must not claim live proof');
  // Contradictory one-service / keep-alive lines from before the split.
  for (const stale of ['No second service to deploy.', '`render.yaml` (one service)', 'need a keep-alive']) {
    assert.ok(!readme.includes(stale), `README must not still say "${stale}"`);
  }
});

if (failures.length > 0) {
  console.error(`readme-counts: ${String(failures.length)}/${String(checks)} checks failed:`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`readme-counts: all ${String(checks)} checks passed (skills=${String(skills)} tools=${String(tools)} core=${String(core)})`);
