// Google Search Console MCP server definition (slice, 2026-12-07).
//
// Upstream: @getmcpads/google-search-console-mcp-server 2.1.2
// (Apache-2.0, free, no paid tier), spawned per-user over stdio with
// `node <entry>` — NEVER npx, never a runtime download.
//
// WHY THIS PACKAGE (verified live 2026-12-07, not from the README):
// There is NO official Google Search Console MCP server (Google
// publishes one for Google Analytics only; every Search Console
// server is third-party). Five community packages were compared:
//   - mcp-search-console (AminForou/mcp-gsc) 0.4.2 — PYTHON (uvx),
//     not spawnable by this site's node-only client.
//   - mcp-server-gsc (ahonn) 0.3.0 — Node stdio, but service-account
//     ONLY via a key FILE path (GOOGLE_APPLICATION_CREDENTIALS);
//     a pasted key would need a temp file on disk per spawn.
//   - @ni-c/google-search-console-mcp 0.3.0 — Node stdio with
//     pasteable credentials, but requires Node >= 24 and Render pins
//     NODE_VERSION "22" (render.yaml) — blocked on this runtime.
//   - google-search-console-mcp (russjeffery) — stdio, but its
//     credential is a blob minted by a hosted setup page.
//   - suganthan-gsc-mcp 2.5.1 — Node, but its setup is an interactive
//     `npx ... setup` wizard that opens a browser.
// This one is the only candidate that is Node 22-compatible
// (engines ^22.23.4 || ^24.22.1 || >=26.12.1, CI covers Node 22),
// stdio, and headless-authenticating: the OAuth trio
// (GSC_CLIENT_ID / GSC_CLIENT_SECRET / GSC_REFRESH_TOKEN) is
// pasteable values, no browser and no interactive flow at spawn
// time. The refresh token is obtained ONCE by the owner (Desktop-app
// OAuth consent flow, e.g. via Google's OAuth playground) and pasted
// into Keys → MCP Servers; the server then refreshes it itself.
//
// READ-ONLY, TESTED — NOT TRUSTED FROM THE README: the upstream
// exposes 20 read tools and NO write tools. Verified against the
// published 2.1.2 tarball and a live spawn with dummy credentials:
//   - dist/cli.js contains ZERO occurrences of submit_sitemap,
//     delete_site, add_site, delete_sitemap, request_indexing,
//     unverify_site or update_site_owners;
//   - the only OAuth scope string in the bundle is the hardcoded
//     constant `https://www.googleapis.com/auth/webmasters.readonly`
//     (GSC_OAUTH_SCOPE is a const, not read from env — the scope
//     cannot be widened by configuration);
//   - live tools/list returns exactly the 20 tools in
//     SEARCH_CONSOLE_MCP_TOOLS below;
//   - live tools/call submit_sitemap / delete_site / add_site /
//     request_indexing all answer `isError: true, "MCP error
//     -32602: Tool <name> not found"`;
//   - live tools/call gsc_health_check with dummy credentials fails
//     cleanly in ~2 s with a structured 401 ("Google token refresh
//     failed (401, invalid_client)") — no hang, no crash.
// SEARCH_CONSOLE_MCP_WRITE_TOOLS is therefore empty BY CONSTRUCTION,
// and isSearchConsoleWriteTool() is always false. The drift test in
// test-mcp-search-console.ts re-lists the live server once the dep
// is installed and fails if the package ever adds a write tool.
//
// AUTH — why the site's existing Google OAuth CANNOT supply this
// token: server/agent/googleApis.ts holds ONE refresh token
// (GOOGLE_OAUTH_REFRESH_TOKEN) consented with scopes gmail.modify,
// calendar.events, drive.file, documents, email, profile. OAuth
// scopes are fixed at consent time and cannot be widened later, so
// that token can never mint a webmasters.readonly access token.
// Search Console needs its OWN refresh token, consented with
// `https://www.googleapis.com/auth/webmasters.readonly` and nothing
// more, stored per-user in the MCP config below. (Adding the scope
// to the site's Google OAuth flow would need a re-consent and a
// shared-auth change — out of scope for this slice; the per-user
// trio is the path that works today.)
//
// Config sources (in precedence order, owner-only):
//   1. Per-user Firestore doc nexus_users/{uid}/mcp/search-console —
//      owned by slice E's config layer (server/mcp/configRoutes.ts):
//      this module DELEGATES all reads/writes to it
//      (readMcpConfigDoc / writeMcpConfigDoc /
//      readMcpCredentialsForSpawn) so the doc shape lives in exactly
//      one place. { ownerUid, serverId: 'search-console',
//        schemaVersion: 1, enabled,
//        credentials?: { clientId, clientSecret, refreshToken,
//                        siteUrl, siteUrls } }
//      Credential values are opaque serialized ciphertext
//      (encryptSecretString — AES-256-GCM with the key-pool key,
//      never plaintext, never logged). The site URL / allow-list are
//      stored ENCRYPTED like the tokens, following the Supabase
//      slice's precedent (projectRef is encrypted there too) — the
//      landed write path encrypts every credential field, and the UI
//      (POST /api/mcp/config) is that path.
//   2. Server env defaults GSC_CLIENT_ID / GSC_CLIENT_SECRET /
//      GSC_REFRESH_TOKEN / GSC_SITE_URL / GSC_SITE_URLS (Render env,
//      owner-only use).
// With neither, the server is DISABLED with state 'not-configured'.
//
// GSC_ACCESS_TOKEN (short-lived, expires within the hour) is
// deliberately NOT supported: it is useless for daily work and
// would invite pasting throwaway tokens. The trio is the only path.
//
// Owner gating: mcp_search_console_* tools are registered ONLY when
// the turn's user is an owner/admin — centralized isAdmin(email) in
// server/agent/googleSignIn.ts, or isOwnerRequest(req) in
// server/auth.ts (pairing owner). A signed-out visitor or a
// non-owner gets zero tools and never another user's credentials.
// Read-mostly does not mean open: Search Console data is the
// owner's business data, so this server stays owner-only like the
// write-capable ones.
//
// Slice A owns the registry/client/types under server/mcp/; this
// module owns the Search Console def + its auth wiring. Turn
// scoping lives in server/mcp/tools.ts. The def is slice A's canonical McpServerDef
// (server/mcp/types.ts); the registry adapts it and wires the
// per-user credential hook (resolveCredentials) to the functions
// below. The client (server/mcp/client.ts) spawns it per user;
// a non-owner turn never reaches the spawn path at all.
//
// Integration wiring (done by the coordinator at integration):
//   - server/mcp/types.ts: 'search-console' in McpServerId,
//     'google-oauth' in McpRequiresAuth.
//   - server/mcp/configRoutes.ts: 'search-console' in
//     isMcpServerId + the MCP_SERVERS UI list (credentialFields:
//     clientId / clientSecret / refreshToken / siteUrl / siteUrls),
//     and mcpEnvCredentials('search-console') returns the GSC_*
//     env trio.
//   - package.json: "@getmcpads/google-search-console-mcp-server":
//     "2.1.2" (exact pin).
//   - server/mcp/registry.ts: SEARCH_CONSOLE_MCP_DEF in DEFS /
//     KNOWN_SERVER_IDS with the resolveCredentials hook calling
//     resolveSearchConsoleConfigForTurn + buildSearchConsoleSpawnEnv.
//   - The per-call audit log + 100 calls/(pairing, server)/10 min
//     rate limit live in the shared client/tools path — no per-server
//     code needed; the server is registered through that path, not
//     around it.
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

export const SEARCH_CONSOLE_MCP_ID: McpServerId = 'search-console';

/** Prefix the registry applies to this server's tools, so a turn's
 * tool list shows them as mcp_search_console_gsc_list_sites,
 * mcp_search_console_gsc_query_search_analytics, ... — the prefix
 * the owner gate filters on. (The upstream tool names already carry
 * their own gsc_ prefix; the registry prefix stacks on top, exactly
 * as mcp_supabase_ stacks on the Supabase server's raw names.) */
export const MCP_SEARCH_CONSOLE_TOOL_PREFIX = 'mcp_search_console_';

/** The 20 tools the upstream server lists. Verified live 2026-12-07
 * against @getmcpads/google-search-console-mcp-server 2.1.2
 * (tools/list with dummy OAuth trio credentials — no network, no
 * real Google account): exactly these 20, in this order, matching
 * the published server-card.json. The drift test in
 * test-mcp-search-console.ts re-lists the live server once the dep
 * is installed and fails if the package adds, renames or drops a
 * tool, so this list cannot silently rot. */
export const SEARCH_CONSOLE_MCP_TOOLS: readonly string[] = Object.freeze([
  'gsc_list_sites',
  'gsc_get_site',
  'gsc_health_check',
  'gsc_query_search_analytics',
  'gsc_inspect_url',
  'gsc_bulk_inspect_urls',
  'gsc_list_sitemaps',
  'gsc_get_sitemap',
  'gsc_get_sitemap_health',
  'gsc_compare_search_types',
  'gsc_get_data_freshness',
  'gsc_monitor_indexation_freshness',
  'gsc_track_sitemap_deltas',
  'gsc_analyze_search_appearance_trends',
  'gsc_plan_large_site_sampling',
  'gsc_indexation_watchlist',
  'gsc_find_losses_gains',
  'gsc_cluster_queries',
  'gsc_detect_cannibalization',
  'gsc_validate_query',
]);

/** Write-capable Search Console tools: NONE. The upstream server is
 * read-only by construction (see the module header: zero write
 * tool names in the shipped bundle, a hardcoded webmasters.readonly
 * scope, and live -32602 "Tool not found" answers for
 * submit_sitemap / delete_site / add_site / request_indexing).
 * Kept as an explicit empty list — not omitted — so the call-time
 * gate in server/mcp/tools.ts has a list to consult and the drift
 * test has something to assert against. If a future upstream
 * version ever adds a write tool, the drift test fails here first.
 * Names the audit checked for absence: submit_sitemap,
 * submit_sitemaps, delete_sitemap, add_site, delete_site,
 * request_indexing, unverify_site, update_site_owners. */
export const SEARCH_CONSOLE_MCP_WRITE_TOOLS: readonly string[] = Object.freeze([]);

export function isSearchConsoleWriteTool(_toolName: string): boolean {
  return false;
}

export function isSearchConsoleMcpTool(name: string): boolean {
  return typeof name === 'string'
    && (SEARCH_CONSOLE_MCP_TOOLS as readonly string[]).includes(
      name.startsWith(MCP_SEARCH_CONSOLE_TOOL_PREFIX)
        ? name.slice(MCP_SEARCH_CONSOLE_TOOL_PREFIX.length)
        : name,
    );
}

export const SEARCH_CONSOLE_MCP_DEF: McpServerDef = {
  id: SEARCH_CONSOLE_MCP_ID,
  name: 'Google Search Console',
  description:
    'Google Search Console via the Model Context Protocol: search performance (clicks, impressions, CTR, position), URL inspection, sitemaps and property listing for the owner\u2019s sites. Read-only by construction — the server exposes no write tools and its OAuth scope is webmasters.readonly. Owner-only.',
  transport: 'stdio',
  command: 'node',
  packageName: '@getmcpads/google-search-console-mcp-server',
  entry: 'dist/cli.js',
  env: [
    { name: 'GSC_CLIENT_ID', credentialField: 'clientId', required: true },
    { name: 'GSC_CLIENT_SECRET', credentialField: 'clientSecret', required: true },
    { name: 'GSC_REFRESH_TOKEN', credentialField: 'refreshToken', required: true },
    { name: 'GSC_SITE_URL', credentialField: 'siteUrl', required: false },
    { name: 'GSC_SITE_URLS', credentialField: 'siteUrls', required: false },
  ],
  readOnly: true,
  requiresAuth: 'google-oauth',
  defaultEnabled: false,
  ownerOnly: true,
};

/** Resolve the stdio entry point from the installed package. Absolute
 * path, verified to exist. Null when the package is absent (e.g. a
 * checkout where the integration dep install has not run yet) — the
 * caller treats that as "not configured", never as a boot failure. */
export function resolveSearchConsoleEntryPoint(): string | null {
  try {
    const viaRequire = resolveServerEntry(SEARCH_CONSOLE_MCP_DEF);
    if (viaRequire) return viaRequire;
  } catch {
    // Fall through to the cwd-based check.
  }
  const entry = path.resolve(
    process.cwd(),
    'node_modules/@getmcpads/google-search-console-mcp-server/dist/cli.js',
  );
  try {
    if (fs.existsSync(entry) && fs.statSync(entry).isFile()) return entry;
  } catch {
    return null;
  }
  return null;
}

export function searchConsoleEntryPointExists(): boolean {
  return resolveSearchConsoleEntryPoint() !== null;
}

// ---------------------------------------------------------------------------
// Credential + site validation (pure — no I/O, tested directly)
// ---------------------------------------------------------------------------

/** One Search Console property, exactly as Search Console shows it:
 * a domain property (`sc-domain:example.com`) or a URL-prefix
 * property (`https://example.com/` — the trailing slash is
 * mandatory; the upstream refuses a bare hostname rather than
 * guessing, and a missing slash answers 403). */
export function isSearchConsoleSiteUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const v = value.trim();
  if (!v || v.startsWith('-') || /\s/.test(v)) return false;
  if (/^sc-domain:[A-Za-z0-9][A-Za-z0-9.-]*$/.test(v)) return true;
  if (/^https:\/\/[A-Za-z0-9][A-Za-z0-9.:-]*\/\S*$/.test(v) && v.endsWith('/')) return true;
  return false;
}

/** Parse the comma-separated GSC_SITE_URLS allow-list: trimmed,
 * deduped, capped at 50 entries. Throws on the first bad entry — a
 * bad list is refused outright, never silently trimmed to a smaller
 * allow-list (a silently smaller list would hide properties the
 * owner thought were covered). */
export function parseSearchConsoleSiteUrls(raw: string | undefined | null): string[] {
  if (!raw || !raw.trim()) return [];
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const clean = part.trim();
    if (!clean) continue;
    if (!isSearchConsoleSiteUrl(clean)) {
      throw new Error(
        `Bad Search Console property: "${clean}". Use sc-domain:example.com or https://example.com/ (with trailing slash).`,
      );
    }
    if (out.length >= 50) throw new Error('Search Console site allow-list holds at most 50 properties.');
    if (!out.includes(clean)) out.push(clean);
  }
  return out;
}

/** Validate a credential set the owner is about to save. Throws on
 * the first problem — a bad save is refused outright, never stored
 * half-valid. Rules mirror the upstream server's own startup checks
 * (a partial OAuth trio is a startup error there, so it is a save
 * error here): the trio is all-or-nothing; the client id must be a
 * Google OAuth client id (`<id>.apps.googleusercontent.com`); the
 * default site, when set, must be one of the allow-listed sites
 * (the upstream enforces the same rule from 2.x and requires it
 * in 3.0). */
export function validateSearchConsoleCredentials(input: {
  clientId?: string;
  clientSecret?: string;
  refreshToken?: string;
  siteUrl?: string;
  siteUrls?: string;
}): void {
  const clientId = (input.clientId || '').trim();
  const clientSecret = (input.clientSecret || '').trim();
  const refreshToken = (input.refreshToken || '').trim();
  const siteUrl = (input.siteUrl || '').trim();
  const siteUrlsRaw = (input.siteUrls || '').trim();
  const trio = [clientId, clientSecret, refreshToken];
  const filled = trio.filter((v) => v.length > 0).length;
  if (filled > 0 && filled < 3) {
    throw new Error(
      'Search Console needs all three OAuth values together — client ID, client secret and refresh token. A partial set is refused.',
    );
  }
  if (clientId && !/^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(clientId)) {
    throw new Error('The Google OAuth client ID must end with ".apps.googleusercontent.com".');
  }
  if (siteUrl && !isSearchConsoleSiteUrl(siteUrl)) {
    throw new Error('The default Search Console property must be sc-domain:example.com or https://example.com/ (with trailing slash).');
  }
  const siteUrls = parseSearchConsoleSiteUrls(siteUrlsRaw);
  if (siteUrl && siteUrls.length > 0 && !siteUrls.includes(siteUrl)) {
    throw new Error('The default Search Console property must be one of the allow-listed properties.');
  }
}

// ---------------------------------------------------------------------------
// Config — resolved (decrypted, in-memory only) vs stored (encrypted)
// ---------------------------------------------------------------------------

/** Resolved config: the decrypted OAuth trio lives in memory only,
 * for the single spawn that uses it. Never persisted, never logged. */
export interface SearchConsoleMcpConfig {
  /** False = explicitly disabled by the owner (beats env defaults). */
  enabled: boolean;
  /** Google OAuth client ID (`<id>.apps.googleusercontent.com`). */
  clientId?: string;
  /** Google OAuth client secret. In-memory only. */
  clientSecret?: string;
  /** OAuth refresh token consented with webmasters.readonly.
   * In-memory only. */
  refreshToken?: string;
  /** Default property (GSC_SITE_URL), if set. */
  siteUrl?: string;
  /** Comma-separated allow-list (GSC_SITE_URLS), if set. */
  siteUrls?: string;
  /** True when env supplied only part of the OAuth trio — the
   * server must not spawn with a partial trio (the upstream
   * treats it as a startup error). */
  partialTrio?: boolean;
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

function cleanUid(uid: string | null | undefined): string | null {
  const s = (uid || '').trim();
  return s ? s : null;
}

/** Read this user's stored Search Console MCP config (decrypted,
 * in-memory only) via slice E's config layer. Returns null when
 * there is no doc, the doc belongs to someone else (ownerUid
 * mismatch reads as not-found, never returned — enforced in
 * configRoutes.ts), the cloud store is unavailable, or no credential
 * can be decrypted. A stored credential that cannot be decrypted is
 * treated as "no usable credentials" rather than crashing the turn
 * — the owner must re-add it via the Keys tab / MCP settings.
 * Never throws. */
export async function readSearchConsoleMcpConfig(
  uid: string | null | undefined,
): Promise<SearchConsoleMcpConfig | null> {
  const clean = cleanUid(uid);
  if (!clean) return null;
  // R2-P3-S21-L3: strict read — a malformed/unreadable doc is a
  // fail-closed sentinel (disabled, no env fall-through), never
  // "absent" (which resolved env credentials + env write flags).
  let doc;
  try {
    doc = await readMcpConfigDocStrict(clean, SEARCH_CONSOLE_MCP_ID);
  } catch (err) {
    if (isMcpConfigTransientError(err)) throw err; // B06-M1
    return { enabled: false, configError: true, source: 'none' };
  }
  if (!doc) return null;
  const checked = await readMcpCredentialsForSpawnChecked(clean, SEARCH_CONSOLE_MCP_ID)
    .catch(() => ({ credentials: null, undecryptableFields: [] as string[], configError: true, transientError: false }));
  if (checked.transientError) throw new McpConfigTransientError(); // B06-M1
  if (checked.configError) return { enabled: false, configError: true, source: 'none' };
  const creds = checked.credentials;
  // L1 (audit slice 21): readMcpCredentialsForSpawn merges env over
  // the doc, so a partial stored trio used to arrive here already
  // completed from env — and hasSearchConsoleTrio(userConfig) in
  // resolveSearchConsoleConfigForTurn then returned true for the
  // mixed trio, defeating the "never mix halves" guard (it was dead
  // code in practice). Only trio fields actually STORED in the doc
  // count as user-config; env completion happens in the resolver,
  // whole-trio or not at all. Site fields are not credentials and
  // the resolver preserves the doc's sites over env's anyway, so
  // they keep the merged read.
  const storedFields = new Set(Object.keys(doc.credentials ?? {}));
  return {
    enabled: doc.enabled,
    ...(storedFields.has('clientId') && creds?.clientId ? { clientId: creds.clientId } : {}),
    ...(storedFields.has('clientSecret') && creds?.clientSecret ? { clientSecret: creds.clientSecret } : {}),
    ...(storedFields.has('refreshToken') && creds?.refreshToken ? { refreshToken: creds.refreshToken } : {}),
    ...(creds?.siteUrl ? { siteUrl: creds.siteUrl } : {}),
    ...(creds?.siteUrls ? { siteUrls: creds.siteUrls } : {}),
    ...(checked.undecryptableFields.length > 0 ? { credentialsUndecryptable: true } : {}),
    source: 'user-config',
  };
}

/** Store this user's Search Console MCP config via slice E's config
 * layer (the same writer the POST /api/mcp/config route uses, so
 * the doc shape is identical whichever path saves it). Credential
 * values are encrypted before they touch Firestore; the plaintext
 * is never stored. Validation runs BEFORE any store touch, so a bad
 * save is refused without writing anything. Throws when the cloud
 * store is unavailable — the route turns that into a 500, never a
 * silent "saved" that did not persist. */
export async function writeSearchConsoleMcpConfig(
  uid: string | null | undefined,
  input: { enabled: boolean; clientId?: string; clientSecret?: string; refreshToken?: string; siteUrl?: string; siteUrls?: string },
): Promise<void> {
  const clean = cleanUid(uid);
  if (!clean) throw new Error('A signed-in Google account is required to save Search Console MCP config.');
  validateSearchConsoleCredentials(input);
  const clientId = (input.clientId || '').trim();
  const clientSecret = (input.clientSecret || '').trim();
  const refreshToken = (input.refreshToken || '').trim();
  const siteUrl = (input.siteUrl || '').trim();
  const siteUrls = (input.siteUrls || '').trim();
  const credentials: Record<string, string> = {};
  if (clientId) credentials.clientId = clientId;
  if (clientSecret) credentials.clientSecret = clientSecret;
  if (refreshToken) credentials.refreshToken = refreshToken;
  if (siteUrl) credentials.siteUrl = siteUrl;
  if (siteUrls) credentials.siteUrls = siteUrls;
  await writeMcpConfigDoc(clean, SEARCH_CONSOLE_MCP_ID, {
    enabled: input.enabled,
    ...(Object.keys(credentials).length > 0 ? { credentials } : {}),
  });
}

/** Env defaults (Render env, owner-only use). A partial trio reads
 * as not-configured with partialTrio set, so the state can say so
 * honestly instead of spawning a server the upstream would refuse
 * to start. */
export function readSearchConsoleEnvConfig(): SearchConsoleMcpConfig {
  const clientId = (process.env.GSC_CLIENT_ID || '').trim();
  const clientSecret = (process.env.GSC_CLIENT_SECRET || '').trim();
  const refreshToken = (process.env.GSC_REFRESH_TOKEN || '').trim();
  const siteUrl = (process.env.GSC_SITE_URL || '').trim();
  const siteUrls = (process.env.GSC_SITE_URLS || '').trim();
  const filled = [clientId, clientSecret, refreshToken].filter((v) => v.length > 0).length;
  // A06-L4: env validated like stored credentials (partial trio
  // keeps its honest partialTrio state below).
  if (filled === 3 || siteUrl || siteUrls) {
    try {
      validateSearchConsoleCredentials({ clientId: filled === 3 ? clientId : '', clientSecret: filled === 3 ? clientSecret : '', refreshToken: filled === 3 ? refreshToken : '', siteUrl, siteUrls });
      if (siteUrls.length > 8192 || clientSecret.length > 8192 || refreshToken.length > 8192) throw new Error('too long');
    } catch {
      console.warn('[mcp] GSC_* env shape invalid — Search Console MCP disabled (fix env)');
      return { enabled: false, configError: true, source: 'none' };
    }
  }
  if (filled === 0) {
    return {
      enabled: false,
      ...(siteUrl ? { siteUrl } : {}),
      ...(siteUrls ? { siteUrls } : {}),
      source: 'none',
    };
  }
  if (filled < 3) {
    return {
      enabled: false,
      partialTrio: true,
      ...(siteUrl ? { siteUrl } : {}),
      ...(siteUrls ? { siteUrls } : {}),
      source: 'none',
    };
  }
  return {
    enabled: true,
    clientId,
    clientSecret,
    refreshToken,
    ...(siteUrl ? { siteUrl } : {}),
    ...(siteUrls ? { siteUrls } : {}),
    source: 'env',
  };
}

/** True when the config carries a complete OAuth trio. */
export function hasSearchConsoleTrio(config: SearchConsoleMcpConfig | null): boolean {
  return Boolean(config?.clientId && config?.clientSecret && config?.refreshToken);
}

/** Resolve the effective config for one owner's turn: the per-user
 * doc governs when present (its `enabled: false` beats env
 * defaults); otherwise the env defaults apply. Returns null when
 * the user has no usable config at all — the server stays disabled.
 * Never throws. A null uid returns null — env credentials are never
 * served without a verified identity. */
export async function resolveSearchConsoleConfigForTurn(
  uid: string | null | undefined,
): Promise<SearchConsoleMcpConfig | null> {
  if (!cleanUid(uid)) return null;
  const userConfig = await readSearchConsoleMcpConfig(uid);
  if (userConfig) {
    if (!userConfig.enabled) return { ...userConfig, source: 'user-config' };
    if (userConfig.credentialsUndecryptable) return { enabled: true, credentialsUndecryptable: true, source: 'none' };
    if (hasSearchConsoleTrio(userConfig)) return userConfig;
    // Doc exists, enabled, but no complete trio: fall through to
    // env for the CREDENTIALS only. A partial stored trio is never
    // completed from env (a half-stored trio is a mis-save, and
    // mixing halves across sources would hide it) — env must
    // supply the whole trio or nothing.
    const env = readSearchConsoleEnvConfig();
    if (!hasSearchConsoleTrio(env)) {
      // No complete trio anywhere: report honestly whether anything
      // at all was supplied (partial trio) or nothing was (absent).
      return env.partialTrio
        ? { enabled: true, partialTrio: true, source: 'none' }
        : { enabled: true, source: 'none' };
    }
    return {
      ...env,
      ...(userConfig.siteUrl ? { siteUrl: userConfig.siteUrl } : {}),
      ...(userConfig.siteUrls ? { siteUrls: userConfig.siteUrls } : {}),
    };
  }
  const env = readSearchConsoleEnvConfig();
  return hasSearchConsoleTrio(env) ? env : env.partialTrio ? { ...env, source: 'none' } : null;
}

// ---------------------------------------------------------------------------
// State + spawn — the optional behaviour
// ---------------------------------------------------------------------------

export type SearchConsoleMcpStatus = 'ready' | 'disabled' | 'not-configured';

export interface SearchConsoleMcpState {
  status: SearchConsoleMcpStatus;
  /** Human-readable, value-free reason (safe to show in UI/logs). */
  reason: string;
}

/** Honest state for the UI / boot log. Never throws; no credentials
 * in the reason. */
export function searchConsoleMcpState(config: SearchConsoleMcpConfig | null): SearchConsoleMcpState {
  if (!config) {
    return {
      status: 'not-configured',
      reason:
        'Search Console MCP is not configured: no per-user Search Console OAuth credentials and no GSC_CLIENT_ID / GSC_CLIENT_SECRET / GSC_REFRESH_TOKEN env vars. Add the OAuth trio (Keys tab) or set the env vars on Render.',
    };
  }
  if (config.configError) {
    return { status: 'not-configured', reason: 'Stored Search Console MCP config is malformed — re-save it in Keys → MCP Servers. The server stays off (no env fall-through) until then.' };
  }
  // Partial trio is checked BEFORE enabled: the env path reports a
  // partial trio as enabled:false, and 'disabled' would be the wrong
  // story — the owner did not disable it, they supplied an
  // incomplete credential set.
  if (config.partialTrio) {
    return {
      status: 'not-configured',
      reason:
        'Search Console MCP has only part of the OAuth trio (client ID, client secret and refresh token are needed together). Complete all three in Keys or in env.',
    };
  }
  if (!config.enabled) {
    return { status: 'disabled', reason: 'Search Console MCP is disabled for this user.' };
  }
  if (!hasSearchConsoleTrio(config)) {
    return {
      status: 'not-configured',
      reason:
        'Search Console MCP is enabled but has no OAuth credentials. Add the client ID, client secret and refresh token (Keys tab) or set GSC_CLIENT_ID / GSC_CLIENT_SECRET / GSC_REFRESH_TOKEN on Render.',
    };
  }
  if (!searchConsoleEntryPointExists()) {
    return {
      status: 'not-configured',
      reason: 'Search Console MCP server package is not installed (node_modules/@getmcpads/google-search-console-mcp-server missing).',
    };
  }
  return { status: 'ready', reason: 'Search Console MCP is configured.' };
}

/** Spawn argv: node <entry>. No extra args — everything the server
 * needs travels in env. Never npx, never a runtime download. */
export function buildSearchConsoleSpawnArgs(config: SearchConsoleMcpConfig): string[] {
  const entry = resolveSearchConsoleEntryPoint();
  if (!entry) return [];
  return [entry];
}

/** Spawn env: the OAuth trio (+ optional default site / allow-list)
 * travels in the child env only — never on argv (visible in `ps`),
 * never in a log line. The refresh token is exchanged by the child
 * for a short-lived access token; the child never sees the site's
 * other Google credentials. */
export function buildSearchConsoleSpawnEnv(config: SearchConsoleMcpConfig): Record<string, string> {
  if (!hasSearchConsoleTrio(config)) return {};
  const env: Record<string, string> = {
    GSC_CLIENT_ID: config.clientId as string,
    GSC_CLIENT_SECRET: config.clientSecret as string,
    GSC_REFRESH_TOKEN: config.refreshToken as string,
  };
  if (config.siteUrl) env.GSC_SITE_URL = config.siteUrl;
  if (config.siteUrls) env.GSC_SITE_URLS = config.siteUrls;
  return env;
}

export interface SearchConsoleSpawnSpec {
  command: 'node';
  args: string[];
  env: Record<string, string>;
}

/** Full spawn spec, or null when the server must not be spawned
 * (not configured / disabled / partial trio / no entry point). A
 * null here is normal — the server is optional and boot/turns
 * proceed without it. */
export function buildSearchConsoleSpawn(config: SearchConsoleMcpConfig | null): SearchConsoleSpawnSpec | null {
  if (!config || !config.enabled || !hasSearchConsoleTrio(config)) return null;
  const args = buildSearchConsoleSpawnArgs(config);
  if (args.length === 0) return null;
  return { command: 'node', args, env: buildSearchConsoleSpawnEnv(config) };
}

// ---------------------------------------------------------------------------
// Owner gating — REMOVED (audit slice 21, L6). This module used to carry
// a per-server owner gate (isSearchConsoleMcpAllowedForTurn /
// searchConsoleToolNamesForTurn) that duplicated the production path in
// server/mcp/tools.ts (getMcpTools / executeMcpTool + isMcpOwnerTurn)
// but was never called in production, so the two could drift silently.
// Turn scoping lives in tools.ts only now.
// ---------------------------------------------------------------------------

/** Prefix one raw server tool name (e.g. gsc_list_sites) for registration. */
export function prefixSearchConsoleToolName(rawName: string): string {
  return `${MCP_SEARCH_CONSOLE_TOOL_PREFIX}${rawName}`;
}

/** All 20 tools under their client-facing names. */
export function searchConsoleMcpToolNames(): string[] {
  return SEARCH_CONSOLE_MCP_TOOLS.map((t) => prefixSearchConsoleToolName(t));
}

// ---------------------------------------------------------------------------
// Secret scrubbing — no credential value in any log/error output
// ---------------------------------------------------------------------------

/** Remove every known secret value from text before logging it. Also
 * scrubs `GSC_CLIENT_SECRET=<value>` / `GSC_REFRESH_TOKEN=<value>`
 * assignments and any Google refresh-token-shaped string (`1//...`),
 * so a value that arrived through an unexpected path still never
 * lands in a log. */
export function scrubSearchConsoleSecrets(text: string, secrets: readonly (string | undefined | null)[]): string {
  let out = text || '';
  for (const secret of secrets) {
    const s = (secret || '').trim();
    if (s.length >= 8) out = out.split(s).join('[redacted]');
  }
  out = out.replace(/GSC_CLIENT_SECRET=\S+/g, 'GSC_CLIENT_SECRET=[redacted]');
  out = out.replace(/GSC_REFRESH_TOKEN=\S+/g, 'GSC_REFRESH_TOKEN=[redacted]');
  out = out.replace(/GSC_ACCESS_TOKEN=\S+/g, 'GSC_ACCESS_TOKEN=[redacted]');
  out = out.replace(/1\/\/[A-Za-z0-9_-]{8,}/g, '[redacted]');
  return out;
}
