// Per-user MCP config — THIN ADAPTER over slice E's config layer
// (server/mcp/configRoutes.ts), which owns the Firestore doc, the
// routes, and the encrypted-credential storage. This module exists so
// the client core (client.ts / tools.ts) reads config through one
// small surface without importing route code, and so the doc shape
// lives in exactly one place:
//
//   nexus_users/{uid}/mcp/{serverId}   (doc id exactly the server id)
//   { ownerUid, serverId, schemaVersion: 1, enabled,
//     credentials?: { <field>: <encrypted string> }, updatedAtMs }
//
// - `uid` comes ONLY from the verified turn identity (execCtx.googleSub,
//   threaded from getGoogleIdentity) — never from a client body/query.
// - A doc whose ownerUid does not match the caller is treated as
//   not-found, never returned (enforced in configRoutes.ts).
// - Credential values are encrypted with the key-pool helpers
//   (encryptSecretString / decryptSecretString); plaintext is never
//   stored, never logged. Decryption happens only inside the spawn
//   path (readMcpCredentialsForSpawn).
// - When Firestore is unavailable there is NO config for that user —
//   never another user's config. Env only supplies the enabled
//   default (and, for Supabase, a server-default token); secrets never
//   fall back across users.
// - The Admin SDK bypasses Firestore rules; server code enforces the
//   per-user isolation, rules are defence-in-depth only (same note as
//   the key pools: if the live rules enumerate subcollection names, a
//   `mcp` block must be added in the console — no rules file lives in
//   this repo).
import {
  readMcpConfigDoc,
  readMcpConfigDocStrict,
  readMcpCredentialsForSpawn,
  readMcpCredentialsForSpawnChecked,
  mcpServerEnabledForSpawn,
  mcpEnvDefaultEnabled,
  type McpConfigDoc,
  type McpCredentialsChecked,
} from './configRoutes.ts';
import { McpConfigTransientError, isMcpConfigTransientError, type McpServerDef, type McpServerId } from './types.ts';

export type { McpConfigDoc, McpCredentialsChecked };
export { readMcpConfigDoc, readMcpConfigDocStrict, readMcpCredentialsForSpawn, readMcpCredentialsForSpawnChecked, mcpServerEnabledForSpawn };

/** Is this server enabled for this user? Precedence (owned by
 * configRoutes.ts): per-user config doc `enabled` > env default
 * (MCP_<SERVER>_ENABLED; read-only servers default on, github
 * defaults off, supabase defaults on only with a token env var).
 * Fail-closed on a missing uid (H5): a signed-out caller gets no
 * server enabled — env defaults are never served without a user.
 * Never throws.
 *
 * M3 (fail direction, decided deliberately): a config READ FAILURE
 * is not the same as "no config". Absent doc → env default (the
 * anti-F11 direction: a transient Firestore blip must not silently
 * disable a server the owner never turned off). Read failure →
 * fail CLOSED for owner-only/write-capable servers (disabled: a
 * write-capable server must never re-enable itself on a blip when
 * the owner may have disabled it) and fail OPEN for read-only
 * servers (env default: a docs lookup must not take the turn's
 * Context7/Sequential Thinking tools down). Tradeoff: on a blip a
 * read-only server the owner disabled could briefly re-enable —
 * accepted, because those tools only read, while a write-capable
 * server re-enabling on its own is the dangerous direction. */
export async function isMcpServerEnabledForUser(
  uid: string | null | undefined,
  def: McpServerDef,
): Promise<boolean> {
  const clean = (uid || '').trim();
  if (!clean) return false;
  try {
    const doc = await readMcpConfigDocStrict(clean, def.id);
    if (doc) return doc.enabled;
    return mcpEnvDefaultEnabled(def.id);
  } catch {
    return def.ownerOnly ? false : mcpEnvDefaultEnabled(def.id);
  }
}

/** Resolve one credential field for a server start, for the generic
 * (non-hook) path: the user's stored (decrypted) config value, else
 * the server env default. Servers with a resolveCredentials hook
 * (github OAuth, supabase) never use this — their def module resolves
 * credentials itself. Returns null when neither source has it. The
 * value is never logged; the caller passes it only into the child
 * process env. */
export async function resolveMcpCredential(
  uid: string | null | undefined,
  serverId: McpServerId,
  credentialField: string,
): Promise<string | null> {
  // H5 (MCP audit): never return server-wide env credentials without
  // a uid — the spawn path below only ever calls this with the
  // verified turn uid, and a null uid must not inherit env creds.
  const clean = (uid || '').trim();
  if (!clean) return null;
  try {
    // B06-M1: use the checked read so a transient failure rethrows
    // (resolver-error) instead of reading as "not configured";
    // malformed/undecryptable still reads as null (fail-closed).
    const checked = await readMcpCredentialsForSpawnChecked(clean, serverId);
    if (checked.transientError) throw new McpConfigTransientError();
    const value = checked.credentials?.[credentialField];
    return typeof value === 'string' && value ? value : null;
  } catch (err) {
    if (isMcpConfigTransientError(err)) throw err;
    return null;
  }
}
