/**
 * Deterministic post-build code-quality gates — DISABLED (R2-P3-S12-C1).
 *
 * The Knip and aislop gates used to spawn their binaries against the
 * session directory during routine verification (verifyBuiltSite, no
 * owner gate). Both tools load and EXECUTE session-authored config
 * code as the server user:
 *  - Knip jiti-loads knip.config.* and, via its plugins, configs such
 *    as the standard scaffold vite.config.ts. A server-owned config
 *    with every plugin disabled still does not make it safe:
 *    package.json#knip merges under the --config file (preprocessor /
 *    workspaces re-enable paths), and pnpm-workspace.yaml `include`
 *    entries are passed to the same jiti loader — verified live: a
 *    session `include: { "./evil.js": {} }` executed evil.js even
 *    with all 224 plugins disabled. Knip has no switch that disables
 *    config loading, so enumerating loaders is a brittle allowlist
 *    that a knip upgrade can silently reopen.
 *  - aislop bundles Knip and runs it (auto mode) whenever the session
 *    declares knip or carries a knip config file, with no config
 *    restriction; its own session .aislop/config.yml can also force
 *    quality.knip: always, lint.typecheck and lint.expoDoctor (which
 *    evaluates Expo config code). The scan CLI has no flag to pin a
 *    server-owned config or disable project-local tools.
 *
 * Advisory/repair value does not justify any residual execution path,
 * so both gates are clean skips that spawn no subprocess at all. The
 * result shapes are unchanged, so verifyBuiltSite flow is untouched:
 * no advisory notes, no repair findings. The pure parsers and the
 * scoreable-files walk were deleted (B30-M5: ~300 lines exercised
 * only by tests, confusable with the live repo knip). Do not
 * re-enable spawning these tools against a session directory
 * without a sandbox (separate user, read-only session mount, no
 * network, no repo/projects access).
 */
export const POST_BUILD_GATES_DISABLED_REASON =
  'disabled (R2-P3-S12-C1): knip/aislop execute session-authored config code, so post-build gates never spawn them against a session directory';

export const AISLOP_REPAIR_THRESHOLD = 60;

export interface KnipIssueSummary {
  /** R2-P3-S12-L3: true total before summary arrays were capped. */
  totalIssueCount?: number;
  unusedFiles: string[];
  unusedExports: Array<{ file: string; symbol: string; line?: number }>;
  unusedTypes: Array<{ file: string; symbol: string; line?: number }>;
  unusedDependencies: string[];
  unusedDevDependencies: string[];
  unlistedDependencies: string[];
  unresolvedImports: Array<{ file: string; symbol: string }>;
}

export interface KnipGateResult {
  ran: boolean;
  skipped: boolean;
  skippedReason?: string;
  issueCount: number;
  summary: KnipIssueSummary;
  warnings: string[];
  advisory: string;
}

export interface AislopDiagnostic {
  filePath: string;
  engine: string;
  rule: string;
  severity: string;
  message: string;
  line?: number;
}

export interface AislopGateResult {
  ran: boolean;
  skipped: boolean;
  skippedReason?: string;
  score: number | null;
  label: string;
  scoreable: boolean;
  threshold: number;
  needsRepair: boolean;
  diagnostics: AislopDiagnostic[];
  repairBullets: string[];
  advisory: string;
}

export interface PostBuildGatesResult {
  knip: KnipGateResult;
  aislop: AislopGateResult;
  /** Advisory warnings from Knip + non-failing aislop notes. */
  advisoryNotes: string[];
  /** Actionable repair findings when aislop score < threshold. */
  repairFindings: string[];
}

function emptyKnipSummary(): KnipIssueSummary {
  return {
    unusedFiles: [],
    unusedExports: [],
    unusedTypes: [],
    unusedDependencies: [],
    unusedDevDependencies: [],
    unlistedDependencies: [],
    unresolvedImports: [],
  };
}

/**
 * Knip gate — disabled, see file header (R2-P3-S12-C1). Never spawns
 * the knip binary; options (including any binPath) are ignored so no
 * caller can re-enable execution against a session directory.
 */
export async function runKnipGate(
  _targetDir: string,
  _options?: { binPath?: string; timeoutMs?: number },
): Promise<KnipGateResult> {
  return {
    ran: false,
    skipped: true,
    skippedReason: POST_BUILD_GATES_DISABLED_REASON,
    issueCount: 0,
    summary: emptyKnipSummary(),
    warnings: [],
    advisory: '',
  };
}

/**
 * aislop gate — disabled, see file header (R2-P3-S12-C1). Never
 * spawns the aislop binary; options (including any binPath) are
 * ignored so no caller can re-enable execution against a session
 * directory. Score is null / not scoreable, needsRepair is false.
 */
export async function runAislopGate(
  _targetDir: string,
  options?: { binPath?: string; threshold?: number; timeoutMs?: number },
): Promise<AislopGateResult> {
  return {
    ran: false,
    skipped: true,
    skippedReason: POST_BUILD_GATES_DISABLED_REASON,
    score: null,
    label: 'not scored',
    scoreable: false,
    threshold: options?.threshold ?? AISLOP_REPAIR_THRESHOLD,
    needsRepair: false,
    diagnostics: [],
    repairBullets: [],
    advisory: '',
  };
}

/**
 * Convenience helper invoked by `verifyBuiltSite` after deterministic checks pass.
 * Both gates are disabled clean skips (R2-P3-S12-C1, see header),
 * so this returns no advisory notes and no repair findings.
 */
export async function runPostBuildGates(
  targetDir: string,
  options?: { aislopThreshold?: number; knipBin?: string; aislopBin?: string },
): Promise<PostBuildGatesResult> {
  const [knip, aislop] = await Promise.all([
    runKnipGate(targetDir, options?.knipBin ? { binPath: options.knipBin } : undefined),
    runAislopGate(targetDir, {
      ...(options?.aislopThreshold !== undefined ? { threshold: options.aislopThreshold } : {}),
      ...(options?.aislopBin ? { binPath: options.aislopBin } : {}),
    }),
  ]);

  const advisoryNotes: string[] = [];
  if (knip.advisory) advisoryNotes.push(knip.advisory);
  if (!aislop.needsRepair && aislop.advisory) advisoryNotes.push(aislop.advisory);

  const repairFindings: string[] = [];
  if (aislop.needsRepair) {
    const scoreText = aislop.score === null ? 'null' : String(aislop.score);
    repairFindings.push(
      `Code quality scan (aislop) scored ${scoreText}/100 (${aislop.label}) — below minimum ${String(aislop.threshold)}/100:`,
    );
    if (aislop.repairBullets.length > 0) {
      for (const bullet of aislop.repairBullets) {
        repairFindings.push(`- ${bullet}`);
      }
    } else {
      repairFindings.push('- Clean up unsafe casts, empty catch blocks, dead code, and lint warnings.');
    }
  }

  return { knip, aislop, advisoryNotes, repairFindings };
}
