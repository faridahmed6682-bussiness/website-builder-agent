// GitHub MCP server definition — slice B (MCP build).
//
// The site's GitHub MCP server is the upstream @modelcontextprotocol/
// server-github package (2025.4.8, already in node_modules), spawned
// per-user over stdio with `node <entry>` — NEVER npx, never a runtime
// download. Slice A owns the MCP client core (server/mcp/: registry,
// client, types); this file owns the GitHub server definition, its auth
// wiring and its per-user config. Turn scoping (which turns get
// mcp_github_* tools) lives in ONE place — server/mcp/tools.ts
// (getMcpTools / executeMcpTool) — not in a per-server gate here: the
// per-server gate this file used to carry was dead code in production
// and could drift from the production path, so it was removed
// (audit slice 21, L6). The McpServerDef
// interface below is a local stand-in for slice A's final type — same
// field names and values as the contract; the coordinator reconciles
// any deviation at integration.
//
// AUTH — verified from code (githubAuth.ts / githubPush.ts), not guessed:
// the site holds NO GitHub App and mints NO installation token — pushes
// authenticate with the signed-in user's stored OAuth/PAT token via
// Octokit, and there is no app private key or worker key on the site
// server that could mint one. The stored OAuth token IS usable as a
// plain token for this MCP server: the OAuth flow requests
// `scope: 'repo'` (buildAuthorizeUrl) and storeGitHubToken refuses a
// token without the `repo` scope, and server-github only needs a Bearer
// token in GITHUB_PERSONAL_ACCESS_TOKEN (dist/common/utils.js sends
// `Authorization: Bearer ${GITHUB_PERSONAL_ACCESS_TOKEN}`). So the
// spawn env is built per-user at spawn time from getGitHubToken()
// (the same encrypted, per-pairing stored token the push path uses) —
// no new secret, no static PAT in env, no token ever stored in the MCP
// config. When GitHub is not connected the server simply stays down;
// nothing crashes.
//
// SECURITY: the token is handed to the spawned process only, in memory,
// and is never logged, never put in an error message, and never written
// to any file. A non-owner can never reach another user's token or
// tools: the production gate in server/mcp/tools.ts requires
// owner/admin AND a connected token for that turn's own pairing,
// and the spawned server receives ONLY that user's token.
//
// Config: per-user Firestore nexus_users/{uid}/mcp/github { enabled }.
// Env default: MCP_GITHUB_ENABLED=1/true enables it when no per-user
// config exists. No credential is ever stored in this config — if one
// is ever needed it must be encrypted with the key-pool encryption
// helpers (server/agent/userKeyPools.ts), never plaintext, never logged.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getGitHubTokenWithError, getGitHubTokenWithTransientFlag, normalizePairingId } from '../../agent/githubAuth.ts';
import { McpConfigTransientError } from '../types.ts';
import type { GitHubTokenSource } from '../../agent/githubAuth.ts';
import { getFirestoreDb } from '../../agent/durableMemory.ts';
import { readMcpConfigDocStrict } from '../configRoutes.ts';
import type { McpStdioServerDef } from '../types.ts';

// ---------------------------------------------------------------------------
// Server definition (slice A's canonical McpServerDef, server/mcp/types.ts)
// ---------------------------------------------------------------------------

/** The @modelcontextprotocol/server-github stdio entry point, verified
 * against node_modules: package bin `mcp-server-github` →
 * dist/index.js. Resolved from the repo root first, then relative to
 * this file (so a test that chdirs to a temp dir still finds it). */
export function githubMcpEntryPoint(): string {
  const candidates = [
    path.resolve(process.cwd(), 'node_modules/@modelcontextprotocol/server-github/dist/index.js'),
    path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../../node_modules/@modelcontextprotocol/server-github/dist/index.js',
    ),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

export function githubMcpEntryPointExists(): boolean {
  return fs.existsSync(githubMcpEntryPoint());
}

/** Tools verified in node_modules/@modelcontextprotocol/server-github
 * 2025.4.8 (dist/index.js ListTools handler): 26 tools covering repos,
 * issues, PRs, files and search. The client registers them as
 * mcp_github_* — see githubMcpToolName(). */
export const GITHUB_MCP_TOOLS: readonly string[] = Object.freeze([
  'add_issue_comment',
  'create_branch',
  'create_issue',
  'create_or_update_file',
  'create_pull_request',
  'create_pull_request_review',
  'create_repository',
  'fork_repository',
  'get_file_contents',
  'get_issue',
  'get_pull_request',
  'get_pull_request_comments',
  'get_pull_request_files',
  'get_pull_request_reviews',
  'get_pull_request_status',
  'list_commits',
  'list_issues',
  'list_pull_requests',
  'merge_pull_request',
  'push_files',
  'search_code',
  'search_issues',
  'search_repositories',
  'search_users',
  'update_issue',
  'update_pull_request_branch',
]);

/** Prefix the MCP client registers GitHub tools under. */
export const GITHUB_MCP_TOOL_PREFIX = 'mcp_github_';

/** The client-facing name of a server-github tool. */
export function githubMcpToolName(tool: string): string {
  return `${GITHUB_MCP_TOOL_PREFIX}${tool}`;
}

/** All 26 tools under their client-facing names. */
export function githubMcpToolNames(): string[] {
  return GITHUB_MCP_TOOLS.map((t) => githubMcpToolName(t));
}

/** True when a client-facing tool name belongs to the GitHub MCP server. */
export function isGitHubMcpTool(name: string): boolean {
  return typeof name === 'string' && name.startsWith(GITHUB_MCP_TOOL_PREFIX)
    && (GITHUB_MCP_TOOLS as readonly string[]).includes(name.slice(GITHUB_MCP_TOOL_PREFIX.length));
}

export const GITHUB_MCP_DEF: McpStdioServerDef = {
  id: 'github',
  name: 'GitHub',
  description:
    'GitHub API via the Model Context Protocol: repositories, issues, pull requests, files and search, running as the connected GitHub account.',
  transport: 'stdio',
  command: 'node',
  packageName: '@modelcontextprotocol/server-github',
  entry: 'dist/index.js',
  // The env spec names the variable the server reads; the VALUE is
  // built per-user at spawn time by buildGitHubMcpEnv() from the
  // stored OAuth token — never from the MCP config doc, never a
  // static env PAT. The registry's resolveCredentials hook does that
  // build; this spec is the contract the client core validates.
  env: [{ name: 'GITHUB_PERSONAL_ACCESS_TOKEN', credentialField: 'githubToken', required: true }],
  readOnly: false,
  requiresAuth: 'github-oauth',
  defaultEnabled: false,
  ownerOnly: true,
};

// ---------------------------------------------------------------------------
// Write surface + repo allow-list (H3)
//
// Default-deny: a GitHub write tool may run ONLY against a repo in the
// allow-list. The list comes from the per-user config doc
// (nexus_users/{uid}/mcp/github allowedRepos) plus the server env
// GITHUB_MCP_ALLOWED_REPOS (comma-separated "owner/repo"). With no
// list at all, EVERY write is refused — reads still work. The
// allow-list is enforced at CALL time in server/mcp/tools.ts (a
// registration-time list is never trusted alone).
// ---------------------------------------------------------------------------

/** Write-capable GitHub tools (server-github 2025.4.8, 26 tools
 * total). Everything else (get_*, list_*, search_*) only reads. */
export const GITHUB_MCP_WRITE_TOOLS: readonly string[] = Object.freeze([
  'add_issue_comment',
  'create_branch',
  'create_issue',
  'create_or_update_file',
  'create_pull_request',
  'create_pull_request_review',
  'create_repository',
  'fork_repository',
  'merge_pull_request',
  'push_files',
  'update_issue',
  'update_pull_request_branch',
]);

/** Write tools that name an existing repo (owner + repo args). */
export const GITHUB_MCP_WRITE_TOOLS_REQUIRING_REPO: readonly string[] = Object.freeze(
  // fork_repository excluded too (R2-P3-S21-L4): it is always
  // refused, like create_repository — see isGitHubWriteAllowed.
  GITHUB_MCP_WRITE_TOOLS.filter((t) => t !== 'create_repository' && t !== 'fork_repository'),
);

export function isGitHubWriteTool(toolName: string): boolean {
  return (GITHUB_MCP_WRITE_TOOLS as readonly string[]).includes(toolName);
}

/** Parse the env allow-list: comma-separated "owner/repo", trimmed,
 * lower-cased (GitHub repo names are case-insensitive), deduped.
 * Bad entries are dropped (logged by the caller when it matters) —
 * the env var is operator input, and one bad entry must not kill
 * the whole list. The per-user doc list is validated strictly at
 * write time instead (configRoutes.normalizeGitHubAllowedRepos). */
export function parseGitHubAllowedReposEnv(raw: string | undefined | null): string[] {
  const out: string[] = [];
  for (const part of (raw || '').split(',')) {
    const clean = part.trim().toLowerCase();
    if (!clean) continue;
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(clean)) continue;
    if (!out.includes(clean)) out.push(clean);
  }
  return out;
}

/** Effective repo allow-list for one user: per-user doc first, env
 * second (union — either source can allow a repo). Null uid → []
 * (never env creds or env lists without a verified identity).
 * Never throws; any read failure reads as "no repos allowed". */
export async function resolveGitHubAllowedRepos(uid: string | null | undefined): Promise<string[]> {
  const clean = (uid || '').trim();
  if (!clean) return [];
  return (await resolveGitHubAllowedReposStrict(clean)) ?? [];
}

/** Pass3 C10-M1: strict form distinguishing "no list configured"
 * ([]) from "list unreadable" (null). The MCP gate treats both as
 * deny-all, but the DIRECT github tools read [] as opt-in
 * tightening not configured — so an unreadable doc silently
 * dropped a configured allowlist there. Direct callers must
 * refuse on null; an error never shrinks the env list to empty. */
export async function resolveGitHubAllowedReposStrict(uid: string | null | undefined): Promise<string[] | null> {
  const clean = (uid || '').trim();
  const out = parseGitHubAllowedReposEnv(process.env.GITHUB_MCP_ALLOWED_REPOS);
  if (!clean) return out;
  try {
    // R2-P3-S21-L3: strict read — a malformed/unreadable doc fails
    // CLOSED instead of reading as absent.
    const doc = await readMcpConfigDocStrict(clean, 'github');
    for (const repo of doc?.allowedRepos ?? []) {
      const lowered = repo.toLowerCase();
      if (!out.includes(lowered)) out.push(lowered);
    }
  } catch {
    return null;
  }
  return out;
}

/** Pure write decision: is this write tool call allowed against the
 * allow-list? `args` is the model-supplied tool call (owner/repo
 * fields, when the tool takes them). Rules:
 * - a non-write tool is never gated here (returns true);
 * - create_repository names no existing repo, so it can never be
 *   allow-listed — always refused (create repos outside the agent);
 * - fork_repository is always refused too (R2-P3-S21-L4): its
 *   owner/repo args name the SOURCE repo, while the destination
 *   account/organization (where the new repo is created) was never
 *   allow-list checked — a repo-creation write outside the
 *   default-deny model, same as create_repository;
 * - a write tool without owner/repo args (or with a non-string
 *   owner/repo) is refused — an unnamed target is not allow-listed;
 * - otherwise the lower-cased "owner/repo" must be in the list. */
export function isGitHubWriteAllowed(
  toolName: string,
  args: Record<string, unknown>,
  allowedRepos: readonly string[],
): boolean {
  if (!isGitHubWriteTool(toolName)) return true;
  if (toolName === 'create_repository' || toolName === 'fork_repository') return false;
  const owner = args.owner;
  const repo = args.repo;
  if (typeof owner !== 'string' || typeof repo !== 'string') return false;
  const target = `${owner.trim().toLowerCase()}/${repo.trim().toLowerCase()}`;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(target)) return false;
  return (allowedRepos as readonly string[]).includes(target);
}

// ---------------------------------------------------------------------------
// Auth — per-user spawn env from the stored GitHub OAuth/PAT token
// ---------------------------------------------------------------------------

export interface GitHubMcpToken {
  token: string;
  source: GitHubTokenSource;
}

/**
 * Build the spawn env for one user's server-github process. The token
 * is the caller's own stored token (see resolveGitHubMcpToken) — never
 * a shared or static value. Throws without a token rather than
 * spawning an unauthenticated server. The returned object is held in
 * memory for the spawn call only; callers must never log it.
 */
export function buildGitHubMcpEnv(token: string): Record<string, string> {
  if (!token) throw new Error('GitHub MCP: refusing to build spawn env without a token.');
  // server-github reads exactly this variable (dist/common/utils.js)
  // and sends it as `Authorization: Bearer <token>`.
  return { GITHUB_PERSONAL_ACCESS_TOKEN: token };
}

/**
 * The calling user's stored GitHub token (OAuth with `repo` scope, or
 * a PAT — both are plain Bearer tokens the MCP server accepts), scoped
 * to this turn's pairing. Null when GitHub is not connected for this
 * pairing — that is a normal state, not an error, and never throws:
 * a missing token must never crash a turn or boot. A stored token that
 * failed to decrypt also resolves to null here (getGitHubToken's
 * contract) — the /api/github/status error path is where that surfaces.
 *
 * F3: a null/empty/malformed pairing is refused HERE, before
 * getGitHubToken is ever consulted — the legacy stored token and
 * the GITHUB_TOKEN env var may never reach an MCP spawn for a
 * stranger. C1b closed the same hole inside getGitHubToken itself
 * (null/malformed/revoked resolve nothing; legacy/env are
 * owner-pairing-only), so this guard is now defence in depth: a
 * turn with no (valid) pairing simply has no GitHub token on the
 * MCP path.
 */
export async function resolveGitHubMcpToken(pairingId?: string | null): Promise<GitHubMcpToken | null> {
  if (normalizePairingId(pairingId ?? null) === null) return null;
  // Pass3 merge (C10-L3 + C06-M4): verified resolution (dead-slot
  // fallthrough); a transient token-store failure throws
  // McpConfigTransientError instead of reading as revocation.
  const resolved = await getGitHubTokenWithError(pairingId ?? null);
  if (resolved.token) return { token: resolved.token.token, source: resolved.token.source };
  if (resolved.error) {
    const { transientError } = await getGitHubTokenWithTransientFlag(pairingId ?? null).catch(() => ({ transientError: false }));
    if (transientError) throw new McpConfigTransientError('GitHub token store temporarily unreachable');
  }
  return null;
}

/** Honest user-facing state when the GitHub MCP server cannot run
 * because GitHub is not connected. No token value is ever in it. */
export const GITHUB_MCP_NOT_CONNECTED_MESSAGE =
  'GitHub MCP is off — GitHub is not connected. Connect GitHub once (OAuth or PAT) and enable it, then try again.';

// ---------------------------------------------------------------------------
// Config — per-user Firestore nexus_users/{uid}/mcp/github { enabled }
// ---------------------------------------------------------------------------

export interface GitHubMcpConfig {
  enabled: boolean;
}

/** Minimal config store. The production implementation is Firestore
 * (below); tests inject an in-memory one. No credential ever lives in
 * this store — only the enabled flag. */
export interface GitHubMcpConfigStore {
  read(uid: string): Promise<GitHubMcpConfig | null>;
  write(uid: string, cfg: GitHubMcpConfig): Promise<void>;
}

function firestoreGitHubMcpConfigStore(): GitHubMcpConfigStore | null {
  let db: ReturnType<typeof getFirestoreDb>;
  try {
    db = getFirestoreDb();
  } catch {
    return null;
  }
  if (!db) return null;
  const firestore = db;
  return {
    async read(uid: string): Promise<GitHubMcpConfig | null> {
      const snap = await firestore.collection('nexus_users').doc(uid).collection('mcp').doc('github').get();
      if (!snap.exists) return null;
      const data = snap.data() as { enabled?: unknown } | undefined;
      return typeof data?.enabled === 'boolean' ? { enabled: data.enabled } : null;
    },
    async write(uid: string, cfg: GitHubMcpConfig): Promise<void> {
      await firestore.collection('nexus_users').doc(uid).collection('mcp').doc('github').set(
        { enabled: cfg.enabled, updatedAtMs: Date.now() },
        { merge: true },
      );
    },
  };
}

function resolveConfigStore(store?: GitHubMcpConfigStore | null): GitHubMcpConfigStore | null {
  if (store) return store;
  return firestoreGitHubMcpConfigStore();
}

type GitHubMcpConfigStoreParam = GitHubMcpConfigStore | null | undefined;

/** The per-user GitHub MCP config, or null when none is stored (the
 * caller then falls back to the MCP_GITHUB_ENABLED env default). Null
 * — never a throw — when the store is unavailable: a missing config
 * must never crash a turn or boot. */
export async function readGitHubMcpConfig(
  uid: string | null | undefined,
  store?: GitHubMcpConfigStoreParam,
): Promise<GitHubMcpConfig | null> {
  if (!uid) return null;
  const resolved = resolveConfigStore(store);
  if (!resolved) return null;
  try {
    return await resolved.read(uid);
  } catch {
    return null;
  }
}

/** Persist the per-user GitHub MCP config. Throws when there is no
 * store to write to, so the caller knows the setting did not stick
 * instead of silently dropping it. */
export async function writeGitHubMcpConfig(
  uid: string,
  cfg: GitHubMcpConfig,
  store?: GitHubMcpConfigStoreParam,
): Promise<void> {
  const resolved = resolveConfigStore(store);
  if (!resolved) throw new Error('GitHub MCP config store is unavailable (Firestore is not configured).');
  await resolved.write(uid, cfg);
}
