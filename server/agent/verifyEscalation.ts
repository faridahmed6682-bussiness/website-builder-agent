// Verify-gated escalation, formalised (coding-power slice 8d, report
// Part 2 #7) and WIRED IN (R1 H1): both agent loops in apiOrchestrator.ts
// thread a verifyFailures counter through their verify hooks, call
// escalationDecision, log with escalationLogLine, and apply the
// coder switch where the loop supports it.
//
// The rule: tester and reviewer stay cheap always; the coder escalates
// to the OpenRouter :free model when verify fails twice, and STAYS
// escalated on the third failure — the give-up fires only on the 4th
// consecutive verify failure, so the promised 3rd repair round actually
// dispatches on the pure verify-failure path (VER-M1, 2026-12-05: the
// old rule gave up at 3 failures, so the 3rd round was reachable only
// via a mixed reviewer-rejection sequence and the advertised "max 3
// rounds" was never delivered for all-verify-failure turns):
//   cheap -> cheap retry with the failing-test output only -> OpenRouter :free (2nd failure) -> OpenRouter :free again (3rd failure) -> give up (4th).
// Beyond that: give up and report honestly — reached in the post-loop
// final check, not the repair hooks (R2 N4): the hooks are guarded by
// the repair cap (MAX_REPAIR_ROUNDS = 3), so verifyFailures never
// exceeds 3 in-loop; the final check observes the 4th consecutive
// failure after the budget is spent and enforces the give-up by
// dispatching no further repair. See finalCheckGiveUpDecision.
//   CAP DESYNC FIX (2026-12-05): with the cap at 3, the old loop guards
//   (`repairRounds < MAX_REPAIR_ROUNDS`) would still dispatch a repair
//   after escalationDecision(3) said give-up. Every dispatch site now
//   runs repairBudgetCheck FIRST (prospective verifyFailures included),
//   so the escalation gate and the round cap can never disagree.
// (R1 C1: the escalation target is the OpenRouter :free model, NEVER
// Hydrogen — 2026-12-02, user: "ওপেনরাউটার করে দাও হাইড্রোজেন বাদ দিয়ে".
// The module's original "escalate to Hydrogen" step was retargeted, not
// just renamed: the OpenRouter :free model is the cheap chain's last
// verified fallback, and the switch is the same one the tool-failure
// guard uses.)
// What the code already did (formalised here, not rewritten):
//   - Both agent loops already ran their repair rounds on the cheap loop
//     model, at most MAX_REPAIR_ROUNDS = 3 rounds, with a repair prompt
//     carrying the failing-test output only. That IS the first two steps.
//   - What was missing was the third step (escalation) and any single
//     place saying so — the rule lived as four duplicated inline strings
//     in apiOrchestrator.ts. This module is that single place: the
//     decision, the (failing-output-only) repair prompt, and the log line.
// What is deliberately NOT changed:
//   - Parallel coders keep Hydrogen-first + one cheap retry (the live
//     fix of 2026-12-02 for cheap coders writing nothing). That chain is
//     a first-attempt quality choice, not a verify-gated escalation, and
//     inverting it would regress that fix. This rule governs the
//     verify-driven repair loop only.
//   - The Gemini loop has no mid-turn model switch (its chat object is
//     created once per key attempt with a fixed model) — there the
//     escalation is decided, logged and named in the final note, and the
//     switch itself is CARRIED (it needs a loop restructure). The OpenAI
//     loop DOES switch in place (its switchModel), but only when the
//     current key's provider can serve an OpenRouter id (OpenRouter /
//     FreeLLMAPI); otherwise the escalation is parked with a log line
//     and named in the final note, exactly like the parked tool-failure
//     escalation (EscalateToOpenRouterError, apiOrchestrator.ts).
//   - The reviewer stays cheap always: after an escalation the reviewer
//     pass is explicitly given the cheap chain head, never the escalated
//     model (reviewerCheapModel, apiOrchestrator.ts). The tester
//     (verifyBuiltSite) is deterministic code and never calls a model at
//     all — except visual QA, whose vision calls are metered under
//     `vision`, never under the reviewer.
// Pure module: no imports, no I/O — trivially unit-testable.

export const MAX_VERIFY_CHEAP_RETRIES = 2;

/**
 * F1 (shop repair loop, 2026-12-06): the live shop build failed with 25
 * TS type errors (properties missing on `{}` — TS2339 family) and the
 * agent "fixed" it by rewriting tsconfig.json three times instead of
 * the source files named in the errors. Those errors are
 * strict-independent (they fire with strict:false too), so loosening
 * tsconfig can never fix them — and tsconfig.json is listed as a
 * writable session file (planFile.ts SESSION_WRITABLE_CONFIG_FILES)
 * with the planner prompt mandating it as its own PART, so nothing
 * told the model otherwise. This guardrail is the single wording
 * shared by the verify repair prompt (below) and the system prompt's
 * VERIFY AFTER EDITING line (websiteDeployer.ts): config edits during
 * type-error repair are forbidden unless the error itself names the
 * config file.
 */
export const REPAIR_CONFIG_GUARDRAIL =
  'Do NOT edit tsconfig.json, vite.config.ts, or package.json to silence type errors — fix the source files named in the errors. Config edits during type-error repair are forbidden unless the error itself names the config file (TS5055/TS6046/TS18003 etc.).';

/**
 * Repair-loop bounds (2026-12-05, single change point with
 * apiOrchestrator.ts, which imports these — never duplicate the numbers).
 * - MAX_REPAIR_ROUNDS = 3: one shared budget for verify failures AND
 *   reviewer rejections (R1 M5). Turn rounds become 16 + 2×3 = 22.
 * - TURN_REPAIR_MAX_OUTPUT_TOKENS = 3 × 8192 ≈ 24K: max model output
 *   tokens spent on repair rounds per turn (one 8192-token round each).
 *   Metered per round from the same completion numbers recorded into
 *   the usage.ts turn ledger (recordRoundUsage / Gemini usage fold).
 * - TURN_MAX_MS = 10 min wall clock per turn, mirroring
 *   BROWSER_TASK_MAX_MS and far below the 2 h daemon cap.
 * All three are checked at EVERY repair dispatch (repairBudgetCheck);
 * when any is hit the loop stops and reports which cap and what failure.
 */
export const MAX_REPAIR_ROUNDS = 3;
export const TURN_REPAIR_MAX_OUTPUT_TOKENS = 3 * 8192;
export const TURN_MAX_MS = 10 * 60 * 1000;
/** ORC-M1: max A20-M21 final-round extensions per turn (one per loop —
 * the OpenAI loop and the Gemini loop each hold their own counter).
 * A final-round tool batch whose result the model never sees extends
 * the budget once (one tool round + the summary round); without the
 * cap the extension fired on ANY final-round tool batch and repeated,
 * so a turn whose final rounds kept passing verify extended forever
 * instead of ending. */
export const MAX_FINAL_ROUND_EXTENSIONS = 1;

/**
 * Determines whether the turn-level wall-clock time limit (TURN_MAX_MS)
 * is enforced. Moved here from apiOrchestrator.ts (D-slice, 2026-12-10)
 * so parallelBuild.ts can call the same gate without importing the
 * orchestrator (which would be a module cycle: the orchestrator
 * imports parallelBuild). Single change point — every enforcement
 * site (tool start, verify, round boundary, coder abort) must call
 * this, never re-check the env vars inline.
 * User request: "১০ মিনিটের টার্ন সময সীমা কোন থাকবে না, যতক্ষণ কাজ শেষ করতে লাগে কাজ করতে থাকবে"
 * In live operation, turn time limits are disabled so builds, background coders,
 * and verifications run to completion without being cut off.
 * Timeouts remain active in automated test suites (NODE_ENV === 'test') or when
 * explicitly enabled via ENABLE_TURN_TIMEOUT='true' or caller-supplied turnDeadlineMs.
 */
export function isTurnTimeLimitEnforced(execCtx?: { turnDeadlineMs?: number }): boolean {
  if (process.env.DISABLE_TURN_TIMEOUT === 'true') return false;
  if (process.env.ENABLE_TURN_TIMEOUT === 'true') return true;
  if (process.env.NODE_ENV === 'test') return true;
  if (execCtx?.turnDeadlineMs !== undefined) return true;
  return false;
}

export type RepairCapHit = 'rounds' | 'escalation' | 'tokens' | 'time' | 'visual-only-third-round';

/** Snapshot of the per-turn repair budget, as the loops hold it. */
export interface RepairBudgetState {
  /** Repair rounds already dispatched this turn. */
  repairRounds: number;
  /** Consecutive verify failures this turn (PROSPECTIVE at a dispatch
   * site: the count AFTER the failure now being handled). */
  verifyFailures: number;
  /** Model output tokens spent on repair rounds this turn (metered from
   * the per-round completion numbers that feed the usage ledger). */
  repairOutputTokens: number;
  /** Wall-clock start of the turn (Date.now() ms). 0 = unset. */
  turnStartedAtMs: number;
  /** C19-M1: repeated-compile charges included in repairRounds, so
   * the cap note can name dispatched rounds vs charges honestly. */
  repeatedCompileFailures?: number;
}

export interface RepairBudgetCheck {
  allowed: boolean;
  capHit: RepairCapHit | null;
  /** Human-readable reason, for the turn's final note and the action log. */
  detail: string;
}

/**
 * The single gate for dispatching one more repair round. Checks, in
 * order, rounds, the escalation give-up (verifyFailures reaching the
 * round cap + 1 means escalationDecision already said give-up — the two
 * must never disagree), repair output tokens, wall clock, and the
 * 3rd-round gate: the final repair round is allowed ONLY for a
 * deterministic build/test failure, never for a visual-QA judgement
 * call (or a skipped/infra visual QA). Pure — trivially unit-testable.
 */
export function repairBudgetCheck(
  state: RepairBudgetState,
  opts: { nowMs: number; deterministicFailure: boolean },
): RepairBudgetCheck {
  if (state.repairRounds >= MAX_REPAIR_ROUNDS) {
    return {
      allowed: false,
      capHit: 'rounds',
      detail: `repair round budget spent (${String(state.repairRounds - (state.repeatedCompileFailures ?? 0))} dispatched repair round(s) + ${String(state.repeatedCompileFailures ?? 0)} repeated-compile charge(s) = ${String(state.repairRounds)} of ${String(MAX_REPAIR_ROUNDS)} already used)`,
    };
  }
  if (state.verifyFailures >= MAX_REPAIR_ROUNDS + 1) {
    return {
      allowed: false,
      capHit: 'escalation',
      detail: `verify escalation gave up after ${String(state.verifyFailures)} consecutive verify failures — no further repair rounds`,
    };
  }
  if (state.repairOutputTokens >= TURN_REPAIR_MAX_OUTPUT_TOKENS) {
    return {
      allowed: false,
      capHit: 'tokens',
      detail: `repair output-token budget spent (${String(state.repairOutputTokens)} of ${String(TURN_REPAIR_MAX_OUTPUT_TOKENS)} repair output tokens used)`,
    };
  }
  if (state.turnStartedAtMs > 0 && opts.nowMs - state.turnStartedAtMs >= TURN_MAX_MS) {
    return {
      allowed: false,
      capHit: 'time',
      detail: `turn time budget spent (${String(Math.floor((opts.nowMs - state.turnStartedAtMs) / 1000))}s of ${String(TURN_MAX_MS / 1000)}s used)`,
    };
  }
  if (state.repairRounds >= MAX_REPAIR_ROUNDS - 1 && !opts.deterministicFailure) {
    return {
      allowed: false,
      capHit: 'visual-only-third-round',
      detail: `3rd repair round is gated to deterministic build/test failures — this failure is not one (visual-QA judgement or infra/fetch failure)`,
    };
  }
  return { allowed: true, capHit: null, detail: '' };
}

/** The clear stop report the turn delivers when a repair cap is hit. */
export function repairCapStopNote(check: RepairBudgetCheck, failureBrief: string): string {
  return `[⚠️ Repair stopped — ${check.detail}. Still failing: ${failureBrief.slice(0, 500)}]`;
}

export type EscalationStep = 'cheap-retry' | 'escalate-openrouter' | 'give-up';

export interface EscalationDecision {
  step: EscalationStep;
  /** Which chain the coder attempt runs on after this decision. */
  coderChain: 'cheap' | 'openrouter';
  reason: string;
}

/**
 * The escalation decision for a verify failure count (consecutive verify
 * failures this turn). 1st failure: cheap retry. 2nd and 3rd failures:
 * escalate the coder to the OpenRouter :free model (it stays escalated —
 * the 3rd failure still dispatches a repair round, so the advertised
 * "max 3 rounds" is real on the pure verify-failure path). 4th failure
 * and beyond: give up and report honestly — see
 * finalCheckGiveUpDecision for where that step is reached and enforced
 * (R2 N4).
 * `maxRounds` (default MAX_REPAIR_ROUNDS) is the repair-round cap the
 * decision must agree with: give-up starts exactly when the failure
 * count reaches the cap + 1, so a loop guard and this decision can never
 * disagree about whether one more repair is due.
 */
export function escalationDecision(verifyFailures: number, maxRounds: number = MAX_REPAIR_ROUNDS): EscalationDecision {
  if (verifyFailures <= MAX_VERIFY_CHEAP_RETRIES - 1) {
    return {
      step: 'cheap-retry',
      coderChain: 'cheap',
      reason: 'first verify failure — cheap retry with the failing-test output only',
    };
  }
  if (verifyFailures <= maxRounds) {
    return {
      step: 'escalate-openrouter',
      coderChain: 'openrouter',
      reason: `verify failed ${verifyFailures === 2 ? 'twice' : `${String(verifyFailures)} times`} — coder escalates to the OpenRouter :free model`,
    };
  }
  return {
    step: 'give-up',
    coderChain: 'openrouter',
    reason: `verify failed ${String(verifyFailures)} times — no further repair rounds; report honestly`,
  };
}

/**
 * The decision for a verify failure observed by the post-loop FINAL
 * check (R2 N4) — the give-up step's only reachable observation point.
 * In-loop, every applyVerifyEscalation call is followed by a repair
 * dispatch and guarded by `repairRounds < MAX_REPAIR_ROUNDS` (= 3) plus
 * repairBudgetCheck, so verifyFailures can never exceed 3 there and the
 * 'give-up' step is unreachable from the repair hooks. After the budget
 * is spent the loops stop dispatching repairs and verify once more in
 * the final check: a failure there is the 4th consecutive one, and the
 * decision is 'give-up' — enforced by the final check itself, which
 * dispatches no further repair and reports honestly instead. Returns
 * the give-up decision whenever the failure count has reached the
 * give-up point (verifyFailures >= maxRounds) — i.e. this failure is
 * the (maxRounds+1)-th or a later one. A later failure is still a
 * give-up, not null: escalationDecision(n) returns give-up for every
 * n > maxRounds, so exact equality with maxRounds would wrongly
 * report "no give-up" for a 5th failure. Otherwise null — a
 * 'cheap-retry' / 'escalate-openrouter' decision from the final check
 * would be a lie, since no repair round follows it, so it is never
 * logged or acted on.
 */
export function finalCheckGiveUpDecision(verifyFailures: number, maxRounds: number = MAX_REPAIR_ROUNDS): EscalationDecision | null {
  const decision = escalationDecision(verifyFailures + 1, maxRounds);
  return decision.step === 'give-up' ? decision : null;
}

/**
 * The repair prompt for a verify failure. It carries ONLY the failing-test
 * output (the verification brief) plus the round marker — never re-sent
 * history, never the full plan. The escalated variant (2nd failure) says
 * so in the marker; it does not claim a model switch (the caller owns
 * the switch / parking and announces it separately).
 */
export function verifyRepairPrompt(
  brief: string,
  repairRound: number,
  maxRounds: number,
  escalated: boolean,
  /** Consecutive verify failures so far (drives the escalated marker's
   * count — the 3rd failure's repair is escalated too, so the marker
   * must say "3 times", not "twice". Omitted: keeps the old "twice"
   * wording for callers that do not thread the count. */
  verifyFailures?: number,
): string {
  const failWord = verifyFailures === undefined
    ? 'twice'
    : verifyFailures === 1 ? 'once' : verifyFailures === 2 ? 'twice' : `${String(verifyFailures)} times`;
  const marker = escalated
    ? `[BUILD VERIFICATION FAILED — repair round ${String(repairRound)}/${String(maxRounds)} — ESCALATED REPAIR (verify failed ${failWord})]`
    : `[BUILD VERIFICATION FAILED — repair round ${String(repairRound)}/${String(maxRounds)}]`;
  return `${marker}:\n- ${brief}\nFix every issue above in the workspace files with the file tools, then stop. Do not narrate the fix, just do it. ${REPAIR_CONFIG_GUARDRAIL}`;
}

/** One log line naming the escalation decision for a turn. */
export function escalationLogLine(sessionId: string | undefined, verifyFailures: number, decision: EscalationDecision): string {
  return `[verify-escalation] session=${sessionId ?? 'unknown'} verifyFailures=${String(verifyFailures)} step=${decision.step} coderChain=${decision.coderChain} — ${decision.reason}`;
}
