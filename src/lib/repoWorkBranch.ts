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

/** Client-side mirror of the server's REPO_WORK_FILE_EXTENSIONS
 * (server/agent/repoWork.ts) — keep the two sets in sync. The client
 * bundle cannot import server code, so this is a deliberate duplicate:
 * it only gates the button preview, the server re-checks at push time
 * and is the authority. */
export const REPO_WORK_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'json', 'json5',
  'md', 'mdx', 'html', 'htm', 'css', 'scss', 'sass', 'less',
  'py', 'rb', 'go', 'rs', 'java', 'kt', 'kts', 'swift', 'php',
  'c', 'h', 'cpp', 'hpp', 'cs', 'dart', 'lua', 'pl', 'r', 'ex', 'exs',
  'erl', 'hs', 'ml', 'clj', 'scala', 'groovy', 'sh', 'bash', 'zsh',
  'ps1', 'bat', 'cmd', 'yaml', 'yml', 'toml', 'xml', 'txt', 'csv', 'sql',
  'lock', 'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'ico', 'pdf',
  'zip', 'tar', 'gz', 'mp3', 'mp4', 'mov', 'wav', 'wasm',
  'vue', 'svelte', 'astro', 'prisma', 'graphql', 'gql', 'env', 'ini',
  'cfg', 'conf', 'gradle', 'properties', 'tf', 'hcl', 'git',
]);

/** Client-side mirror of the server's looksLikeRepoWorkFilePath
 * (server/agent/repoWork.ts): true when an owner/repo-name pair reads
 * as a file path rather than a repo — the repo segment ends in a known
 * file extension, or carries a second dot (a/b.c.d). A real dotted repo
 * (owner/my.repo) carries one dot and no known extension, so it passes.
 * Parity is pinned by server/agent/__tests__/test-repo-work-flow.ts. */
export function looksLikeRepoWorkFilePath(owner: string, repoName: string): boolean {
  void owner;
  const name = (repoName ?? '').trim();
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return false;
  const ext = name.slice(dot + 1).toLowerCase();
  if (REPO_WORK_FILE_EXTENSIONS.has(ext)) return true;
  if (name.indexOf('.') !== dot) return true;
  return false;
}

/** Why a "Connect repo" start must not dispatch right now, or null
 * when it may start. Mirrors the two silent no-op guards in App.tsx
 * handleSend (a turn already running, cooldown > 0): the button path
 * used to close the Keys modal and then vanish into handleSend's
 * silent return, so the user saw nothing. The caller surfaces the
 * returned message as a visible error instead. Pinned by
 * server/agent/__tests__/test-repo-work-flow.ts. */
export function repoWorkStartBlockedMessage(
  turnRunning: boolean,
  cooldownSeconds: number,
): string | null {
  if (turnRunning) return 'A turn is already running — wait for it to finish before starting repo work.';
  if (cooldownSeconds > 0) return `Please wait ${Math.ceil(cooldownSeconds)}s before starting repo work.`;
  return null;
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
  // File-path guard (audit fix, FreeAI): "types/ecommerce.ts" is a
  // file reference, not a repo — without this the button showed a
  // branch preview and only failed loudly server-side.
  if (looksLikeRepoWorkFilePath(parts[0], parts[1])) return false;
  if (!(task || '').trim()) return false;
  if (issueNumber !== undefined && (!Number.isInteger(issueNumber) || issueNumber <= 0)) return false;
  return true;
}
