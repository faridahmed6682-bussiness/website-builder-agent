// "Connect repo" preview (Part A) — client-side mirror of the
// server's repo-work derivation (server/agent/repoWork.ts
// deriveRepoWorkBranch + the PR title in apiOrchestrator.ts
// buildRepoWorkStepDeps). The server re-derives both and is the
// authority; this is only the BEFORE-you-click preview, so the button
// shows the repo, the branch, and what will be pushed. Parity is
// pinned by server/agent/__tests__/test-repo-work-flow.ts — keep the
// two in sync when either changes.

/** Max total branch length — mirrors MAX_REPO_WORK_BRANCH_LEN. */
export const REPO_WORK_BRANCH_MAX_LEN = 70;

function slugifyTask(task?: string): string {
  const folded = (task ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  return folded.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/**
 * Derive the push branch for a repo-work run. Format:
 *   repo-work/issue-<n>-<task-slug>   (with an issue)
 *   repo-work/<task-slug>             (task only)
 *   repo-work/issue-<n>               (issue, empty task)
 *   repo-work/task                    (empty task, no issue)
 * Deterministic, ASCII-only, at most 70 chars, no trailing dash,
 * never main/master (the 'repo-work/' prefix makes that structural).
 */
export function deriveRepoWorkBranchPreview(
  repo: string,
  issueNumber?: number,
  task?: string,
): string {
  void repo;
  const slug = slugifyTask(task);
  const hasIssue = typeof issueNumber === 'number' && Number.isFinite(issueNumber) && issueNumber > 0;
  let branch = 'repo-work/';
  if (hasIssue) branch += `issue-${Math.trunc(issueNumber as number)}`;
  if (slug) branch += `${hasIssue ? '-' : ''}${slug}`;
  else if (!hasIssue) branch += 'task';
  if (branch.length > REPO_WORK_BRANCH_MAX_LEN) {
    branch = branch.slice(0, REPO_WORK_BRANCH_MAX_LEN).replace(/-+$/, '');
  }
  return branch;
}

/** PR title for a repo-work run: "Fix #N: <task>" with an issue,
 * otherwise the task — at most 120 chars. Mirrors the server. */
export function buildRepoWorkPrTitlePreview(issueNumber?: number, task?: string): string {
  const title = (issueNumber !== undefined ? `Fix #${issueNumber}: ${task ?? ''}` : (task ?? '')).slice(0, 120);
  return title;
}

/** The shape the "Connect repo" button dispatches to the chat turn. */
export interface RepoWorkButtonRequest {
  repo: string;
  issueNumber?: number;
  task: string;
}

/** Client-side shape check for a "Connect repo" request: repo must be
 * owner/name, task non-empty, issue a positive integer when given.
 * The server re-validates everything and throws loudly on anything
 * malformed — this only gates the button so an obviously bad request
 * never leaves the Keys tab. */
export function isValidRepoWorkButtonRequest(
  repo: string,
  issueNumber: number | undefined,
  task: string,
): boolean {
  const parts = (repo || '').trim().split('/');
  if (parts.length !== 2) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(parts[0])) return false;
  if (!/^[A-Za-z0-9_.-]+$/.test(parts[1])) return false;
  if (!(task || '').trim()) return false;
  if (issueNumber !== undefined && (!Number.isInteger(issueNumber) || issueNumber <= 0)) return false;
  return true;
}
