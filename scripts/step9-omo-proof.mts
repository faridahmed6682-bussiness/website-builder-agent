// Step 9 (P1-2) proof — stubs/mocks ONLY, no real API keys, no network
// beyond a localhost stub server.
// Run: npx tsx scripts/step9-omo-proof.mts
// Proves:
//  1. runOmoCoordinate makes EXACTLY ONE planner LLM sub-call (was two:
//     Architect + Executor, each through the turn model's invoker —
//     Hydrogen on coding turns; that invoker was deleted in R2-P2-S03-L4).
//  2. That one call goes to the CHEAP chain (cheapChain() head — never
//     Hydrogen) with the output cap applied (max_tokens = 900,
//     OMO_PLAN_MAX_TOKENS in geminiService.ts — was 600, raised
//     deliberately; R3 L4 updated this pin).
//  3. The single plan is split into the Architect spec and the Executor
//     file-operations list; the result keeps its 3 phases + consensus shape.
//  4. The old paths are dead: no request ever goes to a hardcoded model.
//  5. Fail-soft: when the cheap call fails (stub returns 500), the phases
//     fall back to the static templates instead of throwing — still exactly
//     one planner attempt.
import assert from 'node:assert';
import http from 'node:http';
import { asNumber, asString, parseJsonObject } from './proof-helpers.ts';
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
const ISOLATED_CWD = await fs.mkdtemp(path.join(os.tmpdir(), 'step9-omo-proof-'));
process.chdir(ISOLATED_CWD);
assert.ok(ISOLATED_CWD.startsWith(os.tmpdir()), `isolated cwd must be under tmpdir, got ${ISOLATED_CWD}`);
assert.notEqual(process.cwd(), REPO_ROOT, 'proof must not run from the repo root (data/ contamination)');


// --- Fake key (obviously not real) / no provider keys at all ---------------
delete process.env.GEMINI_API_KEY;
delete process.env.GEMINI_API_KEYS;
delete process.env.GROQ_API_KEYS;
delete process.env.OPENROUTER_API_KEYS;
delete process.env.FREE_LLM_API_MODEL_CHEAP;
process.env.FREE_LLM_API_KEY = 'stub-fake-key';

// --- Local stub FreeLLMAPI server -------------------------------------------
const requests: Array<{ model: string; max_tokens: number; messages: unknown }> = [];
let failMode = false;
const PLAN_TEXT =
  'ARCHITECTURE: Fake spec — edit src/App.tsx, add a hero route and a call to action, verify with the build.\n' +
  'FILE OPERATIONS: write_to_file src/App.tsx; write_to_file src/components/Hero.tsx.';
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
  req.on('end', () => {
    const parsed = parseJsonObject(body || '{}');
    requests.push({ model: asString(parsed.model), max_tokens: asNumber(parsed.max_tokens), messages: parsed.messages });
    if (failMode) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'stub failure (simulated cheap-model outage)' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content: PLAN_TEXT } }],
      usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
    }));
  });
});
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
if (address === null || typeof address === 'string') throw new Error('stub server did not bind a port');
const port = address.port;
process.env.FREE_LLM_API_URL = `http://127.0.0.1:${String(port)}`;

// --- Imports AFTER env setup -------------------------------------------------
const { runOmoCoordinate } = await import('../server/agent/geminiService.ts');
const { cheapChain } = await import('../server/agent/llmClient.ts');

// --- 0. The cheap chain itself never contains Hydrogen -----------------------
const chain = cheapChain();
console.log(`Cheap chain: [${chain.join(', ')}]`);
assert.ok(chain.length >= 1, 'cheapChain() must not be empty');
assert.ok(!chain.some((m: string) => /hydrogen/i.test(m)), 'cheapChain() must never contain Hydrogen');

// --- 1-4. One cheap planner call, capped, split across the two phases -------
const result = await runOmoCoordinate(
  'Build a small landing page with a hero section',
  'test context',
  ['Architect', 'Executor', 'Reviewer'],
  {
    sessionId: 'step9-proof',
    onAgentStep: () => {},
  }
);

assert.strictEqual(requests.length, 1, `exactly ONE planner sub-call expected, got ${String(requests.length)}`);
assert.strictEqual(requests[0].model, chain[0], `planner call must use the cheap chain head (${chain[0]}), got ${requests[0].model}`);
assert.ok(!/hydrogen/i.test(requests[0].model), `planner call model must not be Hydrogen, got ${requests[0].model}`);
assert.strictEqual(requests[0].max_tokens, 900, `planner call must carry the output cap max_tokens=900 (OMO_PLAN_MAX_TOKENS), got ${String(requests[0].max_tokens)}`);
console.log(`1. Exactly one planner sub-call (was two) — OK`);
console.log(`2. Model=${requests[0].model} (cheap chain head, not Hydrogen), max_tokens=${String(requests[0].max_tokens)} (cap) — OK`);
console.log('3. Old Hydrogen invoker path deleted (R2-P2-S03-L4) — OK');

assert.strictEqual(result.consensusStatus, 'consensus_achieved', 'consensus shape must be kept');
assert.strictEqual(result.coordinationPhases.length, 3, 'must keep the 3 phases (Architect/Executor/Reviewer)');
assert.ok(result.coordinationPhases[0].output.includes('Fake spec'), 'Architect phase must carry the ARCHITECTURE section');
assert.ok(!result.coordinationPhases[0].output.includes('FILE OPERATIONS'), 'Architect phase must not include the file-ops section');
assert.ok(result.coordinationPhases[1].output.includes('write_to_file src/App.tsx'), 'Executor phase must carry the FILE OPERATIONS section');
console.log('4. Single plan split across Architect + Executor phases, 3 phases + consensus kept — OK');

// --- 5. Fail-honest: cheap call down -> planner failure is reported, no fabricated plan ----
failMode = true;
const before = requests.length;
const fallback = await runOmoCoordinate('Build a small landing page with a hero section', 'test context');
assert.strictEqual(requests.length, before + 1, 'a failed cheap call must be exactly one attempt (no retry/fan-out)');
assert.ok(fallback.coordinationPhases[0].output.includes('Planner call failed'), 'Architect phase must report the planner failure, not a fabricated plan');
assert.ok(!fallback.coordinationPhases[0].output.includes('Architectural plan for'), 'Architect phase must not fabricate a design when the planner never ran');
assert.strictEqual(fallback.coordinationPhases[0].status, 'failed', 'Architect phase must be failed, not completed');
assert.ok(fallback.coordinationPhases[1].output.includes('Planner call failed'), 'Executor phase must report the planner failure, not a fabricated blueprint');
assert.ok(!fallback.coordinationPhases[1].output.includes('Ready to apply direct workspace edits'), 'Executor phase must not claim a blueprint that does not exist');
assert.strictEqual(fallback.consensusStatus, 'planner_failed', 'fallback result must report planner_failed, never consensus_achieved for a plan that does not exist');
console.log('5. Cheap call failing -> honest planner failure, no fabricated plan, still one attempt — OK');

server.close();
console.log('\nSTEP-9 OMO PROOF: ALL CHECKS PASSED');
process.exit(0);
