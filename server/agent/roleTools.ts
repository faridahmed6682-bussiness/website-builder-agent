// Thin harness + cache-stable prompt ordering (coding-power slice 8a,
// report Part 2 #1 + #2).
//
// REFERENCE ONLY (R1 M7): no production call site wires
// filterToolsForRole / assembleCacheStablePrompt in — and none must be
// added to the main loop. The loop deliberately keeps its single stable
// CORE_TOOL_NAMES set (see geminiService.ts for the live size): a per-round tool-set
// change IS a prefix invalidation (it would kill the implicit-cache hit
// the second half of this slice is buying), and the report's own rule is
// "never reorder tools between turns". The role sets below are the
// reference for genuinely separate role calls, and the helpers are
// unit-tested (test-r1-coders-fixes.ts) so a future per-role call site
// can use them directly. Do NOT "wire this in" to the main loop without
// re-reading this paragraph.
//
// AUDIT (2026-12-03, against the live code — not assumed):
//  - Planner (runOmoCoordinate, geminiService.ts): a single chatOnce call
//    with NO tool definitions at the API level already — and its system
//    prompt is planning-only prose (R1 L3 thinned the tool-assignment
//    prose out of OMO_PLANNER_SYSTEM).
//  - Reviewer (runReviewerPass / runGeminiReviewerPass): tool-free single
//    calls already — read-only by construction (zero tools ⊆ read-only).
//  - Tester (verifyBuiltSite): pure deterministic code, zero model calls.
//  - Parallel coder (parallelBuild.ts): single-shot chatOnce, zero tools;
//    its shared prefix (task + architecture) is now built by one helper
//    (coderPromptSharedPrefix) so every part of one build shares
//    byte-identical prefix bytes (R1 M7: planSliceForPart no longer
//    appends the per-part title to the shared architecture).
//  - Main loop (both loops in apiOrchestrator.ts): ONE agent does planning
//    + coding + browsing + review in a single tool loop, so it cannot take
//    a per-role tool subset — and it MUST NOT (see REFERENCE ONLY above).
//    The loop therefore keeps its single stable CORE_TOOL_NAMES set,
//    offered in the same order every round.
//
// Cache-stable ordering: every model call is assembled as
//   [stable system prompt][stable tool schemas][repo map / plan file]
//   [volatile data last]
// — never a timestamp / session-id / date at the top, never a reordered
// tool list between turns. Gemini IMPLICIT caching only: explicit
// CachedContent on the free tier returned 429 limit=0 (report §2), so
// this module never creates one. assembleCacheStablePrompt enforces the
// order; promptPrefixFingerprint (sha256 of the stable prefix) is what
// the proof asserts identical across turns of one build.

import { createHash } from 'node:crypto';

export type AgentRole = 'coder' | 'reviewer' | 'tester';

/**
 * Role-minimal tool names (subsets of CORE_TOOL_NAMES in geminiService.ts).
 * Coder: read / edit / bash-type tools only — no search, browser, mail,
 * image, deploy or account tools in its schema. Reviewer: read-only.
 * Tester: bash + read only (it runs checks, it never writes).
 */
export const CODER_TOOL_NAMES: ReadonlySet<string> = new Set([
  'view_file', 'list_dir', 'grep_search', 'find_by_name',
  'read_multiple_files', 'analyze_project', 'git_status', 'git_diff',
  'compute_file_diff', 'file_grep', 'read_skill',
  'write_to_file', 'replace_file_content', 'multi_replace_file_content',
  'run_command', 'compile_applet', 'lint_applet', 'run_tests', 'run_build',
  'install_applet_package', 'install_applet_dependencies',
  'verify_live_preview', 'code_execution_sandbox',
  'move', 'delete_file', 'delete_dir',
  'plan', 'manage_task', 'debug_error_analysis', 'detect_secrets',
]);

export const REVIEWER_TOOL_NAMES: ReadonlySet<string> = new Set([
  'view_file', 'list_dir', 'grep_search', 'find_by_name',
  'read_multiple_files', 'analyze_project', 'git_status', 'git_diff',
  'compute_file_diff', 'file_grep', 'read_skill',
]);

export const TESTER_TOOL_NAMES: ReadonlySet<string> = new Set([
  'run_command', 'compile_applet', 'lint_applet', 'run_tests', 'run_build', 'verify_live_preview',
  'code_execution_sandbox', 'view_file', 'list_dir', 'grep_search',
  'read_multiple_files', 'read_skill',
]);

export const ROLE_TOOL_NAMES: Record<AgentRole, ReadonlySet<string>> = {
  coder: CODER_TOOL_NAMES,
  reviewer: REVIEWER_TOOL_NAMES,
  tester: TESTER_TOOL_NAMES,
};

/** Minimal shape of a tool declaration (FunctionDeclaration from the
 * Gemini SDK) — only the name is needed to filter. */
export interface ToolDeclarationLike {
  name?: string;
}

/**
 * Filter tool declarations to a role's minimal set. Order-preserving:
 * the input order is returned unchanged, so a filtered set is still a
 * stable prefix across turns (never a reorder).
 */
export function filterToolsForRole<T extends ToolDeclarationLike>(
  declarations: readonly T[],
  role: AgentRole,
): T[] {
  // R2-P2-S20-L15: an unknown role (JS caller / cast) used to crash on
  // `undefined.has` — return no tools instead of throwing.
  // R2-P3-S20-L11: the plain index also resolves prototype-chain names
  // ('__proto__', 'constructor', 'toString') to inherited
  // Object.prototype members — truthy, with no `.has`, so the crash
  // survived via the prototype chain. Own-property check only.
  if (!Object.prototype.hasOwnProperty.call(ROLE_TOOL_NAMES, role)) return [];
  const allowed = ROLE_TOOL_NAMES[role] as ReadonlySet<string> | undefined;
  if (!allowed) return [];
  return declarations.filter((d) => d.name !== undefined && allowed.has(d.name));
}

// ---------------------------------------------------------------------------
// Cache-stable prompt assembly
// ---------------------------------------------------------------------------

export interface CacheStablePromptParts {
  /** Stable system prompt — byte-identical across turns of one build. */
  systemPrompt: string;
  /** Stable tool schemas, serialised in a fixed order. */
  toolSchemas: string;
  /** Repo map / plan file — stable within one build phase. */
  planOrRepoMap?: string;
  /** Volatile data LAST: turn content, timestamps, session ids. */
  volatile: string;
}

/**
 * Assemble a model call in cache-stable order: stable system prompt,
 * stable tool schemas, repo map / plan file, volatile data last. Returns
 * the stable prefix (everything before the volatile tail) and the full
 * prompt. One prefix mutation invalidates everything after it, so the
 * volatile tail must never leak into the prefix.
 */
export function assembleCacheStablePrompt(parts: CacheStablePromptParts): { stablePrefix: string; full: string } {
  const stableBlocks = [parts.systemPrompt, parts.toolSchemas, parts.planOrRepoMap ?? '']
    .filter((b) => b.length > 0);
  const stablePrefix = stableBlocks.join('\n\n');
  return { stablePrefix, full: stablePrefix ? `${stablePrefix}\n\n${parts.volatile}` : parts.volatile };
}

/** The stable prefix as bytes (the exact string the provider caches). */
export function stablePrefixBytes(parts: CacheStablePromptParts): string {
  return assembleCacheStablePrompt(parts).stablePrefix;
}

/** sha256 hex of the stable prefix — equal fingerprints mean the
 * provider can reuse the cached prefix; any stable-block change (or a
 * tool reorder) changes it. */
export function promptPrefixFingerprint(parts: CacheStablePromptParts): string {
  return createHash('sha256').update(stablePrefixBytes(parts), 'utf-8').digest('hex');
}
