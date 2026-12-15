// MCP client core — shared types (slice A, feat/mcp-core).
//
// The def type below is the contract every server def module
// (server/mcp/servers/<id>.ts) must satisfy. Sibling slices own the
// per-server def files; this file owns the shape. Keep it simple:
// an allow-listed server — stdio with fixed command/args, or the one
// audited keyless read-only http endpoint (never user-supplied either
// way), credentials by field name only (values live in the per-user
// Firestore config, encrypted — see server/mcp/config.ts).

/** The only MCP servers the agent may ever start. A server id outside
 * this list is refused everywhere — there is no path from a client
 * request to a spawned command. */
export type McpServerId = 'github' | 'supabase' | 'context7' | 'sequential-thinking' | 'stripe' | 'sentry' | 'search-console' | 'railway' | 'gemini-docs';

/** B06-M1: a TRANSIENT credential-resolution failure (Firestore/network
 * blip) as opposed to malformed/disabled/undecryptable config. Hooks
 * rethrow only this so remoteTransport can return 'resolver-error'
 * (bounded-stale declarations / local fallback) instead of reading a
 * blip as "not configured". Malformed docs stay fail-closed (null). */
export class McpConfigTransientError extends Error {
  readonly mcpConfigTransient = true;
  constructor(message = 'MCP config read failed transiently') {
    super(message);
    this.name = 'McpConfigTransientError';
  }
}
export function isMcpConfigTransientError(err: unknown): boolean {
  return err instanceof McpConfigTransientError
    || (typeof err === 'object' && err !== null
      && (err as { mcpConfigTransient?: unknown }).mcpConfigTransient === true);
}

/** Which account a server's tools act as. 'github-oauth' = the user's
 * connected GitHub account (githubAuth.ts); 'supabase' = the user's
 * Supabase access token; 'stripe' = the user's Stripe restricted key;
 * 'sentry' = the user's Sentry auth token; 'google-oauth' = the user's
 * Google OAuth token for Search Console; 'railway' = the user's
 * Railway API token; 'none' = no account needed. */
type McpRequiresAuth = 'github-oauth' | 'supabase' | 'stripe' | 'sentry' | 'google-oauth' | 'railway' | 'none';

/** One environment variable the server process needs, mapped to a
 * credential field in the per-user MCP config. `name` is the literal
 * env var the server reads (e.g. GITHUB_PERSONAL_ACCESS_TOKEN);
 * `credentialField` is the key under `credentials` in the config doc
 * (e.g. 'githubToken'). Values are never logged; a `required` var
 * that cannot be resolved fails the server start honestly. */
interface McpEnvSpec {
  name: string;
  credentialField: string;
  required: boolean;
}

/** Context a per-server credential hook resolves credentials for:
 * the verified turn identity. `uid` is the Firebase uid (never from
 * a client body); `pairingId` selects the browser slot (e.g. whose
 * stored GitHub OAuth token to use). */
interface McpCredentialContext {
  uid: string;
  pairingId: string | null;
}

/** What a credential hook returns for one spawn: extra child env
 * (token values, in memory only — never logged) and extra argv
 * AFTER the entry point (e.g. --project-ref <ref>; never a token,
 * argv is visible in `ps`). Null = this user cannot run the server
 * (not connected / not configured) — the server stays down, honestly. */
export interface McpSpawnCredentials {
  env: Record<string, string>;
  args: string[];
}

/** Allow-listed definition for one MCP server. Two transports:
 * - stdio (eight servers): the command is always `node` and the entry
 *   point is resolved from node_modules at runtime (see
 *   resolveServerEntry) — never `npx`, never a runtime download:
 *   servers are bundled dependencies installed at build time. `args`
 *   are fixed at def time; no user or model input ever reaches them —
 *   with one exception: the Supabase `--project-ref` is config-derived
 *   (from the stored per-user MCP config / server env) and is strictly
 *   validated against /^[a-z0-9][a-z0-9-]{0,63}$/ before it is passed
 *   (see server/mcp/servers/supabase.ts).
 * - http (one server, gemini-docs): a fixed public https Streamable
 *   HTTP endpoint baked into the def module — never user/model/config
 *   supplied. The earlier blanket "no HTTP transport" rule (H4: the
 *   only hosted option then was GitHub's OAuth remote server) is
 *   narrowed, not dropped: an http def is admitted ONLY when it is
 *   read-only, keyless (requiresAuth 'none', no env specs), and
 *   any-signed-in-user — client.ts re-checks all of that at start
 *   time and refuses anything else, so no credential can ever ride
 *   an http transport and no write tool can hide behind one (the
 *   known-tool allowlist in knownTools.ts still gates every call).
 *   Adding another http def needs the same audit this one got.
 *
 * Credential sourcing (stdio): a def EITHER declares `env` specs
 * (resolved generically from the per-user MCP config doc / process
 * env — see server/mcp/config.ts) OR a `resolveCredentials` hook
 * (the def module resolves them itself, e.g. GitHub from the stored
 * OAuth token, Supabase from its own config reader). A hook, when
 * present, wins; its null means "not configured for this user".
 * Http defs carry neither (the worker's per-RPC credential clone is
 * the one exception — it must resolve to empty env/args or the
 * start is refused; see client.ts). */
interface McpServerDefBase {
  id: McpServerId;
  name: string;
  description: string;
  /** Env vars the server needs, resolved from per-user config/env.
   * Always empty/absent on http defs (keyless by construction). */
  env?: McpEnvSpec[];
  /** True when the server only reads (context7, sequential-thinking,
   * gemini-docs). Read-only servers are available to any signed-in
   * user. */
  readOnly: boolean;
  requiresAuth: McpRequiresAuth;
  /** Default when neither per-user config nor MCP_<SERVER>_ENABLED env
   * says otherwise. */
  defaultEnabled: boolean;
  /** True for owner-only servers (github, supabase, stripe, sentry,
   * search-console, railway): owner/admin only, enforced at
   * registration AND at call time. Context7, Sequential Thinking and
   * Gemini Docs are the read-only, any-signed-in-user servers. */
  ownerOnly: boolean;
  /** Per-call timeout in ms (default MCP_DEFAULT_CALL_TIMEOUT_MS). */
  callTimeoutMs?: number;
  /** Start (spawn/connect + initialize) timeout in ms (default
   * MCP_DEFAULT_START_TIMEOUT_MS). */
  startTimeoutMs?: number;
  /** Per-server credential sourcing (github OAuth, supabase config).
   * Takes precedence over `env` when present. */
  resolveCredentials?: (ctx: McpCredentialContext) => Promise<McpSpawnCredentials | null>;
}

export interface McpStdioServerDef extends McpServerDefBase {
  transport: 'stdio';
  /** Fixed spawn command — always 'node'. */
  command: 'node';
  /** npm package holding the server, e.g. '@modelcontextprotocol/server-github'. */
  packageName: string;
  /** Entry file inside the package, e.g. 'dist/index.js'. */
  entry: string;
  /** Fixed extra args (e.g. a --read-only flag). Never user-supplied. */
  args?: string[];
}

export interface McpHttpServerDef extends McpServerDefBase {
  transport: 'http';
  /** Fixed public https endpoint, baked into the def module. Never
   * user/model/config supplied; client.ts refuses non-https URLs,
   * URLs with embedded credentials, and any http def that is not
   * read-only + keyless + non-owner-only. */
  url: string;
  readOnly: true;
  requiresAuth: 'none';
  ownerOnly: false;
}

export type McpServerDef = McpStdioServerDef | McpHttpServerDef;

/** Default per-call timeout: an MCP tool call that runs longer than
 * this is reported as a timeout error and the turn continues. */
export const MCP_DEFAULT_CALL_TIMEOUT_MS = 30_000;

/** Default start timeout: spawn + MCP initialize. */
export const MCP_DEFAULT_START_TIMEOUT_MS = 30_000;

/** How long a failed server stays down before a new start is
 * attempted (a dead server must never spin the turn in retries). */
export const MCP_FAILED_RETRY_AFTER_MS = 60_000;

/** Idle TTL: a (user, server) child process with no call for this
 * long is closed and evicted (RAM Wave2 S02: 600 s -> 180 s, safe
 * only because declarations are cached outside the runtime — a
 * relevant turn re-declares from cache without respawning, and the
 * respawn cost is paid only on a real tool call). Eviction runs on
 * public entry points AND on an unref'd periodic sweep
 * (MCP_IDLE_SWEEP_MS), so an idle child cannot outlive the TTL just
 * because no MCP-relevant turn ever comes back. */
export const MCP_IDLE_TTL_MS = 180_000;

/** Period of the manager's unref'd idle-eviction sweep timer
 * (RAM Wave2 S02). Started lazily on first spawn; unref'd so it
 * never holds the process open. */
export const MCP_IDLE_SWEEP_MS = 60_000;

/** Declaration-cache bounds (RAM Wave2 S02): validated tool lists
 * cached OUTSIDE the runtime, keyed by runtimeKey (uid::server,
 * github uid::server::pairing — never server alone), so they
 * survive idle/cap eviction of the child. Purged with the child on
 * close()/closeByPairing() (every credential/config change routes
 * through those) and on failure. The TTL is only a backstop for
 * upstream/package drift within one process lifetime (a deploy
 * restarts the process and clears the cache anyway); the entry cap
 * bounds growth across many signed-in users (LRU). */
export const MCP_DECLARATION_CACHE_TTL_MS = 12 * 60 * 60_000;
export const MCP_DECLARATION_CACHE_MAX_ENTRIES = 64;

/** Per-child V8 old-space cap (MB), passed as node argv in
 * buildTransport (RAM Wave2 S02). The main server's
 * NODE_OPTIONS=--max-old-space-size is NOT inherited by MCP
 * children (SDK env whitelist), so without this a leaking server
 * has a multi-GB heap ceiling on a 512 MB host. Bounds growth /
 * runaway; idle RSS is not heap-dominated, so this is a guard,
 * not an idle saving. */
export const MCP_CHILD_MAX_OLD_SPACE_MB = 64 // C14-M1: 256+192+64 heap caps sum to the 512MB cgroup;

/** Hard cap on simultaneously live (starting/ready) child runtimes
 * across ALL users (R2-P2-S21-M2; RAM Wave2 S02: 12 -> 4 — at
 * ~24-68 MB PSS per child, 12 could not protect a 512 MB host;
 * a 5th start evicts the LRU idle child, cheap now that
 * declarations survive eviction in the cache). Without it,
 * N signed-in users x the read-only servers accumulate Node
 * children on a 512MB host until the idle TTL. Reserved BEFORE
 * spawning, counting starting
 * runtimes (R2-P3-S21-M1): beyond the cap the least-recently-used
 * idle ready runtime is closed to free a slot (it re-spawns on
 * next use), and a start that cannot free a slot is refused. */
export const MCP_MAX_LIVE_RUNTIMES = 4;

/** R2-P3-S21-M1: most MCP declarations shipped in one turn. Relevance
 * gating (tools.ts) normally keeps a turn to one or two servers;
 * this bounds the explicit/all-servers case (~189 declarations)
 * so MCP can never crowd out the core tools' context. Explicitly
 * named servers are kept first. */
export const MCP_MAX_DECLARATIONS_PER_TURN = 120;

/** Per-caller MCP call budget: at most this many tool calls per
 * (pairing, server) in MCP_CALL_RATE_WINDOW_MS. A burst past the
 * budget is refused with an honest error, never queued. */
export const MCP_CALL_RATE_LIMIT = 100;
export const MCP_CALL_RATE_WINDOW_MS = 600_000;

/** Largest accepted tool-call arguments payload (JSON). Bigger
 * payloads are refused before any spawn/call — the model cannot push
 * megabytes through a tool call. */
export const MCP_MAX_ARGS_JSON_CHARS = 65_536;

/** Lifecycle of one (user, server) pair. 'down' = never started (or
 * closed); 'starting' = spawn/initialize in flight (single-flight);
 * 'ready' = connected, tools cached; 'failed' = last start/list/call
 * failed — no new attempt before retryAfterMs. */
export type McpServerStatus = 'down' | 'starting' | 'ready' | 'failed';

/** One tool as listed by an MCP server, after validation. The
 * inputSchema is a JSON-schema object (type 'object'); a tool whose
 * schema is malformed is skipped at registration, never fatal. */
export interface McpListedTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
}
