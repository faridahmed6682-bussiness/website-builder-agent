// API-side worker client hardening — RAM two-service split (P15).
//
// Shared by the verify RPC client (verifyExecutor.remoteVerify) and
// the MCP RPC client (mcp/remoteTransport) so both apply the SAME
// rules before the shared secret or any payload leaves this process:
//
//   1. WORKER_URL validation: https only (http only for loopback
//      dev/tests), hostname must be *.onrender.com or loopback, no
//      path/query/userinfo. A typo'd URL pointing at a stranger's
//      host would otherwise receive the secret header + project
//      files + per-call MCP credentials (P15 "WORKER_URL wrong").
//   2. Health preflight: GET /internal/health must answer
//      {ok:true, role:"worker"} before the first secret-bearing
//      POST to a base URL in this process. A 200 from some other
//      service (or the API service itself) is not a worker.
//   3. Circuit breaker: after WORKER_CIRCUIT_FAILURE_THRESHOLD
//      consecutive worker failures (transport/auth/5xx — not
//      job-level refusals like BUSY/validation, which prove the
//      worker is alive), skip the worker for a cooldown and fall
//      back local immediately instead of paying the wake budget
//      on every verify/MCP call. Fallback is LOUD: every skip and
//      every trip logs a [worker-fallback] line (P15: silent
//      fallback quietly returns the 240 MB verify tree / MCP
//      children to the API box — the original OOM problem).
//
// This module imports nothing (node builtins only via globals), so
// neither client gains a cycle or a heavier graph from it.

import crypto from 'node:crypto';
export const WORKER_CIRCUIT_FAILURE_THRESHOLD = 3;
export const WORKER_CIRCUIT_COOLDOWN_MS = 5 * 60_000;

export interface ValidatedWorkerUrl {
  /** Origin only, no trailing slash: https://host[:port]. */
  base: string;
  hostname: string;
  loopback: boolean;
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}

/** Validate a WORKER_URL value. Null = refuse remote mode (caller
 * falls back to local execution; see noteInvalidWorkerUrl for the
 * loud log). Rules (P15): https, hostname *.onrender.com or
 * loopback, no path beyond "/", no query/fragment/userinfo, and
 * no non-standard port off-loopback. Loopback may use http and
 * any port (dev/tests). */
export function validateWorkerUrl(raw: string): ValidatedWorkerUrl | null {
  const url = (raw ?? '').trim();
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  if (parsed.search || parsed.hash) return null;
  if (parsed.pathname !== '' && parsed.pathname !== '/') return null;
  const hostname = parsed.hostname.toLowerCase();
  const loopback = isLoopbackHostname(hostname);
  if (loopback) {
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  } else {
    if (parsed.protocol !== 'https:') return null;
    // *.onrender.com exactly: a subdomain is required (the bare
    // apex is not a service), and lookalikes (evil-onrender.com,
    // x.onrender.com.evil.example) do not match the suffix test.
    if (!hostname.endsWith('.onrender.com') || hostname.length <= '.onrender.com'.length) return null;
    if (parsed.port !== '' && parsed.port !== '443') return null;
    // A06-M3 pin: when WORKER_EXPECTED_HOST is set, only that exact
    // service may ever receive the secret (HMAC health below is the
    // cryptographic half; the pin is the operator half).
    const expectedHost = (process.env.WORKER_EXPECTED_HOST ?? '').trim().toLowerCase();
    if (expectedHost && hostname !== expectedHost) return null;
  }
  return { base: parsed.origin, hostname, loopback };
}

// Invalid-URL loud log, once per distinct value per process. The
// value itself is NEVER logged (an operator could paste a secret
// into the wrong var); only the refusal + the expected shape.
const notedInvalidUrls = new Set<string>();
export function noteInvalidWorkerUrl(raw: string, log: (message: string) => void): void {
  const key = (raw ?? '').trim();
  if (!key || notedInvalidUrls.has(key)) return;
  notedInvalidUrls.add(key);
  log('[worker-fallback] WORKER_URL refused (expected https://<service>.onrender.com or loopback, no path) — executing locally; fix WORKER_URL on the API service to re-enable the worker');
}

// --- Health preflight (role check before first secret send) ---------

const verifiedWorkerBases = new Set<string>();

/** True once this process has seen {role:"worker"} from base. */
export function isWorkerVerified(base: string): boolean {
  return verifiedWorkerBases.has(base);
}

export function markWorkerVerified(base: string): void {
  verifiedWorkerBases.add(base);
}

/** Parse a health response body: only {ok:true, role:"worker"}
 * counts. Anything else (HTML, {}, role:"api") is not a worker. */
export function isWorkerHealthBody(body: unknown): boolean {
  return typeof body === 'object' && body !== null && !Array.isArray(body)
    && (body as Record<string, unknown>).ok === true
    && (body as Record<string, unknown>).role === 'worker';
}

export type WorkerHealthOutcome = 'worker' | 'not-worker' | 'unreachable';

/** One health probe (no retries — wake loops live in the clients).
 * Never sends the secret. 'not-worker' = something answered but it
 * is not a worker (wrong service / old build): callers must NOT
 * POST the secret there and must not burn the wake budget. */
/** A06-M3: HMAC proof a health responder holds the shared secret,
 * without sending the secret. Challenge is a fresh nonce. */
export function workerHealthProof(secret: string, challenge: string): string {
  return crypto.createHmac('sha256', secret).update(`worker-health:${challenge}`).digest('hex');
}
export async function probeWorkerHealth(
  base: string,
  opts?: { timeoutMs?: number; fetchFn?: typeof fetch; signal?: AbortSignal; secret?: string },
): Promise<WorkerHealthOutcome> {
  // Loopback workers (local dev/tests) need no HMAC proof — the
  // A06-M3 risk is a foreign Render tenant, impossible on loopback.
  let loopback = false;
  try { const h = new URL(base).hostname; loopback = h === 'localhost' || h === '127.0.0.1' || h === '::1'; } catch { /* invalid base */ }
  const challenge = opts?.secret && !loopback ? crypto.randomBytes(16).toString('hex') : null;
  const fetchFn = opts?.fetchFn ?? fetch;
  const timeout = AbortSignal.timeout(Math.max(250, opts?.timeoutMs ?? 10_000));
  const signal = opts?.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
  let res: Response;
  try {
    res = await fetchFn(`${base}/internal/health${challenge ? `?challenge=${challenge}` : ''}`, {
      method: 'GET',
      redirect: 'error',
      signal,
    });
  } catch {
    return 'unreachable';
  }
  if (res.status === 404 || res.status === 401 || res.status === 403) {
    await res.body?.cancel().catch(() => undefined);
    return 'not-worker';
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return 'unreachable';
  }
  // Capped body read: a wrong service must not make the API box
  // buffer an unbounded "health" response.
  let text = '';
  try {
    if (!res.body) return 'not-worker';
    const reader = res.body.getReader();
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > 64 * 1024) {
        await reader.cancel().catch(() => undefined);
        return 'not-worker';
      }
      text += Buffer.from(value).toString('utf8');
    }
  } catch {
    return 'not-worker';
  }
  let body: unknown = null;
  try {
    body = JSON.parse(text) as unknown;
  } catch {
    return 'not-worker';
  }
  if (!isWorkerHealthBody(body)) return 'not-worker';
  if (challenge && opts?.secret) {
    const proof = (body as Record<string, unknown>).proof;
    const expected = workerHealthProof(opts.secret.trim(), challenge);
    if (typeof proof !== 'string' || proof.length !== expected.length
      || !crypto.timingSafeEqual(Buffer.from(proof), Buffer.from(expected))) return 'not-worker';
  }
  markWorkerVerified(base);
  return 'worker';
}

// --- Circuit breaker --------------------------------------------------

interface CircuitState {
  consecutiveFailures: number;
  openUntilMs: number;
}

const circuits = new Map<string, CircuitState>();

/** Milliseconds of cooldown left for base (0 = closed, try worker). */
export function workerCircuitOpenMs(base: string, nowMs: number = Date.now()): number {
  const state = circuits.get(base);
  if (!state) return 0;
  return Math.max(0, state.openUntilMs - nowMs);
}

/** Record a worker failure (transport/auth/5xx/malformed — the
 * worker could not serve; NOT BUSY/validation/job refusals).
 * Tripping the breaker logs loudly. Returns true when this failure
 * opened (or re-opened) the circuit. */
export function recordWorkerFailure(
  base: string,
  reason: string,
  log: (message: string) => void,
  nowMs: number = Date.now(),
): boolean {
  const state = circuits.get(base) ?? { consecutiveFailures: 0, openUntilMs: 0 };
  state.consecutiveFailures += 1;
  circuits.set(base, state);
  if (state.consecutiveFailures >= WORKER_CIRCUIT_FAILURE_THRESHOLD) {
    state.openUntilMs = nowMs + WORKER_CIRCUIT_COOLDOWN_MS;
    log(`[worker-fallback] circuit open after ${String(state.consecutiveFailures)} consecutive worker failures (last: ${reason}) — executing locally for ${String(Math.round(WORKER_CIRCUIT_COOLDOWN_MS / 1000))}s, then probing the worker again`);
    return true;
  }
  return false;
}

/** Record a successful worker round-trip: closes the circuit. */
export function recordWorkerSuccess(base: string): void {
  circuits.delete(base);
}

/** Test-only: forget breaker + verified + invalid-note state. */
export function resetWorkerClientStateForTests(): void {
  circuits.clear();
  verifiedWorkerBases.clear();
  notedInvalidUrls.clear();
}
