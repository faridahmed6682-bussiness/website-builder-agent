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
// 404 from the internal routes, or a connect-stage network failure
// (DNS / refused / unreachable / connect-timeout: no byte was ever
// sent) — falls back to the local manager and logs one scrubbed
// line (server id + reason code; never the secret, env values,
// args, or runtimeKey). The one case that must NOT fall back is a
// tool CALL whose outcome is unknown (timeout / 5xx / malformed or
// oversized response after the request was sent): the write may
// have executed on the worker, and re-running it locally could
// execute it twice. That returns an honest error instead. Listing
// is idempotent and always falls back.
//
// Secret hygiene (AUDIT1 F3/F9/F10): every secret-bearing POST sets
// redirect:'error' (the secret header + credential body must never
// ride a redirect to another origin), responses are stream-read
// under a 1 MB cap before JSON.parse (a buggy/compromised worker
// cannot OOM the API box), and the shared secret is trimmed with
// the same >=32-char floor the worker enforces — a shorter secret
// is never transmitted at all, remote mode simply stays off.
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
  cloneListedTools,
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

/** Hard cap on one MCP RPC response body (AUDIT1 F9 / AUDIT3 H4),
 * mirroring the verify RPC's 1 MB readCappedBody: tool text and
 * declarations are sliced/validated only AFTER parsing, so the
 * parse input itself must be bounded. Legit bodies are far below
 * this (call text caps at 12k chars API-side; declarations are
 * re-validated per tool). Over-cap reads as unknown-outcome for a
 * call (it may have executed) and local fallback for a list. */
export const MCP_RPC_RESPONSE_CAP_BYTES = 1024 * 1024;

/** Minimum shared-secret length, mirroring the worker's
 * WORKER_SECRET_MIN_LENGTH (internalRoutes) — not imported, so the
 * API bundle never pulls the worker routes in. Below this the
 * worker fails closed anyway; the client must not transmit a
 * short, guessable secret to any host that fakes a health body. */
export const MCP_WORKER_SECRET_MIN_LENGTH = 32;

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
  /** Test hook: purge-ordering wait caps (see purge race guard). */
  purgeWaitMs?: number;
  purgeDrainMs?: number;
  /** Test hook: clock. */
  now?: () => number;
  /** Test hook: sleep between wake attempts. */
  sleep?: (ms: number) => Promise<void>;
}

interface WorkerConfig {
  baseUrl: string;
  secret: string;
}

// Short-secret loud log, once per worker base per process. The
// secret value itself is never logged.
const notedShortSecrets = new Set<string>();

function workerConfig(deps?: McpRemoteDeps): WorkerConfig | null {
  const env = deps?.env ?? process.env;
  const url = (env.WORKER_URL || '').trim();
  // AUDIT1 F10: trim exactly like the verify client and the worker
  // (Node trims header OWS, so a padded dashboard value could never
  // match verbatim — it silently broke remote MCP while verify
  // worked). Whitespace-only reads as unset (single-service mode).
  const secret = (env.WORKER_SHARED_SECRET || '').trim();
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
  // AUDIT1 F10: enforce the worker's >=32-char floor client-side,
  // before anything is sent. A short secret is never transmitted
  // (the health body that gates the first POST is unauthenticated,
  // so a typo'd *.onrender.com tenant could otherwise collect a
  // guessable secret + per-call credentials). Loud, once per base,
  // local fallback — same shape as an invalid WORKER_URL.
  if (secret.length < MCP_WORKER_SECRET_MIN_LENGTH) {
    if (!notedShortSecrets.has(validated.base)) {
      notedShortSecrets.add(validated.base);
      console.warn(`[worker-fallback] WORKER_SHARED_SECRET is shorter than ${String(MCP_WORKER_SECRET_MIN_LENGTH)} characters — remote MCP disabled, executing locally; set the same >=${String(MCP_WORKER_SECRET_MIN_LENGTH)}-character secret on both services to re-enable the worker`);
    }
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
  // B06-L2: unambiguous JSON encoding (a value containing
  // "\n<NAME>=" could collide two env sets under name=value lines)
  // and 128 bits instead of 64 (worker segment allows 16-64 hex).
  const hash = createHash('sha256')
    .update(JSON.stringify([
      Object.keys(creds.env).sort().map((name) => [name, creds.env[name]]),
      creds.args,
    ]))
    .digest('hex')
    .slice(0, 32);
  return `${uid}::${pairingId}::${hash}`;
}

/** Resolve this user's spawn credentials API-side, mirroring
 * McpClientManager.startInner exactly: the per-server hook wins
 * (and needs a pairing — a null pairing never resolves the legacy
 * slot's token); otherwise the generic env specs from the per-user
 * config. Null = not configured for this user (server stays down,
 * same as local; a revocation reads this way and must take effect
 * immediately). 'resolver-error' = the resolver itself failed
 * (transient Firestore/network): AUDIT2 F4 — conflating the two
 * made a transient blip vanish the server's tools for the turn
 * even with warm declarations cached, where the local path would
 * have served from its warm child/cache. Callers serve bounded-
 * stale declarations (list) or fall back local (call) on
 * 'resolver-error' only; null still means down. Values are never
 * logged. */
export async function resolveMcpSpawnCredentials(
  def: McpServerDef,
  uid: string,
  pairingId: string | null,
  deps?: McpRemoteDeps,
): Promise<McpSpawnCredentials | null | 'resolver-error'> {
  if (def.resolveCredentials) {
    if (!pairingId) return null;
    try {
      return await def.resolveCredentials({ uid, pairingId });
    } catch {
      return 'resolver-error';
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
      // A required credential whose resolver threw is a transient
      // failure, not "not configured". An optional spec that throws
      // still reads as absent (unchanged spawn shape).
      if (spec.required) return 'resolver-error';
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

/** Stamp "worker proved awake" for base. Stamped by a successful
 * health probe AND by any successful RPC round-trip, so the purge
 * path can tell a known-awake worker from a possibly-sleeping one
 * without probing (probing itself wakes it — AUDIT1 F8). */
function stampWorkerAwake(baseUrl: string, nowMs: number): void {
  lastHealthOkAtMs = nowMs;
  lastHealthBaseUrl = baseUrl;
}

/** Forget the awake stamp for base (POST failed at transport/auth/
 * route level): the next RPC re-probes health instead of blind-
 * POSTing into a dead worker inside the 60 s cache window and
 * landing in unknown-outcome (AUDIT2 F5). */
function clearWorkerAwakeStamp(baseUrl: string): void {
  if (lastHealthBaseUrl === baseUrl) {
    lastHealthOkAtMs = 0;
    lastHealthBaseUrl = '';
  }
}

/** True when this process saw base awake within the health-cache
 * window — a purge POST then lands on an awake worker instead of
 * waking a sleeping one just to close children that idle-evict. */
function workerKnownAwake(baseUrl: string, nowMs: number): boolean {
  return lastHealthBaseUrl === baseUrl && nowMs - lastHealthOkAtMs < HEALTH_OK_CACHE_MS;
}

/** Test-only: forget cached health state. Production never calls it. */
export function resetMcpWorkerHealthCacheForTests(): void {
  lastHealthOkAtMs = 0;
  lastHealthBaseUrl = '';
  wakeInFlight = null;
  wakeNegative = null;
  notedShortSecrets.clear();
  purgeChains.clear();
  rpcInFlight.clear();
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
      fetchFn, secret: cfg.secret,
    });
    if (health === 'worker') {
      stampWorkerAwake(cfg.baseUrl, now());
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

/** Connect-stage failure codes: the connection was never
 * established, so no byte of the request was sent and the RPC
 * provably did not execute (AUDIT2 F5 — only ECONNREFUSED was
 * recognised, so a DNS blip turned a call into unknown-outcome
 * with no local retry). Anything after connect (reset, timeout,
 * abort, TLS mid-flight) stays unknown. */
const NOT_EXECUTED_NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENETDOWN',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/** Collect string error codes from an undici failure: the error,
 * its cause chain, and AggregateError members (Happy-Eyeballs
 * connect failures aggregate one error per address family). */
function collectNetworkErrorCodes(err: unknown, out: string[], depth: number): void {
  if (!err || typeof err !== 'object' || depth > 4) return;
  const record = err as { code?: unknown; cause?: unknown; errors?: unknown };
  if (typeof record.code === 'string') out.push(record.code);
  if (Array.isArray(record.errors)) {
    for (const member of record.errors) collectNetworkErrorCodes(member, out, depth + 1);
  }
  if (record.cause !== undefined) collectNetworkErrorCodes(record.cause, out, depth + 1);
}

function networkErrorMentionsRedirect(err: unknown, depth: number): boolean {
  if (!err || typeof err !== 'object' || depth > 4) return false;
  const record = err as { message?: unknown; cause?: unknown };
  if (typeof record.message === 'string' && /redirect/i.test(record.message)) return true;
  return record.cause !== undefined && networkErrorMentionsRedirect(record.cause, depth + 1);
}

/** Classify a fetch rejection. Not-executed only when EVERY leaf
 * code is a connect-stage failure (a mixed aggregate — one family
 * refused, another reset after connect — may have sent bytes, so
 * it stays unknown). A refused redirect is unknown: the first
 * origin received the request and answered 3xx instead of running
 * it, but that is not proof nothing executed behind it. */
function classifyNetworkError(err: unknown): RpcOutcome {
  const codes: string[] = [];
  collectNetworkErrorCodes(err, codes, 0);
  if (codes.length > 0 && codes.every((code) => NOT_EXECUTED_NETWORK_CODES.has(code))) {
    if (codes.some((code) => code === 'ENOTFOUND' || code === 'EAI_AGAIN')) {
      return { kind: 'not-executed', reason: 'dns-failure' };
    }
    if (codes.includes('ECONNREFUSED')) return { kind: 'not-executed', reason: 'connection-refused' };
    if (codes.includes('UND_ERR_CONNECT_TIMEOUT')) return { kind: 'not-executed', reason: 'connect-timeout' };
    return { kind: 'not-executed', reason: 'network-unreachable' };
  }
  if (networkErrorMentionsRedirect(err, 0)) return { kind: 'unknown', reason: 'redirect-refused' };
  return { kind: 'unknown', reason: 'network-error' };
}

/** Stream-read a response body under MCP_RPC_RESPONSE_CAP_BYTES
 * (AUDIT1 F9 / AUDIT3 H4, mirroring verify's readCappedBody).
 * Null = over cap (body cancelled, nothing retained). The
 * declared content-length is checked first so an honest oversize
 * body is refused before a byte is buffered; the streaming count
 * catches a lying/absent header. */
async function readCappedResponseText(res: Response): Promise<string | null> {
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > MCP_RPC_RESPONSE_CAP_BYTES) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MCP_RPC_RESPONSE_CAP_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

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
      // AUDIT1 F3: secret header + credential body must never ride
      // a redirect (307/308 would replay both to the target origin).
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return classifyNetworkError(err);
  }
  if (
    res.status === 400 || res.status === 401 || res.status === 403 || res.status === 404
    || res.status === 413 || res.status === 429 || res.status === 501
  ) {
    // Validation refusal / secret mismatch / no such route / payload
    // too large / rate-limited / executor not wired (501 stub): the
    // worker refused before any MCP work ran. Body is never read —
    // cancel it so the socket is not pinned by an unread response.
    await res.body?.cancel().catch(() => undefined);
    return { kind: 'not-executed', reason: `http-${res.status}` };
  }
  if (res.status === 503) {
    // REAUDIT B3: the worker body budget answers 503
    // {errorCode:'BUSY'} after draining-and-discarding the body
    // before any handler ran — the job provably never executed,
    // so this is not-executed (local fallback, no circuit count
    // via recordRpcOutcome), mirroring verify. A bare wake-class
    // 503 (gateway, no BUSY code) stays unknown: it may have
    // reached the worker. Body read is capped like any response.
    let busy = false;
    try {
      const text = await readCappedResponseText(res);
      if (text !== null) {
        const parsed = JSON.parse(text) as unknown;
        busy = Boolean(
          parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          && (parsed as Record<string, unknown>).errorCode === 'BUSY',
        );
      }
    } catch { /* unparseable 503 body: wake-class, stays unknown */ }
    return busy
      ? { kind: 'not-executed', reason: 'worker-busy' }
      : { kind: 'unknown', reason: 'http-503' };
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return { kind: 'unknown', reason: `http-${res.status}` };
  }
  let text: string | null;
  try {
    text = await readCappedResponseText(res);
  } catch {
    return { kind: 'unknown', reason: 'bad-response' };
  }
  if (text === null) return { kind: 'unknown', reason: 'response-too-large' };
  let body: unknown;
  try {
    body = JSON.parse(text) as unknown;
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

/** Feed a POST outcome to the P15 circuit breaker and the awake
 * stamp. Job-level refusals from a live worker (400/413/429,
 * 503-BUSY body budget, ok:false envelope, notExecuted results)
 * do not count and keep
 * the stamp; auth/route/5xx/network failures count and clear it,
 * so the next RPC re-probes health instead of blind-POSTing
 * inside the 60 s window (AUDIT2 F5). A successful round-trip
 * re-stamps: the worker is provably awake right now. */
function recordRpcOutcome(cfg: WorkerConfig, outcome: RpcOutcome, nowMs: number): void {
  if (outcome.kind === 'response') {
    recordWorkerSuccess(cfg.baseUrl);
    stampWorkerAwake(cfg.baseUrl, nowMs);
    return;
  }
  if (outcome.kind === 'unknown') {
    clearWorkerAwakeStamp(cfg.baseUrl);
    recordWorkerFailure(cfg.baseUrl, outcome.reason, (m) => console.warn(m), nowMs);
    return;
  }
  if ([
    'http-401', 'http-403', 'http-404', 'http-501',
    'connection-refused', 'dns-failure', 'connect-timeout', 'network-unreachable',
  ].includes(outcome.reason)) {
    clearWorkerAwakeStamp(cfg.baseUrl);
    recordWorkerFailure(cfg.baseUrl, outcome.reason, (m) => console.warn(m), nowMs);
  }
}

interface PreparedRpc {
  cfg: WorkerConfig;
  request: McpRpcRequest;
  /** Declaration-cache key: uid::pairing::credHash::serverId. */
  cacheKey: string;
  /** Declaration-index key: uid::pairing::serverId (stale lookup
   * when credential resolution itself fails transiently). */
  indexKey: string;
  uid: string;
  pairingId: string;
}

/** Shared prelude: config + credentials + runtimeKey. Returns
 * 'local' when the worker is not configured (normal single-service
 * mode, no log), 'not-configured' when this user has no credentials
 * for the server (mirror local: stays down, no local spawn either),
 * 'resolver-error' when credential resolution itself failed
 * transiently (AUDIT2 F4: list serves bounded-stale declarations,
 * call falls back local — a revocation is 'not-configured', never
 * this), or the prepared request. */
async function prepareRpc(
  def: McpServerDef,
  uid: string,
  pairingId: string,
  op: 'list' | 'call',
  deps?: McpRemoteDeps,
): Promise<PreparedRpc | 'local' | 'not-configured' | 'resolver-error'> {
  const cfg = workerConfig(deps);
  if (!cfg) return 'local';
  const creds = await resolveMcpSpawnCredentials(def, uid, pairingId, deps);
  if (creds === 'resolver-error') return 'resolver-error';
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
    indexKey: `${uid}::${pairingId}::${def.id}`,
    uid,
    pairingId,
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

// --- Purge race guard (AUDIT1 F11) ------------------------------------
// Purges are fire-and-forget from the config-save / credential-
// change sites, so without ordering a slow purge could land AFTER
// the next turn respawned a fresh child (new credHash) and kill it
// (availability), or land mid-call and close the child under an
// executing tool (unknown outcome). Ordering, per scope
// (worker base + uid, worker base + pairing — an RPC registers
// under both, a purge under its one):
//   * a purge first drains RPCs already executing in its scope
//     (bounded: PURGE_DRAIN_MS, then it sends anyway — credential
//     retirement must not wait out a minutes-long call);
//   * an RPC that starts while a purge for its scope is pending
//     waits for that purge before POSTing (bounded:
//     PURGE_WAIT_MS), so its respawn happens after the close.
// Scope keys carry uid/pairing in memory only, never logged, and
// both maps clean up on settle. The caps bound the added latency;
// past a cap the pre-guard race returns for that one operation
// (availability only — credHash unreachability still covers the
// credential itself).
const PURGE_WAIT_MS = 30_000;
const PURGE_DRAIN_MS = 15_000;
const purgeChains = new Map<string, Promise<void>>();
interface RpcInFlightEntry {
  done: Promise<void>;
  /** True while this RPC is still waiting out a pending purge —
   * a purge drain must not wait for it (it will wait for the
   * purge), or the two would deadlock until the caps expire. */
  waitingForPurge: boolean;
}
const rpcInFlight = new Map<string, Set<RpcInFlightEntry>>();

function rpcScopeKeys(baseUrl: string, uid: string, pairingId: string): string[] {
  return [`${baseUrl}|u:${uid}`, `${baseUrl}|p:${pairingId}`];
}

function sleepMs(ms: number): Promise<void> {
  // Unref'd: a cap timer that loses its race must not hold the
  // process open for the rest of the cap.
  return new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });
}

/** Register this RPC in its scopes and wait out any pending purge
 * for them. Returns the release function (call in a finally). The
 * waitingForPurge flag flips only after a synchronous check finds
 * no pending purge, so a purge starting at any instant either is
 * waited out here or drains this RPC — never neither. */
async function beginRpcOrdering(
  scopeKeys: string[],
  deps?: McpRemoteDeps,
): Promise<() => void> {
  let settle!: () => void;
  const entry: RpcInFlightEntry = {
    done: new Promise<void>((resolve) => { settle = resolve; }),
    waitingForPurge: true,
  };
  for (const key of scopeKeys) {
    let set = rpcInFlight.get(key);
    if (!set) {
      set = new Set();
      rpcInFlight.set(key, set);
    }
    set.add(entry);
  }
  const waitCapMs = deps?.purgeWaitMs ?? PURGE_WAIT_MS;
  const deadline = Date.now() + waitCapMs;
  for (;;) {
    const pending = scopeKeys
      .map((key) => purgeChains.get(key))
      .filter((p): p is Promise<void> => p !== undefined);
    if (pending.length === 0) break;
    const left = deadline - Date.now();
    if (left <= 0) break;
    // A purge enqueued while we waited is picked up by the next
    // loop iteration's synchronous check.
    await Promise.race([Promise.allSettled(pending), sleepMs(left)]);
  }
  entry.waitingForPurge = false;
  return () => {
    for (const key of scopeKeys) {
      const set = rpcInFlight.get(key);
      if (set) {
        set.delete(entry);
        if (set.size === 0) rpcInFlight.delete(key);
      }
    }
    settle();
  };
}

/** Enqueue a purge body on its scope chain: purges for one scope
 * run in order, each draining executing RPCs (bounded) before it
 * sends. Never rejects. */
function enqueuePurge(
  scopeKey: string,
  deps: McpRemoteDeps | undefined,
  body: () => Promise<void>,
): Promise<void> {
  const previous = purgeChains.get(scopeKey) ?? Promise.resolve();
  const run = previous.then(async () => {
    const executing = [...(rpcInFlight.get(scopeKey) ?? [])]
      .filter((entry) => !entry.waitingForPurge);
    if (executing.length > 0) {
      await Promise.race([
        Promise.allSettled(executing.map((entry) => entry.done)),
        sleepMs(deps?.purgeDrainMs ?? PURGE_DRAIN_MS),
      ]);
    }
    await body();
  });
  const tracked: Promise<void> = run
    .catch(() => undefined)
    .finally(() => {
      if (purgeChains.get(scopeKey) === tracked) purgeChains.delete(scopeKey);
    });
  purgeChains.set(scopeKey, tracked);
  return tracked;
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
//
// Stale bound (AUDIT2 F4): the TTL below is the maximum staleness
// of a declaration list, measured from when it was listed — a hit
// refreshes LRU order only, never the TTL, so a listing cannot be
// served stale indefinitely under active use. Refresh happens
// sooner on any credential/config change (new credHash => miss,
// purge => dropped, revocation => [] before any cache read). The
// one stale serve past a failed refresh is resolver-error: when
// credential resolution itself throws transiently, the last
// listing for uid::pairing::server is served within the same TTL
// bound (declarations only — a call still needs live credentials)
// instead of vanishing the server's tools for the turn. The local
// manager's cache (client.ts) carries the same contract with its
// own TTL constant; both hand out copies, never the stored array
// (AUDIT3 L4: caller mutation must not poison other turns).
export const MCP_REMOTE_DECLARATION_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const DECLARATION_CACHE_MAX_ENTRIES = 64;
const declarationCache = new Map<string, { tools: McpListedTool[]; atMs: number }>();
/** uid::pairing::serverId -> cacheKey of the last listing, for the
 * resolver-error stale serve (the cacheKey itself needs the
 * credHash that failed to resolve). Bounded with the cache. */
const declarationIndex = new Map<string, string>();
/** Bumped by every purge: a list RPC in flight across a purge must
 * not re-cache the pre-purge listing when it lands. */
let declarationCacheGeneration = 0;

function declarationCacheGet(key: string, nowMs: number): McpListedTool[] | null {
  const hit = declarationCache.get(key);
  if (!hit) return null;
  if (nowMs - hit.atMs > MCP_REMOTE_DECLARATION_CACHE_TTL_MS) {
    declarationCache.delete(key);
    return null;
  }
  // LRU order refresh only — atMs (the stale bound) never moves.
  declarationCache.delete(key);
  declarationCache.set(key, hit);
  return cloneListedTools(hit.tools); // B06-L3
}

function declarationCachePut(
  key: string,
  indexKey: string,
  tools: McpListedTool[],
  nowMs: number,
): void {
  declarationCache.delete(key);
  declarationCache.set(key, { tools: cloneListedTools(tools), atMs: nowMs }); // B06-L3
  declarationIndex.delete(indexKey);
  declarationIndex.set(indexKey, key);
  while (declarationCache.size > DECLARATION_CACHE_MAX_ENTRIES) {
    const oldest = declarationCache.keys().next().value;
    if (oldest === undefined) break;
    declarationCache.delete(oldest);
    for (const [idx, cacheKey] of [...declarationIndex.entries()]) {
      if (cacheKey === oldest) declarationIndex.delete(idx);
    }
  }
  while (declarationIndex.size > DECLARATION_CACHE_MAX_ENTRIES) {
    const oldest = declarationIndex.keys().next().value;
    if (oldest === undefined) break;
    declarationIndex.delete(oldest);
  }
}

/** Last listing for uid::pairing::server within the TTL bound, or
 * null. Resolver-error path only — normal reads stay credHash-
 * keyed behind a successful credential resolution. */
function staleDeclarations(
  uid: string,
  pairingId: string,
  serverId: McpServerId,
  nowMs: number,
): McpListedTool[] | null {
  const indexKey = `${uid}::${pairingId}::${serverId}`;
  const cacheKey = declarationIndex.get(indexKey);
  if (!cacheKey) return null;
  const tools = declarationCacheGet(cacheKey, nowMs);
  if (!tools) declarationIndex.delete(indexKey);
  return tools;
}

/** Drop cached declarations for one uid and/or pairing (all when
 * neither given). Integration: call from the config-save and
 * GitHub credential-change purge sites alongside the local
 * manager close; hash-keying already covers credential changes,
 * this covers same-credential shape changes. Never logs keys. */
export function purgeRemoteMcpDeclarations(filter?: { uid?: string; pairingId?: string }): void {
  declarationCacheGeneration += 1;
  if (!filter?.uid && !filter?.pairingId) {
    declarationCache.clear();
    declarationIndex.clear();
    return;
  }
  for (const key of [...declarationCache.keys()]) {
    const [uid, pairingId] = key.split('::');
    if (filter.uid && uid !== filter.uid) continue;
    if (filter.pairingId && pairingId !== filter.pairingId) continue;
    declarationCache.delete(key);
  }
  for (const indexKey of [...declarationIndex.keys()]) {
    const [uid, pairingId] = indexKey.split('::');
    if (filter.uid && uid !== filter.uid) continue;
    if (filter.pairingId && pairingId !== filter.pairingId) continue;
    declarationIndex.delete(indexKey);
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
  if (prepared === 'resolver-error') {
    // AUDIT2 F4: transient credential-resolution failure — serve
    // the last listing within its TTL bound instead of vanishing
    // the server's tools; no listing cached => local path (its
    // warm child/cache may still serve). A revocation reads as
    // 'not-configured' above and never reaches this stale serve.
    const stale = staleDeclarations(uid, pairingId, def.id, now());
    if (stale) {
      console.warn(`[mcp-rpc] credential resolution failed server=${def.id} — serving cached declarations within TTL`);
      return stale;
    }
    logFallback(def.id, 'list', 'resolver-error');
    return localManager.listTools(def, uid, pairingId);
  }
  const cached = declarationCacheGet(prepared.cacheKey, now());
  if (cached) return cached;
  // Purge race guard: wait out a pending purge for this uid/
  // pairing, and register so a later purge drains this RPC
  // before closing children under it.
  const releaseRpc = await beginRpcOrdering(
    rpcScopeKeys(prepared.cfg.baseUrl, uid, pairingId), deps,
  );
  try {
    return await listViaWorker(prepared, def, uid, pairingId, localManager, deps);
  } finally {
    releaseRpc();
  }
}

async function listViaWorker(
  prepared: PreparedRpc,
  def: McpServerDef,
  uid: string,
  pairingId: string,
  localManager: McpClientManager,
  deps?: McpRemoteDeps,
): Promise<McpListedTool[]> {
  const now = deps?.now ?? Date.now;
  const generationAtStart = declarationCacheGeneration;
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
    && !(def.id === 'supabase' && !(prepared.request.spawnArgs ?? []).includes('--read-only'))
    // A purge landed while this list was in flight: the listing
    // predates the credential/config change — serve it to this
    // caller, but do not re-cache it past the purge.
    && declarationCacheGeneration === generationAtStart;
  if (cacheable) declarationCachePut(prepared.cacheKey, prepared.indexKey, tools, now());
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
  opts?: { writesAllowed?: boolean; gateProof?: { repoAllowlistChecked: boolean; keyMaterialScanDone: boolean } },
): Promise<McpCallResult> {
  const prepared = await prepareRpc(def, uid, pairingId, 'call', deps);
  if (prepared === 'local') return localManager.callTool(def, toolName, args, uid, pairingId);
  if (prepared === 'not-configured') {
    return { ok: false, error: `MCP server ${def.id} is not configured for this user.` };
  }
  if (prepared === 'resolver-error') {
    // AUDIT2 F4: no credentials could be resolved for the worker
    // spawn, but nothing executed anywhere — the local manager's
    // warm child (if any) may still serve, exactly as it would
    // have without the worker split.
    logFallback(def.id, 'call', 'resolver-error');
    return localManager.callTool(def, toolName, args, uid, pairingId);
  }
  const releaseRpc = await beginRpcOrdering(
    rpcScopeKeys(prepared.cfg.baseUrl, uid, pairingId), deps,
  );
  try {
    return await callViaWorker(prepared, def, toolName, args, uid, pairingId, localManager, deps, opts);
  } finally {
    releaseRpc();
  }
}

async function callViaWorker(
  prepared: PreparedRpc,
  def: McpServerDef,
  toolName: string,
  args: Record<string, unknown>,
  uid: string,
  pairingId: string,
  localManager: McpClientManager,
  deps?: McpRemoteDeps,
  opts?: { writesAllowed?: boolean; gateProof?: { repoAllowlistChecked: boolean; keyMaterialScanDone: boolean } },
): Promise<McpCallResult> {
  const wake = await wakeWorker(prepared.cfg, deps);
  if (wake !== 'awake') {
    logFallback(def.id, 'call', wake);
    return localManager.callTool(def, toolName, args, uid, pairingId);
  }
  const outcome = await postMcpRpc(
    prepared.cfg,
    '/internal/mcp/call',
    { ...prepared.request, tool: toolName, args, ...(opts?.writesAllowed ? { writesAllowed: true } : {}), ...(opts?.gateProof ? { gateProof: opts.gateProof } : {}) },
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

/** Fire-and-forget purge RPC (P12 \u00a73): ask the worker to close
 * MCP children for one pairing (optionally one server) after a
 * credential/config change API-side. Tolerates every failure \u2014
 * an unreachable worker's children are unreachable-by-hash and
 * idle-evict. Call sites: server.ts GitHub credential change
 * (pairing) and configRoutes config-save (uid, below). Never
 * throws, never logs the pairing/uid or secret.
 *
 * Ordering (AUDIT1 F11): the purge is enqueued on its scope chain
 * (see purge race guard) \u2014 it drains executing RPCs for the
 * pairing/uid (bounded) before sending, and RPCs starting after
 * it wait for it, so a late purge cannot kill a freshly respawned
 * child or close one under an executing call. The declaration
 * cache purge itself is immediate and synchronous. */
export async function purgeWorkerMcp(
  pairingId: string,
  serverId?: McpServerId,
  deps?: McpRemoteDeps,
): Promise<void> {
  if (!pairingId) return;
  purgeRemoteMcpDeclarations({ pairingId });
  const cfg = workerConfig(deps);
  if (!cfg) return;
  await enqueuePurge(`${cfg.baseUrl}|p:${pairingId}`, deps, () => purgeWorkerMcpBody(
    cfg, { pairingId, ...(serverId ? { serverId } : {}) }, deps,
  ));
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
  const cfg = workerConfig(deps);
  if (!cfg) return;
  await enqueuePurge(`${cfg.baseUrl}|u:${uid}`, deps, () => purgeWorkerMcpBody(
    cfg, { uid, ...(serverId ? { serverId } : {}) }, deps,
  ));
}

async function purgeWorkerMcpBody(
  cfg: WorkerConfig,
  body: { pairingId?: string; uid?: string; serverId?: McpServerId },
  deps?: McpRemoteDeps,
): Promise<void> {
  try {
    // P15 preflight + AUDIT1 F8: never send the secret to a base
    // this process has not seen prove role=worker, and never wake
    // a sleeping worker just to purge (free-hours) \u2014 the old
    // probe did exactly that despite its comment. Only a worker
    // known awake (health/RPC success inside the 60 s window)
    // receives the close POST; otherwise the children are
    // unreachable-by-credHash and idle-evict (180 s sweep once the
    // worker next wakes).
    const nowMs = (deps?.now ?? Date.now)();
    if (!isWorkerVerified(cfg.baseUrl) || !workerKnownAwake(cfg.baseUrl, nowMs)) {
      console.warn('[mcp-rpc] worker purge skipped (worker not known awake) \u2014 children idle-evict');
      return;
    }
    const fetchFn = deps?.fetchFn ?? fetch;
    const res = await fetchFn(`${cfg.baseUrl}/internal/mcp/close`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-worker-secret': cfg.secret },
      body: JSON.stringify(body),
      // AUDIT1 F3: secret header must never ride a redirect.
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    // Consume/cancel the body either way (AUDIT1 F3): an unread
    // response pins the socket until GC.
    await res.body?.cancel().catch(() => undefined);
    if (res.ok) {
      stampWorkerAwake(cfg.baseUrl, (deps?.now ?? Date.now)());
    } else if (res.status !== 404 && res.status !== 501) {
      console.warn(`[mcp-rpc] worker purge refused status=${res.status}`);
    }
  } catch {
    console.warn('[mcp-rpc] worker purge unreachable \u2014 children idle-evict');
  }
}
