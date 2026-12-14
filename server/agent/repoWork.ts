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
import { isSafePublishPath as isSafeRepoWorkPushPath } from './secretDenyList.ts';
import { containsKeyMaterial, isValidGitBranchName as isValidGitBranchNameCore } from './githubPush.ts';
import { constants as fsConstants } from 'node:fs';
import { atomicWriteFile } from './atomicFile.ts';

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
  /** H2 (pass2 S09): set ONLY after this run successfully created the
   * push branch (or pushed to it). Branch provenance requires this
   * marker — a checkpoint that merely records the intended branch
   * (written at imported/changed/tested, before publish) proves
   * nothing about who created a pre-existing branch. */
  publishAttemptedAt?: number;
  /** M2 (pass2 S09): true when baseBranch was captured from the clone
   * itself (the branch actually checked out), not guessed as 'main'. */
  baseBranchKnown?: boolean;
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
  // L1 (pass2 S09): '_' is a legal trailing repo-name character
  // (owner/my_repo_) — only '.'/'-' sentence punctuation is stripped.
  return name.replace(/[.-]+$/, '');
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
 * A real GitHub repo name CAN contain several dots (owner/my.repo,
 * owner/my.app.v2), so a dot alone never rejects — only a trailing
 * KNOWN extension does (R2-P1-S27-M2).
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
 * than a repo: the repo segment ends in a known file extension.
 * Multi-dot repo names (a/b.c.d) are legal GitHub names, so dot
 * counting must never reject (R2-P1-S27-M2). Pass the repo name AFTER
 * stripTrailingRepoPunct — a trailing '.'/'-' is punctuation, not
 * an extension. */
export function looksLikeRepoWorkFilePath(owner: string, repoName: string): boolean {
  void owner;
  const name = (repoName ?? '').trim();
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return false;
  const ext = name.slice(dot + 1).toLowerCase();
  if (REPO_WORK_FILE_EXTENSIONS.has(ext)) return true;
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
  // L6 (pass3 S09): ONE repo-name rule everywhere — mirror
  // parseOwnerRepo (nexusTools.ts) exactly: owner 1-39 chars,
  // alphanumerics/single hyphens, no leading/trailing/consecutive
  // hyphen; repo 1-100 chars of [A-Za-z0-9._-], not '.'/'..', and no
  // '..' anywhere inside ('owner/..foo' used to pass here and the
  // button, then die in parseOwnerRepo at import), and never a
  // leading '.'/'-' ('.github' excepted) — the client mirror agrees.
  if (parts.length !== 2
    || parts[0].length > 39
    || !/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(parts[0])
    || parts[0].includes('--')
    || parts[1].length > 100
    || !/^[A-Za-z0-9_.-]+$/.test(parts[1])
    || parts[1] === '.' || parts[1] === '..'
    || parts[1].includes('..')
    || ((parts[1].startsWith('.') || parts[1].startsWith('-')) && parts[1] !== '.github')) {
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
    if (typeof v.issueNumber !== 'number' || !Number.isInteger(v.issueNumber) || v.issueNumber <= 0
      || v.issueNumber > 9_999_999_999) {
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

  // 1. github.com URL form (with or without scheme). L1 (pass2 S09):
  // the host must sit at a token boundary — `evil.com/github.com/o/r`
  // and `xgithub.com/o/r` are NOT github.com URLs and must not parse
  // as that repo. The URL token is removed whole, so /issues/N never
  // leaks into the task.
  const urlToken = /(?:^|[\s"'`(\[{<])((?:https?:\/\/)?(?:www\.)?github\.com\/\S+)/i.exec(trimmed);
  if (urlToken) {
    const token = urlToken[1];
    const parts = /github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]+)/i.exec(token);
    if (parts && !/^\.+$/.test(parts[2])) {
      // Path segments after owner/repo decide the reference kind:
      // only a DIRECT /issues/N counts as an issue, and a /pull/N URL
      // is a PR reference this flow cannot honour — refuse to parse
      // it as a fresh repo task (the orchestrator reports it loudly).
      const afterRepo = token.slice((parts.index ?? 0) + parts[0].length);
      if (/^\/pull\/\d+/.test(afterRepo)) return null;
      const issueInUrl = /^\/issues\/(\d{1,10})(?![0-9])/.exec(afterRepo);
      const hashInUrl = issueInUrl ? null : /^#(\d{1,10})(?![0-9])/.exec(afterRepo);
      const rawIssue = issueInUrl ? Number(issueInUrl[1])
        : hashInUrl ? Number(hashInUrl[1]) : undefined;
      const issueNumber = rawIssue !== undefined && rawIssue > 0 ? rawIssue : undefined;
      // A trailing '.git' is the clone suffix, not part of the name.
      const repoName = stripTrailingRepoPunct(
        stripTrailingRepoPunct(parts[2]).replace(/\.git$/i, ''),
      );
      if (!repoName || /^\.+$/.test(repoName)) return null;
      const task = cleanRemainderToTask(trimmed.replace(token, ' '), null);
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
    if (/^\.+$/.test(stripTrailingRepoPunct(m[2]))) continue;
    // A `word/word.ext` match is a file path, not a repo ("fix
    // types/ecommerce.ts …" must not become repo "types/ecommerce.ts"):
    // keep scanning for a later real slug instead of returning null.
    if (looksLikeRepoWorkFilePath(m[1], stripTrailingRepoPunct(m[2]))) continue;
    slugMatch = m;
    break;
  }
  if (!slugMatch) return null;
  const repo = `${slugMatch[1]}/${stripTrailingRepoPunct(slugMatch[2])}`;
  const slugEnd = slugMatch.index + slugMatch[0].length;
  // Issue reference (L1): an explicit "issue #?N" anywhere counts; a
  // BARE "#N" counts only adjacent to the slug (owner/repo#12,
  // owner/repo #12, #12 owner/repo) — an unrelated "#99" later in the
  // message must not become a Fixes #99 link. >10 digits is not an
  // issue number (L4).
  let issueRef: RegExpExecArray | null = /issue\s+#?(\d{1,10})(?![0-9])/i.exec(noUrls);
  let issueDigits = issueRef ? issueRef[1] : undefined;
  if (!issueRef) {
    const bareRe = /#(\d{1,10})(?![0-9])/g;
    for (const m of noUrls.matchAll(bareRe)) {
      const gapAfterSlug = m.index - slugEnd;
      const gapBeforeSlug = slugMatch.index - (m.index + m[0].length);
      if ((gapAfterSlug >= 0 && gapAfterSlug <= 2) || (gapBeforeSlug >= 0 && gapBeforeSlug <= 2)) {
        issueRef = m;
        issueDigits = m[1];
        break;
      }
    }
  }
  const rawIssue = issueDigits !== undefined ? Number(issueDigits) : undefined;
  const issueNumber = rawIssue !== undefined && rawIssue > 0 ? rawIssue : undefined;
  const remainder = noUrls.slice(0, slugMatch.index) + ' ' + noUrls.slice(slugEnd);
  const task = cleanRemainderToTask(remainder, issueRef ? issueRef[0] : null);
  if (!task) return null;
  return {
    repo,
    ...(issueNumber !== undefined ? { issueNumber } : {}),
    task,
  };
}

/** True when the text carries a github.com pull-request URL — repo-work
 * cannot honour PR context, so the orchestrator refuses it loudly
 * instead of starting fresh work that ignores the PR (L1). */
export function hasRepoWorkPullUrl(text: string): boolean {
  return /(?:^|[\s"'`(\[{<])(?:https?:\/\/)?(?:www\.)?github\.com\/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]+\/pull\/\d+/i
    .test(text ?? '');
}

const REPO_WORK_CONTINUE_WORDS: ReadonlySet<string> = new Set([
  'continue', 'resume', 'carry on', 'keep going',
  'চালিয়ে যাও', 'চালিয়ে যান', 'আবার চালাও', 'আবার শুরু করো',
  'আবার শুরু করুন', 'চালু করো', 'চালু রাখো', 'এগিয়ে যাও',
]);

function normalizeRepoWorkTask(task: string): string {
  return (task ?? '').toLowerCase().replace(/\s+/g, ' ').trim().replace(/[.!।]+$/, '').trim();
}

/**
 * H3 (pass2 S09): does a fresh same-repo request actually continue the
 * checkpointed run? Resume only on a real match — same issue number,
 * the same task text, or a bare continue phrase. A different task or
 * a different issue is NEW work: the caller abandons the interrupted
 * run WITH a notice instead of silently publishing its old change as
 * the answer to the new request.
 */
export function repoWorkRequestMatchesCheckpoint(
  parsed: { repo: string; issueNumber?: number; task: string },
  checkpoint: RepoWorkState,
): boolean {
  if (parsed.repo.toLowerCase() !== checkpoint.repo.toLowerCase()) return false;
  if (parsed.issueNumber !== undefined && checkpoint.issueNumber !== undefined) {
    return parsed.issueNumber === checkpoint.issueNumber;
  }
  const task = normalizeRepoWorkTask(parsed.task);
  if (!task || REPO_WORK_CONTINUE_WORDS.has(task)) return true;
  if (task === normalizeRepoWorkTask(checkpoint.task)) return true;
  // Same issue named on one side only + identical task already handled
  // above; an issue on the new request that the checkpoint lacks (or
  // vice versa) with different task text is a different request.
  return false;
}

// ---------------------------------------------------------------------------
// Branch derivation + protected-branch guard
// ---------------------------------------------------------------------------

/** Task text → branch slug: Unicode folds to ASCII (café → cafe),
 * anything not [a-z0-9] becomes '-', runs collapse, edges trimmed.
 * Non-Latin text folds to nothing (''), and the caller falls back to
 * 'task' plus a hash of the full task (R2-P2-S27-M4). Stop-words are
 * KEPT ('fix the login bug' →
 * 'fix-the-login-bug'). */
function slugifyRepoWorkTask(task?: string): string {
  const folded = (task ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  return folded.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** True when slugifying loses task text: any character other than an
 * ASCII letter/digit, whitespace or hyphen is dropped or folded by
 * the slug — Bengali/CJK/Cyrillic (R2-P2-S27-M4) and, per
 * R2-P3-S27-L3, emoji/symbols, punctuation and accents too
 * (`fix 🚀` vs `fix 🐛`, `café` vs `cafe` used to collide).
 * Mirrors the client preview. */
function slugLosesRepoWorkTaskText(task?: string): boolean {
  return /[^A-Za-z0-9\s-]/.test((task ?? '').trim());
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
 * A task whose text the ASCII slug drops (e.g. Bengali-only, or mixed
 * "fix <Bengali>") gets a short hash of the FULL task text appended
 * (R2-P2-S27-M4), so distinct such tasks never share one branch/PR.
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
  else if ((task ?? '').trim()) branch += `${hasIssue ? '-' : ''}task`;
  else if (!hasIssue) branch += 'task';
  if ((task ?? '').trim() && (!slug || slugLosesRepoWorkTaskText(task))) {
    branch += `-${crypto.createHash('sha256').update(task as string).digest('hex').slice(0, 8)}`;
  }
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

/**
 * Git branch-name shape validation (single implementation; publish
 * re-exports it). Accepts the full legal git ref charset — including
 * '+' and '@' (L4 pass3 S09: 'release+hotfix', 'dev@team' are legal
 * default branches) — and rejects only what git/URL handling forbids:
 * whitespace/control, ~ ^ : ? * [ \, '..', '%' (percent-encoded
 * dot-segment traversal), leading/trailing '/', '.lock', and
 * '.'/'..'/empty segments.
 */
export function isValidGitBranchName(branch: string): boolean {
  const clean = (branch ?? '').trim();
  // B10-L1: shared core validator (githubPush) + '%' refusal here
  // (percent-encoded dot-segment traversal in URL handling).
  if (clean.includes('%')) return false;
  return isValidGitBranchNameCore(clean);
}

/** Per-file publish JSON budget (one push_files call). Defined here so
 * collect can refuse oversize files before reading them whole (M4);
 * repoWorkPublish re-exports it as REPO_WORK_PUBLISH_ARGS_BUDGET. */
export const REPO_WORK_PUBLISH_FILE_JSON_BUDGET = 48_000;

/**
 * H1 (pass3 S09): a checkpointed publish failure that a matching
 * re-request may resume — phase 'failed', the publish marker present
 * (this run created the branch), and a change set to push. Older
 * checkpoints written before publish failures checkpointed back to
 * 'tested' are exactly this shape; without resume support the fresh
 * re-run overwrote the marker and publish refused its own branch
 * forever.
 */
export function isResumableRepoWorkPublishFailure(
  state: RepoWorkState | null | undefined,
): boolean {
  return !!state
    && state.phase === 'failed'
    && typeof state.publishAttemptedAt === 'number'
    && state.publishAttemptedAt > 0
    && state.filesChanged.length > 0;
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
  const directories: string[] = [];
  const symlinks: string[] = [];
  const executables: string[] = [];
  // L3 (pass2 S09): dedupe (a path listed twice pushed twice) and cap
  // the set before reading anything.
  const uniqueChanged = [...new Set(filesChanged)];
  if (uniqueChanged.length > 200) {
    throw new Error(
      `Repo-work publish refused: ${uniqueChanged.length} changed files is over the 200-file publish limit.`,
    );
  }
  const files: Array<{ path: string; content: string }> = [];
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  // M4 (pass3 S09): bound every read BEFORE it happens. A file whose
  // bytes exceed 4x the JSON-char budget cannot fit one push_files
  // call (UTF-8 is at most 4 bytes/char), so it is refused from its
  // stat size alone — a coder-generated file of hundreds of MB is
  // never buffered on the 512 MB instance. The running total of
  // retained JSON is capped too, so 200 medium files cannot add up
  // to an unbounded in-memory change set.
  const MAX_FILE_BYTES = REPO_WORK_PUBLISH_FILE_JSON_BUDGET * 4;
  const MAX_TOTAL_JSON_CHARS = REPO_WORK_PUBLISH_FILE_JSON_BUDGET * 100;
  let totalJsonChars = 0;
  let realImportDir: string;
  try {
    realImportDir = await fs.realpath(importDir);
  } catch {
    realImportDir = path.resolve(importDir);
  }
  const resolvedImportDir = path.resolve(importDir);
  for (const rel of uniqueChanged) {
    if (rel !== rel.trim()) {
      throw new Error(
        `Repo-work publish refused: changed file path ${JSON.stringify(rel)} has leading/trailing whitespace — refusing to publish it under a trimmed (different) name.`,
      );
    }
    const abs = path.resolve(resolvedImportDir, rel);
    if (!abs.startsWith(resolvedImportDir + path.sep)) {
      throw new Error(`Repo-work publish refused: changed file escapes the project: ${rel}`);
    }
    // Pass1 A10-H2: secret paths are refused BEFORE the file is read
    // into the publish set (.env / id_rsa / .aws/credentials were
    // collected and PR'd).
    if (!isSafeRepoWorkPushPath(rel)) {
      throw new Error(
        `Repo-work publish refused: "${rel}" is a secret/protected path (secret file or directory, .git, or .github/workflows) and is never published. Remove it from the change set — nothing was pushed.`,
      );
    }
    // L1 (pass3 S09): a symlink entry (or a path through a symlinked
    // directory) must never be collected as a regular file — push_files
    // would silently replace the link with a content copy in the PR.
    // Refuse loudly, naming it. Checked per path segment via lstat.
    let throughSymlink = false;
    {
      let cursor = resolvedImportDir;
      for (const segment of rel.split('/')) {
        if (!segment || segment === '.') continue;
        cursor = path.join(cursor, segment);
        try {
          if ((await fs.lstat(cursor)).isSymbolicLink()) { throughSymlink = true; break; }
        } catch { break; }
      }
    }
    if (throughSymlink) { symlinks.push(rel); continue; }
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
      const st = await fs.lstat(abs);
      if (st.isDirectory()) { directories.push(rel); continue; }
      if (!st.isFile()) { binary.push(rel); continue; }
      // M1/M4: refuse oversize from stat, before reading content.
      if (st.size > MAX_FILE_BYTES) {
        throw new Error(
          `Repo-work publish refused: file "${rel}" is too large to publish `
          + `(${st.size} bytes; one push_files call is capped at about ${REPO_WORK_PUBLISH_FILE_JSON_BUDGET} chars of JSON). `
          + 'Split the change into smaller files or publish this file manually — nothing was pushed.',
        );
      }
      // L8 (pass3 S09): push_files carries only {path, content} and
      // the upstream server writes mode 100644 — publishing an
      // executable script would silently strip its +x bit in the PR.
      // Refuse loudly, naming it, instead.
      if ((st.mode & 0o111) !== 0) { executables.push(rel); continue; }
      // B10-M6: O_NOFOLLOW + O_NONBLOCK handle read (same pattern as
      // githubPush.readLazyUploadFile) — a FIFO cannot hang collect
      // and a symlink swapped in after the segment checks cannot be
      // followed outside the import dir.
      {
        const handle = await fs.open(abs, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | (fsConstants.O_NOFOLLOW ?? 0));
        try {
          // Pass3 C10-M6: O_NOFOLLOW guards only the final
          // component — a PARENT swapped for a symlink after the
          // segment checks would still be followed. Verify the
          // open fd's real path stays inside the import dir.
          try {
            const fdPath = await fs.readlink(`/proc/self/fd/${String(handle.fd)}`);
            if (fdPath && !fdPath.endsWith(' (deleted)')
              && fdPath !== realImportDir && !fdPath.startsWith(realImportDir + path.sep)) {
              throw new Error(`Repo-work publish refused: changed file escapes the project: ${rel}`);
            }
          } catch (err) {
            if (err instanceof Error && /escapes the project/.test(err.message)) throw err;
            /* non-Linux / no procfs: segment checks already ran */
          }
          const fst = await handle.stat();
          if (!fst.isFile()) { binary.push(rel); continue; }
          if (fst.size > MAX_FILE_BYTES) throw new Error(`Repo-work publish refused: file "${rel}" is too large to publish (${String(fst.size)} bytes). Nothing was pushed.`);
          const capped = Buffer.alloc(MAX_FILE_BYTES + 1);
          let off = 0;
          while (off < capped.length) {
            const { bytesRead } = await handle.read(capped, off, capped.length - off, off);
            if (bytesRead === 0) break;
            off += bytesRead;
          }
          if (off > MAX_FILE_BYTES) throw new Error(`Repo-work publish refused: file "${rel}" is too large to publish. Nothing was pushed.`);
          buf = capped.subarray(0, off);
        } finally {
          await handle.close().catch(() => {});
        }
      }
    } catch (err) {
      if (err instanceof Error && /too large to publish|escapes the project/.test(err.message)) throw err;
      if ((err as NodeJS.ErrnoException)?.code === 'EISDIR') directories.push(rel);
      else deleted.push(rel);
      continue;
    }
    let content: string;
    try {
      content = utf8.decode(buf);
    } catch {
      binary.push(rel);
      continue;
    }
    // M1: exact per-file JSON budget check at collect time — the
    // orchestrator runs collect right after the code step, so a
    // single >48 KB changed file is refused before verify/publish,
    // not after a full coder+verify cycle.
    const jsonChars = JSON.stringify({ path: rel, content }).length + 1;
    if (jsonChars + 2 > REPO_WORK_PUBLISH_FILE_JSON_BUDGET) {
      throw new Error(
        `Repo-work publish refused: file "${rel}" is too large to publish `
        + `(${content.length} chars; one push_files call is capped at about ${REPO_WORK_PUBLISH_FILE_JSON_BUDGET} chars of JSON). `
        + 'Split the change into smaller files or publish this file manually — nothing was pushed.',
      );
    }
    totalJsonChars += jsonChars;
    if (totalJsonChars > MAX_TOTAL_JSON_CHARS) {
      throw new Error(
        `Repo-work publish refused: the changed files total over ${MAX_TOTAL_JSON_CHARS} chars of JSON `
        + '(the publish total budget) — split the change into smaller tasks. Nothing was pushed.',
      );
    }
    // Pass1 A10-M2: key material in content is refused at collect.
    if (containsKeyMaterial(content)) {
      throw new Error(
        `Repo-work publish refused: "${rel}" contains key material (a private key or provider token shape) — remove it and use an env var/secret store. Nothing was pushed.`,
      );
    }
    files.push({ path: rel, content });
  }
  if (deleted.length > 0 || binary.length > 0 || directories.length > 0
    || symlinks.length > 0 || executables.length > 0) {
    const parts: string[] = [];
    if (directories.length > 0) parts.push(`now a directory (not a file): ${directories.join(', ')}`);
    if (deleted.length > 0) parts.push(`deleted (no longer on disk): ${deleted.join(', ')}`);
    if (binary.length > 0) parts.push(`not valid UTF-8 text (binary file): ${binary.join(', ')}`);
    if (symlinks.length > 0) parts.push(`a symlink (push_files would replace the link with a file copy): ${symlinks.join(', ')}`);
    if (executables.length > 0) parts.push(`executable (push_files cannot preserve the +x bit): ${executables.join(', ')}`);
    throw new Error(
      `Repo-work publish refused: changed file(s) cannot be pushed via push_files — ${parts.join('; ')}. `
      + 'push_files can only push text content and cannot express deletions, symlink entries, or file modes, '
      + 'so the publish is refused rather than silently dropping files, changing entry types, '
      + 'stripping executable bits, or pushing corrupted bytes.',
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
  if (v.issueNumber !== undefined && (typeof v.issueNumber !== 'number'
    || !Number.isInteger(v.issueNumber) || !(v.issueNumber > 0)
    || v.issueNumber > 9_999_999_999)) return false;
  if (v.prNumber !== undefined && typeof v.prNumber !== 'number') return false;
  if (v.prUrl !== undefined && typeof v.prUrl !== 'string') return false;
  if (v.error !== undefined && typeof v.error !== 'string') return false;
  // M1: the import id becomes a path under projects/ — only the exact
  // import_<name> shape (no '/', no '..') may ever be trusted.
  if (v.importSessionId !== undefined
    && (typeof v.importSessionId !== 'string'
      || !/^import_[A-Za-z0-9_.-]+$/.test(v.importSessionId)
      || v.importSessionId.includes('..'))) return false;
  if (v.publishAttemptedAt !== undefined
    && (typeof v.publishAttemptedAt !== 'number' || !(v.publishAttemptedAt > 0))) return false;
  if (v.baseBranchKnown !== undefined && typeof v.baseBranchKnown !== 'boolean') return false;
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
    const target = resolveRepoWorkCheckpointPath(state.sessionId);
    await fs.mkdir(path.dirname(target), { recursive: true });
    const json = JSON.stringify(payload, null, 2);
    if (json.length > 1_000_000) { console.warn('[repo-work] checkpoint too large — not persisted'); return; }
    await atomicWriteFile(target, json);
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
    if ((await fs.stat(target)).size > 1_000_000) return null;
    const raw = await fs.readFile(target, 'utf-8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !isRecord(parsed.state)) return null;
    if (typeof parsed.updatedAt !== 'number' || !Number.isFinite(parsed.updatedAt)) return null;
    if (Date.now() - parsed.updatedAt > RESUME_STALENESS_MS) return null;
    // A future-dated checkpoint would never go stale — treat anything
    // beyond a small clock skew as corrupt/absent.
    if (parsed.updatedAt - Date.now() > 5 * 60 * 1000) return null;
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
  /** M2: baseBranch was captured from a real clone, not guessed. */
  baseBranchKnown?: boolean;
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
  /** M2: baseBranch came from the clone's checked-out branch. */
  baseBranchKnown?: boolean;
  /** H2: set by the publish step once THIS run created the branch. */
  publishAttemptedAt?: number;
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
  importRepo(ctx: RepoWorkFlowContext): Promise<{ importSessionId: string; importDir: string; defaultBranch?: string }>;
  /** M4: user pressed Stop — checked before every phase and again
   * immediately before publish. On cancel the flow checkpoints the
   * last completed phase (resumable) and never publishes. */
  isCancelled?: () => boolean;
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
    ...(ctx.publishAttemptedAt !== undefined ? { publishAttemptedAt: ctx.publishAttemptedAt } : {}),
    ...(ctx.baseBranchKnown !== undefined ? { baseBranchKnown: ctx.baseBranchKnown } : {}),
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
  // H1 (pass3 S09): a publish failure that checkpointed 'failed' WITH
  // the publish marker (older checkpoints) resumes as 'tested' — the
  // branch is ours and the change set is intact, so the retry must
  // reach publish instead of starting fresh and erasing the marker.
  const resumedRaw = input.resumed ?? null;
  const resumed = resumedRaw && isResumableRepoWorkPublishFailure(resumedRaw)
    ? { ...resumedRaw, phase: 'tested' as RepoWorkPhase }
    : resumedRaw;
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
    ...((resumed?.publishAttemptedAt) !== undefined ? { publishAttemptedAt: resumed.publishAttemptedAt } : {}),
    baseBranchKnown: resumed?.baseBranchKnown ?? input.baseBranchKnown ?? false,
  };
  if (ctx.importSessionId && !ctx.importDir) {
    ctx.importDir = path.resolve(process.cwd(), 'projects', ctx.importSessionId);
  }
  let resumedPhase = resumed?.phase as RepoWorkPhase | undefined;

  const fail = async (phase: RepoWorkPhase, err: unknown): Promise<RepoWorkState> => {
    const failed = toRepoWorkState({ ...ctx, error: flowErrorText(err) }, 'failed');
    deps.onPhase(phase, 'failed');
    await saveRepoWorkCheckpoint(failed);
    return failed;
  };

  // M4: cancellation gate. Returns the resumable state to report when
  // the user stopped the turn, or null to continue. The checkpoint
  // keeps the last COMPLETED phase, so a later continue resumes
  // exactly here — and publish is never reached after a stop.
  let lastCompletedPhase: RepoWorkPhase | null = resumedPhase ?? null;
  const cancelledState = async (): Promise<RepoWorkState | null> => {
    if (!deps.isCancelled?.()) return null;
    const phase = lastCompletedPhase ?? 'failed';
    const state = toRepoWorkState(
      { ...ctx, error: 'Cancelled by the user (Stop) — repo-work stopped before publishing. Send "continue" to resume this run.' },
      phase,
    );
    await saveRepoWorkCheckpoint(state);
    return state;
  };

  // M1: a resume must prove its clone still exists and belongs to this
  // pairing before any step trusts projects/<importSessionId>. A
  // pruned/missing clone before the code change simply re-imports;
  // after the code change the edits live only in that clone, so the
  // run fails loudly instead of coding in an empty directory and
  // publishing that as the repo change.
  if (resumedPhase && stepAlreadyDone('import', resumedPhase)) {
    let cloneOk = false;
    if (ctx.importSessionId && /^import_[A-Za-z0-9_.-]+$/.test(ctx.importSessionId)
      && !ctx.importSessionId.includes('..') && ctx.importDir) {
      try {
        // L3 (pass3 S09): existence is not enough. A symlinked import
        // dir, a dir resolving outside projects/, or an emptied clone
        // (contents pruned/deleted) must not be trusted — the coder
        // would work in an empty/wrong tree and publish that. When an
        // import marker exists (written by github_import next to the
        // clone), it must name this repo with a non-zero file count.
        const lst = await fs.lstat(ctx.importDir);
        const projectsDir = path.resolve(process.cwd(), 'projects');
        const realDir = await fs.realpath(ctx.importDir).catch(() => '');
        const realProjects = await fs.realpath(projectsDir).catch(() => projectsDir);
        const entries = lst.isDirectory() && !lst.isSymbolicLink()
          ? await fs.readdir(ctx.importDir).catch(() => [] as string[])
          : [];
        cloneOk = lst.isDirectory() && !lst.isSymbolicLink()
          && realDir.startsWith(realProjects + path.sep)
          && entries.length > 0
          && ensureSessionAccess(ctx.importSessionId, input.pairingId);
        if (cloneOk) {
          try {
            const markerRaw = await fs.readFile(
              path.join(projectsDir, '.import-markers', `${ctx.importSessionId}.json`), 'utf-8',
            );
            const marker = JSON.parse(markerRaw) as { repo?: unknown; fileCount?: unknown };
            if (typeof marker.repo === 'string'
              && marker.repo.toLowerCase() !== ctx.repo.toLowerCase()) cloneOk = false;
            if (typeof marker.fileCount === 'number' && !(marker.fileCount > 0)) cloneOk = false;
          } catch { /* no marker (legacy import): non-empty + confined is the bar */ }
        }
        if (cloneOk) {
          // M7: refresh the dir mtime so the import prune sees this
          // clone as recently used, not by its creation time.
          const now = new Date();
          await fs.utimes(ctx.importDir, now, now).catch(() => {});
        }
      } catch { cloneOk = false; }
    }
    if (!cloneOk) {
      if (stepAlreadyDone('code', resumedPhase)) {
        return await fail(resumedPhase, new Error(
          'Repo-work resume refused: the imported clone is gone (pruned or deleted) and the code change lived only in it — re-send the request to start again. Nothing was published.',
        ));
      }
      // Before the code change nothing is lost: re-import from scratch
      // (keep any issue body already read).
      ctx.importSessionId = undefined;
      ctx.importDir = undefined;
      ctx.baseBranchKnown = false;
      resumedPhase = undefined;
      lastCompletedPhase = null;
    }
  }

  try {
    { const c = await cancelledState(); if (c) return c; }
    // 1. Import / clone.
    if (resumedPhase && stepAlreadyDone('import', resumedPhase)) {
      deps.onPhase('imported', 'skipped');
    } else {
      deps.onPhase('imported', 'started');
      const imported = await deps.importRepo(ctx);
      ctx.importSessionId = imported.importSessionId;
      ctx.importDir = imported.importDir;
      // M2: the clone's checked-out branch is the true base — capture
      // it now so publish never guesses 'main' for a master/develop repo.
      if (imported.defaultBranch) {
        ctx.baseBranch = imported.defaultBranch;
        ctx.baseBranchKnown = true;
      }
      lastCompletedPhase = 'imported';
      await saveRepoWorkCheckpoint(toRepoWorkState(ctx, 'imported'));
      deps.onPhase('imported', 'done');
    }

    { const c = await cancelledState(); if (c) return c; }
    // 2. Read the issue via MCP (skipped in task-only mode).
    if (resumedPhase && stepAlreadyDone('issue', resumedPhase)) {
      deps.onPhase('issue-read', 'skipped');
    } else {
      deps.onPhase('issue-read', 'started');
      const issue = await deps.readIssue(ctx);
      if (issue) ctx.issueBody = issue.body;
      lastCompletedPhase = 'issue-read';
      await saveRepoWorkCheckpoint(toRepoWorkState(ctx, 'issue-read'));
      deps.onPhase('issue-read', 'done');
    }

    { const c = await cancelledState(); if (c) return c; }
    // 3. Code change via the existing coder path.
    if (resumedPhase && stepAlreadyDone('code', resumedPhase)) {
      deps.onPhase('changed', 'skipped');
    } else {
      deps.onPhase('changed', 'started');
      const changed = await deps.applyCodeChange(ctx);
      ctx.filesChanged = [...changed.filesChanged];
      lastCompletedPhase = 'changed';
      await saveRepoWorkCheckpoint(toRepoWorkState(ctx, 'changed'));
      deps.onPhase('changed', 'done');
    }

    { const c = await cancelledState(); if (c) return c; }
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
      lastCompletedPhase = 'tested';
      await saveRepoWorkCheckpoint(toRepoWorkState(ctx, 'tested'));
      deps.onPhase('tested', 'done');
    }

    // M4: the last gate before the outward write — a Stop pressed
    // during verify/code must never become a pushed branch + PR.
    { const c = await cancelledState(); if (c) return c; }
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
      if (published.resolvedBaseBranch) {
        ctx.baseBranch = published.resolvedBaseBranch;
        ctx.baseBranchKnown = true;
      }
      lastCompletedPhase = 'pr-opened';
      await saveRepoWorkCheckpoint(toRepoWorkState(ctx, 'pr-opened'));
      deps.onPhase('pr-opened', 'done');
    }

    const done = toRepoWorkState(ctx, 'done');
    deps.onPhase('done', 'started');
    await saveRepoWorkCheckpoint(done);
    deps.onPhase('done', 'done');
    return done;
  } catch (err) {
    // H1/M3 (pass3 S09): a failure IN the publish step (push chunk
    // error, PR-create 5xx, Stop pressed mid-publish) checkpoints
    // back to 'tested' WITH the publish marker and the error — never
    // terminal 'failed'. 'failed' was excluded from resume, so the
    // identical re-request started fresh, overwrote the marker, and
    // publish then refused its own branch forever. From 'tested' the
    // same request resumes straight into publish on the same branch.
    if (lastCompletedPhase === 'tested') {
      const state = toRepoWorkState({ ...ctx, error: flowErrorText(err) }, 'tested');
      deps.onPhase('pr-opened', 'failed');
      await saveRepoWorkCheckpoint(state);
      return state;
    }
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
      baseBranchKnown?: boolean;
      googleSub?: string | null;
      onPublishAttempted?: () => void;
      /** M3 (pass3 S09): Stop check threaded into publish — checked
       * before branch creation, each push chunk, and PR creation. */
      isCancelled?: () => boolean;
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
