// Worker internal API — RAM/two-service Wave 2 S05 (worker core).
//
// Contract: ~/workspace/wba-ram-findings/DESIGN-two-service.md
//
// One repo deploys as two Render services. SERVICE_ROLE selects the
// surface this process exposes:
//   - 'all'    (default) — today's single service: full API + frontend.
//   - 'api'              — full API + frontend; verify/MCP execution is
//                          delegated to the worker over HTTP (S06/S07).
//   - 'worker'           — ONLY the internal routes below. No /api, no
//                          static/frontend, no auth endpoints, no
//                          Firebase/key-pool/catalog/MCP boot. The
//                          worker is stateless and secret-free at rest:
//                          the only secret it holds is the shared
//                          WORKER_SHARED_SECRET that authenticates the
//                          API service to it.
//
// Internal surface (worker role only; 404 in api/all role):
//   GET  /internal/health    unauthenticated, {ok:true, role:"worker"}
//   POST /internal/verify    x-worker-secret required
//   POST /internal/mcp/list  x-worker-secret required
//   POST /internal/mcp/call  x-worker-secret required
//   POST /internal/mcp/close x-worker-secret required (purge RPC)
// Everything else in worker role is 404 (see createWorkerApp).
//
// S05 ships the gate, not the executors: verify/MCP handlers default to
// a 501 {error:'not-wired'} stub. wireExecutors.ts wires the real
// S06/S07 executors via registerVerifyHandler / registerMcpHandler /
// registerMcpCloseHandler at worker boot (P05); an unwired worker
// answering 501 is the forgotten-wiring tripwire, never silent. Validation
// (allowlists, caps, path traversal) runs HERE, before any handler, so
// a wired executor can trust the shape it receives — the worker still
// re-validates even though only the secret-authenticated API can call
// it (design invariant 6: defense in depth).
//
// Security invariants held by this module:
//   1. Secret compared in constant time (timingSafeSecretEqual),
//      length-safe: both sides are SHA-256 hashed first, so
//      crypto.timingSafeEqual always sees equal-length digests and
//      neither content nor length leaks through an early return.
//   2. Fail closed: no WORKER_SHARED_SECRET configured, a
//      whitespace-only value, or one shorter than 32 chars => every
//      POST is 401 and a loud boot error is logged (health still
//      answers so the platform health check can distinguish "up but
//      unconfigured" from "down").
//   3. Auth runs BEFORE body parsing, so an unauthenticated caller
//      cannot make the worker buffer/parse a 34 MB body.
//   4. Body caps: verify ≤34 MB JSON, MCP ≤2 MB JSON (413 beyond),
//      plus a global in-flight body byte/count budget (503 BUSY
//      before buffering past it — AUDIT3 H2).
//   5. No CORS headers on internal routes, ever.
//   6. Logs carry method/path/status only — never headers, bodies,
//      env credentials or args. Error text AND success results
//      (verify stdout/stderr, MCP result text) are scrubbed of the
//      shared secret, per-call MCP env values and key-shaped
//      material before they are logged or returned. The secret
//      itself is never logged or returned.
//   8. The rate brake never trusts client-supplied X-Forwarded-For:
//      it keys on the socket address (or, only when trust-proxy is
//      explicitly configured for Render, the proxy-appended LAST
//      XFF entry), the bucket map is size-bounded with eviction,
//      and a global failed-auth brake throttles secret guessing
//      without locking out the legitimate secret holder.
//   7. Unknown SERVICE_ROLE values throw at boot instead of silently
//      defaulting to 'all' (a typo on the worker must not expose the
//      full API surface).

import crypto from 'node:crypto';
import express from 'express';
import type { Express, NextFunction, Request, RequestHandler, Response } from 'express';
import { scrubKeyMaterial } from '../agent/keyScrub.ts';
import { SlidingWindowBuckets } from '../agent/auditPass1Guards.ts';
import { workerHealthProof } from './workerClient.ts';

export type ServiceRole = 'api' | 'worker' | 'all';

/** Resolve SERVICE_ROLE. Unset/empty => 'all' (today's behaviour,
 * Termux/localhost unchanged). Case/whitespace tolerant. Anything else
 * throws — fail closed, never guess a wider surface. */
export function resolveServiceRole(env: NodeJS.ProcessEnv = process.env): ServiceRole {
  const raw = (env.SERVICE_ROLE ?? '').trim().toLowerCase();
  if (raw === '' || raw === 'all') return 'all';
  if (raw === 'api' || raw === 'worker') return raw;
  // Fixed message: never echo the value (log forging / an operator
  // pasting a secret into the wrong var must not land in logs).
  throw new Error('Invalid SERVICE_ROLE — expected api, worker or all.');
}

/** Verify job kinds the worker will ever run (design allowlist). */
export const VERIFY_KINDS = ['tsc', 'build', 'test', 'script'] as const;
export type VerifyKind = (typeof VERIFY_KINDS)[number];

/** MCP server ids the worker will ever spawn. Mirrors KNOWN_SERVER_IDS
 * in server/mcp/registry.ts — duplicated as literals so this module
 * does not pull the MCP server defs (and their credential hooks) into
 * the worker-core import graph. Keep the two lists in sync. */
export const MCP_SERVER_IDS = [
  'github',
  'supabase',
  'context7',
  'sequential-thinking',
  'stripe',
  'sentry',
  'search-console',
  'railway',
] as const;
export type WorkerMcpServerId = (typeof MCP_SERVER_IDS)[number];

/** 24 MiB raw collect cap -> 32 MiB base64 + JSON overhead (AUDIT3
 * M2 alignment: the old 32 MiB body cap 413'd every payload the
 * collector was allowed to build above ~24 MiB raw). */
export const VERIFY_BODY_LIMIT_BYTES = 34 * 1024 * 1024;
export const MCP_BODY_LIMIT_BYTES = 2 * 1024 * 1024;
/** AUDIT3 H2 / AUDIT1 F4: global in-flight body budget. Bodies are
 * buffered+parsed BEFORE queue admission, so without this N
 * concurrent authenticated POSTs each pin up to the route cap on
 * the 512 MB worker before any BUSY rejection can happen. The
 * budget admits one max verify body plus MCP bodies; excess is
 * drained-and-discarded (never buffered) and answered 503 BUSY.
 * Reservation is released once parsing finishes — retained payloads
 * after that are bounded by the executor queue byte budget. */
export const WORKER_BODY_INFLIGHT_MAX_BYTES = 40 * 1024 * 1024;
export const WORKER_BODY_INFLIGHT_MAX_COUNT = 16;
export const VERIFY_MAX_FILES = 2000;

/** Minimum shared-secret length (P02 M1). A short secret on a public
 * worker URL is online-guessable; below this the worker treats the
 * secret as unconfigured and fails closed. */
export const WORKER_SECRET_MIN_LENGTH = 32;

/** Resolve the effective shared secret: surrounding whitespace is
 * stripped (Node trims header OWS, so a padded secret could never
 * match verbatim), and unset / whitespace-only / shorter than
 * WORKER_SECRET_MIN_LENGTH all resolve to undefined (unconfigured,
 * fail closed). */
export function resolveWorkerSecret(raw: string | undefined | null): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed.length >= WORKER_SECRET_MIN_LENGTH ? trimmed : undefined;
}

/** B06-M5: the unauthenticated health HMAC is an offline verifier for
 * the worker secret, so a human passphrase can be dictionary-attacked
 * from one captured proof. Length alone is not entropy: flag secrets
 * that do not look like >=32 random bytes (64 hex / 43+ base64 chars,
 * or a long mixed-class string with many distinct characters). The
 * boot path warns loudly; it does not refuse (refusing would brick a
 * deployed pair whose secret is merely weak — rotate instead). */
export function workerSecretLooksLowEntropy(secret: string): boolean {
  const s = secret.trim();
  // C06-L2: distinct-char + repetition checks on EVERY branch —
  // 'aaaa…' and repeated '0123456789abcdef' used to pass as random hex.
  const distinct = new Set(s).size;
  const repeatedBlock = /^(.{2,16})\1{3,}$/.test(s);
  if (repeatedBlock) return true;
  if (/^[0-9a-fA-F]{64,}$/.test(s)) return distinct < 12;
  if (/^[A-Za-z0-9+/=_-]{43,}$/.test(s) && distinct >= 24) return false;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((re) => re.test(s)).length;
  if (s.length >= 48 && classes >= 3 && distinct >= 24) return false;
  return true;
}

/** Constant-time, length-safe secret comparison. Hashing both sides
 * first means timingSafeEqual always compares 32-byte digests: no
 * length leak, no early-exit content leak. An unset, whitespace-only
 * or too-short expected secret never matches (fail closed), and
 * neither does an empty provided value. */
export function timingSafeSecretEqual(provided: unknown, expected: string | undefined | null): boolean {
  if (typeof provided !== 'string' || provided.length === 0) return false;
  const effective = resolveWorkerSecret(expected);
  if (!effective) return false;
  const providedDigest = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const expectedDigest = crypto.createHash('sha256').update(effective, 'utf8').digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}

function scrubText(
  text: string,
  secret: string | undefined | null,
  extraLiterals: readonly string[],
  cap: number | null,
): string {
  let out = text || '';
  // Literal removal first (secret, then per-call env credential
  // values — only values long enough to be credentials, so a flag
  // value like "true" is not scrubbed out of ordinary output).
  const literals = [secret ?? '', ...extraLiterals]
    .filter((v) => typeof v === 'string' && v.length >= 12)
    .sort((a, b) => b.length - a.length);
  for (const literal of literals) out = out.split(literal).join('[secret-redacted]');
  out = scrubKeyMaterial(out);
  return cap !== null && out.length > cap ? `${out.slice(0, cap)}…` : out;
}

/** Scrub error/log text: literal secret + per-call env values +
 * key-shaped material, capped at 500 chars. */
export function scrubWorkerText(
  text: string,
  secret?: string | null,
  extraLiterals: readonly string[] = [],
): string {
  return scrubText(text, secret, extraLiterals, 500);
}

/** Scrub success-result text (verify stdout/stderr, MCP results —
 * P02 M3). Same redaction as errors but NO 500-char cap: build
 * output is legitimately long and the executor already caps it. */
export function scrubWorkerResultText(
  text: string,
  secret?: string | null,
  extraLiterals: readonly string[] = [],
): string {
  return scrubText(text, secret, extraLiterals, 2_000_000); // B23-L5: never scrub unbounded text
}

/** Deep-scrub every string in a handler result (objects, arrays,
 * keys) before it is returned. Bounded depth/node count so a
 * pathological result cannot make scrubbing itself a DoS; anything
 * beyond the bound is replaced, never returned raw. */
export function scrubWorkerResult(
  value: unknown,
  secret?: string | null,
  extraLiterals: readonly string[] = [],
): unknown {
  let nodes = 0;
  const walk = (v: unknown, depth: number): unknown => {
    nodes += 1;
    if (nodes > 100_000 || depth > 64) return '[truncated]';
    if (typeof v === 'string') return scrubWorkerResultText(v, secret, extraLiterals);
    if (Array.isArray(v)) return v.map((item) => walk(item, depth + 1));
    if (typeof v === 'object' && v !== null) {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        out[scrubWorkerResultText(k, secret, extraLiterals)] = walk(val, depth + 1);
      }
      return out;
    }
    return v;
  };
  return walk(value, 0);
}

/** Status a handler asked for via a thrown duck-typed {status}
 * error (P05 wiring maps validation->400, busy->503), else 500.
 * Duck-typed so this module never imports the executors. */
export function handlerErrorStatus(err: unknown): number {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 600
    ? status
    : 500;
}

/** Machine-readable error code a handler attached to a thrown
 * {status, errorCode} error (P05 wiring: BUSY / VERIFY_VALIDATION /
 * ABORTED), so the API client can tell a queue-full 503 from a
 * wake-class 503. Shape-pinned; anything else is dropped. */
export function handlerErrorCode(err: unknown): string | undefined {
  const code = (err as { errorCode?: unknown } | null)?.errorCode;
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : undefined;
}

// ---------------------------------------------------------------------------
// Executor handler hooks (S06 wires verify, S07 wires MCP)
// ---------------------------------------------------------------------------

export interface VerifyFileInput {
  path: string;
  contentB64: string;
}

export interface VerifyRequestBody {
  /** Client-generated idempotency key (S06 dedupe). Absent stays
   * absent; dropping it would silently disable dedupe. */
  jobId?: string;
  kind: VerifyKind;
  files: VerifyFileInput[];
  script?: string;
  timeoutMs?: number;
  /** kind==='tsc' without tsconfig.json: project-relative files to
   * check (S06). Absent stays absent — never defaulted. */
  tsFiles?: string[];
}

export interface VerifyResultBody {
  exitCode: number;
  stdout?: string;
  stderr?: string;
  stdoutCapped: string;
  stderrCapped: string;
  durationMs: number;
  timedOut?: boolean;
  command?: string;
  errorCode?: string;
  /** AUDIT2 F1 advisory fidelity-drop reasons (pass-through). */
  advisory?: string[];
  envStubbed?: boolean;
  deps?: string;
}

export type VerifyHandler = (
  body: VerifyRequestBody,
  /** Aborts when the API client disconnects mid-job (S06 kills the
   * verify tree instead of running it to completion pointlessly). */
  signal?: AbortSignal,
) => Promise<VerifyResultBody>;

export interface McpRequestBody {
  serverId: WorkerMcpServerId;
  /** Opaque per-user runtime key (includes uid/pairing API-side, so
   * MCP children are never shared across users). Never logged. */
  runtimeKey: string;
  /** Per-call spawn-env credentials. Used for spawn env only, never
   * persisted or logged. */
  env: Record<string, string>;
  /** Per-server spawn flags (supabase --project-ref/--read-only,
   * sentry --skills inspect). Absent stays absent (S07 fail-safe
   * forces read-only); explicit [] means the API resolved writes-on.
   * The worker re-validates per server. */
  spawnArgs?: string[];
  tool?: string;
  args?: unknown;
  /** A06-M5: API-side write gates passed for this call. Worker
   * refuses write tools without it (defense in depth). */
  writesAllowed?: boolean;
  gateProof?: { repoAllowlistChecked: boolean; keyMaterialScanDone: boolean };
}

export type McpOperation = 'list' | 'call';
export type McpHandler = (op: McpOperation, body: McpRequestBody) => Promise<unknown>;

/** Purge RPC body (P12 §3): close worker MCP children for one
 * pairing and/or one uid (config-save is uid-scoped), optionally
 * one server. At least one of pairingId/uid is required. */
export interface McpCloseRequestBody {
  pairingId?: string;
  uid?: string;
  serverId?: WorkerMcpServerId;
}

export type McpCloseHandler = (body: McpCloseRequestBody) => Promise<unknown>;

let verifyHandler: VerifyHandler | null = null;
let mcpHandler: McpHandler | null = null;
let mcpCloseHandler: McpCloseHandler | null = null;

/** S06 hook: install the real verify executor. Pass null to unwire
 * (routes fall back to the 501 stub). Returns the previous handler. */
export function registerVerifyHandler(handler: VerifyHandler | null): VerifyHandler | null {
  const previous = verifyHandler;
  verifyHandler = handler;
  return previous;
}

/** S07 hook: install the real MCP executor (list + call). Pass null
 * to unwire. Returns the previous handler. */
export function registerMcpHandler(handler: McpHandler | null): McpHandler | null {
  const previous = mcpHandler;
  mcpHandler = handler;
  return previous;
}

/** P12 purge hook: install the MCP close executor. Pass null to
 * unwire (route falls back to the 501 stub). Returns previous. */
export function registerMcpCloseHandler(handler: McpCloseHandler | null): McpCloseHandler | null {
  const previous = mcpCloseHandler;
  mcpCloseHandler = handler;
  return previous;
}

// ---------------------------------------------------------------------------
// Validation (runs before any handler; shape is trustworthy afterwards)
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A verify file path must stay inside the job's tmp dir: relative,
 * no `..` segment, no absolute/drive form, no backslash or NUL tricks.
 * S06 re-checks at write time; refusing here keeps the stub honest. */
function isSafeRelativePath(p: unknown): p is string {
  if (typeof p !== 'string' || p.length === 0 || p.length > 1024) return false;
  if (p.includes('\0') || p.includes('\\')) return false;
  if (p.startsWith('/') || /^[A-Za-z]:/.test(p)) return false;
  return p.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

type Validation<T> = { ok: true; body: T } | { ok: false; error: string };

export function validateVerifyBody(value: unknown): Validation<VerifyRequestBody> {
  if (!isRecord(value)) return { ok: false, error: 'Body must be a JSON object.' };
  if (typeof value.kind !== 'string' || !(VERIFY_KINDS as readonly string[]).includes(value.kind)) {
    return { ok: false, error: 'Unknown verify kind.' };
  }
  if (!Array.isArray(value.files)) return { ok: false, error: 'files must be an array.' };
  if (value.files.length > VERIFY_MAX_FILES) return { ok: false, error: 'Too many files.' };
  const files: VerifyFileInput[] = [];
  for (const entry of value.files) {
    if (!isRecord(entry) || !isSafeRelativePath(entry.path) || typeof entry.contentB64 !== 'string') {
      return { ok: false, error: 'Invalid file entry.' };
    }
    files.push({ path: entry.path, contentB64: entry.contentB64 });
  }
  const body: VerifyRequestBody = { kind: value.kind as VerifyKind, files };
  if (value.jobId !== undefined) {
    if (typeof value.jobId !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(value.jobId)) {
      return { ok: false, error: 'Invalid jobId.' };
    }
    body.jobId = value.jobId;
  }
  if (value.script !== undefined) {
    // Allowlist, not length-only (P02 M2): a package.json script name
    // is [A-Za-z0-9:_-]; shell metacharacters, paths, whitespace and
    // newlines can never be a script name, so refuse them here even
    // though the executor must also never shell-interpolate it.
    if (typeof value.script !== 'string' || !/^[A-Za-z0-9:_-]{1,64}$/.test(value.script)) {
      return { ok: false, error: 'Invalid script.' };
    }
    body.script = value.script;
  }
  if (value.tsFiles !== undefined) {
    if (!Array.isArray(value.tsFiles) || value.tsFiles.length > VERIFY_MAX_FILES
      || !value.tsFiles.every((f) => isSafeRelativePath(f))) {
      return { ok: false, error: 'Invalid tsFiles.' };
    }
    body.tsFiles = value.tsFiles as string[];
  }
  if (value.timeoutMs !== undefined) {
    if (typeof value.timeoutMs !== 'number' || !Number.isFinite(value.timeoutMs)
      || value.timeoutMs <= 0 || value.timeoutMs > 300_000) { // A06-L6 aligned with executor clamp
      return { ok: false, error: 'Invalid timeoutMs.' };
    }
    body.timeoutMs = value.timeoutMs;
  }
  return { ok: true, body };
}

/** MCP env keys that must never reach a spawn env (P02 M2): loader /
 * runtime injection (LD_*, DYLD_*, NODE_*), search-path hijacks
 * (PATH, PYTHONPATH, ...), shell startup hooks, git command hooks,
 * and this worker's own configuration. Everything else must still
 * match the uppercase credential-key pattern in validateMcpBody. */
const DANGEROUS_MCP_ENV_PREFIXES = [
  'LD_', 'DYLD_', 'NODE_', 'GIT_', 'NPM_', 'COREPACK_', 'ELECTRON_',
  'PYTHON', 'RUBY', 'PERL', 'JAVA_', 'JDK_', 'OPENSSL_', 'SSL_',
] as const;
const DANGEROUS_MCP_ENV_KEYS = new Set([
  'PATH', 'HOME', 'SHELL', 'USER', 'LOGNAME', 'TMPDIR', 'TEMP', 'TMP',
  'BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS', 'IFS', 'PS1', 'PS4',
  'GCONV_PATH', 'LOCPATH', 'HOSTALIASES', 'NLSPATH', 'TZDIR',
  'WORKER_SHARED_SECRET', 'SERVICE_ROLE', 'WORKER_URL',
  'KEY_POOL_ENCRYPTION_KEY', 'BROWSER_PROFILE_ENCRYPTION_KEY', 'FIREBASE_SERVICE_ACCOUNT_JSON',
]);

export function isDangerousMcpEnvKey(name: string): boolean {
  return DANGEROUS_MCP_ENV_KEYS.has(name)
    || DANGEROUS_MCP_ENV_PREFIXES.some((prefix) => name.startsWith(prefix));
}

export function validateMcpBody(value: unknown, op: McpOperation): Validation<McpRequestBody> {
  if (!isRecord(value)) return { ok: false, error: 'Body must be a JSON object.' };
  if (typeof value.serverId !== 'string' || !(MCP_SERVER_IDS as readonly string[]).includes(value.serverId)) {
    return { ok: false, error: 'Unknown MCP server.' };
  }
  if (typeof value.runtimeKey !== 'string' || value.runtimeKey.length === 0 || value.runtimeKey.length > 512) {
    return { ok: false, error: 'Invalid runtimeKey.' };
  }
  const env: Record<string, string> = {};
  if (value.env !== undefined) {
    if (!isRecord(value.env)) return { ok: false, error: 'Invalid env.' };
    const entries = Object.entries(value.env);
    if (entries.length > 64) return { ok: false, error: 'Invalid env.' };
    for (const [name, val] of entries) {
      // Known MCP credential keys are uppercase (SUPABASE_ACCESS_TOKEN,
      // GITHUB_PERSONAL_ACCESS_TOKEN, ...). Lowercase/mixed keys,
      // __proto__-style names and dangerous keys are refused outright
      // rather than dropped, so a misbehaving caller fails loudly.
      if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(name) || isDangerousMcpEnvKey(name)
        || typeof val !== 'string' || val.length > MCP_MAX_ENV_VALUE_CHARS || val.includes('\0')) {
        return { ok: false, error: 'Invalid env.' };
      }
      env[name] = val;
    }
  }
  const body: McpRequestBody = {
    serverId: value.serverId as WorkerMcpServerId,
    runtimeKey: value.runtimeKey,
    env,
  };
  if (value.spawnArgs !== undefined) {
    if (!Array.isArray(value.spawnArgs) || value.spawnArgs.length > 16
      || !value.spawnArgs.every((a) => typeof a === 'string' && a.length <= 256 && !a.includes('\0'))) {
      return { ok: false, error: 'Invalid spawnArgs.' };
    }
    // Preserve absent-vs-[] exactly (see McpRequestBody.spawnArgs).
    body.spawnArgs = value.spawnArgs as string[];
  }
  if (op === 'call') {
    if (typeof value.tool !== 'string' || value.tool.length === 0 || value.tool.length > MCP_MAX_TOOL_NAME_CHARS) {
      return { ok: false, error: 'Invalid tool.' };
    }
    body.tool = value.tool;
    if (value.args !== undefined) body.args = value.args;
    if (value.writesAllowed !== undefined) {
      if (typeof value.writesAllowed !== 'boolean') return { ok: false, error: 'Invalid writesAllowed.' };
      body.writesAllowed = value.writesAllowed;
    }
    if (value.gateProof !== undefined) {
      const gp = value.gateProof as Record<string, unknown>;
      if (!gp || typeof gp !== 'object' || typeof gp.repoAllowlistChecked !== 'boolean' || typeof gp.keyMaterialScanDone !== 'boolean') {
        return { ok: false, error: 'Invalid gateProof.' };
      }
      body.gateProof = { repoAllowlistChecked: gp.repoAllowlistChecked, keyMaterialScanDone: gp.keyMaterialScanDone };
    }
  }
  return { ok: true, body };
}

const MCP_CLOSE_SEGMENT = /^[A-Za-z0-9._-]{1,128}$/;

export function validateMcpCloseBody(value: unknown): Validation<McpCloseRequestBody> {
  if (!isRecord(value)) return { ok: false, error: 'Body must be a JSON object.' };
  const body: McpCloseRequestBody = {};
  if (value.pairingId !== undefined) {
    if (typeof value.pairingId !== 'string' || !MCP_CLOSE_SEGMENT.test(value.pairingId)) {
      return { ok: false, error: 'Invalid pairingId.' };
    }
    body.pairingId = value.pairingId;
  }
  if (value.uid !== undefined) {
    if (typeof value.uid !== 'string' || !MCP_CLOSE_SEGMENT.test(value.uid)) {
      return { ok: false, error: 'Invalid uid.' };
    }
    body.uid = value.uid;
  }
  if (!body.pairingId && !body.uid) {
    return { ok: false, error: 'pairingId or uid is required.' };
  }
  if (value.serverId !== undefined) {
    if (typeof value.serverId !== 'string' || !(MCP_SERVER_IDS as readonly string[]).includes(value.serverId)) {
      return { ok: false, error: 'Unknown MCP server.' };
    }
    body.serverId = value.serverId as WorkerMcpServerId;
  }
  return { ok: true, body };
}

// ---------------------------------------------------------------------------
// Route registration
// ---------------------------------------------------------------------------

export interface InternalRoutesOptions {
  role?: ServiceRole;
  /** Defaults to process.env.WORKER_SHARED_SECRET. Never logged.
   * Unset/whitespace-only/<32 chars = unconfigured (fail closed). */
  secret?: string;
  /** Explicitly trust the proxy-appended LAST X-Forwarded-For entry
   * as the rate-brake key (Render deployment). Default: env
   * WORKER_TRUST_PROXY in {1,true,render,yes}, else false — the
   * brake then keys on the socket address and client-supplied XFF
   * is ignored entirely. */
  trustProxy?: boolean;
  /** Injectable for tests; receives already-scrubbed lines. */
  logger?: (line: string) => void;
}

// Rate sanity (design): generous fixed window on the POST routes —
// the only legitimate caller is the API service, so this is a
// runaway/abuse brake, not a quota. Health is exempt (platform
// health checks + API wake pings).
//
// P02 M1: the brake must not be spoofable. Client-supplied
// X-Forwarded-For is ignored unless trust-proxy is explicitly
// configured, and even then only the LAST entry (appended by the
// Render proxy, after any client-supplied entries) is used. The
// authenticated brake keys per socket/trusted-address; failed auth
// additionally feeds a GLOBAL brake so rotating spoofed addresses
// cannot reset the guessing budget. The bucket map is hard-bounded
// with expiry + LRU eviction (no unauthenticated memory DoS).
export const WORKER_RATE_MAX = 300;
export const WORKER_HEALTH_RATE_MAX = 300;
export const MCP_MAX_ENV_VALUE_CHARS = 16_384;
export const MCP_MAX_TOOL_NAME_CHARS = 256;
export const WORKER_FAILED_AUTH_MAX = 100;
export const WORKER_RATE_MAX_BUCKETS = 1000;
const RATE_WINDOW_MS = 60_000;

function resolveTrustProxy(opts: InternalRoutesOptions): boolean {
  if (opts.trustProxy !== undefined) return opts.trustProxy;
  const raw = (process.env.WORKER_TRUST_PROXY ?? '').trim().toLowerCase();
  if (raw === '0' || raw === 'false' || raw === 'no') return false;
  if (raw === '1' || raw === 'true' || raw === 'render' || raw === 'yes') return true;
  // A06-L5: on Render the proxy is always in front; without trust
  // every legitimate caller shares one socket bucket. Last-XFF only.
  return Boolean(process.env.RENDER || process.env.RENDER_SERVICE_ID);
}

/** Rate-brake key: socket address by default; with explicit
 * trust-proxy, the proxy-appended last XFF entry if it looks like
 * an IP, else the socket address. Never req.ip, never the first
 * (client-controlled) XFF entry. */
function rateKey(req: Request, trustProxy: boolean): string {
  const socket = req.socket?.remoteAddress || 'unknown';
  if (!trustProxy) return `sock:${socket}`;
  const xff = req.headers['x-forwarded-for'];
  const raw = Array.isArray(xff) ? xff.join(',') : xff;
  if (typeof raw === 'string' && raw.length > 0) {
    const last = raw.split(',').pop()?.trim() ?? '';
    if (/^[0-9A-Fa-f:.]{2,64}$/.test(last) && /[0-9]/.test(last)) return `xff:${last}`;
  }
  return `sock:${socket}`;
}

/** In-flight body reservations (H2), module-global across routes:
 * the budget protects the process, not one route. */
let bodyInFlightBytes = 0;
let bodyInFlightCount = 0;

/** Test hook: current in-flight body reservation shape. */
export function bodyInFlightForTests(): { bytes: number; count: number } {
  return { bytes: bodyInFlightBytes, count: bodyInFlightCount };
}

/** JSON body parser with a hard byte cap. Hand-rolled instead of
 * express.json for one reason: body-parser destroys the socket when
 * the limit trips, so the API service sees ECONNRESET instead of a
 * clean 413 it can log/fall back on. This parser stops BUFFERING at
 * the cap but keeps draining (discarding) to end-of-body, then
 * answers 413. Draining is safe here because auth runs before this
 * middleware — only the secret-holding API service can reach it —
 * and a runaway stream is still cut off at cap + 64 MB. Malformed
 * JSON is a 400; a non-JSON content type leaves req.body undefined
 * and validation answers 400.
 *
 * H2: before buffering a single byte, reserve against the global
 * in-flight budget (Content-Length when declared, else the route
 * cap as worst case). Over budget -> drain-and-discard, then
 * 503 {errorCode:'BUSY'} (the API side falls back local, same as
 * queue BUSY). A body that outgrows its reservation mid-stream
 * (lying/absent Content-Length) must extend the reservation or it
 * stops buffering and answers BUSY at end-of-body. */
function jsonBodyWithCap(limitBytes: number): RequestHandler {
  return (req, res, next) => {
    const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
    const isJson = contentType.startsWith('application/json');
    const declared = Number(req.headers['content-length'] ?? 'NaN');
    let reserved = Number.isFinite(declared) && declared >= 0
      ? Math.min(declared, limitBytes)
      : limitBytes;
    let overBudget =
      bodyInFlightCount >= WORKER_BODY_INFLIGHT_MAX_COUNT ||
      bodyInFlightBytes + reserved > WORKER_BODY_INFLIGHT_MAX_BYTES;
    const counted = !overBudget;
    if (overBudget) {
      reserved = 0;
    } else {
      bodyInFlightBytes += reserved;
      bodyInFlightCount += 1;
    }
    let released = false;
    const release = (): void => {
      if (released || !counted) return;
      released = true;
      bodyInFlightBytes -= reserved;
      bodyInFlightCount -= 1;
    };
    const chunks: Buffer[] = [];
    let buffered = 0;
    let total = 0;
    let settled = false;
    const fail = (status: number, message: string): void => {
      if (settled) return;
      settled = true;
      release();
      const err = new Error(message) as Error & { status: number };
      err.status = status;
      next(err);
    };
    // A28-M4: body-phase deadline (slowloris bound).
    const bodyTimer = setTimeout(() => { req.destroy(); fail(408, 'Request body took too long to arrive.'); }, 60_000);
    bodyTimer.unref();
    req.once('end', () => clearTimeout(bodyTimer));
    req.once('close', () => clearTimeout(bodyTimer));
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > limitBytes + 64 * 1024 * 1024) {
        req.destroy();
        fail(413, 'payload too large');
        return;
      }
      if (!isJson || overBudget) return; // drain-and-discard
      const want = Math.min(total, limitBytes);
      if (want > reserved) {
        const extra = want - reserved;
        if (bodyInFlightBytes + extra > WORKER_BODY_INFLIGHT_MAX_BYTES) {
          // Cannot extend: stop buffering, BUSY at end-of-body.
          overBudget = true;
          chunks.length = 0;
          buffered = 0;
          release();
          return;
        }
        bodyInFlightBytes += extra;
        reserved = want;
      }
      if (buffered + chunk.length <= limitBytes) {
        chunks.push(chunk);
        buffered += chunk.length;
      }
    });
    req.on('end', () => {
      if (settled) return;
      if (overBudget) {
        settled = true;
        release();
        console.log(`[worker] ${req.method} ${req.path} 503 BUSY (body budget)`);
        res.status(503).json({ error: 'worker busy', errorCode: 'BUSY' });
        return;
      }
      if (total > limitBytes) {
        fail(413, 'payload too large');
        return;
      }
      settled = true;
      release();
      if (!isJson || buffered === 0) {
        req.body = undefined;
        next();
        return;
      }
      try {
        req.body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
      } catch {
        const err = new Error('Malformed JSON body.') as Error & { status: number };
        err.status = 400;
        next(err);
        return;
      }
      next();
    });
    req.on('error', () => fail(400, 'Request body read failed.'));
    // Client vanished mid-body: 'end' may never fire — release the
    // reservation so a dead upload cannot pin the budget.
    req.on('close', () => {
      // req.complete = body fully received; 'end' owns settling then.
      if (!settled && !req.complete) {
        settled = true;
        release();
      }
    });
  };
}

/** Register the internal surface on an Express app.
 *
 * Worker role: health + the three secret-gated POSTs; any other
 * /internal path or method is 404.
 * Api/all role: the whole /internal tree is 404 — the routes do not
 * exist on the public service, even with a valid secret. Register
 * this BEFORE CORS/body-parsers/SPA catch-all so nothing else can
 * answer (or add headers to) an /internal request.
 *
 * Returns the resolved role. */
export function registerInternalRoutes(app: Express, opts: InternalRoutesOptions = {}): ServiceRole {
  const role = opts.role ?? resolveServiceRole();
  const secret = resolveWorkerSecret(opts.secret ?? process.env.WORKER_SHARED_SECRET);
  const trustProxy = resolveTrustProxy(opts);
  const log = opts.logger ?? ((line: string) => console.log(line));

  if (role !== 'worker') {
    app.use('/internal', (_req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      res.status(404).json({ error: 'not found' });
    });
    return role;
  }

  if (!secret) {
    // Fail closed, loudly: health answers, every POST is 401. The
    // message does not say which case (unset/whitespace/too short)
    // and never includes the value or its length.
    log(`[worker] ERROR: WORKER_SHARED_SECRET is missing or shorter than ${String(WORKER_SECRET_MIN_LENGTH)} characters — internal POST routes will refuse every call (401); health remains up.`);
  } else if (workerSecretLooksLowEntropy(secret)) {
    // B06-M5: health proof = offline verifier; a passphrase secret
    // can be brute-forced from one captured HMAC.
    log('[worker] WARNING: WORKER_SHARED_SECRET looks low-entropy (not >=32 random bytes as hex/base64). The unauthenticated health proof lets an attacker test guesses offline — rotate to a generated secret (e.g. 32+ random bytes, hex) on BOTH services.');
  }

  const rateBuckets = new SlidingWindowBuckets(WORKER_RATE_MAX_BUCKETS);
  const healthBuckets = new SlidingWindowBuckets(WORKER_RATE_MAX_BUCKETS);
  // A28-L7: count-and-summarise refusal logs per minute.
  const refusalLogCounts = new Map<string, { windowStart: number; count: number }>();
  const logRefusal = (kind: string, line: string): void => {
    const now = Date.now();
    const entry = refusalLogCounts.get(kind);
    if (!entry || now - entry.windowStart > RATE_WINDOW_MS) {
      refusalLogCounts.set(kind, { windowStart: now, count: 1 });
      log(line);
      return;
    }
    entry.count += 1;
    if (entry.count % 100 === 0) log(`${line} (x${String(entry.count)} this minute)`);
  };
  const rateGuard: RequestHandler = (req, res, next) => {
    const verdict = rateBuckets.check([rateKey(req, trustProxy)], WORKER_RATE_MAX, RATE_WINDOW_MS);
    if (!verdict.allowed) {
      logRefusal('rate', `[worker] ${req.method} ${req.path} 429`);
      res.setHeader('Retry-After', String(verdict.retryAfterSeconds));
      res.status(429).json({ error: 'rate limited' });
      return;
    }
    next();
  };

  // Global failed-auth brake: secret guessing is throttled no
  // matter how the caller rotates spoofed XFF / source addresses.
  // The correct secret is checked first and always passes, so an
  // attacker flood cannot lock out the legitimate API service.
  const failedAuthBuckets = new SlidingWindowBuckets();
  // Auth BEFORE body parsing: an unauthenticated caller must not be
  // able to make the worker buffer a 34 MB JSON body.
  const secretGuard: RequestHandler = (req, res, next) => {
    if (timingSafeSecretEqual(req.headers['x-worker-secret'], secret)) {
      next();
      return;
    }
    const verdict = failedAuthBuckets.check(['global'], WORKER_FAILED_AUTH_MAX, RATE_WINDOW_MS);
    if (!verdict.allowed) {
      logRefusal('failed-auth', `[worker] ${req.method} ${req.path} 429 (failed-auth brake)`);
      res.setHeader('Retry-After', String(verdict.retryAfterSeconds));
      res.status(429).json({ error: 'rate limited' });
      return;
    }
    logRefusal('unauthorized', `[worker] ${req.method} ${req.path} 401`);
    res.status(401).json({ error: 'unauthorized' });
  };

  const noStore: RequestHandler = (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  };

  app.get('/internal/health', noStore, (req: Request, res: Response) => {
    // A06-L5: cheap per-key health throttle (wake lever); generous
    // enough for platform checks + API wake pings.
    const verdict = healthBuckets.check([rateKey(req, trustProxy)], WORKER_HEALTH_RATE_MAX, RATE_WINDOW_MS);
    if (!verdict.allowed) {
      res.setHeader('Retry-After', String(verdict.retryAfterSeconds));
      res.status(429).json({ error: 'rate limited' });
      return;
    }
    const challenge = typeof req.query.challenge === 'string' && /^[0-9a-f]{32}$/.test(req.query.challenge)
      ? req.query.challenge : null;
    res.status(200).json({ ok: true, role: 'worker',
      // C06-L2: refuse the offline-verifier proof for low-entropy
      // secrets (health still answers; POST auth unaffected).
      ...(challenge && secret && !workerSecretLooksLowEntropy(secret) ? { proof: workerHealthProof(secret, challenge) } : {}) });
  });

  app.post(
    '/internal/verify',
    noStore,
    secretGuard,
    rateGuard,
    jsonBodyWithCap(VERIFY_BODY_LIMIT_BYTES),
    (req: Request, res: Response) => {
      void (async () => {
        const validated = validateVerifyBody(req.body);
        if (!validated.ok) {
          log(`[worker] POST /internal/verify 400`);
          res.status(400).json({ error: validated.error });
          return;
        }
        if (!verifyHandler) {
          log('[worker] POST /internal/verify 501 (not wired)');
          res.status(501).json({ error: 'not-wired' });
          return;
        }
        const abort = new AbortController();
        res.once('close', () => {
          if (!res.writableEnded) abort.abort();
        });
        try {
          const result = await verifyHandler(validated.body, abort.signal);
          log(`[worker] POST /internal/verify 200 kind=${validated.body.kind}`);
          // P02 M3: success stdout/stderr are scrubbed too — a build
          // script that prints the shared secret (or a key shape)
          // must not flow back to API/user-visible diagnostics.
          res.status(200).json(scrubWorkerResult(result, secret));
        } catch (err) {
          const status = handlerErrorStatus(err);
          const errorCode = handlerErrorCode(err);
          const message = scrubWorkerText(err instanceof Error ? err.message : String(err), secret);
          log(`[worker] POST /internal/verify ${String(status)} ${message}`);
          if (!res.headersSent && !res.writableEnded) {
            res.status(status).json({
              error: message || 'internal error',
              ...(errorCode ? { errorCode } : {}),
            });
          }
        }
      })();
    },
  );

  const mcpRoute = (op: McpOperation): RequestHandler[] => [
    noStore,
    secretGuard,
    rateGuard,
    jsonBodyWithCap(MCP_BODY_LIMIT_BYTES),
    (req: Request, res: Response) => {
      void (async () => {
        const validated = validateMcpBody(req.body, op);
        if (!validated.ok) {
          log(`[worker] POST /internal/mcp/${op} 400`);
          res.status(400).json({ error: validated.error });
          return;
        }
        if (!mcpHandler) {
          log(`[worker] POST /internal/mcp/${op} 501 (not wired)`);
          res.status(501).json({ error: 'not-wired' });
          return;
        }
        // Per-call env values are credentials: scrub their literal
        // values from results and errors, not just key shapes.
        const envValues = Object.values(validated.body.env);
        try {
          const result = await mcpHandler(op, validated.body);
          // serverId is allowlist-validated; runtimeKey/env/args are
          // never logged.
          log(`[worker] POST /internal/mcp/${op} 200 server=${validated.body.serverId}`);
          res.status(200).json(scrubWorkerResult(result ?? {}, secret, envValues));
        } catch (err) {
          const status = handlerErrorStatus(err);
          const errorCode = handlerErrorCode(err);
          const message = scrubWorkerText(
            err instanceof Error ? err.message : String(err),
            secret,
            envValues,
          );
          log(`[worker] POST /internal/mcp/${op} ${String(status)} ${message}`);
          if (!res.headersSent && !res.writableEnded) {
            res.status(status).json({
              error: message || 'internal error',
              ...(errorCode ? { errorCode } : {}),
            });
          }
        }
      })();
    },
  ];
  app.post('/internal/mcp/list', ...mcpRoute('list'));
  app.post('/internal/mcp/call', ...mcpRoute('call'));

  // Purge RPC (P12 §3): credential/config change API-side closes the
  // worker children holding the old config. pairingId/uid are
  // bearer-equivalent — never logged.
  app.post(
    '/internal/mcp/close',
    noStore,
    secretGuard,
    rateGuard,
    jsonBodyWithCap(MCP_BODY_LIMIT_BYTES),
    (req: Request, res: Response) => {
      void (async () => {
        const validated = validateMcpCloseBody(req.body);
        if (!validated.ok) {
          log('[worker] POST /internal/mcp/close 400');
          res.status(400).json({ error: validated.error });
          return;
        }
        if (!mcpCloseHandler) {
          log('[worker] POST /internal/mcp/close 501 (not wired)');
          res.status(501).json({ error: 'not-wired' });
          return;
        }
        try {
          const result = await mcpCloseHandler(validated.body);
          log(`[worker] POST /internal/mcp/close 200${validated.body.serverId ? ` server=${validated.body.serverId}` : ''}`);
          res.status(200).json(scrubWorkerResult(result ?? { ok: true }, secret));
        } catch (err) {
          const status = handlerErrorStatus(err);
          const errorCode = handlerErrorCode(err);
          const message = scrubWorkerText(err instanceof Error ? err.message : String(err), secret);
          log(`[worker] POST /internal/mcp/close ${String(status)} ${message}`);
          if (!res.headersSent && !res.writableEnded) {
            res.status(status).json({
              error: message || 'internal error',
              ...(errorCode ? { errorCode } : {}),
            });
          }
        }
      })();
    },
  );

  // Any other /internal path or method: 404 (no 405 — surface stays
  // indistinguishable from absent).
  app.use('/internal', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(404).json({ error: 'not found' });
  });

  // Body-parser failures (413 too large, 400 malformed JSON) as JSON,
  // scrubbed — never Express's default HTML error page.
  app.use('/internal', (err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const rawStatus = (err as { status?: unknown; statusCode?: unknown } | null)?.status
      ?? (err as { statusCode?: unknown } | null)?.statusCode;
    const status = typeof rawStatus === 'number' && rawStatus >= 400 && rawStatus < 600 ? rawStatus : 500;
    const message = status === 413
      ? 'payload too large'
      : scrubWorkerText(err instanceof Error ? err.message : 'internal error', secret);
    log(`[worker] ${req.method} ${req.path} ${String(status)}`);
    res.status(status).json({ error: message || 'internal error' });
  });

  return role;
}

/** The complete worker-role Express app: internal routes + 404 for
 * everything else (no /api, no static, no auth, no CORS). server.ts
 * boots exactly this in worker role and skips every other init
 * (Firebase, key pools, catalog, MCP boot, frontend dist gate), so
 * the worker starts with only SERVICE_ROLE + WORKER_SHARED_SECRET. */
export function createWorkerApp(opts: InternalRoutesOptions = {}): Express {
  const app = express();
  app.disable('x-powered-by');
  // P02 M1: never trust proxy headers by default — with trust proxy
  // on, a direct attacker spoofs X-Forwarded-For and req.ip (hence
  // the old rate brake) is attacker-controlled. The brake keys on
  // the socket address, or the proxy-appended last XFF entry only
  // when trust-proxy is explicitly configured (see rateKey).
  app.set('trust proxy', false);
  registerInternalRoutes(app, { ...opts, role: 'worker' });
  app.use((_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.status(404).json({ error: 'not found' });
  });
  return app;
}
