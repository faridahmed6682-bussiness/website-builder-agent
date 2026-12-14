// Stripe MCP server definition (slice: Stripe, 2026-12-07).
//
// The Stripe MCP server (@stripe/mcp 0.3.4) gives the agent Stripe
// tools — customers, payments, invoices, subscriptions, refunds,
// disputes, balance — over stdio. It handles REAL MONEY, so it is
// owner-only, optional, and READ-ONLY BY DEFAULT: every write tool
// is refused at call time unless the owner explicitly enabled
// writes for Stripe (per-user doc writeEnabled, or
// STRIPE_MCP_ALLOW_WRITES=1). With no credentials anywhere it stays
// DISABLED and must never break boot or a turn.
//
// UPSTREAM FACTS — verified 2026-12-07 against live sources, do not
// guess past them:
//   npm registry : @stripe/mcp latest = 0.3.4 (0.3.3 is one behind);
//                  BOTH are deprecated on the registry: "No longer
//                  maintained; no further updates, including security
//                  fixes. ... Connect directly to hosted Stripe MCP:
//                  https://docs.stripe.com/mcp." 0.3.4 is the FINAL
//                  version; pin it, never float to "latest". The
//                  deprecation mirrors the archived GitHub server
//                  (docs/MCP.md H4): keep deliberately, contained by
//                  owner-only + default-deny writes + pinned version.
//   transport    : stdio on the local side, but the package is a
//                  THIN STDIO-TO-HTTP PROXY, not a local server: it
//                  forwards every message to https://mcp.stripe.com
//                  (Streamable HTTP, Bearer key) and runs nothing
//                  offline. Verified in the installed 0.3.4 source
//                  (dist/index.js, read as text): StdioServerTransport
//                  in, StreamableHTTPClientTransport to
//                  MCP_SERVER_URL out. That makes the hosted endpoint
//                  a NETWORK DEPENDENCY: a dead proxy / dead network
//                  must fail the start/call cleanly and never break
//                  a turn (failure isolation — see the tests, which
//                  prove a dead spawn fails fast with a clean error
//                  and no secret in it).
//   run as       : node <entry> (NEVER npx — no runtime download).
//                  Entry dist/index.js (package bin).
//                  Node >= 18 (engines), so Node 22 is fine.
//   key via      : env STRIPE_SECRET_KEY ONLY. The CLI also accepts
//                  --api-key, but that puts the key on argv (visible
//                  in `ps` and in spawn-error logs) — NEVER use it.
//                  --stripe-account (Connect, acct_...) is NOT
//                  wired: acting on connected accounts is out of
//                  scope for this slice.
//   --tools      : REMOVED. The old `--tools=all` flag only prints a
//                  warning now ("Tool permissions are now controlled
//                  by your Restricted API Key (RAK)") and is ignored.
//                  Tool scoping lives in the KEY's permissions, not
//                  in argv. (Verified in the 0.3.4 source: accepted
//                  args are exactly "api-key" and "stripe-account".)
//   auth         : agent-tagged RESTRICTED API key (rk_...). Create
//                  it in the Stripe Dashboard (Developers -> API
//                  keys) in a SANDBOX first — test mode is free and
//                  needs no card — and tick "Authorizing agent
//                  access to your account" so the key carries the
//                  Agent tag; agent-tagged keys are subject to
//                  Stripe's approval rules for sensitive actions
//                  (payouts, refunds, account config). A key's Agent
//                  tag is a Dashboard-side flag, NOT encoded in the
//                  key string — shape validation below cannot prove
//                  it; only Stripe's 401 can.
//                  DEADLINE (docs.stripe.com/mcp, crawled
//                  2026-12-06): "Starting January 11, 2027, Stripe
//                  MCP will no longer accept full-access secret keys
//                  or non-agent restricted API keys." Older
//                  third-party write-ups cite 31 Oct / 30 Nov 2026
//                  for the same cutoff — those dates are superseded
//                  by the current official docs page; the safe
//                  course is an agent-tagged rk_ key now, whatever
//                  the date. sk_ keys are accepted by the 0.3.4
//                  launcher today (with a warning) but must not be
//                  used for MCP past the deadline.
//   tools        : 16 tools, per docs.stripe.com/mcp (crawled
//                  2026-12-06). The OLD per-resource surface
//                  (create_customer, create_refund, list_customers,
//                  ... ~27 named tools) NO LONGER EXISTS: the server
//                  now funnels most of the API through two generic
//                  tools, stripe_api_read (any GET) and
//                  stripe_api_write (any POST/PATCH/PUT/DELETE).
//                  stripe_api_write IS the whole write surface for
//                  customers/payments/invoices/subscriptions/refunds
//                  — it is in STRIPE_MCP_WRITE_TOOLS, and the
//                  read-only-default gate refuses it (plus the named
//                  writes) unless writes are enabled. The remaining
//                  tools are named in STRIPE_MCP_TOOLS below. Third-
//                  party catalogs still list create_refund /
//                  stripe_report — those are NOT in Stripe's own
//                  docs table; refunds go through stripe_api_write.
//                  A live tools/list re-check needs a valid agent
//                  key (the hosted server authenticates tools/list),
//                  so the list cannot be drift-tested without one —
//                  the coordinator should re-list once a key exists.
//
// Config sources (in precedence order, owner-only):
//   1. Per-user Firestore doc nexus_users/{uid}/mcp/stripe — owned
//      by slice E's config layer (server/mcp/configRoutes.ts): this
//      module DELEGATES all reads/writes to it (readMcpConfigDoc /
//      writeMcpConfigDoc / readMcpCredentialsForSpawn) so the doc
//      shape lives in exactly one place. { ownerUid, serverId:
//      'stripe', schemaVersion: 1, enabled, writeEnabled?,
//        credentials?: { apiKey: <encrypted string> } }
//      Credential values are opaque serialized ciphertext
//      (encryptSecretString — AES-256-GCM with the key-pool key,
//      never plaintext, never logged). The key is decrypted only
//      inside the spawn path (readMcpCredentialsForSpawn).
//   2. Server env default STRIPE_SECRET_KEY (Render env, owner-only
//      use). STRIPE_MCP_ALLOW_WRITES=1 is the only env path to a
//      writable spawn.
// With neither, the server is DISABLED with state 'not-configured'.
//
// Owner gating: mcp_stripe_* tools are registered ONLY when the
// turn's user is an owner/admin — centralized isAdmin(email) in
// server/agent/googleSignIn.ts, or isOwnerRequest(req) in
// server/auth.ts (pairing owner). A signed-out visitor or a
// non-owner gets zero tools and never another user's Stripe key.
// (The task brief named the gate "server/agent/auth.ts" — that file
// does not exist; the two real locations are the ones above, as
// established by the Supabase slice.)
//
// Slice A owns the registry/client/types under server/mcp/; this
// module owns the Stripe def + its auth wiring. Turn scoping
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
// Upstream pin — verified against the live npm registry 2026-12-07.
// ---------------------------------------------------------------------------

/** Pinned upstream version. 0.3.4 is the latest AND the final
 * version: the package is deprecated on npm ("No longer maintained;
 * no further updates, including security fixes"). Pin it; never
 * float to "latest" (there will be no later version, and a float
 * would silently resolve to this same deprecated tarball). */
export const STRIPE_MCP_VERSION = '0.3.4';

/** True: the upstream package is deprecated/unmaintained. Kept
 * deliberately (same reasoning as the archived GitHub server in
 * docs/MCP.md H4): the stdio proxy is the only way to reach the
 * hosted Stripe MCP from a stdio-only client, and the risk is
 * contained by the pinned version, owner-only gating, default-deny
 * writes, and failure isolation. */
export const STRIPE_MCP_DEPRECATED = true;

/** The hosted endpoint the local proxy forwards to. A network
 * dependency — a dead proxy / dead network must never break a turn. */
export const STRIPE_MCP_PROXY_URL = 'https://mcp.stripe.com';

/** From this date Stripe MCP refuses full secret keys (sk_...) and
 * restricted keys without the Agent tag (docs.stripe.com/mcp).
 * Use an agent-tagged restricted key (rk_...) now, whatever the
 * date. */
export const STRIPE_MCP_KEY_DEADLINE = '2027-01-11';

// ---------------------------------------------------------------------------
// Def (contract with slice A)
// ---------------------------------------------------------------------------

/** The Stripe server id. It must match the Firestore doc id
 * nexus_users/{uid}/mcp/stripe. */
export const STRIPE_MCP_ID: McpServerId = 'stripe';

/** Prefix the registry applies to this server's tools, so a turn's
 * tool list shows them as mcp_stripe_stripe_api_read,
 * mcp_stripe_stripe_api_write, ... — the prefix the owner gate
 * filters on. */
export const MCP_STRIPE_TOOL_PREFIX = 'mcp_stripe_';

/** The def, in slice A's canonical shape (server/mcp/types.ts
 * McpServerDef). The registry (server/mcp/registry.ts) adapts this
 * def as-is (NO resolveCredentials hook): the key resolves through
 * the generic env-spec path (config.ts resolveMcpCredential ->
 * readMcpCredentialsForSpawn, field 'apiKey'), so it travels in env
 * only, never on argv. resolveStripeConfigForTurn below serves the
 * write gate / state reporting, not the spawn. `args` is empty on
 * purpose: the client resolves the entry point itself via
 * resolveServerEntry (never npx) and the launcher takes no other
 * flags from us — --api-key is never used (argv leak), --tools no
 * longer exists, --stripe-account is out of scope. */
export const STRIPE_MCP_DEF: McpServerDef = {
  id: STRIPE_MCP_ID,
  name: 'Stripe',
  description:
    'Stripe MCP server: customers, payments, invoices, subscriptions, refunds and balance via the hosted Stripe MCP (stdio proxy). REAL MONEY — owner-only, read-only by default.',
  transport: 'stdio',
  command: 'node',
  packageName: '@stripe/mcp',
  entry: 'dist/index.js',
  env: [{ name: 'STRIPE_SECRET_KEY', credentialField: 'apiKey', required: true }],
  readOnly: false,
  requiresAuth: 'stripe',
  defaultEnabled: false,
  ownerOnly: true,
};

/** Resolve the stdio entry point from the installed package.
 * Absolute path, verified to exist. Null when the package is absent
 * (e.g. a checkout where the integration dep install has not run
 * yet) — the caller treats that as "not configured", never as a
 * boot failure. */
export function resolveStripeEntryPoint(): string | null {
  try {
    const viaRequire = resolveServerEntry(STRIPE_MCP_DEF);
    if (viaRequire) return viaRequire;
  } catch {
    // Fall through to the cwd-based check.
  }
  const entry = path.resolve(process.cwd(), 'node_modules/@stripe/mcp/dist/index.js');
  try {
    if (fs.existsSync(entry) && fs.statSync(entry).isFile()) return entry;
  } catch {
    return null;
  }
  return null;
}

export function stripeEntryPointExists(): boolean {
  return resolveStripeEntryPoint() !== null;
}

// ---------------------------------------------------------------------------
// Tool surface — 16 tools, docs.stripe.com/mcp (crawled 2026-12-06).
// ---------------------------------------------------------------------------

/** The full upstream tool list. The old per-resource tools
 * (create_customer, create_refund, list_customers, ... ~27) no
 * longer exist — most of the API now goes through the generic
 * stripe_api_read / stripe_api_write pair. */
export const STRIPE_MCP_TOOLS: readonly string[] = Object.freeze([
  'stripe_api_search',
  'stripe_api_details',
  'stripe_api_read',
  'stripe_api_write',
  'get_stripe_account_info',
  'atlas_company_formation',
  'stripe_analytics',
  'stripe_directory_search',
  'get_balance_summary',
  'convert_currency',
  'send_money',
  'setup_recipient',
  'transfer_money',
  'search_stripe_documentation',
  'stripe_implementation_planner',
  'send_stripe_feedback',
]);

/** Read-only tools: pure reads / planning / doc search. These are
 * the only tools available while read-only is the default. */
export const STRIPE_MCP_READ_TOOLS: readonly string[] = Object.freeze([
  'stripe_api_search',
  'stripe_api_details',
  'stripe_api_read',
  'get_stripe_account_info',
  'stripe_analytics',
  'stripe_directory_search',
  'get_balance_summary',
  'search_stripe_documentation',
  'stripe_implementation_planner',
]);

/** Write-capable Stripe tools: refused at call time (tools.ts)
 * while readOnly is true, even if the server ever listed them.
 * stripe_api_write IS the whole generic write surface — one tool
 * that can create/update customers, create refunds, create/finalize/
 * void invoices, create/update/cancel subscriptions, and every
 * other supported POST/PATCH/PUT/DELETE method — so gating it gates
 * all of those at once. The named writes are the rest: Atlas
 * company formation (starts a real incorporation application),
 * the Treasury money-movement tools (convert/send/transfer money,
 * setup recipient — Stripe itself marks the money ones "Human
 * confirmation"), and send_stripe_feedback (a mutation, low-risk
 * but still a write, so it stays gated rather than silently
 * allowed). NOTE: unlike Supabase, the upstream server has NO
 * --read-only flag — there is no server-side read-only mode to
 * hide write tools. The site's call-time gate (tools.ts,
 * isStripeWriteTool) is the ONLY backstop for every write, which
 * is why stripe_api_write must stay in this list. A second
 * backstop is the key itself: an agent-tagged restricted key with
 * read-only permissions cannot write even if the site gate ever
 * failed — recommend read-only RAK permissions for the default
 * key in the Keys UI. */
export const STRIPE_MCP_WRITE_TOOLS: readonly string[] = Object.freeze([
  'stripe_api_write',
  'atlas_company_formation',
  'convert_currency',
  'send_money',
  'setup_recipient',
  'transfer_money',
  'send_stripe_feedback',
]);

export function isStripeTool(toolName: string): boolean {
  return (STRIPE_MCP_TOOLS as readonly string[]).includes(toolName);
}

export function isStripeWriteTool(toolName: string): boolean {
  return (STRIPE_MCP_WRITE_TOOLS as readonly string[]).includes(toolName);
}

export function isStripeReadTool(toolName: string): boolean {
  return (STRIPE_MCP_READ_TOOLS as readonly string[]).includes(toolName);
}

// ---------------------------------------------------------------------------
// Key validation — shape only; the Agent tag is NOT in the string.
// ---------------------------------------------------------------------------

export type StripeKeyMode = 'test' | 'live';
export type StripeKeyKind = 'restricted' | 'secret';

export interface StripeKeyValidation {
  valid: boolean;
  /** 'test' for rk_test_/sk_test_, 'live' for rk_live_/sk_live_. */
  mode: StripeKeyMode | null;
  /** 'restricted' for rk_..., 'secret' for sk_.... */
  kind: StripeKeyKind | null;
  /** Human-readable, value-free reason when invalid. */
  reason?: string;
}

/** Validate a Stripe API key by shape. Accepts rk_/sk_ with a
 * test/live infix, mirroring the upstream launcher's own check
 * (dist/index.js validateApiKey: must start with sk_ or rk_).
 * REJECTS publishable keys (pk_...) — they cannot call the API —
 * and anything else. An sk_ key validates as "valid shape" but is
 * flagged by kind: 'secret' — the caller must warn, because Stripe
 * MCP stops accepting sk_ keys on STRIPE_MCP_KEY_DEADLINE. An rk_
 * key validates as "valid shape" but shape alone CANNOT prove the
 * Agent tag (it is a Dashboard-side flag on the key, not part of
 * the string) — the user must tick "Authorizing agent access to
 * your account" when creating it, and only Stripe's 401 can prove
 * a missing tag. Never throws. */
export function validateStripeApiKey(key: string | null | undefined): StripeKeyValidation {
  const clean = (key || '').trim();
  if (!clean) return { valid: false, mode: null, kind: null, reason: 'A Stripe API key is required.' };
  if (clean.startsWith('pk_')) {
    return {
      valid: false,
      mode: null,
      kind: null,
      reason: 'That is a publishable key (pk_...) — it cannot call the Stripe API. Use a restricted API key (rk_...).',
    };
  }
  const match = /^(rk|sk)_(test|live)_([A-Za-z0-9]{16,})$/.exec(clean);
  if (!match) {
    return {
      valid: false,
      mode: null,
      kind: null,
      reason: 'The Stripe API key must look like rk_live_... / rk_test_... (a restricted API key) or sk_live_... / sk_test_... (a secret key).',
    };
  }
  return {
    valid: true,
    mode: match[2] as StripeKeyMode,
    kind: match[1] === 'rk' ? 'restricted' : 'secret',
  };
}

/** True for sandbox/test-mode keys (rk_test_... / sk_test_...).
 * Test mode is free and needs no card — the recommended key for
 * first setup. */
export function isStripeTestModeKey(key: string | null | undefined): boolean {
  return validateStripeApiKey(key).mode === 'test';
}

// ---------------------------------------------------------------------------
// Config — resolved (decrypted, in-memory only) vs stored (encrypted)
// ---------------------------------------------------------------------------

/** Resolved config: the decrypted key lives in memory only, for the
 * single spawn that uses it. Never persisted, never logged. */
export interface StripeMcpConfig {
  /** False = explicitly disabled by the owner (beats env defaults). */
  enabled: boolean;
  /** Decrypted Stripe agent API key (rk_...). In-memory only. */
  apiKey?: string;
  /** True = spawn read-only (the default): write tools are refused
   * at call time. False only when writes were explicitly enabled
   * (per-user doc writeEnabled, or STRIPE_MCP_ALLOW_WRITES=1).
   * Absent also means read-only — a config built without the field
   * can never spawn a writable server by accident. NOTE: unlike
   * Supabase there is no --read-only spawn flag — readOnly here is
   * purely the site-side gate decision (tools.ts refuses the write
   * tools); the spawned proxy itself always lists all 16 tools. */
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

/** Build a resolved config from a stored doc + its decrypted
 * credentials. Pure — no Firestore, no env — so the doc shape is
 * testable without the coordinator's allow-list change. `doc` is
 * the nexus_users/{uid}/mcp/stripe doc as stored (writeEnabled
 * governs writability); `creds` is the decrypted credential map
 * from readMcpCredentialsForSpawn (field 'apiKey'). Returns null
 * when there is no doc. */
export function stripeConfigFromDoc(
  doc: { enabled?: unknown; writeEnabled?: unknown } | null | undefined,
  creds: Record<string, string> | null | undefined,
): StripeMcpConfig | null {
  if (!doc || typeof doc.enabled !== 'boolean') return null;
  const apiKey = creds?.apiKey;
  return {
    enabled: doc.enabled,
    ...(apiKey ? { apiKey } : {}),
    // Writes need an explicit per-user opt-in (doc writeEnabled).
    readOnly: doc.writeEnabled !== true,
    source: 'user-config',
  };
}

/** Pure merge for the fall-through case: the doc exists and is
 * enabled but holds no key, so the env key is used — the DOC's
 * writeEnabled still governs writability. An explicit read-only
 * doc must not be overridden by STRIPE_MCP_ALLOW_WRITES=1 in env,
 * and a doc that opted into writes is not silently downgraded by
 * env either. (Mirror of the Supabase F5 rule.) */
export function mergeStripeDocWithEnv(
  docConfig: StripeMcpConfig,
  envConfig: StripeMcpConfig,
): StripeMcpConfig {
  return { ...envConfig, readOnly: docConfig.readOnly, source: 'user-config' };
}

/** Read this user's stored Stripe MCP config (decrypted, in-memory
 * only) via slice E's config layer. Returns null when there is no
 * doc, the doc belongs to someone else (ownerUid mismatch reads as
 * not-found, never returned — enforced in configRoutes.ts), the
 * cloud store is unavailable, or no credential can be decrypted.
 * Never throws. */
export async function readStripeMcpConfig(
  uid: string | null | undefined,
): Promise<StripeMcpConfig | null> {
  const clean = cleanUid(uid);
  if (!clean) return null;
  // R2-P3-S21-L3: strict read — a malformed/unreadable doc is a
  // fail-closed sentinel (disabled, no env fall-through), never
  // "absent" (which resolved env credentials + env write flags).
  let doc;
  try {
    doc = await readMcpConfigDocStrict(clean, STRIPE_MCP_ID);
  } catch (err) {
    if (isMcpConfigTransientError(err)) throw err; // B06-M1
    return { enabled: false, readOnly: true, configError: true, source: 'none' };
  }
  if (!doc) return null;
  const checked = await readMcpCredentialsForSpawnChecked(clean, STRIPE_MCP_ID)
    .catch(() => ({ credentials: null, undecryptableFields: [] as string[], configError: true, transientError: false }));
  if (checked.transientError) throw new McpConfigTransientError(); // B06-M1
  if (checked.configError) return { enabled: false, readOnly: true, configError: true, source: 'none' };
  const cfg = stripeConfigFromDoc(doc, checked.credentials);
  if (cfg && checked.undecryptableFields.length > 0) cfg.credentialsUndecryptable = true;
  return cfg;
}

/** Store this user's Stripe MCP config via slice E's config layer
 * (the same writer the POST /api/mcp/config route uses, so the doc
 * shape is identical whichever path saves it). Credential values
 * are encrypted before they touch Firestore; the plaintext is never
 * stored. The key is validated by shape here (rk_/sk_ test/live);
 * the Agent tag cannot be shape-checked — see
 * validateStripeApiKey. Throws when the cloud store is unavailable
 * — the route turns that into a 500, never a silent "saved" that
 * did not persist. */
export async function writeStripeMcpConfig(
  uid: string | null | undefined,
  input: { enabled: boolean; apiKey?: string },
): Promise<void> {
  const clean = cleanUid(uid);
  if (!clean) throw new Error('A signed-in Google account is required to save Stripe MCP config.');
  const apiKey = (input.apiKey || '').trim();
  if (apiKey) {
    const checked = validateStripeApiKey(apiKey);
    if (!checked.valid) throw new Error(checked.reason ?? 'Invalid Stripe API key.');
  }
  await writeMcpConfigDoc(clean, STRIPE_MCP_ID, {
    enabled: input.enabled,
    ...(apiKey ? { credentials: { apiKey } } : {}),
  });
}

function cleanUid(uid: string | null | undefined): string | null {
  const s = (uid || '').trim();
  return s ? s : null;
}

/** Env defaults (Render env, owner-only use). No per-user doc needed.
 * Read-only by default — STRIPE_MCP_ALLOW_WRITES=1 is the only env
 * path to a writable spawn. */
export function readStripeEnvConfig(): StripeMcpConfig {
  const apiKey = (process.env.STRIPE_SECRET_KEY || '').trim();
  const readOnly = (process.env.STRIPE_MCP_ALLOW_WRITES || '').trim().toLowerCase() !== '1';
  if (!apiKey) return { enabled: false, readOnly, source: 'none' };
  if (!validateStripeApiKey(apiKey).valid) {
    console.warn('[mcp] STRIPE_SECRET_KEY env shape invalid — Stripe MCP disabled (fix env)');
    return { enabled: false, readOnly: true, configError: true, source: 'none' };
  }
  return { enabled: true, apiKey, readOnly, source: 'env' };
}

/** Resolve the effective config for one owner's turn: the per-user
 * doc governs when present (its `enabled: false` beats env
 * defaults); otherwise the env defaults apply. Returns null when
 * the user has no usable config at all — the server stays disabled.
 * Never throws. A null uid returns null — env credentials are never
 * served without a verified identity. */
export async function resolveStripeConfigForTurn(
  uid: string | null | undefined,
): Promise<StripeMcpConfig | null> {
  if (!cleanUid(uid)) return null;
  const userConfig = await readStripeMcpConfig(uid);
  if (userConfig) {
    if (!userConfig.enabled) return { ...userConfig, source: 'user-config' };
    if (userConfig.credentialsUndecryptable) return { enabled: true, readOnly: userConfig.readOnly, credentialsUndecryptable: true, source: 'none' };
    if (userConfig.apiKey) return userConfig;
    // Doc exists, enabled, but no credentials: fall through to env
    // for the KEY only. The doc's writeEnabled governs writability
    // (mergeStripeDocWithEnv) — an explicit read-only doc must not
    // be overridden by STRIPE_MCP_ALLOW_WRITES=1 in env.
    const env = readStripeEnvConfig();
    if (!env.apiKey) return { enabled: true, readOnly: userConfig.readOnly, source: 'none' };
    return mergeStripeDocWithEnv(userConfig, env);
  }
  const env = readStripeEnvConfig();
  return env.apiKey ? env : null;
}

/** True when this turn may run Stripe write tools: the resolved
 * config is not read-only. Default false — writes need the explicit
 * opt-in (per-user doc writeEnabled or STRIPE_MCP_ALLOW_WRITES=1).
 * Never throws; any failure reads as "writes off". */
export async function isStripeWriteEnabledForTurn(uid: string | null | undefined): Promise<boolean> {
  try {
    const cfg = await resolveStripeConfigForTurn(uid);
    return cfg !== null && cfg.enabled && cfg.readOnly === false;
  } catch {
    return false;
  }
}

/** THE READ-ONLY-DEFAULT GATE, pure form — the decision tools.ts
 * executes at call time before any Stripe write reaches the server.
 * Reads are always allowed (when the server is enabled at all);
 * a write tool is allowed only when the resolved config is not
 * read-only. This is the only backstop: the upstream proxy has no
 * read-only mode and always lists all 16 tools. */
export function isStripeWriteAllowed(toolName: string, config: StripeMcpConfig | null): boolean {
  if (!isStripeWriteTool(toolName)) return true;
  return config !== null && config.enabled && config.readOnly === false;
}

// ---------------------------------------------------------------------------
// State + spawn — the optional behaviour
// ---------------------------------------------------------------------------

export type StripeMcpStatus = 'ready' | 'disabled' | 'not-configured';

export interface StripeMcpState {
  status: StripeMcpStatus;
  /** Human-readable, value-free reason (safe to show in UI/logs). */
  reason: string;
}

/** Honest state for the UI / boot log. Never throws; no credentials
 * in the reason. The entryExistsOverride param exists only for
 * tests (this worktree has no installed package yet, so tests prove
 * the 'ready' branch against a stubbed installed state). */
export function stripeMcpState(
  config: StripeMcpConfig | null,
  entryExistsOverride?: boolean | null,
): StripeMcpState {
  if (!config) {
    return {
      status: 'not-configured',
      reason:
        'Stripe MCP is not configured: no per-user Stripe key and no STRIPE_SECRET_KEY env var. Add a Stripe agent API key (restricted key, rk_...) in Keys → MCP Servers, or set STRIPE_SECRET_KEY on Render. Use a sandbox (test-mode) key first — test mode is free and needs no card.',
    };
  }
  if (config.configError) {
    return { status: 'not-configured', reason: 'Stored Stripe MCP config is malformed — re-save it in Keys → MCP Servers. The server stays off (no env fall-through) until then.' };
  }
  if (!config.enabled) {
    return { status: 'disabled', reason: 'Stripe MCP is disabled for this user.' };
  }
  if (!config.apiKey) {
    return {
      status: 'not-configured',
      reason:
        'Stripe MCP is enabled but has no API key. Add a Stripe agent API key (restricted key, rk_...) in Keys → MCP Servers, or set STRIPE_SECRET_KEY on Render.',
    };
  }
  const entryExists = entryExistsOverride ?? stripeEntryPointExists();
  if (!entryExists) {
    return {
      status: 'not-configured',
      reason: 'Stripe MCP server package is not installed (node_modules/@stripe/mcp missing).',
    };
  }
  const checked = validateStripeApiKey(config.apiKey);
  if (checked.kind === 'secret') {
    return {
      status: 'ready',
      reason: `Stripe MCP is configured (test mode: ${checked.mode === 'test' ? 'yes' : 'no'}), but the key is a full secret key (sk_...) — Stripe MCP stops accepting secret keys on ${STRIPE_MCP_KEY_DEADLINE}. Switch to an agent-tagged restricted key (rk_...) before then.`,
    };
  }
  return {
    status: 'ready',
    reason: `Stripe MCP is configured (test mode: ${checked.mode === 'test' ? 'yes' : 'no'}). Upstream package @stripe/mcp ${STRIPE_MCP_VERSION} is deprecated — the stdio proxy forwards to ${STRIPE_MCP_PROXY_URL}.`,
  };
}

/** Spawn argv: node <entry> — no flags at all. Never npx, never a
 * runtime download, never the key on argv (the launcher's --api-key
 * flag exists but is deliberately unused: argv is visible in `ps`
 * and in spawn-error logs, env is not). The entryOverride param
 * exists only for tests (the worktree has no installed package yet,
 * so tests prove the argv shape against a stubbed entry path). */
export function buildStripeSpawnArgs(
  config: StripeMcpConfig,
  entryOverride?: string | null,
): string[] {
  void config;
  const entry = entryOverride ?? resolveStripeEntryPoint();
  if (!entry) return [];
  return [entry];
}

/** Spawn env: the key travels in the child env only — never on argv
 * (visible in `ps`), never in a log line. STRIPE_SECRET_KEY is the
 * variable the launcher reads (its parseArgs falls back to it when
 * --api-key is absent). */
export function buildStripeSpawnEnv(config: StripeMcpConfig): Record<string, string> {
  if (!config.apiKey) return {};
  return { STRIPE_SECRET_KEY: config.apiKey };
}

export interface StripeSpawnSpec {
  command: 'node';
  args: string[];
  env: Record<string, string>;
}

/** Full spawn spec, or null when the server must not be spawned (not
 * configured / disabled / no key / no entry point). A null here is
 * normal — the server is optional and boot/turns proceed without it.
 * Failure isolation starts here: a missing package or missing key
 * never attempts a spawn at all, so a dead proxy can never break a
 * turn at start time; a proxy that dies mid-turn is contained by
 * the client's start/call timeouts and failed-state (types.ts). */
export function buildStripeSpawn(
  config: StripeMcpConfig | null,
  entryOverride?: string | null,
): StripeSpawnSpec | null {
  if (!config || !config.enabled || !config.apiKey) return null;
  const args = buildStripeSpawnArgs(config, entryOverride);
  if (args.length === 0) return null;
  return { command: 'node', args, env: buildStripeSpawnEnv(config) };
}

// ---------------------------------------------------------------------------
// Owner gating — REMOVED (audit slice 21, L6). This module used to carry
// a per-server owner gate (isStripeMcpAllowedForTurn /
// stripeToolNamesForTurn) that duplicated the production path in
// server/mcp/tools.ts (getMcpTools / executeMcpTool + isMcpOwnerTurn)
// but was never called in production, so the two could drift silently.
// Turn scoping lives in tools.ts only now.
// ---------------------------------------------------------------------------

/** Prefix one raw server tool name (e.g. stripe_api_write) for registration. */
export function prefixStripeToolName(rawName: string): string {
  return `${MCP_STRIPE_TOOL_PREFIX}${rawName}`;
}

// ---------------------------------------------------------------------------
// Secret scrubbing — no credential value in any log/error output
// ---------------------------------------------------------------------------

/** Remove every known secret value from text before logging it. Also
 * scrubs `STRIPE_SECRET_KEY=<value>` assignments and any rk_/sk_
 * key-shaped string (test or live), so a value that arrived through
 * an unexpected path still never lands in a log. */
export function scrubStripeSecrets(text: string, secrets: readonly (string | undefined | null)[]): string {
  let out = text || '';
  for (const secret of secrets) {
    const s = (secret || '').trim();
    if (s.length >= 8) out = out.split(s).join('[redacted]');
  }
  out = out.replace(/STRIPE_SECRET_KEY=\S+/g, 'STRIPE_SECRET_KEY=[redacted]');
  out = out.replace(/(rk|sk)_(test|live)_[A-Za-z0-9]+/g, '[redacted]');
  return out;
}
