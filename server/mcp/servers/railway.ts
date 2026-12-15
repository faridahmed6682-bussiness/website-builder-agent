// Railway MCP server definition (slice: MCP five-servers, 2026-12-06).
//
// WHICH SERVER THIS IS — read this first, because Railway has had
// three different "MCP servers" and they are NOT the same product:
//
//   SHIPPED: `railway mcp local` — the in-process MCP server bundled
//   in the Railway CLI (@railway/cli, pinned 5.77.2 below). stdio,
//   47 tools, talks directly to the Railway GraphQL API using the
//   CLI's credentials (RAILWAY_API_TOKEN env var — an account or
//   workspace token created at railway.com/account/tokens).
//
//   NOT shipped (1): @railway/mcp-server (npm 0.1.12) — DEPRECATED.
//   The registry marks it "Deprecated: Railway MCP is now bundled
//   into the Railway CLI. Use 'railway mcp'." (verified live from the
//   npm registry 2026-12-06). It is only a shim that launches
//   `railway mcp` and exits with migration steps if the CLI is
//   missing. Nothing in this file uses it.
//
//   NOT shipped (2): the hosted server at mcp.railway.com —
//   Streamable HTTP + OAuth (docs.railway.com/ai/mcp-server,
//   verified 2026-12-06). The site client is stdio-only and the
//   types.ts contract forbids a non-stdio def without an audit, so
//   the hosted server is a NO-GO here. It also exposes a different,
//   smaller tool set (11 tools + database/automation groups) and
//   refuses project tokens ("requires a user identity for billing
//   and audit trails").
//
//   NOT shipped (3): the community servers (e.g. the 30-tool
//   wardspan/railway-mcp-server and @jasontanswe/railway-mcp).
//   They are unofficial, and the 30-tool one exposes `raw_graphql`
//   — an arbitrary-GraphQL escape hatch that would defeat ANY
//   destructive-tools list (delete/restart anything through one
//   ungated tool). The shipped local server has NO raw_graphql
//   tool (verified by live tools/list below), so the destructive
//   list in this file is complete for the server we actually run.
//
// LIVE VERIFICATION (2026-12-06, CLI 5.77.2, dummy token only):
//   - `railway mcp local` over stdio: initialize OK, tools/list
//     returns exactly the 47 tools in RAILWAY_MCP_TOOLS.
//   - `whoami` with a dummy RAILWAY_API_TOKEN fails honestly:
//     "Not authenticated. Run 'railway login' first. Error:
//     Unauthorized. Please check that your RAILWAY_API_TOKEN is
//     valid ..." — proving the local server reads RAILWAY_API_TOKEN
//     from env and uses it for API auth (no interactive login
//     needed when the token is set).
//   - The @railway/cli npm package's bin is bin/railway.js, a Node
//     script that execFileSync's the downloaded platform binary
//     with stdio:'inherit' — so `node <entry> mcp local` fits the
//     site's `node <entry>` stdio model. Verified live through an
//     equivalent wrapper: initialize + tools/list returned all 47
//     tools, and killing the node wrapper kills the binary too
//     (stdin EOF — no orphan observed).
//   - Destructive tools carry NO `confirm` parameter in the live
//     5.77.2 schemas (the docs' "preview before confirm: true"
//     does not appear as a tool input) — the site's call-time
//     destructive gate in this file is the ONLY backstop. The drift
//     test in test-mcp-railway.ts pins this.
//
// DEPLOYMENT REQUIREMENT (coordinator): @railway/cli's postinstall
// downloads the platform binary (~static musl build for Linux
// x64) into node_modules/@railway/cli/bin/ at INSTALL time —
// build-time, not runtime. If postinstall is skipped
// (--ignore-scripts) or fails, bin/railway.js exits 127 with
// ENOENT and this module reports 'not-configured' (the binary
// check in resolveRailwayEntryPoint), never a boot failure.
// Render builds run postinstall by default; the binary must be
// present for the server to be usable at all.
//
// AUTH — account/workspace token only. Railway has two token
// kinds: RAILWAY_TOKEN (project-scoped) and RAILWAY_API_TOKEN
// (account/workspace). The hosted server refuses project tokens;
// the local server's own error message names RAILWAY_API_TOKEN,
// and account-level listing (list_projects across workspaces)
// needs an account/workspace token. This module accepts ONLY
// RAILWAY_API_TOKEN — a project token must never be entered here.
//
// FREE TIER (verified from Railway's pricing page + plan docs as
// reported 2026-11/12): new accounts get a one-time $5 trial
// credit for 30 days, no card required; after that the account
// reverts to the Free plan ($0/month, $1 of usage credit/month,
// 1 project, 3 services, 1 vCPU / 0.5 GB per service, no custom
// domain). Hobby is $5/month (includes $5 usage), Pro $20/month
// per workspace. The MCP server itself is free; usage is billed
// by Railway. The Free $1/month does NOT keep a typical app +
// database running for a full month — tell the user that plainly
// in the UI note (see RAILWAY_MCP_UI_NOTE).
//
// Config sources (in precedence order, owner-only):
//   1. Per-user Firestore doc nexus_users/{uid}/mcp/railway — this
//      module's own store (the GitHub-slice pattern: server/mcp/
//      servers/github.ts), NOT configRoutes.ts delegation, because
//      configRoutes.isMcpServerId currently rejects 'railway' at
//      RUNTIME (returns null / throws 'Unknown MCP server') until
//      the coordinator extends it. The doc shape is identical to
//      the configRoutes shape, so the coordinator's later extension
//      interoperates: { ownerUid, serverId: 'railway',
//      schemaVersion: 1, enabled,
//      credentials?: { apiToken: <encrypted string> } }.
//      Credential values are opaque serialized ciphertext
//      (encryptSecretString — AES-256-GCM with the key-pool key,
//      never plaintext, never logged). The token is decrypted
//      only inside the spawn path.
//   2. Server env default RAILWAY_API_TOKEN (Render env,
//      owner-only use).
// With neither, the server is DISABLED with state 'not-configured'.
//
// Owner gating: mcp_railway_* tools are registered ONLY when the
// turn's user is an owner/admin — centralized isAdmin(email) in
// server/agent/googleSignIn.ts, or isOwnerRequest(req) in
// server/auth.ts (pairing owner). A signed-out visitor or a
// non-owner gets zero tools and never another user's Railway
// credentials.
//
// DESTRUCTIVE GUARD: Railway can destroy infrastructure (delete
// service/volume/bucket/domain, redeploy). RAILWAY_MCP_DESTRUCTIVE_
// TOOLS lists every destructive tool in the shipped 47; the pure
// gate railwayDestructiveGate() refuses a destructive call at
// call time unless the user's turn explicitly asked for that
// destructive action. The coordinator wires it into
// server/mcp/tools.ts executeMcpTool (analogous to the Supabase
// write gate). Until the turn-level explicit-intent signal exists,
// the gate defaults to REFUSE — a destructive call is never
// allowed on the model's say-so alone. The site must also never
// delete/redeploy on its own initiative: deploy only when the
// user asks, never as a side effect.
//
// Slice ownership: this module owns the Railway def + its auth
// wiring + the destructive gate (turn scoping lives in
// server/mcp/tools.ts). The
// registry (server/mcp/registry.ts), types (McPServerId /
// McpRequiresAuth unions), configRoutes (MCP_SERVERS UI entry +
// isMcpServerId) and tools.ts (call-time gate wiring) are owned by
// the coordinator — see RAILWAY_COORDINATOR_WIRING in the test
// report; this file cannot compile against McpServerDef until the
// 'railway' id is added to those unions (RailwayMcpDef below is
// the structural stand-in).
import fs from 'node:fs';
import path from 'node:path';
import { sessionDirFor } from '../../agent/ensureScaffold.ts';
import { getFirestoreDb } from '../../agent/durableMemory.ts';
import { encryptSecretString, decryptSecretString } from '../../agent/userKeyPools.ts';
import { resolveServerEntry } from '../resolveEntry.ts';
import { McpConfigTransientError, type McpStdioServerDef } from '../types.ts';

// ---------------------------------------------------------------------------
// Def (contract with the coordinator)
// ---------------------------------------------------------------------------

export const RAILWAY_MCP_ID = 'railway';

/** Prefix the registry applies to this server's tools, so a turn's tool
 * list shows them as mcp_railway_list_projects, mcp_railway_deploy,
 * ... — the prefix the owner gate filters on. */
export const MCP_RAILWAY_TOOL_PREFIX = 'mcp_railway_';

/** Pinned upstream: the Railway CLI carrying `railway mcp local`.
 * Verified live 2026-12-06: npm @railway/cli 5.77.2 (released
 * 2026-12-05), engines node >= 16 (Node 22 fine), bin
 * bin/railway.js (a Node script exec'ing the downloaded binary). */
export const RAILWAY_CLI_VERSION = '5.77.2';
export const RAILWAY_CLI_PACKAGE = '@railway/cli';

/** The def, in the canonical McpServerDef shape. `args` is
 * ['mcp', 'local']: the client spawns `node <entry> mcp local` —
 * never npx, never a runtime download. The token travels in env
 * only, never on argv. */
export const RAILWAY_MCP_DEF: McpStdioServerDef = {
  id: RAILWAY_MCP_ID,
  name: 'Railway',
  description:
    'Railway MCP server (local, via the Railway CLI): manage Railway projects, services, deployments, variables, domains, volumes and buckets. Write-capable and destructive — owner-only.',
  transport: 'stdio',
  command: 'node',
  packageName: RAILWAY_CLI_PACKAGE,
  entry: 'bin/railway.js',
  args: ['mcp', 'local'],
  env: [{ name: 'RAILWAY_API_TOKEN', credentialField: 'apiToken', required: true }],
  readOnly: false,
  requiresAuth: 'railway',
  defaultEnabled: false,
  ownerOnly: true,
};

/** All 47 tools the shipped server exposes — verified by live
 * tools/list against CLI 5.77.2 (`railway mcp local`, dummy token,
 * 2026-12-06). The drift test in test-mcp-railway.ts re-lists the
 * live server on every run and fails if the CLI adds, renames or
 * drops a tool, so this list cannot silently rot. NOTE: this is the
 * LOCAL server's list. The hosted mcp.railway.com list is different
 * (hyphenated names, ~11 core tools + database/automation groups)
 * and the old community server's 30-tool list is different again
 * (and contains raw_graphql) — neither is shipped here. */
export const RAILWAY_MCP_TOOLS: readonly string[] = Object.freeze([
  'add_reference_variable',
  'connect_service_source',
  'create_bucket',
  'create_environment',
  'create_project',
  'create_service',
  'create_tcp_proxy',
  'create_volume',
  'delete_domain',
  'deploy',
  'deploy_template',
  'disconnect_service_source',
  'docs_fetch',
  'docs_search',
  'domain_status',
  'environment_status',
  'generate_domain',
  'get_logs',
  'get_service_config',
  'get_tcp_proxy',
  'http_error_rate',
  'http_requests',
  'http_response_time',
  'link_environment',
  'link_service',
  'list_deployments',
  'list_domains',
  'list_projects',
  'list_services',
  'list_tcp_proxies',
  'list_variables',
  'list_workspaces',
  'private_network_status',
  'private_network_update',
  'remove_bucket',
  'remove_service',
  'remove_tcp_proxy',
  'remove_volume',
  'retry_domain_certificate',
  'scale_service',
  'search_templates',
  'service_metrics',
  'set_variables',
  'update_domain',
  'update_service',
  'update_volume',
  'whoami',
]);

/** Destructive Railway tools — refused at call time (tools.ts) unless
 * the user's turn explicitly asked for that destructive action.
 * Every entry is a tool the live 5.77.2 local server exposes; the
 * drift test fails if any entry is not a real tool, and fails if a
 * tool is added to the server without a safe/destructive decision.
 *   - delete_domain / remove_bucket / remove_service /
 *     remove_tcp_proxy / remove_volume: the live descriptions say
 *     "This is irreversible."
 *   - deploy: uploads a tarball and starts a deployment — replaces
 *     the running service (traffic drops during rollout). Its `path`
 *     arg is a directory ON THE SERVER machine: the coordinator
 *     should additionally restrict which paths deploy may read.
 *   - deploy_template: creates + deploys billable resources.
 *   - disconnect_service_source: disconnects the deploy source —
 *     stops deployments and breaks the service's update path.
 *   - set_variables: triggers a redeploy unless skip_deploys is
 *     true (live description) — a redeploy drops traffic; it also
 *     mutates secrets.
 *   - scale_service: replica changes can scale a service to zero.
 *   - update_service: build/start/health-check/restart-policy
 *     changes can break or restart the service.
 * The local server has NO delete_project / delete_environment tool
 * (unlike the old community server) and NO raw_graphql escape
 * hatch — there is no ungated path around this list. */
export const RAILWAY_MCP_DESTRUCTIVE_TOOLS: readonly string[] = Object.freeze([
  'delete_domain',
  'deploy',
  'deploy_template',
  'disconnect_service_source',
  'remove_bucket',
  'remove_service',
  'remove_tcp_proxy',
  'remove_volume',
  'scale_service',
  'set_variables',
  'update_service',
]);

/** Write-capable but not destructive: creates or changes billable
 * resources / config, but does not delete anything or redeploy. */
export const RAILWAY_MCP_WRITE_TOOLS: readonly string[] = Object.freeze([
  'add_reference_variable',
  'connect_service_source',
  'create_bucket',
  'create_environment',
  'create_project',
  'create_service',
  'create_tcp_proxy',
  'create_volume',
  'generate_domain',
  'link_environment',
  'link_service',
  'private_network_update',
  'retry_domain_certificate',
  'update_domain',
  'update_volume',
]);

/** Read-only tools: lists, getters, metrics, logs, docs search.
 * These are the only tools that may ever run without an explicit
 * user instruction. */
export const RAILWAY_MCP_SAFE_TOOLS: readonly string[] = Object.freeze([
  'docs_fetch',
  'docs_search',
  'domain_status',
  'environment_status',
  'get_logs',
  'get_service_config',
  'get_tcp_proxy',
  'http_error_rate',
  'http_requests',
  'http_response_time',
  'list_deployments',
  'list_domains',
  'list_projects',
  'list_services',
  'list_tcp_proxies',
  'list_variables',
  'list_workspaces',
  'private_network_status',
  'search_templates',
  'service_metrics',
  'whoami',
]);

export function isRailwayDestructiveTool(toolName: string): boolean {
  return (RAILWAY_MCP_DESTRUCTIVE_TOOLS as readonly string[]).includes(toolName);
}

export function isRailwayWriteTool(toolName: string): boolean {
  return (
    isRailwayDestructiveTool(toolName)
    || (RAILWAY_MCP_WRITE_TOOLS as readonly string[]).includes(toolName)
  );
}

export function isRailwaySafeTool(toolName: string): boolean {
  return (RAILWAY_MCP_SAFE_TOOLS as readonly string[]).includes(toolName);
}

export function isRailwayMcpTool(toolName: string): boolean {
  return (RAILWAY_MCP_TOOLS as readonly string[]).includes(toolName);
}

// ---------------------------------------------------------------------------
// Destructive-call guard (pure — the coordinator wires it into
// server/mcp/tools.ts executeMcpTool, next to the Supabase write gate)
// ---------------------------------------------------------------------------

export interface RailwayDestructiveGateInput {
  /** Raw server tool name (e.g. 'remove_service'), no mcp_ prefix. */
  toolName: string;
  /** True ONLY when the user's own message in THIS turn explicitly
   * asked for that destructive action (e.g. "delete the staging
   * service", "redeploy the api service"). This flag must come from
   * the turn's user message — never from model output, never from
   * a tool call's arguments, never inherited from an earlier turn.
   * Until the coordinator threads that signal, callers pass false
   * and every destructive call is refused. */
  userExplicitlyRequested: boolean;
}

export interface RailwayDestructiveGateResult {
  allowed: boolean;
  /** Value-free reason (safe to show in UI/logs). */
  reason: string;
}

/** The real destructive gate. Fail-closed in every direction:
 * - a destructive tool without an explicit user instruction is
 *   REFUSED (the model's say-so alone is never enough);
 * - a destructive tool WITH an explicit instruction is allowed;
 * - a non-destructive tool is never gated here (allowed);
 * - an UNKNOWN tool name is REFUSED — an unlisted name must never
 *   slip past as "safe" (a future CLI version adding a destructive
 *   tool fails closed until the lists are updated). */
export function railwayDestructiveGate(
  input: RailwayDestructiveGateInput,
): RailwayDestructiveGateResult {
  const tool = (input?.toolName || '').trim();
  if (!tool) return { allowed: false, reason: 'Refused: no tool name was supplied.' };
  if (!isRailwayMcpTool(tool)) {
    return { allowed: false, reason: `Refused: unknown Railway tool "${tool}".` };
  }
  if (!isRailwayDestructiveTool(tool)) return { allowed: true, reason: 'Not a destructive tool.' };
  if (input.userExplicitlyRequested === true) {
    return { allowed: true, reason: 'Destructive action explicitly requested by the user this turn.' };
  }
  return {
    allowed: false,
    reason:
      `Refused: Railway tool "${tool}" is destructive — it deletes infrastructure or redeploys a service. `
      + 'Ask for it explicitly in your message (e.g. "delete the service" / "redeploy it") and it will run.',
  };
}

/** Per-destructive-tool wording that counts as the user explicitly
 * asking for THAT action in this turn's message. A match must name
 * the action, not just the service: "deploy it" counts for deploy,
 * "fix the service" does not.
 *
 * R2-P3-S21-L2: matching is CLAUSE-scoped and imperative-only for
 * every destructive tool (previously only deploy/scale required
 * imperative context; the other nine armed on verb+noun
 * co-occurrence anywhere, so "how does delete service work in
 * Railway? just checking logs" armed remove_service). A clause arms
 * the gate only when, after an optional request prefix (please /
 * now / then / can you / I want you to / …), it STARTS with the
 * destructive verb and names the target noun. Question clauses
 * (how does… / how to… / should I… / what happens if…), mentions
 * ("the delete service button"), reports ("deploy failed
 * yesterday"), and negations never arm — but a separate imperative
 * clause in the same message still does ("check the logs, then
 * delete the service"). Bengali asks likewise require an imperative
 * verb ending (করো/করুন/করে দাও/ফেলো — never the bare কর prefix,
 * which also matches করলে/করা question forms), and Bengali
 * question markers (উচিত, করলে, কী হবে, কীভাবে, …) refuse the
 * clause. Heuristic by design: it reads the user's own words,
 * never model output; ambiguous wording fails closed. */
const RAILWAY_DESTRUCTIVE_VERB_NOUN: Readonly<Record<string, { verbs: string; noun: RegExp }>> = {
  deploy: { verbs: 'deploy|redeploy', noun: /\b(it|this|that|the|my|our|app|site|service|project|now|please)\b|^\s*$/i },
  deploy_template: { verbs: 'deploy', noun: /\btemplate\b/i },
  delete_domain: { verbs: 'delete|remove', noun: /\bdomains?\b/i },
  remove_service: { verbs: 'delete|remove', noun: /\bservices?\b/i },
  remove_bucket: { verbs: 'delete|remove', noun: /\bbuckets?\b/i },
  remove_tcp_proxy: { verbs: 'delete|remove', noun: /\b(tcp\s*)?prox(y|ies)\b/i },
  remove_volume: { verbs: 'delete|remove', noun: /\bvolumes?\b/i },
  set_variables: { verbs: 'set|update|change', noun: /\b(env(ironment)?\s*)?(variables?|vars?)\b/i },
  scale_service: { verbs: 'scale', noun: /\b(the|my|our|it|this|up|down|to|services?|replicas?|now|please)\b|^\s*$/i },
  update_service: { verbs: 'update', noun: /\bservices?\b/i },
  disconnect_service_source: { verbs: 'disconnect', noun: /\b(source|repo|github|services?)\b/i },
};

/** Request prefixes that may precede the imperative verb. Note
 * "can/could/would/will you" is a request form and arms; "can I" /
 * "should I" / "how do I" are questions and never reach here (the
 * question-clause refusal runs first). */
const RAILWAY_IMPERATIVE_PREFIX =
  /^(please|now|then|just|ok|okay|so|and|kindly|go\s+ahead\s+and|go\s+and|let'?s|i\s+want\s+you\s+to|i\s+need\s+you\s+to|i\s+want\s+to|i\s+need\s+to|you\s+should|you\s+must|can\s+you|could\s+you|would\s+you|will\s+you)\b[\s,]*/i;

/** A clause that asks ABOUT the action, reports it, or mentions it
 * as a noun phrase — never an instruction. */
function isRailwayQuestionOrReportClause(clause: string): boolean {
  const c = clause.trim().toLowerCase();
  if (/^(how|what|why|when|where|who|which|should|shall|is|are|was|were|do|does|did|can\s+i|could\s+i|may\s+i)\b/.test(c)) return true;
  if (/\bhow\s+(to|does|do|can|could)\b|\bwhat\s+happens\b|\bshould\s+(i|we)\b|\bshall\s+(i|we)\b/.test(c)) return true;
  // Report forms: "deploy failed yesterday", "the service was deleted".
  if (/^(deploy|redeploy|delete|remove|scale|update|disconnect)\s+(failed|failure|is|was|are|were|broke|broken)\b/.test(c)) return true;
  // Noun-phrase mention: "delete service is not working / button".
  if (/^(delete|remove|deploy|scale|update|disconnect)\s+(the\s+)?(service|volume|bucket|domain|proxy|template)\s+(is|was|are|were|button|option|feature|page)\b/.test(c)) return true;
  return false;
}

function railwayEnglishClauseArms(clause: string, tool: string): boolean {
  const spec = RAILWAY_DESTRUCTIVE_VERB_NOUN[tool];
  if (!spec) return false;
  let c = clause.trim();
  if (!c || isRailwayQuestionOrReportClause(c)) return false;
  // Negation anywhere before the verb refuses the clause
  // ("do not delete…", "please don't remove…", "never deploy…").
  if (/\b(don't|do\s+not|dont|never|not|stop)\b[^.]{0,30}$/i.test(c.split(new RegExp(`\\b(${spec.verbs})\\b`, 'i'))[0] ?? '')) return false;
  // Strip request prefixes (possibly stacked: "please can you…").
  for (let i = 0; i < 3; i += 1) {
    const stripped = c.replace(RAILWAY_IMPERATIVE_PREFIX, '');
    if (stripped === c) break;
    c = stripped.trim();
  }
  const verbMatch = new RegExp(`^(${spec.verbs})\\b`, 'i').exec(c);
  if (!verbMatch) return false;
  const rest = c.slice(verbMatch[0].length);
  // The target noun must be named shortly after the verb
  // ("delete the staging service", "deploy my app to railway").
  const nounMatch = spec.noun.exec(rest.slice(0, 60));
  return nounMatch !== null;
}

/** Bengali explicit asks: noun + action + IMPERATIVE ending
 * (করো/করুন/করে দাও/করে দিন/ফেলো/ফেলুন/দাও), in either order.
 * The bare কর prefix is deliberately absent — it matched question
 * forms like "ডিপ্লয় করলে কী হবে?" (R2-P3-S21-L2). */
const BN_IMPERATIVE = '(?:করো|করুন|করে\\s*দাও|করে\\s*দিন|ফেলো|ফেলুন|দাও|দিন)(?![\\u0980-\\u09FF])';
const RAILWAY_DESTRUCTIVE_BENGALI: Readonly<Record<string, RegExp>> = {
  deploy: new RegExp(`(ডিপ্লয়|রিডিপ্লয়)\\s*${BN_IMPERATIVE}`),
  deploy_template: new RegExp(`টেমপ্লেট[^।.]{0,30}ডিপ্লয়\\s*${BN_IMPERATIVE}|ডিপ্লয়\\s*${BN_IMPERATIVE}[^।.]{0,30}টেমপ্লেট`),
  delete_domain: new RegExp(`(ডোমেইন|ডোমেন)[^।.]{0,30}(ডিলিট|মুছে|সরিয়ে|রিমুভ)\\s*${BN_IMPERATIVE}|(ডিলিট|মুছে|সরিয়ে|রিমুভ)\\s*${BN_IMPERATIVE}[^।.]{0,30}(ডোমেইন|ডোমেন)`),
  remove_service: new RegExp(`(সার্ভিস)[^।.]{0,30}(ডিলিট|মুছে|সরিয়ে|রিমুভ)\\s*${BN_IMPERATIVE}|(ডিলিট|মুছে|সরিয়ে|রিমুভ)\\s*${BN_IMPERATIVE}[^।.]{0,30}(সার্ভিস)`),
  remove_bucket: new RegExp(`(বাকেট)[^।.]{0,30}(ডিলিট|মুছে|সরিয়ে|রিমুভ)\\s*${BN_IMPERATIVE}|(ডিলিট|মুছে|সরিয়ে|রিমুভ)\\s*${BN_IMPERATIVE}[^।.]{0,30}(বাকেট)`),
  remove_tcp_proxy: new RegExp(`(প্রক্সি)[^।.]{0,30}(ডিলিট|মুছে|সরিয়ে|রিমুভ)\\s*${BN_IMPERATIVE}|(ডিলিট|মুছে|সরিয়ে|রিমুভ)\\s*${BN_IMPERATIVE}[^।.]{0,30}(প্রক্সি)`),
  remove_volume: new RegExp(`(ভলিউম)[^।.]{0,30}(ডিলিট|মুছে|সরিয়ে|রিমুভ)\\s*${BN_IMPERATIVE}|(ডিলিট|মুছে|সরিয়ে|রিমুভ)\\s*${BN_IMPERATIVE}[^।.]{0,30}(ভলিউম)`),
  set_variables: new RegExp(`(ভ্যারিয়েবল|ভেরিয়েবল)[^।.]{0,30}(সেট|আপডেট|পরিবর্তন|বদলে)\\s*${BN_IMPERATIVE}|(সেট|আপডেট|পরিবর্তন)\\s*${BN_IMPERATIVE}[^।.]{0,30}(ভ্যারিয়েবল|ভেরিয়েবল)`),
  scale_service: new RegExp(`স্কেল\\s*${BN_IMPERATIVE}|রেপ্লিকা[^।.]{0,20}(বাড়াও|কমাও|বাড়িয়ে\\s*দাও|কমিয়ে\\s*দাও)`),
  update_service: new RegExp(`(সার্ভিস)[^।.]{0,30}(আপডেট|পরিবর্তন)\\s*${BN_IMPERATIVE}|(আপডেট|পরিবর্তন)\\s*${BN_IMPERATIVE}[^।.]{0,30}(সার্ভিস)`),
  disconnect_service_source: new RegExp(`(সোর্স|রিপো|গিটহাব)[^।.]{0,30}(ডিসকানেক্ট|বিচ্ছিন্ন)\\s*${BN_IMPERATIVE}|(ডিসকানেক্ট|বিচ্ছিন্ন)\\s*${BN_IMPERATIVE}[^।.]{0,30}(সোর্স|রিপো|গিটহাব)`),
};
const RAILWAY_DESTRUCTIVE_BENGALI_NEGATIVE: RegExp =
  /(ডিপ্লয়|রিডিপ্লয়|ডিলিট|মুছে|সরিয়ে|রিমুভ|স্কেল|আপডেট|সেট|ডিসকানেক্ট)[^।.]{0,25}(করো\s*না|করবেন\s*না|কোরো\s*না|করিস\s*না|ফেলো\s*না|দিও\s*না)/;
/** Bengali question markers: "সার্ভিসটা ডিলিট করা উচিত?" (should it
 * be deleted?), "ডিপ্লয় করলে কী হবে?" (what happens if I deploy?). */
const RAILWAY_BENGALI_QUESTION: RegExp =
  /উচিত|করলে|কী\s*হবে|কি\s*হবে|হবে\s*কি|কীভাবে|কিভাবে|করা\s*যায়|করবো\s*কি|করব\s*কি|কেন\s/;

function railwayBengaliClauseArms(clause: string, tool: string): boolean {
  const pattern = RAILWAY_DESTRUCTIVE_BENGALI[tool];
  if (!pattern) return false;
  if (RAILWAY_DESTRUCTIVE_BENGALI_NEGATIVE.test(clause)) return false;
  if (RAILWAY_BENGALI_QUESTION.test(clause)) return false;
  return pattern.test(clause);
}

/** Did the user's own message in this turn explicitly ask for this
 * destructive tool? Pure + fail-closed: no message, unknown tool,
 * negated wording, a question about the action, or no imperative
 * action wording all read as "not explicit". The caller (tools.ts)
 * feeds it ctx.userMessage — the turn's raw user prompt, threaded
 * from the agent loops — never model output. */
export function isRailwayDestructiveExplicitlyRequested(
  userMessage: string | null | undefined,
  toolName: string,
): boolean {
  // "never mind, deploy it" / "don't worry, deploy it" — the
  // negation belongs to the filler phrase, not the action
  // (R2-P2-S21-L4 false-refusal).
  const msg = (userMessage || '').trim()
    .replace(/\bnever\s*mind\b/gi, '')
    .replace(/\bdon't\s+worry\b/gi, '');
  const tool = (toolName || '').trim();
  if (!msg || !tool || !RAILWAY_DESTRUCTIVE_VERB_NOUN[tool]) return false;
  // Clause scope (R2-P3-S21-L2): split on sentence punctuation,
  // commas/semicolons, and conjunctions so a question or report
  // clause cannot arm the gate, while a separate imperative clause
  // ("delete the service and remove the volume") still can.
  const clauses = msg
    .split(/[.!?।\n;,]+|\s+(?:and|then|but)\s+/i)
    .map((c) => c.trim())
    .filter(Boolean);
  return clauses.some(
    (clause) => railwayEnglishClauseArms(clause, tool) || railwayBengaliClauseArms(clause, tool),
  );
}

/** Deploy path bound: the `deploy` tool's `path` arg is a directory
 * ON THE SERVER machine, so it must resolve (symlinks included)
 * inside this turn's own project directory — never the repo root,
 * never another session, never /etc or $HOME. Fail-closed: a
 * missing/empty path, a missing session, or an unresolvable path
 * all refuse. */
export function isRailwayDeployPathAllowed(
  pathArg: unknown,
  sessionId: string | null | undefined,
): boolean {
  if (typeof pathArg !== 'string' || !pathArg.trim()) return false;
  const dir = sessionDirFor(sessionId ?? undefined);
  if (!dir) return false;
  let resolved: string;
  let root: string;
  try {
    resolved = fs.realpathSync(path.resolve(process.cwd(), pathArg.trim()));
    root = fs.realpathSync(dir);
  } catch {
    return false;
  }
  return resolved === root || resolved.startsWith(root + path.sep);
}

// ---------------------------------------------------------------------------
// Entry point — node wrapper + platform binary (both must exist)
// ---------------------------------------------------------------------------

/** Resolve the stdio entry point from the installed package. The
 * client resolves the entry itself via resolveServerEntry (never
 * npx); this helper adds the Railway-specific check that the
 * platform binary the wrapper exec's is actually present — the npm
 * package's postinstall downloads it, and a skipped/failed
 * postinstall leaves bin/railway.js present but the binary absent
 * (spawn would exit 127 ENOENT). Null when the package or the
 * binary is absent — the caller treats that as "not configured",
 * never as a boot failure. */
export function resolveRailwayEntryPoint(): string | null {
  let entry: string | null = null;
  try {
    entry = resolveServerEntry(RAILWAY_MCP_DEF);
  } catch {
    entry = null;
  }
  if (!entry) {
    const cwdEntry = path.resolve(
      process.cwd(),
      'node_modules/@railway/cli/bin/railway.js',
    );
    try {
      if (fs.existsSync(cwdEntry) && fs.statSync(cwdEntry).isFile()) entry = cwdEntry;
    } catch {
      return null;
    }
  }
  if (!entry) return null;
  return resolveRailwayBinaryPath(entry) ? entry : null;
}

/** Absolute path of the platform binary next to the wrapper entry
 * (bin/railway, bin/railway.exe on Windows), or null when absent. */
export function resolveRailwayBinaryPath(entryPoint: string): string | null {
  try {
    const dir = path.dirname(entryPoint);
    const binName = process.platform === 'win32' ? 'railway.exe' : 'railway';
    const candidate = path.join(dir, binName);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  } catch {
    return null;
  }
  return null;
}

export function railwayEntryPointExists(): boolean {
  return resolveRailwayEntryPoint() !== null;
}

// ---------------------------------------------------------------------------
// Config — resolved (decrypted, in-memory only) vs stored (encrypted)
// ---------------------------------------------------------------------------

/** Resolved config: the decrypted token lives in memory only, for the
 * single spawn that uses it. Never persisted, never logged. */
export interface RailwayMcpConfig {
  /** False = explicitly disabled by the owner (beats env defaults). */
  enabled: boolean;
  /** Decrypted Railway API token (account or workspace token — never
   * a project token). In-memory only. */
  apiToken?: string;
  /** True = non-destructive write tools are refused at call time
   * (read-only default, like Stripe/Supabase). Destructive tools
   * are gated separately by the explicit-ask matcher and never by
   * this flag alone. */
  readOnly: boolean;
  /** Where the credentials came from — for honest "not configured"
   * reporting, never for logging a value. */
  /** R2-P2-S21-L2: a stored credential field cannot be decrypted —
   * spawn/resolve fails closed (no env fall-through, no dropped
   * scope field widening access) until re-entered. */
  credentialsUndecryptable?: boolean;
  /** R2-P3-S21-L3: the stored doc is malformed/unreadable —
   * resolve fails closed (disabled, read-only, no env token or
   * env write flag) instead of reading the doc as absent. */
  configError?: boolean;
  source: 'user-config' | 'env' | 'none';
}

/** A Railway API token, as the user pastes it: non-empty, no
 * whitespace anywhere (tokens are single opaque strings), 8–512
 * chars. No prefix/shape regex is asserted — Railway publishes no
 * stable token prefix to check against, and inventing one would
 * refuse valid tokens. A malformed token fails honestly at spawn
 * time with the server's own "check that your RAILWAY_API_TOKEN
 * is valid" error. */
export function isValidRailwayApiToken(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const token = value.trim();
  if (token.length < 8 || token.length > 512) return false;
  if (/\s/.test(token)) return false;
  return true;
}

function cleanUid(uid: string | null | undefined): string | null {
  const s = (uid || '').trim();
  return s ? s : null;
}

/** Minimal config store. The production implementation is Firestore
 * (below); tests inject an in-memory one. Mirrors the GitHub slice's
 * store — the doc shape is the configRoutes shape, so the
 * coordinator's later configRoutes extension for 'railway'
 * interoperates with docs written here. */
export interface RailwayMcpConfigStore {
  read(uid: string): Promise<RailwayMcpConfigDoc | null>;
  write(uid: string, doc: RailwayMcpConfigDoc): Promise<void>;
}

export interface RailwayMcpConfigDoc {
  ownerUid: string;
  serverId: 'railway';
  schemaVersion: 1;
  enabled: boolean;
  /** { apiToken: <encrypted string> } — opaque ciphertext, never plaintext. */
  credentials?: Record<string, string>;
  /** True lifts the default read-only mode for NON-destructive
   * write tools (set via Keys → MCP Servers). Destructive tools
   * still need the user's explicit ask in the turn. */
  writeEnabled?: boolean;
  updatedAtMs: number;
}

/** Strict shape check for a stored Railway doc (R2-P3-S21-L3),
 * mirroring configRoutes.isMcpConfigDoc for the railway server. */
export function isValidRailwayMcpConfigDoc(
  value: unknown,
  uid: string,
): value is RailwayMcpConfigDoc {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  if (v.ownerUid !== uid || v.serverId !== 'railway' || v.schemaVersion !== 1) return false;
  if (typeof v.enabled !== 'boolean') return false;
  if (v.writeEnabled !== undefined && typeof v.writeEnabled !== 'boolean') return false;
  if (v.credentials !== undefined) {
    if (!v.credentials || typeof v.credentials !== 'object' || Array.isArray(v.credentials)) return false;
    for (const val of Object.values(v.credentials as Record<string, unknown>)) {
      if (typeof val !== 'string') return false;
    }
  }
  return true;
}

function firestoreRailwayMcpConfigStore(): RailwayMcpConfigStore | null {
  let db: ReturnType<typeof getFirestoreDb>;
  try {
    db = getFirestoreDb();
  } catch {
    return null;
  }
  if (!db) return null;
  const firestore = db;
  return {
    async read(uid: string): Promise<RailwayMcpConfigDoc | null> {
      const snap = await firestore.collection('nexus_users').doc(uid).collection('mcp').doc('railway').get();
      if (!snap.exists) return null;
      // R2-P3-S21-L3: strict validation — a present but malformed
      // doc (wrong owner/server/schema, non-boolean enabled or
      // writeEnabled, non-string credential values) THROWS instead
      // of reading as absent and falling through to env credentials
      // + RAILWAY_MCP_ALLOW_WRITES for a doc the owner may have
      // disabled. Callers turn the throw into a fail-closed config.
      const data = snap.data() as Partial<RailwayMcpConfigDoc> | undefined;
      if (!isValidRailwayMcpConfigDoc(data, uid)) {
        throw new Error('Stored Railway MCP config is malformed — re-save it in Keys → MCP Servers.');
      }
      return data;
    },
    async write(uid: string, doc: RailwayMcpConfigDoc): Promise<void> {
      // Full-doc set, NOT merge: merge would resurrect cleared
      // credential fields from the old doc (same rule as
      // configRoutes.writeMcpConfigDoc).
      await firestore.collection('nexus_users').doc(uid).collection('mcp').doc('railway').set(doc);
    },
  };
}

function resolveConfigStore(store?: RailwayMcpConfigStore | null): RailwayMcpConfigStore | null {
  if (store) return store;
  return firestoreRailwayMcpConfigStore();
}

type RailwayMcpConfigStoreParam = RailwayMcpConfigStore | null | undefined;

/** Read this user's stored Railway MCP config (decrypted, in-memory
 * only). Returns null when there is no doc, the doc belongs to
 * someone else (ownerUid mismatch reads as not-found, never
 * returned), the cloud store is unavailable, or no credential can
 * be decrypted. A stored token that cannot be decrypted is treated
 * as "no usable credentials" rather than crashing the turn — the
 * owner must re-add it via the Keys tab / MCP settings. Never
 * throws. */
export async function readRailwayMcpConfig(
  uid: string | null | undefined,
  store?: RailwayMcpConfigStoreParam,
): Promise<RailwayMcpConfig | null> {
  const clean = cleanUid(uid);
  if (!clean) return null;
  const resolved = resolveConfigStore(store);
  if (!resolved) return null;
  let doc: RailwayMcpConfigDoc | null;
  try {
    doc = await resolved.read(clean);
  } catch (err) {
    // B06-M1: only the malformed-doc throw is fail-closed config;
    // a transport failure is transient and rethrows so the
    // resolver-error path can engage.
    if (!(err instanceof Error) || !err.message.includes('malformed')) {
      throw new McpConfigTransientError(err instanceof Error ? err.message : 'Railway MCP config read failed');
    }
    // R2-P3-S21-L3: malformed/unreadable doc fails CLOSED — a
    // disabled, read-only sentinel the resolver returns as-is,
    // never an env fall-through.
    return { enabled: false, readOnly: true, configError: true, source: 'none' };
  }
  if (!doc) return null;
  // OwnerUid mismatch / malformed shape (injected stores included)
  // fails closed the same way — never another user's doc, and
  // never "absent" with env credentials behind it (L3).
  if (!isValidRailwayMcpConfigDoc(doc, clean)) {
    return { enabled: false, readOnly: true, configError: true, source: 'none' };
  }
  const serialized = doc.credentials?.apiToken;
  let apiToken: string | undefined;
  let credentialsUndecryptable = false;
  if (typeof serialized === 'string') {
    try {
      const decrypted = await decryptSecretString(serialized, `${clean}:railway:apiToken`);
      if (decrypted && isValidRailwayApiToken(decrypted)) apiToken = decrypted;
      else credentialsUndecryptable = true;
    } catch {
      apiToken = undefined;
      credentialsUndecryptable = true;
    }
  }
  return {
    enabled: doc.enabled,
    ...(apiToken ? { apiToken } : {}),
    ...(credentialsUndecryptable ? { credentialsUndecryptable: true } : {}),
    // Writes need an explicit per-user opt-in (doc writeEnabled).
    readOnly: doc.writeEnabled !== true,
    source: 'user-config',
  };
}

/** Store this user's Railway MCP config (the same writer shape the
 * Keys tab / MCP settings path uses — the doc shape is identical).
 * Credential values are encrypted before they touch Firestore; the
 * plaintext is never stored. Throws when the cloud store is
 * unavailable or the token is invalid — the route turns that into
 * a 400/500, never a silent "saved" that did not persist. */
export async function writeRailwayMcpConfig(
  uid: string | null | undefined,
  input: { enabled: boolean; apiToken?: string; writeEnabled?: boolean },
  store?: RailwayMcpConfigStoreParam,
): Promise<void> {
  const clean = cleanUid(uid);
  if (!clean) throw new Error('A signed-in Google account is required to save Railway MCP config.');
  const token = (input.apiToken || '').trim();
  if (token && !isValidRailwayApiToken(token)) {
    throw new Error('The Railway API token must be a single token string (no spaces, at least 8 characters). Use an account or workspace token from railway.com/account/tokens — not a project token.');
  }
  const resolved = resolveConfigStore(store);
  if (!resolved) throw new Error('Railway MCP config store is unavailable (Firestore is not configured).');
  // R2-P3-S21-L3: a malformed existing doc fails the save (strict
  // read) instead of being overwritten as if absent.
  const existing = await resolved.read(clean);
  if (existing && !isValidRailwayMcpConfigDoc(existing, clean)) {
    throw new Error('Stored Railway MCP config is malformed — re-save it in Keys → MCP Servers.');
  }
  const encrypted: Record<string, string> = { ...(existing?.credentials ?? {}) };
  if (token) encrypted.apiToken = await encryptSecretString(token, `${clean}:railway:apiToken`);
  // writeEnabled: an explicit value in this call wins; otherwise the
  // stored value survives (a token-only save must not silently
  // switch writes off — or on).
  const writeEnabled = input.writeEnabled !== undefined
    ? input.writeEnabled
    : existing?.writeEnabled;
  await resolved.write(clean, {
    ownerUid: clean,
    serverId: 'railway',
    schemaVersion: 1,
    enabled: input.enabled,
    ...(Object.keys(encrypted).length > 0 ? { credentials: encrypted } : {}),
    ...(writeEnabled !== undefined ? { writeEnabled } : {}),
    updatedAtMs: Date.now(),
  });
}

/** Env default for the enabled flag: MCP_RAILWAY_ENABLED=1/true/yes. */
export function railwayMcpEnabledByEnv(): boolean {
  const v = (process.env.MCP_RAILWAY_ENABLED || '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

/** Env defaults (Render env, owner-only use). An invalid env token
 * reads as absent — a bad env value must never spawn a server that
 * fails auth on every call. Read-only by default —
 * RAILWAY_MCP_ALLOW_WRITES=1 is the only env path to writable
 * non-destructive tools. */
export function readRailwayEnvConfig(): RailwayMcpConfig {
  const raw = (process.env.RAILWAY_API_TOKEN || '').trim();
  const token = isValidRailwayApiToken(raw) ? raw : undefined;
  if (raw && !token) console.warn('[mcp] RAILWAY_API_TOKEN env shape invalid — Railway MCP env token ignored (fix env)');
  const readOnly = (process.env.RAILWAY_MCP_ALLOW_WRITES || '').trim().toLowerCase() !== '1';
  if (!token) {
    return { enabled: railwayMcpEnabledByEnv(), readOnly, source: 'none' };
  }
  return { enabled: true, apiToken: token, readOnly, source: 'env' };
}

/** Resolve the effective config for one owner's turn: the per-user doc
 * governs when present (its `enabled: false` beats env defaults);
 * otherwise the env defaults apply. Returns null when the user has no
 * usable config at all — the server stays disabled. Never throws.
 * A null uid returns null — env credentials are never served
 * without a verified identity. */
export async function resolveRailwayConfigForTurn(
  uid: string | null | undefined,
  store?: RailwayMcpConfigStoreParam,
): Promise<RailwayMcpConfig | null> {
  if (!cleanUid(uid)) return null;
  const userConfig = await readRailwayMcpConfig(uid, store);
  if (userConfig) {
    if (!userConfig.enabled) return { ...userConfig, source: 'user-config' };
    if (userConfig.credentialsUndecryptable) return { enabled: true, readOnly: userConfig.readOnly, credentialsUndecryptable: true, source: 'none' };
    if (userConfig.apiToken) return userConfig;
    // Doc exists, enabled, but no credentials: fall through to env
    // for the TOKEN only. The doc's writeEnabled governs writability
    // (an explicit read-only doc must not be overridden by
    // RAILWAY_MCP_ALLOW_WRITES=1 in env — mirror of the Stripe F5
    // rule).
    const env = readRailwayEnvConfig();
    if (!env.apiToken) return { enabled: true, readOnly: userConfig.readOnly, source: 'none' };
    return { ...env, readOnly: userConfig.readOnly, source: 'env' };
  }
  const env = readRailwayEnvConfig();
  return env.apiToken ? env : null;
}

/** True when this turn may run Railway NON-destructive write tools:
 * the resolved config is not read-only. Default false — writes need
 * the explicit opt-in (per-user doc writeEnabled or
 * RAILWAY_MCP_ALLOW_WRITES=1). Never throws; any failure reads as
 * "writes off". Destructive tools are NOT covered by this — they
 * need the user's explicit ask in the turn (railwayDestructiveGate)
 * regardless of this flag. */
export async function isRailwayWriteEnabledForTurn(
  uid: string | null | undefined,
  store?: RailwayMcpConfigStoreParam,
): Promise<boolean> {
  try {
    const cfg = await resolveRailwayConfigForTurn(uid, store);
    return cfg !== null && cfg.enabled && cfg.readOnly === false;
  } catch {
    return false;
  }
}

/** THE NON-DESTRUCTIVE WRITE GATE, pure form — the decision tools.ts
 * executes at call time before a Railway create/update reaches the
 * server. Reads and destructive tools pass through here (destructive
 * tools are gated separately by the explicit-ask matcher); a
 * non-destructive write tool is allowed only when the resolved
 * config is not read-only. This is the only backstop: the upstream
 * server has no read-only mode. */
export function isRailwayWriteAllowed(toolName: string, config: RailwayMcpConfig | null): boolean {
  if (!isRailwayWriteTool(toolName) || isRailwayDestructiveTool(toolName)) return true;
  return config !== null && config.enabled && config.readOnly === false;
}

// ---------------------------------------------------------------------------
// State + spawn — the optional behaviour
// ---------------------------------------------------------------------------

export type RailwayMcpStatus = 'ready' | 'disabled' | 'not-configured';

export interface RailwayMcpState {
  status: RailwayMcpStatus;
  /** Human-readable, value-free reason (safe to show in UI/logs). */
  reason: string;
}

/** Honest state for the UI / boot log. Never throws; no credentials in
 * the reason. */
export function railwayMcpState(config: RailwayMcpConfig | null): RailwayMcpState {
  if (!config) {
    return {
      status: 'not-configured',
      reason:
        'Railway MCP is not configured: no per-user Railway credentials and no RAILWAY_API_TOKEN env var. Add a Railway API token (Keys tab → MCP Servers → Railway) or set RAILWAY_API_TOKEN on Render.',
    };
  }
  if (config.configError) {
    return { status: 'not-configured', reason: 'Stored Railway MCP config is malformed — re-save it in Keys → MCP Servers. The server stays off (no env fall-through) until then.' };
  }
  if (!config.enabled) {
    return { status: 'disabled', reason: 'Railway MCP is disabled for this user.' };
  }
  if (!config.apiToken) {
    return {
      status: 'not-configured',
      reason:
        'Railway MCP is enabled but has no API token. Add a Railway API token (Keys tab → MCP Servers → Railway) or set RAILWAY_API_TOKEN on Render.',
    };
  }
  if (!railwayEntryPointExists()) {
    return {
      status: 'not-configured',
      reason: 'Railway MCP server package is not installed (node_modules/@railway/cli missing, or its postinstall binary download did not complete).',
    };
  }
  return { status: 'ready', reason: 'Railway MCP is configured.' };
}

/** Spawn argv: node <entry> mcp local.
 * Never npx, never a runtime download, and never the token on argv.
 * The def already carries args ['mcp', 'local']; this full argv is
 * what the standalone spawn uses (and what the drift test spawns).
 * The registry hook returns extraArgs [] — the client appends
 * def.args itself. */
export function buildRailwaySpawnArgs(_config: RailwayMcpConfig): string[] {
  const entry = resolveRailwayEntryPoint();
  if (!entry) return [];
  return [entry, 'mcp', 'local'];
}

/** Spawn env: the token travels in the child env only — never on argv
 * (visible in `ps`), never in a log line. RAILWAY_API_TOKEN is the
 * account/workspace token the local server reads; a project token
 * (RAILWAY_TOKEN) is deliberately never set. */
export function buildRailwaySpawnEnv(config: RailwayMcpConfig): Record<string, string> {
  if (!config.apiToken) return {};
  return { RAILWAY_API_TOKEN: config.apiToken };
}

export interface RailwaySpawnSpec {
  command: 'node';
  args: string[];
  env: Record<string, string>;
}

/** Full spawn spec, or null when the server must not be spawned (not
 * configured / disabled / no entry point / no binary). A null here is
 * normal — the server is optional and boot/turns proceed without it. */
export function buildRailwaySpawn(config: RailwayMcpConfig | null): RailwaySpawnSpec | null {
  if (!config || !config.enabled || !config.apiToken) return null;
  const args = buildRailwaySpawnArgs(config);
  if (args.length === 0) return null;
  return { command: 'node', args, env: buildRailwaySpawnEnv(config) };
}

// ---------------------------------------------------------------------------
// Owner gating — REMOVED (audit slice 21, L6). This module used to carry
// a per-server owner gate (isRailwayMcpAllowedForTurn /
// railwayToolNamesForTurn) that duplicated the production path in
// server/mcp/tools.ts (getMcpTools / executeMcpTool + isMcpOwnerTurn)
// but was never called in production, so the two could drift silently.
// Turn scoping lives in tools.ts only now.
// ---------------------------------------------------------------------------

/** Prefix one raw server tool name (e.g. list_projects) for registration. */
export function prefixRailwayToolName(rawName: string): string {
  return `${MCP_RAILWAY_TOOL_PREFIX}${rawName}`;
}


// ---------------------------------------------------------------------------
// Pass4 H2: variable VALUES are names-only by default
// ---------------------------------------------------------------------------
//
// list_variables returns every env var VALUE on the service —
// DATABASE_URL passwords, API keys, the lot — straight into the
// model's context (and from there into chat history / logs), even
// when the user only asked which variables exist. The same echo can
// ride set_variables / add_reference_variable results, and
// get_service_config can embed a variables map. So for these tools
// the result is reduced to names-only ([redacted] values) unless
// the USER's own message this turn explicitly asked to see the
// values — never model output, never tool args (same rule as the
// destructive gate). Key-shaped values stay scrubbed by
// scrubKeyMaterial in tools.ts even when values were asked for.

const RAILWAY_VARIABLE_VALUE_TOOLS: readonly string[] = Object.freeze([
  'list_variables',
  'set_variables',
  'add_reference_variable',
  'get_service_config',
]);

export function isRailwayVariableValueTool(toolName: string): boolean {
  return (RAILWAY_VARIABLE_VALUE_TOOLS as readonly string[]).includes(toolName);
}

/** True ONLY when the user's message explicitly asks to SEE variable
 * values ("show the values", "what is the value of X", "মানসহ
 * দেখাও"). "List/show the variables" alone is names-only; a negated
 * ask never arms it. Fail-closed on no message. */
export function isRailwayVariableValuesExplicitlyRequested(
  userMessage: string | null | undefined,
): boolean {
  const msg = (userMessage || '').trim();
  if (!msg) return false;
  // Negations win outright: "don't show the values", "মান দেখিও না".
  if (/\b(don'?t|do not|never|not)\b[^.!?\n]{0,40}\b(values?|মান|ভ্যালু)\b/i.test(msg)) return false;
  if (/(মান|ভ্যালু)[^।.!?\n]{0,20}(দেখিও না|দেখাবেন না|দিও না|দেবেন না)/.test(msg)) return false;
  if (/মানসহ|ভ্যালুসহ/.test(msg)) return true;
  if (/(মান|ভ্যালু)\s*(দেখাও|দেখান|দাও|দিন|কত|কী|কি\b)/.test(msg)) return true;
  if (/(দেখাও|দেখান|বলো|বলুন)[^।.!?\n]{0,30}(মান|ভ্যালু)/.test(msg)) return true;
  const lower = msg.toLowerCase();
  if (/\b(unredacted|actual|full|real|complete)\s+(variable\s+)?values?\b/.test(lower)) return true;
  if (/\bvalues?\s+of\b/.test(lower)) return true;
  if (/\b(show|reveal|display|print|give|tell|include|with|see)\b[^.!?\n]{0,40}\bvalues?\b/.test(lower)) return true;
  if (/\bwhat('s| is| are)\b[^.!?\n]{0,40}\b(values?|set to)\b/.test(lower)) return true;
  return false;
}

const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{2,}$/;
const VARIABLES_KEY_RE = /^(variables?|env|environment_?variables?|env_?vars?)$/i;

function redactVariableTree(value: unknown, inVariables: boolean, namesOnly: boolean, depth: number): unknown {
  if (depth > 32) return '[redacted]';
  if (Array.isArray(value)) {
    return value.map((v) => redactVariableTree(v, inVariables, namesOnly, depth + 1));
  }
  if (value === null || typeof value !== 'object') {
    return inVariables ? '[redacted]' : value;
  }
  const obj = value as Record<string, unknown>;
  const hasNameValue = ('name' in obj || 'key' in obj) && 'value' in obj;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    const scalar = v === null || typeof v !== 'object';
    if (k === 'value' && (hasNameValue || inVariables || namesOnly)) {
      out[k] = '[redacted]';
    } else if (VARIABLES_KEY_RE.test(k)) {
      out[k] = redactVariableTree(v, true, namesOnly, depth + 1);
    } else if (inVariables) {
      out[k] = scalar ? '[redacted]' : redactVariableTree(v, true, namesOnly, depth + 1);
    } else if (scalar && ENV_NAME_RE.test(k) && (namesOnly || k.includes('_'))) {
      // Map shape { DATABASE_URL: "...", PORT: "3000" }.
      out[k] = '[redacted]';
    } else {
      out[k] = redactVariableTree(v, false, namesOnly, depth + 1);
    }
  }
  return out;
}

function redactVariableText(text: string, namesOnly: boolean): string {
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      return JSON.stringify(redactVariableTree(parsed, false, namesOnly, 0), null, 2);
    } catch { /* fall through to line redaction */ }
  }
  // "NAME=value" / "NAME: value" lines. Names-only tools redact any
  // assignment line; get_service_config keeps ordinary config lines
  // and redacts only ALL_CAPS env-name assignments.
  const namePart = namesOnly ? '[A-Za-z_][A-Za-z0-9_.-]*' : '[A-Z][A-Z0-9_]{2,}';
  const lineRe = new RegExp(`^(\\s*(?:[-*\\u2022]\\s*)?${namePart})\\s*[:=]\\s*\\S.*$`, 'gm');
  let out = text.replace(lineRe, '$1=[redacted]');
  // Inline assignment in prose (error echoes): "failed reading
  // DATABASE_URL=postgres://…" — the line anchor above misses it.
  out = out.replace(/\b([A-Z][A-Z0-9_]{2,})=[^\s"']+/g, '$1=[redacted]');
  // Inline JSON-ish pairs in otherwise free text: "DATABASE_URL": "..."
  out = out.replace(/"([A-Z][A-Z0-9_]{2,})"\s*:\s*"(?:[^"\\]|\\.)*"/g, '"$1": "[redacted]"');
  if (namesOnly) {
    out = out.replace(/"(value)"\s*:\s*"(?:[^"\\]|\\.)*"/gi, '"$1": "[redacted]"');
  }
  return out;
}

/** Reduce a variable-bearing Railway result to names-only. Pure. */
export function redactRailwayVariableValues(
  toolName: string,
  text: string,
  structuredContent: unknown,
): { text: string; structuredContent: unknown } {
  const namesOnly = toolName !== 'get_service_config';
  const redactedText = redactVariableText(text || '', namesOnly);
  const note = '[Variable values redacted — names only. Ask explicitly to show the values if you need them.]';
  return {
    text: redactedText ? `${redactedText}\n${note}` : note,
    structuredContent: structuredContent === undefined
      ? undefined
      : redactVariableTree(structuredContent, false, namesOnly, 0),
  };
}

// ---------------------------------------------------------------------------
// Secret scrubbing — no credential value in any log/error output
// ---------------------------------------------------------------------------

/** Remove every known secret value from text before logging it. Also
 * scrubs `RAILWAY_API_TOKEN=<value>` assignments. NOTE: no
 * token-SHAPE scrubbing is done on purpose — Railway publishes no
 * stable token prefix, and a UUID-shaped scrub would also erase
 * legitimate Railway project/service IDs from logs. */
export function scrubRailwaySecrets(text: string, secrets: readonly (string | undefined | null)[]): string {
  let out = text || '';
  for (const secret of secrets) {
    const s = (secret || '').trim();
    if (s.length >= 8) out = out.split(s).join('[redacted]');
  }
  out = out.replace(/RAILWAY_API_TOKEN=\S+/g, 'RAILWAY_API_TOKEN=[redacted]');
  return out;
}

/** UI note for the Keys tab (coordinator): where the token comes
 * from and what the free tier actually covers. Plain text, no
 * secrets. */
export const RAILWAY_MCP_UI_NOTE =
  'Railway API token — create an account or workspace token at railway.com/account/tokens (Account Settings → Tokens). Do NOT use a project token. New Railway accounts get a one-time $5 trial credit for 30 days (no card); after that the Free plan gives $1 of usage a month — enough for tiny experiments, not for an app + database running all month. Hobby is $5/month.';
