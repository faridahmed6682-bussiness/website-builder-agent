// Supabase MCP server definition (slice C, 2026-12-06).
//
// The Supabase MCP server (@supabase/mcp-server-supabase 0.21.0) gives the
// agent database tools — list_tables, execute_sql, apply_migration,
// list_edge_functions, ... — over stdio. It is WRITE-CAPABLE, so it is
// owner-only and optional: with no credentials anywhere it stays
// DISABLED and must never break boot or a turn.
//
// Verified against the installed package (node_modules — package.json
// does not list it yet; the integration coordinator adds the dep):
//   entry point : node_modules/@supabase/mcp-server-supabase/dist/cli.js
//                 (the package bin `mcp-server-supabase`)
//   run as     : node <entry> [--project-ref <ref>]
//                 (NEVER npx — no runtime download)
//   token via  : env SUPABASE_ACCESS_TOKEN (preferred) or the
//                --access-token flag (NOT used here: argv is visible in
//                `ps` and in spawn-error logs, env is not)
//   other args : --project-ref <ref>, --read-only (default false —
//                this server is intentionally write-capable),
//                --api-url, --content-api-url, --features
//   no token   : prints "Please provide a personal access token (PAT) ..."
//                and exits 1 — so we never spawn without one.
//
// Config sources (in precedence order, owner-only):
//   1. Per-user Firestore doc nexus_users/{uid}/mcp/supabase — owned
//      by slice E's config layer (server/mcp/configRoutes.ts): this
//      module DELEGATES all reads/writes to it (readMcpConfigDoc /
//      writeMcpConfigDoc / readMcpCredentialsForSpawn) so the doc shape
//      lives in exactly one place. { ownerUid, serverId: 'supabase',
//        schemaVersion: 1, enabled,
//        credentials?: { accessToken: <encrypted string>,
//                        projectRef: <encrypted string> } }
//      Credential values are opaque serialized ciphertext
//      (encryptSecretString — AES-256-GCM with the key-pool key, never
//      plaintext, never logged). NOTE: the project ref is stored
//      ENCRYPTED like the token, not plaintext — the landed write path
//      encrypts every credential field, and the UI (POST /api/mcp/config)
//      is that path, so a plaintext projectRef written here would be
//      unreadable there. The token is decrypted only inside the spawn
//      path (readMcpCredentialsForSpawn).
//   2. Server env defaults SUPABASE_ACCESS_TOKEN / SUPABASE_PROJECT_REF
//      (Render env, owner-only use).
// With neither, the server is DISABLED with state 'not-configured'.
//
// Owner gating: mcp_supabase_* tools are registered ONLY when the
// turn's user is an owner/admin — centralized isAdmin(email) in
// server/agent/googleSignIn.ts, or isOwnerRequest(req) in server/auth.ts
// (pairing owner). A signed-out visitor or a non-owner gets zero tools
// and never another user's Supabase credentials. (Task brief named the
// gate "server/agent/auth.ts" — that file does not exist; the two real
// locations are the ones above.)
//
// Slice A owns the registry/client/types under server/mcp/; this
// module owns the Supabase def + its auth wiring. Turn scoping
// lives in server/mcp/tools.ts. The def is slice A's canonical McpServerDef
// (server/mcp/types.ts); the registry adapts it and wires the
// per-user credential hook (resolveCredentials) to the functions
// below. The client (server/mcp/client.ts) spawns it per user;
// a non-owner turn never reaches the spawn path at all.
//
// The site's default backend stays Firebase. Supabase here is an
// additive, optional MCP only; nothing in this file touches Firebase
// behaviour.
import fs from 'node:fs';
import path from 'node:path';
import {
  readMcpConfigDocStrict,
  readMcpCredentialsForSpawnChecked,
  writeMcpConfigDoc,
} from '../configRoutes.ts';
import { resolveServerEntry } from '../resolveEntry.ts';
import { McpConfigTransientError, isMcpConfigTransientError, type McpServerDef } from '../types.ts';

// ---------------------------------------------------------------------------
// Def (contract with slice A)
// ---------------------------------------------------------------------------

export const SUPABASE_MCP_ID = 'supabase';

/** Prefix the registry applies to this server's tools, so a turn's tool
 * list shows them as mcp_supabase_execute_sql, mcp_supabase_list_tables,
 * ... — the prefix the owner gate filters on. */
export const MCP_SUPABASE_TOOL_PREFIX = 'mcp_supabase_';

/** The def, in slice A's canonical shape (server/mcp/types.ts
 * McpServerDef). The registry (server/mcp/registry.ts) adapts this
 * def and wires the per-user credential hook: resolveCredentials calls
 * resolveSupabaseConfigForTurn + buildSupabaseSpawnEnv/Args below, so
 * the --project-ref flag is appended at spawn time from the resolved
 * config and the token travels in env only, never on argv. `args` is
 * empty on purpose: the client resolves the entry point itself via
 * resolveServerEntry (never npx) and appends the hook's extra args. */
export const SUPABASE_MCP_DEF: McpServerDef = {
  id: SUPABASE_MCP_ID,
  name: 'Supabase',
  description:
    'Supabase MCP server: manage Postgres tables, run SQL, apply migrations, manage edge functions and branches for one Supabase project. Write-capable — owner-only.',
  transport: 'stdio',
  command: 'node',
  packageName: '@supabase/mcp-server-supabase',
  entry: 'dist/cli.js',
  env: [{ name: 'SUPABASE_ACCESS_TOKEN', credentialField: 'accessToken', required: true }],
  readOnly: false,
  requiresAuth: 'supabase',
  defaultEnabled: false,
  ownerOnly: true,
};

/** Resolve the stdio entry point from the installed package. Absolute
 * path, verified to exist. Null when the package is absent (e.g. a
 * checkout where the integration dep install has not run yet) — the
 * caller treats that as "not configured", never as a boot failure. */
export function resolveSupabaseEntryPoint(): string | null {
  try {
    const viaRequire = resolveServerEntry(SUPABASE_MCP_DEF);
    if (viaRequire) return viaRequire;
  } catch {
    // Fall through to the cwd-based check.
  }
  const entry = path.resolve(
    process.cwd(),
    'node_modules/@supabase/mcp-server-supabase/dist/cli.js',
  );
  try {
    if (fs.existsSync(entry) && fs.statSync(entry).isFile()) return entry;
  } catch {
    return null;
  }
  return null;
}

export function supabaseEntryPointExists(): boolean {
  return resolveSupabaseEntryPoint() !== null;
}

// ---------------------------------------------------------------------------
// Config — resolved (decrypted, in-memory only) vs stored (encrypted)
// ---------------------------------------------------------------------------

/** Resolved config: the decrypted token lives in memory only, for the
 * single spawn that uses it. Never persisted, never logged. */
export interface SupabaseMcpConfig {
  /** False = explicitly disabled by the owner (beats env defaults). */
  enabled: boolean;
  /** Decrypted Supabase personal access token (sbp_...). In-memory only. */
  accessToken?: string;
  /** Supabase project ref (the short id in the project URL). */
  projectRef?: string;
  /** H3: true = spawn with --read-only (the default). In read-only
   * mode the upstream server hides most write tools from tools/list
   * and their execute functions throw "Cannot ... in read-only mode"
   * (verified in the installed package source, dist/chunk-*.cjs) —
   * BUT execute_sql and run_notebook are the exceptions: the server
   * still lists both in read-only mode and never throws for them
   * (execute_sql only routes through its confirmation flow with
   * readOnlyBehavior "adapt"; run_notebook has no read-only guard at
   * all). For those two the site's call-time gate
   * (server/mcp/tools.ts, isSupabaseWriteTool) is the only backstop,
   * which is why they stay in SUPABASE_MCP_WRITE_TOOLS. False only
   * when writes were explicitly enabled (per-user doc writeEnabled,
   * or SUPABASE_MCP_ALLOW_WRITES=1). Absent also means read-only —
   * a config built without the field can never spawn a writable
   * server by accident. */
  readOnly?: boolean;
  /** Where the credentials came from — for honest "not configured"
   * reporting, never for logging a value. */
  /** R2-P2-S21-L2: a stored credential field cannot be decrypted —
   * spawn/resolve fails closed (no env fall-through, no dropped
   * scope field widening access) until re-entered. */
  credentialsUndecryptable?: boolean;
  /** R2-P3-S21-L3: the stored doc is malformed/unreadable —
   * resolve fails closed (disabled, read-only, no env credentials
   * or env write flags) instead of reading the doc as absent. */
  configError?: boolean;
  source: 'user-config' | 'env' | 'none';
}

/** Write-capable Supabase tools: refused at call time (tools.ts)
 * while readOnly is true, even if the server ever listed them.
 * Verified against the installed @supabase/mcp-server-supabase
 * 0.21.0 by live tools/list with a dummy token (no --project-ref,
 * the full 37-tool set): the server hides 14 of these from its
 * read-only listing, and execute_sql / run_notebook are still listed
 * in read-only mode — the call-time gate is their only backstop, so
 * they must stay here. SUPABASE_MCP_WRITE_TOOLS_LISTED_WHEN_READ_ONLY
 * names those two. The drift test in test-mcp-supabase.ts re-lists
 * the live server on every run and fails if the package adds,
 * renames or drops a write tool, so this list cannot silently rot. */
export const SUPABASE_MCP_WRITE_TOOLS: readonly string[] = Object.freeze([
  'execute_sql',
  'apply_migration',
  'create_project',
  'pause_project',
  'restore_project',
  'create_branch',
  'delete_branch',
  'merge_branch',
  'reset_branch',
  'rebase_branch',
  'create_notebook',
  'delete_notebook',
  'run_notebook',
  'submit_feedback',
  'delete_feedback',
  'deploy_edge_function',
]);

/** The write tools the upstream server still lists (and never refuses)
 * in --read-only mode: execute_sql and run_notebook. Verified by live
 * tools/list against the installed package — both appear in the
 * 23-tool read-only listing (no --project-ref) as well as the 17-tool
 * one (with --project-ref). The site's call-time gate (tools.ts) is
 * the only backstop for these two, so they must stay in
 * SUPABASE_MCP_WRITE_TOOLS even though the server does not hide them.
 * The drift test asserts this set is exactly the list entries the
 * server still exposes in read-only mode. */
export const SUPABASE_MCP_WRITE_TOOLS_LISTED_WHEN_READ_ONLY: readonly string[] = Object.freeze([
  'execute_sql',
  'run_notebook',
]);

/** Every tool the installed server lists in writable mode (37, live
 * tools/list against @supabase/mcp-server-supabase 0.21.0, no
 * --project-ref; read-only mode lists a 23-tool subset). This is the
 * call-time ALLOWLIST (R2-P2-S21-M1): a listed tool outside this set
 * — e.g. a write tool added by a caret-range minor release — is
 * refused at registration and call time instead of failing open. */
export const SUPABASE_MCP_TOOLS: readonly string[] = Object.freeze([
  'apply_migration',
  'confirm_cost',
  'create_branch',
  'create_notebook',
  'create_project',
  'delete_branch',
  'delete_feedback',
  'delete_notebook',
  'deploy_edge_function',
  'execute_sql',
  'generate_typescript_types',
  'get_advisors',
  'get_cost',
  'get_edge_function',
  'get_issues',
  'get_notebook',
  'get_organization',
  'get_project',
  'get_project_url',
  'get_publishable_keys',
  'list_branches',
  'list_edge_functions',
  'list_extensions',
  'list_migrations',
  'list_notebooks',
  'list_organizations',
  'list_projects',
  'list_tables',
  'merge_branch',
  'pause_project',
  'query_logs',
  'rebase_branch',
  'reset_branch',
  'restore_project',
  'run_notebook',
  'search_docs',
  'submit_feedback',
]);

export function isSupabaseMcpTool(toolName: string): boolean {
  return (SUPABASE_MCP_TOOLS as readonly string[]).includes(toolName);
}

export function isSupabaseWriteTool(toolName: string): boolean {
  return (SUPABASE_MCP_WRITE_TOOLS as readonly string[]).includes(toolName);
}

function cleanUid(uid: string | null | undefined): string | null {
  const s = (uid || '').trim();
  return s ? s : null;
}

/** Read this user's stored Supabase MCP config (decrypted, in-memory
 * only) via slice E's config layer. Returns null when there is no doc,
 * the doc belongs to someone else (ownerUid mismatch reads as
 * not-found, never returned — enforced in configRoutes.ts), the cloud
 * store is unavailable, or no credential can be decrypted. A stored
 * token that cannot be decrypted is treated as "no usable credentials"
 * rather than crashing the turn — the owner must re-add it via the
 * Keys tab / MCP settings. Never throws. */
export async function readSupabaseMcpConfig(
  uid: string | null | undefined,
): Promise<SupabaseMcpConfig | null> {
  const clean = cleanUid(uid);
  if (!clean) return null;
  // R2-P3-S21-L3: strict read — a malformed/unreadable doc is a
  // fail-closed sentinel (disabled, no env fall-through), never
  // "absent" (which resolved env credentials + env write flags).
  let doc;
  try {
    doc = await readMcpConfigDocStrict(clean, 'supabase');
  } catch (err) {
    if (isMcpConfigTransientError(err)) throw err; // B06-M1
    return { enabled: false, readOnly: true, configError: true, source: 'none' };
  }
  if (!doc) return null;
  const checked = await readMcpCredentialsForSpawnChecked(clean, 'supabase')
    .catch(() => ({ credentials: null, undecryptableFields: [] as string[], configError: true, transientError: false }));
  if (checked.transientError) throw new McpConfigTransientError(); // B06-M1
  if (checked.configError) return { enabled: false, readOnly: true, configError: true, source: 'none' };
  const creds = checked.credentials;
  const token = creds?.accessToken;
  const projectRef = creds?.projectRef;
  return {
    enabled: doc.enabled,
    ...(token ? { accessToken: token } : {}),
    ...(projectRef ? { projectRef } : {}),
    ...(checked.undecryptableFields.length > 0 ? { credentialsUndecryptable: true } : {}),
    // H3: writes need an explicit per-user opt-in (doc writeEnabled).
    readOnly: doc.writeEnabled !== true,
    source: 'user-config',
  };
}

/** Store this user's Supabase MCP config via slice E's config layer
 * (the same writer the POST /api/mcp/config route uses, so the doc
 * shape is identical whichever path saves it). Credential values are
 * encrypted before they touch Firestore; the plaintext is never
 * stored. Throws when the cloud store is unavailable — the route turns
 * that into a 500, never a silent "saved" that did not persist. */
export async function writeSupabaseMcpConfig(
  uid: string | null | undefined,
  input: { enabled: boolean; accessToken?: string; projectRef?: string },
): Promise<void> {
  const clean = cleanUid(uid);
  if (!clean) throw new Error('A signed-in Google account is required to save Supabase MCP config.');
  const token = (input.accessToken || '').trim();
  const projectRef = (input.projectRef || '').trim();
  if (token && !/^sbp_[A-Za-z0-9]+$/.test(token)) {
    throw new Error('The Supabase access token must start with "sbp_".');
  }
  // Same shape as the POST /api/mcp/config route validation.
  if (projectRef && !/^[a-z0-9][a-z0-9-]{0,63}$/.test(projectRef)) {
    throw new Error('The Supabase project ref must be lowercase letters, numbers and dashes.');
  }
  await writeMcpConfigDoc(clean, 'supabase', {
    enabled: input.enabled,
    ...(token || projectRef
      ? {
          credentials: {
            ...(token ? { accessToken: token } : {}),
            ...(projectRef ? { projectRef } : {}),
          },
        }
      : {}),
  });
}

/** Env defaults (Render env, owner-only use). No per-user doc needed.
 * H3: read-only by default — SUPABASE_MCP_ALLOW_WRITES=1 is the only
 * env path to a writable spawn. */
export function readSupabaseEnvConfig(): SupabaseMcpConfig {
  const token = (process.env.SUPABASE_ACCESS_TOKEN || '').trim();
  const projectRef = (process.env.SUPABASE_PROJECT_REF || '').trim();
  const readOnly = (process.env.SUPABASE_MCP_ALLOW_WRITES || '').trim().toLowerCase() !== '1';
  if (!token) return { enabled: false, readOnly, source: 'none' };
  if (!/^sbp_[A-Za-z0-9]+$/.test(token) || (projectRef && !/^[a-z0-9][a-z0-9-]{0,63}$/.test(projectRef))) {
    console.warn('[mcp] SUPABASE_ACCESS_TOKEN/SUPABASE_PROJECT_REF env shape invalid — Supabase MCP disabled (fix env)');
    return { enabled: false, readOnly: true, configError: true, source: 'none' };
  }
  return {
    enabled: true,
    accessToken: token,
    ...(projectRef ? { projectRef } : {}),
    readOnly,
    source: 'env',
  };
}

/** Resolve the effective config for one owner's turn: the per-user doc
 * governs when present (its `enabled: false` beats env defaults);
 * otherwise the env defaults apply. Returns null when the user has no
 * usable config at all — the server stays disabled. Never throws.
 * H5: a null uid returns null — env credentials are never served
 * without a verified identity. */
export async function resolveSupabaseConfigForTurn(
  uid: string | null | undefined,
): Promise<SupabaseMcpConfig | null> {
  if (!cleanUid(uid)) return null;
  const userConfig = await readSupabaseMcpConfig(uid);
  if (userConfig) {
    if (!userConfig.enabled) return { ...userConfig, source: 'user-config' };
    // R2-P2-S21-L2: stored-but-undecryptable fails closed — no env
    // token substitution, no unscoped spawn from a dropped ref.
    if (userConfig.credentialsUndecryptable) return { enabled: true, readOnly: userConfig.readOnly, credentialsUndecryptable: true, source: 'none' };
    if (userConfig.accessToken) return userConfig;
    // Doc exists, enabled, but no credentials: fall through to env
    // for the TOKEN only. F5: the doc's writeEnabled governs
    // writability — an explicit read-only doc must not be overridden
    // by SUPABASE_MCP_ALLOW_WRITES=1 in env, and a doc that opted
    // into writes is not silently downgraded by env either. Env
    // supplies credentials (and the project ref); the doc decides
    // whether the spawn may write.
    const env = readSupabaseEnvConfig();
    if (!env.accessToken) return { enabled: true, readOnly: userConfig.readOnly, source: 'none' };
    // M3 (audit slice 21): the doc's projectRef still governs — env
    // supplies the token only. Dropping it here would spawn without
    // --project-ref, against the wrong/default project scope (the
    // same fall-through preserves Sentry's host and Search Console's
    // siteUrl/siteUrls).
    return { ...env, ...(userConfig.projectRef ? { projectRef: userConfig.projectRef } : {}), readOnly: userConfig.readOnly };
  }
  const env = readSupabaseEnvConfig();
  return env.accessToken ? env : null;
}

/** True when this turn may run Supabase write tools: the resolved
 * config is not read-only. Default false — writes need the explicit
 * opt-in (per-user doc writeEnabled or SUPABASE_MCP_ALLOW_WRITES=1).
 * Never throws; any failure reads as "writes off". */
export async function isSupabaseWriteEnabledForTurn(uid: string | null | undefined): Promise<boolean> {
  try {
    const cfg = await resolveSupabaseConfigForTurn(uid);
    return cfg !== null && cfg.enabled && cfg.readOnly === false;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// State + spawn — the optional behaviour
// ---------------------------------------------------------------------------

export type SupabaseMcpStatus = 'ready' | 'disabled' | 'not-configured';

export interface SupabaseMcpState {
  status: SupabaseMcpStatus;
  /** Human-readable, value-free reason (safe to show in UI/logs). */
  reason: string;
}

/** Honest state for the UI / boot log. Never throws; no credentials in
 * the reason. */
export function supabaseMcpState(config: SupabaseMcpConfig | null): SupabaseMcpState {
  if (!config) {
    return {
      status: 'not-configured',
      reason:
        'Supabase MCP is not configured: no per-user Supabase credentials and no SUPABASE_ACCESS_TOKEN env var. Add a Supabase personal access token (Keys tab) or set SUPABASE_ACCESS_TOKEN on Render.',
    };
  }
  if (config.configError) {
    return { status: 'not-configured', reason: 'Stored Supabase MCP config is malformed — re-save it in Keys → MCP Servers. The server stays off (no env fall-through) until then.' };
  }
  if (!config.enabled) {
    return { status: 'disabled', reason: 'Supabase MCP is disabled for this user.' };
  }
  if (!config.accessToken) {
    return {
      status: 'not-configured',
      reason:
        'Supabase MCP is enabled but has no access token. Add a Supabase personal access token (Keys tab) or set SUPABASE_ACCESS_TOKEN on Render.',
    };
  }
  if (!supabaseEntryPointExists()) {
    return {
      status: 'not-configured',
      reason: 'Supabase MCP server package is not installed (node_modules/@supabase/mcp-server-supabase missing).',
    };
  }
  return { status: 'ready', reason: 'Supabase MCP is configured.' };
}

/** Spawn argv: node <entry> [--project-ref <ref>] [--read-only].
 * Never npx, never a runtime download, and never the token on argv.
 * H3: --read-only is appended unless the resolved config explicitly
 * says writes are on (readOnly === false). Absent readOnly also
 * means read-only — a config built without the field can never
 * spawn a writable server by accident. */
export function buildSupabaseSpawnArgs(config: SupabaseMcpConfig): string[] {
  const entry = resolveSupabaseEntryPoint();
  if (!entry) return [];
  const args = [entry];
  if (config.projectRef) args.push('--project-ref', config.projectRef);
  if (config.readOnly !== false) args.push('--read-only');
  return args;
}

/** Spawn env: the token travels in the child env only — never on argv
 * (visible in `ps`), never in a log line. */
export function buildSupabaseSpawnEnv(config: SupabaseMcpConfig): Record<string, string> {
  if (!config.accessToken) return {};
  return { SUPABASE_ACCESS_TOKEN: config.accessToken };
}

export interface SupabaseSpawnSpec {
  command: 'node';
  args: string[];
  env: Record<string, string>;
}

/** Full spawn spec, or null when the server must not be spawned (not
 * configured / disabled / no entry point). A null here is normal — the
 * server is optional and boot/turns proceed without it. */
export function buildSupabaseSpawn(config: SupabaseMcpConfig | null): SupabaseSpawnSpec | null {
  if (!config || !config.enabled || !config.accessToken) return null;
  const args = buildSupabaseSpawnArgs(config);
  if (args.length === 0) return null;
  return { command: 'node', args, env: buildSupabaseSpawnEnv(config) };
}

// ---------------------------------------------------------------------------
// Owner gating — REMOVED (audit slice 21, L6). This module used to carry
// a per-server owner gate (isSupabaseMcpAllowedForTurn /
// supabaseToolNamesForTurn) that duplicated the production path in
// server/mcp/tools.ts (getMcpTools / executeMcpTool + isMcpOwnerTurn)
// but was never called in production, so the two could drift silently.
// Turn scoping lives in tools.ts only now.
// ---------------------------------------------------------------------------

/** Prefix one raw server tool name (e.g. execute_sql) for registration. */
export function prefixSupabaseToolName(rawName: string): string {
  return `${MCP_SUPABASE_TOOL_PREFIX}${rawName}`;
}

// ---------------------------------------------------------------------------
// Secret scrubbing — no credential value in any log/error output
// ---------------------------------------------------------------------------

/** Remove every known secret value from text before logging it. Also
 * scrubs `SUPABASE_ACCESS_TOKEN=<value>` assignments and any sbp_*
 * token-shaped string, so a value that arrived through an unexpected
 * path still never lands in a log. */
export function scrubSupabaseSecrets(text: string, secrets: readonly (string | undefined | null)[]): string {
  let out = text || '';
  for (const secret of secrets) {
    const s = (secret || '').trim();
    if (s.length >= 8) out = out.split(s).join('[redacted]');
  }
  out = out.replace(/SUPABASE_ACCESS_TOKEN=\S+/g, 'SUPABASE_ACCESS_TOKEN=[redacted]');
  out = out.replace(/sbp_[A-Za-z0-9]{16,}/g, '[redacted]');
  return out;
}
