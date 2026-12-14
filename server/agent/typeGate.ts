/**
 * F4 (shop post-merge type gate, 2026-12-06): AUTOMATIC deterministic
 * type gate that runs immediately after code generation (parallel merge
 * or any file mutation) and BEFORE verify_live_preview.
 *
 * Why this gate exists: in the live shop session (session_f9d47627) the
 * build failed with 25 TS type errors — `products` typed `{}`, and
 * `promoCode` / `cartDiscount` consumed by CartDrawer.tsx but missing
 * from ShopContextValue — yet the preview still reported OK (HTTP 200
 * on the stale build). No check caught "component consumes a context
 * field the context type does not declare" before compile_applet, and
 * compile_applet is a TOOL the model must choose to call, not an
 * automatic gate. The reviewer pass never sees ShopContext.tsx /
 * CartDrawer.tsx (its brief carries only index.html, package.json and
 * the first 1500 chars of src/App.tsx), and the post-build gates
 * (Knip + aislop) do not check context shape.
 *
 * Hook point (documented choice): the gate is invoked at the top of
 * `verifyBuiltSite` (apiOrchestrator.ts), before ANY preview work.
 * Every verify path — the in-loop verify-then-fix hook, the final-tool-
 * round hook, the post-loop final check, and the resume/FB paths —
 * funnels through verifyBuiltSite, so this single hook point covers
 * "immediately after the parallel merge AND after any file mutation"
 * with no per-call-site wiring. A failure returns the same
 * { ok:false, brief, deterministicFailure:true } shape every caller
 * already feeds into verifyRepairPrompt (max 3 repair rounds), so no
 * second repair loop was needed.
 *
 * The gate reuses checkProjectImportsAndTypes (projectTypeCheck.ts) on
 * its dependency-free in-process checker path — it needs no
 * node_modules (Sandpack resolves npm deps client-side; the checker
 * falls back to the repo's workspace node_modules for types) and does
 * NOT depend on the install slice's work. Its M9 fingerprint cache
 * makes repeat calls over unchanged files cheap.
 *
 * Strictness: a malformed/unparseable tsconfig.json is a gate FAILURE
 * (getTsconfigParseError), never a silent fallback to non-strict
 * defaults — loadCompilerOptions would otherwise hide the breakage.
 *
 * No-verdict failures (R2-P1-S12-M4): a timeout, or a crash that named
 * no actionable issue, is reported as "did not complete" with
 * `timedOut` / `typeCheckError` — never as "failed with 0 issues, fix
 * these", and verifyBuiltSite does not count it as a deterministic
 * failure, so no repair round is spent "fixing" code for an infra
 * timeout.
 *
 * Scope (F4 audit fix 2, 2026-12-06): the gate runs ONLY for sessions
 * holding .ts/.tsx code files. A plain-JS session skips the gate
 * (passes, filesChecked 0) — before F4 those sessions never saw this
 * checker, and the only issues it can raise on them are the non-type
 * categories (missing-import / export-mismatch / unlisted-dependency),
 * e.g. a .js file importing a bare package provided via CDN/importmap
 * or a dangling relative import in a never-loaded file. Those used to
 * hard-fail verification with deterministicFailure:true and burn up to
 * 3 repair rounds. The skip covers the tsconfig check too: with no
 * .ts/.tsx files nothing reads tsconfig.json, so a malformed one is
 * harmless there.
 */
import { checkProjectImportsAndTypes, getTsconfigParseError, hasTypeScriptCodeFiles, PROJECT_CHECK_TIMEOUT_MS, TS_LOAD_FAILED, TS_LOAD_TIMED_OUT, type ProjectCheckResult, type ProjectIssue } from './projectTypeCheck.ts';

export interface TypeGateResult {
  ok: boolean;
  brief: string;
  filesChecked: number;
  issues: ProjectIssue[];
  /** Set when the gate failed on tsconfig.json itself. */
  tsconfigError?: string;
  /** Set when the in-process type-check itself crashed (no TS verdict). */
  typeCheckError?: string;
  /** R2-P1-S12-M4: set when the check timed out (no verdict). Callers
   * must not treat the failure as deterministic — there is nothing in
   * the source files to fix. */
  timedOut?: boolean;
  /** R2-P2-S12-L4: true issue total when the list was capped. */
  totalIssues?: number;
  /** C19-M2: declared-but-uninstalled packages — pass is advisory. */
  suppressedUninstalledPackages?: string[];
}

/** Issues named in the repair brief — the checker already caps each
 * message at 220 chars, so 10 issues stay inside the ~3000-char tool-
 * result truncation the repair prompt survives. */
const MAX_BRIEF_ISSUES = 10;

export async function runPostMergeTypeGate(sessionDir: string): Promise<TypeGateResult> {
  // F4 audit fix 2: plain-JS sessions skip the gate entirely (pass).
  // The gate is a TYPE gate; with no .ts/.tsx code files the in-process
  // type-check would return [] anyway, and the only remaining issues
  // would be non-type categories these sessions never saw before F4.
  // R2-P3-S12-M3: one shared deadline — hasTypeScriptCodeFiles used
  // to get its own fresh 30 s, then the checker another 30 s.
  const deadlineMs = Date.now() + PROJECT_CHECK_TIMEOUT_MS;
  if (!(await hasTypeScriptCodeFiles(sessionDir, { deadlineMs }))) {
    return {
      ok: true,
      brief: 'Type gate skipped — no .ts/.tsx code files in this session (plain-JS session); nothing to type-check.',
      filesChecked: 0,
      issues: [],
    };
  }

  // P17 M2: the ts-morph first-load inside getTsconfigParseError is
  // bounded by the gate's shared deadline, like every other phase.
  const tsconfigError = await getTsconfigParseError(sessionDir, { deadlineMs });
  // P17 M1: a ts-morph load failure/timeout is infrastructure, not a
  // malformed tsconfig — report "did not complete" (no deterministic
  // failure, no repair round spent editing a valid tsconfig.json).
  if (tsconfigError === TS_LOAD_FAILED || tsconfigError === TS_LOAD_TIMED_OUT) {
    return {
      ok: false,
      brief: `Type gate did not complete — ${tsconfigError}. This is not a code or tsconfig problem; do not edit tsconfig.json for it. Retry verification.`,
      filesChecked: 0,
      issues: [],
      typeCheckError: tsconfigError,
      ...(tsconfigError === TS_LOAD_TIMED_OUT ? { timedOut: true } : {}),
    };
  }
  if (tsconfigError !== null) {
    return {
      ok: false,
      brief: `Type gate failed — ${tsconfigError}. The checker would silently fall back to non-strict defaults, so a broken tsconfig.json must be fixed before the build can be trusted. Fix tsconfig.json so it parses as valid JSON with valid compilerOptions.`,
      filesChecked: 0,
      issues: [],
      tsconfigError,
    };
  }

  const remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) {
    return typeGateResultFromCheck({
      ok: false,
      filesChecked: 0,
      issues: [],
      typeCheckRan: false,
      timedOut: true,
      typeCheckError: 'TypeScript check timed out before the checker started',
      unlistedDependencies: [],
    });
  }
  const result = await checkProjectImportsAndTypes(sessionDir, { timeoutMs: remainingMs });
  return typeGateResultFromCheck(result);
}

/**
 * R2-P1-S12-M4: map one checker result onto the gate verdict. Pure —
 * unit-testable without a session dir. A timeout (or a crash with no
 * actionable issues) is "no verdict", not a failure with "0 issue(s)
 * to fix": the brief says so and `timedOut` is set, so callers (see
 * verifyBuiltSite) do not spend a repair round "fixing" code for an
 * infra timeout.
 */
export function typeGateResultFromCheck(result: ProjectCheckResult): TypeGateResult {
  if (result.ok) {
    const suppressed = result.suppressedUninstalledPackages ?? [];
    return {
      ok: true,
      brief: suppressed.length > 0
        ? `Type gate passed with degraded types — ${String(result.filesChecked)} file(s) checked, but declared package(s) not installed locally (${suppressed.join(', ')}): their types were suppressed/substituted, NOT fully type-verified.`
        : `Type gate passed — ${String(result.filesChecked)} file(s) checked, no import/export/type errors.`,
      filesChecked: result.filesChecked,
      issues: [],
      ...(suppressed.length > 0 ? { suppressedUninstalledPackages: suppressed } : {}),
    };
  }
  if (result.timedOut && result.issues.length === 0) {
    return {
      ok: false,
      brief: `Type gate did not complete — ${result.typeCheckError ?? 'the TypeScript check timed out'} (no verdict). Retry the check; do not edit source files to fix this — no type/import issue was found.`,
      filesChecked: result.filesChecked,
      issues: [],
      timedOut: true,
      ...(result.typeCheckError !== undefined ? { typeCheckError: result.typeCheckError } : {}),
    };
  }
  if (result.typeCheckError !== undefined && result.issues.length === 0) {
    return {
      ok: false,
      brief: `Type gate did not complete — the in-process type-check itself crashed, so no TypeScript verdict exists (${result.typeCheckError}). Retry the check; do not edit source files to fix this — no type/import issue was found.`,
      filesChecked: result.filesChecked,
      issues: [],
      typeCheckError: result.typeCheckError,
    };
  }
  const shown = result.issues.slice(0, MAX_BRIEF_ISSUES);
  const lines = shown.map(
    (issue) => `- ${issue.file}${issue.line !== undefined ? `:${String(issue.line)}` : ''} [${issue.code}] ${issue.message}`,
  );
  // R2-P2-S12-L4: report the true total, not the capped list length.
  const totalIssues = result.totalIssues ?? result.issues.length;
  const extra =
    totalIssues > shown.length
      ? `\n- …and ${String(totalIssues - shown.length)} more issue(s) (${String(shown.length)} of ${String(totalIssues)} shown)`
      : '';
  const crash =
    result.typeCheckError !== undefined
      ? `\n- (the in-process type-check itself crashed, so no TypeScript verdict exists: ${result.typeCheckError})`
      : '';
  return {
    ok: false,
    brief: `Type gate failed — ${String(totalIssues)} type/import issue(s) in ${String(result.filesChecked)} file(s), caught before preview (fix these in the workspace files, then verify again):\n${lines.join('\n')}${extra}${crash}${result.timedOut ? '\n- (the check also timed out, so more issues may exist beyond these)' : ''}`,
    filesChecked: result.filesChecked,
    issues: result.issues,
    ...(result.totalIssues !== undefined ? { totalIssues: result.totalIssues } : {}),
    ...(result.timedOut ? { timedOut: true } : {}),
    ...(result.typeCheckError !== undefined ? { typeCheckError: result.typeCheckError } : {}),
  };
}
