// API-side remote MCP transport (RAM two-service split, S07).
//
// When WORKER_URL + WORKER_SHARED_SECRET are set, MCP list/call run
// on the worker service (POST /internal/mcp/list|call, see
// server/worker/mcpExecutor.ts) instead of spawning MCP children on
// the API box. When unset — Termux, localhost, single-service
// rollback — everything is exactly today's local manager path.
//
// Gates: this module is called ONLY from tools.ts, downstream of the
// signed-out / pairing / owner / enabled / write gates. Nothing here
// re-checks or weakens them, and no RPC is made before they pass.
// Credentials are resolved API-side (the worker has no Firebase /
// key-pool env) and sent per-call over TLS as spawn env only.
//
// Fallback (no lost turns): any failure that proves the RPC did not
// execute — worker unreachable, wake deadline exceeded, 400/401/403/
// 404 from the internal routes — falls back to the local manager and
// logs one scrubbed line (server id + reason code; never the secret,
// env values, args, or runtimeKey). The one case that must NOT fall
// back is a tool CALL whose outcome is unknown (timeout / 5xx /
// malformed response after the request was sent): the write may have
// executed on the worker, and re-running it locally could execute it
// twice. That returns an honest error instead. Listing is idempotent
// and always falls back.
//
// Wake: both Render services sleep after 15 min idle. Before the
// POST we ping GET /internal/health with backoff for up to
// WAKE_BUDGET_MS (75s) so the POST itself is sent exactly once to an
// awake worker — retrying the POST could double-execute a call if
// the first attempt was forwarded after we gave up on it. A recent
// successful health check is cached briefly so warm turns pay no
// extra round-trip.
import { createHash } from 'node:crypto';
import {
  capStructuredContent,
  validateListedTool,
  MCP_MAX_TOOL_TEXT_CHARS,
  type McpCallResult,
  type McpClientManager,
} from './client.ts';
import { resolveMcpCredential } from './config.ts';
import {
  MCP_DEFAULT_CALL_TIMEOUT_MS,
  MCP_DEFAULT_START_TIMEOUT_MS,
  type McpListedTool,
  type McpServerDef,
  type McpServerId,
  type McpSpawnCredentials,
} from './types.ts';
import type { McpRpcRequest } from '../worker/mcpExecutor.ts';
import {
  isWorkerVerified,
  noteInvalidWorkerUrl,
  probeWorkerHealth,
  recordWorkerFailure,
  recordWorkerSuccess,
  resetWorkerClientStateForTests,
  validateWorkerUrl,
  workerCircuitOpenMs,
} from '../worker/workerClient.ts';

/** Total budget for waking a sleeping worker (health ping retries). */
export const MCP_WORKER_WAKE_BUDGET_MS = 75_000;
const HEALTH_ATTEMPT_TIMEOUT_MS = 10_000;
const HEALTH_OK_CACHE_MS = 60_000;
const MAX_LISTED_TOOLS_FROM_WORKER = 256;

export interface McpRemoteDeps {
  /** Env source (default process.env) — WORKER_URL / WORKER_SHARED_SECRET. */
  env?: Record<string, string | undefined>;
  /** Test hook: fetch implementation. */
  fetchFn?: typeof fetch;
  /** Test hook: generic credential resolver (default resolveMcpCredential). */
  resolveCredential?: (
    uid: string,
    serverId: McpServerId,
    credentialField: string,
  ) => Promise<string | null>;
  /** Test hook: wake budget override (default MCP_WORKER_WAKE_BUDGET_MS). */
  wakeBudgetMs?: number;
  /** Test hook: clock. */
  now?: () => number;
  /** Test hook: sleep between wake attempts. */
  sleep?: (ms: number) => Promise<void>;
}

interface WorkerConfig {
  baseUrl: string;
  secret: string;
}

function workerConfig(deps?: McpRemoteDeps): WorkerConfig | null {
  const env = deps?.env ?? process.env;
  const url = (env.WORKER_URL || '').trim();
  const secret = env.WORKER_SHARED_SECRET || '';
  if (!url || !secret) return null;
  // P15: https + hostname allowlist (*.onrender.com or loopback),
  // no path/query/userinfo — a wrong WORKER_URL must never receive
  // the secret header or per-call MCP credentials. Refusal is loud
  // (once per value) and falls back to local execution.
  const validated = validateWorkerUrl(url);
  if (!validated) {
    noteInvalidWorkerUrl(url, (m) => console.warn(m));
    return null;
  }
  return { baseUrl: validated.base, secret };
}

/** True when list/call should try the worker first. */
export function isMcpWorkerConfigured(deps?: McpRemoteDeps): boolean {
  return workerConfig(deps) !== null;
}

const RUNTIME_KEY_SEGMENT = /^[A-Za-z0-9._-]{1,128}$/;

/** runtimeKey = uid::pairing::credHash. uid+pairing isolate the
 * worker child per user/browser (no cross-user sharing); credHash
 * (truncated SHA-256 of the sorted spawn env+args) makes a
 * credential or spawn-config change spawn a fresh child instead of
 * reusing one holding the old token. The key is never logged — the
 * pairing segment is bearer-equivalent. Returns null when uid or
 * pairing cannot be represented safely (caller falls back local). */
export function buildMcpRuntimeKey(
  uid: string,
  pairingId: string,
  creds: McpSpawnCredentials,
): string | null {
  if (!RUNTIME_KEY_SEGMENT.test(uid) || !RUNTIME_KEY_SEGMENT.test(pairingId)) return null;
  const envPart = Object.keys(creds.env).sort()
    .map((name) => `${name}=${creds.env[name]}`)
    .join('\n');
  const hash = createHash('sha256')
    .update(envPart)
    .update('\0')
    .update(creds.args.join('\0'))
    .digest('hex')
    .slice(0, 16);
  return `${uid}::${pairingId}::${hash}`;
}

/** Resolve this user's spawn credentials API-side, mirroring
 * McpClientManager.startInner exactly: the per-server hook wins
 * (and needs a pairing — a null pairing never resolves the legacy
 * slot's token); otherwise the generic env specs from the per-user
 * config. Null = not configured for this user (server stays down,
 * same as local). Values are never logged. */
export async function resolveMcpSpawnCredentials(
  def: McpServerDef,
  uid: string,
  pairingId: string | null,
  deps?: McpRemoteDeps,
): Promise<McpSpawnCredentials | null> {
  if (def.resolveCredentials) {
    if (!pairingId) return null;
    try {
      return await def.resolveCredentials({ uid, pairingId });
    } catch {
      return null;
    }
  }
  const resolve = deps?.resolveCredential
    ?? ((u: string, s: McpServerId, f: string) => resolveMcpCredential(u, s, f));
  const env: Record<string, string> = {};
  for (const spec of def.env ?? []) {
    let value: string | null = null;
    try {
      value = await resolve(uid, def.id, spec.credentialField);
    } catch {
      value = null;
    }
    if (value) env[spec.name] = value;
    else if (spec.required) return null;
  }
  return { env, args: [] };
}

// --- Wake (health ping with backoff, POST sent exactly once) --------

let lastHealthOkAtMs = 0;
let lastHealthBaseUrl = '';
// P12: single-flight wake + negative cache. getMcpTools lists in
// parallel, so without this a sleeping/dead worker gets up to 8
// concurrent 75s ping loops per turn, and a down worker costs every
// turn the full wake budget before local fallback.
const WAKE_NEGATIVE_CACHE_MS = 45_000;
let wakeInFlight: { baseUrl: string; promise: Promise<WakeOutcome> } | null = null;
let wakeNegative: { baseUrl: string; outcome: WakeOutcome; atMs: number } | null = null;

/** Test-only: forget cached health state. Production never calls it. */
export function resetMcpWorkerHealthCacheForTests(): void {
  lastHealthOkAtMs = 0;
  lastHealthBaseUrl = '';
  wakeInFlight = null;
  wakeNegative = null;
  resetWorkerClientStateForTests();
}

type WakeOutcome = 'awake' | 'unreachable' | 'no-internal-routes';

async function wakeWorker(cfg: WorkerConfig, deps?: McpRemoteDeps): Promise<WakeOutcome> {
  const now = deps?.now ?? Date.now;
  // P15 circuit breaker: skip the worker entirely during cooldown
  // (callers fall back local, loudly) instead of paying the wake
  // budget on every MCP turn while the worker is down.
  if (workerCircuitOpenMs(cfg.baseUrl, now()) > 0) return 'unreachable';
  if (lastHealthBaseUrl === cfg.baseUrl && now() - lastHealthOkAtMs < HEALTH_OK_CACHE_MS) {
    return 'awake';
  }
  if (
    wakeNegative && wakeNegative.baseUrl === cfg.baseUrl
    && now() - wakeNegative.atMs < WAKE_NEGATIVE_CACHE_MS
  ) {
    return wakeNegative.outcome;
  }
  if (wakeInFlight && wakeInFlight.baseUrl === cfg.baseUrl) {
    return wakeInFlight.promise;
  }
  const promise = wakeWorkerInner(cfg, deps).then((outcome) => {
    if (outcome !== 'awake') {
      wakeNegative = { baseUrl: cfg.baseUrl, outcome, atMs: now() };
      // One failure per single-flight wake attempt (not per parallel
      // caller) feeds the P15 circuit breaker.
      recordWorkerFailure(cfg.baseUrl, `wake-${outcome}`, (m) => console.warn(m), now());
    }
    return outcome;
  }).finally(() => {
    if (wakeInFlight?.promise === promise) wakeInFlight = null;
  });
  wakeInFlight = { baseUrl: cfg.baseUrl, promise };
  return promise;
}

async function wakeWorkerInner(cfg: WorkerConfig, deps?: McpRemoteDeps): Promise<WakeOutcome> {
  const now = deps?.now ?? Date.now;
  const fetchFn = deps?.fetchFn ?? fetch;
  const sleep = deps?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = now() + (deps?.wakeBudgetMs ?? MCP_WORKER_WAKE_BUDGET_MS);
  let backoffMs = 1_000;
  for (;;) {
    const remaining = deadline - now();
    if (remaining <= 0) return 'unreachable';
    // P15 preflight: health must prove {role:"worker"} before any
    // secret-bearing POST. A 200 from the wrong service, or 404
    // (old build / wrong WORKER_URL), is 'no-internal-routes':
    // retrying cannot fix it and the secret must not be sent.
    const health = await probeWorkerHealth(cfg.baseUrl, {
      timeoutMs: Math.min(HEALTH_ATTEMPT_TIMEOUT_MS, remaining),
      fetchFn,
    });
    if (health === 'worker') {
      lastHealthOkAtMs = now();
      lastHealthBaseUrl = cfg.baseUrl;
      return 'awake';
    }
    if (health === 'not-worker') return 'no-internal-routes';
    // Unreachable / 502/503/504: still waking — retry to deadline.
    const left = deadline - now();
    if (left <= 0) return 'unreachable';
    await sleep(Math.min(backoffMs, left));
    backoffMs = Math.min(backoffMs * 2, 5_000);
  }
}

// --- One RPC attempt --------------------------------------------------

type RpcOutcome =
  | { kind: 'response'; body: Record<string, unknown> }
  /** The RPC provably did not execute — safe to fall back local. */
  | { kind: 'not-executed'; reason: string }
  /** Sent, outcome unknown — a call must not be retried locally. */
  | { kind: 'unknown'; reason: string };

async function postMcpRpc(
  cfg: WorkerConfig,
  path: '/internal/mcp/list' | '/internal/mcp/call',
  request: McpRpcRequest,
  timeoutMs: number,
  deps?: McpRemoteDeps,
): Promise<RpcOutcome> {
  const fetchFn = deps?.fetchFn ?? fetch;
  let res: Response;
  try {
    res = await fetchFn(`${cfg.baseUrl}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-worker-secret': cfg.secret,
      },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    // ECONNREFUSED = nothing accepted the request, provably not
    // executed. Anything else (timeout, reset mid-flight) is unknown.
    const code = (err as { cause?: { code?: string }; code?: string })?.cause?.code
      ?? (err as { code?: string })?.code;
    if (code === 'ECONNREFUSED') return { kind: 'not-executed', reason: 'connection-refused' };
    return { kind: 'unknown', reason: 'network-error' };
  }
  if (
    res.status === 400 || res.status === 401 || res.status === 403 || res.status === 404
    || res.status === 413 || res.status === 429 || res.status === 501
  ) {
    // Validation refusal / secret mismatch / no such route / payload
    // too large / rate-limited / executor not wired (501 stub): the
    // worker refused before any MCP work ran.
    return { kind: 'not-executed', reason: `http-${res.status}` };
  }
  if (!res.ok) return { kind: 'unknown', reason: `http-${res.status}` };
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { kind: 'unknown', reason: 'bad-response' };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { kind: 'unknown', reason: 'bad-response' };
  }
  const record = body as Record<string, unknown>;
  if (record.ok === false) {
    // Executor validation refusal in a 200 envelope (defence in
    // depth — handleMcpList/Call use 400): nothing ran.
    return { kind: 'not-executed', reason: 'refused' };
  }
  if (record.ok !== true) return { kind: 'unknown', reason: 'bad-response' };
  return { kind: 'response', body: record };
}

function logFallback(serverId: string, op: 'list' | 'call', reason: string): void {
  // Scrubbed by construction: server id + reason code only. Never
  // the secret, env values, args, runtimeKey, or worker URL.
  console.warn(`[worker-fallback] [mcp-rpc] worker ${op} unavailable server=${serverId} reason=${reason} — falling back to local MCP`);
}

/** Feed a POST outcome to the P15 circuit breaker. Job-level
 * refusals from a live worker (400/413/429, ok:false envelope,
 * notExecuted results) do not count; auth/route/5xx/network do. */
function recordRpcOutcome(cfg: WorkerConfig, outcome: RpcOutcome, nowMs: number): void {
  if (outcome.kind === 'response') {
    recordWorkerSuccess(cfg.baseUrl);
    return;
  }
  if (outcome.kind === 'unknown') {
    recordWorkerFailure(cfg.baseUrl, outcome.reason, (m) => console.warn(m), nowMs);
    return;
  }
  if (['http-401', 'http-403', 'http-404', 'http-501', 'connection-refused'].includes(outcome.reason)) {
    recordWorkerFailure(cfg.baseUrl, outcome.reason, (m) => console.warn(m), nowMs);
  }
}

interface PreparedRpc {
  cfg: WorkerConfig;
  request: McpRpcRequest;
  /** Declaration-cache key: uid::pairing::credHash::serverId. */
  cacheKey: string;
}

/** Shared prelude: config + credentials + runtimeKey. Returns
 * 'local' when the worker is not configured (normal single-service
 * mode, no log), 'not-configured' when this user has no credentials
 * for the server (mirror local: stays down, no local spawn either),
 * or the prepared request. */
async function prepareRpc(
  def: McpServerDef,
  uid: string,
  pairingId: string,
  op: 'list' | 'call',
  deps?: McpRemoteDeps,
): Promise<PreparedRpc | 'local' | 'not-configured'> {
  const cfg = workerConfig(deps);
  if (!cfg) return 'local';
  const creds = await resolveMcpSpawnCredentials(def, uid, pairingId, deps);
  if (!creds) return 'not-configured';
  const runtimeKey = buildMcpRuntimeKey(uid, pairingId, creds);
  if (!runtimeKey) {
    logFallback(def.id, op, 'bad-runtime-key');
    return 'local';
  }
  return {
    cfg,
    request: { serverId: def.id, runtimeKey, env: creds.env, spawnArgs: creds.args },
    cacheKey: `${runtimeKey}::${def.id}`,
  };
}

function rpcTimeoutMs(def: McpServerDef, op: 'list' | 'call' = 'call'): number {
  // Spawn (start timeout) + one call/list, plus transfer margin.
  // List gets a second start+call allowance (P12): worker-side
  // cold listings queue behind the runtime cap, so a queued list
  // can legitimately take ~2x a single cold list; timing out
  // would fall back to a duplicate local cold spawn.
  const once = (def.startTimeoutMs ?? MCP_DEFAULT_START_TIMEOUT_MS)
    + (def.callTimeoutMs ?? MCP_DEFAULT_CALL_TIMEOUT_MS);
  return (op === 'list' ? once * 2 : once) + 15_000;
}

// --- API-side declaration cache (P12 §1) ------------------------------
// In front of the RPC so declare-only turns neither wake the worker
// nor cross the wire ("API declaration cache means list rarely
// crosses" — DESIGN). Keyed by uid::pairing::credHash::serverId and
// consulted only AFTER prepareRpc resolves credentials, so
// revocation (not-configured => []) and credential/config change
// (new hash => miss) take effect immediately without a purge.
// purgeRemoteMcpDeclarations() below is called from the config-
// save / credential-change sites (via purgeWorkerMcp[ForUid]),
// alongside the worker purge RPC. Empty listings are never
// cached (a down server must recover on the next turn), and a
// writes-on supabase listing is never cached: if an intermediary
// dropped spawnArgs (S05 validator, P05 §2) the worker forces
// --read-only, and caching that shape under the writes-on hash
// would serve it for the TTL.
const DECLARATION_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const DECLARATION_CACHE_MAX_ENTRIES = 64;
const declarationCache = new Map<string, { tools: McpListedTool[]; atMs: number }>();

function declarationCacheGet(key: string, nowMs: number): McpListedTool[] | null {
  const hit = declarationCache.get(key);
  if (!hit) return null;
  if (nowMs - hit.atMs > DECLARATION_CACHE_TTL_MS) {
    declarationCache.delete(key);
    return null;
  }
  // LRU refresh.
  declarationCache.delete(key);
  declarationCache.set(key, hit);
  return hit.tools;
}

function declarationCachePut(key: string, tools: McpListedTool[], nowMs: number): void {
  declarationCache.delete(key);
  declarationCache.set(key, { tools, atMs: nowMs });
  while (declarationCache.size > DECLARATION_CACHE_MAX_ENTRIES) {
    const oldest = declarationCache.keys().next().value;
    if (oldest === undefined) break;
    declarationCache.delete(oldest);
  }
}

/** Drop cached declarations for one uid and/or pairing (all when
 * neither given). Integration: call from the config-save and
 * GitHub credential-change purge sites alongside the local
 * manager close; hash-keying already covers credential changes,
 * this covers same-credential shape changes. Never logs keys. */
export function purgeRemoteMcpDeclarations(filter?: { uid?: string; pairingId?: string }): void {
  if (!filter?.uid && !filter?.pairingId) {
    declarationCache.clear();
    return;
  }
  for (const key of [...declarationCache.keys()]) {
    const [uid, pairingId] = key.split('::');
    if (filter.uid && uid !== filter.uid) continue;
    if (filter.pairingId && pairingId !== filter.pairingId) continue;
    declarationCache.delete(key);
  }
}

/** List tools, worker-first when configured, else the local manager.
 * Never throws; a down server lists [] exactly as local does. */
export async function listMcpToolsWithWorkerFallback(
  def: McpServerDef,
  uid: string,
  pairingId: string,
  localManager: McpClientManager,
  deps?: McpRemoteDeps,
): Promise<McpListedTool[]> {
  const prepared = await prepareRpc(def, uid, pairingId, 'list', deps);
  if (prepared === 'local') return localManager.listTools(def, uid, pairingId);
  if (prepared === 'not-configured') return [];
  const now = deps?.now ?? Date.now;
  const cached = declarationCacheGet(prepared.cacheKey, now());
  if (cached) return cached;
  const wake = await wakeWorker(prepared.cfg, deps);
  if (wake !== 'awake') {
    logFallback(def.id, 'list', wake);
    return localManager.listTools(def, uid, pairingId);
  }
  const outcome = await postMcpRpc(prepared.cfg, '/internal/mcp/list', prepared.request, rpcTimeoutMs(def, 'list'), deps);
  recordRpcOutcome(prepared.cfg, outcome, now());
  if (outcome.kind !== 'response') {
    // Listing is idempotent: any failure may fall back local.
    logFallback(def.id, 'list', outcome.reason);
    return localManager.listTools(def, uid, pairingId);
  }
  const rawTools = outcome.body.tools;
  if (!Array.isArray(rawTools)) {
    logFallback(def.id, 'list', 'bad-response');
    return localManager.listTools(def, uid, pairingId);
  }
  // Re-validate on this side of the wire (same bounds as a local
  // listing) — a compromised/buggy worker cannot poison declarations.
  const tools: McpListedTool[] = [];
  for (const raw of rawTools.slice(0, MAX_LISTED_TOOLS_FROM_WORKER)) {
    const parsed = validateListedTool(raw);
    if (parsed) tools.push(parsed);
  }
  const cacheable = tools.length > 0
    && !(def.id === 'supabase' && !(prepared.request.spawnArgs ?? []).includes('--read-only'));
  if (cacheable) declarationCachePut(prepared.cacheKey, tools, now());
  return tools;
}

/** Call one tool, worker-first when configured, else the local
 * manager. Falls back local ONLY when the RPC provably did not
 * execute; an unknown outcome returns an honest error rather than
 * risking a double-executed write. Never throws. */
export async function callMcpToolWithWorkerFallback(
  def: McpServerDef,
  toolName: string,
  args: Record<string, unknown>,
  uid: string,
  pairingId: string,
  localManager: McpClientManager,
  deps?: McpRemoteDeps,
): Promise<McpCallResult> {
  const prepared = await prepareRpc(def, uid, pairingId, 'call', deps);
  if (prepared === 'local') return localManager.callTool(def, toolName, args, uid, pairingId);
  if (prepared === 'not-configured') {
    return { ok: false, error: `MCP server ${def.id} is not configured for this user.` };
  }
  const wake = await wakeWorker(prepared.cfg, deps);
  if (wake !== 'awake') {
    logFallback(def.id, 'call', wake);
    return localManager.callTool(def, toolName, args, uid, pairingId);
  }
  const outcome = await postMcpRpc(
    prepared.cfg,
    '/internal/mcp/call',
    { ...prepared.request, tool: toolName, args },
    rpcTimeoutMs(def),
    deps,
  );
  recordRpcOutcome(prepared.cfg, outcome, (deps?.now ?? Date.now)());
  if (outcome.kind === 'not-executed') {
    logFallback(def.id, 'call', outcome.reason);
    return localManager.callTool(def, toolName, args, uid, pairingId);
  }
  if (outcome.kind === 'unknown') {
    console.warn(`[mcp-rpc] worker call outcome unknown server=${def.id} tool=${toolName} reason=${outcome.reason} — not retrying locally`);
    return {
      ok: false,
      error: `MCP tool ${def.id}/${toolName} may or may not have run on the worker (connection lost, ${outcome.reason}); it was not retried to avoid running it twice. Check the result before asking again.`,
    };
  }
  const raw = outcome.body.result;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    console.warn(`[mcp-rpc] worker call outcome unknown server=${def.id} tool=${toolName} reason=bad-response — not retrying locally`);
    return {
      ok: false,
      error: `MCP tool ${def.id}/${toolName} returned an unreadable result from the worker; it was not retried to avoid running it twice.`,
    };
  }
  const result = raw as Record<string, unknown>;
  if (result.ok === true) {
    const text = typeof result.text === 'string'
      ? result.text.slice(0, MCP_MAX_TOOL_TEXT_CHARS + 32)
      : '';
    const out: McpCallResult = { ok: true, text };
    const structured = capStructuredContent(result.structuredContent);
    if (structured) out.structuredContent = structured;
    return out;
  }
  if (result.notExecuted === true) {
    // P12: worker refused before execution (cap full of busy
    // servers / not configured / retry-after / start failure) —
    // provably never ran, so local fallback cannot double-execute.
    logFallback(def.id, 'call', 'not-executed');
    return localManager.callTool(def, toolName, args, uid, pairingId);
  }
  return {
    ok: false,
    error: typeof result.error === 'string' && result.error
      ? result.error.slice(0, 2_000)
      : `MCP tool ${def.id}/${toolName} failed.`,
  };
}

/** Fire-and-forget purge RPC (P12 §3): ask the worker to close
 * MCP children for one pairing (optionally one server) after a
 * credential/config change API-side. Tolerates every failure —
 * an unreachable worker's children are unreachable-by-hash and
 * idle-evict. Call sites: server.ts GitHub credential change
 * (pairing) and configRoutes config-save (uid, below). Never
 * throws, never logs the pairing/uid or secret. */
export async function purgeWorkerMcp(
  pairingId: string,
  serverId?: McpServerId,
  deps?: McpRemoteDeps,
): Promise<void> {
  if (!pairingId) return;
  purgeRemoteMcpDeclarations({ pairingId });
  await purgeWorkerMcpBody({ pairingId, ...(serverId ? { serverId } : {}) }, deps);
}

/** Uid-scoped purge for config saves: every pairing of the uid
 * retires its worker children for the saved server. */
export async function purgeWorkerMcpForUid(
  uid: string,
  serverId?: McpServerId,
  deps?: McpRemoteDeps,
): Promise<void> {
  if (!uid) return;
  purgeRemoteMcpDeclarations({ uid });
  await purgeWorkerMcpBody({ uid, ...(serverId ? { serverId } : {}) }, deps);
}

async function purgeWorkerMcpBody(
  body: { pairingId?: string; uid?: string; serverId?: McpServerId },
  deps?: McpRemoteDeps,
): Promise<void> {
  const cfg = workerConfig(deps);
  if (!cfg) return;
  try {
    // P15 preflight: never send the secret to a base this process
    // has not seen prove role=worker. A sleeping worker is not
    // woken just to purge (hours): unreachable here means the
    // children idle-evict under credHash unreachability.
    if (!isWorkerVerified(cfg.baseUrl)) {
      const health = await probeWorkerHealth(cfg.baseUrl, {
        timeoutMs: 10_000,
        fetchFn: deps?.fetchFn,
      });
      if (health !== 'worker') {
        console.warn('[mcp-rpc] worker purge skipped (health preflight) — children idle-evict');
        return;
      }
    }
    const fetchFn = deps?.fetchFn ?? fetch;
    const res = await fetchFn(`${cfg.baseUrl}/internal/mcp/close`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-worker-secret': cfg.secret },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok && res.status !== 404 && res.status !== 501) {
      console.warn(`[mcp-rpc] worker purge refused status=${res.status}`);
    }
  } catch {
    console.warn('[mcp-rpc] worker purge unreachable — children idle-evict');
  }
}
