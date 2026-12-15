// MCP tools in the agent's tool registry — the ONE hook between the
// MCP client core and the agent loops.
//
// Registration: getMcpTools(ctx) returns Gemini FunctionDeclarations
// for the servers this turn may use, namespaced mcp_<server>_<tool>
// (e.g. mcp_github_create_issue). The inputSchema is passed through
// verbatim as parametersJsonSchema — the same shape @google/genai's
// own mcpToGeminiTool builds — so no JSON-Schema conversion can drop
// or distort a tool's parameters. The OpenAI-compatible loop gets the
// same declarations converted by mcpToOpenAITools().
//
// Execution: executeMcpTool(name, args, ctx) is called from
// executeToolWithLiveEvents (the single funnel for model tool calls
// in both loops) when the name starts with 'mcp_'. It re-checks the
// owner/enabled gates at CALL time — a registration-time list is
// never trusted on its own.
//
// Owner-scoping (the site is PUBLIC):
//   - uid comes ONLY from execCtx.googleSub — the verified turn
//     identity threaded by the orchestrator (apiOrchestrator.ts:7702).
//     Signed out (no uid) => zero MCP tools, no config, no tokens.
//   - A turn with NO pairing cookie gets NO MCP tools at all — the
//     legacy (null-pairing) identity slot is never consulted (C1:
//     a cookie-less visitor would inherit whoever signed in last).
//     Mirrors the test-key gate (server.ts). The owner pairs once and
//     gets a pairing id; the legacy slot is not a valid MCP identity.
//   - owner = isOwnerPairing(pairingId) (the browser holds an owner
//     pairing) OR the verified identity's role is 'admin' (centralized
//     isAdmin() in googleSignIn.ts — role is re-derived from the email
//     on read, never trusted as stored).
//   - owner-only servers (github, supabase, stripe, sentry,
//     search-console, railway) are owner/admin-only; read-only
//     servers (context7, sequential-thinking) are available to any
//     signed-in user.
//   - A failed server never breaks the turn: getMcpTools never
//     throws and executeMcpTool returns { error } on any failure.
//
// getMcpTools / executeMcpTool never throw for a per-server failure;
// they return [] / { error }. (A programming error — a null ctx — is
// still refused with an empty/error value, never a crash.)
import type { FunctionDeclaration } from '@google/genai';
import { getGoogleIdentity, normalizePairingId, type GoogleIdentity } from '../agent/googleSignIn.ts';
import { isOwnerPairing } from '../agent/pairingRegistry.ts';
import { getMcpManager, MCP_MAX_TOOL_DESCRIPTION_CHARS, type McpClientManager, type McpServerSnapshot } from './client.ts';
import { isMcpServerEnabledForUser } from './config.ts';
import { callMcpToolWithWorkerFallback, isMcpWorkerConfigured, listMcpToolsWithWorkerFallback } from './remoteTransport.ts';
import { KNOWN_MCP_TOOLS, isKnownMcpTool } from './knownTools.ts';
import { getServerDef, listServerDefs } from './registry.ts';
import { isGitHubWriteTool, isGitHubWriteAllowed, resolveGitHubAllowedRepos } from './servers/github.ts';
import { sanitizeRepoPath, containsKeyMaterial } from '../agent/githubPush.ts';
import { isSecretPath } from '../agent/secretDenyList.ts';
import { scrubKeyMaterial, scrubDeep } from '../agent/keyScrub.ts';
import { isSupabaseWriteTool, isSupabaseWriteEnabledForTurn } from './servers/supabase.ts';
import { SENTRY_MCP_INSPECT_TOOLS, isSentryWriteTool } from './servers/sentry.ts';
import { isStripeWriteTool, isStripeWriteEnabledForTurn } from './servers/stripe.ts';
import { isDestructiveMcpExplicitlyRequested, sqlLooksDestructive } from './explicitAsk.ts';
import {
  isRailwayDestructiveTool,
  isRailwayWriteTool,
  isRailwayWriteEnabledForTurn,
  railwayDestructiveGate,
  isRailwayDestructiveExplicitlyRequested,
  isRailwayDeployPathAllowed,
  isRailwayVariableValueTool,
  isRailwayVariableValuesExplicitlyRequested,
  redactRailwayVariableValues,
} from './servers/railway.ts';
import {
  MCP_CALL_RATE_LIMIT,
  MCP_CALL_RATE_WINDOW_MS,
  MCP_MAX_ARGS_JSON_CHARS,
  MCP_MAX_DECLARATIONS_PER_TURN,
  type McpListedTool,
  type McpServerDef,
} from './types.ts';

/** The turn context MCP needs: the verified uid + the pairing slot.
// Mirrors the fields ToolExecutionContext already carries — pass the
// orchestrator's execCtx straight through. `userMessage` is the
// turn's raw user prompt (threaded by the agent loops): the Railway
// destructive gate reads it to decide whether the USER explicitly
// asked for a destructive action this turn — never model output.
// `sessionId` bounds Railway `deploy`: its `path` arg must resolve
// inside this turn's own project directory. */
export interface McpTurnContext {
  googleSub?: string | null;
  pairingId?: string | null;
  userMessage?: string | null;
  sessionId?: string | null;
  /** F3 M1: VERIFIED owner flag for the acting uid, set only by a
   * caller that verified the identity itself (the S3 bridge, from
   * actingIdentityDetailed). Honoured as owner even when the
   * pairing slot is empty/unbound — an owner Bearer over a
   * non-owner pairing still sees every server. Never set this from
   * client-supplied data. */
  isOwner?: boolean;
  /** F3 M1: whether the pairing slot's stored identity uid equals
   * googleSub. Explicit false = unbound (empty slot + Bearer, or a
   * foreign slot): the slot's owner pairing / admin identity must
   * NOT grant owner powers to the acting uid. Undefined = legacy
   * turn ctx whose googleSub came from the slot itself (bound by
   * construction). */
  pairingBoundToUid?: boolean;
  /** F3 M1: pairing whose stored GitHub credential may resolve for
   * this turn. Undefined = pairingId (legacy). Explicit null =
   * unbound turn: the slot's GitHub credential must not resolve
   * for a different acting uid, so github spawns credential-less. */
  credentialPairingId?: string | null;
}

/** Test seams. Production call sites pass no deps (defaults below). */
export interface McpToolsDeps {
  manager?: McpClientManager;
  enabledForUser?: (uid: string, def: McpServerDef) => Promise<boolean>;
  resolveIdentity?: (pairingId: string | null) => Promise<GoogleIdentity | null>;
  isOwnerPairingFn?: (pairingId: string | null) => boolean;
  /** H3 test seam: the caller's GitHub repo allow-list. Default:
   * resolveGitHubAllowedRepos(uid) (per-user doc + env). */
  githubAllowedRepos?: (uid: string) => Promise<readonly string[]>;
  /** H3 test seam: whether this turn may run Supabase write tools.
   * Default: isSupabaseWriteEnabledForTurn(uid). */
  supabaseWriteEnabled?: (uid: string) => Promise<boolean>;
  /** H3 test seam: whether this turn may run Stripe write tools.
   * Default: isStripeWriteEnabledForTurn(uid). */
  stripeWriteEnabled?: (uid: string) => Promise<boolean>;
  /** H3 test seam: whether the turn's user message explicitly asked
   * for a Railway destructive tool. Default:
   * isRailwayDestructiveExplicitlyRequested(userMessage, toolName).
   * The flag must come from the user's own words — never from model
   * output or tool args. */
  railwayDestructiveExplicit?: (userMessage: string | null | undefined, toolName: string) => boolean;
  /** H3 test seam: whether this turn may run Railway non-destructive
   * write tools. Default: isRailwayWriteEnabledForTurn(uid). */
  railwayWriteEnabled?: (uid: string) => Promise<boolean>;
}

// ---------------------------------------------------------------------------
// Per-caller rate limit + audit log (low e)
//
// One in-memory sliding window per (pairing, server): at most
// MCP_CALL_RATE_LIMIT calls in MCP_CALL_RATE_WINDOW_MS. The budget
// counts ATTEMPTS (including refused ones) so a looping model cannot
// hammer the gate itself. Every executeMcpTool outcome is also
// logged once, with the pairing id truncated to its first 8 chars —
// a full pairing id is bearer-equivalent (whoever holds it rides
// that browser's identity), so it must never land in a log. Args
// are never logged (they can carry repo names, queries, file
// contents). The map is process-lifetime and bounded by the
// (pairing, server) pairs that actually call; entries are pruned
// when their window expires.
// ---------------------------------------------------------------------------

const callTimestamps = new Map<string, number[]>();

function rateLimitKey(pairingId: string, serverId: string): string {
  return `${pairingId}::${serverId}`;
}

/** Drop every rate-limit entry whose whole window has expired, so a
 * (pairing, server) key that stops calling does not stay in the map
 * for the process lifetime (L5, audit slice 21 — the old code only
 * pruned a key's array when that key was checked again, and never
 * deleted the entry). The map is bounded by the (pairing, server)
 * pairs that actually call, so the sweep is a handful of entries. */
function pruneExpiredRateLimitEntries(nowMs: number): void {
  const cutoff = nowMs - MCP_CALL_RATE_WINDOW_MS;
  for (const [key, stamps] of callTimestamps) {
    if (!stamps.some((t) => t > cutoff)) callTimestamps.delete(key);
  }
}

/** True when this call is within budget (and the attempt is
 * recorded). False when the caller is over budget. */
/**
 * M2 (pass3 S09): how many calls remain in the current window for
 * (pairing bucket, server) — the same sliding window
 * checkMcpCallRateLimit enforces. Server-side multi-call flows
 * (repo-work publish chunks) preflight against this so they refuse
 * cleanly instead of failing mid-sequence with partial writes.
 * Read-only: records no attempt.
 */
export function mcpCallBudgetRemaining(pairingId: string, serverId: string, nowMs = Date.now()): number {
  pruneExpiredRateLimitEntries(nowMs);
  const cutoff = nowMs - MCP_CALL_RATE_WINDOW_MS;
  const kept = (callTimestamps.get(rateLimitKey(pairingId, serverId)) ?? []).filter((t) => t > cutoff);
  return Math.max(0, MCP_CALL_RATE_LIMIT - kept.length);
}

export function checkMcpCallRateLimit(pairingId: string, serverId: string, nowMs = Date.now()): boolean {
  // L5: prune expired entries first — a key whose window expired
  // since its last call is gone before this key's window is judged,
  // so abandoned keys never accumulate.
  pruneExpiredRateLimitEntries(nowMs);
  const key = rateLimitKey(pairingId, serverId);
  const cutoff = nowMs - MCP_CALL_RATE_WINDOW_MS;
  const kept = (callTimestamps.get(key) ?? []).filter((t) => t > cutoff);
  if (kept.length >= MCP_CALL_RATE_LIMIT) {
    callTimestamps.set(key, kept);
    return false;
  }
  kept.push(nowMs);
  callTimestamps.set(key, kept);
  return true;
}

/** Test-only: drop all rate-limit state. Production never calls it. */
export function resetMcpCallRateLimitsForTests(): void {
  callTimestamps.clear();
}

/** Test-only: how many (pairing, server) keys the rate-limit map
 * currently holds. Production never calls it. */
export function mcpRateLimitMapSizeForTests(): number {
  return callTimestamps.size;
}

/** One audit line per MCP tool call outcome: pairing (first 8 chars
 * only), server, tool, ok/refused. Never args, never values. */
function logMcpCall(pairingId: string, serverId: string, toolName: string, ok: boolean, note?: string): void {
  const pairingShort = (pairingId || '').slice(0, 8) || '(none)';
  console.log(`[mcp-audit] pairing=${pairingShort} server=${serverId} tool=${toolName} ok=${ok}${note ? ` ${note}` : ''}`);
}

export const MCP_TOOL_PREFIX = 'mcp_';

/** Sanitize one name part for a Gemini/OpenAI function name: only
 * [A-Za-z0-9_] survive ('sequential-thinking' -> 'sequential_thinking'). */
export function sanitizeMcpNamePart(part: string): string {
  return (part || '').replace(/[^A-Za-z0-9_]/g, '_');
}

/** Client-facing name of one MCP tool: mcp_<server>_<tool>. */
export function mcpToolName(serverId: string, toolName: string): string {
  return `${MCP_TOOL_PREFIX}${sanitizeMcpNamePart(serverId)}_${sanitizeMcpNamePart(toolName)}`;
}

/** Namespaced-name -> (server, tool) map, populated by getMcpTools.
 * Keyed by namespaced name only (never by user) — the mapping does
 * not depend on who is asking. */
const namespacedTools = new Map<string, { serverId: string; toolName: string }>();

function rememberNamespacedTool(namespaced: string, serverId: string, toolName: string): void {
  namespacedTools.set(namespaced, { serverId, toolName });
}

/** Parse a client-facing MCP tool name. Fast path: the registration
 * map; fallback: prefix-match against the known server ids (covers
 * restarts and tools registered before this process started). */
export function parseMcpToolName(name: string): { serverId: string; toolName: string } | null {
  if (typeof name !== 'string' || !name.startsWith(MCP_TOOL_PREFIX)) return null;
  const remembered = namespacedTools.get(name);
  if (remembered) return remembered;
  const rest = name.slice(MCP_TOOL_PREFIX.length);
  for (const def of listServerDefs()) {
    const prefix = `${sanitizeMcpNamePart(def.id)}_`;
    if (rest.startsWith(prefix)) {
      return { serverId: def.id, toolName: rest.slice(prefix.length) };
    }
  }
  return null;
}

/** True when the name is an MCP tool call (registered or
 * prefix-shaped). The executor treats an unparseable mcp_ name as an
 * honest error, never as a core tool. */
export function isMcpToolName(name: string): boolean {
  return parseMcpToolName(name) !== null;
}

/** Which defs this turn may see: signed-out => none; non-owner =>
 * read-only servers only; owner/admin => all. Pure function (no I/O)
 * so the scoping rule is unit-testable on its own. */
export function visibleServerDefsForTurn(
  defs: McpServerDef[],
  opts: { signedIn: boolean; isOwner: boolean },
): McpServerDef[] {
  if (!opts.signedIn) return [];
  if (opts.isOwner) return [...defs];
  return defs.filter((d) => !d.ownerOnly);
}

/** R2-P3-S21-M1 relevance gating: which servers this turn's message
 * is actually about. Listing every enabled server on every turn
 * cost 8 enabled-check Firestore reads, kept every child alive via
 * cached listings, and shipped ~189 declarations per request. Now
 * only relevant servers are enabled-checked, listed/spawned, and
 * declared. Returns null for "all visible servers" — the fail-open
 * cases where relevance cannot be judged safely:
 *   - no user message threaded (legacy/test callers; production
 *     loops always thread the raw prompt),
 *   - the message asks for MCP/tools generally,
 *   - a short follow-up / continuation ("do it", "close the second
 *     one", "হ্যাঁ করো") whose subject lives in earlier turns.
 * A message about none of the servers returns [] — zero reads,
 * zero spawns, zero declarations for that turn. Call-time gates in
 * executeMcpTool are unchanged: gating only narrows what is
 * declared, never what is allowed. English + Bengali + common
 * romanised Bengali spellings (the owner writes all three). */
const MCP_RELEVANCE_PATTERNS: Readonly<Record<string, RegExp>> = {
  github: /\bgithub\b|git\s*hub|গিটহাব|\brepositor(y|ies)\b|\brepos?\b|pull\s*request|\bcommits?\b|\bbranch(es)?\b|কমিট|ব্রাঞ্চ|রিপো|ইস্যু|\bissues?\b[^.]{0,30}\b(open|closed|github|repo)\b|\b(open|github)\b[^.]{0,30}\bissues?\b/i,
  supabase: /\bsupabase\b|সুপাবেস|\bdatabase\b|ডাটাবেস|ডেটাবেস|\bsql\b|\btables?\b|টেবিল|\bpostgres\b/i,
  context7: /\bcontext7\b|\blibrar(y|ies)\b|লাইব্রেরি|\bdocumentation\b|\bdocs\b|ডকুমেন্টেশন|\bframework\b|\breact\b|next\.?js|\bvue\b|\bangular\b|\btailwind\b|\btypescript\b|\bjavascript\b|node\.?js|\bcode\b|কোড|ওয়েবসাইট|\bwebsite\b|\bapp\b|অ্যাপ/i,
  'sequential-thinking': /sequential|step\s*by\s*step|ধাপে\s*ধাপে|think\s*(it\s*)?through|\bplanning\b|\bplan\b|পরিকল্পনা|analy[sz]e|বিশ্লেষণ|\bdebug\b|ডিবাগ/i,
  stripe: /\bstripe\b|স্ট্রাইপ|\bpayments?\b|পেমেন্ট|\binvoices?\b|ইনভয়েস|\brefunds?\b|রিফান্ড|\bsubscriptions?\b|\bcharges?\b/i,
  sentry: /\bsentry\b|সেন্ট্রি|\bcrash(es|ed)?\b|ক্র্যাশ|production\s*errors?|site\s*errors?|app\s*errors?|stack\s*trace|\bexceptions?\b|এরর|ইস্যু|\b(sentry|production)\b[^.]{0,30}\bissues?\b/i,
  'search-console': /search\s*console|সার্চ\s*কনসোল|\bseo\b|google\s*search|\bimpressions?\b|\bsitemap\b|index(ed|ing)?\b|সার্চে|গুগলে\s*সার্চ/i,
  'gemini-docs': /\bgemini\b[^.]{0,40}\b(api|sdk|docs?|documentation|model)\b|\b(api|sdk)\b[^.]{0,40}\bgemini\b|gemini[- ]docs|জেমিনি|@google\/genai|google-genai|generatecontent|interactions api|live api/i,
  railway: /\brailway\b|রেলওয়ে|\bdeploy(ment)?\b|ডিপ্লয়|\bredeploy\b|\bhosting\b|হোস্টিং|সার্ভিস|ভলিউম|ডোমেইন|প্রক্সি|বাকেট|\bservices?\b[^.]{0,30}\b(delete|remove|deploy|scale|restart)\b|\b(delete|remove|scale|restart)\b[^.]{0,30}\bservices?\b/i,
};

/** Explicit server naming, for declaration-cap priority. */
const MCP_EXPLICIT_NAME_PATTERNS: Readonly<Record<string, RegExp>> = {
  github: /\bgithub\b|গিটহাব/i,
  supabase: /\bsupabase\b|সুপাবেস/i,
  context7: /\bcontext7\b/i,
  'sequential-thinking': /sequential/i,
  stripe: /\bstripe\b|স্ট্রাইপ/i,
  sentry: /\bsentry\b|সেন্ট্রি/i,
  'search-console': /search\s*console|সার্চ\s*কনসোল/i,
  railway: /\brailway\b|রেলওয়ে/i,
  'gemini-docs': /gemini[- ]docs|gemini api docs/i,
};

export function relevantMcpServerIds(userMessage: string | null | undefined): string[] | null {
  const msg = (userMessage || '').trim();
  if (!msg) return null;
  if (/\bmcp\b|all\s+(the\s+)?(tools|servers)|সব\s*(টুল|সার্ভার)/i.test(msg)) return null;
  const matched = Object.keys(MCP_RELEVANCE_PATTERNS)
    .filter((id) => MCP_RELEVANCE_PATTERNS[id].test(msg));
  if (matched.length > 0) return matched;
  // No server matched. A continuation/follow-up keeps all servers
  // (its subject is in earlier turns); anything else is a turn MCP
  // has nothing to do with.
  const words = msg.split(/\s+/).filter(Boolean);
  const continuation = /^(yes|yeah|yep|ok|okay|sure|do\s+it|go\s+ahead|continue|proceed|হ্যাঁ|ঠিক\s*আছে|করো|করে\s*দাও|চালিয়ে\s*যাও|আবার|আরেকটা)\b/i.test(msg)
    || (words.length <= 12 && /\b(it|that|this|them|those|these|second|third|fourth|first\s+one|other\s+one)\b|ওটা|এটা|সেটা|ওইটা|আগেরটা/i.test(msg));
  return continuation ? null : [];
}

/** Known-tool ALLOWLIST per server (R2-P2-S21-M1): the runtime used
 * to register and execute EVERY tool a server listed, gating only
 * names on the write/destructive denylists — an upstream minor
 * release adding a write tool (supabase/context7/sequential-thinking
 * are caret ranges) would silently become model-callable. Now a
 * listed tool outside the server's verified partition is neither
 * registered nor callable. Sentry's excluded-by-skill write tools
 * are known-but-never-registerable: if one ever appears in the
 * listing it is refused by the Sentry write gate, not registered. */
export { isKnownMcpTool };

/** Registerable = known, minus Sentry's excluded-by-skill set (the
 * inspect listing must never surface those 25). */
export function isRegisterableMcpTool(serverId: string, toolName: string): boolean {
  if (serverId === 'sentry') return (SENTRY_MCP_INSPECT_TOOLS as readonly string[]).includes(toolName);
  return isKnownMcpTool(serverId, toolName);
}

async function resolveTurnIdentity(
  ctx: McpTurnContext,
  deps?: McpToolsDeps,
): Promise<GoogleIdentity | null> {
  // Never consult the legacy (null-pairing) identity slot: a request
  // with no pairing cookie must never inherit whoever signed in last
  // (C1 legacy-slot hole — see the test-key gate, server.ts).
  const pairingId = turnPairingId(ctx);
  if (!pairingId) return null;
  try {
    if (deps?.resolveIdentity) return await deps.resolveIdentity(pairingId);
    return await getGoogleIdentity(pairingId);
  } catch {
    return null;
  }
}

/** The turn's pairing id, or null. A null pairing means the request
 * carries no pairing cookie — the turn MUST NOT consult the legacy
 * (null-pairing) identity slot (C1: a cookie-less visitor would
 * inherit whoever signed in last). MCP tools require a real pairing;
 * getMcpTools / executeMcpTool refuse a null pairing outright. */
function turnPairingId(ctx: McpTurnContext): string | null {
  return normalizePairingId(ctx?.pairingId ?? null);
}

/** Owner/admin test for this turn (F3 M1): owner = the verified
 * ctx.isOwner, OR (pairing bound to the acting uid AND (slot admin
 * identity OR owner pairing)). An unbound turn (pairingBoundToUid
 * === false) gets NOTHING from the slot — a non-owner Bearer over
 * an empty owner pairing is not the owner, and an owner Bearer
 * over an empty non-owner pairing is owner via ctx.isOwner alone.
 * Fail-closed: any lookup failure => not owner. A null pairing is
 * NEVER the owner — the legacy slot is never consulted (C1). */
export async function isMcpOwnerTurn(ctx: McpTurnContext, deps?: McpToolsDeps): Promise<boolean> {
  const pairingId = turnPairingId(ctx);
  if (!pairingId) return false;
  if (ctx?.isOwner === true) return true;
  if (ctx?.pairingBoundToUid === false) return false;
  try {
    const ownerPairing = deps?.isOwnerPairingFn
      ? deps.isOwnerPairingFn(pairingId)
      : isOwnerPairing(pairingId);
    if (ownerPairing) return true;
  } catch {
    // Fall through to the identity check.
  }
  const identity = await resolveTurnIdentity(ctx, deps);
  if (identity?.role !== 'admin') return false;
  // F3 M1 defence in depth: a slot admin identity for a DIFFERENT
  // uid than the acting googleSub never grants owner, even if a
  // caller forgot pairingBoundToUid.
  const actingUid = (ctx?.googleSub || '').trim();
  return !actingUid || identity.uid === actingUid;
}

/** F3 M1: the pairing whose stored credential may resolve for one
 * server this turn. Only github's credential is pairing-bound;
 * every other server resolves per-uid config/env. Unbound turns
 * pass credentialPairingId: null so the slot's GitHub credential
 * cannot resolve for a different acting uid. */
function credentialPairingFor(ctx: McpTurnContext, serverId: string, pairingId: string): string | null {
  if (serverId === 'github' && ctx?.credentialPairingId !== undefined) {
    return normalizePairingId(ctx.credentialPairingId);
  }
  return pairingId;
}

/** One listed MCP tool -> Gemini FunctionDeclaration. inputSchema
 * passes through as parametersJsonSchema (the @google/genai
 * mcpToGeminiTool shape); outputSchema, when present, as
 * responseJsonSchema. */
function cloneSchema<T>(schema: T): T {
  try { return structuredClone(schema); } catch { return schema; }
}

export function mcpListedToolToDeclaration(serverId: string, tool: McpListedTool): FunctionDeclaration {
  // R2-P3-S21-L6 defence in depth: validateListedTool already
  // truncates, but a declaration built from an unvalidated listing
  // must not ship an unbounded description either.
  const description = tool.description && tool.description.length > MCP_MAX_TOOL_DESCRIPTION_CHARS
    ? `${tool.description.slice(0, MCP_MAX_TOOL_DESCRIPTION_CHARS - 1)}…`
    : tool.description;
  const declaration: FunctionDeclaration = {
    name: mcpToolName(serverId, tool.name),
    ...(description ? { description } : {}),
    // B06-L3: clone schemas — downstream mutation must not poison
    // the cached listing this declaration was built from.
    parametersJsonSchema: cloneSchema(tool.inputSchema),
  };
  if (tool.outputSchema) declaration.responseJsonSchema = cloneSchema(tool.outputSchema);
  return declaration;
}

/** The MCP tools this turn may call, as Gemini FunctionDeclarations.
 * Lazy: each server starts on first use inside the manager; a
 * down/disabled server contributes zero tools and the turn proceeds
 * without it. Never throws. */
export async function getMcpTools(
  ctx: McpTurnContext,
  deps?: McpToolsDeps,
): Promise<FunctionDeclaration[]> {
  try {
    const uid = (ctx?.googleSub || '').trim();
    if (!uid) return [];
    // H1 (MCP audit): a turn with no pairing cookie gets NO MCP tools
    // — the legacy (null-pairing) identity slot is never consulted, so
    // a cookie-less visitor cannot inherit the owner's identity and
    // tokens. Mirrors the test-key gate (server.ts).
    const pairingId = turnPairingId(ctx);
    if (!pairingId) return [];
    // R2-P3-S21-M1: relevance gating FIRST — before the owner
    // identity read, any enabled-check read, or any spawn. A turn
    // about none of the servers pays zero MCP Firestore reads,
    // spawns nothing, and ships no declarations.
    const relevant = relevantMcpServerIds(ctx.userMessage);
    if (relevant !== null && relevant.length === 0) return [];
    const manager = deps?.manager ?? getMcpManager();
    const isOwner = await isMcpOwnerTurn(ctx, deps);
    const visibleAll = visibleServerDefsForTurn(manager.listDefs(), { signedIn: true, isOwner });
    const visible = relevant === null
      ? visibleAll
      : visibleAll.filter((def) => relevant.includes(def.id));
    if (visible.length === 0) return [];
    // R2-P2-S21-M2: list/start servers in PARALLEL (order preserved
    // below) — serially, one hung enabled server delayed turn start
    // by its full start timeout and eight cold starts stacked. The
    // parallel cold-start spike is now bounded by relevance (one or
    // two servers on a typical turn) and the pre-spawn runtime cap.
    const perServer = await Promise.all(visible.map(async (def): Promise<Array<{ def: McpServerDef; tool: McpListedTool }>> => {
      let enabled: boolean;
      try {
        enabled = deps?.enabledForUser
          ? await deps.enabledForUser(uid, def)
          : await isMcpServerEnabledForUser(uid, def);
      } catch {
        enabled = def.defaultEnabled;
      }
      if (!enabled) return [];
      let tools: McpListedTool[];
      try {
        // Two-service split (S07): worker-first when WORKER_URL +
        // secret are set, local fallback on RPC failure. All gates
        // above (signed-out / pairing / owner / enabled) already
        // passed before any RPC. An injected test manager means
        // explicitly local — never RPC in tests. F3 M1: github on
        // an unbound turn lists with credentialPairingId null,
        // locally — the worker path resolves the slot credential
        // API-side, so it must never see the slot pairing there.
        const credPairingId = credentialPairingFor(ctx, def.id, pairingId);
        tools = deps?.manager || credPairingId === null
          ? await manager.listTools(def, uid, credPairingId)
          : await listMcpToolsWithWorkerFallback(def, uid, credPairingId, manager);
      } catch {
        return [];
      }
      return tools
        .filter((tool) => {
          if (isRegisterableMcpTool(def.id, tool.name)) return true;
          console.warn(`[mcp] Skipping unknown tool ${def.id}/${tool.name} — not in the verified allowlist (R2-P2-S21-M1).`);
          return false;
        })
        .map((tool) => ({ def, tool }));
    }));
    // R2-P3-S21-M1: cap declarations per turn, explicitly named
    // servers first (then registry order), so the all-servers case
    // cannot ship ~189 declarations and crowd out the core tools.
    const msg = (ctx.userMessage || '').trim();
    const groups = perServer
      .map((group, index) => ({ group, index, def: visible[index] }))
      .sort((a, b) => {
        const aNamed = msg && MCP_EXPLICIT_NAME_PATTERNS[a.def.id]?.test(msg) ? 0 : 1;
        const bNamed = msg && MCP_EXPLICIT_NAME_PATTERNS[b.def.id]?.test(msg) ? 0 : 1;
        return aNamed - bNamed || a.index - b.index;
      });
    const out: FunctionDeclaration[] = [];
    const seen = new Set<string>();
    for (const { group } of groups) {
      for (const { def, tool } of group) {
        if (out.length >= MCP_MAX_DECLARATIONS_PER_TURN) break;
        const declaration = mcpListedToolToDeclaration(def.id, tool);
        const name = declaration.name;
        if (!name || seen.has(name)) continue;
        seen.add(name);
        rememberNamespacedTool(name, def.id, tool.name);
        out.push(declaration);
      }
    }
    const totalListed = perServer.reduce((n, group) => n + group.length, 0);
    if (totalListed > out.length) {
      console.warn(`[mcp] Declaration cap: shipping ${out.length} of ${totalListed} listed MCP tools this turn (cap ${MCP_MAX_DECLARATIONS_PER_TURN}).`);
    }
    return out;
  } catch {
    return [];
  }
}

/** Convert MCP declarations for the OpenAI-compatible loop: the
 * parametersJsonSchema passes through as the OpenAI `parameters`
 * object (no conversion — the schema is already JSON Schema). */
export function mcpToOpenAITools(declarations: FunctionDeclaration[]): Array<Record<string, unknown>> {
  return declarations
    .filter((fn) => fn.name && fn.name.startsWith(MCP_TOOL_PREFIX))
    .map((fn) => {
      const params = fn.parametersJsonSchema;
      const parameters = params && typeof params === 'object' && !Array.isArray(params)
        ? (params as Record<string, unknown>)
        : { type: 'object', properties: {} };
      return {
        type: 'function',
        function: {
          name: fn.name,
          description: fn.description || '',
          parameters,
        },
      };
    });
}

/** Execute one MCP tool call from the agent loop. Re-checks the
 * owner + enabled gates at call time (registration is never trusted
 * alone) and returns { content } / { error } like any server tool.
 * The tool name is model-supplied, so it is parsed — never trusted —
 * and an unknown name is an honest error, never a core-tool call.
 *
 * H3 write gates (call-time, after the owner/enabled checks):
 * - GitHub write tools run only against a repo in the allow-list
 *   (per-user doc + GITHUB_MCP_ALLOWED_REPOS env; empty list =
 *   every write refused). create_repository is always refused — it
 *   names no existing repo, so it can never be allow-listed.
 *   fork_repository is likewise always refused (R2-P3-S21-L4): its
 *   owner/repo name the SOURCE, so the destination account/org a
 *   fork creates a repo in was never allow-list checked.
 * - Supabase write tools run only when writes are explicitly
 *   enabled for the turn (per-user doc writeEnabled or
 *   SUPABASE_MCP_ALLOW_WRITES=1); otherwise the server is in
 *   read-only mode and the call is refused here as well as by the
 *   server itself (which hides write tools and throws in
 *   read-only mode).
 * - Stripe write tools run only when writes are explicitly enabled
 *   for the turn (per-user doc writeEnabled or
 *   STRIPE_MCP_ALLOW_WRITES=1). The proxy has no --read-only flag,
 *   so this gate is the only backstop.
 * - Sentry write tools (onboarding_status_update,
 *   submit_feedback_to_sentry_team — the two mutating tools the
 *   --skills inspect listing contains) are ALWAYS refused: Sentry
 *   has no write opt-in, so there is no turn in which the model may
 *   call them — same always-refuse shape as GitHub's
 *   create_repository. The other 24 write-capable Sentry tools are
 *   kept unlisted by the --skills inspect spawn flag AND refused
 *   here if they ever appear (isSentryWriteTool covers the
 *   excluded-by-skill set, R2-P2-S21-M1).
 * - Railway destructive tools (delete/remove/redeploy/scale/...)
 *   run only when the turn's user message explicitly asked for that
 *   action (see isRailwayDestructiveExplicitlyRequested); `deploy`
 *   additionally requires its `path` arg inside the turn's own
 *   project directory.
 * - Railway NON-destructive write tools (create_project,
 *   create_service, create_volume, generate_domain, ...) run only
 *   when writes are explicitly enabled for the turn (per-user doc
 *   writeEnabled or RAILWAY_MCP_ALLOW_WRITES=1); otherwise Railway
 *   is read-only. Destructive tools are not covered by this flag —
 *   they need the explicit ask above regardless.
 *
 * Low (e): args larger than MCP_MAX_ARGS_JSON_CHARS are refused
 * before any call, and each (pairing, server) has a call budget —
 * over budget is an honest error, never a queue. Every outcome is
 * audit-logged once (pairing first 8 chars, server, tool, ok —
 * never args/values). */
export async function executeMcpTool(
  name: string,
  args: unknown,
  ctx: McpTurnContext,
  deps?: McpToolsDeps,
): Promise<Record<string, unknown>> {
  const parsed = parseMcpToolName(name);
  const uid = (ctx?.googleSub || '').trim();
  const pairingId = turnPairingId(ctx);
  // R2-P2-S21-L6: rate-limit + audit-log EVERY attempt, including
  // early refusals (unknown name, signed-out, no pairing) — the
  // budget claims to count attempts, and a looping model must not
  // hammer identity/list paths uncounted. Bucket by pairing when
  // available, else by uid, else a shared anonymous bucket.
  const rateBucket = pairingId ?? (uid ? `uid:${uid}` : 'anonymous');
  const auditServer = parsed?.serverId ?? 'unknown';
  const auditTool = parsed?.toolName ?? sanitizeMcpNamePart(String(name ?? '')).slice(0, 64);
  // A28-M6: uid bucket too — rotating pairings under one account
  // share the budget.
  if (!checkMcpCallRateLimit(rateBucket, auditServer)
    || (uid && rateBucket !== `uid:${uid}` && !checkMcpCallRateLimit(`uid:${uid}`, auditServer))) {
    logMcpCall(rateBucket, auditServer, auditTool, false, 'refused=rate-limited');
    return { error: `MCP call budget exceeded for server "${auditServer}" — try again later.` };
  }
  // R2-P2-S21-L6: args-size validation BEFORE name resolution/list,
  // so an oversized payload is refused before any spawn.
  const toolArgs: Record<string, unknown> =
    args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
  let argsJson = '';
  try {
    argsJson = JSON.stringify(toolArgs);
  } catch {
    logMcpCall(rateBucket, auditServer, auditTool, false, 'refused=args-not-serializable');
    return { error: `MCP tool "${name}" arguments are not serializable.` };
  }
  if (argsJson.length > MCP_MAX_ARGS_JSON_CHARS) {
    logMcpCall(rateBucket, auditServer, auditTool, false, 'refused=args-too-large');
    return { error: `MCP tool "${name}" arguments are too large (${argsJson.length} chars, max ${MCP_MAX_ARGS_JSON_CHARS}).` };
  }
  if (!parsed) {
    logMcpCall(rateBucket, auditServer, auditTool, false, 'refused=unknown-tool');
    return { error: `Unknown MCP tool "${name}".` };
  }
  if (!uid) {
    logMcpCall(rateBucket, parsed.serverId, parsed.toolName, false, 'refused=signed-out');
    return { error: 'MCP tools need a signed-in user.' };
  }
  // H1 (MCP audit): no pairing cookie => no MCP call, even when the
  // caller can name a tool — the legacy identity slot is never
  // consulted for the owner check or for token resolution.
  if (!pairingId) {
    logMcpCall(rateBucket, parsed.serverId, parsed.toolName, false, 'refused=no-pairing');
    return { error: 'MCP tools need a signed-in browser session.' };
  }
  const manager = deps?.manager ?? getMcpManager();
  const def = manager.getDef(parsed.serverId) ?? getServerDef(parsed.serverId);
  if (!def) {
    logMcpCall(pairingId, parsed.serverId, parsed.toolName, false, 'refused=unknown-server');
    return { error: `Unknown MCP server "${parsed.serverId}".` };
  }
  if (def.ownerOnly && !(await isMcpOwnerTurn(ctx, deps))) {
    logMcpCall(pairingId, parsed.serverId, parsed.toolName, false, 'refused=not-owner');
    return { error: `MCP server "${def.id}" is owner-only.` };
  }
  let enabled: boolean;
  try {
    enabled = deps?.enabledForUser
      ? await deps.enabledForUser(uid, def)
      : await isMcpServerEnabledForUser(uid, def);
  } catch {
    enabled = def.defaultEnabled;
  }
  if (!enabled) {
    logMcpCall(pairingId, parsed.serverId, parsed.toolName, false, 'refused=disabled');
    return { error: `MCP server "${def.id}" is disabled for this user.` };
  }
  // R2-P2-S21-M1 allowlist, pre-spawn: a name that matches no known
  // tool (sanitized) is refused without listing/spawning the server.
  const knownSanitized = (KNOWN_MCP_TOOLS[parsed.serverId] ?? [])
    .some((t) => sanitizeMcpNamePart(t) === parsed.toolName);
  if (!knownSanitized) {
    logMcpCall(pairingId, parsed.serverId, parsed.toolName, false, 'refused=unknown-tool');
    return { error: `Unknown MCP tool "${name}".` };
  }
  // Resolve the real (unsanitized) tool name: the registration map
  // first; otherwise match the sanitized remainder against the
  // server's listed tools (sanitization is lossy: 'a-b' and 'a_b'
  // collide, so the live list is the authority).
  let realToolName = parsed.toolName;
  const remembered = namespacedTools.get(name);
  // F3 M1: github on an unbound turn resolves/calls with
  // credentialPairingId null, locally (see getMcpTools).
  const credPairingId = credentialPairingFor(ctx, parsed.serverId, pairingId);
  if (!remembered) {
    try {
      const listed = deps?.manager || credPairingId === null
        ? await manager.listTools(def, uid, credPairingId)
        : await listMcpToolsWithWorkerFallback(def, uid, credPairingId, manager);
      const match = listed.find((t) => sanitizeMcpNamePart(t.name) === parsed.toolName);
      if (!match) {
        logMcpCall(pairingId, parsed.serverId, parsed.toolName, false, 'refused=unknown-tool');
        return { error: `Unknown MCP tool "${name}".` };
      }
      realToolName = match.name;
    } catch {
      logMcpCall(pairingId, parsed.serverId, parsed.toolName, false, 'refused=unavailable');
      return { error: `MCP server "${def.id}" is unavailable.` };
    }
  }
  // R2-P2-S21-M1: the resolved real name must be on the allowlist —
  // a remembered/listed unknown tool never executes.
  if (!isKnownMcpTool(parsed.serverId, realToolName)) {
    logMcpCall(pairingId, parsed.serverId, realToolName, false, 'refused=unknown-tool');
    return { error: `Unknown MCP tool "${name}".` };
  }
  // H3: GitHub write gate — repo allow-list, default-deny.
  if (parsed.serverId === 'github' && isGitHubWriteTool(realToolName)) {
    let allowed: readonly string[];
    try {
      allowed = deps?.githubAllowedRepos
        ? await deps.githubAllowedRepos(uid)
        : await resolveGitHubAllowedRepos(uid);
    } catch {
      allowed = [];
    }
    if (!isGitHubWriteAllowed(realToolName, toolArgs, allowed)) {
      logMcpCall(pairingId, parsed.serverId, realToolName, false, 'refused=repo-not-allowed');
      if (realToolName === 'create_repository' || realToolName === 'fork_repository') {
        return { error: 'MCP GitHub cannot create or fork repositories — create them outside the agent.' };
      }
      return { error: `MCP GitHub write refused: the target repo is not in the allowed repos list. Add it in Keys → MCP Servers (GitHub) or GITHUB_MCP_ALLOWED_REPOS.` };
    }
    // B06-M3: key-material scan over EVERY string value in the args
    // for ALL GitHub write tools — issue/PR/comment bodies could
    // publish a secret into an allowed repo just as file content can.
    // C06-M2: scan the WHOLE args JSON once (already 64 KB-bounded) —
    // the old 512-node DFS was bypassable by filler padding and never
    // scanned object keys.
    if (containsKeyMaterial(argsJson)) {
      logMcpCall(pairingId, parsed.serverId, realToolName, false, 'refused=key-material');
      return { error: 'MCP GitHub write refused: the arguments contain key material (a private key or provider token shape) — remove it and use an env var/secret store.' };
    }
    // Pass1 A10-H2: the allowlist gate never looked at WHAT was being
    // written — push_files/create_or_update_file could publish .env,
    // id_rsa, .aws/credentials or .github/workflows/* into an allowed
    // repo. Same path guard + key-material scan as direct pushes.
    if (realToolName === 'push_files' || realToolName === 'create_or_update_file') {
      const entries: Array<{ path?: unknown; content?: unknown }> = realToolName === 'push_files'
        ? (Array.isArray(toolArgs.files) ? toolArgs.files as Array<{ path?: unknown; content?: unknown }> : [])
        : [{ path: toolArgs.path, content: toolArgs.content }];
      for (const entry of entries) {
        const p = typeof entry.path === 'string' ? entry.path : '';
        if (!p || sanitizeRepoPath(p) !== p.replace(/\\/g, '/')) {
          logMcpCall(pairingId, parsed.serverId, realToolName, false, 'refused=secret-path');
          return { error: `MCP GitHub write refused: "${p}" is a secret/protected path (secret file or directory, .git, or .github/workflows) and is never pushed.` };
        }
        if (typeof entry.content === 'string' && containsKeyMaterial(entry.content)) {
          logMcpCall(pairingId, parsed.serverId, realToolName, false, 'refused=key-material');
          return { error: `MCP GitHub write refused: "${p}" contains key material (a private key or provider token shape) — remove it and use an env var/secret store.` };
        }
      }
    }
  }
  // Pass3 C10-M3: GitHub READ of a secret path is refused — the
  // write side had the guard, get_file_contents did not, so a
  // committed .env/id_rsa in an allowed repo came back raw.
  if (parsed.serverId === 'github' && (realToolName === 'get_file_contents' || realToolName === 'get_file_contents_raw')) {
    const readPath = typeof toolArgs.path === 'string' ? toolArgs.path : '';
    if (readPath && isSecretPath(readPath)) {
      logMcpCall(pairingId, parsed.serverId, realToolName, false, 'refused=secret-path-read');
      return { error: `MCP GitHub read refused: "${readPath}" is a secret path and is never read.` };
    }
  }
  // H3: Supabase write gate — read-only by default.
  if (parsed.serverId === 'supabase' && isSupabaseWriteTool(realToolName)) {
    let writeEnabled = false;
    try {
      writeEnabled = deps?.supabaseWriteEnabled
        ? await deps.supabaseWriteEnabled(uid)
        : await isSupabaseWriteEnabledForTurn(uid);
    } catch {
      writeEnabled = false;
    }
    if (!writeEnabled) {
      logMcpCall(pairingId, parsed.serverId, realToolName, false, 'refused=supabase-read-only');
      return { error: 'Supabase is in read-only mode — enable writes in Keys → MCP Servers (Supabase) or SUPABASE_MCP_ALLOW_WRITES=1 first.' };
    }
  }
  // H3: Stripe write gate — read-only by default. The proxy has no
  // --read-only flag, so this call-time gate is the only backstop
  // (a read-only-permissioned restricted key is the recommended
  // second backstop). stripe_api_write IS the whole generic write
  // surface: one tool for every POST/PATCH/PUT/DELETE.
  if (parsed.serverId === 'stripe' && isStripeWriteTool(realToolName)) {
    let writeEnabled = false;
    try {
      writeEnabled = deps?.stripeWriteEnabled
        ? await deps.stripeWriteEnabled(uid)
        : await isStripeWriteEnabledForTurn(uid);
    } catch {
      writeEnabled = false;
    }
    if (!writeEnabled) {
      logMcpCall(pairingId, parsed.serverId, realToolName, false, 'refused=stripe-read-only');
      return { error: 'Stripe is in read-only mode — enable writes in Keys → MCP Servers (Stripe) or STRIPE_MCP_ALLOW_WRITES=1 first.' };
    }
  }
  // C06-M7: money-movement / destructive tools need the USER's own
  // explicit ask THIS turn, not just the standing write toggle —
  // prompt-injected content in an owner turn must not move money or
  // drop data. Same matcher shape as the Railway gate.
  {
    const stripeMoney = parsed.serverId === 'stripe'
      && ['send_money', 'transfer_money', 'setup_recipient', 'convert_currency', 'atlas_company_formation'].includes(realToolName);
    const supabaseDestructive = parsed.serverId === 'supabase' && (
      ['delete_branch', 'pause_project', 'reset_branch', 'merge_branch'].includes(realToolName)
      || ((realToolName === 'execute_sql' || realToolName === 'apply_migration')
        && sqlLooksDestructive((toolArgs as Record<string, unknown>).query ?? (toolArgs as Record<string, unknown>).sql))
    );
    if ((stripeMoney || supabaseDestructive)
      && !isDestructiveMcpExplicitlyRequested(ctx.userMessage, realToolName)) {
      logMcpCall(pairingId, parsed.serverId, realToolName, false, 'refused=needs-explicit-ask');
      return { error: `MCP ${parsed.serverId} tool "${realToolName}" moves money or destroys data — it runs only when you explicitly ask for that action in your own message this turn. Please state the action plainly (for example: "send the money" / "delete the branch").` };
    }
  }
  // H3: Sentry write gate — always refused. The --skills inspect
  // listing contains two mutating tools (onboarding_status_update,
  // submit_feedback_to_sentry_team); Sentry has no write opt-in, so
  // no turn may call them — the server is read-only by construction
  // and this gate is what makes that true for the two that leak
  // through the listing (see SENTRY_MCP_WRITE_TOOLS).
  if (parsed.serverId === 'sentry' && isSentryWriteTool(realToolName)) {
    logMcpCall(pairingId, parsed.serverId, realToolName, false, 'refused=sentry-read-only');
    return { error: 'Sentry is read-only — this tool mutates Sentry state and cannot be called from the agent.' };
  }
  // H3: Railway destructive gate — a destructive tool runs only when
  // the USER's own message in this turn explicitly asked for that
  // action (matched by isRailwayDestructiveExplicitlyRequested
  // against ctx.userMessage, threaded from the agent loops — never
  // model output, never tool args). Fail-closed: no message, no
  // match, or a negated ask all refuse. `deploy` additionally
  // requires its `path` arg to resolve inside this turn's own
  // project directory (the path is a directory ON THE SERVER
  // machine — without the bound the model could tar up /etc, the
  // repo root, or another session).
  if (parsed.serverId === 'railway' && isRailwayDestructiveTool(realToolName)) {
    let explicit = false;
    try {
      explicit = deps?.railwayDestructiveExplicit
        ? deps.railwayDestructiveExplicit(ctx.userMessage, realToolName)
        : isRailwayDestructiveExplicitlyRequested(ctx.userMessage, realToolName);
    } catch {
      explicit = false;
    }
    const gate = railwayDestructiveGate({ toolName: realToolName, userExplicitlyRequested: explicit });
    if (!gate.allowed) {
      logMcpCall(pairingId, parsed.serverId, realToolName, false, 'refused=railway-destructive');
      return { error: gate.reason };
    }
    if (realToolName === 'deploy' && !isRailwayDeployPathAllowed(toolArgs.path, ctx.sessionId)) {
      logMcpCall(pairingId, parsed.serverId, realToolName, false, 'refused=railway-deploy-path');
      return { error: 'Railway deploy refused: the deploy path must be inside this turn\'s own project directory.' };
    }
  }
  // H3: Railway non-destructive write gate — read-only by default.
  // The 15 create/update tools (create_project, create_service,
  // create_volume, generate_domain, …) can create billable
  // resources on the model's own initiative, so they need the same
  // explicit opt-in as Stripe/Supabase writes (per-user doc
  // writeEnabled or RAILWAY_MCP_ALLOW_WRITES=1). Destructive tools
  // are NOT covered here — they need the explicit ask above
  // regardless of this flag. The upstream server has no read-only
  // mode, so this call-time gate is the only backstop.
  if (parsed.serverId === 'railway' && isRailwayWriteTool(realToolName) && !isRailwayDestructiveTool(realToolName)) {
    let writeEnabled = false;
    try {
      writeEnabled = deps?.railwayWriteEnabled
        ? await deps.railwayWriteEnabled(uid)
        : await isRailwayWriteEnabledForTurn(uid);
    } catch {
      writeEnabled = false;
    }
    if (!writeEnabled) {
      logMcpCall(pairingId, parsed.serverId, realToolName, false, 'refused=railway-read-only');
      return { error: 'Railway is in read-only mode — enable writes in Keys → MCP Servers (Railway) or RAILWAY_MCP_ALLOW_WRITES=1 first.' };
    }
  }
  // Worker-first when configured (see getMcpTools note); every gate
  // above has already passed. Unknown-outcome calls are NOT retried
  // locally (double-execute risk) — remoteTransport decides.
  // A06-M2: railway deploy's path was validated on THIS filesystem;
  // executing it on the worker would tar the wrong tree. Local-only.
  const forceLocal = (parsed.serverId === 'railway' && realToolName === 'deploy')
    || credPairingId === null;
  const result = deps?.manager || forceLocal
    ? await manager.callTool(def, realToolName, toolArgs, uid, credPairingId)
    : await callMcpToolWithWorkerFallback(def, realToolName, toolArgs, uid, credPairingId, manager, undefined, {
        writesAllowed: true,
        // C06-L6: per-class gate verdicts the worker re-checks.
        gateProof: parsed.serverId === 'github' && isGitHubWriteTool(realToolName)
          ? { repoAllowlistChecked: true, keyMaterialScanDone: true }
          : undefined,
      });
  logMcpCall(pairingId, parsed.serverId, realToolName, result.ok);
  // Pass4 H2: Railway variable-bearing tools are names-only unless
  // the user's own message explicitly asked to see the values —
  // list_variables otherwise dumps every env value (DB passwords,
  // API keys) into the model context. Applies to error text too,
  // which can echo the same values.
  const railwayValuesRedacted = parsed.serverId === 'railway'
    && isRailwayVariableValueTool(realToolName)
    && !isRailwayVariableValuesExplicitlyRequested(ctx.userMessage);
  if (!result.ok) {
    const rawError = result.error ?? `MCP tool "${name}" failed.`;
    const errorText = railwayValuesRedacted
      ? redactRailwayVariableValues(realToolName, rawError, undefined).text
      : rawError;
    return { error: scrubKeyMaterial(errorText) };
  }
  let resultText = result.text ?? '';
  let structured: unknown = result.structuredContent;
  if (railwayValuesRedacted) {
    const redacted = redactRailwayVariableValues(realToolName, resultText, structured);
    resultText = redacted.text;
    structured = redacted.structuredContent;
  }
  // Pass3 C10-M3 + Pass4 H2: scrub key material from ALL MCP results
  // before the model sees them, not just GitHub reads — Supabase /
  // Stripe / Sentry / Railway / search results echo committed or
  // configured secrets just as readily. scrubDeep fails closed
  // (truncates) beyond its budget; the old GitHub-only path returned
  // the RAW structuredContent when its JSON round-trip failed.
  const out: Record<string, unknown> = { content: scrubKeyMaterial(resultText) };
  if (structured) out.structuredContent = scrubDeep(structured);
  return out;
}

/** Status snapshot for GET /api/mcp/status (owner-gated in server.ts). */
export function getMcpStatusSnapshot(uid: string | null | undefined): McpServerSnapshot[] {
  try {
    return getMcpManager().statusSnapshot(uid);
  } catch {
    return [];
  }
}
/** A06-L3/L7: status must say when children live on the worker.
 * Owner definition (documented): tool turns = owner pairing OR
 * admin identity; config routes = admin identity only (config is
 * stored under the admin uid); status = same gate as tools, and it
 * snapshots the uid that gate authorised (server.ts passes it). */
export function getMcpStatusMode(): 'worker' | 'local' {
  try { return isMcpWorkerConfigured() ? 'worker' : 'local'; } catch { return 'local'; }
}
