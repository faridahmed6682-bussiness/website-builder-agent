// MCP server config — per-user enable toggles + credentials.
//
// Mounted from server.ts: registerMcpConfigRoutes(app). The client core
// (slices A–D) reads the effective config through readMcpCredentialsForSpawn
// / mcpServerEnabledForSpawn at spawn time; this module owns the HTTP
// surface (GET/POST /api/mcp/config) and the Firestore store.
//
//   GET  /api/mcp/config   list the MCP servers with enabled state +
//                          whether credentials are set — NEVER a
//                          credential value, only booleans.
//   POST /api/mcp/config   set enabled + save credentials for one server.
//
// Store (mirrors the key-pool shape in server/agent/userKeyPools.ts):
//
//   nexus_users/{uid}/mcp/{serverId}
//     { ownerUid, serverId, schemaVersion: 1, enabled, credentials?,
//       allowedRepos?, writeEnabled?, updatedAtMs }
//
//   credentials is { <field>: <encrypted string> } — each value is one
//   opaque string from encryptSecretString (AES-256-GCM, same key as the
//   key pools). Plaintext is never written, never logged, never returned.
//   allowedRepos (github only) is the repo allow-list for write tools —
//   a write to a repo outside the list is refused, and with no list at
//   all every write is refused (default-deny). writeEnabled (supabase,
//   stripe, railway) lifts the default read-only mode; false/absent
//   means read-only (Supabase spawns with --read-only; Stripe/Railway
//   write tools are refused at call time).
//
// Auth (fail closed, same identity path as the router-keys routes):
// the acting uid comes ONLY from the verified Google identity for this
// request's pairing cookie (getGoogleIdentity(resolvePairingId(req))) —
// never from the request body/query. A caller with no pairing cookie
// or no stored identity is signed out → 401. Only an owner/admin
// (isAdmin on the verified email) may read/write the owner-only
// servers (github, supabase, stripe, sentry, search-console,
// railway) or write anything at all; a signed-in
// non-owner GET sees only the read-only servers' enabled state and
// POST always 403s for them. A non-owner can never read or write
// another user's config — the Firestore ref is built from the token
// uid, and every read asserts ownerUid === uid.
//
// Env defaults (server-side, owner-only use): SUPABASE_ACCESS_TOKEN /
// SUPABASE_PROJECT_REF count as configured credentials for supabase
// when no stored credentials exist; MCP_<SERVER>_ENABLED
// (MCP_GITHUB_ENABLED, MCP_SUPABASE_ENABLED, MCP_CONTEXT7_ENABLED,
// MCP_SEQUENTIAL_THINKING_ENABLED) overrides the default enabled state
// ('1'/'true'/'yes' on, '0'/'false'/'no' off). Unset: read-only servers
// default on, owner-only servers default off — except supabase, which
// defaults on when SUPABASE_ACCESS_TOKEN is set (the owner put a token
// in env, so the server is usable).
import type { Express, Request, Response } from 'express';
import { routeErrorMessage as errorMessage, routeErrorStatus as errorStatus } from '../agent/keyScrub.ts';
import type { Firestore } from 'firebase-admin/firestore';
import { resolvePairingId } from '../auth.ts';
import { getGoogleIdentity, verifyFirebaseIdToken, roleForEmail } from '../agent/googleSignIn.ts';
import { getGitHubConnection } from '../agent/githubAuth.ts';
import { getFirestoreDb } from '../agent/durableMemory.ts';
import { encryptSecretString, decryptSecretString } from '../agent/userKeyPools.ts';
import { McpConfigTransientError, isMcpConfigTransientError } from './types.ts';

// H5 (MCP audit): the helpers below refuse a null uid INSIDE
// themselves (fail closed at the helper level, not just at the
// caller). A null uid means "no verified identity" — server-wide env
// credentials or env defaults must never be served without a user:
// readMcpCredentialsForSpawn(null, …) returns null even when env
// vars are set, and mcpServerEnabledForSpawn(null, …) returns false
// even for a read-only server whose env default is on. The client
// core (config.ts) adds its own null-uid refusal on top; both layers
// must hold. (The one exception is the *route* layer, which reads
// the env default only to *display* the toggle state for a verified
// signed-in uid — never for a null uid.)
export type McpServerId = 'github' | 'supabase' | 'context7' | 'sequential-thinking' | 'stripe' | 'sentry' | 'search-console' | 'railway' | 'gemini-docs';

/** UI-facing server catalog entry. Named McpServerUiDef (not
 * McpServerDef) on purpose: the spawn def is server/mcp/types.ts
 * McpServerDef — two types with one name in one directory was a
 * real misread risk, so the UI shape carries its own name. */
export interface McpServerUiDef {
  id: McpServerId;
  name: string;
  description: string;
  /** Owner/admin-only: a signed-in non-owner never sees this server. */
  ownerOnly: boolean;
  /** Credential fields this server accepts (empty = none). */
  credentialFields: Array<{ field: string; label: string; input: 'password' | 'text' }>;
}

export const MCP_SERVERS: readonly McpServerUiDef[] = [
  {
    id: 'github',
    name: 'GitHub',
    description: 'Read and write repos, issues and pull requests from the agent.',
    ownerOnly: true,
    credentialFields: [],
  },
  {
    id: 'supabase',
    name: 'Supabase',
    description: 'Query and manage the Supabase project — tables, SQL and auth — from the agent.',
    ownerOnly: true,
    credentialFields: [
      { field: 'accessToken', label: 'Access token', input: 'password' },
      { field: 'projectRef', label: 'Project ref', input: 'text' },
    ],
  },
  {
    id: 'context7',
    name: 'Context7',
    description: 'Up-to-date library documentation for the coder — no sign-in needed.',
    ownerOnly: false,
    credentialFields: [],
  },
  {
    id: 'sequential-thinking',
    name: 'Sequential Thinking',
    description: 'Step-by-step reasoning helper for planning and debugging — no sign-in needed.',
    ownerOnly: false,
    credentialFields: [],
  },
  {
    id: 'stripe',
    name: 'Stripe',
    description: 'Customers, payments, invoices, subscriptions and refunds — real money, read-only until writes are allowed.',
    ownerOnly: true,
    credentialFields: [
      { field: 'apiKey', label: 'Agent API key (restricted key, rk_…)', input: 'password' },
    ],
  },
  {
    id: 'sentry',
    name: 'Sentry',
    description: 'Read-only error tracking — inspect issues, events, traces and monitors for your projects.',
    ownerOnly: true,
    credentialFields: [
      { field: 'accessToken', label: 'User Auth Token', input: 'password' },
      { field: 'host', label: 'Sentry host (optional, self-hosted only)', input: 'text' },
    ],
  },
  {
    id: 'search-console',
    name: 'Google Search Console',
    description: 'Search performance (clicks, impressions, CTR, position) and URL inspection — read-only.',
    ownerOnly: true,
    credentialFields: [
      { field: 'clientId', label: 'Google OAuth client ID', input: 'password' },
      { field: 'clientSecret', label: 'Google OAuth client secret', input: 'password' },
      { field: 'refreshToken', label: 'Refresh token (webmasters.readonly scope)', input: 'password' },
      { field: 'siteUrl', label: 'Default property (optional)', input: 'text' },
      { field: 'siteUrls', label: 'Allowed properties (optional, comma-separated)', input: 'text' },
    ],
  },
  {
    id: 'gemini-docs',
    name: 'Gemini API Docs',
    description: 'Official Gemini API documentation search — no sign-in needed.',
    ownerOnly: false,
    credentialFields: [],
  },
  {
    id: 'railway',
    name: 'Railway',
    description: 'Deploy and manage Railway projects, services and variables. Destructive actions need your explicit ask.',
    ownerOnly: true,
    credentialFields: [
      { field: 'apiToken', label: 'API token', input: 'password' },
    ],
  },
];

export function isMcpServerId(value: unknown): value is McpServerId {
  return value === 'github' || value === 'supabase' || value === 'context7' || value === 'sequential-thinking'
    || value === 'stripe' || value === 'sentry' || value === 'search-console' || value === 'railway'
    || value === 'gemini-docs';
}

function mcpServerDef(id: McpServerId): McpServerUiDef {
  return MCP_SERVERS.find((s) => s.id === id) as McpServerUiDef;
}

// ---------------------------------------------------------------------------
// Env defaults
// ---------------------------------------------------------------------------

function envFlag(name: string): boolean | null {
  const raw = (process.env[name] || '').trim().toLowerCase();
  if (raw === '1' || raw === 'true' || raw === 'yes') return true;
  if (raw === '0' || raw === 'false' || raw === 'no') return false;
  return null;
}

function envEnabledName(id: McpServerId): string {
  return `MCP_${id.replace(/-/g, '_').toUpperCase()}_ENABLED`;
}

/** C25-M1: sequential-thinking upstream requires Node >=24. The def
 * field alone was bypassed by this env-default path (the normal
 * enable route), so the gate lives here; env flag still overrides. */
export function sequentialThinkingDefaultEnabled(
  nodeMajor: number = Number(process.versions.node.split('.')[0]),
): boolean {
  return nodeMajor >= 24;
}

/** Effective default enabled state when the user stored no toggle. */
export function mcpEnvDefaultEnabled(id: McpServerId): boolean {
  const flag = envFlag(envEnabledName(id));
  if (flag !== null) return flag;
  if (id === 'context7') return true;
  if (id === 'gemini-docs') return true;
  if (id === 'sequential-thinking') return sequentialThinkingDefaultEnabled();
  if (id === 'supabase') return Boolean((process.env.SUPABASE_ACCESS_TOKEN || '').trim());
  if (id === 'stripe') return Boolean((process.env.STRIPE_SECRET_KEY || '').trim());
  if (id === 'sentry') return Boolean((process.env.SENTRY_AUTH_TOKEN || '').trim());
  if (id === 'search-console') {
    return Boolean((process.env.GSC_CLIENT_ID || '').trim())
      && Boolean((process.env.GSC_CLIENT_SECRET || '').trim())
      && Boolean((process.env.GSC_REFRESH_TOKEN || '').trim());
  }
  if (id === 'railway') return Boolean((process.env.RAILWAY_API_TOKEN || '').trim());
  return false;
}

/** Credentials supplied by env vars (owner-only use). Supabase only
 * in the original code; Stripe, Sentry, Search Console and Railway
 * follow the same shape: GitHub authenticates through the connected
 * GitHub account (OAuth), never through an env token here. */
export function mcpEnvCredentials(id: McpServerId): Record<string, string> {
  const out: Record<string, string> = {};
  if (id === 'supabase') {
    const token = (process.env.SUPABASE_ACCESS_TOKEN || '').trim();
    const ref = (process.env.SUPABASE_PROJECT_REF || '').trim();
    if (token) out.accessToken = token;
    if (ref) out.projectRef = ref;
    return out;
  }
  if (id === 'stripe') {
    const key = (process.env.STRIPE_SECRET_KEY || '').trim();
    if (key) out.apiKey = key;
    return out;
  }
  if (id === 'sentry') {
    const token = (process.env.SENTRY_AUTH_TOKEN || '').trim();
    const host = (process.env.SENTRY_HOST || '').trim();
    if (token) out.accessToken = token;
    if (host) out.host = host;
    return out;
  }
  if (id === 'search-console') {
    const clientId = (process.env.GSC_CLIENT_ID || '').trim();
    const clientSecret = (process.env.GSC_CLIENT_SECRET || '').trim();
    const refreshToken = (process.env.GSC_REFRESH_TOKEN || '').trim();
    const siteUrl = (process.env.GSC_SITE_URL || '').trim();
    const siteUrls = (process.env.GSC_SITE_URLS || '').trim();
    if (clientId) out.clientId = clientId;
    if (clientSecret) out.clientSecret = clientSecret;
    if (refreshToken) out.refreshToken = refreshToken;
    if (siteUrl) out.siteUrl = siteUrl;
    if (siteUrls) out.siteUrls = siteUrls;
    return out;
  }
  if (id === 'railway') {
    const token = (process.env.RAILWAY_API_TOKEN || '').trim();
    if (token) out.apiToken = token;
    return out;
  }
  return out;
}

/** B06-L1: env-granted writes (doc absent only — a present doc's
 * writeEnabled governs, mirroring the per-server resolvers). */
export function mcpEnvWriteEnabled(id: McpServerId): boolean {
  const name = id === 'supabase' ? 'SUPABASE_MCP_ALLOW_WRITES'
    : id === 'stripe' ? 'STRIPE_MCP_ALLOW_WRITES'
    : id === 'railway' ? 'RAILWAY_MCP_ALLOW_WRITES' : null;
  return name !== null && (process.env[name] || '').trim().toLowerCase() === '1';
}

/** B06-L1: env repo allow-list (union with the doc list, mirroring
 * resolveGitHubAllowedRepos). */
export function mcpEnvAllowedRepos(): string[] {
  const out: string[] = [];
  for (const part of (process.env.GITHUB_MCP_ALLOWED_REPOS || '').split(',')) {
    const clean = part.trim().toLowerCase();
    if (clean && isGitHubRepoAllowEntry(clean) && !out.includes(clean)) out.push(clean);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Firestore store (test override mirrors userKeyPools.ts)
// ---------------------------------------------------------------------------

export interface McpConfigDoc {
  ownerUid: string;
  serverId: McpServerId;
  schemaVersion: 1;
  enabled: boolean;
  /** { <field>: <encrypted string> } — opaque ciphertext, never plaintext. */
  credentials?: Record<string, string>;
  /** GitHub only: repos (`owner/repo`) write tools may touch. Absent
   * = no repo is allowed (default-deny for writes). */
  allowedRepos?: string[];
  /** Supabase + Stripe + Railway only: true lifts the default
   * read-only mode (Supabase then spawns WITHOUT --read-only;
   * Stripe's and Railway's call-time write gates then allow write
   * tools). Absent/false = read-only. */
  writeEnabled?: boolean;
  updatedAtMs: number;
}

/** One `owner/repo` allow-list entry: two non-empty path segments,
 * no slashes inside a segment, no leading dash (flag injection). */
export function isGitHubRepoAllowEntry(value: unknown): value is string {
  return typeof value === 'string'
    && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)
    && !value.startsWith('-')
    && !value.includes('/-');
}

/** Normalize + validate a caller-supplied repo allow-list: trims,
 * lower-cases (GitHub repo names are case-insensitive), dedupes,
 * caps at 50 entries. Throws on the first bad entry — a bad list is
 * refused outright, never silently trimmed to a smaller allow-list. */
export function normalizeGitHubAllowedRepos(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error('allowedRepos must be an array of "owner/repo" strings.');
  if (value.length > 50) throw new Error('allowedRepos holds at most 50 repos.');
  const out: string[] = [];
  for (const entry of value) {
    if (!isGitHubRepoAllowEntry(entry)) {
      throw new Error(`Bad repo in allowedRepos: ${typeof entry === 'string' ? entry : '(not a string)'}. Use "owner/repo".`);
    }
    const clean = (entry as string).trim().toLowerCase();
    if (!out.includes(clean)) out.push(clean);
  }
  return out;
}

let dbOverride: Firestore | null | undefined;
export function setMcpConfigDbForTests(db: Firestore | null): void {
  dbOverride = db;
}

function getDb(): Firestore | null {
  if (dbOverride !== undefined) return dbOverride;
  return getFirestoreDb();
}

function mcpDocRef(db: Firestore, uid: string, serverId: McpServerId) {
  return db
    .collection('nexus_users').doc(uid)
    .collection('mcp').doc(serverId);
}

function isMcpConfigDoc(value: unknown, expectedServerId: McpServerId): value is McpConfigDoc {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  // R2-P2-S21-L5: the doc must be FOR this server and schema — a
  // mismatched serverId/schemaVersion is malformed, not a config to
  // honour (it used to pass and read as some other server's toggle).
  if (typeof v.ownerUid !== 'string' || v.serverId !== expectedServerId) return false;
  if (v.schemaVersion !== 1) return false;
  if (typeof v.enabled !== 'boolean') return false;
  if (v.credentials !== undefined) {
    if (!v.credentials || typeof v.credentials !== 'object' || Array.isArray(v.credentials)) return false;
    for (const val of Object.values(v.credentials as Record<string, unknown>)) {
      if (typeof val !== 'string') return false;
    }
  }
  if (v.allowedRepos !== undefined) {
    if (!Array.isArray(v.allowedRepos)) return false;
    for (const entry of v.allowedRepos as unknown[]) {
      if (!isGitHubRepoAllowEntry(entry)) return false;
    }
  }
  if (v.writeEnabled !== undefined && typeof v.writeEnabled !== 'boolean') return false;
  return true;
}

/** Read one server's stored config for this user, or null when absent,
 * unavailable, or owned by someone else (tampered ownerUid reads as
 * not-found, never returned). Never throws. */
export async function readMcpConfigDoc(uid: string | null | undefined, serverId: McpServerId): Promise<McpConfigDoc | null> {
  return readMcpConfigDocStrict(uid, serverId).catch(() => null);
}

/** Strict read (M3): same as readMcpConfigDoc, but a Firestore read
 * FAILURE throws instead of reading as "absent" — the caller must
 * decide the failure direction deliberately (config.ts fails closed
 * for owner-only servers, open for read-only ones). R2-P2-S21-L5: an
 * EXISTING but malformed doc (bad shape, wrong serverId/schema, or
 * ownerUid mismatch) also throws — it used to read as "absent" and
 * silently re-enable the env default for a server the owner may
 * have disabled. Null means truly absent / no store. */
export async function readMcpConfigDocStrict(uid: string | null | undefined, serverId: McpServerId): Promise<McpConfigDoc | null> {
  const clean = (uid || '').trim();
  if (!clean || !isMcpServerId(serverId)) return null;
  const db = getDb();
  if (!db) return null;
  let snap;
  try {
    snap = await mcpDocRef(db, clean, serverId).get();
  } catch (err) {
    // B06-M1: transport failure is TRANSIENT, distinct from a
    // malformed doc (parseMcpConfigSnap below, plain Error).
    throw new McpConfigTransientError(err instanceof Error ? err.message : 'MCP config read failed');
  }
  return parseMcpConfigSnap(snap, clean, serverId);
}

/** Strict snapshot parse shared by the strict read and the
 * transactional write (R2-P3-S21-L7): absent -> null; present but
 * malformed / owner-mismatched -> throw, never read as absent. */
function parseMcpConfigSnap(
  snap: { exists: boolean; data: () => unknown },
  uid: string,
  serverId: McpServerId,
): McpConfigDoc | null {
  if (!snap.exists) return null;
  const data: unknown = snap.data();
  if (!isMcpConfigDoc(data, serverId) || data.ownerUid !== uid) {
    throw new Error(`Stored MCP config for ${serverId} is malformed — re-save it in Keys → MCP Servers.`);
  }
  return data;
}

/** Store one server's config for this user. Credential values in
 * `credentials` are PLAINTEXT here and are encrypted before the write;
 * the stored doc holds ciphertext only. Merges with the existing doc:
 * omitted credential fields keep their stored (encrypted) value, an
 * omitted `enabled` keeps the stored toggle. Throws when the store is
 * unavailable — the route turns that into a 500, never a silent
 * "saved" that did not persist. Throws (never silently skips) on an
 * empty or non-string credential value, a bad allowedRepos entry, or
 * a non-boolean writeEnabled — a bad save is refused outright. */
export async function writeMcpConfigDoc(
  uid: string,
  serverId: McpServerId,
  patch: { enabled?: boolean; credentials?: Record<string, string | null>; allowedRepos?: string[]; writeEnabled?: boolean },
): Promise<McpConfigDoc> {
  const clean = (uid || '').trim();
  if (!clean) throw new Error('A signed-in Google account is required to save MCP settings.');
  if (!isMcpServerId(serverId)) throw new Error('Unknown MCP server.');
  if (patch.allowedRepos !== undefined && serverId !== 'github') {
    throw new Error('allowedRepos applies to the GitHub server only.');
  }
  if (patch.writeEnabled !== undefined && serverId !== 'supabase' && serverId !== 'stripe' && serverId !== 'railway') {
    throw new Error('writeEnabled applies to the Supabase, Stripe and Railway servers only.');
  }
  const allowedRepos = patch.allowedRepos !== undefined
    ? normalizeGitHubAllowedRepos(patch.allowedRepos)
    : undefined;
  if (patch.writeEnabled !== undefined && typeof patch.writeEnabled !== 'boolean') {
    throw new Error('writeEnabled must be a boolean.');
  }
  const db = getDb();
  if (!db) throw new Error('MCP settings storage is not configured.');
  // Encrypt the patch BEFORE the transaction: ciphertext does not
  // depend on the existing doc, and a transaction callback may be
  // retried — it must stay free of side effects.
  const encryptedPatch: Record<string, string> = {};
  const clearedFields: string[] = [];
  for (const [field, value] of Object.entries(patch.credentials ?? {})) {
    // R2-P2-S21-L3: an explicit null CLEARS the stored field — the
    // only way to unset an optional scope field (Sentry host,
    // Supabase projectRef, Search Console sites) or remove a
    // compromised token. Anything else empty/non-string is an
    // honest error (Low (f)), never a silent skip.
    if (value === null) {
      clearedFields.push(field);
      continue;
    }
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error(`Credential field ${field} must be a non-empty string.`);
    }
    encryptedPatch[field] = await encryptSecretString(value, `${clean}:${serverId}:${field}`);
  }
  // R2-P3-S21-L7: read-merge-write inside a Firestore transaction.
  // The old shape (strict-read, merge in memory, full-doc set) let
  // two overlapping saves for the same server both read the same
  // existing doc, and the second set silently dropped the first
  // save's fields while both reported success. The transaction
  // retries on contention, so each save merges against the latest
  // committed doc. R2-P2-S21-L5 strictness is preserved inside:
  // a malformed existing doc throws and fails the save.
  const ref = mcpDocRef(db, clean, serverId);
  return db.runTransaction(async (tx) => {
    const existing = parseMcpConfigSnap(await tx.get(ref), clean, serverId);
    const encrypted: Record<string, string> = { ...(existing?.credentials ?? {}) };
    for (const field of clearedFields) delete encrypted[field];
    Object.assign(encrypted, encryptedPatch);
    const doc: McpConfigDoc = {
      ownerUid: clean,
      serverId,
      schemaVersion: 1,
      enabled: patch.enabled !== undefined ? patch.enabled : existing?.enabled ?? mcpEnvDefaultEnabled(serverId),
      ...(Object.keys(encrypted).length > 0 ? { credentials: encrypted } : {}),
      ...(allowedRepos !== undefined ? { allowedRepos } : existing?.allowedRepos !== undefined ? { allowedRepos: existing.allowedRepos } : {}),
      ...(patch.writeEnabled !== undefined ? { writeEnabled: patch.writeEnabled } : existing?.writeEnabled !== undefined ? { writeEnabled: existing.writeEnabled } : {}),
      updatedAtMs: Date.now(),
    };
    // Full-doc set, NOT merge: the doc above is complete (existing
    // fields carried over explicitly), and merge would resurrect a
    // cleared credential field by retaining the old credentials map
    // when the new doc omits it (R2-P2-S21-L3).
    tx.set(ref, doc);
    return doc;
  });
}

/** Decrypted credentials for the client core at spawn time ONLY.
 * Stored credentials win over env credentials; a stored value that
 * cannot be decrypted is removed from the result entirely (logged
 * without values) — even when env supplies the same field, so a
 * half-stored credential never silently resolves to a mix of stored
 * and env values (L2, audit round 2). Returns null when neither
 * source has anything. Never called from a route.
 * H5: a null uid returns null — env credentials are never served
 * without a verified identity. */
export async function readMcpCredentialsForSpawn(
  uid: string | null | undefined,
  serverId: McpServerId,
): Promise<Record<string, string> | null> {
  const { credentials } = await readMcpCredentialsForSpawnChecked(uid, serverId);
  return credentials;
}

export interface McpCredentialsChecked {
  credentials: Record<string, string> | null;
  undecryptableFields: string[];
  /** R2-P3-S21-L3: the stored doc exists but is malformed /
   * unreadable. Credentials are null and NO env fall-through was
   * applied — resolvers must fail closed, not resolve env
   * credentials/write flags for a doc the owner may have disabled. */
  configError?: boolean;
  /** B06-M1: configError was a transient read failure, not a
   * malformed doc — resolvers rethrow so the resolver-error path
   * (stale declarations / local fallback) can engage. */
  transientError?: boolean;
}

/** R2-P2-S21-L2: like readMcpCredentialsForSpawn, but also reports
 * which STORED fields failed to decrypt. "Stored but undecryptable"
 * must not read as "absent": resolvers fail the spawn closed (no
 * env fall-through, no scope widening from a dropped projectRef /
 * host / siteUrls) and serverStatus surfaces it, instead of
 * silently running as the env account or unscoped. */
export async function readMcpCredentialsForSpawnChecked(
  uid: string | null | undefined,
  serverId: McpServerId,
): Promise<McpCredentialsChecked> {
  const clean = (uid || '').trim();
  if (!clean) return { credentials: null, undecryptableFields: [] };
  const env = mcpEnvCredentials(serverId);
  // R2-P3-S21-L3: strict read — the non-strict read treated a
  // malformed doc as absent and returned ENV credentials with no
  // flag, so any caller reaching this resolver without the enabled
  // gate spawned as the env account.
  let doc: McpConfigDoc | null;
  try {
    doc = await readMcpConfigDocStrict(clean, serverId);
  } catch (err) {
    console.error(`[mcp-config] Stored MCP config for ${serverId} is malformed or unreadable — refusing env credential fall-through.`);
    return { credentials: null, undecryptableFields: [], configError: true, transientError: isMcpConfigTransientError(err) };
  }
  const out: Record<string, string> = { ...env };
  const undecryptableFields: string[] = [];
  if (doc?.credentials) {
    for (const [field, serialized] of Object.entries(doc.credentials)) {
      const value = await decryptSecretString(serialized, `${clean}:${serverId}:${field}`);
      if (value === null) {
        console.error('[mcp-config] A stored MCP credential could not be decrypted — it must be re-entered.');
        // L2 (audit round 2): the field must read ABSENT, not fall
        // back to env — `out` starts as {...env}, so a bare
        // `continue` left the env value in place and a stored-but-
        // undecryptable field silently resolved to env's.
        delete out[field];
        undecryptableFields.push(field);
        continue;
      }
      out[field] = value;
    }
  }
  return {
    credentials: Object.keys(out).length > 0 ? out : null,
    undecryptableFields,
  };
}

/** Effective enabled state for the client core at spawn time: the
 * owner's stored toggle, else the env default. H5: a signed-out
 * caller (no uid) gets false — the env default is never served
 * without a verified identity. (Use isMcpServerEnabledForUser in
 * config.ts when the failure direction matters: it fails closed for
 * owner-only servers and open for read-only ones on a config-read
 * error; this helper reads as "absent" on any read failure.) */
export async function mcpServerEnabledForSpawn(
  uid: string | null | undefined,
  serverId: McpServerId,
): Promise<boolean> {
  const clean = (uid || '').trim();
  if (!clean) return false;
  try {
    const doc = await readMcpConfigDocStrict(clean, serverId);
    return doc ? doc.enabled : mcpEnvDefaultEnabled(serverId);
  } catch {
    // R2-P2-S21-L5: unreadable/malformed doc fails CLOSED for
    // owner-only servers instead of re-enabling the env default.
    return mcpServerDef(serverId).ownerOnly ? false : mcpEnvDefaultEnabled(serverId);
  }
}

// ---------------------------------------------------------------------------
// Public (safe-to-send) view — booleans only, never a credential value.
// ---------------------------------------------------------------------------

export interface McpServerStatus {
  id: McpServerId;
  name: string;
  description: string;
  ownerOnly: boolean;
  enabled: boolean;
  /** A credential is stored (or supplied by env / connected account). */
  credentialsSet: boolean;
  /** An owner-only server that still needs a credential to be usable. */
  needsCredentials: boolean;
  /** GitHub only: repos write tools may touch (empty = none allowed). */
  allowedRepos?: string[];
  /** Supabase + Stripe + Railway only: true = writes allowed
   * (Supabase spawns WITHOUT --read-only; Stripe's and Railway's
   * call-time gates allow write tools). */
  writeEnabled?: boolean;
  /** Credential fields this server accepts (field names + labels only
   * — never values). The Keys UI renders its entry form from this. */
  credentialFields: Array<{ field: string; label: string; input: 'password' | 'text' }>;
  /** R2-P2-S21-L2: a stored credential cannot be decrypted — the
   * server will not spawn until it is re-entered (no env fallback). */
  credentialsUndecryptable?: boolean;
  /** R2-P2-S21-L5: the stored config doc is malformed/unreadable. */
  configError?: boolean;
}

async function serverStatus(
  uid: string | null,
  serverId: McpServerId,
  githubConnected: boolean,
): Promise<McpServerStatus> {
  const def = mcpServerDef(serverId);
  let doc: McpConfigDoc | null = null;
  let configError = false;
  if (uid) {
    try {
      doc = await readMcpConfigDocStrict(uid, serverId);
    } catch {
      configError = true;
    }
  }
  // R2-P2-S21-L5: a malformed/unreadable doc must not display (or
  // act as) the env default for an owner-only server.
  const enabled = configError
    ? (def.ownerOnly ? false : mcpEnvDefaultEnabled(serverId))
    : doc ? doc.enabled : mcpEnvDefaultEnabled(serverId);
  // R2-P2-S21-L2: surface undecryptable stored credentials instead
  // of counting key presence as "set".
  let credentialsUndecryptable = false;
  if (uid && doc?.credentials && Object.keys(doc.credentials).length > 0) {
    const checked = await readMcpCredentialsForSpawnChecked(uid, serverId).catch(
      () => ({ credentials: null, undecryptableFields: [] as string[] }),
    );
    credentialsUndecryptable = checked.undecryptableFields.length > 0;
  }
  // L2 (audit slice 21): credentialsSet must mean "usable" — a
  // partial env credential (SUPABASE_PROJECT_REF with no token,
  // SENTRY_HOST with no token, GSC_SITE_URL with no trio) used to
  // report credentialsSet: true and needsCredentials: false while
  // the server could not spawn. Each server now checks for the
  // fields its spawn actually needs, counting a stored field (key
  // present in the doc — values are ciphertext, presence is
  // enough) or an env-supplied one. Stripe/Railway have a single
  // token field, so any field present already means usable.
  const storedFields = new Set(Object.keys(doc?.credentials ?? {}));
  const envCreds = mcpEnvCredentials(serverId);
  let credentialsSet = false;
  if (serverId === 'supabase') {
    credentialsSet = storedFields.has('accessToken') || envCreds.accessToken !== undefined;
  } else if (serverId === 'github') {
    credentialsSet = storedFields.size > 0 || githubConnected;
  } else if (serverId === 'sentry') {
    credentialsSet = storedFields.has('accessToken') || envCreds.accessToken !== undefined;
  } else if (serverId === 'search-console') {
    // The OAuth trio must be complete — counting the merged set
    // (stored + env), which is what the spawn path reads.
    credentialsSet = ['clientId', 'clientSecret', 'refreshToken'].every(
      (f) => storedFields.has(f) || envCreds[f] !== undefined,
    );
  } else {
    // Stripe, Railway: a stored credential (any field) or an
    // env-supplied one counts as configured.
    credentialsSet = storedFields.size > 0 || Object.keys(envCreds).length > 0;
  }
  if (credentialsUndecryptable || configError) credentialsSet = false;
  return {
    id: def.id,
    name: def.name,
    description: def.description,
    ownerOnly: def.ownerOnly,
    enabled,
    credentialsSet,
    needsCredentials: def.ownerOnly && !credentialsSet,
    ...(credentialsUndecryptable ? { credentialsUndecryptable: true } : {}),
    ...(configError ? { configError: true } : {}),
    // B06-L1: EFFECTIVE values (doc ?? env / doc ∪ env), mirroring
    // the resolvers — the UI must not show read-only/no-repos while
    // spawn is writable, nor hide that a doc save flips env writes.
    ...(serverId === 'github' ? { allowedRepos: configError ? [] : [...new Set([...(doc?.allowedRepos ?? []), ...mcpEnvAllowedRepos()])] } : {}), // C06-L3
    ...(serverId === 'supabase' || serverId === 'stripe' || serverId === 'railway'
      ? { writeEnabled: configError ? false : doc ? doc.writeEnabled === true : mcpEnvWriteEnabled(serverId) }
      : {}),
    credentialFields: def.credentialFields,
  };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

interface ActingIdentity {
  uid: string;
  email: string;
  isOwner: boolean;
}

/** Detailed acting-identity result (S3 bridge + F3 M1).
 * `pairingBoundToUid` is true ONLY when the pairing slot's stored
 * identity uid equals the acting uid — an empty slot with a Bearer
 * identity, a slot-read failure, and a Bearer with no pairing are
 * all UNBOUND: the slot's owner pairing / admin identity / GitHub
 * connection belong to the slot, not to the acting uid, and must
 * never be lent to it. `bearerRejected` distinguishes a presented
 * Bearer that failed verification (or verified as a different uid
 * than the slot) from plain signed-out, so bridge routes can 401
 * the former while answering signed-out list calls with []. */
export interface ActingIdentityResult {
  identity: ActingIdentity | null;
  pairingId: string | null;
  pairingBoundToUid: boolean;
  bearerRejected: boolean;
}

/** The verified identity for this request, in detail. The pairing
 * slot identity and a presented Bearer are reconciled here, once:
 * mismatch or an unverifiable Bearer rejects the request identity
 * outright (never silently act as the slot); a Bearer over an
 * empty/unreadable/absent slot acts as the Bearer uid, unbound.
 * A caller with NO pairing cookie never inherits the legacy
 * (null-pairing) slot — a cookie-less visitor cannot ride the last
 * signed-in identity; only its own verified Bearer counts. */
export async function actingIdentityDetailed(req: Request): Promise<ActingIdentityResult> {
  const pairingId = resolvePairingId(req);
  let identity = null;
  if (pairingId) {
    try {
      identity = await getGoogleIdentity(pairingId);
    } catch {
      // Slot unreadable: identity stays null, but a presented Bearer
      // is STILL verified below (L1) — an invalid Bearer must 401,
      // not degrade to signed-out, just because the slot read threw.
      identity = null;
    }
  }
  // Pass3 C01-L8: a presented Bearer is the caller's claimed
  // identity — if it does not verify, or verifies as a DIFFERENT
  // uid than the pairing slot, never silently act as the slot.
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && /^Bearer\s+/i.test(authHeader)) {
    try {
      const profile = await verifyFirebaseIdToken(authHeader.replace(/^Bearer\s+/i, '').trim());
      if (identity && identity.uid !== profile.uid) {
        return { identity: null, pairingId, pairingBoundToUid: false, bearerRejected: true };
      }
      return {
        identity: {
          uid: profile.uid,
          email: profile.email,
          // Bound slot admin counts too (pre-refactor semantics:
          // a matching Bearer fell through to the slot identity).
          isOwner: roleForEmail(profile.email, profile.email_verified) === 'admin'
            || (identity !== null && identity.uid === profile.uid && identity.role === 'admin'),
        },
        pairingId,
        // Bound only when the slot itself holds this same uid; an
        // empty slot (or no pairing / unreadable slot) is unbound.
        pairingBoundToUid: identity !== null && identity.uid === profile.uid,
        bearerRejected: false,
      };
    } catch {
      return { identity: null, pairingId, pairingBoundToUid: false, bearerRejected: true };
    }
  }
  if (!identity) {
    return { identity: null, pairingId, pairingBoundToUid: false, bearerRejected: false };
  }
  // R2-P2-S06-H1: owner = the verified-derived role, never the
  // email address alone (an unverified admin email is not owner).
  return {
    identity: { uid: identity.uid, email: identity.email, isOwner: identity.role === 'admin' },
    pairingId,
    pairingBoundToUid: true,
    bearerRejected: false,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}



export function registerMcpConfigRoutes(app: Express): void {
  app.get('/api/mcp/config', (req: Request, res: Response) => {
    void (async () => {
      try {
        const detailed = await actingIdentityDetailed(req);
        const identity = detailed.identity;
        if (!identity) {
          return res.status(401).json({ error: 'Sign in with Google first — MCP settings need a signed-in account.' });
        }
        // A signed-in non-owner sees only the read-only servers' enabled
        // state — no owner-only server, no credential info, no Firestore
        // read of anyone's config.
        const visible = identity.isOwner
          ? MCP_SERVERS
          : MCP_SERVERS.filter((s) => !s.ownerOnly);
        let githubConnected = false;
        // F3 M1: the slot's GitHub connection is only the acting
        // user's when the pairing is bound to their uid — an owner
        // Bearer over an empty/foreign slot must not claim it.
        if (identity.isOwner && detailed.pairingBoundToUid) {
          try {
            githubConnected = (await getGitHubConnection(detailed.pairingId)).connected;
          } catch {
            githubConnected = false;
          }
        }
        const servers: McpServerStatus[] = [];
        for (const def of visible) {
          servers.push(await serverStatus(identity.uid, def.id, githubConnected));
        }
        res.json({ servers });
      } catch (err) {
        res.status(errorStatus(err)).json({ error: errorMessage(err) });
      }
    })();
  });

  app.post('/api/mcp/config', (req: Request, res: Response) => {
    void (async () => {
      try {
        const detailed = await actingIdentityDetailed(req);
        const identity = detailed.identity;
        if (!identity) {
          return res.status(401).json({ error: 'Sign in with Google first — MCP settings need a signed-in account.' });
        }
        if (!identity.isOwner) {
          return res.status(403).json({ error: 'MCP settings belong to the owner — sign in with an owner account.' });
        }
        // NOTE: no uid is ever read from the body — the config is always
        // written under the verified token uid above. A `uid` field in
        // the body, if present, is ignored outright.
        const body: unknown = req.body ?? {};
        if (!isRecord(body)) return res.status(400).json({ error: 'Expected a JSON object.' });
        const serverId = body.serverId;
        if (!isMcpServerId(serverId)) {
          return res.status(400).json({ error: 'serverId must be one of: github, supabase, context7, sequential-thinking, stripe, sentry, search-console, railway, gemini-docs.' });
        }
        const def = mcpServerDef(serverId);
        if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
          return res.status(400).json({ error: 'enabled must be a boolean.' });
        }
        // H3 write controls: the GitHub repo allow-list and the
        // Supabase write-enable flag. Each belongs to one server only
        // and is validated the same way the store validates it — a
        // bad value 400s, never silently drops.
        let allowedRepos: string[] | undefined;
        if (body.allowedRepos !== undefined) {
          if (serverId !== 'github') {
            return res.status(400).json({ error: 'allowedRepos applies to the GitHub server only.' });
          }
          try {
            allowedRepos = normalizeGitHubAllowedRepos(body.allowedRepos);
          } catch (err) {
            return res.status(400).json({ error: errorMessage(err) });
          }
        }
        let writeEnabled: boolean | undefined;
        if (body.writeEnabled !== undefined) {
          if (serverId !== 'supabase' && serverId !== 'stripe' && serverId !== 'railway') {
            return res.status(400).json({ error: 'writeEnabled applies to the Supabase, Stripe and Railway servers only.' });
          }
          if (typeof body.writeEnabled !== 'boolean') {
            return res.status(400).json({ error: 'writeEnabled must be a boolean.' });
          }
          writeEnabled = body.writeEnabled;
        }
        let credentials: Record<string, string | null> | undefined;
        if (body.credentials !== undefined) {
          if (def.credentialFields.length === 0) {
            if (serverId === 'github') {
              return res.status(400).json({ error: 'GitHub uses the connected GitHub account — connect it with GitHub OAuth; no token is stored here.' });
            }
            return res.status(400).json({ error: 'This server needs no credentials.' });
          }
          if (!isRecord(body.credentials)) {
            return res.status(400).json({ error: 'credentials must be an object of field names to values.' });
          }
          const allowed = new Set(def.credentialFields.map((f) => f.field));
          credentials = {};
          for (const [field, value] of Object.entries(body.credentials)) {
            if (!allowed.has(field)) {
              return res.status(400).json({ error: `Unknown credential field: ${field}.` });
            }
            // R2-P2-S21-L3: explicit null clears the stored field.
            if (value === null) {
              credentials[field] = null;
              continue;
            }
            if (typeof value !== 'string' || !value.trim()) {
              return res.status(400).json({ error: `Credential field ${field} must be a non-empty string.` });
            }
            // R2-P2-S21-L3: siteUrls is a list (parser caps it at 50
            // entries) — the generic 512-char cap blocked legitimate
            // allow-lists of ~20+ properties.
            const maxLen = field === 'siteUrls' ? 8192 : 512;
            if (value.length > maxLen) {
              return res.status(400).json({ error: `Credential field ${field} is too long.` });
            }
            if (serverId === 'supabase' && field === 'accessToken') {
              // F7 (MCP re-audit): the sbp_ prefix used to be checked
              // only in writeSupabaseMcpConfig (servers/supabase.ts),
              // which this route never calls — a malformed token could
              // be saved here and fail only at spawn time. Reject it
              // at the route with a 400. Prefix check only, not the
              // strict charset shape in writeSupabaseMcpConfig: a
              // sbp_-prefixed token is accepted here (the stricter
              // shape stays enforced by writeSupabaseMcpConfig for
              // its own callers).
              const token = value.trim();
              if (!token.startsWith('sbp_') || token.length <= 4) {
                return res.status(400).json({ error: 'The Supabase access token must start with "sbp_".' });
              }
            }
            if (field === 'projectRef' && !/^[a-z0-9][a-z0-9-]{0,63}$/.test(value.trim())) {
              return res.status(400).json({ error: 'Project ref must be lowercase letters, numbers and dashes.' });
            }
            if (serverId === 'stripe' && field === 'apiKey') {
              // Prefix check only (same F7 shape as Supabase above):
              // the strict rk_/sk_ shape is enforced by
              // writeStripeMcpConfig for its own callers, but a
              // publishable (pk_…) or garbage key saved here would
              // fail only at spawn time. Reject it at the route.
              const key = value.trim();
              if ((!key.startsWith('rk_') && !key.startsWith('sk_')) || key.length <= 4) {
                return res.status(400).json({ error: 'The Stripe API key must start with "rk_" (restricted key) or "sk_". Publishable keys (pk_…) cannot call the Stripe API.' });
              }
            }
            if (serverId === 'sentry' && field === 'accessToken') {
              // Prefix/shape check only, mirroring
              // isValidSentryAuthToken in servers/sentry.ts (kept
              // inline to avoid an import cycle): current tokens
              // start sntryu_…, older ones are 64 hex chars.
              const token = value.trim();
              if (!/^sntryu_[A-Za-z0-9_-]{16,}$/.test(token) && !/^[0-9a-f]{64}$/.test(token)) {
                return res.status(400).json({ error: 'The Sentry token must start with "sntryu_" or be a 64-character hex token.' });
              }
            }
            if (serverId === 'sentry' && field === 'host') {
              // Bare hostname only (mirrors isValidSentryHost):
              // no scheme, path, port or leading dash.
              const host = value.trim();
              if (host.startsWith('-') || host.includes('/') || host.includes(':') || /\s/.test(host)
                || !/^[A-Za-z0-9][A-Za-z0-9.-]*[A-Za-z0-9]$/.test(host) || !host.includes('.')) {
                return res.status(400).json({ error: 'Sentry host must be a bare hostname, e.g. sentry.example.com.' });
              }
            }
            if (serverId === 'railway' && field === 'apiToken') {
              // L4 (audit slice 21): the route checked the other
              // servers' token shapes but not Railway's — a token
              // with spaces saved here persisted and failed only at
              // spawn time. Mirror isValidRailwayApiToken in
              // servers/railway.ts (kept inline to avoid an import
              // cycle): 8–512 chars, no whitespace. The generic
              // >512 check above already ran, so only the lower
              // bound and the whitespace check remain here.
              const token = value.trim();
              if (token.length < 8 || /\s/.test(token)) {
                return res.status(400).json({ error: 'The Railway API token must be a single token string (no spaces, at least 8 characters).' });
              }
            }
            if (serverId === 'search-console' && field === 'clientId') {
              if (!/^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(value.trim())) {
                return res.status(400).json({ error: 'The Google OAuth client ID must end with ".apps.googleusercontent.com".' });
              }
            }
            credentials[field] = value.trim();
          }
          if (Object.keys(credentials).length === 0) {
            return res.status(400).json({ error: 'No credentials were provided.' });
          }
          if (serverId === 'search-console') {
            // §6 (MCP-5 audit): the strict all-or-nothing trio check
            // used to live only in writeSearchConsoleMcpConfig
            // (servers/search-console.ts), which this route never
            // calls — a partial trio saved here would spawn a server
            // with no credentials. Enforce it on the MERGED field
            // set (this save + what is already stored): if any trio
            // field is present, all three must be. Only presence is
            // checked here — the stored values are ciphertext, never
            // decrypted at the route. A save touching only siteUrl /
            // siteUrls with no trio anywhere is allowed (the server
            // simply stays not-configured until the trio lands).
            const trio = ['clientId', 'clientSecret', 'refreshToken'];
            const existingDoc = await readMcpConfigDoc(identity.uid, serverId).catch(() => null);
            const present = new Set([
              ...Object.keys(existingDoc?.credentials ?? {}),
              ...Object.entries(credentials).filter(([, v]) => v !== null).map(([f]) => f),
            ]);
            for (const [f, v] of Object.entries(credentials)) if (v === null) present.delete(f);
            const hasAnyTrio = trio.some((f) => present.has(f));
            const missing = trio.filter((f) => !present.has(f));
            if (hasAnyTrio && missing.length > 0) {
              return res.status(400).json({ error: `Search Console needs all three OAuth fields together — client ID, client secret and refresh token. Missing: ${missing.join(', ')}.` });
            }
          }
          if (serverId === 'search-console' && (credentials.siteUrl !== undefined || credentials.siteUrls !== undefined)) {
            // M2 (audit slice 21): the route validated the OAuth
            // trio/clientId shapes but never siteUrl/siteUrls — a
            // bad property saved here with { success: true } and
            // failed only at spawn/query time (the upstream refuses
            // a bare hostname / enforces the allow-list). Validate
            // the MERGED set (this save + what is already stored,
            // decrypted): each property must be a valid Search
            // Console property, and the default property must be
            // one of the allow-listed properties — the same rules
            // writeSearchConsoleMcpConfig enforces. Scoped to saves
            // that touch a site field, so a bad env site value
            // cannot block an unrelated save. The validators are
            // imported lazily, not statically:
            // servers/search-console.ts imports this file, so a
            // static import would close the cycle (same pattern as
            // the client.ts lazy import below).
            // L1 (audit round 2): the merged set is this save plus
            // the already-STORED doc site fields only.
            // readMcpCredentialsForSpawn starts from env, so the
            // old code also validated env GSC_SITE_URL(S) — a
            // malformed env value 400d a perfectly valid site-field
            // save with an error blaming the owner's input, and env
            // is Render-side (no UI remedy). Env site values are
            // already validated at spawn time by the resolver /
            // upstream, so they are skipped here; the doc's
            // credential-key set tells a stored value from an env
            // one (same shape as the L1 gate in
            // servers/search-console.ts).
            const { isSearchConsoleSiteUrl, parseSearchConsoleSiteUrls } = await import('./servers/search-console.ts');
            const storedDoc = await readMcpConfigDoc(identity.uid, serverId).catch(() => null);
            const storedCreds = await readMcpCredentialsForSpawn(identity.uid, serverId).catch(() => null);
            const storedSiteFields = new Set(Object.keys(storedDoc?.credentials ?? {}));
            const storedSiteUrl = storedSiteFields.has('siteUrl') ? storedCreds?.siteUrl : undefined;
            const storedSiteUrls = storedSiteFields.has('siteUrls') ? storedCreds?.siteUrls : undefined;
            const mergedSiteUrl = ('siteUrl' in credentials ? credentials.siteUrl ?? '' : storedSiteUrl ?? '').trim();
            const mergedSiteUrlsRaw = ('siteUrls' in credentials ? credentials.siteUrls ?? '' : storedSiteUrls ?? '').trim();
            if (mergedSiteUrl && !isSearchConsoleSiteUrl(mergedSiteUrl)) {
              return res.status(400).json({ error: 'The default Search Console property must be sc-domain:example.com or https://example.com/ (with trailing slash).' });
            }
            let mergedSiteUrls: string[];
            try {
              mergedSiteUrls = parseSearchConsoleSiteUrls(mergedSiteUrlsRaw);
            } catch (err) {
              return res.status(400).json({ error: errorMessage(err) });
            }
            if (mergedSiteUrl && mergedSiteUrls.length > 0 && !mergedSiteUrls.includes(mergedSiteUrl)) {
              return res.status(400).json({ error: 'The default Search Console property must be one of the allow-listed properties.' });
            }
          }
        }
        if (body.enabled === undefined && credentials === undefined && allowedRepos === undefined && writeEnabled === undefined) {
          return res.status(400).json({ error: 'Nothing to save — pass enabled and/or credentials.' });
        }
        const db = getDb();
        if (!db) {
          return res.status(503).json({ error: 'MCP সেটিংসের স্টোরেজ এখন চালু নেই — পরে আবার চেষ্টা করুন।' });
        }
        await writeMcpConfigDoc(identity.uid, serverId, {
          ...(body.enabled !== undefined ? { enabled: body.enabled as boolean } : {}),
          ...(credentials ? { credentials } : {}),
          ...(allowedRepos !== undefined ? { allowedRepos } : {}),
          ...(writeEnabled !== undefined ? { writeEnabled } : {}),
        });
        // F2 (MCP re-audit): a config save must not leave a stale
        // runtime alive until the 10-minute idle TTL — a server
        // spawned with old credentials (or, for Supabase/Stripe, a
        // stale write flag) would keep serving after the owner saved
        // new config. Close this user's runtime for the saved server
        // on every save of a server whose spawn config lives in the
        // doc (supabase, stripe, sentry, search-console, railway)
        // plus github (R2-P2-S21-M4: an allowedRepos/enabled save
        // must retire runtimes spawned under the old config; close
        // covers every pairing runtime for this uid);
        // the next call re-spawns with the new config. Scoped to the
        // saved server only — other servers' runtimes are untouched.
        // Best-effort: the save already succeeded, so a restart
        // failure is logged, never turned into a failed save. Uses
        // the client core's existing close() (client.ts); no new
        // shutdown mechanism was needed.
        if (serverId === 'github' || serverId === 'supabase' || serverId === 'stripe' || serverId === 'sentry'
          || serverId === 'search-console' || serverId === 'railway') {
          try {
            // Lazy import, NOT a static one: servers/supabase.ts imports
            // this file, and client -> registry -> servers/supabase.ts
            // spreads SUPABASE_MCP_DEF at module-eval time — a static
            // import of client here would close that cycle and crash
            // with "Cannot access 'SUPABASE_MCP_DEF' before
            // initialization" whenever supabase.ts is imported first.
            const { getMcpManager } = await import('./client.ts');
            await getMcpManager().close(identity.uid, serverId);
          } catch (err) {
            console.error(`[mcp-config] Failed to restart the ${serverId} runtime after a config save: ${errorMessage(err)}`);
          }
          // P12 §3: retire the worker-side children + API/worker
          // declaration caches too (uid-scoped purge RPC; every
          // pairing of this uid), independent of the local close
          // outcome above. Dynamic import for the same cycle
          // reason: remoteTransport -> config.ts -> here.
          // Fire-and-forget, never throws; an unreachable
          // worker's children idle-evict unreachable-by-hash.
          try {
            const { purgeWorkerMcpForUid } = await import('./remoteTransport.ts');
            void purgeWorkerMcpForUid(identity.uid, serverId);
          } catch {
            /* purge is best-effort; credHash unreachability covers it */
          }
        }
        let githubConnected = false;
        // F3 M1: bound-only, same as the GET route above.
        if (serverId === 'github' && detailed.pairingBoundToUid) {
          try {
            githubConnected = (await getGitHubConnection(detailed.pairingId)).connected;
          } catch {
            githubConnected = false;
          }
        }
        const status = await serverStatus(identity.uid, serverId, githubConnected);
        res.json({ success: true, server: status });
      } catch (err) {
        res.status(errorStatus(err)).json({ error: errorMessage(err) });
      }
    })();
  });
}
