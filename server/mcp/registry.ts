// MCP server registry — the allow-list. Only the nine servers below
// may ever be started (eight stdio + the keyless read-only http
// gemini-docs); there is no path from a client request, a model
// argument, or a config value to a spawned command.
//
// Def ownership: each server def module in server/mcp/servers/<id>.ts
// owns its def in the canonical McpServerDef shape (server/mcp/types.ts,
// slice A). This registry does NOT rebuild defs by hand — it takes
// each module's def as-is and only wires the per-server
// resolveCredentials hook (github OAuth token, Supabase config), which
// the def modules cannot know about without importing the client.
// context7 and sequential-thinking are the real slice-D defs (not
// stubs — the slice-A stub text this header used to carry is gone).
//
// TEST-ONLY SURFACE (R2-P2-S21-L7): each server module also exports
// state/spawn-spec/write/read helpers, scrub*Secrets functions and
// (context7/sequential-thinking) standalone listers that production
// never calls — they exist for the drift/unit tests. The LIVE paths
// are tools.ts (registration + call gates), client.ts (spawn/list/
// call) and configRoutes.ts (config store + routes); when behaviour
// matters, trust those, not the per-server helpers.
import type { McpServerDef, McpServerId } from './types.ts';
import {
  GITHUB_MCP_DEF,
  resolveGitHubMcpToken,
  buildGitHubMcpEnv,
} from './servers/github.ts';
import {
  SUPABASE_MCP_DEF,
  resolveSupabaseConfigForTurn,
  buildSupabaseSpawnEnv,
  buildSupabaseSpawnArgs,
} from './servers/supabase.ts';
import {
  STRIPE_MCP_DEF,
} from './servers/stripe.ts';
import {
  SENTRY_MCP_DEF,
  resolveSentryConfigForTurn,
  buildSentrySpawnEnv,
  buildSentrySpawnArgs,
} from './servers/sentry.ts';
import {
  SEARCH_CONSOLE_MCP_DEF,
  resolveSearchConsoleConfigForTurn,
  buildSearchConsoleSpawnEnv,
  hasSearchConsoleTrio,
} from './servers/search-console.ts';
import {
  RAILWAY_MCP_DEF,
  resolveRailwayConfigForTurn,
  buildRailwaySpawnEnv,
  railwayEntryPointExists,
} from './servers/railway.ts';
import { context7Def } from './servers/context7.ts';
import { sequentialThinkingDef } from './servers/sequential-thinking.ts';
import { geminiDocsDef } from './servers/gemini-docs.ts';

/** Every MCP server id the agent knows. Order is the registration
 * order for tool listing. */
export const KNOWN_SERVER_IDS: readonly McpServerId[] = [
  'github',
  'supabase',
  'context7',
  'sequential-thinking',
  'stripe',
  'sentry',
  'search-console',
  'railway',
  'gemini-docs',
];

/** GitHub: the canonical def from slice B, plus the per-user token
 * hook. The token comes from the user's own stored GitHub OAuth/PAT
 * token (same encrypted token the push path uses) — never from the
 * MCP config doc, never a static env PAT. No token for this pairing
 * = server stays down. */
export const githubDef: McpServerDef = {
  ...GITHUB_MCP_DEF,
  resolveCredentials: async ({ pairingId }) => {
    const resolved = await resolveGitHubMcpToken(pairingId ?? null); // never throws (null = not connected)
    if (!resolved) return null;
    return { env: buildGitHubMcpEnv(resolved.token), args: [] };
  },
};

/** Supabase: the canonical def from slice C, plus the per-user config
 * hook. The token (+ optional project ref) comes from the user's own
 * Supabase config (per-user doc, else env default); the
 * --project-ref / --read-only flags are appended at spawn time from
 * the resolved config, and the token travels in env only, never argv. */
export const supabaseDef: McpServerDef = {
  ...SUPABASE_MCP_DEF,
  resolveCredentials: async ({ uid }) => {
    const cfg = await resolveSupabaseConfigForTurn(uid);
    if (!cfg || !cfg.enabled || !cfg.accessToken) return null;
    // buildSupabaseSpawnArgs returns [entry, ...flags] — the client
    // supplies the entry itself, so only the flags are kept.
    const fullArgs = buildSupabaseSpawnArgs(cfg);
    // L3 (audit slice 21): a [] here means the entry point is gone
    // (re-resolved after the client already resolved it in
    // startInner). Treating [] as "no flags" would spawn with no
    // --read-only — the only enforcement for this server — so a
    // missing entry refuses the spawn instead of degrading to an
    // unflagged one. (A bare [entry] is fine: no flags are needed
    // when writes are explicitly on.)
    if (fullArgs.length === 0) return null;
    return { env: buildSupabaseSpawnEnv(cfg), args: fullArgs.slice(1) };
  },
};

/** Stripe: the canonical def as-is — credentials resolve through
 * the generic env-spec path (STRIPE_SECRET_KEY from the per-user
 * doc / env, field 'apiKey'), so no hook is needed. The def's
 * read-only default is enforced at call time in tools.ts (the
 * proxy has no --read-only flag), never by the spawn. */
export const stripeDef: McpServerDef = {
  ...STRIPE_MCP_DEF,
};

/** Sentry: the canonical def, plus the per-user config hook. The
 * hook appends the '--skills inspect' spawn flag (the enforcement
 * for read-only: the default 79-tool listing includes write-capable
 * triage/project-management tools, the inspect listing is 54
 * read-only tools) and puts the token in env only, never argv. */
export const sentryDef: McpServerDef = {
  ...SENTRY_MCP_DEF,
  resolveCredentials: async ({ uid }) => {
    const cfg = await resolveSentryConfigForTurn(uid);
    if (!cfg || !cfg.enabled || !cfg.accessToken) return null;
    // buildSentrySpawnArgs returns [entry, ...flags] — the client
    // supplies the entry itself, so only the flags are kept.
    const fullArgs = buildSentrySpawnArgs(cfg);
    // L3 (audit slice 21): a [] here means the entry point is gone.
    // Treating [] as "no flags" would spawn with no --skills inspect
    // — the only read-only enforcement for this server, since Sentry
    // has no call-time backstop for the 24 triage/project-management
    // tools the default skill set adds — so a missing entry refuses
    // the spawn instead of degrading to an unflagged one.
    if (fullArgs.length === 0) return null;
    return { env: buildSentrySpawnEnv(cfg), args: fullArgs.slice(1) };
  },
};

/** Search Console: the canonical def, plus the per-user config
 * hook. The OAuth trio (client id/secret/refresh token) comes from
 * the user's own Search Console config (per-user doc, else env);
 * the site's existing Google OAuth cannot supply it (its scopes
 * are fixed at consent time and never included webmasters.readonly).
 * Read-only by construction — the server exposes no write tools. */
export const searchConsoleDef: McpServerDef = {
  ...SEARCH_CONSOLE_MCP_DEF,
  resolveCredentials: async ({ uid }) => {
    const cfg = await resolveSearchConsoleConfigForTurn(uid);
    if (!cfg || !cfg.enabled) return null;
    // §6 (MCP-5 audit): never spawn without the full trio — an
    // enabled doc with a partial trio (or none) would spawn a server
    // with an empty env that fails auth on every call. Sentry and
    // Railway hooks return null without a token the same way.
    if (!hasSearchConsoleTrio(cfg)) return null;
    return { env: buildSearchConsoleSpawnEnv(cfg), args: [] };
  },
};

/** Railway: the canonical def, plus the per-user config hook. The
 * token comes from the user's own Railway config (per-user doc,
 * else env). The def's args already carry ['mcp', 'local'], so the
 * hook returns no extra args. A missing platform binary (postinstall
 * skipped) reads as not-configured, never a boot failure. */
export const railwayDef: McpServerDef = {
  ...RAILWAY_MCP_DEF,
  resolveCredentials: async ({ uid }) => {
    const cfg = await resolveRailwayConfigForTurn(uid);
    if (!cfg || !cfg.enabled || !cfg.apiToken) return null;
    if (!railwayEntryPointExists()) return null;
    return { env: buildRailwaySpawnEnv(cfg), args: [] };
  },
};

const DEFS: Record<McpServerId, McpServerDef> = {
  github: githubDef,
  supabase: supabaseDef,
  context7: context7Def,
  'sequential-thinking': sequentialThinkingDef,
  stripe: stripeDef,
  sentry: sentryDef,
  'search-console': searchConsoleDef,
  railway: railwayDef,
  'gemini-docs': geminiDocsDef,
};

export function isKnownServerId(value: unknown): value is McpServerId {
  return typeof value === 'string' && (KNOWN_SERVER_IDS as readonly string[]).includes(value);
}

/** The allow-listed def for one server id, or null for an unknown id
 * (never throws — unknown ids are refused, not crashed on). */
export function getServerDef(serverId: string): McpServerDef | null {
  if (!isKnownServerId(serverId)) return null;
  return DEFS[serverId];
}

/** All allow-listed defs, in registration order. */
export function listServerDefs(): McpServerDef[] {
  return KNOWN_SERVER_IDS.map((id) => DEFS[id]);
}
