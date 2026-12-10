// Repo-work mode (R1, 2026-12-07) — "work on an existing repo" (item 5
// of the 2026-12-04 AI Studio-like plan, ordered 2026-12-07 01:04).
//
// The user gives a repo (owner/repo) + an issue number or task
// description; the agent imports/clones the repo, reads the issue via
// the MCP GitHub tools, makes the code change with the existing coder
// path, runs build/tests, and publishes to a NEW branch + opens a PR.
//
// This module owns the pure core: request parsing, branch derivation,
// the protected-branch guard, the PR body, the checkpoint store, the
// narrow resume helper, and the phase machine. The orchestrator
// (server/agent/apiOrchestrator.ts) wires the real step implementations
// (github_import, MCP get_issue, the coder sub-turn, run_build /
// run_tests, the R2 publish module) into runRepoWorkFlow.
//
// SAFETY — the three gates every repo-work run must pass (enforced by
// the orchestrator before runRepoWorkFlow is ever called, and re-checked
// inside the R2 publish module at push time):
//   1. owner-only (isOwnerKey on the turn's owner key);
//   2. the repo is in the GitHub MCP allow-list, read via
//      resolveGitHubAllowedRepos — the SAME read path the MCP call-time
//      gate uses (docs/MCP.md default-deny: an empty/unreadable list
//      refuses everything);
//   3. the push branch is never main/master (deriveRepoWorkBranch +
//      isProtectedBranch, checked again at the call site).
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { getCheckpointsDir, sanitizeCheckpointSessionId, RESUME_STALENESS_MS } from './turnState.ts';
import { scrubKeyMaterial } from './keyScrub.ts';
import { ensureSessionAccess } from './sessionOwnership.ts';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** Last completed phase of a repo-work run. 'done' / 'failed' are
 * terminal; every other value names the phase that just finished, so a
 * resume continues with the NEXT phase and never re-runs a completed
 * one. */
export type RepoWorkPhase =
  | 'imported'
  | 'issue-read'
  | 'changed'
  | 'tested'
  | 'pushed'
  | 'pr-opened'
  | 'done'
  | 'failed';

export const REPO_WORK_PHASES: readonly RepoWorkPhase[] = Object.freeze([
  'imported',
  'issue-read',
  'changed',
  'tested',
  'pushed',
  'pr-opened',
  'done',
  'failed',
]);

export interface RepoWorkState {
  sessionId: string;
  pairingId: string | null;
  repo: string;
  issueNumber?: number;
  task: string;
  branch: string;
  baseBranch: string;
  phase: RepoWorkPhase;
  filesChanged: string[];
  testSummary: string;
  prNumber?: number;
  prUrl?: string;
  error?: string;
  /** R1-internal resume fields (optional; slices R2/R3 ignore them):
   * importSessionId is the cloned project's session id
   * (projects/<importSessionId>/), so a resume finds the clone without
   * re-importing; issueBody is the issue text read via MCP, so a resume
   * does not re-read the issue. */
  importSessionId?: string;
  issueBody?: string;
}

/** Marker the orchestrator puts in the coder sub-turn's prompt.
 * parseRepoWorkRequest returns null for any text carrying it, so the
 * sub-turn — whose prompt quotes the issue body and may mention the
 * repo slug — can never re-trigger repo-work mode and recurse. */
export const REPO_WORK_SUBTURN_MARKER = '[repo-work-subturn]';

// ---------------------------------------------------------------------------
// Request parsing
// ---------------------------------------------------------------------------

function stripTrailingRepoPunct(name: string): string {
  return name.replace(/[._-]+$/, '');
}

/** Owner words that can never be the owner half of a repo slug in
 * prose ("fix and/or the thing" is not repo "and/or"). Only the
 * bare-slug path applies this — an explicit github.com URL is
 * authoritative and bypasses it. */
const REPO_WORK_OWNER_STOPWORDS: ReadonlySet<string> = new Set([
  'and', 'or', 'either', 'neither', 'nor', 'the', 'a', 'an', 'of', 'to',
  'in', 'on', 'for', 'with', 'by', 'at', 'from', 'into', 'over', 'under',
  'per', 'via', 'vs', 'w',
]);

/** Clean a leftover text fragment into the task: collapse whitespace,
 * drop a leading ':' (the 'issue 45:' separator) or '/' left over from
 * removing the repo slug / URL, and trim. Empty means "no task". */
function cleanRemainderToTask(remainder: string, removeText: string | null): string {
  let task = remainder;
  if (removeText) task = task.replace(removeText, ' ');
  task = task.replace(/\s+/g, ' ').trim().replace(/^[:/]+/, '').trim();
  return task;
}

/** File extensions that mark a `word/word.ext` slug as a file path,
 * not a repo: "fix types/ecommerce.ts add a cart total" is a file
 * reference, never a repo-work request for repo "types/ecommerce.ts".
 * A real GitHub repo name CAN contain a dot (owner/my.repo), so a dot
 * alone never rejects — only a trailing KNOWN extension, or a second
 * dot inside the repo segment (a/b.c.d, a dotted file path), does.
 * Applies to the bare-slug path only: an explicit github.com URL is
 * authoritative and bypasses it, and the explicit button entry point
 * validates through the same helper. */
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

/** True when an owner/repo-name pair reads as a file path rather
 * than a repo: the repo segment ends in a known file extension, or
 * carries a second dot (a/b.c.d). Pass the repo name AFTER
 * stripTrailingRepoPunct — a trailing '.'/'-' is punctuation, not
 * an extension. */
export function looksLikeRepoWorkFilePath(owner: string, repoName: string): boolean {
  void owner;
  const name = (repoName ?? '').trim();
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return false;
  const ext = name.slice(dot + 1).toLowerCase();
  if (REPO_WORK_FILE_EXTENSIONS.has(ext)) return true;
  // A second dot inside the repo segment (a/b.c.d) reads as a dotted
  // file path, not a repo name — real dotted repos carry one dot.
  if (name.indexOf('.') !== dot) return true;
  return false;
}

/** The explicit repo-work request the "Connect repo" button sends
 * (OrchestratedChatRequest.repoWork): repo + task, issue optional.
 * Validated here, never trusted from the body. */
export interface ExplicitRepoWorkRequest {
  repo: string;
  issueNumber?: number;
  task: string;
}

/** Validate an explicit (button-sent) repo-work request. Throws a
 * plain-words refusal on anything malformed — the turn fails loudly
 * instead of silently becoming a chat turn or, worse, working on the
 * wrong repo. The same file-path guard as the free-text parser
 * applies: "types/ecommerce.ts" is a file, not a repo, even when the
 * button sends it. */
export function validateExplicitRepoWorkRequest(value: unknown): ExplicitRepoWorkRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Repo-work request from the button was invalid: expected a repo, issue and task.');
  }
  const v = value as Record<string, unknown>;
  const repo = typeof v.repo === 'string' ? v.repo.trim() : '';
  const task = typeof v.task === 'string' ? v.task.trim() : '';
  const parts = repo.split('/');
  if (parts.length !== 2
    || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(parts[0])
    || !/^[A-Za-z0-9_.-]+$/.test(parts[1])) {
    throw new Error(
      `Repo-work request from the button was invalid: repo must be "owner/name", got ${JSON.stringify(repo)}.`,
    );
  }
  if (looksLikeRepoWorkFilePath(parts[0], parts[1])) {
    throw new Error(
      `Repo-work request from the button was invalid: "${repo}" looks like a file path, not a repo.`,
    );
  }
  if (!task) {
    throw new Error('Repo-work needs a task description — none was given.');
  }
  if (task.length > 2000) {
    throw new Error('Repo-work task is too long — keep it under 2000 characters.');
  }
  let issueNumber: number | undefined;
  if (v.issueNumber !== undefined && v.issueNumber !== null) {
    if (typeof v.issueNumber !== 'number' || !Number.isInteger(v.issueNumber) || v.issueNumber <= 0) {
      throw new Error('Repo-work request from the button was invalid: issueNumber must be a positive number.');
    }
    issueNumber = v.issueNumber;
  }
  return { repo: `${parts[0]}/${parts[1]}`, ...(issueNumber !== undefined ? { issueNumber } : {}), task };
}

/**
 * Parse a repo-work request out of a user prompt: an "owner/repo" slug
 * (bare, or inside a github.com URL) plus an optional issue number
 * (#N, "issue N", "issue N:", or /issues/N in a URL) and the remaining
 * task text. Returns null when there is no repo slug, or when no task
 * text remains after removing the slug + issue reference (a bare
 * "owner/repo" or "owner/repo#123" is not a request — there is nothing
 * to do). The repo is returned exactly as typed (case preserved); the
 * task is the prompt with the slug and issue reference removed.
 */
export function parseRepoWorkRequest(
  text: string,
): { repo: string; issueNumber?: number; task: string } | null {
  if (typeof text !== 'string') return null;
  // The coder sub-turn's own prompt carries this marker — never treat
  // it as a new repo-work request (infinite recursion guard).
  if (text.includes(REPO_WORK_SUBTURN_MARKER)) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;

  // 1. github.com URL form (with or without scheme): the URL token is
  // removed whole, so /issues/N never leaks into the task.
  const urlToken = /((?:https?:\/\/)?github\.com\/\S+)/i.exec(trimmed);
  if (urlToken) {
    const token = urlToken[1];
    const parts = /github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]+)/i.exec(token);
    if (parts) {
      // Issue reference inside the URL: '/issues/N' first, then a
      // trailing '#N' on the repo URL ('.../owner/repo#123' — the
      // '#N' is part of the URL token, so it must be read here,
      // not left for the bare-slug path).
      const issueInUrl = /\/issues\/(\d+)/.exec(token);
      const hashInUrl = issueInUrl ? null : /#(\d+)/.exec(token);
      const rawIssue = issueInUrl ? Number(issueInUrl[1])
        : hashInUrl ? Number(hashInUrl[1]) : undefined;
      const issueNumber = rawIssue !== undefined && rawIssue > 0 ? rawIssue : undefined;
      // A trailing '.git' is the clone suffix, not part of the name.
      const repoName = stripTrailingRepoPunct(
        stripTrailingRepoPunct(parts[2]).replace(/\.git$/i, ''),
      );
      const task = cleanRemainderToTask(trimmed.replace(urlToken[1], ' '), null);
      if (!task) return null;
      return {
        repo: `${parts[1]}/${repoName}`,
        ...(issueNumber !== undefined ? { issueNumber } : {}),
        task,
      };
    }
    // A github.com URL that does not parse as owner/repo falls through
    // to the bare-slug path, which strips URLs first (so it reads null
    // rather than matching a slug inside the URL).
  }

  // 2. Bare "owner/repo" slug. Scheme URLs are stripped first so a
  // slug inside some other URL is never matched, and the lookahead
  // keeps "a/b/c" (a path, not a repo) and "github.com/owner/repo"
  // (handled above) from matching. The first non-stopword match wins.
  const noUrls = trimmed.replace(/https?:\/\/[^\s]+/g, ' ');
  const slugRe = /(?:^|[\s"'`(\[{])([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]+)(?![A-Za-z0-9_/-])/g;
  let slugMatch: RegExpExecArray | null = null;
  for (const m of noUrls.matchAll(slugRe)) {
    if (REPO_WORK_OWNER_STOPWORDS.has(m[1].toLowerCase())) continue;
    // A `word/word.ext` match is a file path, not a repo ("fix
    // types/ecommerce.ts …" must not become repo "types/ecommerce.ts"):
    // keep scanning for a later real slug instead of returning null.
    if (looksLikeRepoWorkFilePath(m[1], stripTrailingRepoPunct(m[2]))) continue;
    slugMatch = m;
    break;
  }
  if (!slugMatch) return null;
  const repo = `${slugMatch[1]}/${stripTrailingRepoPunct(slugMatch[2])}`;
  // Issue reference: "issue #?N" first, then a bare "#N".
  // Issue numbers are positive: '#0' is not an issue (L2).
  const issueRef = /(?:issue\s+#?(\d+))|#(\d+)/i.exec(noUrls);
  const rawIssue = issueRef ? Number(issueRef[1] ?? issueRef[2]) : undefined;
  const issueNumber = rawIssue !== undefined && rawIssue > 0 ? rawIssue : undefined;
  const remainder = noUrls.slice(0, slugMatch.index) + ' ' + noUrls.slice(slugMatch.index + slugMatch[0].length);
  const task = cleanRemainderToTask(remainder, issueRef ? issueRef[0] : null);
  if (!task) return null;
  return {
    repo,
    ...(issueNumber !== undefined ? { issueNumber } : {}),
    task,
  };
}

// ---------------------------------------------------------------------------
// Branch derivation + protected-branch guard
// ---------------------------------------------------------------------------

/** Task text → branch slug: Unicode folds to ASCII (café → cafe),
 * anything not [a-z0-9] becomes '-', runs collapse, edges trimmed.
 * Non-Latin text folds to nothing (''), and the caller falls back to
 * 'task'. Stop-words are KEPT ('fix the login bug' →
 * 'fix-the-login-bug'). */
function slugifyRepoWorkTask(task?: string): string {
  const folded = (task ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  return folded.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** Max total branch length (git allows 255; 70 keeps branch names
 * short and readable in the UI and in PR titles). */
export const MAX_REPO_WORK_BRANCH_LEN = 70;

/**
 * Derive the push branch for a repo-work run. Format (pinned by the
 * R3 guards suite):
 *   repo-work/issue-<n>-<task-slug>   (with an issue)
 *   repo-work/<task-slug>             (task only)
 *   repo-work/issue-<n>               (issue, empty task)
 *   repo-work/task                    (empty task, no issue)
 * Deterministic (same inputs → same branch), ASCII-only, at most 70
 * chars, no trailing dash, never main/master — the 'repo-work/' prefix
 * makes a protected result structurally impossible, and the caller
 * still checks isProtectedBranch at the call site. The owner/repo
 * deliberately do NOT appear in the branch: branches live inside their
 * own repo, so the slug adds nothing and only lengthens the name.
 * An over-long branch keeps a short hash of the full name (L-s09):
 * a bare truncation can collide between two long tasks sharing a
 * prefix, so the hash suffix keeps distinct inputs distinct.
 */
export function deriveRepoWorkBranch(repo: string, issueNumber?: number, task?: string): string {
  // `repo` is part of the caller's contract (and the branch is derived
  // per-repo in the flow), but the branch name itself carries only the
  // issue + task slug — see the doc comment above.
  void repo;
  const slug = slugifyRepoWorkTask(task);
  const hasIssue = typeof issueNumber === 'number' && Number.isFinite(issueNumber) && issueNumber > 0;
  let branch = 'repo-work/';
  if (hasIssue) branch += `issue-${Math.trunc(issueNumber as number)}`;
  if (slug) branch += `${hasIssue ? '-' : ''}${slug}`;
  else if (!hasIssue) branch += 'task';
  if (branch.length > MAX_REPO_WORK_BRANCH_LEN) {
    // L-s09: a bare truncation can collide — two different long tasks
    // sharing a ~60-char prefix derive the identical branch, so the
    // second run pushes onto the first run's branch and reports the
    // first run's PR. Suffix the truncated slug with a short hash of
    // the FULL branch, so distinct inputs stay distinct (same inputs
    // still derive the same branch — the hash is deterministic).
    const hash = crypto.createHash('sha256').update(branch).digest('hex').slice(0, 8);
    const keep = MAX_REPO_WORK_BRANCH_LEN - hash.length - 1;
    branch = `${branch.slice(0, keep).replace(/-+$/, '')}-${hash}`;
  }
  return branch;
}

/**
 * True only for the protected branches main/master — case-insensitive,
 * whitespace-trimmed, AFTER resolving '.' / '..' path segments, so
 * 'repo-work/../main', './main' and 'main/../main' all read as the
 * protected branch they resolve to, while 'repo-work/main',
 * 'feature/main', 'main-fix', 'develop' and 'dev' are NOT protected.
 */
export function isProtectedBranch(name: string): boolean {
  const clean = (name ?? '').trim().toLowerCase();
  if (!clean) return false;
  const resolved: string[] = [];
  for (const segment of clean.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      resolved.pop();
      continue;
    }
    resolved.push(segment);
  }
  const normalized = resolved.join('/');
  return normalized === 'main' || normalized === 'master';
}

// ---------------------------------------------------------------------------
// PR body
// ---------------------------------------------------------------------------

/**
 * The PR body for a finished repo-work run. Always includes: the task,
 * a "Fixes #N" line with the full issue link (only when issueNumber is
 * set — no '/issues/' and no 'Fixes #' otherwise), the changed-files
 * list (or '(no files changed)'), the test summary verbatim (or
 * '(no tests run yet)'), the repo + branch, and the
 * "Built by repo-work mode." line. A failed state also surfaces its
 * error text.
 */
export function buildRepoWorkPrBody(state: RepoWorkState): string {
  const lines: string[] = [];
  lines.push('## Summary');
  lines.push('');
  lines.push(state.task || '(no task description)');
  lines.push('');
  if (typeof state.issueNumber === 'number' && state.issueNumber > 0) {
    lines.push(`Fixes #${state.issueNumber}: https://github.com/${state.repo}/issues/${state.issueNumber}`);
    lines.push('');
  }
  lines.push('## Changes');
  lines.push('');
  if (state.filesChanged.length > 0) {
    for (const file of state.filesChanged) lines.push(`- ${file}`);
  } else {
    lines.push('(no files changed)');
  }
  lines.push('');
  lines.push('## Tests');
  lines.push('');
  lines.push(state.testSummary ? state.testSummary : '(no tests run yet)');
  lines.push('');
  if (state.phase === 'failed' && state.error) {
    lines.push('## Error');
    lines.push('');
    lines.push(state.error);
    lines.push('');
  }
  lines.push('---');
  lines.push(`Repo: ${state.repo}`);
  lines.push(`Branch: ${state.branch}`);
  lines.push('Built by repo-work mode.');
  return lines.join('\n');
}

/**
 * Collect the changed files for the publish step (M-B, 2026-12-07):
 * read every changed file as bytes from the import dir and decode it
 * as strict UTF-8. A file that is gone (the coder deleted it) or is
 * not valid UTF-8 (a binary file — image, font, compiled asset) is
 * REFUSED LOUDLY, naming every offending file, and nothing is
 * returned — the caller aborts the turn with no push and no PR.
 * Silently skipping a deleted file would leave the PR body claiming a
 * change the branch does not contain, and pushing UTF-8-decoded binary
 * bytes would corrupt the file (replacement characters). push_files
 * cannot express a deletion (its schema is files[]: {path, content}
 * only) and cannot carry binary content, so refusal — not a
 * workaround — is the fix. Paths escaping the import dir are refused
 * the same way. Makes no MCP call.
 */
export async function collectRepoWorkPublishFiles(
  importDir: string,
  filesChanged: readonly string[],
): Promise<Array<{ path: string; content: string }>> {
  const deleted: string[] = [];
  const binary: string[] = [];
  const files: Array<{ path: string; content: string }> = [];
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  // L-s09: the escape check below compares REAL paths — resolve the
  // import dir once (it may sit under a symlinked parent) so the
  // comparison is like-with-like. Falls back to the lexical dir when
  // it cannot be resolved; the per-file read still fails loudly then.
  let realImportDir: string;
  try {
    realImportDir = await fs.realpath(importDir);
  } catch {
    realImportDir = path.resolve(importDir);
  }
  for (const rel of filesChanged) {
    const abs = path.resolve(importDir, rel);
    if (!abs.startsWith(importDir + path.sep)) {
      throw new Error(`Repo-work publish refused: changed file escapes the project: ${rel}`);
    }
    // L-s09: path.resolve is lexical — a symlink inside the import
    // dir pointing outside it passes the check above, and readFile
    // would follow it and push outside content. Resolve symlinks and
    // re-check against the real import dir. A missing file (or a
    // dangling link) fails realpath and falls through to the deleted
    // handling below, as before.
    let realAbs = abs;
    try {
      realAbs = await fs.realpath(abs);
    } catch {
      realAbs = abs;
    }
    if (!realAbs.startsWith(realImportDir + path.sep)) {
      throw new Error(`Repo-work publish refused: changed file escapes the project: ${rel}`);
    }
    let buf: Buffer;
    try {
      buf = await fs.readFile(abs);
    } catch {
      deleted.push(rel);
      continue;
    }
    try {
      files.push({ path: rel, content: utf8.decode(buf) });
    } catch {
      binary.push(rel);
    }
  }
  if (deleted.length > 0 || binary.length > 0) {
    const parts: string[] = [];
    if (deleted.length > 0) parts.push(`deleted (no longer on disk): ${deleted.join(', ')}`);
    if (binary.length > 0) parts.push(`not valid UTF-8 text (binary file): ${binary.join(', ')}`);
    throw new Error(
      `Repo-work publish refused: changed file(s) cannot be pushed via push_files — ${parts.join('; ')}. `
      + 'push_files can only push text content and cannot express deletions, so the publish is refused '
      + 'rather than silently dropping files or pushing corrupted bytes.',
    );
  }
  return files;
}

/**
 * Verify-step summary for the repo-work flow (L-b, 2026-12-07): when
 * BOTH run_build and run_tests were skipped (no runnable scripts, or
 * a gate refusal on both), the summary must say "skipped", never
 * "passed" — nothing ran, so nothing passed. A single skip alongside
 * a real pass keeps "passed" with the skip disclosed.
 */
export function summarizeRepoWorkVerify(result: { ok: boolean; skipped?: string }): string {
  const skipped = result.skipped ?? '';
  const bothSkipped = skipped.includes('run_build') && skipped.includes('run_tests');
  if (bothSkipped) return `Build + tests skipped (no runnable scripts): ${skipped}`;
  return skipped ? `Build + tests passed. (skipped: ${skipped})` : 'Build + tests passed.';
}

// ---------------------------------------------------------------------------
// Checkpoint store — the EXISTING turn-checkpoint store
// ---------------------------------------------------------------------------
//
// The state lives in the same directory as the turn checkpoints
// (getCheckpointsDir(): NEXUS_TURN_CHECKPOINTS_DIR or
// <cwd>/data/turn-checkpoints), under <sanitized-session>.repo-work.json
// — a separate file from the turn record, so a later non-repo-work turn
// in the same session never overwrites it. Staleness reuses the
// existing boot-resume bound (RESUME_STALENESS_MS, 24 h by default):
// a checkpoint older than the bound reads as absent, so an old
// interrupted run is never auto-resumed. The file wraps the state with
// its save time ({ updatedAt, state }) so the round-trip returns the
// state EXACTLY as saved (no added fields — the R3 resume suite
// deepStrictEquals the round-trip). Loads verify the caller owns the
// session when a pairing is supplied (ensureSessionAccess — M2 audit
// fix, 2026-12-07); writes are atomic (tmp file + rename).

function resolveRepoWorkCheckpointPath(sessionId: string): string {
  const baseDir = getCheckpointsDir();
  const safeName = `${sanitizeCheckpointSessionId(sessionId)}.repo-work.json`;
  const target = path.resolve(baseDir, safeName);
  const baseWithSep = baseDir.endsWith(path.sep) ? baseDir : `${baseDir}${path.sep}`;
  if (!target.startsWith(baseWithSep)) throw new Error('Invalid checkpoint path');
  return target;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

function isValidRepoWorkState(v: unknown): v is RepoWorkState {
  if (!isRecord(v)) return false;
  if (typeof v.sessionId !== 'string' || !v.sessionId) return false;
  if (v.pairingId !== null && typeof v.pairingId !== 'string') return false;
  if (typeof v.repo !== 'string' || !v.repo.includes('/')) return false;
  if (typeof v.task !== 'string') return false;
  if (typeof v.branch !== 'string' || !v.branch) return false;
  if (typeof v.baseBranch !== 'string' || !v.baseBranch) return false;
  if (typeof v.phase !== 'string' || !(REPO_WORK_PHASES as readonly string[]).includes(v.phase)) return false;
  if (!Array.isArray(v.filesChanged) || !v.filesChanged.every((f) => typeof f === 'string')) return false;
  if (typeof v.testSummary !== 'string') return false;
  if (v.issueNumber !== undefined && (typeof v.issueNumber !== 'number' || !(v.issueNumber > 0))) return false;
  if (v.prNumber !== undefined && typeof v.prNumber !== 'number') return false;
  if (v.prUrl !== undefined && typeof v.prUrl !== 'string') return false;
  if (v.error !== undefined && typeof v.error !== 'string') return false;
  if (v.importSessionId !== undefined && typeof v.importSessionId !== 'string') return false;
  if (v.issueBody !== undefined && typeof v.issueBody !== 'string') return false;
  return true;
}

/** Persist a repo-work state. Never throws: like saveTurnCheckpoint,
 * a failed write only warns — the turn already did the work, and a
 * resume re-runs the missed phase (every step is idempotent at the
 * publish end). Key material is scrubbed out of the stored text. */
export async function saveRepoWorkCheckpoint(state: RepoWorkState): Promise<void> {
  const safeSession = sanitizeCheckpointSessionId(state.sessionId);
  const scrubbed: RepoWorkState = {
    ...state,
    task: scrubKeyMaterial(state.task).slice(0, 8000),
    testSummary: scrubKeyMaterial(state.testSummary).slice(0, 8000),
    ...(state.error ? { error: scrubKeyMaterial(state.error).slice(0, 2000) } : {}),
    ...(state.issueBody ? { issueBody: scrubKeyMaterial(state.issueBody).slice(0, 8000) } : {}),
  };
  const payload = { version: 1, updatedAt: Date.now(), state: scrubbed };
  try {
    const target = resolveRepoWorkCheckpointPath(safeSession);
    await fs.mkdir(path.dirname(target), { recursive: true });
    const tmpPath = `${target}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(payload, null, 2), 'utf-8');
    await fs.rename(tmpPath, target);
  } catch (err) {
    console.warn(`[repo-work] Failed to persist checkpoint for ${safeSession}:`, err);
  }
}

/**
 * Load a repo-work checkpoint, or null when there is none, it is
 * unreadable/invalid, it is older than the boot-resume staleness
 * bound (RESUME_STALENESS_MS), or — when a pairing is supplied —
 * the caller does not own the session (M2: ensureSessionAccess,
 * first-claims an unclaimed session for the caller, exactly like the
 * turn path). Never throws — a missing checkpoint reads as "no
 * interrupted run", never as a turn failure.
 *
 * Store: the EXISTING turn-checkpoint directory (getCheckpointsDir),
 * a separate `<session>.repo-work.json` file so a later non-repo-work
 * turn never overwrites it, written atomically (tmp + rename) with
 * the save time wrapped in ({ updatedAt, state }).
 */
export async function loadRepoWorkCheckpoint(
  sessionId: string,
  pairingId?: string | null,
): Promise<RepoWorkState | null> {
  if (!sessionId) return null;
  if (pairingId !== undefined && !ensureSessionAccess(sessionId, pairingId)) return null;
  try {
    const target = resolveRepoWorkCheckpointPath(sessionId);
    const raw = await fs.readFile(target, 'utf-8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !isRecord(parsed.state)) return null;
    if (typeof parsed.updatedAt !== 'number' || !Number.isFinite(parsed.updatedAt)) return null;
    if (Date.now() - parsed.updatedAt > RESUME_STALENESS_MS) return null;
    const state = parsed.state as unknown as RepoWorkState;
    if (!isValidRepoWorkState(state)) return null;
    if (sanitizeCheckpointSessionId(state.sessionId) !== sanitizeCheckpointSessionId(sessionId)) return null;
    return state;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Narrow resume helper (R3 contract)
// ---------------------------------------------------------------------------

export interface ResumeRepoWorkDeps {
  /** Publish step (R2's publish shape, or a test mock): takes the
   * state, returns the publish outcome (branch / prNumber / prUrl).
   * Reserved for future phases — the current resume semantics never
   * invoke it: 'pushed' / 'pr-opened' / 'done' return as-is without
   * publishing, and 'changed' only runs the tests. The publish
   * advance lives in runRepoWorkFlow / the orchestrator. */
  publish?: (state: RepoWorkState) => Promise<Partial<RepoWorkState>>;
  /** Test step: returns the test summary — either the summary string
   * itself or { testSummary }. Only ever invoked for a state at phase
   * 'changed'. */
  runTests?: (state: RepoWorkState) => Promise<string | { testSummary: string }>;
  /** Pairing of the caller, for the checkpoint ownership check on
   * load (M2). When omitted, the load is unchecked (test path). */
  pairingId?: string | null;
}

/**
 * Resume an interrupted repo-work run from its checkpoint — the narrow
 * entry point the R3 resume suite pins (spec addition from R3,
 * 2026-12-07). Semantics, exactly (coordinator decision at
 * integration, 2026-12-07 — R3's committed expectations ADOPTED):
 *   - no checkpoint → return NULL (the caller decides what "no run
 *     to resume" means; never silently start a new task, never throw
 *     for a plain absence);
 *   - 'pushed' / 'pr-opened' / 'done' / 'failed' → the state AS-IS —
 *     deps.publish is NEVER called (a pushed branch is never
 *     re-pushed, an opened PR is never re-opened, a failed run is
 *     never re-run by resume), existing prUrl/prNumber/error kept;
 *   - 'changed' → run deps.runTests (when given; when not given the
 *     testSummary is left unchanged and the run STILL advances), set
 *     phase to 'tested', persist via saveRepoWorkCheckpoint, return
 *     the updated state;
 *   - any other phase ('imported', 'issue-read', 'tested') → THROW a
 *     loud "unsupported resume phase" error (do not silently re-run
 *     earlier phases — those need the full flow in runRepoWorkFlow /
 *     the orchestrator).
 * A throwing test step propagates loudly and leaves the checkpoint
 * untouched, so the resume can be retried.
 */
export async function resumeRepoWork(
  sessionId: string,
  deps?: ResumeRepoWorkDeps,
): Promise<RepoWorkState | null> {
  const state = await loadRepoWorkCheckpoint(sessionId, deps?.pairingId);
  if (!state) {
    // No checkpoint: nothing to resume. Null (not a throw) — the
    // caller distinguishes "no interrupted run" from a real failure.
    return null;
  }
  if (state.phase === 'pushed' || state.phase === 'pr-opened' || state.phase === 'done'
    || state.phase === 'failed') {
    // Terminal / failed: return as-is, never call deps.publish.
    return state;
  }
  if (state.phase === 'changed') {
    let testSummary = state.testSummary;
    if (deps?.runTests) {
      const result = await deps.runTests(state);
      testSummary = typeof result === 'string' ? result : result.testSummary;
    }
    const next: RepoWorkState = { ...state, testSummary, phase: 'tested' };
    await saveRepoWorkCheckpoint(next);
    return next;
  }
  throw new Error(
    `Repo-work resume refused: unsupported resume phase '${state.phase}' for session "${sessionId}" — only 'changed' (run the tests, advance to 'tested') and 'pushed' / 'pr-opened' / 'done' / 'failed' (return as-is) can be resumed this way; earlier phases need the full flow.`,
  );
}

// ---------------------------------------------------------------------------
// Phase machine (full flow — wired by the orchestrator)
// ---------------------------------------------------------------------------

export interface RepoWorkFlowInput {
  sessionId: string;
  pairingId: string | null;
  /** Verified Firebase uid for the turn (null = signed out). Threaded
   * to the coder sub-turn so it draws the caller's own keys. */
  googleSub?: string | null;
  repo: string;
  issueNumber?: number;
  task: string;
  branch: string;
  baseBranch: string;
  /** A checkpointed state to resume from (null/undefined = fresh run). */
  resumed?: RepoWorkState | null;
}

/** Mutable working context the step functions share. */
export interface RepoWorkFlowContext {
  sessionId: string;
  pairingId: string | null;
  googleSub?: string | null;
  repo: string;
  issueNumber?: number;
  task: string;
  branch: string;
  baseBranch: string;
  /** Clone location, set by the import step (derived on resume from
   * importSessionId: projects/<importSessionId>/). */
  importSessionId?: string;
  importDir?: string;
  /** Issue text read via MCP, set by the issue-read step. */
  issueBody?: string;
  filesChanged: string[];
  testSummary: string;
  prNumber?: number;
  prUrl?: string;
  error?: string;
}

export interface RepoWorkFlowDeps {
  /** Progress hook: called once per phase that runs ('started' then
   * 'done'/'failed'), and once per skipped phase ('skipped'). */
  onPhase(phase: RepoWorkPhase, status: 'started' | 'done' | 'skipped' | 'failed'): void;
  /** Clone the repo into a session project (claim-before-clone, same
   * ownership as github_import). Returns the import session id + dir. */
  importRepo(ctx: RepoWorkFlowContext): Promise<{ importSessionId: string; importDir: string }>;
  /** Read the issue via the MCP GitHub tools. Null when the run has
   * no issue number (task-only mode — the phase still completes). */
  readIssue(ctx: RepoWorkFlowContext): Promise<{ title: string; body: string } | null>;
  /** Make the code change with the existing coder path. Returns the
   * files that changed (relative paths inside the import dir). */
  applyCodeChange(ctx: RepoWorkFlowContext): Promise<{ filesChanged: string[] }>;
  /** Run the imported project's build + tests. A failed run
   * (ok === false) fails the whole flow — nothing is published from
   * a red build. */
  verify(ctx: RepoWorkFlowContext): Promise<{ ok: boolean; summary: string }>;
  /** Push to the new branch + open the PR (R2's publish module —
   * one idempotent call). Never invoked when the resumed phase is
   * 'pushed' / 'pr-opened' / 'done' / 'failed'. Returns the resolved
   * default branch when the publish step knows it (L-s09), so the
   * flow can checkpoint the real base instead of the 'main' guess. */
  publish(ctx: RepoWorkFlowContext): Promise<{ prNumber?: number; prUrl?: string; resolvedBaseBranch?: string }>;
}

const PHASE_ORDER: readonly RepoWorkPhase[] = Object.freeze([
  'imported',
  'issue-read',
  'changed',
  'tested',
  'pushed',
  'pr-opened',
]);

/** Phases at or after which a step is already done and must be
 * skipped on resume (never re-run a completed phase). */
function stepAlreadyDone(step: 'import' | 'issue' | 'code' | 'verify' | 'publish', phase: RepoWorkPhase): boolean {
  switch (step) {
    case 'import': return PHASE_ORDER.indexOf(phase) >= 0;
    case 'issue': return PHASE_ORDER.indexOf(phase) >= 1;
    case 'code': return PHASE_ORDER.indexOf(phase) >= 2;
    case 'verify': return PHASE_ORDER.indexOf(phase) >= 3;
    // 'pushed' means the push already happened: the single publish
    // call (push + PR together) must NOT run again. Note the phase is
    // never checkpointed today (no 'pushed' checkpoint is written
    // anywhere — the publish call returns only after the PR step), so
    // a resumed 'pushed' state returns as-is and its PR is NOT opened
    // by a re-run; the turn summary says so (open it manually).
    // 'pr-opened' means the PR already exists.
    case 'publish': return PHASE_ORDER.indexOf(phase) >= 4;
  }
}

function toRepoWorkState(ctx: RepoWorkFlowContext, phase: RepoWorkPhase): RepoWorkState {
  return {
    sessionId: ctx.sessionId,
    pairingId: ctx.pairingId,
    repo: ctx.repo,
    ...(ctx.issueNumber !== undefined ? { issueNumber: ctx.issueNumber } : {}),
    task: ctx.task,
    branch: ctx.branch,
    baseBranch: ctx.baseBranch,
    phase,
    filesChanged: [...ctx.filesChanged],
    testSummary: ctx.testSummary,
    ...(ctx.prNumber !== undefined ? { prNumber: ctx.prNumber } : {}),
    ...(ctx.prUrl !== undefined ? { prUrl: ctx.prUrl } : {}),
    ...(ctx.error !== undefined ? { error: ctx.error } : {}),
    ...(ctx.importSessionId !== undefined ? { importSessionId: ctx.importSessionId } : {}),
    ...(ctx.issueBody !== undefined ? { issueBody: ctx.issueBody } : {}),
  };
}

function flowErrorText(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return scrubKeyMaterial(msg).slice(0, 2000) || 'Unknown repo-work failure';
}

/**
 * Run the repo-work flow in phases, checkpointing after EACH phase:
 * import → issue-read → code change → verify (build/tests) → publish
 * (push + PR) → done. A resumed state skips every completed phase:
 * 'pr-opened' advances straight to 'done' (the existing PR URL is
 * reported, the publish step is never called), 'pushed' / 'done' /
 * 'failed' return as-is (the publish step is never called). A step
 * failure marks the state 'failed' with the error, checkpoints it,
 * and returns it (never throws for a step failure).
 */
export async function runRepoWorkFlow(
  input: RepoWorkFlowInput,
  deps: RepoWorkFlowDeps,
): Promise<RepoWorkState> {
  const resumed = input.resumed ?? null;
  if (resumed && (resumed.phase === 'done' || resumed.phase === 'failed' || resumed.phase === 'pushed')) {
    // Terminal — or pushed with no PR yet. The single publish call
    // cannot open a PR without re-entering the push, and no 'pushed'
    // checkpoint is ever written, so this state returns as-is; the
    // turn summary tells the user to open the PR manually. Never call
    // any step, never re-push, never re-open a PR.
    return resumed;
  }
  if (resumed && resumed.phase === 'pr-opened') {
    // The PR already exists: report it, mark done, persist.
    const done = { ...resumed, phase: 'done' as RepoWorkPhase };
    deps.onPhase('done', 'started');
    await saveRepoWorkCheckpoint(done);
    deps.onPhase('done', 'done');
    return done;
  }

  const ctx: RepoWorkFlowContext = {
    sessionId: input.sessionId,
    pairingId: input.pairingId,
    ...(input.googleSub !== undefined ? { googleSub: input.googleSub } : {}),
    repo: input.repo,
    ...(input.issueNumber !== undefined ? { issueNumber: input.issueNumber } : {}),
    task: input.task,
    branch: input.branch,
    baseBranch: input.baseBranch,
    filesChanged: [...(resumed?.filesChanged ?? [])],
    testSummary: resumed?.testSummary ?? '',
    ...(resumed?.importSessionId !== undefined ? { importSessionId: resumed.importSessionId } : {}),
    ...(resumed?.issueBody !== undefined ? { issueBody: resumed.issueBody } : {}),
    ...(resumed?.prNumber !== undefined ? { prNumber: resumed.prNumber } : {}),
    ...(resumed?.prUrl !== undefined ? { prUrl: resumed.prUrl } : {}),
  };
  if (ctx.importSessionId && !ctx.importDir) {
    ctx.importDir = path.resolve(process.cwd(), 'projects', ctx.importSessionId);
  }
  const resumedPhase = resumed?.phase as RepoWorkPhase | undefined;

  const fail = async (phase: RepoWorkPhase, err: unknown): Promise<RepoWorkState> => {
    const failed = toRepoWorkState({ ...ctx, error: flowErrorText(err) }, 'failed');
    deps.onPhase(phase, 'failed');
    await saveRepoWorkCheckpoint(failed);
    return failed;
  };

  try {
    // 1. Import / clone.
    if (resumedPhase && stepAlreadyDone('import', resumedPhase)) {
      deps.onPhase('imported', 'skipped');
    } else {
      deps.onPhase('imported', 'started');
      const imported = await deps.importRepo(ctx);
      ctx.importSessionId = imported.importSessionId;
      ctx.importDir = imported.importDir;
      await saveRepoWorkCheckpoint(toRepoWorkState(ctx, 'imported'));
      deps.onPhase('imported', 'done');
    }

    // 2. Read the issue via MCP (skipped in task-only mode).
    if (resumedPhase && stepAlreadyDone('issue', resumedPhase)) {
      deps.onPhase('issue-read', 'skipped');
    } else {
      deps.onPhase('issue-read', 'started');
      const issue = await deps.readIssue(ctx);
      if (issue) ctx.issueBody = issue.body;
      await saveRepoWorkCheckpoint(toRepoWorkState(ctx, 'issue-read'));
      deps.onPhase('issue-read', 'done');
    }

    // 3. Code change via the existing coder path.
    if (resumedPhase && stepAlreadyDone('code', resumedPhase)) {
      deps.onPhase('changed', 'skipped');
    } else {
      deps.onPhase('changed', 'started');
      const changed = await deps.applyCodeChange(ctx);
      ctx.filesChanged = [...changed.filesChanged];
      await saveRepoWorkCheckpoint(toRepoWorkState(ctx, 'changed'));
      deps.onPhase('changed', 'done');
    }

    // 4. Build + tests. A red build fails the flow — nothing is
    // published from a build that does not pass.
    if (resumedPhase && stepAlreadyDone('verify', resumedPhase)) {
      deps.onPhase('tested', 'skipped');
    } else {
      deps.onPhase('tested', 'started');
      const verified = await deps.verify(ctx);
      ctx.testSummary = verified.summary;
      if (!verified.ok) {
        return await fail('tested', new Error(verified.summary || 'Build or tests failed.'));
      }
      await saveRepoWorkCheckpoint(toRepoWorkState(ctx, 'tested'));
      deps.onPhase('tested', 'done');
    }

    // 5. Publish: push to the new branch + open the PR (one
    // idempotent R2 call). Never reached for resumed 'pushed' /
    // 'pr-opened' (returned above).
    if (resumedPhase && stepAlreadyDone('publish', resumedPhase)) {
      deps.onPhase('pr-opened', 'skipped');
    } else {
      deps.onPhase('pr-opened', 'started');
      const published = await deps.publish(ctx);
      if (published.prNumber !== undefined) ctx.prNumber = published.prNumber;
      if (published.prUrl !== undefined) ctx.prUrl = published.prUrl;
      // L-s09: the publish step resolved the repo's REAL default
      // branch — checkpoint it, so the stored baseBranch (and the
      // 'pushed' manual-PR message that reads it) names the true
      // base instead of the caller's 'main' guess.
      if (published.resolvedBaseBranch) ctx.baseBranch = published.resolvedBaseBranch;
      await saveRepoWorkCheckpoint(toRepoWorkState(ctx, 'pr-opened'));
      deps.onPhase('pr-opened', 'done');
    }

    const done = toRepoWorkState(ctx, 'done');
    deps.onPhase('done', 'started');
    await saveRepoWorkCheckpoint(done);
    deps.onPhase('done', 'done');
    return done;
  } catch (err) {
    // A step threw after the last checkpointed phase: mark the run
    // failed with the error (the failed step itself is never
    // checkpointed as done, so a resume never claims it completed).
    return await fail('failed', err);
  }
}

// ---------------------------------------------------------------------------
// Publish module loader (R2 — built in parallel, may not exist yet)
// ---------------------------------------------------------------------------

export interface RepoWorkPublishModule {
  publishRepoWorkChange: (
    opts: {
      repo: string;
      branch: string;
      baseBranch: string;
      files: Array<{ path: string; content: string }>;
      commitMessage: string;
      prTitle: string;
      prBody: string;
      issueNumber?: number;
      pairingId?: string | null;
      /** Chat session id of the run (M1 provenance: the publish
       * step checks the checkpoint for this session). */
      sessionId?: string;
    },
    deps?: unknown,
  ) => Promise<{ branch: string; defaultBranch?: string; prNumber?: number; prUrl?: string }>;
  assertRepoWorkPublishAllowed?: (
    repo: string,
    branch: string,
    pairingId?: string | null,
    deps?: unknown,
  ) => Promise<void>;
}

export const REPO_WORK_PUBLISH_MODULE_MISSING_MESSAGE =
  'repo-work publish module missing: server/agent/repoWorkPublish.ts could not be loaded — the push/PR step cannot run, so this repo-work turn is refused rather than silently skipping the publish.';

/**
 * Load the R2 publish module (server/agent/repoWorkPublish.ts) via
 * dynamic import — it stays a dynamic import (not a static one) so
 * the publish step loads lazily at the point of use. Throws LOUDLY
 * (never returns a stub, never silently skips the push/PR step) when
 * the module cannot be loaded or does not export
 * publishRepoWorkChange.
 */
export async function loadRepoWorkPublish(): Promise<RepoWorkPublishModule> {
  let mod: unknown;
  try {
    // Literal dynamic import: lazy (evaluated only when the publish
    // step runs), but with a static specifier — P1 forbids
    // variable-specifier dynamic imports in server/agent/*.ts, and
    // the module exists in this worktree now, so no computed
    // specifier is needed. The export check below is the real guard.
    mod = await import('./repoWorkPublish.ts');
  } catch (err) {
    throw new Error(
      `${REPO_WORK_PUBLISH_MODULE_MISSING_MESSAGE} (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  const candidate = (mod as { publishRepoWorkChange?: unknown } | null)?.publishRepoWorkChange;
  if (typeof candidate !== 'function') {
    throw new Error(
      `${REPO_WORK_PUBLISH_MODULE_MISSING_MESSAGE} (module loaded but publishRepoWorkChange is not exported)`,
    );
  }
  return mod as RepoWorkPublishModule;
}
