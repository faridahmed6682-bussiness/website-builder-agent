/**
 * Karpathy coding guidelines for the site's background coders.
 *
 * Source: https://github.com/multica-ai/andrej-karpathy-skills — a single
 * CLAUDE.md derived from Andrej Karpathy's observations on LLM coding
 * pitfalls: models make wrong assumptions on your behalf without checking,
 * overcomplicate code and APIs, and change/remove code they don't
 * sufficiently understand as a side effect.
 *
 * Adapted for THIS agent (deliberate changes from the source):
 * - The coders are background workers that NEVER talk to the user (the
 *   main agent does), so "ask when uncertain" becomes "state the
 *   assumption and pick the most reasonable interpretation", and
 *   "mention it" (unrelated dead code) becomes "note it briefly".
 * - "Push back when warranted" is folded into principle 1 ("if a
 *   simpler approach exists, use it") and the senior-engineer
 *   self-check question is folded into principle 2 ("if 200 lines
 *   could be 50, rewrite it") — a non-conversational worker cannot
 *   push back or ask, it can only do the simpler thing.
 * - The site's security non-negotiable ("never cut validation, auth, or
 *   escaping to save tokens") is NOT relaxed by the "no error handling
 *   for impossible scenarios" line — validation, auth, and escaping are
 *   never impossible scenarios.
 * - Principle 4's test-first rule is scoped to the coder's assignment:
 *   coders are assigned files, not test files, so "write a test that
 *   reproduces it, then make it pass" applies when a test file is in
 *   their assignment; when none is, the fallback is to make the files
 *   complete and consistent with the architecture spec instead. The
 *   source's "Refactor X → Ensure tests pass before and after" is
 *   folded into "loop until verified" — the existing suite run is the
 *   before/after check, the coder does not run a separate one.
 *
 * Cost: ~300-350 tokens per prompt injection (228 words / 1,459 chars).
 *
 * Wired into BOTH coder system prompts from this one shared constant so
 * the engines can never drift apart: CODER_SYSTEM (parallelBuild.ts —
 * chat coder + retry) and ANTIGRAVITY_SYSTEM_PROMPT
 * (antigravityCoder.ts — Antigravity coder).
 */
export const KARPATHY_GUIDELINES = [
  'Coding guidelines (Karpathy — adapted for a background coder worker):',
  '1. Think before coding — don\'t assume, don\'t hide confusion. State your assumptions explicitly; if several interpretations exist, pick the most reasonable one and state it in a brief comment — never pick silently. If a simpler approach exists, use it.',
  '2. Simplicity first — minimum code that solves the problem, nothing speculative. No features beyond what was asked, no abstractions for single-use code, no flexibility/configurability nobody requested, no error handling for scenarios that cannot happen. (Validation, auth, and escaping are never "impossible scenarios" — never cut them.) If 200 lines could be 50, rewrite it.',
  '3. Surgical changes — touch only what you must. Don\'t "improve" adjacent code, comments, or formatting; don\'t refactor things that aren\'t broken; match existing style. If you notice unrelated dead code, note it briefly — don\'t delete it. Remove only the imports/variables/functions YOUR changes made unused. Every changed line must trace to the request.',
  '4. Goal-driven execution — define success criteria, then loop until verified. For multi-step work, state a brief plan with a verify check per step. Bug fix: first write a test that reproduces it, then make it pass. New feature: write tests for the requested behavior, then make them pass. (If no test file is assigned to you, make the files complete and consistent with the architecture spec instead.)',
].join('\n');
