// Sentry MCP server definition (slice — MCP five-servers, 2026-12-07).
//
// The Sentry MCP server (@sentry/mcp-server 4.6.0) gives the agent
// read-only error-tracking tools — find/get/search issues, events,
// traces, logs, replays, releases, monitors, dashboards — over stdio.
// It is READ-ONLY by construction (see the skill choice below) except
// for two mutating tools the inspect skill also lists
// (onboarding_status_update, submit_feedback_to_sentry_team), which
// are refused at call time in tools.ts (SENTRY_MCP_WRITE_TOOLS); it
// is still owner-only, because the token belongs to the owner's
// Sentry account and the site is public.
//
// VERIFIED LIVE 2026-12-07 (do not re-derive from memory — re-list if
// the pinned version changes):
//   package    : @sentry/mcp-server@4.6.0 (npm latest at verification;
//                single-file CJS bundle, zero runtime dependencies)
//   entry point: node_modules/@sentry/mcp-server/dist/sentry-mcp.cjs
//                (package bin `sentry-mcp`; no "exports" map, no main)
//   run as     : node <entry> --skills inspect
//                (NEVER npx — no runtime download; the bare binary
//                defaults to the `mcp` subcommand, so no subcommand
//                arg is needed)
//   engines    : node >=22.15 (package.json). Render pins NODE_VERSION
//                "22" (render.yaml) — the coordinator must confirm the
//                deployed Node is >=22.15 (Render installs the latest
//                22.x for a major pin; if it ever lands below 22.15 the
//                spawn fails cleanly — see failure isolation — and the
//                pin must be raised, e.g. NODE_VERSION "22.15.0").
//   token via  : env SENTRY_AUTH_TOKEN ONLY. --access-token /
//                SENTRY_ACCESS_TOKEN are deprecated (still work, print
//                a stderr warning) and are NOT used here: argv is
//                visible in `ps` and in spawn-error logs, env is not.
//   host       : optional env SENTRY_HOST (bare hostname, self-hosted
//                only; sentry.io needs nothing). SENTRY_URL is the
//                plain-http variant — not used; the site only talks
//                to sentry.io or an https self-hosted instance.
//   free tier  : Sentry Developer plan is $0 forever — 1 user, 5,000
//                errors/month, 30-day retention, MCP access included.
//                No paid plan is needed to run this server.
//
// SKILL CHOICE — the audit flag, settled by live tools/list:
//   The upstream server is skill-grouped (inspect / triage / seer /
//   project-management, plus docs/snapshots). Its DEFAULT (no --skills
//   flag) is ALL skills — 79 tools live-listed with a dummy token and
//   no LLM key — including the WRITE-CAPABLE triage tools
//   (update_issue, add_issue_note, link_issue, unlink_issue) and the
//   project-management tools (create/update/delete project, team,
//   alert rule, monitor, metric monitor, uptime monitor, DSN;
//   add/remove team from project). The brief's "inspect+seer default;
//   triage/project-management opt-in" does NOT hold for 4.6.0.
//   This server therefore spawns with --skills inspect ONLY: 54 tools
//   live-listed, 52 of them read-only — the other two,
//   onboarding_status_update and submit_feedback_to_sentry_team, are
//   mutating, so they are refused at call time (SENTRY_MCP_WRITE_TOOLS
//   + tools.ts) instead of being callable as ordinary read tools.
//   The 54-tool set contains zero of the 25 tools the default set
//   adds — see SENTRY_MCP_WRITE_TOOLS_EXCLUDED_BY_SKILL. `find_dsns` is also
//   excluded (project-management skill; DSNs are ingest keys).
//   AI search tools (search_errors, search_traces, search_logs,
//   search_issues, analyze_issue_with_seer) need a SEPARATE LLM
//   provider key (OPENAI_API_KEY, ANTHROPIC_API_KEY or
//   OPENROUTER_API_KEY) or they are not offered / fall back to direct
//   query syntax — the server prints a stderr warning when none is
//   set. This server does NOT set one: no LLM key is wired, so
//   analyze_issue_with_seer (seer skill) is absent and the search_*
//   tools work with direct Sentry query syntax only. Wiring an LLM
//   key is a separate decision for the owner, never done silently.
//   The drift test in test-mcp-sentry.ts re-lists the live server on
//   every run and fails if the pinned package adds, renames or drops
//   a tool in the inspect set, or if a write tool outside
//   SENTRY_MCP_WRITE_TOOLS ever appears in it, so this list cannot
//   silently rot.
//
// Config sources (in precedence order, owner-only):
//   1. Per-user Firestore doc nexus_users/{uid}/mcp/sentry — owned
//      by the config layer (server/mcp/configRoutes.ts): this module
//      DELEGATES all reads/writes to it (readMcpConfigDoc /
//      writeMcpConfigDoc / readMcpCredentialsForSpawn) so the doc
//      shape lives in exactly one place. { ownerUid, serverId:
//      'sentry', schemaVersion: 1, enabled,
//        credentials?: { accessToken: <encrypted string>,
//                        host: <encrypted string> } }
//      Credential values are opaque serialized ciphertext
//      (encryptSecretString — AES-256-GCM with the key-pool key, never
//      plaintext, never logged). The host is stored ENCRYPTED like
//      the token, not plaintext — the landed write path encrypts
//      every credential field, and the UI (POST /api/mcp/config) is
//      that path, so a plaintext host written here would be
//      unreadable there. The token is decrypted only inside the spawn
//      path (readMcpCredentialsForSpawn).
//   2. Server env defaults SENTRY_AUTH_TOKEN / SENTRY_HOST
//      (Render env, owner-only use).
// With neither, the server is DISABLED with state 'not-configured'.
//
// Owner gating: mcp_sentry_* tools are registered ONLY when the
// turn's user is an owner/admin — centralized isAdmin(email) in
// server/agent/googleSignIn.ts, or isOwnerRequest(req) in server/auth.ts
// (pairing owner). A signed-out visitor or a non-owner gets zero tools
// and never another user's Sentry credentials.
//
// This module owns the Sentry def + its auth wiring. Turn scoping
// lives in server/mcp/tools.ts. The def is slice A's canonical McpServerDef
// (server/mcp/types.ts); the registry adapts it and wires the
// per-user credential hook (resolveCredentials) to the functions
// below. The client (server/mcp/client.ts) spawns it per user;
// a non-owner turn never reaches the spawn path at all.
import fs from 'node:fs';
import path from 'node:path';
import {
  readMcpConfigDocStrict,
  readMcpCredentialsForSpawnChecked,
  writeMcpConfigDoc,
} from '../configRoutes.ts';
import { resolveServerEntry } from '../resolveEntry.ts';
import { McpConfigTransientError, isMcpConfigTransientError, type McpRequiresAuth, type McpServerDef, type McpServerId } from '../types.ts';

// ---------------------------------------------------------------------------
// Def (contract with slice A)
// ---------------------------------------------------------------------------

/** The Sentry server id. It must match the Firestore doc id
 * nexus_users/{uid}/mcp/sentry. */
export const SENTRY_MCP_ID: McpServerId = 'sentry';

/** Prefix the registry applies to this server's tools, so a turn's tool
 * list shows them as mcp_sentry_find_issues, mcp_sentry_get_issue_details,
 * ... — the prefix the owner gate filters on. */
export const MCP_SENTRY_TOOL_PREFIX = 'mcp_sentry_';

/** Pinned upstream version (npm latest at verification, 2026-12-07).
 * Pinned exact in package.json — never `latest`, never a floating
 * range: the tool list below is verified against 4.6.0 and the drift
 * test pins it. */
export const SENTRY_MCP_PACKAGE_VERSION = '4.6.0';

/** The def, in slice A's canonical shape (server/mcp/types.ts
 * McpServerDef). The registry (server/mcp/registry.ts) adapts this
 * def and wires the per-user credential hook: resolveCredentials calls
 * resolveSentryConfigForTurn + buildSentrySpawnEnv/Args below, so the
 * --skills inspect flag is appended at spawn time from the resolved
 * config and the token travels in env only, never on argv. `args` is
 * empty on purpose: the client resolves the entry point itself via
 * resolveServerEntry (never npx) and appends the hook's extra args. */
export const SENTRY_MCP_DEF: McpServerDef = {
  id: SENTRY_MCP_ID,
  name: 'Sentry',
  description:
    'Sentry MCP server: read-only error tracking — find and inspect issues, events, traces, logs, replays, releases and monitors for the owner\'s Sentry projects. The inspect skill\'s two mutating tools (onboarding_status_update, submit_feedback_to_sentry_team) are refused at call time; owner-only.',
  transport: 'stdio',
  command: 'node',
  packageName: '@sentry/mcp-server',
  entry: 'dist/sentry-mcp.cjs',
  env: [
    { name: 'SENTRY_AUTH_TOKEN', credentialField: 'accessToken', required: true },
    { name: 'SENTRY_HOST', credentialField: 'host', required: false },
  ],
  readOnly: true,
  requiresAuth: 'sentry',
  defaultEnabled: false,
  ownerOnly: true,
};

/** Resolve the stdio entry point from the installed package. Absolute
 * path, verified to exist. Null when the package is absent (e.g. a
 * checkout where the integration dep install has not run yet) — the
 * caller treats that as "not configured", never as a boot failure. */
export function resolveSentryEntryPoint(): string | null {
  try {
    const viaRequire = resolveServerEntry(SENTRY_MCP_DEF);
    if (viaRequire) return viaRequire;
  } catch {
    // Fall through to the cwd-based check.
  }
  const entry = path.resolve(
    process.cwd(),
    'node_modules/@sentry/mcp-server/dist/sentry-mcp.cjs',
  );
  try {
    if (fs.existsSync(entry) && fs.statSync(entry).isFile()) return entry;
  } catch {
    return null;
  }
  return null;
}

export function sentryEntryPointExists(): boolean {
  return resolveSentryEntryPoint() !== null;
}

// ---------------------------------------------------------------------------
// Tool lists — verified live against @sentry/mcp-server 4.6.0
// ---------------------------------------------------------------------------

/** The 54 tools the server lists with `--skills inspect` (no LLM key).
 * Live tools/list, 2026-12-07, dummy token, sentry.io default host.
 * 52 of them are read-only; the other two — 'onboarding_status_update'
 * and 'submit_feedback_to_sentry_team' — MUTATE (an update and a
 * submit), so they are also in SENTRY_MCP_WRITE_TOOLS and refused at
 * call time in tools.ts. The drift test re-lists the live server and
 * fails if this set changes, so an upstream tool rename/add/drop is
 * caught instead of silently changing what the agent can do. */
export const SENTRY_MCP_INSPECT_TOOLS: readonly string[] = Object.freeze([
  'find_alert_rules',
  'find_dashboards',
  'find_dropped_events',
  'find_metric_monitors',
  'find_monitors',
  'find_organizations',
  'find_project_members',
  'find_projects',
  'find_related_issues',
  'find_releases',
  'find_teams',
  'find_uptime_monitors',
  'get_agent_conversation_details',
  'get_alert_options',
  'get_alert_rule',
  'get_dashboard_details',
  'get_doc',
  'get_event_attachment',
  'get_event_stacktrace',
  'get_issue_activity',
  'get_issue_breadcrumbs',
  'get_issue_details',
  'get_issue_tag_values',
  'get_issue_user_reports',
  'get_latest_base_snapshot',
  'get_metric_monitor_details',
  'get_monitor_details',
  'get_profile',
  'get_profile_details',
  'get_release_details',
  'get_replay_details',
  'get_sentry_mcp_info',
  'get_sentry_resource',
  'get_snapshot',
  'get_snapshot_image',
  'get_span_details',
  'get_trace_details',
  'get_uptime_monitor_details',
  'onboarding_status_update',
  'render_issue_chart',
  'render_sentry_chart',
  'search_agent_conversations',
  'search_attributes',
  'search_docs',
  'search_errors',
  'search_issue_events',
  'search_issues',
  'search_logs',
  'search_metrics',
  'search_profiles',
  'search_replays',
  'search_traces',
  'submit_feedback_to_sentry_team',
  'whoami',
]);

/** The 25 tools the server's DEFAULT skill set (no --skills flag)
 * adds on top of the inspect set — live tools/list, same run. 24 of
 * them are write-capable (triage + project-management skills); the
 * 25th, find_dsns, only reads but exposes ingest DSNs, so it stays
 * excluded too. analyze_issue_with_seer needs an LLM provider key
 * on top of the seer skill. This list is the refusal set: if anyone
 * ever enables triage/project-management, every tool here must be
 * gated at call time (tools.ts) like the Supabase write list — until
 * then the --skills inspect spawn flag is the enforcement and this
 * list exists so the drift test can prove no write tool ever leaks
 * into the inspect listing. */
export const SENTRY_MCP_WRITE_TOOLS_EXCLUDED_BY_SKILL: readonly string[] = Object.freeze([
  'add_issue_note',
  'add_team_to_project',
  'analyze_issue_with_seer',
  'approve_snapshot',
  'create_alert_rule',
  'create_dsn',
  'create_metric_monitor',
  'create_monitor',
  'create_project',
  'create_team',
  'create_uptime_monitor',
  'delete_alert_rule',
  'delete_metric_monitor',
  'delete_monitor_environment',
  'delete_uptime_monitor',
  'find_dsns',
  'link_issue',
  'remove_team_from_project',
  'unlink_issue',
  'update_alert_rule',
  'update_dsn',
  'update_issue',
  'update_metric_monitor',
  'update_project',
  'update_uptime_monitor',
]);

/** Write tools this server's spawn can expose: exactly the two
 * mutating tools the inspect skill lists — 'onboarding_status_update'
 * (updates an onboarding-status flag) and
 * 'submit_feedback_to_sentry_team' (submits a feedback message).
 * They stay in SENTRY_MCP_INSPECT_TOOLS (the live listing really
 * contains them — the drift test pins the 54-tool set), but they are
 * refused at call time in tools.ts: there is no owner write opt-in
 * for Sentry, so they are refused always, like GitHub's
 * create_repository. The other 24 write-capable tools the default
 * skill set adds never reach a call: the --skills inspect spawn flag
 * keeps them unlisted (see SENTRY_MCP_WRITE_TOOLS_EXCLUDED_BY_SKILL)
 * and the drift test proves no write tool ever leaks into the
 * inspect listing. */
export const SENTRY_MCP_WRITE_TOOLS: readonly string[] = Object.freeze([
  'onboarding_status_update',
  'submit_feedback_to_sentry_team',
]);

export function isSentryWriteTool(toolName: string): boolean {
  // R2-P2-S21-M1: the excluded-by-skill write tools count too — if
  // the inspect listing ever includes one (skill drift, flag change)
  // it must be refused, not fail open past a 2-tool denylist.
  return (SENTRY_MCP_WRITE_TOOLS as readonly string[]).includes(toolName)
    || (SENTRY_MCP_WRITE_TOOLS_EXCLUDED_BY_SKILL as readonly string[]).includes(toolName);
}

export function isSentryInspectTool(toolName: string): boolean {
  return (SENTRY_MCP_INSPECT_TOOLS as readonly string[]).includes(toolName);
}

// ---------------------------------------------------------------------------
// Config — resolved (decrypted, in-memory only) vs stored (encrypted)
// ---------------------------------------------------------------------------

/** Resolved config: the decrypted token lives in memory only, for the
 * single spawn that uses it. Never persisted, never logged. */
export interface SentryMcpConfig {
  /** False = explicitly disabled by the owner (beats env defaults). */
  enabled: boolean;
  /** Decrypted Sentry user auth token (sntryu_...). In-memory only. */
  accessToken?: string;
  /** Self-hosted Sentry hostname (bare host, no scheme/path). Omitted
   * for sentry.io. */
  host?: string;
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

/** A Sentry user auth token, as created at sentry.io Settings →
 * Auth Tokens (User Auth Token). Current tokens start with `sntryu_`;
 * older ones are 64 hex chars. Rejects anything with whitespace or
 * a leading dash (flag injection if it ever reached argv — it never
 * does; the token travels in env only, this is belt-and-braces). */
export function isValidSentryAuthToken(value: string): boolean {
  const token = (value || '').trim();
  if (!token || /\s/.test(token) || token.startsWith('-')) return false;
  if (/^sntryu_[A-Za-z0-9_-]{16,}$/.test(token)) return true;
  if (/^[0-9a-f]{64}$/.test(token)) return true;
  return false;
}

/** A self-hosted Sentry hostname: bare host, no scheme, no path, no
 * port, no leading dash. Empty = sentry.io (the default). */
export function isValidSentryHost(value: string): boolean {
  const host = (value || '').trim();
  if (!host) return true;
  if (host.startsWith('-') || host.includes('/') || host.includes(':') || /\s/.test(host)) return false;
  return /^[A-Za-z0-9][A-Za-z0-9.-]*[A-Za-z0-9]$/.test(host) && host.includes('.');
}

function cleanUid(uid: string | null | undefined): string | null {
  const s = (uid || '').trim();
  return s ? s : null;
}

/** Read this user's stored Sentry MCP config (decrypted, in-memory
 * only) via the config layer. Returns null when there is no doc, the
 * doc belongs to someone else (ownerUid mismatch reads as not-found,
 * never returned — enforced in configRoutes.ts), the cloud store is
 * unavailable, or no credential can be decrypted. A stored token
 * that cannot be decrypted is treated as "no usable credentials"
 * rather than crashing the turn — the owner must re-add it via the
 * Keys tab / MCP settings. Never throws. */
export async function readSentryMcpConfig(
  uid: string | null | undefined,
): Promise<SentryMcpConfig | null> {
  const clean = cleanUid(uid);
  if (!clean) return null;
  // R2-P3-S21-L3: strict read — a malformed/unreadable doc is a
  // fail-closed sentinel (disabled, no env fall-through), never
  // "absent" (which resolved env credentials + env write flags).
  let doc;
  try {
    doc = await readMcpConfigDocStrict(clean, SENTRY_MCP_ID);
  } catch (err) {
    if (isMcpConfigTransientError(err)) throw err; // B06-M1
    return { enabled: false, configError: true, source: 'none' };
  }
  if (!doc) return null;
  const checked = await readMcpCredentialsForSpawnChecked(clean, SENTRY_MCP_ID)
    .catch(() => ({ credentials: null, undecryptableFields: [] as string[], configError: true, transientError: false }));
  if (checked.transientError) throw new McpConfigTransientError(); // B06-M1
  if (checked.configError) return { enabled: false, configError: true, source: 'none' };
  const creds = checked.credentials;
  const token = creds?.accessToken;
  const host = creds?.host;
  return {
    enabled: doc.enabled,
    ...(token ? { accessToken: token } : {}),
    ...(host ? { host } : {}),
    ...(checked.undecryptableFields.length > 0 ? { credentialsUndecryptable: true } : {}),
    source: 'user-config',
  };
}

/** Store this user's Sentry MCP config via the config layer (the same
 * writer the POST /api/mcp/config route uses, so the doc shape is
 * identical whichever path saves it). Credential values are encrypted
 * before they touch Firestore; the plaintext is never stored. Throws
 * on an invalid token/host — validated here, before the store is
 * touched — and when the cloud store is unavailable. */
export async function writeSentryMcpConfig(
  uid: string | null | undefined,
  input: { enabled: boolean; accessToken?: string; host?: string },
): Promise<void> {
  const clean = cleanUid(uid);
  if (!clean) throw new Error('A signed-in Google account is required to save Sentry MCP config.');
  const token = (input.accessToken || '').trim();
  const host = (input.host || '').trim();
  if (token && !isValidSentryAuthToken(token)) {
    throw new Error(
      'The Sentry token must be a User Auth Token (starts with "sntryu_") from Sentry Settings → Auth Tokens.',
    );
  }
  if (!isValidSentryHost(host)) {
    throw new Error('The Sentry host must be a bare hostname, e.g. "sentry.example.com" — no scheme, path or port.');
  }
  await writeMcpConfigDoc(clean, SENTRY_MCP_ID, {
    enabled: input.enabled,
    ...(token || host
      ? {
          credentials: {
            ...(token ? { accessToken: token } : {}),
            ...(host ? { host } : {}),
          },
        }
      : {}),
  });
}

/** Env defaults (Render env, owner-only use). */
export function readSentryEnvConfig(): SentryMcpConfig {
  const token = (process.env.SENTRY_AUTH_TOKEN || '').trim();
  const host = (process.env.SENTRY_HOST || '').trim();
  if (!token) return { enabled: false, source: 'none' };
  // A06-L4: env shapes validated like stored ones, fail closed.
  if (!isValidSentryAuthToken(token) || !isValidSentryHost(host)) {
    console.warn('[mcp] SENTRY_AUTH_TOKEN/SENTRY_HOST env shape invalid — Sentry MCP disabled (fix env)');
    return { enabled: false, configError: true, source: 'none' };
  }
  return {
    enabled: true,
    accessToken: token,
    ...(host ? { host } : {}),
    source: 'env',
  };
}

/** Resolve the effective config for one owner's turn: the per-user doc
 * governs when present (its `enabled: false` beats env defaults);
 * otherwise the env defaults apply. Returns null when the user has no
 * usable config at all — the server stays disabled. Never throws.
 * A null uid returns null — env credentials are never served without
 * a verified identity. */
export async function resolveSentryConfigForTurn(
  uid: string | null | undefined,
): Promise<SentryMcpConfig | null> {
  if (!cleanUid(uid)) return null;
  const userConfig = await readSentryMcpConfig(uid);
  if (userConfig) {
    if (!userConfig.enabled) return { ...userConfig, source: 'user-config' };
    if (userConfig.credentialsUndecryptable) return { enabled: true, credentialsUndecryptable: true, source: 'none' };
    if (userConfig.accessToken) return userConfig;
    // Doc exists, enabled, but no credentials: fall through to env
    // for the TOKEN only. The doc's host (if any) still governs —
    // env must not silently re-point a self-hosted token at
    // sentry.io, nor a sentry.io token at a self-hosted host.
    const env = readSentryEnvConfig();
    if (!env.accessToken) return { enabled: true, source: 'none' };
    return { ...env, ...(userConfig.host ? { host: userConfig.host } : {}) };
  }
  const env = readSentryEnvConfig();
  return env.accessToken ? env : null;
}

// ---------------------------------------------------------------------------
// State + spawn — the optional behaviour
// ---------------------------------------------------------------------------

export type SentryMcpStatus = 'ready' | 'disabled' | 'not-configured';

export interface SentryMcpState {
  status: SentryMcpStatus;
  /** Human-readable, value-free reason (safe to show in UI/logs). */
  reason: string;
}

/** Honest state for the UI / boot log. Never throws; no credentials in
 * the reason. */
export function sentryMcpState(config: SentryMcpConfig | null): SentryMcpState {
  if (!config) {
    return {
      status: 'not-configured',
      reason:
        'Sentry MCP is not configured: no per-user Sentry credentials and no SENTRY_AUTH_TOKEN env var. Add a Sentry User Auth Token (Keys tab → MCP Servers → Sentry) or set SENTRY_AUTH_TOKEN on Render.',
    };
  }
  if (config.configError) {
    return { status: 'not-configured', reason: 'Stored Sentry MCP config is malformed — re-save it in Keys → MCP Servers. The server stays off (no env fall-through) until then.' };
  }
  if (!config.enabled) {
    return { status: 'disabled', reason: 'Sentry MCP is disabled for this user.' };
  }
  if (!config.accessToken) {
    return {
      status: 'not-configured',
      reason:
        'Sentry MCP is enabled but has no auth token. Add a Sentry User Auth Token (Keys tab → MCP Servers → Sentry) or set SENTRY_AUTH_TOKEN on Render.',
    };
  }
  if (!sentryEntryPointExists()) {
    return {
      status: 'not-configured',
      reason: 'Sentry MCP server package is not installed (node_modules/@sentry/mcp-server missing).',
    };
  }
  return { status: 'ready', reason: 'Sentry MCP is configured (read-only, inspect skill).' };
}

/** Spawn argv: node <entry> --skills inspect.
 * Never npx, never a runtime download, and never the token on argv.
 * --skills inspect is the read-only enforcement: without it the
 * server would list its write-capable triage/project-management
 * tools too (see SENTRY_MCP_WRITE_TOOLS_EXCLUDED_BY_SKILL). */
export function buildSentrySpawnArgs(config: SentryMcpConfig): string[] {
  const entry = resolveSentryEntryPoint();
  if (!entry) return [];
  void config;
  return [entry, '--skills', 'inspect'];
}

/** Spawn env: the token travels in the child env only — never on argv
 * (visible in `ps`), never in a log line. The host, when set, scopes
 * the token to a self-hosted instance (SENTRY_HOST, bare hostname). */
export function buildSentrySpawnEnv(config: SentryMcpConfig): Record<string, string> {
  const env: Record<string, string> = {};
  if (config.accessToken) env.SENTRY_AUTH_TOKEN = config.accessToken;
  if (config.host) env.SENTRY_HOST = config.host;
  return env;
}

export interface SentrySpawnSpec {
  command: 'node';
  args: string[];
  env: Record<string, string>;
}

/** Full spawn spec, or null when the server must not be spawned (not
 * configured / disabled / no entry point). A null here is normal — the
 * server is optional and boot/turns proceed without it. */
export function buildSentrySpawn(config: SentryMcpConfig | null): SentrySpawnSpec | null {
  if (!config || !config.enabled || !config.accessToken) return null;
  const args = buildSentrySpawnArgs(config);
  if (args.length === 0) return null;
  return { command: 'node', args, env: buildSentrySpawnEnv(config) };
}

// ---------------------------------------------------------------------------
// Owner gating — REMOVED (audit slice 21, L6). This module used to carry
// a per-server owner gate (isSentryMcpAllowedForTurn /
// sentryToolNamesForTurn) that duplicated the production path in
// server/mcp/tools.ts (getMcpTools / executeMcpTool + isMcpOwnerTurn)
// but was never called in production, so the two could drift silently.
// Turn scoping lives in tools.ts only now.
// ---------------------------------------------------------------------------

/** Prefix one raw server tool name (e.g. find_issues) for registration. */
export function prefixSentryToolName(rawName: string): string {
  return `${MCP_SENTRY_TOOL_PREFIX}${rawName}`;
}

// ---------------------------------------------------------------------------
// Secret scrubbing — no credential value in any log/error output
// ---------------------------------------------------------------------------

/** Remove every known secret value from text before logging it. Also
 * scrubs `SENTRY_AUTH_TOKEN=<value>` and any `sntryu_...`-shaped
 * token string, so a value that arrived through an unexpected path
 * still never lands in a log. */
export function scrubSentrySecrets(text: string, secrets: readonly (string | undefined | null)[]): string {
  let out = text || '';
  for (const secret of secrets) {
    const s = (secret || '').trim();
    if (s.length >= 8) out = out.split(s).join('[redacted]');
  }
  out = out.replace(/SENTRY_AUTH_TOKEN=\S+/g, 'SENTRY_AUTH_TOKEN=[redacted]');
  out = out.replace(/sntryu_[A-Za-z0-9_-]+/g, '[redacted]');
  return out;
}
