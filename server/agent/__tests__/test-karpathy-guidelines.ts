import assert from 'node:assert';

process.env.GEMINI_API_KEYS = 'AIzaFAKEKEYONE';
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.OPENROUTER_API_KEY;
process.env.FREE_LLM_API_ROUTING = 'off';

const { KARPATHY_GUIDELINES } = await import('../karpathyGuidelines.ts');
const { CODER_SYSTEM } = await import('../parallelBuild.ts');
const { ANTIGRAVITY_SYSTEM_PROMPT } = await import('../antigravityCoder.ts');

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

await check('all four Karpathy principles are present in the shared guidelines', () => {
  const lower = KARPATHY_GUIDELINES.toLowerCase();
  assert.ok(lower.includes('think before coding'), 'missing principle 1: Think Before Coding');
  assert.ok(lower.includes('simplicity first'), 'missing principle 2: Simplicity First');
  assert.ok(lower.includes('surgical changes'), 'missing principle 3: Surgical Changes');
  assert.ok(lower.includes('goal-driven execution'), 'missing principle 4: Goal-Driven Execution');
});

await check('chat coder prompt (CODER_SYSTEM) carries the Karpathy block verbatim', () => {
  assert.ok(
    CODER_SYSTEM.includes(KARPATHY_GUIDELINES),
    'CODER_SYSTEM must include the shared Karpathy block verbatim',
  );
});

await check('Antigravity coder prompt carries the same Karpathy block verbatim', () => {
  assert.ok(
    ANTIGRAVITY_SYSTEM_PROMPT.includes(KARPATHY_GUIDELINES),
    'ANTIGRAVITY_SYSTEM_PROMPT must include the shared Karpathy block verbatim',
  );
});

await check('both coder prompts carry an identical Karpathy block (no engine drift)', () => {
  const marker = 'Coding guidelines (Karpathy';
  const coderIdx = CODER_SYSTEM.indexOf(marker);
  const antigravityIdx = ANTIGRAVITY_SYSTEM_PROMPT.indexOf(marker);
  assert.ok(coderIdx >= 0, 'Karpathy block missing from CODER_SYSTEM');
  assert.ok(antigravityIdx >= 0, 'Karpathy block missing from ANTIGRAVITY_SYSTEM_PROMPT');
  assert.strictEqual(
    CODER_SYSTEM.slice(coderIdx),
    ANTIGRAVITY_SYSTEM_PROMPT.slice(antigravityIdx),
    'Karpathy block must be identical in both coder prompts',
  );
});

await check('security non-negotiable is not relaxed by the guidelines', () => {
  assert.ok(
    CODER_SYSTEM.toLowerCase().includes('never cut validation, auth, or escaping to save tokens'),
    'CODER_SYSTEM must still carry the security rule',
  );
  assert.ok(
    ANTIGRAVITY_SYSTEM_PROMPT.toLowerCase().includes('never cut validation, auth, or escaping to save tokens'),
    'ANTIGRAVITY_SYSTEM_PROMPT must still carry the security rule',
  );
});

await check('guidelines never tell a background coder to ask the user (it cannot)', () => {
  const lower = KARPATHY_GUIDELINES.toLowerCase();
  assert.ok(!lower.includes('ask the user'), 'coders never talk to the user');
  assert.ok(!lower.includes('ask for clarification'), 'coders cannot ask for clarification');
});

console.log(`test-karpathy-guidelines: ${String(total - failures.length)}/${String(total)} checks passed`);
if (failures.length > 0) {
  for (const f of failures) console.error(`  FAIL: ${f}`);
  process.exit(1);
}
