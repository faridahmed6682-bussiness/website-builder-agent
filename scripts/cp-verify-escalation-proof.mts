// Slice 8d (VERIFY-GATED ESCALATION, FORMALISED) proof — stubs ONLY,
// no real API keys, no network.
// Run: npx tsx scripts/cp-verify-escalation-proof.mts
// Proves:
//  1. The decision rule: 1st verify failure -> cheap retry on the cheap
//     chain; 2nd failure -> escalate the coder to the OpenRouter :free
//     model (never Hydrogen — R1 C1, user order 2026-12-02); 3rd failure
//     -> STAYS escalated (VER-M1, 2026-12-05: the promised "max 3 repair
//     rounds" is real on the pure verify-failure path); 4th+ ->
//     give up and report honestly. The 4th failure is observed by the
//     post-loop final check (R2 N4) — the repair hooks are capped at 3,
//     so finalCheckGiveUpDecision fires only at 3 prior failures.
//  2. The repair prompt carries ONLY the failing-test output (the
//     verification brief) plus the round marker — never re-sent history
//     or the plan — in both the cheap and the escalated variant.
//  3. The escalated variant is marked ESCALATED and fires on the
//     2nd and 3rd failures (repair rounds 2/3 and 3/3).
//  4. MAX_VERIFY_CHEAP_RETRIES is 2 (the loops alias MAX_REPAIR_ROUNDS
//     to it, so the rule and the loop budget cannot drift apart).
//  5. The escalation log line names session, failure count, step and chain.
// What this proof does NOT cover (stated plainly): the live model switch
// itself — the OpenAI loop switches in place only for OpenRouter /
// FreeLLMAPI keys (the only keys there that can serve an OpenRouter id),
// the Gemini loop carries the switch (no mid-turn switch exists there),
// and the reviewer staying cheap after an escalation lives in the loop
// code, not in this pure module. Those need a live build turn to observe.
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
const ISOLATED_CWD = await fs.mkdtemp(path.join(os.tmpdir(), 'cp-verify-escalation-proof-'));
process.chdir(ISOLATED_CWD);
assert.ok(ISOLATED_CWD.startsWith(os.tmpdir()), `isolated cwd must be under tmpdir, got ${ISOLATED_CWD}`);
assert.notEqual(process.cwd(), REPO_ROOT, 'proof must not run from the repo root (data/ contamination)');


const {
  MAX_VERIFY_CHEAP_RETRIES,
  REPAIR_CONFIG_GUARDRAIL,
  escalationDecision,
  finalCheckGiveUpDecision,
  verifyRepairPrompt,
  escalationLogLine,
} = await import('../server/agent/verifyEscalation.ts');

// --- 1. The decision rule -----------------------------------------------------
assert.equal(MAX_VERIFY_CHEAP_RETRIES, 2, 'two cheap repair rounds, then escalation');
assert.deepEqual(
  escalationDecision(1),
  { step: 'cheap-retry', coderChain: 'cheap', reason: 'first verify failure — cheap retry with the failing-test output only' },
  '1st failure: cheap retry',
);
assert.deepEqual(
  escalationDecision(0),
  { step: 'cheap-retry', coderChain: 'cheap', reason: 'first verify failure — cheap retry with the failing-test output only' },
  '0 failures: cheap retry (defensive)',
);
assert.deepEqual(
  escalationDecision(2),
  { step: 'escalate-openrouter', coderChain: 'openrouter', reason: 'verify failed twice — coder escalates to the OpenRouter :free model' },
  '2nd failure: escalate to the OpenRouter :free model',
);
// VER-M1: the 3rd failure stays escalated — the 3rd repair round
// dispatches, so "max 3 rounds" is real on the pure verify path.
assert.deepEqual(
  escalationDecision(3),
  { step: 'escalate-openrouter', coderChain: 'openrouter', reason: 'verify failed 3 times — coder escalates to the OpenRouter :free model' },
  '3rd failure: still escalated (3rd repair round dispatches)',
);
const giveUp = escalationDecision(4);
assert.equal(giveUp.step, 'give-up', '4th failure: give up');
assert.equal(giveUp.coderChain, 'openrouter', 'give-up keeps the openrouter chain named (no more rounds to run)');
assert.match(giveUp.reason, /report honestly/, 'give-up reason says so');

// --- 1b. Final-check give-up: reachable only at 3 prior failures (R2 N4) ---
assert.equal(finalCheckGiveUpDecision(0), null, '0 prior failures: a final-check failure is not a give-up (a cheap retry would be the lie — no round follows)');
assert.equal(finalCheckGiveUpDecision(1), null, '1 prior failure: a final-check failure is not a give-up');
assert.equal(finalCheckGiveUpDecision(2), null, '2 prior failures: a final-check failure is the 3rd, which still repairs');
const finalGiveUp = finalCheckGiveUpDecision(3);
assert.ok(finalGiveUp, '3 prior failures: the final-check failure IS the give-up (4th failure)');
assert.equal(finalGiveUp.step, 'give-up', 'final-check give-up step');
assert.match(finalGiveUp.reason, /report honestly/, 'final-check give-up reason says so');

// --- 2. Repair prompt: failing-test output ONLY --------------------------------
// F1 (shop repair loop, 2026-12-06): the prompt now also carries the
// REPAIR_CONFIG_GUARDRAIL — the live shop build failed with 25 TS type
// errors and the agent "fixed" it by rewriting tsconfig.json three
// times. The guardrail sentence is part of the exact prompt text now,
// not an extra; the prompt still carries ONLY the brief + fix
// instruction + guardrail (no plan/history). This expectation was
// updated at integration (the F1 slice missed this proof file).
const brief = 'broken asset: /projects/x/app.js (HTTP 404)\ninline script #0 JS syntax error: Unexpected token';
const cheap = verifyRepairPrompt(brief, 1, 2, false);
assert.equal(
  cheap,
  '[BUILD VERIFICATION FAILED — repair round 1/2]:\n- broken asset: /projects/x/app.js (HTTP 404)\ninline script #0 JS syntax error: Unexpected token\nFix every issue above in the workspace files with the file tools, then stop. Do not narrate the fix, just do it. ' + REPAIR_CONFIG_GUARDRAIL,
  'cheap repair prompt is exactly marker + brief + fix instruction + config guardrail',
);
assert.ok(!cheap.includes('ESCALATED'), 'cheap variant is not marked escalated');
assert.ok(!cheap.includes('PLAN.md') && !cheap.includes('ARCHITECTURE'), 'prompt carries no plan/history — brief only');
assert.ok(cheap.includes('Do NOT edit tsconfig.json'), 'cheap prompt carries the F1 config-edit guardrail');

// --- 3. Escalated variant -------------------------------------------------------
const escalated = verifyRepairPrompt(brief, 2, 2, true);
assert.ok(escalated.includes('repair round 2/2 — ESCALATED REPAIR (verify failed twice)'), 'escalated marker on round 2');
assert.ok(escalated.includes(brief), 'escalated prompt still carries the failing output only');
assert.ok(escalated.endsWith(REPAIR_CONFIG_GUARDRAIL), 'escalated prompt ends with the F1 config guardrail (after the same fix instruction)');

// --- 4. Decision + prompt agree --------------------------------------------------
for (const failures of [1, 2]) {
  const d = escalationDecision(failures);
  const p = verifyRepairPrompt(brief, failures, MAX_VERIFY_CHEAP_RETRIES, d.step === 'escalate-openrouter');
  assert.equal(p.includes('ESCALATED'), failures === 2, `failures=${String(failures)} escalates the prompt iff the decision says so`);
}

// --- 5. Log line ------------------------------------------------------------------
const line = escalationLogLine('session-esc-1', 2, escalationDecision(2));
assert.equal(
  line,
  '[verify-escalation] session=session-esc-1 verifyFailures=2 step=escalate-openrouter coderChain=openrouter — verify failed twice — coder escalates to the OpenRouter :free model',
  'log line names session, count, step and chain',
);
assert.match(escalationLogLine(undefined, 1, escalationDecision(1)), /session=unknown/, 'missing session reads unknown, never crashes');

console.log('cp-verify-escalation-proof: all checks passed (6 groups, stubs only — the live switch/park behaviour needs a real build turn to observe).');
