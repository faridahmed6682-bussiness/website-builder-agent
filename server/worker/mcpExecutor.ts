// Worker-side MCP RPC executor (RAM two-service split, S07).
//
// The worker service holds NO Firebase / key-pool / GitHub env at rest
// (DESIGN-two-service.md). For each RPC the API side — after its
// owner/pairing/signed-out gates, which stay API-side and are NOT
// re-implemented here — sends the spawn credentials for this one
// (uid, pairing, server) in the request body over TLS. This module:
//
//   - validates serverId against the registry allow-list (defence in
//     depth: the worker trusts only the secret-authenticated API, but
//     a serverId outside KNOWN_SERVER_IDS is still refused, and there
//     is no path from the request body to a spawned command — command
//     and entry always come from the allow-listed def),
//   - validates the runtimeKey shape (uid::pairing::credHash — see
//     buildMcpRuntimeKey in server/mcp/remoteTransport.ts), so two
//     users / pairings / credential sets can never share a child,
//   - validates env keys against the def's declared env-spec names
//     (a request cannot inject arbitrary env like NODE_OPTIONS or
//     LD_PRELOAD into a child) and spawnArgs against a per-server
//     flag allow-list (supabase --project-ref/--read-only, sentry
//     --skills inspect; nothing else, ever — argv is ps-visible, so
//     no credential may ride it either),
//   - hands env+spawnArgs to the existing McpClientManager as the
//     spawn credentials for that one start. Creds live only in the
//     child process env and in a consume-and-clear closure until the
//     spawn attempt settles; they are never persisted and never
//     logged (log lines carry server id + outcome code only).
//
// Wiring: internalRoutes registers POST /internal/mcp/list|call|close
// (secret header + role gate live there) and wireExecutors.ts
// delegates via registerMcpHandler(mcpRpcHandler) +
// registerMcpCloseHandler(handleMcpClose) at worker boot.
// validateMcpBody passes `spawnArgs` through (absent vs [] preserved);
// the supabase/sentry fail-safes in validateSpawnArgs still force
// read-only when it is absent. This module stays internalRoutes-free
// (no cycle); wireExecutors is the only seam.
import {
  McpClientManager,
  type McpCallResult,
  type McpTransportFactory,
} from '../mcp/client.ts';
import { getServerDef, isKnownServerId, listServerDefs } from '../mcp/registry.ts';
import {
  MCP_MAX_ARGS_JSON_CHARS,
  type McpListedTool,
  type McpServerDef,
  type McpSpawnCredentials,
} from '../mcp/types.ts';
import { isKnownMcpTool, isMcpWriteTool } from '../mcp/knownTools.ts';
import { enterHeavyChildMode, exitHeavyChildMode } from '../agent/childRamBudget.ts';
import { isSecretPath } from '../agent/secretDenyList.ts';
import { KEY_MATERIAL_RE } from '../agent/keyScrub.ts';

/** One RPC request body (POST /internal/mcp/list | /internal/mcp/call).
 * `env`/`spawnArgs` are the per-call spawn credentials the API side
 * resolved from the user's own config — spawn-env only, never stored.
 * `tool`/`args` are call-only. */
export interface McpRpcRequest {
  serverId: string;
  runtimeKey: string;
  env?: Record<string, string>;
  spawnArgs?: string[];
  tool?: string;
  args?: Record<string, unknown>;
  writesAllowed?: boolean;
  gateProof?: { repoAllowlistChecked: boolean; keyMaterialScanDone: boolean };
}

export type McpRpcListBody =
  | { ok: true; tools: McpListedTool[] }
  | { ok: false; error: string };

export type McpRpcCallBody =
  | { ok: true; result: McpCallResult }
  | { ok: false; error: string };

/** Handler result S05's internalRoutes can send verbatim. Outer
 * ok=false means the RPC itself was refused BEFORE any MCP work ran
 * (validation) — the API side may safely fall back to local
 * execution. A tool-level failure is { ok:true, result:{ok:false} }:
 * the call may have executed, so the API side must NOT retry it. */
export interface McpRpcResponse<T> {
  status: number;
  body: T;
}

export interface McpExecutorDeps {
  /** Test hook: manager to serve from (default: worker singleton). */
  manager?: McpClientManager;
  /** Test hook: base defs (default: registry allow-list). Hooks and
   * env specs are stripped either way — see workerBaseDef. */
  defs?: McpServerDef[];
  /** Test hook: transport factory for the default manager. */
  transportFactory?: McpTransportFactory;
}

const RUNTIME_KEY_SEGMENT = /^[A-Za-z0-9._-]{1,128}$/;
const CRED_HASH_SEGMENT = /^[0-9a-f]{16,64}$/;
const SUPABASE_PROJECT_REF = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_ENV_VALUE_CHARS = 16_384; // A06-L6 aligned with internalRoutes
const MAX_TOOL_NAME_CHARS = 256;

/** Parse + validate `uid::pairing::credHash`. Both uid and pairing
 * are mandatory: a key without them could share a credential-holding
 * child across users, so it is refused rather than defaulted. The
 * credHash segment makes a credential/config change spawn a fresh
 * child instead of reusing one holding the old token (the old child
 * is then unreachable and idle-evicts). Returns null when malformed;
 * the key itself is never logged (the pairing segment is
 * bearer-equivalent). */
export function parseMcpRuntimeKey(
  runtimeKey: unknown,
): { uid: string; pairingId: string; credHash: string } | null {
  if (typeof runtimeKey !== 'string') return null;
  const parts = runtimeKey.split('::');
  if (parts.length !== 3) return null;
  const [uid, pairingId, credHash] = parts;
  if (!RUNTIME_KEY_SEGMENT.test(uid) || !RUNTIME_KEY_SEGMENT.test(pairingId)) return null;
  if (!CRED_HASH_SEGMENT.test(credHash)) return null;
  return { uid, pairingId, credHash };
}

/** Base def for the worker: the allow-listed def with its credential
 * hook REMOVED. The registry hooks read Firestore / stored OAuth
 * tokens, which the worker must never do (no such env at rest);
 * credentials arrive per-RPC instead. Env specs stay — they are the
 * allow-list of env NAMES a request may set. */
function workerBaseDef(def: McpServerDef): McpServerDef {
  return { ...def, resolveCredentials: undefined };
}

let defaultManager: McpClientManager | null = null;
let defaultBaseDefs: Map<string, McpServerDef> | null = null;
/** B06-H1: verify RAM refcount, declared before executorState so a
 * manager first created DURING a verify job inherits cap 1. */
let verifyRamRefCount = 0;

function executorState(deps?: McpExecutorDeps): {
  manager: McpClientManager;
  baseDefs: Map<string, McpServerDef>;
} {
  if (deps?.manager || deps?.defs || deps?.transportFactory) {
    const baseDefs = new Map(
      (deps.defs ?? listServerDefs()).map((d) => [d.id, workerBaseDef(d)]),
    );
    const manager = deps.manager ?? new McpClientManager({
      defs: [...baseDefs.values()],
      transportFactory: deps.transportFactory,
    });
    // B06-H1: apply any in-flight verify RAM mode at construction.
    if (verifyRamRefCount > 0) manager.setVerifyRamMode(true);
    return { manager, baseDefs };
  }
  if (!defaultManager || !defaultBaseDefs) {
    defaultBaseDefs = new Map(listServerDefs().map((d) => [d.id, workerBaseDef(d)]));
    // Lazy singleton: constructing the manager spawns nothing.
    defaultManager = new McpClientManager({ defs: [...defaultBaseDefs.values()] });
    // B06-H1: cap 1 from birth when created mid-verify (incl. after
    // closeMcpExecutor nulled the previous manager mid-verify), and
    // join the joint budget so later verify admissions evict it.
    defaultManager.attachToChildRamBudget();
    if (verifyRamRefCount > 0) defaultManager.setVerifyRamMode(true);
  }
  return { manager: defaultManager, baseDefs: defaultBaseDefs };
}

/** Validate the request env against the def's env-spec names.
 * Unknown keys (NODE_OPTIONS, LD_PRELOAD, …) and missing required
 * credentials refuse the RPC before any spawn. Values are checked
 * for shape only — never logged, never echoed in the error. */
function validateEnv(
  def: McpServerDef,
  env: unknown,
): { ok: true; env: Record<string, string> } | { ok: false; error: string } {
  if (env === undefined) env = {};
  if (!env || typeof env !== 'object' || Array.isArray(env)) {
    return { ok: false, error: 'env must be an object' };
  }
  const allowed = new Map((def.env ?? []).map((spec) => [spec.name, spec]));
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env as Record<string, unknown>)) {
    if (!allowed.has(name)) {
      return { ok: false, error: `env var ${name} is not allowed for server ${def.id}` };
    }
    if (typeof value !== 'string' || value.length > MAX_ENV_VALUE_CHARS || value.includes('\0')) {
      return { ok: false, error: `env var ${name} has an invalid value` };
    }
    if (value) out[name] = value;
  }
  for (const spec of def.env ?? []) {
    if (spec.required && !out[spec.name]) {
      return { ok: false, error: `MCP server ${def.id} is not configured for this user (missing ${spec.name})` };
    }
  }
  return { ok: true, env: out };
}

/** Validate spawn args against the per-server flag allow-list. Only
 * two servers take hook-supplied flags at all (supabase project-ref /
 * read-only, sentry skills); every other server must send none. For
 * sentry the inspect flag is FORCED: it is the only read-only
 * enforcement for that server, so a request omitting it gets it
 * appended rather than spawning the write-capable default listing. */
function validateSpawnArgs(
  def: McpServerDef,
  spawnArgs: unknown,
): { ok: true; spawnArgs: string[] } | { ok: false; error: string } {
  // Fail-safe: spawnArgs ABSENT (undefined) is not the same as an
  // explicit [] (API resolved writes-on). The API always sends the
  // array; absence means an intermediary dropped the field (S05's
  // validateMcpBody as committed does not pass spawnArgs through —
  // the merge must add it). For supabase, --read-only is the only
  // spawn-time write enforcement, so absence forces it rather than
  // spawning write-capable by accident. Sentry is forced below the
  // same way.
  if (spawnArgs === undefined && def.id === 'supabase') {
    return { ok: true, spawnArgs: ['--read-only'] };
  }
  if (spawnArgs === undefined) spawnArgs = [];
  if (!Array.isArray(spawnArgs) || spawnArgs.some((a) => typeof a !== 'string')) {
    return { ok: false, error: 'spawnArgs must be an array of strings' };
  }
  const args = spawnArgs as string[];
  if (def.id === 'sentry') {
    if (args.length === 0) return { ok: true, spawnArgs: ['--skills', 'inspect'] };
    if (args.length === 2 && args[0] === '--skills' && args[1] === 'inspect') {
      return { ok: true, spawnArgs: [...args] };
    }
    return { ok: false, error: `spawnArgs are not allowed for server ${def.id}` };
  }
  if (def.id === 'supabase') {
    const out: string[] = [];
    let seenProjectRef = false;
    let seenReadOnly = false;
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '--read-only' && !seenReadOnly) {
        seenReadOnly = true;
        out.push('--read-only');
      } else if (
        args[i] === '--project-ref' && !seenProjectRef
        && typeof args[i + 1] === 'string' && SUPABASE_PROJECT_REF.test(args[i + 1])
      ) {
        seenProjectRef = true;
        out.push('--project-ref', args[i + 1]);
        i += 1;
      } else {
        return { ok: false, error: `spawnArgs are not allowed for server ${def.id}` };
      }
    }
    return { ok: true, spawnArgs: out };
  }
  if (args.length > 0) {
    return { ok: false, error: `spawnArgs are not allowed for server ${def.id}` };
  }
  return { ok: true, spawnArgs: [] };
}

interface ValidatedRequest {
  def: McpServerDef;
  /** Composite manager uid: the full runtimeKey, so the manager's
   * internal (uid, server[, pairing]) key isolates by uid + pairing
   * + credential set for EVERY server, not just github. */
  managerUid: string;
  pairingId: string;
  env: Record<string, string>;
  spawnArgs: string[];
}

function validateRequest(
  body: unknown,
  baseDefs: Map<string, McpServerDef>,
): { ok: true; req: ValidatedRequest } | { ok: false; error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'request body must be an object' };
  }
  const raw = body as Record<string, unknown>;
  // Allow-list first: an unknown serverId is refused before anything
  // else is read. The raw id is never echoed (attacker-controlled).
  if (!isKnownServerId(raw.serverId)) {
    return { ok: false, error: 'unknown MCP server' };
  }
  const def = baseDefs.get(raw.serverId) ?? workerBaseDef(getServerDef(raw.serverId) as McpServerDef);
  const key = parseMcpRuntimeKey(raw.runtimeKey);
  if (!key) return { ok: false, error: 'runtimeKey must be uid::pairing::credHash' };
  const env = validateEnv(def, raw.env);
  if (!env.ok) return env;
  const spawnArgs = validateSpawnArgs(def, raw.spawnArgs);
  if (!spawnArgs.ok) return spawnArgs;
  return {
    ok: true,
    req: {
      def,
      managerUid: raw.runtimeKey as string,
      pairingId: key.pairingId,
      env: env.env,
      spawnArgs: spawnArgs.spawnArgs,
    },
  };
}

/** Def clone carrying this request's spawn credentials. The hook is
 * consume-and-clear: the first start attempt takes the creds and the
 * closure drops its reference, so a warm runtime's retained def
 * object never keeps token values alive. A later retry passes a
 * fresh clone (each RPC builds one), so clearing cannot strand a
 * restart without credentials. */
function defWithRequestCredentials(req: ValidatedRequest): { def: McpServerDef; clear: () => void } {
  let pending: McpSpawnCredentials | null = { env: req.env, args: req.spawnArgs };
  return {
    def: {
      ...req.def,
      env: [],
      resolveCredentials: async () => {
        const creds = pending;
        pending = null;
        return creds;
      },
    },
    // C06-M5: clear in a finally after EVERY RPC settles — cap
    // refusal / entry-missing / retry-after / queue-timeout paths
    // never reach the hook, and the runtime retains this def clone.
    clear: () => { pending = null; },
  };
}

function refuse<T extends McpRpcListBody | McpRpcCallBody>(error: string): McpRpcResponse<T> {
  // Value-free: error strings above name servers / env-var NAMES /
  // shapes only, never values, args, or the runtimeKey.
  return { status: 400, body: { ok: false, error } as T };
}

/** Pass4 C1 MCP/verify mutual exclusion. When the verify /proc
 * environ mask covers pids alive at verify spawn, but an MCP
 * child spawned DURING the job would be unmasked and same-UID
 * project code could read its spawn credentials from
 * /proc/<pid>/environ. wireExecutors therefore purges every MCP
 * runtime before such a verify job and holds this gate for its
 * duration: no new credential-holding child may spawn while project
 * code runs. Refusal shapes preserve the RPC contract — list answers
 * [] with ok=true (empty is never declaration-cached on either side,
 * so MCP recovers next turn) and call answers a tool-level failure
 * (ok=true, result.ok=false) so the API side does NOT retry locally
 * and spawn the credential child beside its own local verify
 * fallback. Refcounted: verify jobs queue serially, but overlapping
 * handler invocations must not clear each other's gate. */
let verifyExclusionRefCount = 0;
export function isMcpVerifyExclusionActive(): boolean { return verifyExclusionRefCount > 0; }

/** Engage exclusion + purge all MCP runtimes. Call BEFORE the verify
 * job starts; pair every call with endMcpVerifyExclusion. */
export async function beginMcpVerifyExclusion(): Promise<void> {
  verifyExclusionRefCount += 1;
  if (defaultManager) {
    await defaultManager.purgeAllForVerifyExclusion().catch(() => undefined);
  }
}
export function endMcpVerifyExclusion(): void {
  verifyExclusionRefCount = Math.max(0, verifyExclusionRefCount - 1);
  if (verifyExclusionRefCount === 0) defaultManager?.clearVerifyExclusion();
}

/** POST /internal/mcp/list — list one server's tools on the worker.
 * Mirrors local manager semantics: a down/failing server lists []
 * with ok=true (the turn proceeds without it), exactly as local
 * listTools does. Never throws. */
export async function handleMcpList(
  body: unknown,
  deps?: McpExecutorDeps,
): Promise<McpRpcResponse<McpRpcListBody>> {
  if (isMcpVerifyExclusionActive()) return { status: 200, body: { ok: true, tools: [] } };
  const { manager, baseDefs } = executorState(deps);
  const validated = validateRequest(body, baseDefs);
  if (!validated.ok) return refuse(validated.error);
  const { req } = validated;
  const credDef = defWithRequestCredentials(req);
  try {
    const tools = await manager.listTools(credDef.def, req.managerUid, req.pairingId);
    return { status: 200, body: { ok: true, tools } };
  } catch {
    // Manager methods are designed not to throw for per-server
    // failures; this is belt-and-braces so the RPC still answers in
    // shape (empty list = server contributes no tools this turn).
    console.warn(`[mcp-rpc] worker list failed server=${req.def.id}`);
    return { status: 200, body: { ok: true, tools: [] } };
  } finally { credDef.clear(); }
}

/** POST /internal/mcp/call — call one tool on the worker. Tool-level
 * failures return ok=true with result.ok=false (the call may have
 * executed; the API side must not retry it locally). Only a
 * validation refusal (nothing ran) returns ok=false / 400. */
export async function handleMcpCall(
  body: unknown,
  deps?: McpExecutorDeps,
): Promise<McpRpcResponse<McpRpcCallBody>> {
  if (isMcpVerifyExclusionActive()) {
    return {
      status: 200,
      body: {
        ok: true,
        result: { ok: false, error: 'MCP is paused while a build verification runs on the worker — retry shortly.' },
      },
    };
  }
  const { manager, baseDefs } = executorState(deps);
  const validated = validateRequest(body, baseDefs);
  if (!validated.ok) return refuse(validated.error);
  const { req } = validated;
  const raw = body as Record<string, unknown>;
  const tool = raw.tool;
  if (typeof tool !== 'string' || !tool || tool.length > MAX_TOOL_NAME_CHARS) {
    return refuse('tool must be a non-empty string');
  }
  const args = raw.args === undefined ? {} : raw.args;
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return refuse('args must be an object');
  }
  let argsJson: string;
  try {
    argsJson = JSON.stringify(args);
  } catch {
    return refuse('args are not serializable');
  }
  if (argsJson.length > MCP_MAX_ARGS_JSON_CHARS) {
    return refuse('args are too large');
  }
  // A06-M5/M2 worker-side re-checks (defense in depth): known-tool
  // allowlist, sentry always-refuse, github create/fork always,
  // railway deploy local-only (path validated on API filesystem),
  // supabase writes refused under --read-only, other writes need
  // the API gates' writesAllowed flag.
  if (!isKnownMcpTool(req.def.id, tool)) return refuse('unknown MCP tool');
  if (req.def.id === 'sentry' && isMcpWriteTool('sentry', tool)) return refuse('sentry is read-only');
  if (req.def.id === 'github' && (tool === 'create_repository' || tool === 'fork_repository')) return refuse('github create/fork refused');
  if (req.def.id === 'railway' && tool === 'deploy') return refuse('railway deploy is local-only');
  if (isMcpWriteTool(req.def.id, tool)) {
    if (req.def.id === 'supabase' && req.spawnArgs.includes('--read-only')) return refuse('supabase is read-only');
    if ((raw as Record<string, unknown>).writesAllowed !== true) return refuse('write tool refused without API write gate');
    // C06-L6: github writes need the per-class gate verdicts AND pass
    // a worker-side key-material re-scan of the whole args JSON.
    if (req.def.id === 'github') {
      const gp = (raw as Record<string, unknown>).gateProof as { repoAllowlistChecked?: unknown; keyMaterialScanDone?: unknown } | undefined;
      if (gp?.repoAllowlistChecked !== true || gp?.keyMaterialScanDone !== true) {
        return refuse('github write refused without gate proof');
      }
      KEY_MATERIAL_RE.lastIndex = 0;
      if (KEY_MATERIAL_RE.test(argsJson)) return refuse('github write refused: key material in arguments');
    }
  }
  // Pass3 C10-L9: worker-side GitHub write re-check beyond
  // create/fork — secret paths and key material in args refuse
  // here too, not only at the API gate.
  if (req.def.id === 'github' && isMcpWriteTool('github', tool)) {
    const a = args as Record<string, unknown>;
    const paths: string[] = [];
    if (typeof a.path === 'string') paths.push(a.path);
    if (Array.isArray(a.files)) {
      for (const f of a.files) {
        if (f && typeof f === 'object' && typeof (f as Record<string, unknown>).path === 'string') {
          paths.push((f as Record<string, unknown>).path as string);
        }
      }
    }
    for (const pth of paths) {
      const clean = pth.replace(/\\/g, '/');
      if (isSecretPath(clean) || /^\.github\/(workflows|actions)\//i.test(clean) || clean.split('/').includes('..')) {
        return refuse('github write refused: secret/protected path');
      }
    }
    const keyRe = new RegExp(KEY_MATERIAL_RE.source, 'i');
    const stack: unknown[] = [a];
    let scanned = 0;
    while (stack.length > 0) {
      if (scanned >= 4096) return refuse('github write refused: args too nested to key-scan');
      const cur = stack.pop();
      scanned += 1;
      if (typeof cur === 'string') {
        if (keyRe.test(cur)) return refuse('github write refused: key material in arguments');
      } else if (Array.isArray(cur)) stack.push(...cur);
      else if (cur && typeof cur === 'object') stack.push(...Object.values(cur as Record<string, unknown>));
    }
  }
  if (req.def.id === 'github' && tool === 'get_file_contents') {
    const pth = (args as Record<string, unknown>).path;
    if (typeof pth === 'string' && isSecretPath(pth)) return refuse('github read refused: secret path');
  }
  const credDef = defWithRequestCredentials(req);
  try {
    const result = await manager.callTool(
      credDef.def,
      tool,
      args as Record<string, unknown>,
      req.managerUid,
      req.pairingId,
    );
    return { status: 200, body: { ok: true, result } };
  } catch {
    console.warn(`[mcp-rpc] worker call failed server=${req.def.id} tool=${tool}`);
    return {
      status: 200,
      body: { ok: true, result: { ok: false, error: `MCP tool ${req.def.id}/${tool} failed on the worker.` } },
    };
  } finally { credDef.clear(); }
}

/** Adapter for S05's registerMcpHandler hook: McpHandler is
 * (op, body) => Promise<unknown> and its return value is sent as
 * the 200 JSON body. Returning the envelope body (not {status,
 * body}) preserves the fallback contract across that seam: a
 * validation refusal is {ok:false} in a 200, which the API side
 * treats as provably-not-executed and falls back local; tool
 * failures stay {ok:true, result:{ok:false}} and are never
 * retried. handleMcpList/Call never throw, so the route's 500
 * path (unknown outcome API-side) is unreachable from here. */
export async function mcpRpcHandler(
  op: 'list' | 'call',
  body: unknown,
  deps?: McpExecutorDeps,
): Promise<McpRpcListBody | McpRpcCallBody> {
  const out = op === 'list'
    ? await handleMcpList(body, deps)
    : await handleMcpCall(body, deps);
  return out.body;
}

/** POST /internal/mcp/close — purge RPC (P12 §3). Body
 * {pairingId?, uid?, serverId?} (at least one of pairingId/uid):
 * close every worker child spawned for that pairing (GitHub
 * credential change) and/or uid (config save is uid-scoped, so
 * every pairing of the uid retires), optionally one server, after
 * an API-side credential/config change. Children are keyed by the
 * full runtimeKey as managerUid; closeByPairing matches on the
 * runtime's pairingId and closeByUidPrefix on the uid prefix, and
 * both purge the declaration cache including worker key shapes
 * (uid::pairing::hash::server) and cache-only (post-eviction)
 * entries. Never throws; pairing/uid are never logged. */
export async function handleMcpClose(
  body: unknown,
  deps?: McpExecutorDeps,
): Promise<McpRpcResponse<{ ok: true } | { ok: false; error: string }>> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return refuse('request body must be an object');
  }
  const raw = body as Record<string, unknown>;
  const pairingId = raw.pairingId === undefined ? undefined : raw.pairingId;
  const uid = raw.uid === undefined ? undefined : raw.uid;
  if (pairingId !== undefined
    && (typeof pairingId !== 'string' || !RUNTIME_KEY_SEGMENT.test(pairingId))) {
    return refuse('pairingId is invalid');
  }
  if (uid !== undefined
    && (typeof uid !== 'string' || !RUNTIME_KEY_SEGMENT.test(uid))) {
    return refuse('uid is invalid');
  }
  if (!pairingId && !uid) return refuse('pairingId or uid is required');
  if (raw.serverId !== undefined && !isKnownServerId(raw.serverId)) {
    return refuse('unknown MCP server');
  }
  const serverId = raw.serverId as string | undefined;
  const { manager } = executorState(deps);
  try {
    if (pairingId) await manager.closeByPairing(pairingId, serverId);
    if (uid) await manager.closeByUidPrefix(uid, serverId);
  } catch {
    console.warn('[mcp-rpc] worker purge failed');
  }
  return { status: 200, body: { ok: true } };
}

/** Worker shutdown hook (P12 §3): close every MCP child so
 * credential-holding processes do not rely on parent death /
 * stdin EOF. Wired into workerBoot's graceful shutdown. */
export async function closeMcpExecutor(): Promise<void> {
  if (!defaultManager) return;
  const manager = defaultManager;
  defaultManager = null;
  defaultBaseDefs = null;
  await manager.closeAll().catch(() => undefined);
}

/** A06-H2/A14-M3 joint RAM budget: cap MCP at 1 live child while a
 * verify job runs so verify tree + MCP children never share 512MB.
 * (Pass4 C1 exclusion above now also purges + gates MCP during
 * worker verify; the cap still governs heavy-child mode and any
 * manager created mid-verify.) The mode propagates to an existing
 * manager here, is applied at construction in executorState, and is
 * mirrored into the process-wide childRamBudget so any manager
 * created mid-verify (or recreated after closeMcpExecutor) starts
 * capped. */
export function setVerifyRunningForRamBudget(running: boolean): void {
  if (running) {
    verifyRamRefCount += 1;
    if (verifyRamRefCount === 1) {
      defaultManager?.setVerifyRamMode(true);
      void enterHeavyChildMode();
    }
  } else {
    verifyRamRefCount = Math.max(0, verifyRamRefCount - 1);
    if (verifyRamRefCount === 0) {
      defaultManager?.setVerifyRamMode(false);
      exitHeavyChildMode();
    }
  }
}
export function isVerifyRunningForRamBudget(): boolean { return verifyRamRefCount > 0; }

export function clearVerifyRamMode(): void {
  setVerifyRunningForRamBudget(false);
}
