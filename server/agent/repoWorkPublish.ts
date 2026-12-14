// Guarded publish step for repo-work mode (slice R2).
//
// publishRepoWorkChange pushes changed files to a NEW branch and opens a
// PR — ONLY through the GitHub MCP server, ONLY via the existing
// executeMcpTool path (server/mcp/tools.ts), so the per-call audit log,
// rate limit, owner checks, and the repo allow-list gate all apply.
// There is NO fallback write path here: no git CLI push, no githubAuth
// write, no direct GitHub API call with a stored token. If MCP GitHub
// is unavailable, misconfigured, or the allow-list is empty, the call
// THROWS loudly and nothing is written anywhere.
//
// Verified MCP arg shapes — pinned @modelcontextprotocol/server-github
// 2025.4.8 (node_modules, NOT guessed):
// - push_files, dist/operations/files.js:24-30:
//     { owner, repo, branch, files: [{ path, content }], message }
//   Implementation (files.js:130-137) GETs git/refs/heads/{branch}
//   FIRST, so the branch must already exist — push_files cannot create
//   it. The publish flow therefore creates the branch first with:
// - create_branch, dist/operations/branches.js (CreateBranchSchema):
//     { owner, repo, branch, from_branch? }  (from_branch defaults to
//     the repo's default branch; createBranchFromRef resolves the SHA
//     from from_branch, else main, else master)
// - create_pull_request, dist/operations/pulls.js:69-78:
//     { owner, repo, title, body?, head, base, draft?,
//       maintainer_can_modify? }
//   A duplicate open PR for the same head/base is a 422 from GitHub
//   ("A pull request already exists for ...", GitHubValidationError,
//   dist/common/errors.js) — surfaced through MCP as an error result.
// - list_pull_requests, dist/operations/pulls.js:84-93:
//     { owner, repo, state?, head?, base?, sort?, direction?,
//       per_page?, page? }  (head filter is GitHub's `user:branch`
//     form). Used for duplicate-PR detection before creating.
// - search_repositories, dist/operations/repository.js:11-15:
//     { query, page?, perPage? }  — returns items of
//     GitHubPullRequestSchema-adjacent GitHubRepositorySchema
//     (dist/common/types.js:17-35), which carries `default_branch`.
//     There is NO get_repository tool in the 26-tool set, so the
//     default branch is read with query `repo:owner/name` and falls
//     back to opts.baseBranch when that read fails or finds nothing.
// - PR results parse as GitHubPullRequestSchema
//   (dist/common/types.js:195-220): `number`, `html_url`, `head.ref`,
//   `base.ref`, `state`.
//
// Protected branches: isProtectedBranch lives in repoWork.ts (R1) —
// the single implementation, with '.' / '..' normalization, trim and
// case-folding. It is re-exported here so existing import sites
// (R2's publish suite) keep working; there is exactly ONE copy.
import {
  isProtectedBranch, isValidGitBranchName, loadRepoWorkCheckpoint,
  saveRepoWorkCheckpoint, REPO_WORK_PUBLISH_FILE_JSON_BUDGET,
} from './repoWork.ts';
export { isProtectedBranch, isValidGitBranchName } from './repoWork.ts';
import { googleUidForPairing } from './googleSignIn.ts';
import { executeMcpTool, mcpCallBudgetRemaining, type McpTurnContext } from '../mcp/tools.ts';
import { normalizePairingId } from './googleSignIn.ts';
import { isGitHubWriteAllowed, resolveGitHubAllowedRepos } from '../mcp/servers/github.ts';
import { isSafePublishPath } from './secretDenyList.ts';
import { containsKeyMaterial } from './githubPush.ts';

/** Names a repo as "owner/name". */
export interface RepoWorkRepoParts {
  owner: string;
  repo: string;
}

/** Split "owner/name" (trimmed, lower-cased for allow-list comparison).
 * Throws on anything that is not exactly one owner + one repo name. */
export function parseRepoWorkRepo(repo: string): RepoWorkRepoParts {
  const clean = (repo || '').trim().toLowerCase();
  const parts = clean.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]
    || !/^[a-z0-9_.-]+$/.test(parts[0]) || !/^[a-z0-9_.-]+$/.test(parts[1])) {
    throw new Error(
      `Repo-work publish refused: repo must be "owner/name", got ${JSON.stringify(repo)}.`,
    );
  }
  return { owner: parts[0], repo: parts[1] };
}

/** Test seams. Production call sites pass no deps (defaults below). */
export interface RepoWorkPublishDeps {
  /** Resolve the verified Firebase uid for a pairing (default:
   * googleUidForPairing — the same identity read the MCP gate uses).
   * Null means no verified identity for this pairing. */
  resolveUid?: (pairingId: string | null) => Promise<string | null>;
  /** Resolve the effective GitHub repo allow-list for a uid (default:
   * resolveGitHubAllowedRepos — per-user doc + env, the same read path
   * the MCP call-time gate uses). */
  resolveAllowedRepos?: (uid: string) => Promise<readonly string[]>;
  /** The MCP call path (default: executeMcpTool — the same path the
   * orchestrator uses, with its audit log, rate limit, owner checks,
   * and allow-list re-check). Tests inject a mock here; production
   * NEVER passes a different implementation. */
  executeMcpTool?: (
    name: string,
    args: unknown,
    ctx: McpTurnContext,
  ) => Promise<Record<string, unknown>>;
  /** Base branch the caller believes the work is based on (only used
   * by assertRepoWorkPublishAllowed's branch !== base-branch check).
   * publishRepoWorkChange always supplies its opts.baseBranch. */
  baseBranch?: string;
  /** M2 (pass3 S09) test seam: remaining MCP calls in the current
   * rate window for (bucket, server). Default: mcpCallBudgetRemaining
   * — the same window executeMcpTool enforces. */
  mcpBudgetRemaining?: (bucket: string, serverId: string) => number;
}

const DEFAULT_DEPS: Required<Pick<RepoWorkPublishDeps, 'resolveUid' | 'resolveAllowedRepos' | 'executeMcpTool'>> = {
  resolveUid: (pairingId) => googleUidForPairing(pairingId),
  resolveAllowedRepos: (uid) => resolveGitHubAllowedRepos(uid),
  executeMcpTool: (name, args, ctx) => executeMcpTool(name, args, ctx),
};

function resolveDeps(deps?: RepoWorkPublishDeps): {
  resolveUid: NonNullable<RepoWorkPublishDeps['resolveUid']>;
  resolveAllowedRepos: NonNullable<RepoWorkPublishDeps['resolveAllowedRepos']>;
  executeMcpTool: NonNullable<RepoWorkPublishDeps['executeMcpTool']>;
  baseBranch?: string;
} {
  return {
    resolveUid: deps?.resolveUid ?? DEFAULT_DEPS.resolveUid,
    resolveAllowedRepos: deps?.resolveAllowedRepos ?? DEFAULT_DEPS.resolveAllowedRepos,
    executeMcpTool: deps?.executeMcpTool ?? DEFAULT_DEPS.executeMcpTool,
    baseBranch: deps?.baseBranch,
  };
}

/**
 * Guard: throws a loud, specific error unless ALL of these hold:
 * - repo parses as "owner/name";
 * - branch is non-empty and not a protected branch (main/master,
 *   case-insensitive, trimmed, after '.' / '..' resolution);
 * - branch is not the base branch (when deps.baseBranch is known —
 *   publishRepoWorkChange always supplies it);
 * - branch AND base branch are valid git branch names (no '..',
 *   no '%', no invalid ref characters, no '.' / '..' / empty segments —
 *   the MCP server never validates names, see isValidGitBranchName);
 * - branch starts with "repo-work/" (repo-work mode publishes only
 *   to its own derived branches — never to an arbitrary branch);
 * - the pairing resolves to a verified uid (no identity => no publish);
 * - the repo is in the allow-list, re-checked at CALL time through the
 *   same read path the MCP gate uses (resolveGitHubAllowedRepos:
 *   per-user doc + GITHUB_MCP_ALLOWED_REPOS env). An empty list, an
 *   unreadable list, or a missing uid all FAIL CLOSED (refused).
 *
 * This is a pre-flight check only — executeMcpTool re-enforces the
 * allow-list at call time, so a list change between this check and the
 * push is still caught there.
 */
export async function assertRepoWorkPublishAllowed(
  repo: string,
  branch: string,
  pairingId?: string | null,
  deps?: RepoWorkPublishDeps,
): Promise<void> {
  const { owner, repo: repoName } = parseRepoWorkRepo(repo);
  const cleanBranch = (branch || '').trim();
  if (!cleanBranch) {
    throw new Error('Repo-work publish refused: branch must not be empty.');
  }
  if (isProtectedBranch(cleanBranch)) {
    throw new Error(
      `Repo-work publish refused: "${cleanBranch}" is a protected branch (main/master). `
      + 'Repo-work publishes only to a new feature branch — never to main or master.',
    );
  }
  const baseBranch = (deps?.baseBranch || '').trim();
  if (baseBranch && cleanBranch.toLowerCase() === baseBranch.toLowerCase()) {
    throw new Error(
      `Repo-work publish refused: branch "${cleanBranch}" is the base branch (${baseBranch}). `
      + 'Publish to a new branch, never to the base branch.',
    );
  }
  // Branch-shape validation (H1 + M-A): reject '..', '%'
  // (percent-encoded traversal, e.g. '%2e%2e'), invalid ref
  // characters, leading/trailing '/', '.lock', and '.' / '..' /
  // empty segments — the MCP server never validates branch names and
  // fetch normalizes dot-segments, so a traversal branch would
  // otherwise target main. Runs AFTER the protected check so a
  // traversal to main is still reported as a protected branch.
  if (!isValidGitBranchName(cleanBranch)) {
    throw new Error(
      `Repo-work publish refused: branch "${cleanBranch}" is not a valid git branch name — `
      + 'it must not contain ".." or "%", whitespace, or ~ ^ : ? * [ \\, must not start or end with "/", '
      + 'must not end with ".lock", and must not contain "." / ".." / empty path segments.',
    );
  }
  if (baseBranch && !isValidGitBranchName(baseBranch)) {
    throw new Error(
      `Repo-work publish refused: base branch "${baseBranch}" is not a valid git branch name.`,
    );
  }
  if (!cleanBranch.toLowerCase().startsWith('repo-work/')) {
    throw new Error(
      `Repo-work publish refused: branch "${cleanBranch}" is not a repo-work branch — `
      + 'repo-work publishes only to branches derived by deriveRepoWorkBranch (repo-work/*), '
      + 'never to an arbitrary branch.',
    );
  }
  const d = resolveDeps(deps);
  let uid: string | null = null;
  try {
    uid = await d.resolveUid(pairingId ?? null);
  } catch {
    uid = null;
  }
  if (!uid) {
    throw new Error(
      'Repo-work publish refused: no verified signed-in identity for this pairing — '
      + 'MCP GitHub tools need a signed-in owner session, so the publish cannot be attributed.',
    );
  }
  let allowed: readonly string[];
  try {
    allowed = await d.resolveAllowedRepos(uid);
  } catch (err) {
    throw new Error(
      'Repo-work publish refused: the GitHub repo allow-list could not be read '
      + `(failing closed): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!allowed || allowed.length === 0) {
    throw new Error(
      `Repo-work publish refused: the GitHub repo allow-list is empty — no repo is allowed. `
      + `Add "${owner}/${repoName}" in Keys → MCP Servers (GitHub) or GITHUB_MCP_ALLOWED_REPOS.`,
    );
  }
  if (!isGitHubWriteAllowed('push_files', { owner, repo: repoName }, allowed)) {
    throw new Error(
      `Repo-work publish refused: repo "${owner}/${repoName}" is not in the GitHub allow-list. `
      + 'Add it in Keys → MCP Servers (GitHub) or GITHUB_MCP_ALLOWED_REPOS.',
    );
  }
}

export interface RepoWorkPublishFile {
  path: string;
  content: string;
}

export interface RepoWorkPublishOpts {
  repo: string;
  branch: string;
  baseBranch: string;
  files: RepoWorkPublishFile[];
  commitMessage: string;
  prTitle: string;
  prBody: string;
  issueNumber?: number;
  pairingId?: string | null;
  /** Open the PR as a DRAFT (default true — a repo-work PR is never
   * ready for review until the owner looks at it). Pass false only
   * for an explicit ready-for-review publish. */
  draft?: boolean;
  /** Chat session id of the repo-work run. Required for the M1
   * branch-provenance check: when create_branch reports the branch
   * already exists, the checkpoint for this session must record the
   * same repo + branch, or the push is refused. */
  sessionId?: string;
  /** M2: baseBranch was captured from the clone (the branch actually
   * checked out). When true it wins over the search lookup and a
   * failed lookup is harmless; when false/absent the default branch
   * MUST resolve via search or publish refuses before creating a
   * branch — never a silent 'main' guess. */
  baseBranchKnown?: boolean;
  /** M5: the turn's verified uid, resolved once by the orchestrator
   * preflight (gate uid === publish uid). When supplied, publish does
   * not re-resolve identity from the pairing slot. */
  googleSub?: string | null;
  /** H2: called the moment this run has created the push branch, so
   * the flow checkpoints publishAttemptedAt with the run. */
  onPublishAttempted?: () => void;
  /** M3 (pass3 S09): user pressed Stop — checked before branch
   * creation, before every push chunk, and before PR creation, so a
   * stop during the publish window stops further outward writes. The
   * flow checkpoints 'tested' + marker, so resume can finish later. */
  isCancelled?: () => boolean;
}

/** H1: per-call args budget for push_files / create_pull_request —
 * safely under the MCP 64K args cap (MCP_MAX_ARGS_JSON_CHARS). */
export const REPO_WORK_PUBLISH_ARGS_BUDGET = REPO_WORK_PUBLISH_FILE_JSON_BUDGET;

/**
 * H1 (pass2 S09): split the change set into push_files chunks whose
 * JSON stays under the budget. A single file that cannot fit in one
 * chunk throws a clear size error — the caller refuses BEFORE
 * creating the branch, so no orphan branch is left behind.
 */
export function chunkRepoWorkPublishFiles(
  files: RepoWorkPublishFile[],
  budget: number = REPO_WORK_PUBLISH_ARGS_BUDGET,
): RepoWorkPublishFile[][] {
  const chunks: RepoWorkPublishFile[][] = [];
  let current: RepoWorkPublishFile[] = [];
  let currentSize = 2; // []
  for (const file of files) {
    const fileSize = JSON.stringify(file).length + 1;
    if (fileSize + 2 > budget) {
      throw new Error(
        `Repo-work publish refused: file "${file.path}" is too large to publish `
        + `(${file.content.length} chars; one push_files call is capped at about ${budget} chars of JSON). `
        + 'Split the change into smaller files or publish this file manually — nothing was pushed.',
      );
    }
    if (current.length > 0 && currentSize + fileSize > budget) {
      chunks.push(current);
      current = [];
      currentSize = 2;
    }
    current.push(file);
    currentSize += fileSize;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** Truncate PR body/title/commit text so the create_pull_request args
 * always fit the MCP cap (H1: a long free-text task used to fail the
 * PR step after the push had already succeeded). */
function capPublishText(text: string, max: number, label: string): string {
  const clean = text ?? '';
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max)}

… (${label} truncated to fit the publish size limit)`;
}

/**
 * Push file paths must be repo-relative, must not escape the repo
 * ('..' segments, absolute paths), and must not touch
 * `.github/workflows/` (a workflow file in the change set would run
 * on merge — it deserves a human review, not a silent push).
 */
export function isSafeRepoWorkPushPath(filePath: string): boolean {
  return isSafePublishPath(filePath);
}

export interface RepoWorkPublishResult {
  branch: string;
  /** The repo's real default branch, as resolved by the
   * search_repositories lookup (falls back to the caller's
   * baseBranch when the lookup fails). The caller checkpoints this
   * value, not its 'main' guess, so the stored base and the
   * 'pushed' manual-PR message name the true base (L-s09). */
  defaultBranch: string;
  prNumber?: number;
  prUrl?: string;
}

/** One MCP tool call through the (possibly mocked) executeMcpTool path.
 * executeMcpTool returns { content } on success and { error } on any
 * failure (it never throws for a per-server failure) — so an { error }
 * result is turned into a LOUD throw here. Never silent, never a
 * fallback to another write path. */
async function callMcp(
  executeMcpTool: NonNullable<RepoWorkPublishDeps['executeMcpTool']>,
  ctx: McpTurnContext,
  toolName: string,
  args: Record<string, unknown>,
  what: string,
): Promise<Record<string, unknown>> {
  let result: Record<string, unknown>;
  try {
    result = await executeMcpTool(toolName, args, ctx);
  } catch (err) {
    throw new Error(
      `Repo-work publish failed: MCP GitHub ${what} threw (${toolName}): `
      + `${err instanceof Error ? err.message : String(err)} — no other write path was attempted.`,
    );
  }
  if (!result || typeof result !== 'object') {
    throw new Error(
      `Repo-work publish failed: MCP GitHub ${what} returned no usable result (${toolName}). `
      + 'GitHub MCP is unavailable or misconfigured — no other write path was attempted.',
    );
  }
  if (typeof result.error === 'string' && result.error) {
    throw new Error(
      `Repo-work publish failed: MCP GitHub ${what} refused (${toolName}): ${result.error} `
      + '— no other write path was attempted.',
    );
  }
  return result;
}

/** Parse the JSON text content an MCP tool returns. The GitHub MCP
 * server returns JSON.stringify(result) as the single text block, and
 * executeMcpTool surfaces it as `content`. */
function parseMcpJsonContent(result: Record<string, unknown>, what: string): unknown {
  const content = result.content;
  if (typeof content !== 'string' || !content.trim()) return null;
  try {
    return JSON.parse(content);
  } catch {
    throw new Error(
      `Repo-work publish failed: MCP GitHub ${what} returned content that is not JSON — `
      + 'cannot verify the result, refusing to continue.',
    );
  }
}

function isAlreadyExistsError(err: unknown): boolean {
  // Pass3 C10-L9: narrow — any error merely containing "already
  // exists" (e.g. a file-content validation message) used to take
  // the idempotent-success path.
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /reference already exists|pull request already exists|already exists for/i.test(msg);
}

/** Minimal shape of a GitHub PR as returned by list/create_pull_request
 * (GitHubPullRequestSchema, dist/common/types.js:195-220). */
interface McpPullRequest {
  number?: unknown;
  html_url?: unknown;
  head?: { ref?: unknown; repo?: { full_name?: unknown } | null; user?: { login?: unknown } | null };
  state?: unknown;
}

function asPullRequest(value: unknown): McpPullRequest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as McpPullRequest;
}

function pullRequestIdentity(pr: McpPullRequest): { prNumber: number; prUrl: string } | null {
  if (typeof pr.number !== 'number' || typeof pr.html_url !== 'string' || !pr.html_url) return null;
  return { prNumber: pr.number, prUrl: pr.html_url };
}

/**
 * Guarded publish: push files to a NEW branch and open a PR, MCP-only.
 *
 * (a) assertRepoWorkPublishAllowed first (allow-list re-check, protected
 *     branch, branch !== base branch, verified identity).
 * (b) create the branch from the base (push_files cannot create a
 *     branch — it GETs the ref first), then push_files to it, then
 *     create_pull_request with base = the repo's default branch.
 * (c) The default branch is read via MCP search_repositories
 *     (query `repo:owner/name` → item.default_branch); when that read
 *     fails or finds nothing, opts.baseBranch is used. If the resolved
 *     default differs from opts.baseBranch, branch !== resolved-default
 *     is re-checked before anything is written.
 * (d) Idempotency: a branch that already exists (create_branch 422)
 *     continues to the PR step ONLY when the checkpoint for this
 *     session records the same repo + branch (M1 provenance — a
 *     foreign same-named branch is refused, never pushed to). A push
 *     failure is never tolerated (M4 — the upstream push has no
 *     "already exists" success path). An already-open PR for the
 *     branch is returned (number + URL) instead of opening a
 *     duplicate — detected with list_pull_requests before creating,
 *     and again after a duplicate 422 from create.
 * (e) If MCP GitHub is unavailable, misconfigured, or the allow-list
 *     is empty, this THROWS loudly. It NEVER falls back to git CLI,
 *     githubAuth, or a direct GitHub API call.
 */
export async function publishRepoWorkChange(
  opts: RepoWorkPublishOpts,
  deps?: RepoWorkPublishDeps,
): Promise<RepoWorkPublishResult> {
  const { owner, repo: repoName } = parseRepoWorkRepo(opts.repo);
  const branch = (opts.branch || '').trim();
  const baseBranchOpt = (opts.baseBranch || '').trim();
  if (!branch) {
    throw new Error('Repo-work publish refused: branch must not be empty.');
  }
  if (!baseBranchOpt) {
    throw new Error('Repo-work publish refused: baseBranch must not be empty.');
  }
  if (!Array.isArray(opts.files) || opts.files.length === 0) {
    throw new Error('Repo-work publish refused: files must be a non-empty list.');
  }
  for (const file of opts.files) {
    if (!file || typeof file.path !== 'string' || !file.path.trim()
      || typeof file.content !== 'string') {
      throw new Error('Repo-work publish refused: every file needs a non-empty path and a string content.');
    }
    // Pass1 A10-H2/M2: key material in the CONTENT is refused too.
    if (typeof file.content === 'string' && containsKeyMaterial(file.content)) {
      throw new Error(
        `Repo-work publish refused: ${JSON.stringify(file.path)} contains key material (a private key or provider token shape) — remove it and use an env var/secret store. Nothing was pushed.`,
      );
    }
    if (!isSafeRepoWorkPushPath(file.path)) {
      throw new Error(
        `Repo-work publish refused: unsafe push file path ${JSON.stringify(file.path)} — `
        + 'paths must be repo-relative, must not escape with "..", and must not touch .github/workflows/.',
      );
    }
  }
  if (!(opts.commitMessage || '').trim()) {
    throw new Error('Repo-work publish refused: commitMessage must not be empty.');
  }
  if (!(opts.prTitle || '').trim()) {
    throw new Error('Repo-work publish refused: prTitle must not be empty.');
  }
  // L3: duplicate paths would push duplicate entries — refuse loudly
  // (collectRepoWorkPublishFiles dedupes upstream).
  const seenPaths = new Set<string>();
  for (const file of opts.files) {
    if (seenPaths.has(file.path)) {
      throw new Error(`Repo-work publish refused: duplicate changed file path ${JSON.stringify(file.path)}.`);
    }
    seenPaths.add(file.path);
  }
  // H1 preflight: chunk now, before the guard and before any MCP
  // write — a single oversize file refuses here, not after the branch
  // was created. The envelope (owner/repo/branch/message) rides on
  // top of the chunk JSON, so leave headroom under the 64K cap.
  const fileChunks = chunkRepoWorkPublishFiles(opts.files);
  // M3: cancellation gate inside publish.
  const throwIfCancelled = (): void => {
    if (opts.isCancelled?.()) {
      throw new Error(
        'Repo-work publish cancelled by the user (Stop) — no further files were pushed and no PR was opened. '
        + 'Send "continue" (or re-send the same request) to resume publishing on the same branch.',
      );
    }
  };
  throwIfCancelled();
  // M2 (pass3 S09): every chunk is a separate executeMcpTool call
  // against the 100-calls/10-min (pairing, server) budget. A large
  // change set used to hit the budget mid-push, leaving partial chunk
  // commits on the branch with no PR. Preflight BEFORE any MCP call:
  // chunks + fixed calls (branch, list, create PR, possible re-list,
  // plus the default-branch search when the base is unknown) must fit
  // the remaining window, or refuse cleanly with nothing pushed.
  {
    const bucket = normalizePairingId(opts.pairingId ?? null)
      ?? ((opts.googleSub || '').trim() ? `uid:${(opts.googleSub as string).trim()}` : 'anonymous');
    const remaining = deps?.mcpBudgetRemaining
      ? deps.mcpBudgetRemaining(bucket, 'github')
      : mcpCallBudgetRemaining(bucket, 'github');
    const fixedCalls = 4 + (opts.baseBranchKnown ? 0 : 1);
    const needed = fileChunks.length + fixedCalls;
    if (needed > remaining) {
      throw new Error(
        `Repo-work publish refused: this change needs about ${needed} GitHub MCP calls `
        + `(${fileChunks.length} push chunk(s) + ${fixedCalls} branch/PR calls) but only ${remaining} `
        + 'call(s) remain in the current 10-minute MCP budget window — pushing now would stop '
        + 'part-way with partial commits and no PR. Nothing was pushed; wait for the window to '
        + 'reset and re-send the same request, or split the change into smaller tasks.',
      );
    }
  }
  const commitMessage = capPublishText(opts.commitMessage, 500, 'commit message');
  const prTitle = capPublishText(opts.prTitle, 256, 'PR title');
  const prBodyCapped = capPublishText(opts.prBody ?? '', 40_000, 'PR body');
  // Pass3 C10-M4: free-text publish fields are key-scanned too.
  if (containsKeyMaterial(commitMessage) || containsKeyMaterial(prTitle) || containsKeyMaterial(prBodyCapped)) {
    throw new Error('Repo-work publish refused: the commit message / PR title / PR body contains key material — remove it. Nothing was pushed.');
  }

  const d = resolveDeps(deps);
  // M5: one identity for gate + publish. When the orchestrator
  // preflight supplied the turn uid, use exactly that; only direct
  // callers without one fall back to the pairing-slot resolution.
  const suppliedUid = (opts.googleSub || '').trim() || null;
  const effectiveDeps: RepoWorkPublishDeps = suppliedUid
    ? { ...deps, resolveUid: async () => suppliedUid }
    : (deps ?? {});

  // (a) Guard first — with the caller's base branch, so branch ===
  // base branch is refused before any MCP write is attempted.
  await assertRepoWorkPublishAllowed(opts.repo, branch, opts.pairingId ?? null, {
    ...effectiveDeps,
    baseBranch: baseBranchOpt,
  });

  // The MCP turn context: uid from the same identity read the gate
  // uses. Without it executeMcpTool refuses outright — which is the
  // loud failure we want, never a silent fallback.
  let uid: string | null = suppliedUid;
  if (!uid) {
    try {
      uid = await d.resolveUid(opts.pairingId ?? null);
    } catch {
      uid = null;
    }
  }
  if (!uid) {
    throw new Error(
      'Repo-work publish failed: no verified signed-in identity for this pairing — '
      + 'MCP GitHub is unavailable for this session. No other write path was attempted.',
    );
  }
  const ctx: McpTurnContext = { googleSub: uid, pairingId: opts.pairingId ?? null };
  const repoLabel = `${owner}/${repoName}`;

  // (c) Default/base branch (M2). A base captured from the clone
  // (baseBranchKnown) is the branch the files were actually edited
  // on — it wins outright and no search is needed. Otherwise the
  // default MUST resolve via search_repositories: a failed/empty
  // lookup refuses BEFORE any branch is created, never a silent
  // 'main' guess that opens the PR against the wrong base.
  let defaultBranch = baseBranchOpt;
  if (!opts.baseBranchKnown) {
    let resolved: string | null = null;
    try {
      const search = await callMcp(
        d.executeMcpTool,
        ctx,
        'mcp_github_search_repositories',
        { query: `repo:${repoLabel}` },
        'default-branch lookup',
      );
      const found = parseMcpJsonContent(search, 'default-branch lookup');
      const items = (found as { items?: unknown } | null)?.items;
      if (Array.isArray(items)) {
        const match = items.find((item) => {
          const it = item as { full_name?: unknown } | null;
          return it && typeof it.full_name === 'string'
            && it.full_name.toLowerCase() === repoLabel;
        }) as { default_branch?: unknown } | undefined;
        if (match && typeof match.default_branch === 'string' && match.default_branch.trim()) {
          resolved = match.default_branch.trim();
        }
      }
    } catch {
      resolved = null;
    }
    if (!resolved) {
      throw new Error(
        `Repo-work publish refused: the default branch of ${repoLabel} could not be determined `
        + '(the repository lookup failed or returned no match) and no base branch was captured '
        + 'from the clone — refusing to guess "main" and open a PR against the wrong base. '
        + 'Nothing was pushed; re-run the request.',
      );
    }
    defaultBranch = resolved;
  }
  if (branch.toLowerCase() === defaultBranch.toLowerCase()) {
    throw new Error(
      `Repo-work publish refused: branch "${branch}" is the repo's default branch (${defaultBranch}). `
      + 'Publish to a new branch, never to the default branch.',
    );
  }

  // (b) Create the branch from the default branch. push_files cannot
  // create it (it GETs the ref first), so this step is required.
  // "Reference already exists" (422) continues ONLY when the branch
  // is ours: the checkpoint for this session must record the same
  // repo + branch (M1 provenance). A foreign same-named branch is
  // refused loudly — never push to a branch this run did not create.
  // (Also validate the resolved default branch shape: it feeds
  // from_branch, which lands in a URL path.)
  if (!isValidGitBranchName(defaultBranch)) {
    throw new Error(
      `Repo-work publish refused: resolved default branch "${defaultBranch}" is not a valid git branch name.`,
    );
  }
  // H2 provenance: record the marker the moment THIS run creates the
  // branch — in the flow ctx (via callback) and in the checkpoint —
  // so a later retry can prove the branch is ours. A checkpoint that
  // only records the intended branch (written before publish on every
  // run) proves nothing and must never authorise pushing to a
  // pre-existing foreign branch.
  const recordPublishAttempt = async (): Promise<void> => {
    try { opts.onPublishAttempted?.(); } catch { /* marker callback is best-effort */ }
    const sessionId = (opts.sessionId || '').trim();
    if (!sessionId) return;
    try {
      const state = await loadRepoWorkCheckpoint(sessionId, opts.pairingId ?? null);
      if (state && state.repo.toLowerCase() === repoLabel && state.branch === branch
        && !state.publishAttemptedAt) {
        await saveRepoWorkCheckpoint({ ...state, publishAttemptedAt: Date.now() });
      }
    } catch { /* checkpoint marker is best-effort; the flow ctx carries it too */ }
  };
  throwIfCancelled();
  try {
    await callMcp(
      d.executeMcpTool,
      ctx,
      'mcp_github_create_branch',
      { owner, repo: repoName, branch, from_branch: defaultBranch },
      'branch creation',
    );
    await recordPublishAttempt();
  } catch (err) {
    if (!isAlreadyExistsError(err)) throw err;
    const sessionId = (opts.sessionId || '').trim();
    let ours = false;
    if (sessionId) {
      const state = await loadRepoWorkCheckpoint(sessionId, opts.pairingId ?? null);
      // Ours ONLY with the publish marker from a previous attempt of
      // this run, in a non-terminal phase. 'done'/'pr-opened' means
      // that run finished (its PR may be merged) — re-pushing onto
      // its branch would hijack it.
      ours = !!state
        && state.repo.toLowerCase() === repoLabel
        && state.branch === branch
        && typeof state.publishAttemptedAt === 'number'
        && state.publishAttemptedAt > 0
        && (state.phase === 'tested' || state.phase === 'failed' || state.phase === 'pushed');
    }
    if (!ours) {
      throw new Error(
        `Repo-work publish refused: branch "${branch}" already exists in ${repoLabel} `
        + 'and this run did not create it (no publish marker for this run) — refusing to push to a branch this run '
        + 'did not create. Re-run the request with a different task so a new branch is derived.',
      );
    }
  }

  // (b) Push the files to the new branch in budget-sized chunks (H1:
  // one push_files call for the whole set exceeded the MCP 64K args
  // cap for any medium change). Each chunk is its own commit. Any
  // failure fails LOUDLY (M4): tolerating a failed push would
  // silently yield a PR for unpushed content. Paths are pushed
  // exactly as given — never trimmed into a different file (L3).
  for (let i = 0; i < fileChunks.length; i++) {
    throwIfCancelled();
    const chunk = fileChunks[i];
    await callMcp(
      d.executeMcpTool,
      ctx,
      'mcp_github_push_files',
      {
        owner,
        repo: repoName,
        branch,
        files: chunk.map((f) => ({ path: f.path, content: f.content })),
        message: fileChunks.length > 1
          ? `${commitMessage} (part ${i + 1}/${fileChunks.length})`
          : commitMessage,
      },
      'file push',
    );
    await recordPublishAttempt();
  }

  // (d) Duplicate-PR detection before creating: an open PR whose head
  // is this branch (same base) is the existing PR — return it.
  const listOpenPrsForBranch = async (): Promise<McpPullRequest | null> => {
    const listed = await callMcp(
      d.executeMcpTool,
      ctx,
      'mcp_github_list_pull_requests',
      { owner, repo: repoName, state: 'open', head: `${owner}:${branch}`, base: defaultBranch },
      'pull-request listing',
    );
    const parsed = parseMcpJsonContent(listed, 'pull-request listing');
    if (!Array.isArray(parsed)) return null;
    for (const item of parsed) {
      const pr = asPullRequest(item);
      if (!pr) continue;
      const headRef = typeof pr.head?.ref === 'string' ? pr.head.ref : '';
      if (!headRef || headRef.toLowerCase() !== branch.toLowerCase()) continue;
      // Pass3 C10-L9: branch name alone is not identity — a fork's
      // same-named branch PR must not be adopted as ours. When the
      // payload names the head repo/owner, it must be this repo.
      const headRepo = typeof pr.head?.repo?.full_name === 'string' ? pr.head.repo.full_name : '';
      if (headRepo && headRepo.toLowerCase() !== repoLabel.toLowerCase()) continue;
      const headUser = typeof pr.head?.user?.login === 'string' ? pr.head.user.login : '';
      if (!headRepo && headUser && headUser.toLowerCase() !== owner.toLowerCase()) continue;
      return pr;
    }
    return null;
  };

  let existing: McpPullRequest | null = null;
  try {
    existing = await listOpenPrsForBranch();
  } catch (err) {
    // Listing is best-effort idempotency help, not the write itself:
    // a failed list must not block the PR step — the create below
    // still reports a duplicate 422, which is handled the same way.
    // But a refused/unavailable MCP here means the create below will
    // fail loudly anyway; do not mask that.
    if (err instanceof Error && /MCP GitHub .* refused/i.test(err.message)) throw err;
    existing = null;
  }
  if (existing) {
    const identity = pullRequestIdentity(existing);
    if (identity) return { branch, defaultBranch, ...identity };
  }

  // (b) Open the PR: head = new branch, base = repo default branch.
  // The issue link lives in the PR body already (buildRepoWorkPrBody
  // emits 'Fixes #N') — no second 'Closes #N' is appended here (L1:
  // one link, not two). Draft by default (opts.draft !== false): a
  // repo-work PR is never ready for review until the owner looks at
  // it — the create_pull_request schema supports `draft`.
  throwIfCancelled();
  const prBody = prBodyCapped;
  const draft = opts.draft !== false;
  let created: Record<string, unknown>;
  try {
    created = await callMcp(
      d.executeMcpTool,
      ctx,
      'mcp_github_create_pull_request',
      { owner, repo: repoName, title: prTitle, body: prBody, head: branch, base: defaultBranch, draft },
      'pull-request creation',
    );
  } catch (err) {
    if (!isAlreadyExistsError(err)) throw err;
    // Duplicate 422 from GitHub: a PR for this branch already exists
    // (e.g. created between the list and the create). Re-list and
    // return it instead of opening a second one.
    const again = await listOpenPrsForBranch();
    if (again) {
      const identity = pullRequestIdentity(again);
      if (identity) return { branch, defaultBranch, ...identity };
    }
    throw new Error(
      `Repo-work publish failed: GitHub reports a pull request already exists for branch "${branch}", `
      + 'but listing open pull requests did not find it — refusing to guess. No duplicate was created.',
    );
  }
  const createdPr = asPullRequest(parseMcpJsonContent(created, 'pull-request creation'));
  const identity = createdPr ? pullRequestIdentity(createdPr) : null;
  if (!identity) {
    throw new Error(
      'Repo-work publish failed: MCP GitHub pull-request creation returned no pull-request number/URL — '
      + 'cannot confirm the PR exists, refusing to report success.',
    );
  }
  return { branch, defaultBranch, ...identity };
}
