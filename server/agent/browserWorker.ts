// Browser-worker client — calls the user's existing Nexus browser worker
// (Railway primary + optional secondary). Port of Nexus-ai6
// BrowserWorkerClient.kt (simplified: no Android tab bookkeeping, no FCM).
// Auth: `x-api-key: <BROWSER_WORKER_KEY>` on every call.
// Env: BROWSER_WORKER_URL (primary), BROWSER_WORKER_URL2 (secondary, optional),
// BROWSER_WORKER_KEY. All functions return clean errors when unconfigured.
import fs from 'fs';
import path from 'path';
import { getServerAuthToken, SERVER_AUTH_COOKIE, PAIRING_COOKIE } from "../auth.ts";
import { isOwnerPairing } from './pairingRegistry.ts';
import { fetchUrlRefusal, isPrivateOrReservedIp } from './ssrfFetch.ts';
import { isOwnerKey, ownerMatches, LEGACY_OWNER } from './sessionOwnership.ts';
import { CoalescingMirrorSaver, type CloudMirror, type MirrorFlushStatus } from './cloudMirror.ts';
import { atomicWriteFileSync, readFileSyncCapped } from './atomicFile.ts';
export interface WorkerConfig {
  primaryUrl: string;
  secondaryUrl: string;
  apiKey: string;
}

/** Pass1 A07-M7: validate a worker base URL before the worker key (and
 * imported cookies) are ever sent to it. https only, except a loopback
 * dev worker; no embedded credentials, query or fragment (they corrupt
 * every endpoint join). Returns the normalised base or null. */
export function validateWorkerBaseUrl(raw: string): string | null {
  const trimmed = (raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  const host = parsed.hostname.toLowerCase();
  const loopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
  // Reserved test hosts (RFC 2606 .test/.example can never be a real
  // worker) may use http in tests/local stubs — never on a deployed
  // host, where a typo'd env must not send the worker key over http.
  const deployed = process.env.RENDER === 'true' || Boolean(process.env.RENDER_EXTERNAL_URL);
  const testHost = !deployed && (host.endsWith('.test') || host.endsWith('.example'));
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && (loopback || testHost))) return null;
  return trimmed;
}

/** Pass1 A07-M7: a recorded workerUrl (live-owner / browse-job
 * snapshot) is trusted only when it equals the configured primary or
 * secondary — registry poisoning must not redirect key/cookie-bearing
 * traffic to an arbitrary host. Anything else falls back to primary. */
export function pinnedWorkerBase(cfg: WorkerConfig, recorded: string | undefined | null): string {
  const candidate = recorded ? validateWorkerBaseUrl(recorded) : null;
  if (candidate && (candidate === cfg.primaryUrl || (cfg.secondaryUrl && candidate === cfg.secondaryUrl))) {
    return candidate;
  }
  return cfg.primaryUrl;
}

export function getWorkerConfig(): WorkerConfig | null {
  const primaryUrl = validateWorkerBaseUrl(process.env.BROWSER_WORKER_URL || '');
  const apiKey = process.env.BROWSER_WORKER_KEY || '';
  if (!primaryUrl || !apiKey) return null;
  return {
    primaryUrl,
    secondaryUrl: validateWorkerBaseUrl(process.env.BROWSER_WORKER_URL2 || '') || '',
    apiKey,
  };
}

export function isWorkerConfigured(): boolean {
  return getWorkerConfig() !== null;
}

// --- Unknown/JSON narrowing helpers (ESLint strict typing) -----------------
// Worker responses arrive untyped; these narrow them without `any`.

/** Narrow an `unknown` value to a string-keyed record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** The named string field of an unknown value, or `undefined` when absent / not a string. */
function strField(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) return undefined;
  const field: unknown = value[key];
  return typeof field === 'string' ? field : undefined;
}

/** The named number field of an unknown value, or `undefined` when absent / not a number. */
function numField(value: unknown, key: string): number | undefined {
  if (!isRecord(value)) return undefined;
  const field: unknown = value[key];
  return typeof field === 'number' ? field : undefined;
}

/** String form of an unknown value for display: strings as-is, numbers/booleans stringified, `Error.message` for errors, anything else ''. */
function toDisplayString(value: unknown): string {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (value instanceof Error) return value.message;
  return '';
}

/** Best-effort message text for a caught value: `Error.message`, a `{ message }` object's message, else ''. */
function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (isRecord(error)) return toDisplayString(error.message);
  return '';
}

/** The `status` field of a thrown worker error (an Error with `.status` attached), or `undefined`. */
function errorStatus(error: unknown): unknown {
  return isRecord(error) ? error.status : undefined;
}

/** A worker HTTP error: an Error carrying the HTTP status code.
 * Pass1 A07-M12: the worker's error BODY (which may echo request data
 * such as cookie values) rides in a non-enumerable `workerBody` field
 * for the classifiers only — never in `message`, which reaches logs,
 * HTTP responses and model tool results. */
interface WorkerHttpError extends Error {
  status: number;
  workerBody?: string;
}

function httpError(message: string, status: number, workerBody?: string): WorkerHttpError {
  const err = new Error(message) as WorkerHttpError;
  err.status = status;
  if (workerBody !== undefined) {
    Object.defineProperty(err, 'workerBody', { value: workerBody, enumerable: false });
  }
  return err;
}

/** Classification text for a worker error: the captured body when
 * present, else the message (tests construct body-in-message errors). */
function workerErrorText(err: unknown): string {
  if (isRecord(err) && typeof err.workerBody === 'string') return err.workerBody;
  return errorMessage(err);
}

/** A `HeadersInit` value normalised to a plain string record (a `Headers`
 * instance / tuple array cannot be spread into an object literal). */
function toHeaderRecord(headers: HeadersInit | undefined): Record<string, string> {
  if (!headers) return {};
  if (headers instanceof Headers) return Object.fromEntries(headers.entries());
  if (Array.isArray(headers)) return Object.fromEntries(headers);
  return { ...headers };
}

/** S08 L-5: read at most `maxChars` of a worker error body — the
 * full body used to be buffered via res.text() and only then sliced
 * to 200 chars, so a huge error body was fully allocated in server
 * RAM. The classifiers only ever see the first 200 chars of the
 * thrown message, so a 512-char cap preserves every classification. */
const MAX_WORKER_ERROR_BODY_CHARS = 512;

/** R2-P2-S08-M4: per-endpoint caps on a worker success JSON body
 * (see readCappedBodyText). The old single 75M-char cap admitted a
 * max-size live PDF on EVERY endpoint, so a screenshot/search/
 * snapshot response could also allocate 75M chars plus its
 * JSON.parse copy on the 512 MB instance. The default now admits
 * the largest ordinary body (a screenshot/cookie harvest is a few
 * MB of base64/JSON); only the PDF action gets the large cap
 * (50 MB → ~66.7M base64 chars). */
const MAX_WORKER_JSON_BODY_CHARS = 16_000_000;
const MAX_WORKER_PDF_JSON_BODY_CHARS = 75_000_000;

/** RAM S12 (R10 §3.1): per-endpoint body caps for the two worker JSON
 * responses whose consumers only ever use a small slice. A screenshot
 * is discarded by every caller above 150 KB of JPEG (visual QA) /
 * 120 KB (browse_vision), and a snapshot is truncated to 8,000 chars
 * before the model sees it — yet both used to be read under the 16M-
 * char default, so one oversize body peaked at ~48 MB (chunks + join
 * + JSON.parse copy) in order to be thrown away. The caps below are
 * enforced WHILE streaming (readCappedBodyText cancels the reader),
 * and the 413 they raise is a 4xx, so the primary→secondary failover
 * never retries it on the other worker. Callers map the 413 to their
 * existing "too large, skip" outcome (isWorkerBodyTooLargeError). */
export const MAX_SCREENSHOT_JPEG_BYTES = 150 * 1024;
export const MAX_LIVE_SNAPSHOT_BODY_CHARS = 256_000;

/** JSON body chars that admit `jpegBytes` of base64 plus the wrapper
 * ({jpegBase64,width,height}) with slack, so a shot exactly at the
 * caller's byte cap still fits and is judged by the caller's own
 * check, while anything materially larger is cut off mid-stream. */
export function screenshotBodyCapChars(jpegBytes: number): number {
  return Math.ceil(jpegBytes / 3) * 4 + 8192;
}

/** True for a worker body that crossed its per-endpoint cap (our
 * streaming 413) or a worker-answered 413 — either way the payload is
 * deterministically too large, so callers skip instead of retrying. */
export function isWorkerBodyTooLargeError(err: unknown): boolean {
  return errorStatus(err) === 413;
}

/** Cap label for the 413 message: MB at/above 1M chars (the pinned
 * 'exceeds the 50 MB cap' shape), KB below it (screenshot/snapshot). */
function bodyCapLabel(maxChars: number): string {
  return maxChars >= 1024 * 1024
    ? `${String(Math.round(maxChars / 1024 / 1024))} MB`
    : `${String(Math.round(maxChars / 1024))} KB`;
}

async function readCappedErrorText(res: Response, maxChars = MAX_WORKER_ERROR_BODY_CHARS): Promise<string> {
  try {
    if (!res.body || typeof res.body.getReader !== 'function') {
      return (await res.text()).slice(0, maxChars);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let out = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      out += decoder.decode(value, { stream: true });
      if (out.length >= maxChars) {
        try { await reader.cancel(); } catch { /* already closed */ }
        break;
      }
    }
    out += decoder.decode();
    return out.slice(0, maxChars);
  } catch {
    return '';
  }
}

async function readCappedBodyText(res: Response, maxChars = MAX_WORKER_JSON_BODY_CHARS): Promise<string> {
  // R2-P1-S08-L3: the success body used to be read unbounded via
  // res.text() — a misbehaving worker could return a multi-hundred-MB
  // JSON body (screenshot base64, snapshots) and allocate it wholesale
  // in the 512 MB Render instance. The cap admits the largest
  // legitimate body (a max-size live PDF: 50 MB bytes ≈ 66.7M base64
  // chars + JSON wrapper) and rejects anything larger.
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    if (text.length > maxChars) {
      throw httpError(`Browser worker response exceeds the ${bodyCapLabel(maxChars)} cap`, 413);
    }
    return text;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  // R2-P2-S08-M4: collect chunks and join once — repeated string
  // concatenation copies the whole body per chunk on large bodies.
  const chunks: string[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = decoder.decode(value, { stream: true });
    chunks.push(chunk);
    total += chunk.length;
    if (total > maxChars) {
      try { await reader.cancel(); } catch { /* already closed */ }
      throw httpError(`Browser worker response exceeds the ${bodyCapLabel(maxChars)} cap`, 413);
    }
  }
  const tail = decoder.decode();
  if (tail) {
    chunks.push(tail);
    total += tail.length;
  }
  if (total > maxChars) {
    throw httpError(`Browser worker response exceeds the ${bodyCapLabel(maxChars)} cap`, 413);
  }
  return chunks.join('');
}

/** Worker-call options: fetch init plus the R2-P2-S08-M4 per-endpoint
 * success-body cap (stripped before the fetch — it is not a fetch
 * option). Only the PDF action passes the large cap. */
type WorkerFetchOpts = RequestInit & { maxBodyChars?: number };

async function workerFetch(
  cfg: WorkerConfig,
  baseUrl: string,
  path: string,
  opts: WorkerFetchOpts = {},
  timeoutMs = 30000,
): Promise<unknown> {
  const { maxBodyChars, ...fetchOpts } = opts;
  const controller = new AbortController();
  const timer = setTimeout(() => { controller.abort(); }, timeoutMs);
  // A20 L51: an external signal (the caller's race abort) aborts this
  // fetch too — the old code ignored it, so a lost race still ran the
  // worker call to its own 30 s timeout.
  const externalSignal = opts.signal;
  const onExternalAbort = (): void => { controller.abort(); };
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  try {
    // B17-M5: x-api-key must not ride a redirect to another origin.
    const res = await fetch(`${baseUrl}${path}`, {
      ...fetchOpts,
      // Pass2 B07-L8: never follow a redirect with the worker key header.
      redirect: 'error',
      headers: { 'x-api-key': cfg.apiKey, 'Content-Type': 'application/json', ...toHeaderRecord(opts.headers) },
      signal: controller.signal,
    });
    if (!res.ok) {
      // S08 L-5: cap the error-body read BEFORE buffering it — the
      // old code read the whole body via res.text() first.
      // A20 L49: worker error detail is logged server-side only.
      const text = await readCappedErrorText(res);
      // Pass1 A07-M12: log status + path only, never the body.
      console.warn(`Browser worker HTTP ${String(res.status)} on ${path}`);
      throw httpError(`Browser worker HTTP ${String(res.status)}`, res.status, text.slice(0, 512));
    }
    const text = await readCappedBodyText(res, maxBodyChars ?? MAX_WORKER_JSON_BODY_CHARS);
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // plain-text response
    }
    return body;
  } finally {
    clearTimeout(timer);
    // Pass1 A07-L6: do not accumulate listeners on a long-lived signal.
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

/** R1 H2 — a worker error that may succeed on the other worker: a
 * transport failure (no HTTP status — connection refused, timeout,
 * DNS) or a 5xx. A 4xx means the worker answered and the request
 * itself was wrong or gone — retrying it on the secondary repeats
 * the same answer, and a 404 there would misread as session-gone. */
export function isRetryableWorkerError(err: unknown): boolean {
  const status = errorStatus(err);
  if (typeof status !== 'number') return true;
  return status >= 500;
}

export interface WorkerFetchOutcome { body: unknown; baseUrl: string; }

/** R1 H2 — primary→secondary failover for JSON worker calls. Tries
 * the primary first; on a retryable failure (transport or 5xx) with
 * a secondary configured, tries the secondary once. The returned
 * `baseUrl` tells the caller which worker answered (startLiveSession
 * records it per session, so later calls go straight there). When
 * the secondary answers 404 while the primary never answered, the
 * PRIMARY error is rethrown — the secondary simply holds no such
 * session, and its 404 must not misread as session-gone for a live
 * tab. Non-retryable (4xx) primary errors are never retried. */
export async function workerFetchWithFallback(
  cfg: WorkerConfig,
  path: string,
  opts: WorkerFetchOpts = {},
  timeoutMs = 30000,
): Promise<WorkerFetchOutcome> {
  try {
    const body = await workerFetch(cfg, cfg.primaryUrl, path, opts, timeoutMs);
    return { body, baseUrl: cfg.primaryUrl };
  } catch (primaryErr: unknown) {
    if (opts.signal?.aborted || !cfg.secondaryUrl || !isRetryableWorkerError(primaryErr)) throw primaryErr;
    try {
      const body = await workerFetch(cfg, cfg.secondaryUrl, path, opts, timeoutMs);
      return { body, baseUrl: cfg.secondaryUrl };
    } catch (secondaryErr: unknown) {
      if (errorStatus(secondaryErr) === 404) throw primaryErr;
      throw secondaryErr;
    }
  }
}

/** R1 H2 — the binary twin of workerFetchWithFallback (live frames,
 * downloads): same primary→secondary rule, same 404 discipline. */
export async function workerFetchBinaryWithFallback(
  cfg: WorkerConfig,
  path: string,
  timeoutMs = 15000,
  maxBytes?: number,
  signal?: AbortSignal,
): Promise<{ bytes: Buffer; baseUrl: string }> {
  try {
    const bytes = await workerFetchBinary(cfg, cfg.primaryUrl, path, timeoutMs, maxBytes, signal);
    return { bytes, baseUrl: cfg.primaryUrl };
  } catch (primaryErr: unknown) {
    // R2-P3-S08-L4: a client disconnect is not a worker failure — never
    // retry it on the secondary.
    if (signal?.aborted || !cfg.secondaryUrl || !isRetryableWorkerError(primaryErr)) throw primaryErr;
    try {
      const bytes = await workerFetchBinary(cfg, cfg.secondaryUrl, path, timeoutMs, maxBytes, signal);
      return { bytes, baseUrl: cfg.secondaryUrl };
    } catch (secondaryErr: unknown) {
      if (errorStatus(secondaryErr) === 404) throw primaryErr;
      throw secondaryErr;
    }
  }
}
export const MAX_LIVE_DOWNLOAD_BYTES = 50 * 1024 * 1024;
export const MAX_LIVE_PDF_BYTES = 50 * 1024 * 1024;
// Memory-fix R7: default binary-fetch cap (50 MB, same as the download /
// PDF caps) — `workerFetchBinary` used to take the uncapped
// `arrayBuffer()` branch whenever a caller forgot `maxBytes`. All
// production callers already pass a cap, so this changes no live
// behaviour; it only stops a future caller from silently re-opening
// the unbounded read.
export const DEFAULT_WORKER_BINARY_MAX_BYTES = 50 * 1024 * 1024;

/** R2-P2-S08-M4: one large live transfer (PDF print / file download)
 * at a time. A max-size PDF holds ~66 MB of body text + the parsed
 * base64 string + a 50 MB Buffer at once; two or three concurrent
 * PDF/download requests (double-tap, two tabs, agent + panel)
 * exceeded the 512 MB Render heap — the exit-134 OOM class already
 * seen in production. Extra callers queue (bounded: past the queue
 * cap they fail fast with a 429 instead of piling up). */
const MAX_LARGE_TRANSFER_QUEUE = 4;
/** R2-P3-S08-L4: backstop cap on queue wait — a waiter whose client
 * disconnect signal never fires (half-open connection) must not park
 * in the queue forever and then run a full transfer nobody wants. */
const MAX_LARGE_TRANSFER_QUEUE_WAIT_MS = 120_000;
let largeTransferActive = false;
interface LargeTransferWaiter {
  resolve: () => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}
const largeTransferWaiters: LargeTransferWaiter[] = [];

/** R2-P3-S08-L2: the queue-full / queue-timeout refusal carries status
 * 429 — routes map it to a real 429 (busy, retry) instead of a 502
 * (worker broken). Message-checked so a worker-side 429 (pool full)
 * never classifies as this. */
export function isLargeLiveTransferBusyError(err: unknown): boolean {
  return errorStatus(err) === 429
    && /PDF\/download is already running|timed out waiting for the live browser PDF\/download/.test(errorMessage(err));
}

export async function withLargeLiveTransferSlot<T>(
  fn: (signal?: AbortSignal) => Promise<T>,
  opts: { signal?: AbortSignal; queueTimeoutMs?: number } = {},
): Promise<T> {
  const { signal } = opts;
  // R2-P3-S08-L4: a caller that already left never takes the slot.
  if (signal?.aborted) {
    throw httpError('Live browser PDF/download cancelled — the requesting client disconnected.', 499);
  }
  if (largeTransferActive) {
    if (largeTransferWaiters.length >= MAX_LARGE_TRANSFER_QUEUE) {
      throw httpError('Another live browser PDF/download is already running — try again in a moment.', 429);
    }
    await new Promise<void>((resolve, reject) => {
      const waiter: LargeTransferWaiter = {
        resolve,
        reject,
        cleanup: () => {},
      };
      const drop = (err: Error): void => {
        const at = largeTransferWaiters.indexOf(waiter);
        if (at < 0) return; // already handed the slot / dropped
        largeTransferWaiters.splice(at, 1);
        waiter.cleanup();
        reject(err);
      };
      const onAbort = (): void => {
        drop(httpError('Live browser PDF/download cancelled — the requesting client disconnected.', 499));
      };
      const waitMs = opts.queueTimeoutMs ?? MAX_LARGE_TRANSFER_QUEUE_WAIT_MS;
      // No unref: the caller is actively awaiting this queue slot —
      // an unref'd timer lets the process exit with the wait
      // unsettled when it is the only pending handle.
      const timer = setTimeout(() => {
        drop(httpError('Timed out waiting for the live browser PDF/download slot — try again in a moment.', 429));
      }, waitMs);
      waiter.cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      largeTransferWaiters.push(waiter);
    });
    // The client may have left in the same tick the slot was handed over.
    if (signal?.aborted) {
      const next = largeTransferWaiters.shift();
      if (next) {
        next.cleanup();
        next.resolve();
      } else {
        largeTransferActive = false;
      }
      throw httpError('Live browser PDF/download cancelled — the requesting client disconnected.', 499);
    }
  }
  largeTransferActive = true;
  try {
    return await fn(signal);
  } finally {
    const next = largeTransferWaiters.shift();
    if (next) {
      // Hand the slot straight to the next waiter (it sets
      // largeTransferActive itself; keep it true across the handoff
      // so a newcomer cannot jump the queue).
      next.cleanup();
      next.resolve();
    } else {
      largeTransferActive = false;
    }
  }
}

/** Binary fetch for endpoints that return raw bytes (live frame JPEG).
 * The body is read incrementally and the fetch is aborted the moment
 * the cap is crossed — the whole body is never buffered. `maxBytes`
 * defaults to DEFAULT_WORKER_BINARY_MAX_BYTES (50 MB); the legacy
 * arrayBuffer path survives only for a fetch with no readable body
 * (stubs), and is still checked against the cap afterwards. */
async function workerFetchBinary(
  cfg: WorkerConfig,
  baseUrl: string,
  path: string,
  timeoutMs = 15000,
  maxBytes: number = DEFAULT_WORKER_BINARY_MAX_BYTES,
  signal?: AbortSignal,
): Promise<Buffer> {
  const controller = new AbortController();
  const timer = setTimeout(() => { controller.abort(); }, timeoutMs);
  // R2-P3-S08-L4: an external signal (client disconnect) aborts the
  // binary fetch too, freeing the large-transfer slot promptly.
  const onExternalAbort = (): void => { controller.abort(); };
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  try {
    const res = await fetch(`${baseUrl}${path}`, {
      headers: { 'x-api-key': cfg.apiKey },
      // Pass2 B07-L8: never follow a redirect with the worker key header.
      redirect: 'error',
      signal: controller.signal,
    });
    if (!res.ok) {
      // S08 L-5: cap the error-body read — the old code buffered the
      // whole body via res.text() before slicing it to 200 chars.
      const text = await readCappedErrorText(res);
      // A20 L49: the worker's error text is logged server-side only —
      // the client-facing message is a fixed string (see
      // clientSafeErrorMessage); the body is kept on the thrown error
      // only so the session-gone / paused classifiers can read it.
      console.warn(`Browser worker HTTP ${String(res.status)} on ${path}`);
      throw httpError(`Browser worker HTTP ${String(res.status)}`, res.status, text.slice(0, 512));
    }
    // No readable body (stubbed fetch): the arrayBuffer fallback is
    // kept, but the default maxBytes above still bounds it — an
    // over-cap body is rejected instead of returned whole.
    if (!res.body || typeof res.body.getReader !== 'function') {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > maxBytes) {
        throw httpError(`Live browser download exceeds the ${String(Math.round(maxBytes / 1024 / 1024))} MB cap`, 413);
      }
      return buf;
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* already closed */ }
        controller.abort();
        throw httpError(`Live browser download exceeds the ${String(Math.round(maxBytes / 1024 / 1024))} MB cap`, 413);
      }
      chunks.push(value);
    }
    // R2-P2-S08-M4: concat the chunks directly — Buffer.from(c) per
    // chunk copied every byte a second time before the concat copy.
    return Buffer.concat(chunks, total);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onExternalAbort);
  }
}

/** A20 L49 — worker HTTP errors carry the worker's own error text in
 * their message (needed by the session-gone / paused classifiers), but
 * that text must never reach the client: routes return the fixed
 * fallback instead. True only for errors thrown by workerFetch /
 * workerFetchBinary (a numeric `.status` plus the 'Browser worker
 * HTTP' prefix). */
export function isWorkerHttpError(err: unknown): boolean {
  return err instanceof Error
    && typeof errorStatus(err) === 'number'
    && /^Browser worker HTTP \d+:?/.test(err.message);
}

/** Client-safe message for an error: the fixed fallback for worker
 * HTTP errors (detail stays in the server log), the error's own
 * message otherwise. */
export function clientSafeErrorMessage(err: unknown, fallback: string): string {
  if (isWorkerHttpError(err)) return fallback;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

/** The worker pool holds 4 browser contexts total. When it is full, the
 * worker refuses with 429 + a BN+EN message ("4 browsers already running").
 * That message reaches the site through workerFetch (err.status = 429). */
export function isPoolFullError(err: unknown): boolean {
  const msg = workerErrorText(err);
  // R2-P1-S08-L2: match only the pool message — the old bare
  // `|already running` alternative classified any 429 naming a
  // running job (e.g. "job already running") as pool-full.
  return errorStatus(err) === 429 && /4 browsers already running/i.test(msg);
}

/** S18-H8: the site-side per-pairing live-tab cap (2 per second pairing,
 * 4 for legacy) was hit — the route turns this into a 429 with the
 * caller's own cap in the message, not a 502 worker error. */
export function isLiveTabCapError(err: unknown): boolean {
  return err instanceof Error && /Live browser tab limit reached/.test(err.message);
}

/** Pool-full errors get one actionable line appended: the 4-context pool is
 * full because live browser tabs are open — close one first, then retry. */
export function withPoolFullHint(err: unknown): Error {
  if (!isPoolFullError(err)) return err instanceof Error ? err : new Error(String(err));
  // Pass1 A07-M12: fixed text — the worker body never rides along.
  return httpError('The live browser pool is full (4 browsers already running) — close a live tab in the Browser tab first, then retry.', 429);
}

/** The worker's JSON error body, parsed out of a workerFetch message
 * ('Browser worker HTTP 404: {"error":"..."}'), when it carries one. */
function workerErrorBody(err: unknown): unknown {
  const msg = workerErrorText(err);
  const start = msg.indexOf('{');
  const end = msg.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    return JSON.parse(msg.slice(start, end + 1)) as unknown;
  } catch {
    return undefined;
  }
}

/** A live session is gone (idle timeout, 60-min max life, or worker
 * restart): the worker answers 404 'live session not found' on every
 * live endpoint for that id. The Browser tab maps this to its one-tap
 * Restore affordance instead of the wake-retry loop — a dead session
 * cannot be woken back.
 *
 * S03-M1 (R1): a bare status-404 check misclassifies every other
 * worker 404 as a dead session — a missing download id (getLiveDownload
 * throws 404 'Download not found') showed Restore for a live tab, and
 * a worker deploy missing a route would too. Session-gone now requires
 * the worker's session-gone text as well as the 404.
 *
 * S03-L4 (R2): the match is structural FIRST — a machine code
 * (`code` / `error` === 'session_gone') or an `error` field that is
 * exactly the session-gone text. Only a non-JSON (prose) 404 falls
 * back to the regex below, and a structured 404 whose `error` field
 * says something else (a missing download, a missing route) is NOT
 * session-gone even if its prose would match. The durable contract is
 * the 'session_gone' code — the regex exists because the worker today
 * answers prose ('live session not found', owned by the worker's
 * live-session handlers); if the worker ever rewords it, the regex
 * silently degrades to a generic 502, so the worker should pin the
 * code.
 *
 * R1 L4: the structured `session_gone` code counts on ANY 4xx/5xx,
 * not only 404 — a worker that reports a dead session as 410/503
 * (restart, pool eviction) must still map to Restore, not to the
 * wake-retry loop. The prose/exact-text fallbacks stay 404-only: a
 * 410/503 prose body must never match by regex alone. */
export function isWorkerSessionGoneError(err: unknown): boolean {
  const status = errorStatus(err);
  if (typeof status !== 'number' || status < 400 || status > 599) return false;
  const body = workerErrorBody(err);
  if (isRecord(body)) {
    const code = strField(body, 'code') || strField(body, 'errorCode');
    if (code === 'session_gone') return true;
    const field = strField(body, 'error');
    if (field === 'session_gone') return true;
    // A structured non-404 without the machine code is not a dead
    // session, even when its text names one — only the code carries
    // across statuses (see above).
    if (status !== 404) return false;
    if (field && /^live session not found$|^session not found$/i.test(field.trim())) return true;
    // A structured 404 naming a different problem is not a dead
    // session — do not let the prose fallback below reclassify it.
    if (field) return false;
  }
  if (status !== 404) return false;
  return /live session not found|session not found/i.test(workerErrorText(err));
}

/** R3 S03-L2 — the worker's pause rejection, typed. While the user
 * has taken over a live session the worker rejects drive actions
 * with 409; the site used to recognise that only by the panel
 * regex-testing the worker's error text for "paused". Same
 * structural-first shape as isWorkerSessionGoneError: a machine code
 * (`code` / `errorCode` / `error` === 'paused') counts; a structured
 * 409 naming a different problem does not; only a non-JSON (prose)
 * 409 falls back to the regex. Routes answer 409 + `{ paused: true }`
 * for this, and the panel / agent tools branch on the flag. */
export function isWorkerPausedError(err: unknown): boolean {
  if (errorStatus(err) !== 409) return false;
  const body = workerErrorBody(err);
  if (isRecord(body)) {
    const code = strField(body, 'code') || strField(body, 'errorCode');
    if (code === 'paused') return true;
    const field = strField(body, 'error');
    // S08 L-2: exact match only (case-insensitive) — a structured 409
    // naming a different problem (e.g. 'session not paused') must not
    // count as a pause, matching isWorkerSessionGoneError. The old
    // /paused/i substring test classified it as paused.
    if (field && field.trim().toLowerCase() === 'paused') return true;
    // A structured 409 naming a different problem is not a pause —
    // do not let the prose fallback below reclassify it.
    if (field) return false;
  }
  return /paused/i.test(workerErrorText(err));
}

/** S03-M1: the download-lookup 404 ('Download not found') is a missing
 * file, never a dead session — the route answers a plain 404 for it
 * instead of sessionGone:true. */
export function isDownloadNotFoundError(err: unknown): boolean {
  if (errorStatus(err) !== 404) return false;
  return /download not found/i.test(workerErrorText(err));
}

/** R2-P3-S08-M1: URL-looking navigation targets named in browse_task
 * task text, normalised to absolute URLs for assertBrowserNavigationUrl.
 * Covers scheme URLs (http/https plus the dangerous schemes, which the
 * gate then refuses), protocol-relative //host, bracketed IPv6, and
 * bare localhost / IP-literal hosts (with a port/path always; bare
 * only right after a navigation verb, so a version number like
 * 10.0.0.5 in prose is not treated as a target). Ordinary prose with
 * no URL yields nothing. */
const MAX_TASK_NAVIGATION_TARGETS = 20;

/** Pass3 C07-H2: full extraction result — runBrowseTask fails closed
 * when ordinary targets exceed the DNS-check cap instead of
 * truncating (a 21st ordinary-looking domain resolving private was
 * deterministically crowded out of the gate). */
export function extractTaskNavigationTargetsDetailed(task: string): { targets: string[]; ordinaryCount: number } {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string): void => {
    let token = raw.replace(/[.,;:!?]+$/, '');
    while (/[)\]}>]$/.test(token) && !token.includes('(')) token = token.slice(0, -1).replace(/[.,;:!?]+$/, '');
    if (!token || seen.has(token)) return;
    seen.add(token);
    out.push(token);
  };
  const tail = String.raw`[^\s<>"'()\[\]{}]*`;
  // Pass3 C07-H2: Chromium strips tab/newline/CR inside URLs and
  // treats fullwidth colon/slashes and backslashes as URL syntax —
  // normalise all of those BEFORE extraction, or `ht\ttp:127.0.0.1`,
  // `http：／／127.0.0.1` and `http:\\127.0.0.1` extract nothing
  // while the browser resolves them to loopback.
  let normalised = task
    .replace(/[\u0009\u000a\u000d]/g, '')
    .replace(/[\u3002\uFF0E\uFF61]/g, '.')
    .replace(/\uFF1A/g, ':')
    .replace(/[\uFF0F\u29F8\uFF3C]/g, '/')
    .replace(/\\/g, '/');
  for (let i = 0; i < 4; i += 1) {
    normalised = normalised
      .replace(/(\d)\s*\.\s*(?=\d)/g, '$1.')
      .replace(/([a-z0-9-])\s+\.\s+([a-z0-9-])/gi, '$1.$2');
  }
  // Scheme URLs with ANY slash count (http:host, http:/host,
  // http://host all resolve the same in WHATWG/Chromium). The host
  // part must look host-like so prose like "note: see page" and
  // "https: the" extract nothing.
  const schemeHost = String.raw`(?:\[[0-9a-fA-F:]+\]|[a-z0-9-]+(?:\.[a-z0-9-]+)*)(?::\d+)?(?:/${tail})?`;
  for (const m of normalised.matchAll(new RegExp(String.raw`\b(https?|file|ftp|wss?):/*(${schemeHost})`, 'gi'))) {
    const hostPart = m[2].split(/[:/]/)[0];
    // A bare word after the scheme with no dot/port/path is prose
    // ("http: example"), not a navigation target.
    if (!hostPart.includes('.') && !m[2].includes(':') && !m[2].includes('/')
      && hostPart.toLowerCase() !== 'localhost' && !/^\d+$/.test(hostPart)) continue;
    push(`${m[1].toLowerCase()}://${m[2]}`);
  }
  for (const m of normalised.matchAll(new RegExp(String.raw`\b(?:javascript|data|vbscript|about|blob|chrome|view-source):${tail}`, 'gi'))) push(m[0]);
  for (const m of normalised.matchAll(new RegExp(String.raw`(?:^|[\s("'])\/\/${tail}`, 'g'))) {
    push(`https:${m[0].trim().replace(/^[("']/, '')}`);
  }
  for (const m of normalised.matchAll(new RegExp(String.raw`\[[0-9a-fA-F:]+\](?::\d+)?(?:\/${tail})?`, 'g'))) {
    push(`http://${m[0]}`);
  }
  // Pass3 C07-H2: short IP spellings (127.1, 0177.1, 127.0.1, bare 0)
  // resolve to loopback/0.0.0.0 in Chromium — they belong in the
  // bare-host set alongside dotted quads and decimal/hex/octal.
  const bareHost = String.raw`(?:[a-z0-9-]+\.)*localhost|\d{1,4}(?:\.\d{1,3}){1,3}|0x[0-9a-fA-F]+|0o[0-7]+|\d{7,}|0`;
  const withPortOrPath = new RegExp(String.raw`\b(?:${bareHost})(?::\d+(?:\/${tail})?|\/${tail})`, 'gi');
  for (const m of normalised.matchAll(withPortOrPath)) push(`http://${m[0]}`);
  const navVerb = /(?:open|visit|go to|navigate(?: to)?|browse(?: to)?|fetch|load|read|check|goto)\s+(?:the\s+|this\s+)?$/i;
  const bare = new RegExp(String.raw`\b(?:${bareHost})\b`, 'gi');
  for (const m of normalised.matchAll(bare)) {
    const before = normalised.slice(Math.max(0, (m.index ?? 0) - 40), m.index ?? 0);
    if (navVerb.test(before)) push(`http://${m[0]}`);
  }
  const domainCore = String.raw`(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}`;
  const fileExt = /\.(?:pdf|png|jpe?g|gif|svg|webp|json|txt|md|csv|zip|mp3|mp4|docx?|xlsx?)$/i;
  // Pass3 C07-H2: unlisted intranet suffixes (corp, home, localdomain,
  // onion-adjacent internal names) are suspicious anywhere, and known
  // single-label metadata names are targets even in prose.
  const privateSuffixRe = /(?:^|\.)(?:nip\.io|sslip\.io|lvh\.me|localtest\.me|local|internal|home\.arpa|lan|intranet|corp|home|localdomain|invalid|onion)$/;
  const privateSuffix = new RegExp(String.raw`\b${domainCore}(?::\d+)?(?:\/${tail})?`, 'gi');
  for (const m of normalised.matchAll(privateSuffix)) {
    const host = m[0].split(/[:/]/)[0].toLowerCase();
    if (privateSuffixRe.test(host)) push(`http://${m[0]}`);
  }
  for (const m of normalised.matchAll(/\b(?:instance-data|metadata\.google\.internal)\b(?:(?::\d+)?(?:\/[^\s<>"'()\[\]{}]*)?)/gi)) {
    push(`http://${m[0]}`);
  }
  const domainWithPortOrPath = new RegExp(String.raw`\b${domainCore}(?::\d+(?:\/${tail})?|\/${tail})`, 'gi');
  for (const m of normalised.matchAll(domainWithPortOrPath)) {
    if (!fileExt.test(m[0].split(/[:/]/)[0])) push(`http://${m[0]}`);
  }
  const bareDomain = new RegExp(String.raw`\b${domainCore}\b`, 'gi');
  for (const m of normalised.matchAll(bareDomain)) {
    if (fileExt.test(m[0])) continue;
    const before = normalised.slice(Math.max(0, (m.index ?? 0) - 40), m.index ?? 0);
    if (navVerb.test(before)) push(`http://${m[0]}`);
  }
  // Single-label intranet names after a nav verb / with port/path
  // (`open instance-data`, `open fileserver:8080/x`) — a bare
  // hyphenated word in prose stays prose.
  const singleLabelPort = new RegExp(String.raw`\b([a-z][a-z0-9-]{1,62}):\d+(?:\/${tail})?`, 'gi');
  for (const m of normalised.matchAll(singleLabelPort)) {
    if (fileExt.test(m[1])) continue;
    push(`http://${m[0]}`);
  }
  const singleLabelPath = new RegExp(String.raw`\b([a-z][a-z0-9-]{1,62})\/${tail}`, 'gi');
  for (const m of normalised.matchAll(singleLabelPath)) {
    if (fileExt.test(m[1])) continue;
    const before = normalised.slice(Math.max(0, (m.index ?? 0) - 40), m.index ?? 0);
    if (navVerb.test(before)) push(`http://${m[0]}`);
  }
  const bareSingle = /\b([a-z][a-z0-9]*-[a-z0-9-]+)\b/gi;
  for (const m of normalised.matchAll(bareSingle)) {
    const before = normalised.slice(Math.max(0, (m.index ?? 0) - 40), m.index ?? 0);
    if (navVerb.test(before)) push(`http://${m[0]}`);
  }
  const suspicious = (t: string): boolean => {
    if (/^(?:file|ftp|wss?|javascript|data|vbscript|about|blob|chrome|view-source):/i.test(t) && !/^https?:/i.test(t)) return true;
    let host = '';
    try { host = new URL(t).hostname.toLowerCase(); } catch { return true; }
    if (host === 'localhost' || host.endsWith('.localhost')) return true;
    if (/^\d{1,3}(?:\.\d{1,3}){0,3}$/.test(host)) return true;
    if (/^(?:0x[0-9a-f]+|0o[0-7]+|\d{7,})$/.test(host)) return true;
    if (host.includes(':')) return true;
    if (!host.includes('.')) return true; // single-label intranet
    return privateSuffixRe.test(host);
  };
  const risky = out.filter(suspicious);
  const ordinary = out.filter((t) => !suspicious(t));
  return { targets: [...risky, ...ordinary.slice(0, MAX_TASK_NAVIGATION_TARGETS)], ordinaryCount: ordinary.length };
}

export function extractTaskNavigationTargets(task: string): string[] {
  return extractTaskNavigationTargetsDetailed(task).targets;
}

/** POST /api/browse {task, url?} — returns the worker's summary/result text.
 * R2 M-3: single-shot POST through the primary→secondary failover —
 * a primary outage used to fail browse_task outright while the spare
 * sat idle. Same retry discipline startLiveSession already accepts
 * (a transport/5xx failure before execution may have executed on
 * the primary, but the worker call is idempotent enough for a task
 * retry — and a dead primary is worse than a duplicate task). */
/** Pass1 A07-M5: one idempotency key per create, reused verbatim on
 * the failover retry so a worker that dedupes creates never runs the
 * same create twice when the first response was lost. */
function newIdempotencyKey(): string {
  return `idem-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export async function runBrowseTask(task: string, url?: string): Promise<string> {
  // R2-P2-S08-H1/M1: scheme + SSRF gate at the client boundary —
  // a file:// or private-IP url never reaches the worker.
  if (url) await assertBrowserNavigationUrl(url);
  // R2-P3-S08-M1: the task text is a navigation path too — the worker
  // agent opens pages named in it, so every URL-looking target in the
  // text runs the same gate before the task is forwarded. Residual
  // (worker-side requirement, cannot be enforced from this repo): a
  // public page that redirects / JS-navigates to a private target is
  // followed by the worker browser — the worker must intercept
  // requests and refuse private/loopback/metadata targets itself.
  const extracted = extractTaskNavigationTargetsDetailed(task);
  if (extracted.ordinaryCount > MAX_TASK_NAVIGATION_TARGETS) {
    throw new Error(`Browse task names too many sites (${extracted.ordinaryCount} ordinary targets, max ${MAX_TASK_NAVIGATION_TARGETS} checked) — split the task so every site can be safety-checked before browsing.`);
  }
  for (const target of extracted.targets) {
    await assertBrowserNavigationUrl(target);
  }
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  const { body } = await workerFetchWithFallback(cfg, '/api/browse', {
    method: 'POST',
    body: JSON.stringify({ task, ...(url ? { url } : {}), idempotencyKey: newIdempotencyKey() }),
  }, 180000);
  const text = strField(body, 'result') || strField(body, 'summary') || strField(body, 'text') || (typeof body === 'string' ? body : '');
  return text.slice(0, 6000);
}

export interface BrowseJobInput {
  type?: string;
  url: string;
  selector?: string;
  clip?: { x: number; y: number; width: number; height: number };
  fields?: Array<{ selector: string; value: string }>;
  submit?: boolean;
  allowPassword?: boolean;
  checkoutApproved?: boolean;
  cookies?: Array<{ name: string; value: string; domain?: string }>;
}

export interface BrowseJobResult {
  jobId: string;
  workerUrl: string;
  /** B09-M2: ownership record persisted at creation. */
  recorded?: boolean;
  status: string;
  result?: string;
  error?: string;
}

const TERMINAL_OK = new Set(['done', 'completed', 'success']);
const TERMINAL_FAIL = new Set(['failed', 'error', 'cancelled']);
const NEEDS_USER = new Set(['paused', 'paused-needs-user', 'needs-user', 'waiting-user', 'challenge']);

/**
 * Create a job on the worker and poll it (5 s interval, up to 10 min).
 * Heavy/long jobs prefer the secondary worker when one is configured;
 * a job is always polled on the worker that created it.
 *
 * R2 M-3: creation goes through the primary→secondary failover (or
 * secondary-first when preferSecondary is set) and the answering
 * worker is recorded as `base` — the poll already follows a fixed
 * base, so a job created on the secondary is polled there. Before
 * this, creation hard-coded the primary and no caller ever passed
 * preferSecondary, so a primary outage failed browse_job outright.
 *
 * MEDIUM bug fix: the old poll ignored cancellation (a stopped turn kept
 * polling up to 10 min) and swallowed EVERY transport error forever
 * (`continue` with no counter), so a dead worker hung the turn for the
 * full 10 min. Now: `opts.isCancelled` is checked before every poll and
 * the poll returns immediately as 'cancelled'; after 5 CONSECUTIVE
 * transport errors the poll fails fast instead of waiting out the deadline.
 */
/** Pass3 C07-M6: best-effort worker cancel for a job (by id, or by
 * the create idempotency key when the create response was lost).
 * Older workers may not expose the endpoint — failure is swallowed;
 * the job then runs out on the worker (stated residual). */
async function cancelBrowseJobOnWorker(cfg: WorkerConfig, base: string, idOrKey: string): Promise<void> {
  try {
    await workerFetch(cfg, base, `/api/job/${encodeURIComponent(idOrKey)}/cancel`, { method: 'POST', body: '{}' }, 10000);
  } catch { /* best effort */ }
}

export async function runBrowseJob(input: BrowseJobInput, opts?: { preferSecondary?: boolean; isCancelled?: () => boolean; onCreated?: (jobId: string, workerUrl: string) => Promise<boolean> }): Promise<BrowseJobResult> {
  if (!input.url) throw new Error('browse_job requires a url.');
  // R2-P2-S08-H1/M1: scheme + SSRF gate (see assertBrowserNavigationUrl).
  await assertBrowserNavigationUrl(input.url);
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  // Flat top-level JSON body — never wrapped in `params`.
  if (opts?.isCancelled?.()) return { jobId: '', workerUrl: cfg.primaryUrl, recorded: false, status: 'cancelled', error: 'Cancelled by the user before the job started.' };
  const jobIdempotencyKey = newIdempotencyKey();
  const createBody = JSON.stringify({ type: input.type || 'read', ...input, idempotencyKey: jobIdempotencyKey });
  let created: unknown;
  let base = cfg.primaryUrl;
  try {
    if (input.submit) {
      // Pass1 A07-M5: a form-submitting job must never execute twice —
      // a primary that executed but answered 5xx (or whose response
      // was lost) must not fail over to a second create. One attempt
      // on the preferred worker; the idempotency key above covers a
      // deduping worker, this covers the rest.
      base = opts?.preferSecondary && cfg.secondaryUrl ? cfg.secondaryUrl : cfg.primaryUrl;
      created = await workerFetch(cfg, base, '/api/job', { method: 'POST', body: createBody }, 30000);
    } else if (opts?.preferSecondary && cfg.secondaryUrl) {
      // Heavy/long jobs prefer the secondary: try it first, fall back
      // to the primary on a retryable failure (same rule as
      // workerFetchWithFallback, other way round).
      try {
        created = await workerFetch(cfg, cfg.secondaryUrl, '/api/job', {
          method: 'POST',
          body: createBody,
        }, 30000);
        base = cfg.secondaryUrl;
      } catch (secondaryErr: unknown) {
        if (!isRetryableWorkerError(secondaryErr)) throw secondaryErr;
        // Pass3 C07-M6: the secondary may have created the job and
        // lost the response — cancel by idempotency key before the
        // primary create so a side-effecting job never runs twice.
        await cancelBrowseJobOnWorker(cfg, cfg.secondaryUrl, jobIdempotencyKey);
        created = await workerFetch(cfg, cfg.primaryUrl, '/api/job', {
          method: 'POST',
          body: createBody,
        }, 30000);
        base = cfg.primaryUrl;
      }
    } else if (cfg.secondaryUrl) {
      // Pass3 C07-M6: manual failover (not workerFetchWithFallback)
      // so an ambiguous primary failure cancels by idempotency key
      // before the secondary create — no double execution.
      try {
        created = await workerFetch(cfg, cfg.primaryUrl, '/api/job', { method: 'POST', body: createBody }, 30000);
        base = cfg.primaryUrl;
      } catch (primaryErr: unknown) {
        if (!isRetryableWorkerError(primaryErr)) throw primaryErr;
        await cancelBrowseJobOnWorker(cfg, cfg.primaryUrl, jobIdempotencyKey);
        created = await workerFetch(cfg, cfg.secondaryUrl, '/api/job', { method: 'POST', body: createBody }, 30000);
        base = cfg.secondaryUrl;
      }
    } else {
      created = await workerFetch(cfg, cfg.primaryUrl, '/api/job', { method: 'POST', body: createBody }, 30000);
      base = cfg.primaryUrl;
    }
  } catch (err: unknown) {
    // Pool full (4 live tabs open): surface the close-a-tab guidance
    // instead of a bare worker 429 — the job needs a free context.
    throw withPoolFullHint(err);
  }
  const jobId = strField(created, 'jobId') || strField(created, 'id') || '';
  if (!jobId) throw new Error('Browser worker did not return a job id.');
  // B09-M2: record ownership at CREATION, before the up-to-10-minute
  // poll — a restart during polling must not orphan a paused job.
  let recorded = true;
  if (opts?.onCreated) {
    recorded = await opts.onCreated(jobId, base).catch(() => false);
  }
  if (opts?.isCancelled?.()) {
    await cancelBrowseJobOnWorker(cfg, base, jobId);
    return { jobId, workerUrl: base, recorded, status: 'cancelled', error: 'Cancelled by the user.' };
  }
  const deadline = Date.now() + 10 * 60 * 1000;
  const MAX_CONSECUTIVE_TRANSPORT_ERRORS = 5;
  let consecutiveErrors = 0;
  let last: unknown = {};
  while (Date.now() < deadline) {
    if (opts?.isCancelled?.()) {
      await cancelBrowseJobOnWorker(cfg, base, jobId);
      return { jobId, workerUrl: base, recorded, status: 'cancelled', error: 'Cancelled by the user.' };
    }
    await new Promise((r) => setTimeout(r, 5000));
    if (opts?.isCancelled?.()) {
      await cancelBrowseJobOnWorker(cfg, base, jobId);
      return { jobId, workerUrl: base, recorded, status: 'cancelled', error: 'Cancelled by the user.' };
    }
    try {
      last = await workerFetch(cfg, base, `/api/job/${encodeURIComponent(jobId)}`, {}, 30000);
      consecutiveErrors = 0;
    } catch (err: unknown) {
      // R2-P1-S08-M1: a 4xx is NOT a transport error — the worker
      // answered and the poll itself is wrong or the job is gone
      // (the normal outcome when a Render Free restart drops the
      // job). Fail fast with the real error instead of waiting out
      // 5 × 5 s and reporting "worker unreachable".
      const pollStatus = errorStatus(err);
      if (typeof pollStatus === 'number' && pollStatus >= 400 && pollStatus < 500) {
        return { jobId, workerUrl: base, recorded, status: 'error', error: `Browser worker poll failed: ${errorMessage(err) || String(err)}`.slice(0, 200) };
      }
      // Transport error: a few are tolerated (Render free sleeps, worker
      // restarts), but a dead worker must fail fast instead of hanging
      // the turn for the full 10 minutes.
      consecutiveErrors++;
      if (consecutiveErrors >= MAX_CONSECUTIVE_TRANSPORT_ERRORS) {
        return { jobId, workerUrl: base, recorded, status: 'error', error: `Browser worker unreachable after ${String(consecutiveErrors)} consecutive poll failures: ${errorMessage(err) || String(err)}`.slice(0, 200) };
      }
      continue;
    }
    const status = (strField(last, 'status') ?? '').toLowerCase();
    if (TERMINAL_OK.has(status)) {
      const result: unknown = isRecord(last) ? last.result : undefined;
      return { jobId, workerUrl: base, recorded, status, result: typeof result === 'string' ? result.slice(0, 4000) : JSON.stringify(result ?? '').slice(0, 4000) };
    }
    if (TERMINAL_FAIL.has(status)) {
      return { jobId, workerUrl: base, recorded, status, error: ((isRecord(last) ? toDisplayString(last.error) : '') || 'Job failed').slice(0, 300) };
    }
    if (NEEDS_USER.has(status)) {
      return {
        jobId,
        workerUrl: base,
        // C09-M1: the paused path must carry `recorded` too — omitting
        // it made execBrowseJob promise browse_resume for a job whose
        // ownership record never landed.
        recorded,
        status,
        error: 'Job paused — it needs you (CAPTCHA / login). Solve the challenge in your browser, then resume the job.',
      };
    }
  }
  return { jobId, workerUrl: base, recorded, status: 'timeout', error: 'Job did not finish within 10 minutes.' };
}

/** POST /api/screenshot {url, selector?, clip?, viewport?} → {jpegBase64, width, height}.
 * viewport is forwarded to the worker as-is; the worker applies it with
 * page.setViewportSize when it supports it. Callers MUST check the returned
 * width — an older worker ignores viewport and returns its default desktop
 * shot instead (see runVisualQA's mobile check).
 *
 * C1 (2026-12-02): /projects is auth-gated, so a same-origin preview
 * screenshot must carry the nexus_auth cookie or the worker photographs
 * a 401 page. The cookie goes ONLY to the site's own host (from the
 * public-origin env vars) — never to any other URL.
 *
 * R2 M-3: through the primary→secondary failover — visual QA and
 * browse_vision used to die with a primary outage while the spare sat
 * idle (same single-shot retry discipline as runBrowseTask). */
export async function getScreenshot(url: string, selector?: string, viewport?: { width: number; height: number }, pairingId?: string | null, opts: { maxJpegBytes?: number } = {}): Promise<{ jpegBase64: string; width?: number; height?: number }> {
  // R2-P2-S08-H1/M1: scheme + SSRF gate (see assertBrowserNavigationUrl).
  await assertBrowserNavigationUrl(url);
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  let body: unknown;
  try {
    const cookies = screenshotAuthCookies(url, pairingId);
    ({ body } = await workerFetchWithFallback(cfg, '/api/screenshot', {
      method: 'POST',
      body: JSON.stringify({ url, ...(selector ? { selector } : {}), ...(viewport ? { viewport } : {}), ...(cookies ? { cookies } : {}) }),
      // RAM S12: cap the body at the caller's usable size (default
      // the largest consumer's 150 KB) instead of the 16M-char
      // default — an oversize shot is cut off mid-stream with a 413
      // the caller maps to its existing too-large skip, no retry.
      maxBodyChars: screenshotBodyCapChars(opts.maxJpegBytes ?? MAX_SCREENSHOT_JPEG_BYTES),
    }, 60000));
  } catch (err: unknown) {
    // Pool full (4 live tabs open): the screenshot needs a free context —
    // tell the caller to close a live tab first.
    throw withPoolFullHint(err);
  }
  const jpegBase64 = strField(body, 'jpegBase64') || strField(body, 'jpeg') || strField(body, 'image') || '';
  if (!jpegBase64) throw new Error('Browser worker returned no screenshot (the worker may not expose /api/screenshot).');
  return { jpegBase64, width: numField(body, 'width'), height: numField(body, 'height') };
}

/** The auth + pairing cookies for a same-origin screenshot, or
 * undefined for any other URL (or when there is neither a token nor a
 * pairing id). The worker applies them before loading the page
 * (POST /api/screenshot accepts Playwright-shape cookies).
 * SEC-H1 (Phase 2): the turn's pairing id rides along as the
 * nexus_pair_id cookie — "no pairing cookie means no data access", so
 * a screenshot of the site's own /projects preview would 403 without
 * it. Only a well-formed 32-hex id is ever sent. SERVER LOCK REMOVED
 * (2026-12-05): the token is null, so the pairing cookie rides on its
 * own, without the auth cookie. Exported for tests
 * (SEC-H1 close: the pairing cookie must ride along). */
export function screenshotAuthCookies(url: string, pairingId?: string | null): Array<{ name: string; value: string; domain: string; path: string; httpOnly: boolean; secure: boolean; sameSite: 'Lax' }> | undefined {
  const token = getServerAuthToken();
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return undefined;
  }
  const host = parsedUrl.hostname.toLowerCase();
  // Pass1 A07-L2: pin scheme + port as well as hostname — another
  // service on the same host (http, other port) must not receive the
  // pairing/auth cookies.
  const selfOrigins = [process.env.RENDER_EXTERNAL_URL, process.env.SITE_URL, process.env.PUBLIC_URL]
    .map((o) => {
      if (!o) return '';
      try {
        return new URL(o).origin.toLowerCase();
      } catch {
        return '';
      }
    })
    .filter((h) => h.length > 0);
  if (!selfOrigins.includes(parsedUrl.origin.toLowerCase())) return undefined;
  // SERVER LOCK REMOVED (2026-12-05): the token is null, so the auth
  // cookie is attached only when a token exists — the pairing cookie
  // rides on its own. Without it a screenshot of the site's own
  // /projects preview would 403 at the pairing gate.
  // Pass2 B07-H2: explicit flags — Playwright addCookies defaults
  // httpOnly/secure to false, which would let agent-generated
  // preview JS read the pairing cookie via document.cookie.
  // secure only on https (a secure cookie on an http self-origin
  // would never be sent and the screenshot would 403).
  const secure = parsedUrl.protocol === 'https:';
  const flags = { httpOnly: true, secure, sameSite: 'Lax' as const };
  const cookies: Array<{ name: string; value: string; domain: string; path: string; httpOnly: boolean; secure: boolean; sameSite: 'Lax' }> = [];
  if (token) {
    cookies.push({ name: SERVER_AUTH_COOKIE, value: token, domain: host, path: '/', ...flags });
  }
  if (pairingId && /^[0-9a-f]{32}$/.test(pairingId)) {
    cookies.push({ name: PAIRING_COOKIE, value: pairingId, domain: host, path: '/', ...flags });
  }
  return cookies.length > 0 ? cookies : undefined;
}

/** POST /api/job/:id/resume {cookies} — resume a paused job after the user solved a challenge.
 * R-LOW-7: accepts the worker URL the job actually runs on — a job
 * started on the secondary worker used to be resumed on the primary,
 * where the job id does not exist. Defaults to the primary URL. */
export async function resumeBrowseJob(jobId: string, cookies: LiveSessionCookie[], workerUrl?: string): Promise<boolean> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  // R3 L-3: an empty jobId used to reach the worker as
  // POST /api/job//resume — guard here (and in execBrowseResume, which
  // refuses it with a plain message before any harvest) so a malformed
  // path is never sent to the worker from any caller.
  if (!jobId) throw new Error('resumeBrowseJob needs a jobId from a paused browse_job.');
  const base = pinnedWorkerBase(cfg, workerUrl);
  // Pass3 C07-L10: harvested cookies run the same validate+clean as
  // the inject route before forwarding (empty stays allowed).
  let cleaned: LiveSessionCookie[] = [];
  if (Array.isArray(cookies) && cookies.length > 0) {
    const shapeError = validateLiveSessionCookies(cookies);
    if (shapeError) throw new Error(shapeError);
    cleaned = cleanLiveSessionCookies(cookies);
  }
  await workerFetch(cfg, base, `/api/job/${encodeURIComponent(jobId)}/resume`, {
    method: 'POST',
    body: JSON.stringify({ cookies: cleaned }),
  }, 30000);
  return true;
}

/** GET /health — wake/keep-alive ping. R1 H2: either worker
 * answering counts — a dead primary must not read as "no worker"
 * while the secondary is up (startLiveSession then creates the
 * session there). */
let workerLastReadyAtMs = 0;
let workerWakeInFlight: { promise: Promise<boolean>; deadlineMs: number } | null = null;
/** Test seam: forget the recent-ready wake cache. */
export function resetWorkerWakeCacheForTests(): void {
  workerLastReadyAtMs = 0;
  workerWakeInFlight = null;
}

export async function pingWorker(): Promise<boolean> {
  const cfg = getWorkerConfig();
  if (!cfg) return false;
  try {
    await workerFetchWithFallback(cfg, '/health', {}, 10000);
    workerLastReadyAtMs = Date.now();
    return true;
  } catch {
    return false;
  }
}

/** Wake-before-connect for the Render Free worker: it sleeps after 15 min
 * idle, so the first call after a lull fails while the instance boots
 * (cold start ~30-60 s). Poll /health until it answers ok, up to
 * `timeoutMs` (default 90 s) — the caller's stream/session then proceeds
 * instead of failing fast. Returns true when the worker answered, false
 * on timeout (or when the worker is not configured — no pointless wait).
 * Never throws. */
export async function waitForWorkerReady(timeoutMs = 90000, intervalMs = 5000, signal?: AbortSignal): Promise<boolean> {
  if (!getWorkerConfig()) return false;
  // Pass1 A07-L14: a worker that answered moments ago needs no wake
  // poll at all (tab-open latency on the hot path).
  if (Date.now() - workerLastReadyAtMs < 30_000) return true;
  if (signal?.aborted) return false;
  const deadline = Date.now() + timeoutMs;
  // Pass1 A07-H2: one shared wake loop — N concurrent starts used to
  // run N ping loops against a sleeping worker. A caller whose
  // deadline outlasts the shared loop re-enters for the remainder.
  for (;;) {
    if (!workerWakeInFlight) {
      const loop = (async (): Promise<boolean> => {
        for (;;) {
          if (await pingWorker()) return true;
          if (Date.now() >= deadline) return false;
          await new Promise((resolve) => { setTimeout(resolve, intervalMs); });
        }
      })();
      workerWakeInFlight = { promise: loop, deadlineMs: deadline };
      void loop.finally(() => {
        if (workerWakeInFlight?.promise === loop) workerWakeInFlight = null;
      });
    }
    const shared = workerWakeInFlight;
    // Pass3 C07-M1: a disconnected caller stops waiting immediately
    // instead of holding the start queue through the whole wake.
    const woke = signal
      ? await Promise.race([
          shared.promise,
          new Promise<boolean>((resolve) => {
            if (signal.aborted) resolve(false);
            else signal.addEventListener('abort', () => resolve(false), { once: true });
          }),
        ])
      : await shared.promise;
    if (signal?.aborted) return false;
    if (woke) return true;
    if (Date.now() >= deadline) return false;
    // Shared loop gave up before our deadline — loop again for the rest.
  }
}

/** Keep-alive while a live tab streams over the screencast WebSocket.
 * The WS carries frames but never touches the worker session, and a
 * silent WS does not count as HTTP traffic for Render's 15-min sleep —
 * so a tab left open with no input would idle-die after 10 min and the
 * worker instance could sleep mid-task. Every `intervalMs` (default
 * 5 min — well under both limits) this fetches one frame: the worker's
 * frame handler touches the session AND the request itself keeps the
 * Render instance awake. One tiny JPEG per interval per open tab.
 * Returns a stop function — call it the moment the tab closes or the
 * session ends; never ping 24/7. Stops itself after 3 consecutive
 * failures (the session is gone) and reports that self-stop via
 * `onDeath` (R2-P2-S18-L4) so a registry entry can be revived by a
 * later re-report instead of silently staying dead. */
export function startLiveKeepAlive(
  sessionId: string,
  intervalMs = 5 * 60 * 1000,
  onDeath?: () => void,
): () => void {
  let stopped = false;
  let consecutiveFailures = 0;
  const timer = setInterval(() => {
    if (stopped) return;
    void getLiveFrame(sessionId).then(() => {
      consecutiveFailures = 0;
    }).catch(() => {
      consecutiveFailures += 1;
      if (consecutiveFailures >= 3) {
        stopped = true;
        clearInterval(timer);
        try {
          onDeath?.();
        } catch {
          /* a death listener must never break the timer */
        }
      }
    });
  }, intervalMs);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

// ---------------------------------------------------------------------------
// Live browser sessions (live Browser tab) — the worker half exposes:
//   POST /api/live/start, POST /api/live/:id/action, POST /api/live/:id/input,
//   POST /api/live/:id/close, GET /api/live/:id/frame (+ screencast stream).
// The worker key stays server-side: these functions are never called from
// the frontend — the frontend talks to /api/browser/live/* on this server,
// which proxies here. A session is one live page shared by the agent's
// browser_* tools (via execCtx.liveSessionId) and the user's Browser tab.
// ---------------------------------------------------------------------------

export interface LiveSessionInfo {
  id: string;
  url?: string;
  width?: number;
  height?: number;
  paused?: boolean;
  /** R2 M-4: true when the session was created on the secondary
   * worker (primary down at create time). The panel shows a notice:
   * the stored sign-in cookies are mirrored to the secondary on
   * import, but a mirror made while the secondary was down (or an
   * import from before the mirror existed) does not reach it, so a
   * secondary tab may open unsigned. Absent = primary (the common
   * case, and every pre-fix session). */
  createdOnSecondary?: boolean;
}

// S18-H8 — live-session ownership (site side). The worker pool is one
// shared pool of 4 contexts and the worker key stays server-side, so
// every path to a live session goes through this server: ownership is
// enforced here, in the HTTP routes and the screencast WS proxy.
//   owner = the pairing (ownerKey) that opened the session; 'legacy'
//   for the owner's own browser / Bearer-only app clients.
//   cap   = 2 live tabs per non-legacy pairing, 4 for legacy (the
//           worker pool holds 4 total — two pairings at 2 each fill it).
// Sessions expire on the worker after 60 min max life, so records older
// than that are pruned; when the cap would block, the oldest owned
// session is probed (a dead one is dropped) before refusing.
const LIVE_OWNER_TTL_MS = 60 * 60 * 1000;
const LIVE_CAP_OWNER = 4;
const LIVE_CAP_OTHER = 2;
/** R1 H2 — which worker a live session runs on. A session created
 * on the secondary (primary down at create time) is recorded here
 * with its owner, so every later call goes straight to that worker
 * instead of 404ing on the primary (same idea as resumeBrowseJob's
 * per-job workerUrl). Absent = the primary (every pre-fix record,
 * and the common case). */
interface LiveSessionOwnerRecord { owner: string; createdAtMs: number; lastSeenMs?: number; cookieStoreExempt?: boolean; workerUrl?: string }
const liveSessionOwners = new Map<string, LiveSessionOwnerRecord>();

/** Durable live-session owners (R4 S03-M5): the map used to be
 * process-local, so a site restart orphaned every live tab — the
 * worker sessions survived, but the site forgot who owned them and
 * every paired browser 403'd on its own tab. The map is now persisted
 * like the cookie claims: one Firestore document
 * (nexus_users/{uid}/serverState/live-session-owners) is the durable
 * home and data/live-session-owners.json is the offline fallback /
 * local mirror (same cloud-first merge rule — a stale file never
 * overrides a Firestore record). Boot hydrates it before listen();
 * readoptLiveSessions() then verifies each recorded session against
 * the worker and drops the dead ones, so a restart re-binds the
 * surviving tabs instead of orphaning them. Records still expire by
 * TTL (60 min, the worker's max session life) and are pruned on
 * access; a record for a session that died while the site was down
 * fails the worker call with sessionGone (the panel already shows
 * Restore for that), never with a misleading 403. */
export type LiveSessionOwnersSnapshot = Record<string, LiveSessionOwnerRecord>;

let liveSessionOwnersFileOverride: string | null = null;
/** Test-only override for the live-session owners file. Production
 * never sets it. */
export function setLiveSessionOwnersFileForTests(filePath: string | null): void {
  liveSessionOwnersFileOverride = filePath;
  liveOwnersLoaded = false;
  liveOwnersHydrated = false;
  liveOwnersHydratePromise = null;
  liveOwnersLastHydrateAttemptMs = 0;
  liveOwnersHydrateCooldownUntilMs = 0;
  liveOwnersWriteSeq = 0;
  liveOwnersDeletedBeforeHydrate.clear();
  liveOwnersLastSavedIds = new Set();
}

function liveSessionOwnersFilePath(): string {
  return liveSessionOwnersFileOverride
    || path.join(path.resolve(process.cwd(), 'data'), 'live-session-owners.json');
}

let liveOwnersLoaded = false;
let liveOwnersMirror: CloudMirror<LiveSessionOwnersSnapshot> | null | undefined = undefined;
let liveOwnersHydrated = false;
let liveOwnersHydratePromise: Promise<{ settled: boolean; fromCloud: boolean }> | null = null;
let liveOwnersLastHydrateAttemptMs = 0;
/** R2-P1-S16-L4 (S07-H1): counts local live-session writes (start /
 * adopt / close / re-adoption). A hydrate that started before a write
 * landed must never clobber that write with a stale whole-document
 * cloud snapshot — see hydrateLiveSessionOwnersFromCloud. */
let liveOwnersWriteSeq = 0;
/** R2-P3-S07-H2/M3: ids closed/pruned while unhydrated (diffed at
 * save time) — the merge must not adopt them back from the cloud. */
const liveOwnersDeletedBeforeHydrate = new Set<string>();
let liveOwnersLastSavedIds = new Set<string>();
const LIVE_OWNERS_HYDRATE_RETRY_MS = 60_000;
/** R2-P2-S07-M1: bound on awaiting the in-flight hydrate in
 * ensureLiveSessionOwnersReady (same 10 s shape as the pairing /
 * session-owner registries) plus a file-only cooldown after a
 * timeout, so a hung Firestore load cannot stall every live route. */
const LIVE_OWNERS_HYDRATE_TIMEOUT_MS = 10_000;
const LIVE_OWNERS_HYDRATE_COOLDOWN_MS = 60_000;
let liveOwnersHydrateCooldownUntilMs = 0;

/** Install the cloud mirror (production: initDurableRegistries at
 * boot; tests: an in-memory fake). Pass null for explicit no-cloud. */
export function setLiveSessionOwnersMirror(mirror: CloudMirror<LiveSessionOwnersSnapshot> | null): void {
  liveOwnersMirror = mirror;
  liveOwnersHydrated = false;
  liveOwnersHydratePromise = null;
  liveOwnersLastHydrateAttemptMs = 0;
  liveOwnersHydrateCooldownUntilMs = 0;
  liveOwnersWriteSeq = 0;
  liveOwnersDeletedBeforeHydrate.clear();
  liveOwnersLastSavedIds = new Set();
}
/** Test-only alias with the ForTests naming used by the other setters. */
export function setLiveSessionOwnersMirrorForTests(mirror: CloudMirror<LiveSessionOwnersSnapshot> | null): void {
  setLiveSessionOwnersMirror(mirror);
}

/** Snapshot of the map for the cloud mirror / file. */
function liveOwnersSnapshot(): LiveSessionOwnersSnapshot {
  const out: LiveSessionOwnersSnapshot = {};
  for (const [id, rec] of liveSessionOwners) {
    out[id] = {
      owner: rec.owner,
      createdAtMs: rec.createdAtMs,
      ...(rec.lastSeenMs ? { lastSeenMs: rec.lastSeenMs } : {}),
      ...(rec.cookieStoreExempt ? { cookieStoreExempt: true } : {}),
      ...(rec.workerUrl ? { workerUrl: rec.workerUrl } : {}),
    };
  }
  return out;
}

/** Pass1 A07-M11/M10: sanitise a live-owner snapshot from file/cloud —
 * entry-count cap (pool is 4; 64 is generous), bounded id/owner
 * charsets, finite timestamps clamped to <= now (a future-dated record
 * never pruned), workerUrl shape-validated (pinning at use is M7). */
export function sanitizeLiveOwnersSnapshot(raw: unknown): LiveSessionOwnersSnapshot {
  const out: LiveSessionOwnersSnapshot = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const now = Date.now();
  const entries: Array<[string, LiveSessionOwnerRecord]> = [];
  for (const [id, rec] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) continue;
    if (!rec || typeof rec !== 'object') continue;
    const r = rec as Record<string, unknown>;
    if (typeof r.owner !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(r.owner)) continue;
    const createdRaw = typeof r.createdAtMs === 'number' && Number.isFinite(r.createdAtMs) ? r.createdAtMs : 0;
    const workerUrl = typeof r.workerUrl === 'string' ? validateWorkerBaseUrl(r.workerUrl) : null;
    const lastSeenRaw = typeof r.lastSeenMs === 'number' && Number.isFinite(r.lastSeenMs) ? r.lastSeenMs : 0;
    entries.push([id, {
      owner: r.owner,
      createdAtMs: Math.min(Math.max(0, createdRaw), now),
      ...(lastSeenRaw > 0 ? { lastSeenMs: Math.min(lastSeenRaw, now) } : {}),
      ...(r.cookieStoreExempt === true ? { cookieStoreExempt: true } : {}),
      ...(workerUrl ? { workerUrl } : {}),
    }]);
  }
  entries.sort((a, b) => b[1].createdAtMs - a[1].createdAtMs);
  for (const [id, rec] of entries.slice(0, 64)) out[id] = rec;
  return out;
}

/** Parse the owners file (no cache): the snapshot plus its mtime, or
 * null when there is no file / it is unreadable. */
function readLiveOwnersFileSnapshot(): { owners: LiveSessionOwnersSnapshot; mtimeMs: number } | null {
  const file = liveSessionOwnersFilePath();
  try {
    const parsed: unknown = JSON.parse(readFileSyncCapped(file));
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(file).mtimeMs;
    } catch {
      /* keep 0 */
    }
    return { owners: sanitizeLiveOwnersSnapshot(parsed), mtimeMs };
  } catch {
    return null;
  }
}

/** File write only (atomic tmp-file + rename). S08 M-3: best-effort
 * — a disk failure is logged, never thrown, matching saveBrowseJobs.
 * Callers include sync ownership-gate accessors and functions whose
 * contract promises they never throw, so a throw here would turn an
 * ownership check into a route 500 or orphan a live session. */
function writeLiveOwnersFile(snapshot: LiveSessionOwnersSnapshot): void {
  try {
    const file = liveSessionOwnersFilePath();
    atomicWriteFileSync(file, JSON.stringify(snapshot, null, 2));
  } catch (err: unknown) {
    console.error('[browser] Failed to persist live-session owners (in-memory record kept):', err);
  }
}

/** Persist the map: file synchronously + write-through to the durable
 * home (fire-and-forget — the file already holds it; callers await
 * flushLiveSessionOwnersToCloud() where durability must precede the
 * response). A failed cloud save resolves, never throws. */
function saveLiveSessionOwners(): void {
  liveOwnersWriteSeq += 1;
  const snapshot = liveOwnersSnapshot();
  // R2-P3-S07-H2: record pre-hydrate deletions (close/prune/readopt
  // all funnel through this save) so the merge cannot resurrect a
  // closed session's owner record from the cloud snapshot.
  if (!liveOwnersHydrated && liveOwnersMirror) {
    for (const id of liveOwnersLastSavedIds) {
      if (!liveSessionOwners.has(id)) liveOwnersDeletedBeforeHydrate.add(id);
    }
    for (const id of liveSessionOwners.keys()) liveOwnersDeletedBeforeHydrate.delete(id);
  }
  liveOwnersLastSavedIds = new Set(liveSessionOwners.keys());
  writeLiveOwnersFile(snapshot);
  // NOTE: a write does NOT mark the merge done (see
  // saveCookieStoreClaims) — a later hydrate still merges by
  // timestamp and pushes this file's fresh mtime up.
  queueLiveOwnersCloudSave(snapshot, Date.now());
}

/** R2-P2-S07-H2: append one cloud save to the serial chain (same
 * shape as pairingRegistry) so a slow earlier save can never complete
 * after a newer one and regress the whole-document cloud record. */
const liveOwnersSaver = new CoalescingMirrorSaver<LiveSessionOwnersSnapshot>();
function queueLiveOwnersCloudSave(snapshot: LiveSessionOwnersSnapshot, updatedAtMs: number): void {
  const mirror = liveOwnersMirror; if (!mirror) return;
  liveOwnersSaver.enqueue(mirror, snapshot, updatedAtMs);
}

/** Await the latest cloud write kicked off by a live-session mutation.
 * Races a 10 s timer so a hung Firestore can never stall a tab open. */
export async function flushLiveSessionOwnersToCloud(): Promise<MirrorFlushStatus> {
  // R2-P3-S07-L1: mirror the other registries' flushes — wait
  // (inside one 10 s bound) for an in-flight hydrate first, because
  // the durable copy of a close/start in that window is the
  // post-merge re-push queued when the hydrate settles; awaiting
  // only the chained save reported durability that did not exist.
  const deadline = Date.now() + 10000;
  const bounded = async (p: Promise<unknown>): Promise<void> => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      p.catch(() => undefined),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, remaining); }),
    ]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
  };
  if (liveOwnersHydratePromise) await bounded(liveOwnersHydratePromise);
  return liveOwnersSaver.flush(Math.max(0, deadline - Date.now()));
}

/** Load the map from the file fallback once per process (sync — the
 * accessors are sync). TTL-expired records are dropped on load. */
function ensureLiveOwnersLoaded(): void {
  if (liveOwnersLoaded) return;
  liveOwnersLoaded = true;
  const snapshot = readLiveOwnersFileSnapshot();
  if (!snapshot) return;
  const now = Date.now();
  for (const [id, rec] of Object.entries(snapshot.owners)) {
    if (now - rec.createdAtMs <= LIVE_OWNER_TTL_MS) liveSessionOwners.set(id, rec);
  }
  liveOwnersLastSavedIds = new Set(liveSessionOwners.keys());
}

/** Hydrate the map from the cloud mirror (same cloud-first merge rule
 * as the cookie claims). Returns whether the merge settled and whether
 * a cloud record supplied the map; when neither side had a record the
 * merge is unsettled, so the caller retries later instead of settling
 * on empty during a Firestore outage. Never throws. */
export function hydrateLiveSessionOwnersFromCloud(): Promise<{ settled: boolean; fromCloud: boolean }> {
  // R2-P3-S07-M3: the hydrate owns the shared in-flight promise and
  // marks itself hydrated on settle (the pairing/session shape).
  // Boot used to call the raw hydrate, which neither registered the
  // promise nor set the flag: the first ensure started a SECOND
  // concurrent hydrate whose stale snapshot could resurrect records
  // the first merge had already settled.
  if (liveOwnersHydratePromise) return liveOwnersHydratePromise;
  const attempt = runLiveSessionOwnersHydrate()
    .catch(() => ({ settled: false, fromCloud: false }));
  liveOwnersHydratePromise = attempt;
  void attempt.then((result) => {
    if (liveOwnersHydratePromise === attempt) liveOwnersHydratePromise = null;
    if (result.settled) {
      liveOwnersHydrated = true;
      liveOwnersDeletedBeforeHydrate.clear();
    }
    if (!result.settled) liveOwnersLastHydrateAttemptMs = Date.now();
  });
  return attempt;
}

async function runLiveSessionOwnersHydrate(): Promise<{ settled: boolean; fromCloud: boolean }> {
  const mirror = liveOwnersMirror;
  ensureLiveOwnersLoaded();
  if (!mirror) return { settled: true, fromCloud: false };
  const writeSeqAtStart = liveOwnersWriteSeq;
  const idsAtStart = new Set(liveSessionOwners.keys());
  const file = readLiveOwnersFileSnapshot();
  let cloud: { updatedAtMs: number; data: LiveSessionOwnersSnapshot } | null = null;
  let loadFailed = false;
  let loadOutcome: string | null = null;
  try {
    if (mirror.loadWithOutcome) { const r = await mirror.loadWithOutcome(); cloud = r.record; loadOutcome = r.outcome; }
    else { cloud = await mirror.load(); loadOutcome = mirror.lastLoadOutcome?.() ?? null; }
  } catch {
    loadFailed = true; // R2-P3-S07-H2: failed load != empty map
  }
  if (loadFailed || loadOutcome === 'unknown') return { settled: false, fromCloud: false }; // A20-H1 unknown != empty
  const now = Date.now();
  const fresh = (owners: LiveSessionOwnersSnapshot): LiveSessionOwnersSnapshot => {
    const out: LiveSessionOwnersSnapshot = {};
    for (const [id, rec] of Object.entries(sanitizeLiveOwnersSnapshot(owners))) {
      if (now - rec.createdAtMs <= LIVE_OWNER_TTL_MS) out[id] = rec;
    }
    return out;
  };
  if (liveOwnersWriteSeq !== writeSeqAtStart || liveOwnersDeletedBeforeHydrate.size > 0) {
    const owners = fresh(cloud?.data ?? {});
    let added = false;
    for (const [id, rec] of Object.entries(owners)) {
      if (liveOwnersDeletedBeforeHydrate.has(id)) continue;
      if (file && Object.prototype.hasOwnProperty.call(file.owners, id) && !liveSessionOwners.has(id)) continue;
      if (idsAtStart.has(id) && !liveSessionOwners.has(id)) continue; // closed during hydrate (S16-L6)
      if (!liveSessionOwners.has(id)) {
        liveSessionOwners.set(id, rec);
        added = true;
      }
    }
    if (added) writeLiveOwnersFile(liveOwnersSnapshot());
    liveOwnersLastSavedIds = new Set(liveSessionOwners.keys());
    // Post-merge re-push: the load succeeded, so the merged map is
    // a superset of the cloud record minus in-window deletions.
    queueLiveOwnersCloudSave(liveOwnersSnapshot(), Date.now());
    return { settled: true, fromCloud: cloud !== null };
  }
  if (cloud && (!file || cloud.updatedAtMs >= file.mtimeMs)) {
    const owners = fresh(cloud.data);
    liveSessionOwners.clear();
    for (const [id, rec] of Object.entries(owners)) liveSessionOwners.set(id, rec);
    liveOwnersLastSavedIds = new Set(liveSessionOwners.keys());
    writeLiveOwnersFile(owners);
    return { settled: true, fromCloud: true };
  }
  if (file) {
    const owners = fresh(file.owners);
    liveSessionOwners.clear();
    for (const [id, rec] of Object.entries(owners)) liveSessionOwners.set(id, rec);
    liveOwnersLastSavedIds = new Set(liveSessionOwners.keys());
    queueLiveOwnersCloudSave(owners, file.mtimeMs);
    return { settled: true, fromCloud: false };
  }
  return { settled: true, fromCloud: false };
}

/** Make sure the map has been hydrated from the cloud (once per
 * process once the merge settles, shared in-flight promise; an
 * unsettled attempt retries at most once a minute). Awaited at boot
 * (before listen) and lazily by the live routes / WS upgrade, so a
 * restart re-binds the surviving tabs before any gate decision.
 * No-op when there is no mirror. */
export async function ensureLiveSessionOwnersReady(): Promise<void> {
  if (liveOwnersHydrated || !liveOwnersMirror) return;
  if (Date.now() < liveOwnersHydrateCooldownUntilMs) return;
  if (!liveOwnersHydratePromise) {
    if (Date.now() - liveOwnersLastHydrateAttemptMs < LIVE_OWNERS_HYDRATE_RETRY_MS) return;
    liveOwnersLastHydrateAttemptMs = Date.now();
    void hydrateLiveSessionOwnersFromCloud();
  }
  const attempt = liveOwnersHydratePromise;
  if (!attempt) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = await Promise.race([
    attempt.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), LIVE_OWNERS_HYDRATE_TIMEOUT_MS);
      timer.unref?.();
    }),
  ]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
  if (timedOut) liveOwnersHydrateCooldownUntilMs = Date.now() + LIVE_OWNERS_HYDRATE_COOLDOWN_MS;
}

/** Owner keys referenced by live sessions (R2-P3-S07-L2). */
export function listLiveSessionOwnerKeys(): string[] {
  ensureLiveOwnersLoaded();
  return [...new Set([...liveSessionOwners.values()].map((r) => r.owner))];
}

/** Re-adopt surviving worker sessions after a (re)start: probe every
 * recorded session against the worker concurrently and drop the ones
 * the worker answers session-gone for. 'alive' and 'unknown' (worker
 * asleep / transient failure) records are KEPT — a transient failure
 * must never orphan a live tab. Best-effort: never throws. Runs in the
 * background after boot (the map is already hydrated by then, so the
 * gates work immediately; this only frees cap slots held by dead
 * sessions). Returns how many records were kept vs dropped. */
export async function readoptLiveSessions(): Promise<{ kept: number; dropped: number }> {
  ensureLiveOwnersLoaded();
  const ids = [...liveSessionOwners.keys()];
  if (ids.length === 0) return { kept: 0, dropped: 0 };
  const probes = await Promise.all(
    ids.map(async (id) => ({ id, probe: await probeLiveSession(id) })),
  );
  let dropped = 0;
  for (const { id, probe } of probes) {
    if (probe !== 'gone') continue;
    liveSessionOwners.delete(id);
    dropped++;
  }
  if (dropped > 0) saveLiveSessionOwners();
  return { kept: ids.length - dropped, dropped };
}

function pruneLiveSessionOwners(now = Date.now()): void {
  ensureLiveOwnersLoaded();
  let deleted = 0;
  for (const [id, rec] of liveSessionOwners) {
    if (now - Math.max(rec.createdAtMs, rec.lastSeenMs ?? 0) > LIVE_OWNER_TTL_MS) {
      liveSessionOwners.delete(id);
      deleted++;
    }
  }
  if (deleted > 0) saveLiveSessionOwners();
}

/** The owner of a live session, or undefined when the session predates
 * ownership tracking (or is unknown to this server process). */
export function getLiveSessionOwner(sessionId: string): string | undefined {
  pruneLiveSessionOwners();
  return liveSessionOwners.get(sessionId)?.owner;
}

/** True when this owner may drive the session: the owner matches, or
 * the session has no owner record (predates tracking) and the caller is
 * the legacy owner. A second pairing can never drive, watch, or close a
 * session it did not open. */
export function canAccessLiveSession(sessionId: string, ownerKey: string): boolean {
  pruneLiveSessionOwners();
  const rec = liveSessionOwners.get(sessionId);
  // SEC-H1 follow-through (Phase 2): the old strict equality made an
  // unrecorded (legacy-owned) session reachable ONLY with ownerKey
  // 'legacy' — but the pairing close now requires every caller to
  // present a pairing id, whose ownerKey is the id itself. The owner's
  // own pre-tracking sessions would have been locked out for every
  // paired browser. ownerMatches is the designed rule (R3 S01 C-1):
  // an owner pairing claims the legacy slot's data. A non-owner
  // pairing still fails both branches.
  if (!rec) return ownerMatches(LEGACY_OWNER, ownerKey);
  let allowed = ownerMatches(rec.owner, ownerKey);
  // Pass3 C07-H1: a non-owner tab created at/after a cookie-store
  // claim may have opened with the owner's stored sign-in applied
  // (the worker store is global). Such pre-fix tabs are no longer
  // drivable by the visitor; tabs created before the claim never
  // received the store, and owner/admin-created tabs are exempt.
  if (allowed && !rec.cookieStoreExempt && !isOwnerKey(ownerKey)) {
    for (const store of ['google', 'site'] as const) {
      const claimedAt = getCookieStoreClaimedAt(store);
      if (claimedAt !== null && rec.createdAtMs >= claimedAt) { allowed = false; break; }
    }
  }
  // Pass1 A07-M10: successful access refreshes the record (throttled
  // to one save per 5 min per session) so a tab kept alive by
  // stream/keepalive past the hour does not lose its record mid-use
  // and fall into the no-record branch.
  if (allowed && Date.now() - Math.max(rec.createdAtMs, rec.lastSeenMs ?? 0) > 5 * 60 * 1000) {
    // Pass3 C07-H1: refresh lastSeen, never createdAtMs — the H1
    // claim comparison depends on the true creation time.
    rec.lastSeenMs = Date.now();
    saveLiveSessionOwners();
  }
  return allowed;
}

/** When a live session was opened (epoch ms), or null when it has no
 * owner record (predates tracking). Login-persistence capture-on-close
 * compares this against the profile's last delete time so closing a
 * tab that predates a delete cannot resurrect the deleted logins. */
export function getLiveSessionCreatedAtMs(sessionId: string): number | null {
  pruneLiveSessionOwners();
  return liveSessionOwners.get(sessionId)?.createdAtMs ?? null;
}

/** R1 H2 — the worker a live session runs on, or undefined when the
 * session predates per-session routing (it was created on the
 * primary, like every pre-fix session). */
export function getLiveSessionWorkerUrl(sessionId: string): string | undefined {
  pruneLiveSessionOwners();
  return liveSessionOwners.get(sessionId)?.workerUrl;
}

/** The base URL to call for one live session: its recorded worker
 * when it was created on the secondary, else the primary. */
export function workerBaseForLiveSession(cfg: WorkerConfig, sessionId: string): string {
  return pinnedWorkerBase(cfg, getLiveSessionWorkerUrl(sessionId));
}

/** R1 H2 — JSON fetch for one live session. A session with a recorded
 * worker goes straight there (no fallback — it lives on that worker,
 * and a retry elsewhere would 404). A session with no recorded worker
 * goes to the primary, with a secondary fallback for READS only
 * (`allowFallback`): a write the primary applied before failing must
 * never run twice, and a session the secondary never saw would 404
 * there anyway. */
async function liveSessionJsonFetch(
  cfg: WorkerConfig,
  sessionId: string,
  path: string,
  opts: WorkerFetchOpts = {},
  timeoutMs = 30000,
  allowFallback = false,
): Promise<unknown> {
  const recorded = getLiveSessionWorkerUrl(sessionId);
  if (recorded) return workerFetch(cfg, pinnedWorkerBase(cfg, recorded), path, opts, timeoutMs);
  if (!allowFallback) return workerFetch(cfg, cfg.primaryUrl, path, opts, timeoutMs);
  return (await workerFetchWithFallback(cfg, path, opts, timeoutMs)).body;
}

/** R1 H2 — the binary twin of liveSessionJsonFetch (frames,
 * downloads): a recorded worker is called directly; otherwise the
 * primary with a secondary fallback (reads only — both callers are
 * GETs). */
async function liveSessionBinaryFetch(
  cfg: WorkerConfig,
  sessionId: string,
  path: string,
  timeoutMs = 15000,
  maxBytes?: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  const recorded = getLiveSessionWorkerUrl(sessionId);
  if (recorded) return workerFetchBinary(cfg, pinnedWorkerBase(cfg, recorded), path, timeoutMs, maxBytes, signal);
  return (await workerFetchBinaryWithFallback(cfg, path, timeoutMs, maxBytes, signal)).bytes;
}

/** Test hooks (S18): seed / reset the live-session owner map.
 * `createdAtMs` is test-only (R3 S03-L7: seed an aged record to prove
 * a live probe refreshes it instead of letting it expire). Seeding
 * persists through the file + cloud write-through, like a real start;
 * resetting clears the map AND removes the persisted file, so a
 * simulated redeploy starts from the cloud record alone. `workerUrl`
 * seeds the R1 H2 per-session worker (a session created on the
 * secondary); absent means the primary. */
export function setLiveSessionOwnerForTests(sessionId: string, owner: string, createdAtMs?: number, workerUrl?: string): void {
  ensureLiveOwnersLoaded();
  liveSessionOwners.set(sessionId, {
    owner,
    createdAtMs: createdAtMs ?? Date.now(),
    ...(workerUrl ? { workerUrl } : {}),
  });
  saveLiveSessionOwners();
}
export function resetLiveSessionOwnersForTests(): void {
  liveSessionOwners.clear();
  liveOwnersLoaded = false;
  liveOwnersHydrated = false;
  liveOwnersHydratePromise = null;
  liveOwnersLastHydrateAttemptMs = 0;
  liveOwnersHydrateCooldownUntilMs = 0;
  liveOwnersWriteSeq = 0;
  liveOwnersDeletedBeforeHydrate.clear();
  liveOwnersLastSavedIds = new Set();
  try {
    fs.unlinkSync(liveSessionOwnersFilePath());
  } catch {
    /* no file yet — nothing to remove */
  }
}
/** Test-only: drop the in-memory map WITHOUT touching the persisted
 * file or cloud — the simulated-restart half of a redeploy (the file
 * is wiped separately by the test, like Render wipes data/). */
export function dropLiveSessionOwnersCacheForTests(): void {
  liveSessionOwners.clear();
  liveOwnersLoaded = false;
  liveOwnersHydrated = false;
  liveOwnersHydratePromise = null;
  liveOwnersLastHydrateAttemptMs = 0;
  liveOwnersHydrateCooldownUntilMs = 0;
}

/** S03-M1 (R2): the cap probe must never delete a live record on a
 * transient failure. It returns a tri-state instead of a boolean:
 *   'alive'   — the worker answered the cheap status check;
 *   'gone'    — the worker answered a session-gone 404 (only this
 *               drops the ownership record);
 *   'unknown' — anything else (timeout, 5xx, 429, network error, or a
 *               sleeping worker): the record is KEPT, so a transient
 *               failure can never delete a live tab's ownership.
 * The probe is the cheap JSON `GET /api/live/:id` status
 * (getLiveSessionStatus), not a full JPEG frame fetch — the old frame
 * probe cost up to 15 s per owned session, sequential, before the
 * worker wake even started. */
type LiveSessionProbe = 'alive' | 'gone' | 'unknown';

async function probeLiveSession(sessionId: string): Promise<LiveSessionProbe> {
  // No worker configured: we cannot tell whether the session is alive,
  // so assume it is — dropping the record would silently lift the cap.
  if (!getWorkerConfig()) return 'alive';
  try {
    // R4 S03-L6: a 5 s probe is enough to distinguish "alive" from
    // "gone"; anything slower reads 'unknown' and keeps the record.
    await getLiveSessionStatus(sessionId, 5000);
    return 'alive';
  } catch (err: unknown) {
    return isWorkerSessionGoneError(err) ? 'gone' : 'unknown';
  }
}

/** How many live sessions this owner has recorded (after TTL pruning).
 * Used to decide whether a pre-probe worker wake is worthwhile. */
function ownedLiveSessionCount(owner: string): number {
  pruneLiveSessionOwners();
  let count = 0;
  for (const rec of liveSessionOwners.values()) {
    if (rec.owner === owner) count++;
  }
  return count;
}

/** Make room for one more live tab for this owner: drop dead (idle-
 * timed-out) owned sessions first; return the live count afterwards.
 * S03-M4 (R1): the old loop probed only until the FIRST alive session,
 * so when the oldest owned tab was alive a dead tab further down the
 * list kept holding its cap slot and Restore answered 429. Every owned
 * session is now probed and every dead record dropped before refusing.
 * S03-M1 (R2): only a session-gone 404 drops a record — a probe that
 * fails any other way ('unknown') keeps the record and its cap slot. */
async function liveSessionCountFor(owner: string): Promise<number> {
  pruneLiveSessionOwners();
  const owned = [...liveSessionOwners.entries()]
    .filter(([, rec]) => rec.owner === owner)
    .sort((a, b) => a[1].createdAtMs - b[1].createdAtMs);
  let count = owned.length;
  // R4 S03-L6: probe owned sessions CONCURRENTLY — the old sequential
  // loop cost 15 s per session after the 90 s wake wait, so tab-open
  // could take minutes on a cold worker. One slow probe still reads
  // 'unknown' (5 s) and keeps its record; only a session-gone 404
  // drops one.
  const probes = await Promise.all(
    owned.map(async ([id]) => ({ id, probe: await probeLiveSession(id) })),
  );
  let dropped = 0;
  let refreshed = false;
  for (const { id, probe } of probes) {
    // R3 S03-L7: prune on last-seen-alive, not on creation — a probe
    // that finds the session alive refreshes the record, so a
    // still-alive session can never strand its owner by outliving
    // the 60-min-from-creation clock (e.g. clock skew or a worker-side
    // lifetime change). Only a session-gone 404 drops a record.
    if (probe === 'alive') {
      const rec = liveSessionOwners.get(id);
      if (rec) {
        // Refresh lastSeen, never createdAtMs (same rule as
        // canAccessLiveSession): createdAtMs is the true open time
        // the C07-H1 claim comparison and login-persistence
        // capture-on-close delete check depend on; pruning already
        // uses max(createdAtMs, lastSeenMs).
        rec.lastSeenMs = Date.now();
        // S08 L-1: persist the refresh too — the old code saved only
        // when a record dropped, so a refresh lived in memory only
        // and a restart pruned the session by its stale file time.
        refreshed = true;
      }
    }
    if (probe !== 'gone') continue;
    liveSessionOwners.delete(id);
    count--;
    dropped++;
  }
  if (dropped > 0 || refreshed) saveLiveSessionOwners();
  return count;
}

/** BRW-M5: per-owner serialisation for live-tab start/adopt. The cap
 * check (liveSessionCountFor) and the record insert (liveSessionOwners
 * .set) used to be check-then-create with no lock, so two concurrent
 * starts both saw a count below cap and both created, exceeding the
 * 2-tab cap. Serialising per owner makes the re-check inside the
 * second start see the first start's record. The chain never rejects
 * (the stored promise swallows errors) so a failed start cannot wedge
 * later starts for that owner. */
const liveCapChains = new Map<string, Promise<void>>();
/** Pass2 B07-M4: queued (not yet running) starts per owner. The
 * queue was unbounded and a start queued behind wake/probe/create
 * executed minutes later after the client disconnected. */
const liveCapQueueDepth = new Map<string, number>();
export const MAX_QUEUED_LIVE_STARTS_PER_OWNER = 2;
function runSerializedByOwner<T>(owner: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const depth = liveCapQueueDepth.get(owner) ?? 0;
  if (depth >= MAX_QUEUED_LIVE_STARTS_PER_OWNER) {
    return Promise.reject(httpError('Too many live browser starts queued for this browser — wait for the current one.', 429));
  }
  liveCapQueueDepth.set(owner, depth + 1);
  const prev = liveCapChains.get(owner) ?? Promise.resolve();
  const run = async (): Promise<T> => {
    liveCapQueueDepth.set(owner, Math.max(0, (liveCapQueueDepth.get(owner) ?? 1) - 1));
    // Pass2 B07-M4: a caller that disconnected while queued never
    // creates its tab (and never holds a pool context).
    if (signal?.aborted) throw httpError('Live browser start cancelled — the requesting client disconnected.', 499);
    return fn();
  };
  const next = prev.then(run, run);
  const stored = next.then(() => undefined, () => undefined);
  liveCapChains.set(owner, stored);
  // RAM S10 (R05 U4): self-delete on settle like the sibling queue
  // maps — one settled chain per owner-ever used to be retained for
  // the process lifetime. The identity check keeps a newer chain
  // queued behind this one from being deleted by this settle.
  void stored.then(() => {
    if (liveCapChains.get(owner) === stored) liveCapChains.delete(owner);
  });
  return next;
}

/** Test-only: live-cap chain count + the serializer itself. */
export function liveCapChainCountForTests(): number {
  return liveCapChains.size;
}
export const runSerializedByOwnerForTests = runSerializedByOwner;


/** Pass3 C07-H1: the worker's google/site cookie stores are GLOBAL —
 * the worker applies them to every new live session and the start
 * contract has no per-pairing store / apply-cookies flag. Until the
 * worker grows one, a non-owner/non-admin live start is refused
 * while either store is occupied, so a visitor tab can never open
 * signed in as the owner. Occupied = a recorded claim (incl. the
 * 'unknown' seal) OR the worker status probe reporting stored
 * cookies (a pre-tracking store has no claim). A 404 probe means
 * the worker build has no store endpoints at all (nothing stored
 * through them); any other probe failure fails closed. Cookie
 * values are never read here — status is counts/domains only.
 * Returns true when the caller is exempt (owner/admin). */
export async function assertLiveStartCookieStoreAllowed(owner: string, isAdmin?: boolean): Promise<boolean> {
  if (isAdmin === true || isOwnerKey(owner)) return true;
  const occupied = getCookieStoreOwner('google') !== null || getCookieStoreOwner('site') !== null;
  let stored = occupied;
  if (!stored) {
    for (const probe of [getGoogleCookiesStatus, getSiteCookiesStatus]) {
      try {
        if ((await probe()).stored) { stored = true; break; }
      } catch (err: unknown) {
        if (errorStatus(err) === 404) continue;
        throw httpError('Live browser is unavailable right now — the saved sign-in store could not be checked. Please try again in a moment.', 503);
      }
    }
  }
  if (stored) {
    throw httpError('Live browser is owner-only while a saved sign-in is stored — a visitor tab would open signed in as the owner. Ask the owner to clear the saved sign-in, or use browse_task instead.', 403);
  }
  return false;
}

/** POST /api/live/start {url?, width?, height?} — open a live page. */
async function startLiveSessionInner(
  url?: string,
  ownerKey?: string,
  opts?: { width?: number; height?: number; signal?: AbortSignal; isAdmin?: boolean },
): Promise<LiveSessionInfo> {
  if (opts?.signal?.aborted) throw httpError('Live browser start cancelled — the requesting client disconnected.', 499);
  // S18-H8: per-pairing tab cap (2 per second pairing, 4 for legacy) —
  // the worker pool holds 4 contexts total, so one pairing can never
  // starve the owner (or another pairing) of every tab.
  const owner = ownerKey || 'legacy';
  // R3 S01 C-1: an owner pairing gets the owner cap (4), like the
  // legacy caller — a second pairing stays at 2.
  const cap = isOwnerPairing(owner) ? LIVE_CAP_OWNER : LIVE_CAP_OTHER;
  // A20 M48: validate the requested size FIRST, before any wake or
  // probe — the same 200–2000 bounds liveSetViewport enforces. An
  // absurd viewport (100000×100000, negative) used to reach the
  // worker unchecked, risking allocation/render failure for a
  // shared-pool context.
  if (opts?.width !== undefined || opts?.height !== undefined) {
    const w = opts.width;
    const h = opts.height;
    if (w === undefined || h === undefined
      || !Number.isInteger(w) || !Number.isInteger(h)
      || w < MIN_LIVE_VIEWPORT || w > MAX_LIVE_VIEWPORT
      || h < MIN_LIVE_VIEWPORT || h > MAX_LIVE_VIEWPORT) {
      throw new Error(`Viewport must be ${String(MIN_LIVE_VIEWPORT)}–${String(MAX_LIVE_VIEWPORT)} px on each side.`);
    }
  }
  const cfg = getWorkerConfig();
  // R2-P1-S08-H1 + R2-P2-S08-M1: validate the start URL (scheme +
  // SSRF refusal) before any wake, probe or worker call — a file://
  // or private-IP start must fail here, never reach the worker's
  // browser.
  if (url !== undefined && url !== '') {
    await assertBrowserNavigationUrl(url, { allowAboutBlank: true });
  }
  // (Merge R1: the browser slice's R1 L2 pre-wake cap check used to
  // throw here when the record count was at cap — before any probe.
  // That 429'd a restore while dead tabs held cap slots, breaking the
  // S03-M4 contract (probe every owned session, drop the dead ones,
  // then decide) pinned by test-r1-server-auth. The fast-fail is gone:
  // an at-cap caller with all-alive tabs waits out the wake before
  // being refused, but a restore with dead slots succeeds. The
  // record-based count is still used below (liveSessionCountFor) and
  // by the wake-skip at the adopt path.)
  if (cfg) {
    // S03-M1 (R2): wake BEFORE the cap probe. The probe used to run
    // first, against a Render Free worker asleep after 15 min idle —
    // and any probe error read as "dead", so the first action of a
    // session deleted every owned record and a non-legacy pairing
    // permanently lost its own tabs. The probe is now gone-only (see
    // probeLiveSession), so a still-sleeping worker cannot delete
    // records either; waking first just avoids probing a cold worker.
    // (When the worker is unconfigured the cap is still enforced
    // below, exactly as before — no pointless wait.)
    const ready = await waitForWorkerReady(90000, 5000, opts?.signal);
    if (opts?.signal?.aborted) throw httpError('Live browser start cancelled — the requesting client disconnected.', 499);
    if (!ready) throw new Error('Browser worker did not wake up in time — please try again in a moment.');
  }
  // Pass1 A07-L14 (partial): the wake is shared/recent-cached above;
  // the cap probe still runs whenever records exist — it is also the
  // dead-record cleanup (M1/S03-M4), so skipping it below cap would
  // leave gone sessions holding records until TTL.
  // Pass3 C07-H1: gate BEFORE any create (see helper). Non-exempt
  // starts are also pinned to the primary: the secondary may hold a
  // mirrored store the primary probe cannot see.
  const cookieStoreExempt = cfg ? await assertLiveStartCookieStoreAllowed(owner, opts?.isAdmin) : false;
  const recordedCount = ownedLiveSessionCount(owner);
  const liveCount = recordedCount > 0 ? await liveSessionCountFor(owner) : 0;
  if (liveCount >= cap) {
    throw new Error(`Live browser tab limit reached (${String(cap)} open tabs for this browser) — close a tab first.`);
  }
  // Pass2 B28-M5 + Pass3 C28-M1: reserve one of the 4 pool contexts
  // for the owner. Count NON-OWNER sessions specifically (the old
  // total also counted the owner's own tabs, refusing visitors
  // early) plus in-flight non-owner starts (concurrent starts from
  // different pairings raced past the check together).
  const isNonOwnerStart = cap === LIVE_CAP_OTHER && owner !== 'legacy';
  if (isNonOwnerStart) {
    pruneLiveSessionOwners();
    let nonOwnerSessions = 0;
    for (const rec of liveSessionOwners.values()) {
      if (rec.owner !== 'legacy' && !isOwnerPairing(rec.owner)) nonOwnerSessions += 1;
    }
    if (nonOwnerSessions + pendingNonOwnerLiveStarts >= 3) {
      throw new Error('Live browser tab limit reached (pool reserved for the owner) — close a tab first.');
    }
    pendingNonOwnerLiveStarts += 1;
  }
  try {
    return await createLiveSessionOnWorker(cfg, url, owner, opts, isNonOwnerStart, cookieStoreExempt);
  } finally {
    if (isNonOwnerStart) pendingNonOwnerLiveStarts -= 1;
  }
}

let pendingNonOwnerLiveStarts = 0;

async function createLiveSessionOnWorker(
  cfg: ReturnType<typeof getWorkerConfig>,
  url: string | undefined,
  owner: string,
  opts: { width?: number; height?: number; signal?: AbortSignal } | undefined,
  _isNonOwnerStart: boolean,
  cookieStoreExempt: boolean,
): Promise<LiveSessionInfo> {
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  // The worker is already awake (woken above) — start the session.
  // R1 H2: the create falls back to the secondary when the primary
  // is down; the session is then recorded on the worker that made it.
  // The fallback is spelled out here (rather than
  // workerFetchWithFallback) so the failover step can run first:
  // R4 L-2 — a pending cookie-store mirror must land BEFORE the
  // session is created on the secondary, because the worker applies
  // the stored cookies at creation. The old post-create flush ran
  // after the session already existed, so that very session could
  // still open with the stale store (signed in after a delete, or
  // unsigned after an import). The flush is awaited and only on the
  // failover path — a primary-created session never waits on a
  // possibly-down secondary, and with nothing pending the flush is
  // an immediate no-op. A still-down secondary just leaves the
  // mirror pending (the secondary start below fails the same way it
  // would have without the flush).
  if (opts?.signal?.aborted) throw httpError('Live browser start cancelled — the requesting client disconnected.', 499);
  const idempotencyKey = newIdempotencyKey();
  const startPayload = JSON.stringify({
    ...(url ? { url } : {}),
    ...(opts?.width ? { width: opts.width } : {}),
    ...(opts?.height ? { height: opts.height } : {}),
    idempotencyKey,
  });
  let body: unknown;
  let createdOn = cfg.primaryUrl;
  const closeByIdempotency = async (base: string): Promise<void> => {
    await workerFetch(cfg, base, '/api/live/close-by-idempotency', {
      method: 'POST',
      body: JSON.stringify({ idempotencyKey }),
    }, 5000).catch(() => undefined);
  };
  try {
    body = await workerFetch(cfg, cfg.primaryUrl, '/api/live/start', { method: 'POST', body: startPayload, ...(opts?.signal ? { signal: opts.signal } : {}) }, 30000);
  } catch (primaryErr: unknown) {
    // Pass3 C07-M1: EVERY retryable failure is ambiguous (a transport
    // reset after the create landed orphans the tab exactly like a
    // 5xx) — always attempt close-by-idempotency on the primary,
    // even when there is no failover (non-exempt primary pin, H1).
    if (isRetryableWorkerError(primaryErr)) await closeByIdempotency(cfg.primaryUrl);
    if (!cookieStoreExempt || !cfg.secondaryUrl || !isRetryableWorkerError(primaryErr)) throw withPoolFullHint(primaryErr);
    // Pass2 B07-M4: an AMBIGUOUS primary failure (5xx / abort after
    // the create may have landed) can orphan a signed-in tab on the
    // primary while the secondary create succeeds. Best in-repo
    // mitigation: ask the primary to close by idempotency key
    // before failing over (best-effort, short timeout; a worker
    // without the endpoint 404s harmlessly). RESIDUAL (worker repo):
    // the worker must implement close-by-idempotency-key (or dedupe
    // creates by it across workers) for this to actually reclaim
    // the context; until then the orphan lives until idle-sweep.
    await retryPendingCookieStoreMirrors();
    try {
      body = await workerFetch(cfg, cfg.secondaryUrl, '/api/live/start', { method: 'POST', body: startPayload, ...(opts?.signal ? { signal: opts.signal } : {}) }, 30000);
      createdOn = cfg.secondaryUrl;
    } catch (secondaryErr: unknown) {
      // Same 404 discipline as workerFetchWithFallback: when the
      // secondary answers 404 while the primary never answered, the
      // secondary simply holds no such session — rethrow the primary
      // error instead of misreading it as session-gone.
      if (errorStatus(secondaryErr) === 404) throw withPoolFullHint(primaryErr);
      throw withPoolFullHint(secondaryErr);
    }
  }
  const id = strField(body, 'sessionId') || strField(body, 'id') || '';
  // Pass3 C07-L2: an id outside the owner-record charset would be
  // dropped by the sanitiser on restart, orphaning the tab — refuse
  // it now and reclaim the context instead.
  if (!id || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
    await closeByIdempotency(createdOn);
    throw new Error('Browser worker did not return a usable live session id.');
  }
  if (opts?.signal?.aborted) {
    await closeByIdempotency(createdOn);
    throw httpError('Live browser start cancelled — the requesting client disconnected.', 499);
  }
  liveSessionOwners.set(id, {
    owner,
    createdAtMs: Date.now(),
    ...(cookieStoreExempt ? { cookieStoreExempt: true } : {}),
    ...(createdOn !== cfg.primaryUrl ? { workerUrl: createdOn } : {}),
  });
  // R4 L-2: the pending-mirror flush already ran BEFORE the
  // secondary create (see above) — there is no post-create flush
  // here any more, because a flush after creation cannot protect
  // the session that was just created from the stale store.
  // R4 S03-M5: persist the owner record (file + durable home) so a
  // site restart re-adopts this tab instead of orphaning it. The
  // cloud write is awaited (bounded) — the tab id is not returned
  // until its ownership is durable.
  saveLiveSessionOwners();
  await flushLiveSessionOwnersToCloud();
  return { id, url: strField(body, 'url') || url, width: numField(body, 'width'), height: numField(body, 'height'), paused: isRecord(body) ? Boolean(body.paused) : false, ...(createdOn !== cfg.primaryUrl ? { createdOnSecondary: true } : {}) };
}

/** BRW-M5: start serialised per owner (see runSerializedByOwner). */
export async function startLiveSession(
  url?: string,
  ownerKey?: string,
  opts?: { width?: number; height?: number; signal?: AbortSignal; isAdmin?: boolean },
): Promise<LiveSessionInfo> {
  return runSerializedByOwner(ownerKey || 'legacy', () => startLiveSessionInner(url, ownerKey, opts), opts?.signal);
}

/** Browser-accuracy Item 1: an aria-snapshot element id is `e` + a
 * number (`e12`) — the `[ref=eN]` marker the worker's
 * GET /api/live/:id/snapshot returns. Anything else is not a ref. */
export function isLiveRef(v: unknown): v is string {
  return typeof v === 'string' && /^e\d+$/.test(v);
}

/** R2-P1-S08-H1: live navigation accepts http(s) only (plus a bare
 * `about:blank` start). Anything else — `file://`, `javascript:`,
 * `data:`, a bare hostname — is rejected BEFORE any worker call, so
 * a prompt-injected or mistyped `file://` navigation can never reach
 * the worker's Playwright browser and read worker-local files back
 * through the normal read paths. Returns the rejection message, or
 * null when the URL is allowed. */
export function validateLiveUrl(url: string): string | null {
  if (url === 'about:blank') return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'Live browser URLs must be a valid absolute http:// or https:// URL (about:blank is allowed).';
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    return 'Live browser URLs must use http:// or https:// (about:blank is allowed).';
  }
  return null;
}

/** R2-P2-S08-L3: normalise a bare hostname typed in the URL bar (or
 * given to browser_goto) the way a browser address bar does:
 * `facebook.com` / `www.google.com/search` / `//example.com` gain
 * `https://`. Anything already carrying a scheme is returned
 * untouched — validateLiveUrl still rejects file:// etc. — and so
 * is text that does not look like a host (spaces, no dot). The
 * server-side allowlist is unchanged; this only runs before it. */
export function normalizeBrowserUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'about:blank') return trimmed;
  // A scheme is left untouched — except host:port (`example.com:8080`,
  // `localhost:3000`), where the "scheme" is really the hostname.
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)
    && !/^[^\s/:]+\.[^\s/:]+:\d+(\/|\?|#|$)/.test(trimmed)
    && !/^localhost:\d+(\/|\?|#|$)/i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('//')) return `https:${trimmed}`;
  if (!/\s/.test(trimmed) && (/^[^\s/]+\.[^\s/]+/.test(trimmed) || /^localhost(:\d+)?(\/|\?|#|$)/i.test(trimmed))) return `https://${trimmed}`;
  return trimmed;
}

/** R2-P2-S08-H1/M1: the full navigation gate every browser path
 * runs before the worker is touched — scheme allowlist
 * (validateLiveUrl) PLUS the SSRF refusal (fetchUrlRefusal: private/
 * loopback/link-local/metadata targets, by IP literal or by DNS
 * answer). Pass 1 closed file:// for live start/goto only;
 * browse_task/browse_job/browse_vision forwarded any URL unchecked,
 * and http(s) to 127.0.0.1 / 169.254.169.254 / localhost passed
 * everywhere. The worker is a remote service, so browsing its own
 * loopback/private network is never a legitimate use. Throws with
 * the 'Live browser URLs must…' prefix the start/action routes map
 * to 400. `about:blank` is allowed only where allowAboutBlank is
 * set (live start/goto — never job/screenshot). */
export async function assertBrowserNavigationUrl(
  url: string,
  opts: { allowAboutBlank?: boolean } = {},
): Promise<void> {
  if (url === 'about:blank') {
    if (opts.allowAboutBlank) return;
    throw new Error('Live browser URLs must use http:// or https:// (about:blank is not allowed here).');
  }
  const urlError = validateLiveUrl(url);
  if (urlError) throw new Error(urlError);
  // B17-M2: standard ports only. Residual: DNS resolution and
  // redirects/subresources happen at the worker; worker-side
  // request interception is the external half of this fix.
  const refusal = await fetchUrlRefusal(url, { allowedPorts: [80, 443] });
  if (refusal) {
    throw new Error(`Live browser URLs must be public http(s) URLs — ${refusal}`);
  }
}

/** R2-P1-S08-L4: a pointer coordinate must be a finite number inside
 * a sane viewport range (0–10000) — a coordinate-less click or an
 * off-viewport point is the caller's 400, never a confusing worker
 * error. Shared by validateLiveAction (hover) and validateLiveInput. */
const MAX_LIVE_POINTER_COORD = 10000;
function isViewportCoord(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_LIVE_POINTER_COORD;
}

/** A20 M43 — allowlist for POST /api/browser/live/action. The route
 * used to forward any verb + any fields straight to the worker
 * (`rest = {...body}` minus sessionId/action), so a paired caller
 * could invoke undocumented/future worker verbs with arbitrary
 * payloads. Only the verbs the panel and the agent actually use are
 * allowed, each with its payload shape validated and unknown fields
 * stripped (the cleaned payload is what reaches the worker).
 * 'pause'/'resume' are NOT worker /action verbs — the route handles
 * them through the dedicated /pause endpoint, so they are not listed
 * here. Returns the cleaned payload, or an error message to answer
 * 400 with. */
export const LIVE_ACTION_ALLOWLIST: Record<string, string[] | undefined> = {
  goto: ['url'],
  back: [],
  forward: [],
  reload: [],
  hover: ['x', 'y', 'selector'],
  click: ['selector', 'button', 'ref'],
  type: ['selector', 'text', 'ref'],
  // R2-P3-S08-M1/M2: 'evaluate' and 'pdf' are deliberately NOT
  // route-facing verbs. evaluate is arbitrary in-page JS (it can
  // navigate the tab to a private/file target the goto gate refuses,
  // and the panel never sends it); pdf via the generic action route
  // bypassed the large-transfer semaphore. Internal callers use
  // liveAction directly (find/reader evaluate, livePagePdf pdf) and
  // the panel prints through the wrapped GET /pdf route.
  viewport: ['width', 'height', 'mode'],
  adblock: ['enabled'],
  'third-party-cookies': ['enabled'],
};

export function validateLiveAction(
  action: string,
  body: Record<string, unknown>,
): { payload: Record<string, unknown> } | { error: string } {
  // Pass2 B07-L1: prototype keys ('constructor', '__proto__') must
  // read as unknown, not as inherited truthy non-iterables (500).
  const allowed = Object.hasOwn(LIVE_ACTION_ALLOWLIST, action) ? LIVE_ACTION_ALLOWLIST[action] : undefined;
  if (!allowed) return { error: `Unknown live browser action: ${action}` };
  const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
  const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  void isFiniteNumber;
  // Pass1 A07-M9/L7: per-field caps + enums — the 2 MB body cap was
  // the only bound on text/selector/url/button reaching the worker.
  const MAX_SELECTOR_CHARS = 2000;
  switch (action) {
    case 'goto':
      if (!isNonEmptyString(body.url)) return { error: 'goto requires url (a non-empty string)' };
      if ((body.url as string).length > 2048) return { error: 'goto url is too long (max 2048 chars)' };
      {
        // R2-P1-S08-H1: scheme allowlist (see validateLiveUrl).
        const urlError = validateLiveUrl(body.url as string);
        if (urlError) return { error: urlError };
      }
      break;
    case 'hover':
      if (body.selector !== undefined && !isNonEmptyString(body.selector)) return { error: 'hover selector must be a non-empty string' };
      if (typeof body.selector === 'string' && body.selector.length > MAX_SELECTOR_CHARS) return { error: 'hover selector is too long (max 2000 chars)' };
      if (body.selector !== undefined && (body.x !== undefined || body.y !== undefined)) {
        return { error: 'hover takes selector OR x/y, not both' };
      }
      if (body.selector === undefined && (!isViewportCoord(body.x) || !isViewportCoord(body.y))) {
        return { error: 'hover requires x and y (numbers within 0–10000) or selector (a non-empty string)' };
      }
      break;
    case 'click': {
      // Browser-accuracy Item 1: a click names its element by CSS
      // selector OR by aria-snapshot ref (eN, from getLiveSnapshot) —
      // either locates it; a ref must be eN-shaped.
      if (body.ref !== undefined && !isLiveRef(body.ref)) return { error: 'click ref must be an element id like e12 (from the live snapshot)' };
      if (!isNonEmptyString(body.selector) && body.ref === undefined) return { error: 'click requires selector (a non-empty string) or ref (an element id like e12)' };
      if (typeof body.selector === 'string' && body.selector.length > MAX_SELECTOR_CHARS) return { error: 'click selector is too long (max 2000 chars)' };
      if (body.button !== undefined && body.button !== 'left' && body.button !== 'right' && body.button !== 'middle') return { error: 'click button must be "left", "right" or "middle"' };
      break;
    }
    case 'type': {
      if (body.ref !== undefined && !isLiveRef(body.ref)) return { error: 'type ref must be an element id like e12 (from the live snapshot)' };
      if (!isNonEmptyString(body.selector) && body.ref === undefined) return { error: 'type requires selector (a non-empty string) or ref (an element id like e12)' };
      if (typeof body.selector === 'string' && body.selector.length > MAX_SELECTOR_CHARS) return { error: 'type selector is too long (max 2000 chars)' };
      if (typeof body.text !== 'string') return { error: 'type requires text (a string)' };
      if (body.text.length > 10_000) return { error: 'type text is too long (max 10000 chars)' };
      break;
    }
    case 'viewport':
      if (!Number.isInteger(body.width) || !Number.isInteger(body.height)
        || (body.width as number) < MIN_LIVE_VIEWPORT || (body.width as number) > MAX_LIVE_VIEWPORT
        || (body.height as number) < MIN_LIVE_VIEWPORT || (body.height as number) > MAX_LIVE_VIEWPORT) {
        return { error: `Viewport must be ${String(MIN_LIVE_VIEWPORT)}–${String(MAX_LIVE_VIEWPORT)} px on each side.` };
      }
      // Desktop/mobile mode is an enum only — the user-agent string
      // itself is chosen server-side (liveAction enriches it), so a
      // caller can never inject an arbitrary UA through this route.
      if (body.mode !== undefined && body.mode !== 'desktop' && body.mode !== 'mobile') {
        return { error: 'viewport mode must be "desktop" or "mobile"' };
      }
      break;
    case 'adblock':
    case 'third-party-cookies':
      if (typeof body.enabled !== 'boolean') return { error: `${action} requires enabled (boolean)` };
      break;
    default:
      break;
  }
  const payload: Record<string, unknown> = {};
  for (const key of allowed) {
    if (body[key] !== undefined) payload[key] = body[key];
  }
  return { payload };
}

/** POST /api/live/:id/action {action, ...payload} — goto / pause / resume / etc. */
export async function liveAction(
  sessionId: string,
  action: string,
  payload?: Record<string, unknown>,
  opts: { signal?: AbortSignal } = {},
): Promise<unknown> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  if (!sessionId) throw new Error('liveAction needs a session id.');
  // R2-P1-S08-H1 + R2-P2-S08-M1: defence-in-depth — any caller
  // driving a goto through here (not just the validated route /
  // agent tool) is scheme- and SSRF-checked before the worker is
  // touched.
  if (action === 'goto') {
    if (!payload || typeof payload.url !== 'string' || !payload.url) {
      throw new Error('Live browser URLs must be a valid absolute http:// or https:// URL (about:blank is allowed).');
    }
    await assertBrowserNavigationUrl(payload.url, { allowAboutBlank: true });
  }
  // Desktop/mobile mode: enrich a viewport+mode payload with the
  // server-chosen UA/touch fields (overriding anything a caller put
  // there — the route allowlist already strips them). An older
  // worker ignores the extra fields and applies the size only;
  // liveSetDeviceMode reports that honestly via uaApplied.
  let effectivePayload = payload;
  if (action === 'viewport' && payload && (payload.mode === 'desktop' || payload.mode === 'mobile')) {
    const preset = deviceModePreset(payload.mode);
    effectivePayload = {
      ...payload,
      userAgent: preset.userAgent,
      isMobile: preset.isMobile,
      hasTouch: preset.hasTouch,
      deviceScaleFactor: preset.deviceScaleFactor,
    };
  }
  return liveSessionJsonFetch(cfg, sessionId, `/api/live/${encodeURIComponent(sessionId)}/action`, {
    method: 'POST',
    ...(opts.signal ? { signal: opts.signal } : {}),
    body: JSON.stringify({ action, ...(effectivePayload || {}) }),
    // R2-P2-S08-M4: only the PDF action may return a huge body.
    ...(action === 'pdf' ? { maxBodyChars: MAX_WORKER_PDF_JSON_BODY_CHARS } : {}),
  }, 30000);
}

/** R1 M5 — allowlist for POST /api/browser/live/input. Same pattern
 * as validateLiveAction: only the event shapes the panel and the
 * agent tools actually send are allowed, each with its fields
 * validated and unknown fields stripped — and the result is already
 * in the worker's input shape (the translation liveInput used to do
 * inline). Anything else used to be forwarded verbatim to the worker
 * (`out = ev`), so a paired caller could push arbitrary worker-input
 * payloads through an owner-checked route. Returns the cleaned
 * worker-shape event, or an error message to answer 400 with. */
export const LIVE_INPUT_ALLOWLIST: Record<string, string[] | undefined> = {
  click: ['x', 'y', 'button', 'clickCount'],
  scroll: ['x', 'y', 'deltaX', 'deltaY'],
  key: ['key', 'kind'],
  type: ['text'],
  move: ['x', 'y'],
  // Worker-shape passthrough: the worker already speaks
  // {type:'mouse', kind, ...} — only its known fields pass.
  mouse: ['kind', 'x', 'y', 'button', 'deltaX', 'deltaY', 'clickCount'],
};

/** Mouse kinds the worker's input handler understands (the same
 * three the panel/agent normalisation produces). */
const LIVE_INPUT_MOUSE_KINDS = new Set(['click', 'wheel', 'move']);

export function validateLiveInput(
  event: Record<string, unknown>,
): { event: Record<string, unknown> } | { error: string } {
  const type = event.type;
  if (typeof type !== 'string' || !type) return { error: 'input event type is required' };
  const allowed = Object.hasOwn(LIVE_INPUT_ALLOWLIST, type) ? LIVE_INPUT_ALLOWLIST[type] : undefined;
  if (!allowed) return { error: `Unknown live browser input event type: ${type}` };
  const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
  // Per-type field shape — a missing/invalid field is the caller's
  // 400, never a worker round-trip with a nonsense payload.
  switch (type) {
    case 'click':
      if (!isViewportCoord(event.x) || !isViewportCoord(event.y)) return { error: 'click requires x and y (numbers within 0–10000)' };
      if (event.button !== undefined && event.button !== 'left' && event.button !== 'right' && event.button !== 'middle') return { error: 'click button must be "left", "right" or "middle"' };
      if (event.clickCount !== undefined && (!Number.isInteger(event.clickCount) || (event.clickCount as number) < 1 || (event.clickCount as number) > 5)) return { error: 'click clickCount must be an integer within 1–5' };
      break;
    case 'scroll':
      // BRW-M4: a scroll needs a point — the old desktop-centre default
      // (683, 384) is off-viewport on a 360px mobile tab and wrong for
      // any non-1366x768 viewport. The panel always sends a point; a
      // point-less scroll is an error, not a silent desktop scroll.
      if (!isViewportCoord(event.x) || !isViewportCoord(event.y)) return { error: 'scroll requires x and y (numbers within 0–10000)' };
      if (event.deltaX !== undefined && (!isFiniteNumber(event.deltaX) || Math.abs(event.deltaX) > 10_000)) return { error: 'scroll deltaX must be a number within ±10000' };
      if (event.deltaY !== undefined && (!isFiniteNumber(event.deltaY) || Math.abs(event.deltaY) > 10_000)) return { error: 'scroll deltaY must be a number within ±10000' };
      break;
    case 'key':
      if (!isNonEmptyString(event.key)) return { error: 'key requires key (a non-empty string)' };
      if ((event.key as string).length > 64) return { error: 'key is too long (max 64 chars)' };
      if (event.kind !== undefined && event.kind !== 'press' && event.kind !== 'down' && event.kind !== 'up') return { error: 'key kind must be "press", "down" or "up"' };
      break;
    case 'type':
      if (typeof event.text !== 'string') return { error: 'type requires text (a string)' };
      if (event.text.length > 10_000) return { error: 'type text is too long (max 10000 chars)' };
      break;
    case 'move':
      if (!isViewportCoord(event.x) || !isViewportCoord(event.y)) return { error: 'move requires x and y (numbers within 0–10000)' };
      break;
    case 'mouse': {
      const kind = event.kind;
      if (typeof kind !== 'string' || !LIVE_INPUT_MOUSE_KINDS.has(kind)) return { error: 'mouse requires kind ("click", "wheel" or "move")' };
      // R2-P1-S08-L4: a mouse click/wheel/move needs a point — the old
      // code validated x/y only when present, so a coordinate-less
      // mouse event was forwarded to the worker.
      if (!isViewportCoord(event.x) || !isViewportCoord(event.y)) return { error: `mouse ${kind} requires x and y (numbers within 0–10000)` };
      for (const key of ['deltaX', 'deltaY'] as const) {
        if (event[key] !== undefined && (!isFiniteNumber(event[key]) || Math.abs(event[key] as number) > 10_000)) return { error: `mouse ${key} must be a number within ±10000` };
      }
      if (event.button !== undefined && event.button !== 'left' && event.button !== 'right' && event.button !== 'middle') return { error: 'mouse button must be "left", "right" or "middle"' };
      if (event.clickCount !== undefined && (!Number.isInteger(event.clickCount) || (event.clickCount as number) < 1 || (event.clickCount as number) > 5)) return { error: 'mouse clickCount must be an integer within 1–5' };
      break;
    }
    default:
      break;
  }
  // Cleaned worker-shape event: only the allowlisted fields, in the
  // translation liveInput used to do inline (click/scroll/move become
  // mouse events; key/type keep their worker shape). Unknown fields
  // are dropped, never forwarded.
  const cleaned: Record<string, unknown> = {};
  if (type === 'click') {
    cleaned.type = 'mouse';
    cleaned.kind = 'click';
    cleaned.x = event.x;
    cleaned.y = event.y;
    cleaned.button = event.button || 'left';
    if (event.clickCount) cleaned.clickCount = event.clickCount;
  } else if (type === 'scroll') {
    // R-LOW-4: a scroll point of x=0 is a valid left-edge point —
    // only fall back to the viewport centre when the value is not a
    // finite number.
    cleaned.type = 'mouse';
    cleaned.kind = 'wheel';
    // R-LOW-4: a scroll point of x=0 is a valid left-edge point.
    // (BRW-M4: a missing point is now a validation error above, never
    // the old desktop-centre 683,384 default — x/y are finite here.)
    cleaned.x = event.x;
    cleaned.y = event.y;
    cleaned.deltaX = isFiniteNumber(event.deltaX) ? event.deltaX : 0;
    cleaned.deltaY = isFiniteNumber(event.deltaY) ? event.deltaY : 0;
  } else if (type === 'key') {
    cleaned.type = 'key';
    cleaned.key = event.key;
    if (event.kind) cleaned.kind = event.kind;
  } else if (type === 'type') {
    cleaned.type = 'type';
    cleaned.text = event.text || '';
  } else if (type === 'move') {
    cleaned.type = 'mouse';
    cleaned.kind = 'move';
    cleaned.x = event.x;
    cleaned.y = event.y;
  } else {
    // 'mouse' — already in worker shape; keep only its known fields.
    for (const key of allowed) {
      if (event[key] !== undefined) cleaned[key] = event[key];
    }
    cleaned.type = 'mouse';
  }
  return { event: cleaned };
}

/** POST /api/live/:id/input — pointer/keyboard/type events for a live page.
 * The event is validated + normalised by validateLiveInput first
 * (unknown types are the caller's 400, never a worker round-trip):
 *   click  {x,y,button}        -> {type:'mouse', kind:'click', x, y, button}
 *   scroll {x?,y?,deltaX,deltaY} -> {type:'mouse', kind:'wheel', x, y, deltaX, deltaY}
 *   key    {key, kind?}        -> {type:'key', key, kind}
 *   type   {text}              -> {type:'type', text} (keyboard.type on the
 *                                   focused element; worker input supports it)
 *   mouse  {...}               -> only its known fields, as-is.
 * Scroll requires a point (x, y) — BRW-M4: no desktop-centre default. */
export async function liveInput(
  sessionId: string,
  event: Record<string, unknown>,
): Promise<unknown> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  if (!sessionId) throw new Error('liveInput needs a session id.');
  const validated = validateLiveInput(event);
  if ('error' in validated) throw new Error(validated.error);
  return liveSessionJsonFetch(cfg, sessionId, `/api/live/${encodeURIComponent(sessionId)}/input`, {
    method: 'POST',
    body: JSON.stringify(validated.event),
  }, 30000);
}

/** POST /api/live/:id/close — end a live session. */
export async function closeLiveSession(sessionId: string): Promise<boolean> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  if (!sessionId) throw new Error('closeLiveSession needs a session id.');
  try {
    await liveSessionJsonFetch(cfg, sessionId, `/api/live/${encodeURIComponent(sessionId)}/close`, {
      method: 'POST',
      body: JSON.stringify({}),
    }, 30000);
  } catch (err: unknown) {
    // R2-P1-S08-L6: the record goes away only when the close
    // succeeded (below) or the failure proves the session is gone
    // on the worker. A transient network error leaves the session
    // alive on the worker — dropping the record would orphan it
    // (holding a pool context for up to 60 min with no visible tab
    // and no owner able to close it), so the record is kept and the
    // error rethrown for a retry.
    if (isWorkerSessionGoneError(err)) {
      if (liveSessionOwners.delete(sessionId)) {
        saveLiveSessionOwners();
        await flushLiveSessionOwnersToCloud();
      }
    }
    throw err;
  }
  // S18-H8: the owner record goes away with the session — a
  // successful close must not leave a stale record holding the
  // pairing's tab cap hostage.
  // R4 S03-M5: persist the removal (bounded flush), so a restart
  // does not resurrect a closed tab's record from the durable home.
  if (liveSessionOwners.delete(sessionId)) {
    saveLiveSessionOwners();
    await flushLiveSessionOwnersToCloud();
  }
  return true;
}

/** Pause/resume a live session (Take over / Give back to agent).
 * Uses the worker's dedicated pause endpoint — the worker's /action
 * switch does NOT accept 'pause'/'resume'. */
export async function setLiveSessionPaused(sessionId: string, paused: boolean): Promise<unknown> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  if (!sessionId) throw new Error('setLiveSessionPaused needs a session id.');
  return liveSessionJsonFetch(cfg, sessionId, `/api/live/${encodeURIComponent(sessionId)}/pause`, {
    method: 'POST',
    body: JSON.stringify({ paused }),
  }, 30000);
}

/** BRW-L2: cap for a single live frame fetch (the SSE stream re-fetches
 * every 600 ms, so an unbounded frame can eat memory/bandwidth). */
export const MAX_LIVE_FRAME_BYTES = 5 * 1024 * 1024;

/** GET /api/live/:id/frame — one screencast frame (base64 JPEG).
 * The worker returns raw binary JPEG, so this fetches bytes (not JSON)
 * and base64-encodes them here. */
export async function getLiveFrame(sessionId: string): Promise<{ image: string; width?: number; height?: number }> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  if (!sessionId) throw new Error('getLiveFrame needs a session id.');
  const buf = await liveSessionBinaryFetch(cfg, sessionId, `/api/live/${encodeURIComponent(sessionId)}/frame`, 15000, MAX_LIVE_FRAME_BYTES);
  if (!buf.length) throw new Error('Browser worker returned no live frame.');
  return { image: `data:image/jpeg;base64,${buf.toString('base64')}` };
}

/** Browser-accuracy Item 1 — an aria snapshot of the live page:
 * Playwright's `page.ariaSnapshot({ mode: 'ai' })` — the accessible
 * tree with `[ref=eN]` markers on interactive elements, so the driver
 * can click an element by stable id instead of guessing coordinates
 * from a screenshot. The worker serves it at
 * GET /api/live/:id/snapshot; an older worker without that route
 * answers 404 and this throws — callers degrade to coordinates. */
export interface LiveSnapshot {
  ok: boolean;
  sessionId: string;
  url?: string;
  title?: string;
  ariaSnapshot: string;
}

/** Cap for the aria snapshot attached to a turn (chars) — same scale
 * as the 8,000-char live page-text cap, so the element list never
 * floods the context. */
export const MAX_LIVE_SNAPSHOT_CHARS = 8000;

/** GET /api/live/:id/snapshot — the live page's aria snapshot.
 * Throws when the worker has no snapshot route (older worker) or the
 * session is gone, so callers can fall back to coordinates. */
export async function getLiveSnapshot(sessionId: string): Promise<LiveSnapshot> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  if (!sessionId) throw new Error('getLiveSnapshot needs a session id.');
  // RAM S12: per-endpoint cap — the aria tree is truncated to
  // MAX_LIVE_SNAPSHOT_CHARS for the model, so a multi-MB snapshot
  // body is cut off mid-stream (413) instead of allocating ~3x its
  // size; every caller already degrades on a snapshot failure.
  const body = await liveSessionJsonFetch(cfg, sessionId, `/api/live/${encodeURIComponent(sessionId)}/snapshot`, { maxBodyChars: MAX_LIVE_SNAPSHOT_BODY_CHARS }, 15000, true);
  const snap = isRecord(body) ? strField(body, 'ariaSnapshot') : '';
  if (!snap) throw new Error('Browser worker returned no live snapshot (the worker may not support /snapshot yet).');
  return {
    ok: isRecord(body) ? Boolean(body.ok) : false,
    sessionId: strField(body, 'sessionId') || sessionId,
    url: strField(body, 'url'),
    title: strField(body, 'title'),
    ariaSnapshot: snap,
  };
}

/** Format a snapshot as the [LIVE ELEMENTS] context block the driving
 * model sees: the (truncated) aria tree plus the instruction to click
 * by ref instead of coordinates. Refs are valid only until the next
 * snapshot — a navigation or action can renumber them, so the model
 * must use the latest block. Pure function, exported for tests. */
export function formatLiveElements(snapshot: LiveSnapshot): string {
  const tree = snapshot.ariaSnapshot.length > MAX_LIVE_SNAPSHOT_CHARS
    ? `${snapshot.ariaSnapshot.slice(0, MAX_LIVE_SNAPSHOT_CHARS)}\n…(snapshot truncated at ${String(MAX_LIVE_SNAPSHOT_CHARS)} chars)`
    : snapshot.ariaSnapshot;
  const where = snapshot.url || snapshot.title ? ` (${[snapshot.url, snapshot.title].filter(Boolean).join(' — ')})` : '';
  return `[LIVE ELEMENTS${where} — click elements by their ref (browser_click ref=e12), NOT by x/y coordinates. Refs are valid only until the next action/navigation — use the latest [LIVE ELEMENTS] block:\n${tree}]`;
}

/** Does this aria snapshot still contain this ref? Pure check for the
 * stale-ref retry: a ref that is gone from a fresh snapshot no longer
 * resolves, so the click must fall back to coordinates. */
export function snapshotHasRef(snapshot: LiveSnapshot, ref: string): boolean {
  if (!isLiveRef(ref)) return false;
  return snapshot.ariaSnapshot.includes(`[ref=${ref}]`);
}

/** Navigation-history state for one live tab (Phase 2). */
export interface LiveHistory {
  sessionId: string;
  url?: string;
  canGoBack: boolean;
  canGoForward: boolean;
}

/** GET /api/live/:id/history — where the tab sits in its history
 * (CDP Page.getNavigationHistory on the worker). Read-only: the worker
 * answers it even while the session is paused, so the Browser tab can
 * keep the back/forward buttons' disabled state correct while the user
 * drives. Throws a 404 (isWorkerSessionGoneError) when the session is gone. */
export async function getLiveHistory(sessionId: string): Promise<LiveHistory> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  if (!sessionId) throw new Error('getLiveHistory needs a session id.');
  const body = await liveSessionJsonFetch(cfg, sessionId, `/api/live/${encodeURIComponent(sessionId)}/history`, {}, 15000, true);
  return {
    sessionId: strField(body, 'sessionId') || sessionId,
    url: strField(body, 'url'),
    canGoBack: isRecord(body) ? Boolean(body.canGoBack) : false,
    canGoForward: isRecord(body) ? Boolean(body.canGoForward) : false,
  };
}

export interface WorkerSearchResult { title: string; url: string; snippet: string; publishedDate?: string; }

// ---------------------------------------------------------------------------
// Phase 3 — input parity helpers (find / copy text / upload / downloads).
// Find and copy-text run through the worker's existing `evaluate` action
// (no new worker verb needed); upload and downloads use the new worker
// routes added in Phase 3 (POST /api/live/:id/upload,
// GET /api/live/:id/downloads[/:downloadId]).
// ---------------------------------------------------------------------------

/** Cap for a live-tab file upload (bytes). The worker's express.json
 * limit is 1 MB, so 500 KB of file (~684 KB of base64 + JSON overhead)
 * is the largest safe size — enforced here AND on the worker. */
export const MAX_LIVE_UPLOAD_BYTES = 500 * 1024;

/** Cap for page text returned by livePageText (chars). */
export const MAX_LIVE_PAGE_TEXT_CHARS = 8000;

/** Build the in-page find expression for `evaluate`: counts
 * case-insensitive matches of `query` in visible text (script/style/
 * noscript skipped), selects match `index` (wrapped into range) and
 * scrolls it into view so it shows in the stream. Pure function —
 * exported for tests. The query is JSON-escaped into the expression,
 * never interpolated raw. At most 500 matches are collected, so a
 * huge page cannot flood the result. */
export function buildFindExpression(query: string, index: number): string {
  return `(() => {
  const q = ${JSON.stringify(query)};
  const target = ${String(Math.trunc(index) || 0)};
  if (!q || !document.body) return { count: 0, index: -1, found: false };
  const needle = q.toLowerCase();
  const visCache = new Map();
  const visible = (el) => {
    if (!el) return false;
    if (visCache.has(el)) return visCache.get(el);
    let v = true;
    try {
      if (el.closest && el.closest('[hidden],[aria-hidden="true"]')) v = false;
      else if (el.checkVisibility) v = el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      else { const cs = getComputedStyle(el); v = cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0'; }
    } catch { v = true; }
    visCache.set(el, v);
    return v;
  };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, { acceptNode: (n) => {
    const p = n.parentElement;
    if (!p) return NodeFilter.FILTER_REJECT;
    const tag = p.tagName;
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') return NodeFilter.FILTER_REJECT;
    return NodeFilter.FILTER_ACCEPT;
  } });
  const ranges = [];
  const deadline = Date.now() + 1500;
  let node, nodes = 0, chars = 0;
  while ((node = walker.nextNode()) && ranges.length < 500) {
    if (++nodes > 20000 || chars > 2000000 || (nodes % 512 === 0 && Date.now() > deadline)) break;
    if (!visible(node.parentElement)) continue;
    const text = (node.nodeValue || '').slice(0, 200000);
    chars += text.length;
    const lower = text.toLowerCase();
    let from = 0;
    for (;;) {
      const at = lower.indexOf(needle, from);
      if (at < 0) break;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + q.length);
      ranges.push(range);
      if (ranges.length >= 500) break;
      from = at + q.length;
    }
  }
  const sel = window.getSelection();
  if (sel) sel.removeAllRanges();
  const count = ranges.length;
  if (count === 0) return { count: 0, index: -1, found: false };
  const i = ((target % count) + count) % count;
  const range = ranges[i];
  const el = range.startContainer.parentElement;
  if (el && el.scrollIntoView) el.scrollIntoView({ block: 'center' });
  if (sel) sel.addRange(range);
  return { count, index: i, found: true };
})()`;
}

export interface LiveFindResult { count: number; index: number; found: boolean; }

/** Find `query` on the live page: returns the match count and which
 * match is now selected (index wraps). The selected match is
 * highlighted + scrolled into view in the stream. */
export async function liveFindText(sessionId: string, query: string, index = 0): Promise<LiveFindResult> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  if (!sessionId) throw new Error('liveFindText needs a session id.');
  const q = (query || '').trim();
  if (!q) throw new Error('find needs a query.');
  if (q.length > 200) throw new Error('find query is too long (max 200 chars).');
  const result = await liveAction(sessionId, 'evaluate', { expression: buildFindExpression(q, index) });
  const inner: unknown = isRecord(result) ? result.result : undefined;
  return {
    count: isRecord(inner) && typeof inner.count === 'number' ? inner.count : 0,
    index: isRecord(inner) && typeof inner.index === 'number' ? inner.index : -1,
    found: isRecord(inner) ? Boolean(inner.found) : false,
  };
}

/** Clear the find selection on the live page (Escape in the panel). */
export async function liveClearFind(sessionId: string): Promise<boolean> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  if (!sessionId) throw new Error('liveClearFind needs a session id.');
  await liveAction(sessionId, 'evaluate', { expression: '(() => { const s = window.getSelection(); if (s) s.removeAllRanges(); return true; })()' });
  return true;
}

export interface LivePageText { text: string; length: number; truncated: boolean; }

/** The live page's visible text (innerText, capped). True text
 * selection is impossible on an image stream — this read path is the
 * honest substitute: the panel copies from here, the agent reads it. */
/** Pass3 C07-M5: budgeted visible-text walk — node/time caps,
 * computed visibility (display:none / visibility / opacity, not just
 * [hidden]), and text sliced to the remaining cap BEFORE trim so one
 * huge text node cannot freeze the tab. Exported for tests. */
export function buildPageTextExpression(): string {
  return `(() => {
  if (!document.body) return '';
  const cap = ${String(MAX_LIVE_PAGE_TEXT_CHARS + 1)};
  const skip = new Set(['SCRIPT','STYLE','NOSCRIPT','IFRAME','SVG']);
  const visCache = new Map();
  const visible = (el) => {
    if (visCache.has(el)) return visCache.get(el);
    let v = true;
    try {
      if (el.closest && el.closest('[hidden],[aria-hidden="true"]')) v = false;
      else if (el.checkVisibility) v = el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      else { const cs = getComputedStyle(el); v = cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0'; }
    } catch { v = true; }
    visCache.set(el, v);
    return v;
  };
  const parts = [];
  let total = 0, nodes = 0;
  const deadline = Date.now() + 1500;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    if (++nodes > 20000 || (nodes % 512 === 0 && Date.now() > deadline)) break;
    const p = node.parentElement;
    if (!p || skip.has(p.tagName)) continue;
    if (!visible(p)) continue;
    const t = (node.nodeValue || '').slice(0, cap).trim();
    if (!t) continue;
    parts.push(t);
    total += t.length + 1;
    if (total > cap) break;
  }
  return parts.join('\\n').slice(0, cap);
})()`;
}

export async function livePageText(sessionId: string): Promise<LivePageText> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  if (!sessionId) throw new Error('livePageText needs a session id.');
  // Pass2 B07-M8: capped visible-text walk — the old expression
  // materialised full body innerText (layout + hidden text) before
  // slicing, freezing large/hostile pages.
  const expression = buildPageTextExpression();
  const result = await liveAction(sessionId, 'evaluate', { expression });
  const text = isRecord(result) && typeof result.result === 'string' ? result.result : '';
  const truncated = text.length > MAX_LIVE_PAGE_TEXT_CHARS;
  const out = truncated ? text.slice(0, MAX_LIVE_PAGE_TEXT_CHARS) : text;
  return { text: out, length: out.length, truncated };
}

export interface LiveUploadInput { fileName: string; mimeType?: string; base64: string; selector?: string; }

/** R2-P2-S08-L8: strict base64 shape — alphabet only, length a
 * multiple of 4, padding (`=`/`==`) only at the very end. The size
 * helper below used to accept pure padding / invalid characters
 * (`"=="` sized as −1 bytes, `"===="` as 1), so corrupt uploads
 * passed both cap checks and failed confusingly on the worker. */
export function isValidBase64(base64: string): boolean {
  if (!base64 || base64.length % 4 !== 0) return false;
  return /^[A-Za-z0-9+/]+={0,2}$/.test(base64)
    && !base64.slice(0, -2).includes('=');
}

/** S08 L-3: exact decoded size of a base64 string. The old
 * `floor(len * 3 / 4)` overestimated by the padding bytes, so a file
 * of exactly the cap (512000 bytes → 682668 chars → estimate 512001)
 * was wrongly rejected as too large. R2-P2-S08-L8: invalid base64
 * sizes as −1 (never a passing size) — callers validate the shape
 * with isValidBase64 first and 400 on it. */
export function base64DecodedByteLength(base64: string): number {
  if (!isValidBase64(base64)) return -1;
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

/** POST /api/live/:id/upload — set a file on the page's file input.
 * The file travels as base64 in JSON; the 500 KB cap keeps the body
 * under the worker's 1 MB express.json limit. */
export async function uploadLiveFile(sessionId: string, file: LiveUploadInput): Promise<{ fileName: string; size: number; selector: string }> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  if (!sessionId) throw new Error('uploadLiveFile needs a session id.');
  if (!file.base64) throw new Error('upload needs base64 file data.');
  // R2-P2-S08-L8: shape first — invalid base64 is a clean caller
  // error here, not a corrupt file input on the worker.
  if (!isValidBase64(file.base64)) throw new Error('upload file data is not valid base64.');
  const approxBytes = base64DecodedByteLength(file.base64);
  if (approxBytes > MAX_LIVE_UPLOAD_BYTES) throw new Error('File is too large — live-tab uploads are capped at 500 KB.');
  const body = await liveSessionJsonFetch(cfg, sessionId, `/api/live/${encodeURIComponent(sessionId)}/upload`, {
    method: 'POST',
    body: JSON.stringify({ fileName: file.fileName, mimeType: file.mimeType || 'application/octet-stream', base64: file.base64, ...(file.selector ? { selector: file.selector } : {}) }),
  }, 60000);
  return {
    fileName: strField(body, 'fileName') || file.fileName,
    size: numField(body, 'size') ?? 0,
    selector: strField(body, 'selector') || 'auto',
  };
}

/** R2-P2-S08-L2: Content-Disposition for a download whose filename
 * may be non-ASCII (e.g. a Bengali `হিসাব.pdf`). Node's setHeader
 * throws ERR_INVALID_CHAR outside latin1, so the old header made
 * those downloads always fail 502. RFC 5987: an ASCII fallback
 * `filename=` plus `filename*=UTF-8''…` carrying the real name. */
export function contentDispositionAttachment(fileName: string): string {
  const name = (fileName || 'download').replace(/["\r\n]/g, '') || 'download';
  const asciiFallback = name.replace(/[^\x20-\x7e]/g, '_') || 'download';
  const encoded = encodeURIComponent(name).replace(/['()*!]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

/** R2-P2-S08-L2: a worker-supplied mime type is only forwarded when
 * it has a plain token shape (`type/subtype` plus optional
 * `; param=value` pairs) — anything else (non-ASCII, CR/LF header
 * injection) falls back to octet-stream instead of throwing in
 * setHeader and 502ing the download. */
export function safeDownloadMimeType(mimeType: string | undefined): string {
  const mime = (mimeType || '').trim();
  if (/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+(\s*;\s*[A-Za-z0-9!#$&^_.+-]+=[A-Za-z0-9!#$&^_.+\-"]+)*$/.test(mime)) {
    return mime;
  }
  return 'application/octet-stream';
}

export interface LiveDownload { id: string; fileName: string; size: number; mimeType: string; savedAt: string; }

/** GET /api/live/:id/downloads — files the tab downloaded (metadata). */
export async function listLiveDownloads(sessionId: string, signal?: AbortSignal): Promise<LiveDownload[]> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  if (!sessionId) throw new Error('listLiveDownloads needs a session id.');
  const body = await liveSessionJsonFetch(cfg, sessionId, `/api/live/${encodeURIComponent(sessionId)}/downloads`, signal ? { signal } : {}, 15000, true);
  const list: unknown[] = isRecord(body) && Array.isArray(body.downloads) ? body.downloads : [];
  // Pass1 A07-L12: cap the list at the HTTP layer too.
  return list
    .filter((d: unknown): d is Record<string, unknown> => isRecord(d))
    .slice(0, 100)
    .map((d) => ({
      id: (strField(d, 'id') || '').slice(0, 256),
      fileName: (strField(d, 'fileName') || 'download').slice(0, 512),
      size: Math.max(0, Math.floor(numField(d, 'size') ?? 0)) || 0,
      mimeType: (strField(d, 'mimeType') || 'application/octet-stream').slice(0, 256),
      savedAt: (strField(d, 'savedAt') || '').slice(0, 64),
    }))
    .filter((d) => d.id !== '');
}

/** GET /api/live/:id/downloads/:id — one file's bytes (binary). The
 * list is the source of the file name/mime (the bytes route returns
 * only a body) — it is fetched first so the download keeps its name. */
export async function getLiveDownload(
  sessionId: string,
  downloadId: string,
  signal?: AbortSignal,
  consume?: (file: { bytes: Buffer; fileName: string; mimeType: string }) => Promise<void>,
): Promise<{ bytes: Buffer; fileName: string; mimeType: string }> {
  // R2-P2-S08-M4: one large transfer at a time (see
  // withLargeLiveTransferSlot) — concurrent 50 MB downloads/PDFs
  // OOM'd the 512 MB instance. R2-P3-S08-L4: the route's disconnect
  // signal drops a queued download and aborts a running one.
  // RAM S12 (R10 §4.2): the slot used to cover only the fetch, so
  // the route's res.send retained up to 50 MB per slow client AFTER
  // the slot was released — N slow clients pinned N x 50 MB while
  // the next transfer started. `consume` (the route's send, awaited
  // to finish/close) runs INSIDE the slot, bounding retained bytes
  // to one transfer; a second download queues behind a stalled
  // first (the existing bounded queue) instead of piling up beside it.
  return withLargeLiveTransferSlot(async (sig) => {
    const file = await getLiveDownloadInner(sessionId, downloadId, sig);
    if (consume) await consume(file);
    return file;
  }, { signal });
}

async function getLiveDownloadInner(sessionId: string, downloadId: string, signal?: AbortSignal): Promise<{ bytes: Buffer; fileName: string; mimeType: string }> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  if (!sessionId || !downloadId) throw new Error('getLiveDownload needs a session id and a download id.');
  const downloads = await listLiveDownloads(sessionId, signal);
  const found = downloads.find((d) => d.id === downloadId);
  if (!found) throw httpError('Download not found', 404);
  // A20 H20: enforce the cap BEFORE fetching — the list exposes the
  // size, so a file over the cap is refused without ever pulling its
  // bytes into server RAM. The fetch itself is capped incrementally
  // too, in case the listed size lies.
  if (found.size > MAX_LIVE_DOWNLOAD_BYTES) {
    throw httpError(`Live browser download exceeds the ${String(Math.round(MAX_LIVE_DOWNLOAD_BYTES / 1024 / 1024))} MB cap`, 413);
  }
  const buf = await liveSessionBinaryFetch(cfg, sessionId, `/api/live/${encodeURIComponent(sessionId)}/downloads/${encodeURIComponent(downloadId)}`, 60000, MAX_LIVE_DOWNLOAD_BYTES, signal);
  return { bytes: buf, fileName: found.fileName, mimeType: found.mimeType };
}

// ---------------------------------------------------------------------------
// Phase 4 — sign-in & challenges: per-session cookie proxy + all-sites
// cookie import. The worker already implements GET/POST
// /api/live/:id/cookies (harvest/inject one live session); the site
// proxies them so the agent and the panel share the session's cookies,
// and browse_resume harvests the solved session's cookies instead of
// passing []. Cookie VALUES are never logged anywhere in this file —
// they only pass through, shaped and forwarded.
// ---------------------------------------------------------------------------

export interface LiveSessionCookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  expires?: number;
  /** Pass2 B07-H2: flags round-trip harvest -> re-inject; dropping
   * them downgraded HttpOnly/Secure sign-in cookies to JS-readable. */
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

/** Shape one harvested cookie: name+value required, everything else
 * best-effort. Returns null for entries that cannot be applied back. */
export function normalizeLiveCookie(c: unknown): LiveSessionCookie | null {
  if (!isRecord(c)) return null;
  const name = strField(c, 'name');
  // Pass2 B07-H2: empty-value deletion cookies round-trip too
  // (value may be '' when expires marks deletion); a missing value
  // still drops the entry.
  const value = typeof c.value === 'string' ? c.value : null;
  // Pass3 C07-L10: bound harvested fields the same way the inject
  // validator does — an unbounded name/value/domain/path from the
  // worker flowed straight into resume/inject payloads.
  if (!name || value === null || !COOKIE_NAME_RE.test(name)) return null;
  if (value.length > MAX_LIVE_COOKIE_VALUE_CHARS || /[;\u0000-\u001f\u007f]/.test(value)) return null;
  const cookie: LiveSessionCookie = { name, value };
  const domain = strField(c, 'domain');
  if (domain && domain.length <= 253 && COOKIE_DOMAIN_RE.test(domain)) cookie.domain = domain;
  const path = strField(c, 'path');
  if (path && path.length <= 1024 && path.startsWith('/') && !/[\s\u0000-\u001f\u007f]/.test(path)) cookie.path = path;
  const expires = numField(c, 'expires');
  if (expires !== undefined) cookie.expires = expires;
  if (typeof c.httpOnly === 'boolean') cookie.httpOnly = c.httpOnly;
  if (typeof c.secure === 'boolean') cookie.secure = c.secure;
  if (c.sameSite === 'Strict' || c.sameSite === 'Lax' || c.sameSite === 'None') cookie.sameSite = c.sameSite;
  // Pass3 C07-L10: sameSite None without secure is rejected by
  // Playwright/Chromium on re-inject — normalise secure on.
  if (cookie.sameSite === 'None' && cookie.secure !== true) cookie.secure = true;
  return cookie;
}

/** R3 S03-L8 — per-cookie shape validation for the per-session cookie
 * inject route (POST /api/browser/live/:sessionId/cookies). Same shape
 * normalizeLiveCookie enforces on the way out, plus a per-value size
 * cap: the route used to forward entries unchecked (only a 1000-count
 * cap), so malformed entries wasted a worker round-trip and were
 * silently skipped there. Returns the first problem as an error
 * message, or null when every entry is injectable. */
export const MAX_LIVE_COOKIE_VALUE_CHARS = 8192;

const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,256}$/;
const COOKIE_DOMAIN_RE = /^\.?[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*$/;

export function validateLiveSessionCookies(cookies: unknown): string | null {
  if (!Array.isArray(cookies)) return 'cookies (a non-empty array) is required';
  for (let i = 0; i < cookies.length; i++) {
    const entry: unknown = cookies[i];
    if (!isRecord(entry)) return `Cookie ${String(i + 1)} is not an object — each cookie needs a name and a value.`;
    const name = entry.name;
    const value = entry.value;
    // Pass1 A07-M8: token-shaped name, no ;/CRLF/control in value,
    // bounded domain/path, finite expires — entries used to forward
    // verbatim (extra fields included) to the worker cookie API.
    if (typeof name !== 'string' || !COOKIE_NAME_RE.test(name)) return `Cookie ${String(i + 1)} has an invalid name — each cookie needs a token-shaped string name and value.`;
    // Pass2 B07-H2: an empty value is a deletion cookie only when
    // expires marks it expired; otherwise it is still refused.
    const isDeletion = value === '' && typeof entry.expires === 'number' && entry.expires <= 0;
    if (typeof value !== 'string' || (!value && !isDeletion)) return `Cookie ${String(i + 1)} ("${name}") has no value — each cookie needs a string name and value.`;
    if (/[;\u0000-\u001f\u007f]/.test(value)) return `Cookie ${String(i + 1)} ("${name}") has an invalid value.`;
    if (value.length > MAX_LIVE_COOKIE_VALUE_CHARS) return `Cookie ${String(i + 1)} ("${name}") is too large — at most ${String(MAX_LIVE_COOKIE_VALUE_CHARS)} characters per value.`;
    if (entry.domain !== undefined && (typeof entry.domain !== 'string' || entry.domain.length > 253 || !COOKIE_DOMAIN_RE.test(entry.domain))) {
      return `Cookie ${String(i + 1)} ("${name}") has an invalid domain.`;
    }
    if (entry.path !== undefined && (typeof entry.path !== 'string' || entry.path.length > 1024 || !entry.path.startsWith('/') || /[\s\u0000-\u001f\u007f]/.test(entry.path))) {
      return `Cookie ${String(i + 1)} ("${name}") has an invalid path.`;
    }
    if (entry.expires !== undefined && (typeof entry.expires !== 'number' || !Number.isFinite(entry.expires) || entry.expires < -1 || entry.expires > 4102444800)) {
      return `Cookie ${String(i + 1)} ("${name}") has an invalid expires.`;
    }
    // Pass2 B07-H2: flags are validated, not stripped.
    if (entry.httpOnly !== undefined && typeof entry.httpOnly !== 'boolean') {
      return `Cookie ${String(i + 1)} ("${name}") has an invalid httpOnly.`;
    }
    if (entry.secure !== undefined && typeof entry.secure !== 'boolean') {
      return `Cookie ${String(i + 1)} ("${name}") has an invalid secure.`;
    }
    if (entry.sameSite !== undefined && entry.sameSite !== 'Strict' && entry.sameSite !== 'Lax' && entry.sameSite !== 'None') {
      return `Cookie ${String(i + 1)} ("${name}") has an invalid sameSite.`;
    }
    if (entry.sameSite === 'None' && entry.secure !== true) {
      return `Cookie ${String(i + 1)} ("${name}") has sameSite None without secure.`;
    }
  }
  return null;
}

/** Pass1 A07-M8: rebuild cleaned entries from allowlisted fields only —
 * unvalidated extras (url/httpOnly/secure/sameSite/…) never reach the
 * worker. Call after validateLiveSessionCookies passes. */
export function cleanLiveSessionCookies(cookies: unknown): LiveSessionCookie[] {
  if (!Array.isArray(cookies)) return [];
  const out: LiveSessionCookie[] = [];
  for (const entry of cookies) {
    if (!isRecord(entry)) continue;
    const cookie: LiveSessionCookie = { name: entry.name as string, value: entry.value as string };
    if (typeof entry.domain === 'string') cookie.domain = entry.domain;
    if (typeof entry.path === 'string') cookie.path = entry.path;
    if (typeof entry.expires === 'number') cookie.expires = entry.expires;
    // Pass2 B07-H2: preserve validated flags (see validate above).
    if (typeof entry.httpOnly === 'boolean') cookie.httpOnly = entry.httpOnly;
    if (typeof entry.secure === 'boolean') cookie.secure = entry.secure;
    if (entry.sameSite === 'Strict' || entry.sameSite === 'Lax' || entry.sameSite === 'None') cookie.sameSite = entry.sameSite;
    out.push(cookie);
  }
  return out;
}

/** GET /api/live/:id/cookies — harvest a live session's current cookies
 * (Playwright shape, so they can be handed straight back to a job
 * resume or re-injected into another session). */
export async function getLiveSessionCookies(sessionId: string): Promise<LiveSessionCookie[]> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  if (!sessionId) throw new Error('getLiveSessionCookies needs a session id.');
  const body = await liveSessionJsonFetch(cfg, sessionId, `/api/live/${encodeURIComponent(sessionId)}/cookies`, {}, 15000, true);
  const raw: unknown[] = isRecord(body) && Array.isArray(body.cookies) ? body.cookies : [];
  return raw.map(normalizeLiveCookie).filter((c): c is LiveSessionCookie => c !== null);
}

/** POST /api/live/:id/cookies — inject cookies into a live session.
 * Returns { applied, skipped } from the worker. */
export async function setLiveSessionCookies(
  sessionId: string,
  cookies: LiveSessionCookie[],
): Promise<{ applied: number; skipped: number }> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  if (!sessionId) throw new Error('setLiveSessionCookies needs a session id.');
  if (!Array.isArray(cookies) || cookies.length === 0) throw new Error('setLiveSessionCookies needs at least one cookie.');
  // R3 S03-L8: same per-entry shape check as the route — malformed
  // entries are refused here too, not silently skipped by the worker.
  const shapeError = validateLiveSessionCookies(cookies);
  if (shapeError) throw new Error(shapeError);
  const body = await liveSessionJsonFetch(cfg, sessionId, `/api/live/${encodeURIComponent(sessionId)}/cookies`, {
    method: 'POST',
    body: JSON.stringify({ cookies: cleanLiveSessionCookies(cookies) }),
  }, 30000);
  return {
    applied: isRecord(body) ? numField(body, 'applied') ?? 0 : 0,
    skipped: isRecord(body) ? numField(body, 'skipped') ?? 0 : 0,
  };
}

// ---------------------------------------------------------------------------
// Phase 5 — long tasks: popups + permission prompts. The worker adopts a
// popup as its own live session (same context — no pool context spent)
// and holds a page's permission calls until the user answers; the site
// proxies both, and registers an adopted popup under the opener's owner
// (S18-H8) so the panel and the agent can drive it like any other tab.
// ---------------------------------------------------------------------------

export interface LivePopup {
  sessionId: string;
  url: string;
  title: string;
  /** True when the popup looks like an OAuth / sign-in window
   * (accounts./login./auth. host or an oauth/login path) — the
   * panel labels it a login window so the user knows to open it
   * and finish signing in there. */
  isLogin?: boolean;
}

/** Popup origin fence: a popup URL comes from the page/worker, so
 * it is untrusted. Only http(s) (or about:blank / not-yet-navigated)
 * popups on public hosts with standard ports are ever offered for
 * adoption — file:/javascript:/data:, credential-bearing URLs
 * (secret leak into banners/logs), localhost and private/reserved
 * IP literals (SSRF into the worker's network) are refused. DNS
 * rebinding to a private answer remains the worker-side
 * interception half, same residual as assertBrowserNavigationUrl. */
export function popupUrlAllowed(rawUrl: string): boolean {
  if (rawUrl === '' || rawUrl === 'about:blank') return true;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.port && parsed.port !== '80' && parsed.port !== '443') return false;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return false;
  // isPrivateOrReservedIp fails closed on non-IPs, so only judge
  // IP literals here; hostnames are the worker-side DNS half.
  const isIpLiteral = host.includes(':') || /^[0-9.]+$/.test(host);
  if (isIpLiteral && isPrivateOrReservedIp(host)) return false;
  return true;
}

/** Heuristic: does this popup look like an OAuth / sign-in window? */
export function isLoginPopupUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  const labels = parsed.hostname.toLowerCase().split('.');
  if (labels.some((l) => l === 'accounts' || l === 'login' || l === 'auth' || l === 'oauth' || l === 'sso' || l === 'signin')) return true;
  return /(^|\/|[-_])(oauth2?|login|signin|sign-in|auth)(\/|[-_]|$)/i.test(parsed.pathname);
}

export interface LivePermissionRequest {
  id: string;
  type: string;
  origin: string;
}

/** Short label for a permission type (agent message + panel banner
 * share the wording — the panel keeps its own copy; this is the
 * server-side one). */
export function livePermissionLabel(type: string): string {
  if (type === 'geolocation') return 'location';
  if (type === 'camera') return 'camera';
  if (type === 'microphone') return 'microphone';
  if (type === 'camera+microphone') return 'camera and microphone';
  if (type === 'notifications') return 'notifications';
  return type || 'permission';
}

/** GET /api/live/:id/popups — popups this tab adopted (each a live
 * session of its own). Read-only, like history. */
export async function listLivePopups(sessionId: string): Promise<LivePopup[]> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  if (!sessionId) throw new Error('listLivePopups needs a session id.');
  const body = await liveSessionJsonFetch(cfg, sessionId, `/api/live/${encodeURIComponent(sessionId)}/popups`, {}, 15000, true);
  const list: unknown[] = isRecord(body) && Array.isArray(body.popups) ? body.popups : [];
  // Pass3 C07-L5: bound count + field sizes (worker/page-controlled).
  return list.slice(0, 50)
    .filter((p: unknown): p is Record<string, unknown> => isRecord(p))
    .map((p) => ({
      sessionId: (strField(p, 'sessionId') || '').slice(0, 128),
      url: (strField(p, 'url') || '').slice(0, 2048),
      title: (strField(p, 'title') || '').slice(0, 300),
    }))
    .filter((p) => p.sessionId !== '')
    // Popup origin fence: never offer a popup the fence refuses
    // (see popupUrlAllowed) — it stays unadoptable.
    .filter((p) => popupUrlAllowed(p.url))
    .map((p) => ({ ...p, ...(isLoginPopupUrl(p.url) ? { isLogin: true } : {}) }));
}

/** GET /api/live/:id/permissions — permission requests still waiting
 * on the page. Read-only, like history. */
export async function listLivePermissions(sessionId: string): Promise<LivePermissionRequest[]> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  if (!sessionId) throw new Error('listLivePermissions needs a session id.');
  const body = await liveSessionJsonFetch(cfg, sessionId, `/api/live/${encodeURIComponent(sessionId)}/permissions`, {}, 15000, true);
  const list: unknown[] = isRecord(body) && Array.isArray(body.permissions) ? body.permissions : [];
  return list.slice(0, 50)
    .filter((p: unknown): p is Record<string, unknown> => isRecord(p))
    .map((p) => ({
      id: (strField(p, 'id') || '').slice(0, 128),
      type: (strField(p, 'type') || '').slice(0, 64),
      origin: (strField(p, 'origin') || '').slice(0, 512),
    }))
    .filter((p) => p.id !== '');
}

/** POST /api/live/:id/permissions {requestId, allow} — the user's
 * Allow/Deny answer (never the agent's). */
export async function decideLivePermission(
  sessionId: string,
  requestId: string,
  allow: boolean,
): Promise<{ requestId: string; allowed: boolean; resolved: boolean }> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  if (!sessionId) throw new Error('decideLivePermission needs a session id.');
  if (!requestId) throw new Error('decideLivePermission needs a request id.');
  const body = await liveSessionJsonFetch(cfg, sessionId, `/api/live/${encodeURIComponent(sessionId)}/permissions`, {
    method: 'POST',
    body: JSON.stringify({ requestId, allow }),
  }, 30000);
  // R2-P1-S08-L5: a worker response that omits `allowed` is a failure
  // — echoing the requested decision would report a permission as
  // granted while nothing changed. `resolved` defaults to false
  // honestly (unresolved), it never echoes a request.
  if (!isRecord(body) || typeof body.allowed !== 'boolean') {
    throw new Error('Browser worker did not return the applied permission decision.');
  }
  return {
    requestId: strField(body, 'requestId') || requestId,
    allowed: body.allowed,
    resolved: Boolean(body.resolved),
  };
}

/** GET /api/live/:id — one session's worker status (id + url). Used to
 * verify an adopted popup really exists before registering it. Throws
 * a 404 (isWorkerSessionGoneError) when the session is gone. The
 * timeout is 15 s by default; cap probes pass 5 s (R4 S03-L6). */
export async function getLiveSessionStatus(sessionId: string, timeoutMs = 15000): Promise<{ id: string; url?: string }> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  if (!sessionId) throw new Error('getLiveSessionStatus needs a session id.');
  const body = await liveSessionJsonFetch(cfg, sessionId, `/api/live/${encodeURIComponent(sessionId)}`, {}, timeoutMs, true);
  return { id: strField(body, 'sessionId') || sessionId, url: strField(body, 'url') };
}

/** Register an adopted popup session under the opener's owner so the
 * panel and the agent can drive it like any other tab. The opener must
 * belong to this owner (the HTTP route checks it first; the agent path
 * checks it here), the per-pairing tab cap applies (a popup at a full
 * cap is refused with the tab-limit error — the popup stays listed on
 * the opener and can be adopted after closing a tab), and the session
 * must exist on the worker (a gone popup is a 404, never a phantom
 * tab). */
export async function adoptLiveSessionInner(
  sessionId: string,
  openerSessionId: string,
  ownerKey?: string,
  opts?: { isAdmin?: boolean },
): Promise<{ id: string; url?: string; createdOnSecondary?: boolean }> {
  const owner = ownerKey || 'legacy';
  if (!sessionId || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) throw new Error('adoptLiveSession needs a popup session id.');
  if (!openerSessionId) throw new Error('adoptLiveSession needs the opener session id.');
  // S18-H8: only the opener's owner may adopt its popup.
  if (!canAccessLiveSession(openerSessionId, owner)) {
    throw new Error('This live browser session belongs to another browser.');
  }
  // Pass1 A07-M6: an existing owner record is never silently
  // overwritten. Same owner = idempotent success (no double cap
  // count); a different owner = refusal, whatever the opener lists.
  pruneLiveSessionOwners();
  const existingRecord = liveSessionOwners.get(sessionId);
  if (existingRecord) {
    if (ownerMatches(existingRecord.owner, owner)) {
      const cfg0 = getWorkerConfig();
      return {
        id: sessionId,
        ...(existingRecord.workerUrl && cfg0 && existingRecord.workerUrl !== cfg0.primaryUrl
          ? { createdOnSecondary: true as const }
          : {}),
      };
    }
    throw new Error('This live browser session belongs to another browser.');
  }
  // R3 S01 C-1: an owner pairing gets the owner cap (4), like the
  // legacy caller — a second pairing stays at 2.
  const cap = isOwnerPairing(owner) ? LIVE_CAP_OWNER : LIVE_CAP_OTHER;
  // S03-M1 (R2): best-effort wake before the cap probe, but only when
  // this owner actually has recorded sessions — the only case where
  // probing a cold worker could delete records. Best-effort (30 s,
  // failure ignored): adopt has no hard wake step of its own, and the
  // gone-only probe below keeps records on any non-404 failure anyway,
  // so a still-sleeping worker costs a retry, never a lost tab. The
  // popup/status calls after the cap check fail honestly if the worker
  // is still down.
  if (getWorkerConfig() && ownedLiveSessionCount(owner) > 0) {
    await waitForWorkerReady(30000, 5000);
  }
  const liveCount = await liveSessionCountFor(owner);
  if (liveCount >= cap) {
    throw new Error(`Live browser tab limit reached (${String(cap)} open tabs for this browser) — close a tab first.`);
  }
  // S03-L1 (R1): adopting never verified the popup belongs to the
  // opener — knowing another pairing's live session id was enough to
  // steal its tab (liveSessionOwners.set overwrites the victim's owner
  // record). The popup must appear in the opener's own popup list.
  const popups = await listLivePopups(openerSessionId);
  if (!popups.some((p) => p.sessionId === sessionId)) {
    throw new Error('This popup does not belong to that live browser session.');
  }
  // R1 H2: the popup lives on the opener's worker — probe it there
  // (routed by the opener id), not on the primary: a secondary
  // opener's popup 404s on the primary and adoption would fail for
  // a live tab. The adopted record inherits the opener's worker.
  const adoptCfg = getWorkerConfig();
  if (!adoptCfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  const popupBody = await liveSessionJsonFetch(adoptCfg, openerSessionId, `/api/live/${encodeURIComponent(sessionId)}`, {}, 15000, true);
  // Pass3 C07-L5: refuse a worker-echoed id that differs from the
  // requested popup id — recording the requested id while returning
  // another would hand the panel a tab it cannot drive (or worse,
  // one belonging to someone else).
  const echoedId = strField(popupBody, 'sessionId');
  if (echoedId && echoedId !== sessionId) {
    throw new Error('Browser worker returned a different popup session id — adoption refused.');
  }
  const status = { id: sessionId, url: strField(popupBody, 'url') };
  const openerWorkerUrl = getLiveSessionWorkerUrl(openerSessionId);
  // R3 L-2: the adopted popup runs on the opener's worker — a popup
  // adopted from a secondary opener runs on the secondary, so it
  // inherits the opener's createdOnSecondary flag (the R2 M-4 banner
  // "your saved sign-in may not apply here" was missing exactly for
  // secondary-opener popups, which opened signed-out with no
  // explanation). A pre-fix opener record has no workerUrl, which
  // means the primary — no flag, as before.
  const createdOnSecondary = Boolean(openerWorkerUrl && openerWorkerUrl !== adoptCfg.primaryUrl);
  const openerRecord = liveSessionOwners.get(openerSessionId);
  liveSessionOwners.set(sessionId, {
    owner,
    // Pass3 C07-H1: the popup shares the opener's context — inherit
    // its creation time/exemption so the claim comparison is the same.
    createdAtMs: openerRecord?.createdAtMs ?? Date.now(),
    ...(openerRecord?.cookieStoreExempt || opts?.isAdmin === true || isOwnerKey(owner) ? { cookieStoreExempt: true } : {}),
    ...(openerWorkerUrl ? { workerUrl: openerWorkerUrl } : {}),
  });
  // R4 S03-M5: persist the adopted owner record (see startLiveSession).
  saveLiveSessionOwners();
  await flushLiveSessionOwnersToCloud();
  return { id: status.id, url: status.url, ...(createdOnSecondary ? { createdOnSecondary: true as const } : {}) };
}

/** BRW-M5: adopt serialised per owner (see runSerializedByOwner) — a
 * concurrent start + adopt for the same owner share one cap check. */
export async function adoptLiveSession(
  sessionId: string,
  openerSessionId: string,
  ownerKey?: string,
  opts?: { isAdmin?: boolean },
): Promise<{ id: string; url?: string; createdOnSecondary?: boolean }> {
  return runSerializedByOwner(ownerKey || 'legacy', () => adoptLiveSessionInner(sessionId, openerSessionId, ownerKey, opts));
}

/** POST /api/search {q} — the worker's 11-leg web search (Tavily → … →
 * DuckDuckGo → Wikipedia). Returns [] when unconfigured or on any error —
 * callers fall back to opening a search page in the live browser.
 * `signal` (A20 L51) aborts the in-flight worker call when the caller
 * loses its race — without it a lost race still burned the worker.
 * R2 M-3: through the primary→secondary failover (idempotent read) —
 * a primary outage used to silently drop the worker search leg. */
export async function searchWorkerSites(query: string, signal?: AbortSignal): Promise<WorkerSearchResult[]> {
  return (await searchWorkerSitesDetailed(query, signal)).results;
}

/** Pass1 A17-M6: same leg, but the worker's real provider name
 * (body.provider — tavily/firecrawl/…) and per-result publish dates
 * are propagated instead of collapsing everything to "worker". */
export async function searchWorkerSitesDetailed(
  query: string,
  signal?: AbortSignal,
): Promise<{ results: WorkerSearchResult[]; provider?: string }> {
  const cfg = getWorkerConfig();
  if (!cfg) return { results: [] };
  const q = (query || '').trim();
  if (!q) return { results: [] };
  try {
    const { body } = await workerFetchWithFallback(cfg, '/api/search', {
      method: 'POST',
      body: JSON.stringify({ q }),
      ...(signal ? { signal } : {}),
    }, 30000);
    const results: unknown[] = isRecord(body) && Array.isArray(body.results) ? body.results.slice(0, 50) : [];
    const provider = isRecord(body) && typeof body.provider === 'string' && body.provider
      ? body.provider.slice(0, 40)
      : undefined;
    return {
      provider,
      results: results
        .filter((r: unknown) => isRecord(r) && typeof r.url === 'string' && r.url !== '')
        .map((r: unknown) => ({
          title: (strField(r, 'title') ?? '').slice(0, 300),
          url: (strField(r, 'url') ?? '').slice(0, 2048),
          snippet: (strField(r, 'snippet') ?? '').slice(0, 1000),
          ...((strField(r, 'publishedDate') ?? strField(r, 'date'))
            ? { publishedDate: (strField(r, 'publishedDate') ?? strField(r, 'date')) as string }
            : {}),
        })),
    };
  } catch {
    return { results: [] };
  }
}

// ---------------------------------------------------------------------------
// Google sign-in cookies (cookie import) — the reliable path when Google
// refuses to sign in inside the worker browser ("This browser or app may
// not be secure"). The user signs in to Google in his OWN Chrome, exports
// cookies.txt ("Get cookies.txt LOCALLY"), and imports it here; the worker
// stores it server-side and applies it to every new live session before
// navigation, so Google opens already signed in. Cookie VALUES are never
// logged or returned — status is counts/domains only. See
// nexus-browser-server/docs/GOOGLE_SIGNIN.md.
// ---------------------------------------------------------------------------

export interface GoogleCookiesStatus {
  stored: boolean;
  domains: string[];
  count: number;
  /** R3 L-4: true when the primary write landed but the secondary
   * mirror did not — the stores have diverged and the failed mirror
   * is recorded for retry. R4 L-1: a status GET also sets this while
   * a mirror is pending for the store, so the warning survives a
   * reload. Absent/false = mirrored (or no secondary configured). */
  secondaryMirrorFailed?: boolean;
}

// S03-M2 (R2) — cookie-store ownership (site side). The worker's
// google/site cookie stores are GLOBAL: the worker applies the stored
// cookies to every new live session, and it has no per-pairing API.
// The R1 legacy-only gate over-blocked: "legacy" is only "no pairing
// cookie" (server/auth.ts, sessionOwnership.ts), so the owner's own
// second browser — any browser paired after Feature B — got 403 on
// its own import. The site-side allow-list below is the fix for this
// round (a worker-side per-pairing store is the proper fix, but the
// worker repo is out of scope here):
//   * legacy (no pairing cookie) may NOT touch a store at all through
//     the HTTP routes — forbidNonLegacyCookieStore 403s every
//     cookie-less caller with OWNER_PAIRING_REQUIRED before the
//     handler body (R3 S01 C-1 / R4 S03-M4); 'legacy' matches only a
//     store recorded as owned by 'legacy' (pre-R4 legacy-owned stores
//     keep working via equality), like any other owner key.
//   * the pairing that FIRST imports into an unclaimed store owns it —
//     but only an OWNER pairing (or legacy) may first-claim (R1 M4):
//     a non-owner first import is refused, so a second pairing can
//     never claim an empty store and overwrite the owner's sign-in.
//     A non-owner browser that must import is adopted as an owner
//     pairing first (Settings → Paired browsers on an owner browser),
//     or the owner imports from an owner browser.
//   * only that pairing (and legacy, on a legacy-owned store) may then
//     read / import / delete; any other pairing gets 403 with an
//     honest message;
//   * deleting the store releases the claim, so the next importer owns it.
//
// R4 S03-H1/H2 — the R3 claim was persisted to
// data/cookie-store-owners.json, but data/ is ephemeral on Render
// (gitignored, no persistent disk in render.yaml): every redeploy
// wiped the claim while the worker still held the owner's cookies, so
// the owner's next import 403'd and the only recovery (delete first)
// destroyed the only copy of the cookies. The claim is now DURABLE:
// one Firestore document (nexus_users/{uid}/serverState/
// cookie-store-owners — see durableRegistries.ts) is the home, and
// the data/ file is the offline fallback / local mirror. On boot (and
// lazily on first cookie-route touch) the cloud record is loaded and
// wins over a stale file; a file that is strictly newer (it holds a
// write the cloud has not seen yet) is pushed UP to the cloud at once.
// When Firestore is unconfigured the file behaviour is exactly as
// before. The in-memory copy is only a cache of whichever source won.
//
// MIGRATION RULE (R3, still true for genuinely pre-fix stores): a
// store that already holds cookies but has no recorded claim
// (imported before ownership tracking existed) is sealed as
// owned-by-'unknown' the first time a POST/DELETE touches it (see
// sealCookieStoreIfOccupied — a plain status GET never seals, R4
// S03-M3): no pairing may read, import into, or delete it. An OWNER
// pairing may reclaim an unknown-sealed store by importing into it
// (R4: the owner pairing is authenticated by the server token at pair
// time, so reclaim is no weaker than the owner delete that was already
// allowed — and the claim is durable now, so this is a rare backstop,
// not the routine post-deploy path). A store with no cookies and no
// claim is genuinely unclaimed: the first importer claims it, as
// before. The probe that seals the store is best-effort — if the
// worker is down / unconfigured / has no cookie endpoint yet (deploy
// pending), the store stays unclaimed and the route fails later with
// its usual error, never with a false 403.
// REMOVED (R4 S03-M4): the "legacy reclaims an unknown-sealed store"
// path was dead code through the HTTP routes — forbidNonLegacyCookie-
// Store 403s every cookie-less caller before the handler body, so no
// request ever reached the claim functions with ownerKey 'legacy',
// and making it reachable (a cookie-less caller presenting the server
// token) would reopen the R3 S01 C-1 hole (dropping the pairing cookie
// to bypass owner gates). The real recovery is now: the owner's
// pairing reclaims by re-importing (above), or deletes then re-imports
// — safe now that the claim is durable and the UI warns to keep the
// cookies.txt export before any delete. 'legacy' is therefore just
// another owner key here: it matches only a store recorded as owned
// by 'legacy' (pre-R4 legacy-owned stores keep working via equality).
// LIMITATION (documented, not fixable site-side): the store is one
// global bucket, so the owner's cookies still apply to every new live
// session the worker opens, whichever pairing opened it. First-claim
// is owner-only since R1 M4, so a non-owner pairing can no longer
// claim an empty store and replace the owner's sign-in — but the
// bucket itself is still shared. The real fix is per-pairing worker
// stores.
export type CookieStoreKind = 'google' | 'site';

/** Sentinel owner for a store that holds cookies but has no recorded
 * claim (see the migration rule above): owned by someone unknown, so
 * nobody but an owner pairing may touch it (reclaim by importing as
 * an owner pairing) until the owner clears it. */
export const UNKNOWN_COOKIE_STORE_OWNER = 'unknown';

interface CookieStoreClaim {
  owner: string;
  claimedAt: number;
}

export type CookieStoreClaims = Record<CookieStoreKind, CookieStoreClaim | null>;

let cookieStoreOwnersFileOverride: string | null = null;
/** Test-only override for the claims file (same pattern as
 * setSessionOwnersFileForTests). Production never sets it. */
export function setCookieStoreOwnersFileForTests(filePath: string | null): void {
  cookieStoreOwnersFileOverride = filePath;
  cookieStoreClaimsCache = null;
  cookieClaimsHydrated = false;
  cookieClaimsHydratePromise = null;
  cookieClaimsLastHydrateAttemptMs = 0;
  cookieClaimsHydrateCooldownUntilMs = 0;
  cookieClaimsWriteSeq = 0;
  clearCookieClaimsPreHydrateIntents();
}

function cookieStoreOwnersFilePath(): string {
  return cookieStoreOwnersFileOverride
    || path.join(path.resolve(process.cwd(), 'data'), 'cookie-store-owners.json');
}

let cookieStoreClaimsCache: CookieStoreClaims | null = null;

// --- Durable home (R4 S03-H1/H2): Firestore mirror + hydrate. -------
// `undefined` = no mirror installed yet (boot has not run / tests that
// never set one) — file-only. `null` = explicitly no cloud (Firestore
// unconfigured) — file-only. A set mirror is the durable home.
let cookieClaimsMirror: CloudMirror<CookieStoreClaims> | null | undefined = undefined;
let cookieClaimsHydrated = false;
let cookieClaimsHydratePromise: Promise<{ settled: boolean; fromCloud: boolean }> | null = null;
let cookieClaimsLastHydrateAttemptMs = 0;
/** R2-P1-S16-L4 (S07-H1): counts local cookie-store writes (claim /
 * release / seal). A hydrate that started before a write landed must
 * never clobber that write with a stale whole-document cloud
 * snapshot — see hydrateCookieStoreClaimsFromCloud. */
let cookieClaimsWriteSeq = 0;
const COOKIE_CLAIMS_HYDRATE_RETRY_MS = 60_000;
/** R2-P2-S07-H2: stores released while the claims were not yet
 * hydrated — the write-during-hydrate merge must not adopt the cloud
 * claim back over the release. Cleared once a hydrate settles. */
const cookieClaimsReleasedBeforeHydrate = new Set<CookieStoreKind>();
/** R2-P3-S07-H2: stores claimed/sealed locally while unhydrated.
 * The write assumed the store was unclaimed (or unknown-sealed);
 * a recorded cloud claim by a real pairing wins the merge. */
const cookieClaimsWrittenBeforeHydrate = new Set<CookieStoreKind>();

function clearCookieClaimsPreHydrateIntents(): void {
  cookieClaimsReleasedBeforeHydrate.clear();
  cookieClaimsWrittenBeforeHydrate.clear();
}
/** R2-P2-S07-M1: bound on awaiting the in-flight hydrate in
 * ensureCookieStoreClaimsReady plus a file-only cooldown after a
 * timeout, so a hung Firestore load cannot stall every cookie route
 * (or the revoke handler's claim release, R2-P2-S07-L1). */
const COOKIE_CLAIMS_HYDRATE_TIMEOUT_MS = 10_000;
const COOKIE_CLAIMS_HYDRATE_COOLDOWN_MS = 60_000;
let cookieClaimsHydrateCooldownUntilMs = 0;

/** Install the cloud mirror (production: initDurableRegistries at
 * boot; tests: an in-memory fake). Pass null for explicit no-cloud. */
export function setCookieStoreOwnersMirror(mirror: CloudMirror<CookieStoreClaims> | null): void {
  cookieClaimsMirror = mirror;
  cookieClaimsHydrated = false;
  cookieClaimsHydratePromise = null;
  cookieClaimsLastHydrateAttemptMs = 0;
  cookieClaimsHydrateCooldownUntilMs = 0;
  cookieClaimsWriteSeq = 0;
  clearCookieClaimsPreHydrateIntents();
}
/** Test-only alias with the ForTests naming used by the other setters. */
export function setCookieStoreOwnersMirrorForTests(mirror: CloudMirror<CookieStoreClaims> | null): void {
  setCookieStoreOwnersMirror(mirror);
}

/** Pass1 A07-M11: sanitise cookie-store claims from file/cloud —
 * bounded owner charset, finite claimedAt clamped to <= now. */
export function sanitizeCookieStoreClaims(raw: unknown): CookieStoreClaims {
  const claims: CookieStoreClaims = { google: null, site: null };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return claims;
  const now = Date.now();
  for (const store of ['google', 'site'] as const) {
    const rec = (raw as Record<string, unknown>)[store];
    if (!rec || typeof rec !== 'object') continue;
    const r = rec as Record<string, unknown>;
    if (typeof r.owner !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(r.owner)) continue;
    const claimedRaw = typeof r.claimedAt === 'number' && Number.isFinite(r.claimedAt) ? r.claimedAt : 0;
    claims[store] = { owner: r.owner, claimedAt: Math.min(Math.max(0, claimedRaw), now) };
  }
  return claims;
}

/** Parse the claims file (no cache): the snapshot plus its mtime, or
 * null when there is no file / it is unreadable. The mtime is the
 * file's write time for the hydrate merge rule. */
function readCookieClaimsFileSnapshot(): { claims: CookieStoreClaims; mtimeMs: number } | null {
  const file = cookieStoreOwnersFilePath();
  try {
    const parsed: unknown = JSON.parse(readFileSyncCapped(file));
    let mtimeMs = 0;
    try {
      mtimeMs = fs.statSync(file).mtimeMs;
    } catch {
      /* keep 0 */
    }
    return { claims: sanitizeCookieStoreClaims(parsed), mtimeMs };
  } catch {
    return null;
  }
}

/** Hydrate the claims from the cloud mirror (merge rule: the cloud
 * record wins when it is at least as new as the file; a strictly
 * newer file is pushed UP to the cloud at once — a stale file never
 * silently overrides a Firestore record). No mirror / no record on
 * either side = file-only behaviour, unchanged. Returns whether the
 * merge settled and whether a cloud record supplied the claims; when
 * NEITHER existed the merge is unsettled, so the caller retries later
 * instead of settling on "unclaimed" during a Firestore outage.
 * Never throws. */
export function hydrateCookieStoreClaimsFromCloud(): Promise<{ settled: boolean; fromCloud: boolean }> {
  // R2-P3-S07-M3: shared in-flight promise + self-marking hydrated
  // (the pairing/session shape). Boot used to call the raw hydrate,
  // which registered neither: the first ensure started a second
  // concurrent hydrate, and its stale snapshot could resurrect a
  // claim released in the window after the first merge cleared the
  // tombstone.
  if (cookieClaimsHydratePromise) return cookieClaimsHydratePromise;
  const attempt = runCookieStoreClaimsHydrate()
    .catch(() => ({ settled: false, fromCloud: false }));
  cookieClaimsHydratePromise = attempt;
  void attempt.then((result) => {
    if (cookieClaimsHydratePromise === attempt) cookieClaimsHydratePromise = null;
    if (result.settled) {
      cookieClaimsHydrated = true;
      clearCookieClaimsPreHydrateIntents();
    }
    if (!result.settled) cookieClaimsLastHydrateAttemptMs = Date.now();
  });
  return attempt;
}

async function runCookieStoreClaimsHydrate(): Promise<{ settled: boolean; fromCloud: boolean }> {
  const mirror = cookieClaimsMirror;
  if (!mirror) {
    loadCookieStoreClaims();
    return { settled: true, fromCloud: false };
  }
  const writeSeqAtStart = cookieClaimsWriteSeq;
  const file = readCookieClaimsFileSnapshot();
  let cloud: { updatedAtMs: number; data: CookieStoreClaims } | null = null;
  let loadFailed = false;
  let loadOutcome: string | null = null;
  try {
    if (mirror.loadWithOutcome) { const r = await mirror.loadWithOutcome(); cloud = r.record; loadOutcome = r.outcome; }
    else { cloud = await mirror.load(); loadOutcome = mirror.lastLoadOutcome?.() ?? null; }
  } catch {
    loadFailed = true; // R2-P3-S07-H2: failed load != unclaimed
  }
  if (loadFailed || loadOutcome === 'unknown') return { settled: false, fromCloud: false }; // A20-H1 unknown != empty
  const hasIntents = cookieClaimsWrittenBeforeHydrate.size > 0
    || cookieClaimsReleasedBeforeHydrate.size > 0;
  if (cookieClaimsWriteSeq !== writeSeqAtStart || hasIntents) {
    // Per store (R2-P3-S07-H2): a release tombstone wins; a recorded
    // cloud claim by a real pairing wins over an in-window claim or
    // seal that assumed the store unclaimed; an owner reclaim of an
    // unknown-sealed store stands over the cloud's unknown seal; a
    // local-only claim stands.
    const live = loadCookieStoreClaims();
    const cloudClaims = cloud ? sanitizeCookieStoreClaims(cloud.data) : null;
    for (const store of ['google', 'site'] as const) {
      if (cookieClaimsReleasedBeforeHydrate.has(store)) {
        live[store] = null;
        continue;
      }
      const cloudClaim = cloudClaims?.[store] ?? null;
      if (!cloudClaim) continue;
      const localClaim = live[store];
      const ownerReclaimOfUnknown = cloudClaim.owner === UNKNOWN_COOKIE_STORE_OWNER
        && localClaim !== null && localClaim.owner !== UNKNOWN_COOKIE_STORE_OWNER
        && cookieClaimsWrittenBeforeHydrate.has(store);
      if (!ownerReclaimOfUnknown) live[store] = cloudClaim;
    }
    writeCookieStoreClaimsFile(live);
    queueCookieClaimsCloudSave(live, Date.now());
    return { settled: true, fromCloud: cloud !== null };
  }
  if (cloud && (!file || cloud.updatedAtMs >= file.mtimeMs)) {
    cookieStoreClaimsCache = sanitizeCookieStoreClaims(cloud.data);
    writeCookieStoreClaimsFile(cookieStoreClaimsCache);
    return { settled: true, fromCloud: true };
  }
  if (file) {
    cookieStoreClaimsCache = file.claims;
    queueCookieClaimsCloudSave(file.claims, file.mtimeMs);
    return { settled: true, fromCloud: false };
  }
  cookieStoreClaimsCache = { google: null, site: null };
  return { settled: true, fromCloud: false };
}

export async function ensureCookieStoreClaimsReady(): Promise<void> {
  if (cookieClaimsHydrated || !cookieClaimsMirror) return;
  if (Date.now() < cookieClaimsHydrateCooldownUntilMs) return;
  if (!cookieClaimsHydratePromise) {
    if (Date.now() - cookieClaimsLastHydrateAttemptMs < COOKIE_CLAIMS_HYDRATE_RETRY_MS) return;
    cookieClaimsLastHydrateAttemptMs = Date.now();
    void hydrateCookieStoreClaimsFromCloud();
  }
  const attempt = cookieClaimsHydratePromise;
  if (!attempt) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = await Promise.race([
    attempt.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), COOKIE_CLAIMS_HYDRATE_TIMEOUT_MS);
      timer.unref?.();
    }),
  ]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
  if (timedOut) cookieClaimsHydrateCooldownUntilMs = Date.now() + COOKIE_CLAIMS_HYDRATE_COOLDOWN_MS;
}

/** Owner keys referenced by cookie-store claims (R2-P3-S07-L2). */
export function listCookieStoreClaimOwners(): string[] {
  const claims = loadCookieStoreClaims();
  return [claims.google?.owner, claims.site?.owner].filter((o): o is string => typeof o === 'string');
}

/** Await the latest cloud write kicked off by a claim/release (the
 * file already holds it synchronously). Races a 10 s timer so a hung
 * Firestore can never stall a cookie route — the file is the fallback
 * and the next hydrate adopts it up. */
export async function flushCookieStoreClaimsToCloud(): Promise<MirrorFlushStatus> {
  // R2-P2-S07-H2: wait (inside the same 10 s bound) for an in-flight
  // hydrate first — the durable copy of a claim/release made in that
  // window is the post-merge re-push queued when it settles.
  const deadline = Date.now() + 10000;
  const bounded = async (p: Promise<unknown>): Promise<void> => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      p.catch(() => undefined),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, remaining); }),
    ]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
  };
  if (cookieClaimsHydratePromise) await bounded(cookieClaimsHydratePromise);
  return cookieClaimsSaver.flush(Math.max(0, deadline - Date.now()));
}

function loadCookieStoreClaims(): CookieStoreClaims {
  if (cookieStoreClaimsCache) return cookieStoreClaimsCache;
  const snapshot = readCookieClaimsFileSnapshot();
  cookieStoreClaimsCache = snapshot ? snapshot.claims : { google: null, site: null };
  return cookieStoreClaimsCache;
}

/** File write only (atomic tmp-file + rename) — used by the hydrate
 * step when the cloud record wins, so syncing down never triggers a
 * cloud write back. S08 M-3: best-effort — a disk failure is logged,
 * never thrown, matching saveBrowseJobs; claim/gate callers must fail
 * safe, not throw out of a claim step. */
function writeCookieStoreClaimsFile(snapshot: CookieStoreClaims): void {
  try {
    const file = cookieStoreOwnersFilePath();
    atomicWriteFileSync(file, JSON.stringify(snapshot, null, 2));
  } catch (err: unknown) {
    console.error('[browser] Failed to persist cookie-store claims (in-memory record kept):', err);
  }
}

function saveCookieStoreClaims(writtenStore?: CookieStoreKind): void {
  cookieClaimsWriteSeq += 1;
  if (!cookieClaimsHydrated && cookieClaimsMirror && writtenStore) {
    cookieClaimsWrittenBeforeHydrate.add(writtenStore);
  }
  const snapshot = cookieStoreClaimsCache || { google: null, site: null };
  writeCookieStoreClaimsFile(snapshot);
  // NOTE: a write does NOT mark the merge done — a later hydrate
  // still runs and merges by timestamp (this file's fresh mtime wins
  // and is pushed up). Marking hydrated here would let a write made
  // before the first ensure() seal off the cloud merge entirely.
  // Write-through to the durable home (fire-and-forget — the file
  // already holds it; routes await flushCookieStoreClaimsToCloud()
  // before responding so the claim is durable before the user sees
  // success). A failed cloud save resolves, never throws.
  queueCookieClaimsCloudSave(snapshot, Date.now());
}

/** R2-P2-S07-H2: append one cloud save to the serial chain (same
 * shape as pairingRegistry) so a slow earlier save can never complete
 * after a newer one and regress the whole-document cloud record. */
const cookieClaimsSaver = new CoalescingMirrorSaver<CookieStoreClaims>();
function queueCookieClaimsCloudSave(snapshot: CookieStoreClaims, updatedAtMs: number): void {
  const mirror = cookieClaimsMirror; if (!mirror) return;
  cookieClaimsSaver.enqueue(mirror, snapshot, updatedAtMs);
}

/** The persisted owner of one store, or null when it is unclaimed.
 * Never throws (a registry failure reads as unclaimed — the seal step
 * and the worker status call are the backstop, not this read). */
export function getCookieStoreOwner(store: CookieStoreKind): string | null {
  try {
    return loadCookieStoreClaims()[store]?.owner ?? null;
  } catch {
    return null;
  }
}

/** True when this owner may touch ONE cookie store: the owning
 * pairing always; an OWNER pairing may also touch a store sealed as
 * 'unknown' (reclaim — see claimCookieStoreOwner); anyone else only
 * when importing into a store nobody has claimed yet — and only when
 * the caller is itself an owner key (R1 M4: first-claim is
 * owner-only, so a non-owner pairing can never claim an empty store
 * first and overwrite the owner's sign-in; the owner adopts the
 * browser, or imports from an owner browser, instead). A non-legacy
 * read/delete of an unclaimed store is refused: it may still hold the
 * owner's pre-fix cookies. A store sealed as 'unknown' admits nobody
 * but an owner pairing. R4: the old blanket `ownerKey === 'legacy'`
 * pass is gone — no HTTP request ever reaches this function with
 * 'legacy' (the cookie routes 403 cookie-less callers first), so it
 * was dead code that promised route behaviour the routes never
 * offered; 'legacy' now matches only a store recorded as owned by
 * 'legacy', like any other owner key. */
function getCookieStoreClaimedAt(store: CookieStoreKind): number | null {
  try {
    return loadCookieStoreClaims()[store]?.claimedAt ?? null;
  } catch {
    return null;
  }
}

export function canAccessCookieStore(store: CookieStoreKind, ownerKey: string, opts?: { forImport?: boolean }): boolean {
  const owner = getCookieStoreOwner(store);
  if (owner === null) return opts?.forImport === true && isOwnerKey(ownerKey);
  if (owner === ownerKey) return true;
  if (owner === UNKNOWN_COOKIE_STORE_OWNER) return isOwnerPairing(ownerKey);
  return false;
}

/** Record the first importer as the store's owner — first-claim is
 * owner-only (R1 M4): a non-owner caller's claim of an unclaimed
 * store is a no-op, so a non-owner first import can never overwrite
 * the owner's sign-in. No-op when the store is already claimed by a
 * real pairing. An OWNER pairing's import reclaims a store sealed as
 * 'unknown' (R4 S03-H1 backstop: the owner's own browser re-importing
 * after a site update, instead of having to delete first; the owner
 * pairing is authenticated by the server token at pair time, so
 * reclaim is no weaker than the owner delete that was already
 * allowed). A non-owner pairing never overwrites a claim. Call only
 * after a successful import (or before it, via
 * tryClaimCookieStoreOwner — see L6). */
export function claimCookieStoreOwner(store: CookieStoreKind, ownerKey: string): void {
  const claims = loadCookieStoreClaims();
  const current = claims[store]?.owner ?? null;
  if (current === null) {
    if (!isOwnerKey(ownerKey)) return;
    claims[store] = { owner: ownerKey, claimedAt: Date.now() };
    cookieClaimsReleasedBeforeHydrate.delete(store);
    saveCookieStoreClaims(store);
    return;
  }
  if (current === UNKNOWN_COOKIE_STORE_OWNER && isOwnerPairing(ownerKey)) {
    claims[store] = { owner: ownerKey, claimedAt: Date.now() };
    cookieClaimsReleasedBeforeHydrate.delete(store);
    saveCookieStoreClaims(store);
    return;
  }
  // Pass1 A07-M3: owner-pool transfer (see tryClaimCookieStoreOwner).
  if (isOwnerPairing(ownerKey) && isOwnerPairing(current)) {
    claims[store] = { owner: ownerKey, claimedAt: Date.now() };
    cookieClaimsReleasedBeforeHydrate.delete(store);
    saveCookieStoreClaims(store);
  }
}

/** Claim the store for the caller BEFORE the worker import runs (R3
 * S03-L6): first claim wins, persisted at once, so two concurrent
 * first imports cannot both pass the gate and then disagree about
 * whose cookies survived. Returns true when the caller now owns the
 * store (it was unclaimed and the caller is an owner key — R1 M4, a
 * non-owner can never first-claim — already theirs, or — for an OWNER
 * pairing — sealed as unknown, which the owner reclaims); false when
 * another pairing owns it — the caller must 403 WITHOUT importing.
 * The caller releases the claim again (see releaseCookieStoreOwner)
 * when the import it claimed for fails. */
export function tryClaimCookieStoreOwner(store: CookieStoreKind, ownerKey: string): boolean {
  const claims = loadCookieStoreClaims();
  const current = claims[store]?.owner ?? null;
  if (current === null) {
    if (!isOwnerKey(ownerKey)) return false;
    claims[store] = { owner: ownerKey, claimedAt: Date.now() };
    cookieClaimsReleasedBeforeHydrate.delete(store);
    saveCookieStoreClaims(store);
    return true;
  }
  if (current === ownerKey) return true;
  if (current === UNKNOWN_COOKIE_STORE_OWNER && isOwnerPairing(ownerKey)) {
    claims[store] = { owner: ownerKey, claimedAt: Date.now() };
    cookieClaimsReleasedBeforeHydrate.delete(store);
    saveCookieStoreClaims(store);
    return true;
  }
  // Pass1 A07-M3: owner-pool consistency — any owner pairing may
  // already read/delete a store claimed by another owner pairing
  // (route gate), so its import transfers the claim instead of 403ing
  // with delete-first as the only undiscoverable path.
  if (isOwnerPairing(ownerKey) && isOwnerPairing(current)) {
    claims[store] = { owner: ownerKey, claimedAt: Date.now() };
    cookieClaimsReleasedBeforeHydrate.delete(store);
    saveCookieStoreClaims(store);
    return true;
  }
  return false;
}

/** Release ONE store's claim when that store is deleted (it is empty
 * again — the next importer owns it). The other store's claim is
 * untouched (R3 S03-M1: deleting site-cookies must not release the
 * Google claim, or vice versa). */
export function releaseCookieStoreOwner(store: CookieStoreKind): void {
  const claims = loadCookieStoreClaims();
  if (claims[store] === null) {
    // R2-P2-S07-H2: even a locally-unclaimed store may hold a cloud
    // claim the pending hydrate has not merged yet — tombstone the
    // release so the merge cannot adopt it back, and count a write
    // (saveCookieStoreClaims bumps the write seq) so the merge branch
    // runs and its post-merge push carries the released state.
    if (!cookieClaimsHydrated && cookieClaimsMirror) {
      cookieClaimsReleasedBeforeHydrate.add(store);
      saveCookieStoreClaims();
    }
    return;
  }
  claims[store] = null;
  if (!cookieClaimsHydrated && cookieClaimsMirror) cookieClaimsReleasedBeforeHydrate.add(store);
  saveCookieStoreClaims();
}

/** R2-P1-S08-L7: roll a cookie-store claim back to the owner it had
 * before a failed import. A failed import that reclaimed an
 * 'unknown'-sealed store used to keep the new claim (only an
 * unclaimed store was released) — the seal was spent without a
 * successful import, and the pairing could then read/delete the
 * previous owner's cookies. Restoring `ownerBefore` re-seals the
 * store when it was 'unknown', releases it when it was unclaimed,
 * and is a no-op when it was already this pairing's. */
export function restoreCookieStoreOwner(store: CookieStoreKind, previousOwner: string | null): void {
  const claims = loadCookieStoreClaims();
  claims[store] = previousOwner === null ? null : { owner: previousOwner, claimedAt: Date.now() };
  if (previousOwner === null) {
    if (!cookieClaimsHydrated && cookieClaimsMirror) cookieClaimsReleasedBeforeHydrate.add(store);
  } else {
    cookieClaimsReleasedBeforeHydrate.delete(store);
  }
  saveCookieStoreClaims(previousOwner === null ? undefined : store);
}

/** R3 S03-H1 migration seal: if this store has no persisted claim,
 * ask the worker whether it already holds cookies; if it does, seal
 * it as owned-by-'unknown' (persisted) so the next importer cannot
 * steal a store that already holds another pairing's cookies. A
 * store with no cookies stays genuinely unclaimed. Best-effort: any
 * worker failure (unconfigured, sleeping, no cookie endpoint yet)
 * leaves the store unclaimed — the route fails later with its usual
 * error, never with a false 403. R4: the cloud record is loaded first
 * (ensureCookieStoreClaimsReady) so a post-redeploy seal can never
 * fire on a store whose claim survived in Firestore; and the seal
 * runs ONLY on POST/DELETE (never on a status GET — R4 S03-M3 — so
 * merely opening the cookie panel cannot seal a store out from under
 * its first importer). Callers pass the store's own status fetcher so
 * this stays testable without a live worker. */
export async function sealCookieStoreIfOccupied(
  store: CookieStoreKind,
  getStatus: () => Promise<{ stored: boolean }>,
): Promise<void> {
  await ensureCookieStoreClaimsReady();
  if (getCookieStoreOwner(store) !== null) return;
  let stored = false;
  try {
    stored = (await getStatus()).stored;
  } catch {
    return;
  }
  if (!stored) return;
  const claims = loadCookieStoreClaims();
  if (claims[store] !== null) return;
  claims[store] = { owner: UNKNOWN_COOKIE_STORE_OWNER, claimedAt: Date.now() };
  cookieClaimsReleasedBeforeHydrate.delete(store);
  saveCookieStoreClaims(store);
}

/** Test hooks (S03-M2/R3): read / reset the persisted cookie-store
 * owners. Reset clears the in-memory cache AND removes the persisted
 * file, so tests start from a genuinely unclaimed store. To simulate
 * a server restart instead (claim must survive), use
 * dropCookieStoreOwnersCacheForTests: it clears the cache only, and
 * the next read reloads the claim from disk — and resets the cloud
 * hydrate flag, so the next ensure() re-runs the cloud-first merge
 * exactly as a fresh process would. Both resets also drop any pending
 * cloud save. */
export function getCookieStoreOwnerForTests(store: CookieStoreKind): string | null {
  return getCookieStoreOwner(store);
}
export function resetCookieStoreOwnersForTests(): void {
  cookieStoreClaimsCache = null;
  cookieClaimsHydrated = false;
  cookieClaimsHydratePromise = null;
  cookieClaimsLastHydrateAttemptMs = 0;
  cookieClaimsHydrateCooldownUntilMs = 0;
  cookieClaimsWriteSeq = 0;
  clearCookieClaimsPreHydrateIntents();
  try {
    fs.unlinkSync(cookieStoreOwnersFilePath());
  } catch {
    /* no file yet — nothing to remove */
  }
}
export function dropCookieStoreOwnersCacheForTests(): void {
  cookieStoreClaimsCache = null;
  cookieClaimsHydrated = false;
  cookieClaimsHydratePromise = null;
  cookieClaimsLastHydrateAttemptMs = 0;
  cookieClaimsHydrateCooldownUntilMs = 0;
  clearCookieClaimsPreHydrateIntents();
}

/** All-sites import uses the same status shape (counts/domains only,
 * never values). */
export type SiteCookiesStatus = GoogleCookiesStatus;

function normalizeStoredCookiesStatus(body: unknown): GoogleCookiesStatus {
  // Pass1 A07-L3: clamp count to a non-negative integer (negative/NaN
  // bypassed the zero-import rollback), cap domains, and read stored
  // strictly (the string "false" used to read true).
  const domains: string[] = isRecord(body) && Array.isArray(body.domains)
    ? body.domains
      .filter((domain: unknown): domain is string => typeof domain === 'string')
      .map((domain) => domain.slice(0, 253))
      .slice(0, 200)
    : [];
  const stored: unknown = isRecord(body) ? body.stored : undefined;
  // Some worker builds report the count IN `stored` (number) with no
  // count field — read it as the count, clamped like any other.
  const rawCount = isRecord(body) && typeof body.count === 'number' && Number.isFinite(body.count)
    ? Math.max(0, Math.floor(body.count))
    : typeof stored === 'number' && Number.isFinite(stored)
      ? Math.max(0, Math.floor(stored))
      : domains.length;
  return {
    stored: stored === true || ((stored === undefined || typeof stored === 'number') && rawCount > 0),
    domains,
    count: rawCount,
  };
}

function normalizeGoogleCookiesStatus(body: unknown): GoogleCookiesStatus {
  return normalizeStoredCookiesStatus(body);
}

/** R2 M-4 — mirror a cookie-store write to the secondary worker.
 * The worker applies the stored cookies to every new live session
 * before navigation — on the worker that holds the store. Imports
 * used to write the primary only, so a session created on the
 * secondary (primary down at create time) started unsigned even
 * though the user has a stored sign-in. Best-effort: the primary
 * write already succeeded, and the secondary may legitimately be
 * down (that is what the failover is for) — a failed mirror only
 * logs a warning and the import still reports the primary status.
 * The residual gap (secondary down at import time, or an import
 * that predates this mirror) is surfaced, not hidden: a session
 * created on the secondary carries `createdOnSecondary` (see
 * LiveSessionInfo) and the panel says the saved sign-in may not
 * apply to that tab. Status reads stay primary-only (the store of
 * record — a secondary read would disagree whenever the mirror
 * lagged or the secondary was down at import time).
 *
 * WORKER-SIDE HALF STILL NEEDED (live worker to confirm): the
 * proper fix is a worker-side shared store / sync endpoint — the
 * site-side mirror only covers imports made while the secondary is
 * up, and cannot prove the secondary actually applies the mirrored
 * cookies to new sessions. If the worker ever exposes a shared
 * store, this mirror (and the createdOnSecondary notice) can go.
 *
 * R3 L-4 — a failed mirror is RECORDED, not just warned about: the
 * clear that deletes a sign-in used to answer success while the
 * deleted sign-in stayed alive on the secondary, and a later
 * failover session would come back signed in after the user deleted
 * it. A failed mirror now leaves a pending-mirror record (one per
 * store + method), the clear/import result carries
 * `secondaryMirrorFailed` so the route can say so honestly, and the
 * pending mirror is retried on the next successful secondary contact
 * (any later mirror write that lands) and on the next session
 * created on the secondary (startLiveSession). The record is
 * in-memory only: a site restart drops it, and the next import/clear
 * re-records the divergence — the response at clear time already
 * told the user, so the loss is bounded to the restart window.
 *
 * R4 M-1 — correction to the R3 claim above: a later write only
 * superseded an older pending entry when the later write FAILED (it
 * overwrote the map entry). When the later write SUCCEEDED, the
 * older pending entry was never removed before the flush replayed
 * it — so a pending DELETE replayed after a fresh POST deleted the
 * just-imported sign-in on the secondary, and a pending POST v1
 * replayed after a fresh POST v2 overwrote the fresh cookies with
 * stale ones. A landed write is newer than anything pending for
 * that store, so writeCookieStoreOnSecondary now drops ALL pending
 * entries for the store before flushing the rest.
 *
 * R5 M-1 — correction to the R4 claim above ("a landed write is
 * newer than anything pending for that store"): it is true only
 * for entries recorded BEFORE the landed write STARTED. A pending
 * entry recorded while the write's mirror fetch was still in flight
 * is NEWER than the write — a user action that happened after the
 * write started — and dropping it silently loses that action with
 * no pending record and no status flag left to surface it. And a
 * flush snapshot taken before a fresh write landed still replays
 * the stale entry after it. Every write and pending entry is
 * therefore stamped with a sequence (see cookieStoreMirrorSeq):
 * the drop only removes entries older than the landed write, the
 * flush re-validates each snapshot entry against the map before
 * replaying it, and a replay found superseded while it was in
 * flight is repaired by re-sending the freshest landed write for
 * the store. */

/** One cookie-store write the secondary never received.
 * R5 M-1: `seq` orders every mirror write and every pending entry
 * on one monotonically increasing sequence, so a landed write can
 * tell a pending entry recorded BEFORE it started (older seq —
 * superseded) from one recorded WHILE its fetch was in flight
 * (newer seq — a fresher user action that must survive). */
interface PendingCookieStoreMirror {
  store: 'google' | 'site';
  storePath: string;
  method: 'POST' | 'DELETE';
  cookiesText?: string;
  seq: number;
  /** Pass1 A07-M4: payload retention bound — the full cookies.txt
   * must not live in heap for the process lifetime. Landed writes
   * expire after the repair window; pending POST payloads after a
   * day (Pass2 B07-M7: DELETEs never expire; an expired POST keeps
   * a payload-free `expired` marker so status keeps flagging the
   * divergence until a fresh write supersedes it). */
  expiresAtMs?: number;
  expired?: boolean;
}

const LANDED_MIRROR_RETENTION_MS = 10 * 60 * 1000;
const PENDING_MIRROR_RETENTION_MS = 24 * 60 * 60 * 1000;

function pruneExpiredCookieStoreMirrors(now = Date.now()): void {
  for (const [key, mirror] of [...pendingCookieStoreMirrors.entries()]) {
    // Pass2 B07-M7: DELETE mirrors carry no payload and never
    // expire — expiring one silently left a deleted sign-in alive
    // on the secondary with status reporting clean. POST payloads
    // still expire (heap bound), but the divergence stays flagged:
    // an expired POST is converted to a payload-free marker below.
    if (mirror.method === 'DELETE') continue;
    if (mirror.expiresAtMs !== undefined && mirror.expiresAtMs <= now) {
      pendingCookieStoreMirrors.set(key, { ...mirror, cookiesText: undefined, expired: true, expiresAtMs: undefined });
      // Persisted form is already payload-free/expired for POSTs, so
      // no rewrite is needed here.
    }
  }
  for (const [store, mirror] of [...lastLandedCookieStoreMirror.entries()]) {
    if (mirror.expiresAtMs !== undefined && mirror.expiresAtMs <= now) {
      lastLandedCookieStoreMirror.delete(store);
    }
  }
}

const pendingCookieStoreMirrors = new Map<string, PendingCookieStoreMirror>();
let retryingPendingCookieStoreMirrors = false;

// Pass3 C07-M7: pending mirrors survive a restart. Only payload-free
// state is persisted (store + method + expired flag) — cookie values
// NEVER touch disk. A restored DELETE replays as-is; a restored POST
// becomes an expired divergence marker (re-import required), exactly
// like a payload that aged out in memory.
let pendingMirrorsLoaded = false;
let pendingMirrorRetryTimer: ReturnType<typeof setInterval> | null = null;
function pendingMirrorsFilePath(): string {
  return path.join(path.resolve(process.cwd(), 'data'), 'cookie-store-mirrors.json');
}
function savePendingCookieStoreMirrors(): void {
  try {
    const entries = [...pendingCookieStoreMirrors.values()].map((m) => ({
      store: m.store,
      method: m.method,
      ...(m.method === 'POST' ? { expired: true } : {}),
    }));
    atomicWriteFileSync(pendingMirrorsFilePath(), JSON.stringify(entries));
  } catch { /* best effort — in-memory record kept */ }
  updatePendingMirrorRetryTimer();
}
function ensurePendingCookieStoreMirrorsLoaded(): void {
  if (pendingMirrorsLoaded) return;
  pendingMirrorsLoaded = true;
  try {
    const parsed: unknown = JSON.parse(readFileSyncCapped(pendingMirrorsFilePath()));
    if (!Array.isArray(parsed)) return;
    for (const entry of parsed.slice(0, 8)) {
      if (!isRecord(entry)) continue;
      const store = entry.store === 'google' || entry.store === 'site' ? entry.store : null;
      const method = entry.method === 'POST' || entry.method === 'DELETE' ? entry.method : null;
      if (!store || !method) continue;
      const key = pendingCookieStoreMirrorKey(store, method);
      if (pendingCookieStoreMirrors.has(key)) continue;
      pendingCookieStoreMirrors.set(key, {
        store,
        storePath: store === 'site' ? '/api/live/site-cookies' : '/api/live/google-cookies',
        method,
        seq: nextCookieStoreMirrorSeq(),
        ...(method === 'POST' ? { expired: true } : {}),
      });
    }
  } catch { /* no file yet */ }
  updatePendingMirrorRetryTimer();
}
function updatePendingMirrorRetryTimer(): void {
  const wanted = pendingCookieStoreMirrors.size > 0;
  if (wanted && !pendingMirrorRetryTimer) {
    pendingMirrorRetryTimer = setInterval(() => { void retryPendingCookieStoreMirrors(); }, 5 * 60 * 1000);
    pendingMirrorRetryTimer.unref?.();
  } else if (!wanted && pendingMirrorRetryTimer) {
    clearInterval(pendingMirrorRetryTimer);
    pendingMirrorRetryTimer = null;
  }
}
/** R5 M-1: one sequence for every cookie-store mirror write and
 * pending entry. A write stamps its seq when its mirror fetch
 * STARTS, so any entry recorded while that fetch is in flight gets
 * a HIGHER seq and is never mistaken for something the write
 * superseded. (Single-threaded JS: increments between awaits are
 * atomic, so the order is the order the writes started.) */
let cookieStoreMirrorSeq = 0;
function nextCookieStoreMirrorSeq(): number {
  cookieStoreMirrorSeq += 1;
  return cookieStoreMirrorSeq;
}

/** R5 M-1: the freshest write known to have LANDED on the secondary,
 * per store — the repair target when a flush replay is found to
 * have been superseded while it was in flight (see
 * retryPendingCookieStoreMirrors). Stamped with the write's seq, so
 * the repair only ever re-sends a write NEWER than the stale replay.
 * Values live in memory only, like the pending entries — never
 * logged, never returned to any client. */
const lastLandedCookieStoreMirror = new Map<'google' | 'site', PendingCookieStoreMirror>();

/** Record a failed mirror as pending — but never let an older write
 * clobber a newer pending entry for the same store + method:
 * concurrent writes can fail out of order, and the newer payload is
 * the one the secondary must eventually receive. */
function recordPendingCookieStoreMirror(mirror: PendingCookieStoreMirror): void {
  ensurePendingCookieStoreMirrorsLoaded();
  pruneExpiredCookieStoreMirrors();
  if (mirror.method !== 'DELETE' && mirror.expiresAtMs === undefined && !mirror.expired) {
    mirror.expiresAtMs = Date.now() + PENDING_MIRROR_RETENTION_MS;
  }
  const key = pendingCookieStoreMirrorKey(mirror.store, mirror.method);
  const existing = pendingCookieStoreMirrors.get(key);
  if (!existing || existing.seq < mirror.seq) {
    pendingCookieStoreMirrors.set(key, mirror);
    savePendingCookieStoreMirrors();
  }
}

function pendingCookieStoreMirrorKey(store: 'google' | 'site', method: 'POST' | 'DELETE'): string {
  return `${store}:${method}`;
}

/** Pending mirrors, for tests (store + method only — never values). */
export function getPendingCookieStoreMirrorsForTests(): Array<{ store: string; method: string }> {
  return [...pendingCookieStoreMirrors.values()].map((m) => ({ store: m.store, method: m.method }));
}

/** R4 L-1: whether a mirror is pending for a store — the GET status
 * routes (and the panel's refreshStatus) surface this so the
 * divergence warning survives a reload instead of dying with the
 * write-time response. */
export function hasPendingCookieStoreMirror(store: 'google' | 'site'): boolean {
  ensurePendingCookieStoreMirrorsLoaded();
  pruneExpiredCookieStoreMirrors();
  return [...pendingCookieStoreMirrors.values()].some((m) => m.store === store);
}

/** R5 M-1: drop pending mirrors for a store that are OLDER than the
 * landed write (seq < writeSeq) — only those can the write have
 * superseded. A pending entry recorded while the write's mirror
 * fetch was in flight has a HIGHER seq (a fresher user action: a
 * clear that happened after an import started, or an import after a
 * clear started) and MUST survive, or the secondary silently keeps
 * the state the user just undid with no pending record and no
 * status flag left to surface it. Called on a successful mirror
 * write, BEFORE the flush replays the remaining (other-store)
 * entries. */
function dropPendingCookieStoreMirrorsForStore(store: 'google' | 'site', writeSeq: number): void {
  let dropped = false;
  for (const [key, mirror] of [...pendingCookieStoreMirrors.entries()]) {
    if (mirror.store === store && mirror.seq < writeSeq) { pendingCookieStoreMirrors.delete(key); dropped = true; }
  }
  if (dropped) savePendingCookieStoreMirrors();
}

/** Clear all pending mirrors (tests). */
export function resetPendingCookieStoreMirrorsForTests(): void {
  pendingCookieStoreMirrors.clear();
  lastLandedCookieStoreMirror.clear();
  cookieStoreMirrorSeq = 0;
  pendingMirrorsLoaded = true;
  savePendingCookieStoreMirrors();
}

/** Retry every pending cookie-store mirror against the secondary.
 * Entries that land are dropped; entries that still fail stay
 * pending for the next retry. Returns the counts so callers (and
 * tests) can tell a flushed mirror from a still-diverged store. */
export async function retryPendingCookieStoreMirrors(): Promise<{ retried: number; succeeded: number; failed: number }> {
  ensurePendingCookieStoreMirrorsLoaded();
  pruneExpiredCookieStoreMirrors();
  const cfg = getWorkerConfig();
  if (!cfg || !cfg.secondaryUrl || pendingCookieStoreMirrors.size === 0) {
    return { retried: 0, succeeded: 0, failed: 0 };
  }
  // One flush at a time — a second concurrent flush would re-send the
  // same mirror while the first is still in flight.
  if (retryingPendingCookieStoreMirrors) return { retried: 0, succeeded: 0, failed: 0 };
  retryingPendingCookieStoreMirrors = true;
  let succeeded = 0;
  let failed = 0;
  let retried = 0;
  try {
    // S08 M-1: replay in seq order, not Map insertion order — a
    // same-key replacement keeps its original insertion position, so
    // a stale DELETE could replay after a newer POST (or a stale POST
    // resurrect a deleted sign-in) with no pending record left.
    // At most 2 entries per store, so the sort is trivial.
    const entries = [...pendingCookieStoreMirrors.entries()]
      .sort((a, b) => a[1].seq - b[1].seq);
    for (const [key, mirror] of entries) {
      // R5 M-1: the snapshot was taken at flush start — re-validate
      // each entry before replaying it. A fresher write may have
      // landed (dropping this entry) or failed (replacing it with a
      // newer seq) since the snapshot; replaying the snapshot entry
      // then would move the secondary BACKWARDS past that write.
      const current = pendingCookieStoreMirrors.get(key);
      if (!current || current.seq !== mirror.seq) continue;
      // Pass2 B07-M7: an expired POST marker has no payload to
      // replay — sending empty cookiesText could clear the store.
      // It stays pending so status keeps surfacing the divergence;
      // only a fresh import/clear supersedes it.
      if (mirror.expired) { failed += 1; continue; }
      retried += 1;
      try {
        await workerFetch(cfg, cfg.secondaryUrl, mirror.storePath, {
          method: mirror.method,
          ...(mirror.method === 'POST' ? { body: JSON.stringify({ cookiesText: mirror.cookiesText || '' }) } : {}),
        }, 10000);
        // R5 M-1: only drop the entry if it is STILL this exact one —
        // a newer write may have replaced it (same key, newer seq)
        // while the replay was in flight, and an unconditional
        // delete would silently drop that fresher pending record.
        const stillCurrent = pendingCookieStoreMirrors.get(key);
        if (stillCurrent && stillCurrent.seq === mirror.seq) {
          pendingCookieStoreMirrors.delete(key);
          savePendingCookieStoreMirrors();
          succeeded += 1;
        } else {
          // The entry was superseded while the replay was in flight.
          // If a FRESHER write landed on the secondary in the
          // meantime, this replay may have applied AFTER it (a slow
          // replay overtaken by the fast fresh write) — re-send the
          // freshest landed write so the secondary ends on it, not
          // on the stale replay. If nothing fresher landed (the
          // entry was only replaced by a newer PENDING write), the
          // replay stands and the pending entry is retried later.
          // Re-sending the freshest write is a no-op state-wise when
          // it already applied last, so this is safe either way.
          // The loop follows newer landings (bounded): if an even
          // newer write lands while the re-send is in flight, that
          // one is re-sent too instead of leaving the repair stale.
          succeeded += 1;
          let sentSeq = mirror.seq;
          for (let attempt = 0; attempt < 3; attempt += 1) {
            const freshest = lastLandedCookieStoreMirror.get(mirror.store);
            if (!freshest || freshest.seq <= sentSeq) break;
            sentSeq = freshest.seq;
            try {
              await workerFetch(cfg, cfg.secondaryUrl, freshest.storePath, {
                method: freshest.method,
                ...(freshest.method === 'POST' ? { body: JSON.stringify({ cookiesText: freshest.cookiesText || '' }) } : {}),
              }, 10000);
            } catch (repairErr: unknown) {
              console.warn(`[browser] stale-mirror repair re-send failed (${freshest.method} ${freshest.storePath}): ${repairErr instanceof Error ? repairErr.message : String(repairErr)}`);
              // The secondary may now hold the stale replay — record
              // the freshest landed write as pending (never clobbering
              // a newer entry) so it is retried and flagged instead
              // of silently diverging.
              recordPendingCookieStoreMirror({ ...freshest, seq: nextCookieStoreMirrorSeq() });
              break;
            }
          }
        }
      } catch (err: unknown) {
        failed += 1;
        console.warn(`[browser] pending cookie-store mirror retry failed (${mirror.method} ${mirror.storePath}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } finally {
    retryingPendingCookieStoreMirrors = false;
  }
  return { retried, succeeded, failed };
}

async function writeCookieStoreOnSecondary(storePath: string, method: 'POST' | 'DELETE', cookiesText?: string): Promise<boolean> {
  const cfg = getWorkerConfig();
  if (!cfg || !cfg.secondaryUrl) return true;
  const store: 'google' | 'site' = storePath.includes('/site-cookies') ? 'site' : 'google';
  // R5 M-1: stamp the write's seq when its mirror fetch STARTS — any
  // pending entry recorded while this fetch is in flight gets a
  // higher seq, so the success path below can tell it apart from
  // entries this write genuinely supersedes.
  const writeSeq = nextCookieStoreMirrorSeq();
  try {
    await workerFetch(cfg, cfg.secondaryUrl, storePath, {
      method,
      ...(method === 'POST' ? { body: JSON.stringify({ cookiesText: cookiesText || '' }) } : {}),
    }, 10000);
    // R5 M-1: this write just landed — remember it as the freshest
    // landed write for the store (the flush's repair target; only a
    // strictly newer write may replace it, since concurrent writes
    // can land out of order), then drop only the pending entries
    // OLDER than this write (seq < writeSeq). Entries recorded while
    // this fetch was in flight are NEWER — a user action that
    // happened after this write started — and must survive for the
    // flush to replay. The flush then only replays pending mirrors
    // the write did not supersede.
    const prevLanded = lastLandedCookieStoreMirror.get(store);
    if (!prevLanded || prevLanded.seq < writeSeq) {
      lastLandedCookieStoreMirror.set(store, { store, storePath, method, ...(method === 'POST' ? { cookiesText: cookiesText || '' } : {}), seq: writeSeq, expiresAtMs: Date.now() + LANDED_MIRROR_RETENTION_MS });
    }
    dropPendingCookieStoreMirrorsForStore(store, writeSeq);
    // R3 L-4: the secondary is reachable again — flush any mirror an
    // earlier outage left pending, so the stores converge instead of
    // diverging silently until the next import/clear.
    void retryPendingCookieStoreMirrors();
    return true;
  } catch (err: unknown) {
    console.warn(`[browser] cookie-store mirror to the secondary worker failed (${method} ${storePath}): ${err instanceof Error ? err.message : String(err)}`);
    // R3 L-4: record the failed mirror (do not just warn) — a failed
    // DELETE leaves the deleted sign-in alive on the secondary, and a
    // failed POST leaves the secondary without the new sign-in. The
    // retry above runs it on the next successful secondary contact.
    // R5 M-1: stamp it with this write's seq, and never let it
    // clobber a NEWER pending entry for the same store + method
    // (concurrent writes can fail out of order).
    recordPendingCookieStoreMirror({ store, storePath, method, ...(method === 'POST' ? { cookiesText: cookiesText || '' } : {}), seq: writeSeq });
    return false;
  }
}

/** GET /api/live/google-cookies — status only (counts/domains, never values).
 * R4 L-1: a pending mirror for this store is reported here too
 * (`secondaryMirrorFailed`), so the divergence warning survives a
 * panel reload — the write-time response is not the only surface. */
export async function getGoogleCookiesStatus(): Promise<GoogleCookiesStatus> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  const body = await workerFetch(cfg, cfg.primaryUrl, '/api/live/google-cookies', {}, 15000);
  const status = normalizeGoogleCookiesStatus(body);
  return hasPendingCookieStoreMirror('google') ? { ...status, secondaryMirrorFailed: true } : status;
}

/** POST /api/live/google-cookies {cookiesText} — import a Netscape cookies.txt.
 * Only Google sign-in domains are kept; everything else is dropped by the worker.
 * R2 M-4: the import is mirrored to the secondary (best-effort) so a
 * failover-created session gets the stored sign-in too. R3 L-4: a
 * failed mirror is recorded for retry and reported on the status
 * (`secondaryMirrorFailed`) instead of only being warned about. */
/** Pass1 A07-L10: site-side cookies.txt pre-validation — parsing and
 * the Google-domain filter used to be worker promises this repo
 * could not verify. Count well-formed Netscape lines (7 tab fields,
 * token name, bounded value); for the Google store require at least
 * one Google-domain line and strip non-Google lines before sending,
 * so a worker regression cannot store all-sites cookies in the
 * Google bucket. Returns the text to send, or throws a caller error. */
export function validateCookieImportText(cookiesText: string, store: 'google' | 'site'): string {
  const lines = cookiesText.split(/\r?\n/);
  if (lines.length > 5000) throw new Error('That cookies.txt has too many lines — export again and retry.');
  const kept: string[] = [];
  let cookieLines = 0;
  let keptCookieLines = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#') && !trimmed.startsWith('#HttpOnly_')) { kept.push(line); continue; }
    const httpOnlyPrefix = line.startsWith('#HttpOnly_') ? '#HttpOnly_' : '';
    const fields = line.replace(/^#HttpOnly_/, '').split('\t');
    if (fields.length < 7) continue;
    const [domain, includeSub, pathField, , expires, name, ...valueParts] = fields as [string, string, string, string, string, string, ...string[]];
    const value = valueParts.join('\t');
    if (!COOKIE_DOMAIN_RE.test(domain.trim())) continue;
    if (!pathField.startsWith('/') || pathField.length > 1024) continue;
    if (!/^\d+$/.test(expires.trim())) continue;
    if (!COOKIE_NAME_RE.test(name.trim())) continue;
    if (!value || value.length > MAX_LIVE_COOKIE_VALUE_CHARS || /[;\u0000-\u001f\u007f]/.test(value)) continue;
    cookieLines += 1;
    if (cookieLines > 1000) throw new Error('That cookies.txt has too many cookies — export only the needed site and retry.');
    if (store === 'google') {
      const host = domain.trim().toLowerCase().replace(/^\./, '');
      const googleHost = host === 'google.com' || host.endsWith('.google.com')
        || host === 'youtube.com' || host.endsWith('.youtube.com')
        || host === 'googleusercontent.com' || host.endsWith('.googleusercontent.com')
        || /(?:^|\.)google\.[a-z]{2,}(?:\.[a-z]{2})?$/.test(host);
      if (!googleHost) continue;
    }
    keptCookieLines += 1;
    // Pass3 C07-L4: sign-in stores must never carry secure=FALSE
    // cookies (they would leak over plain http) — force TRUE, and
    // normalise the include-subdomains flag to a real boolean.
    const includeSubNorm = /^(?:true|1)$/i.test((includeSub || '').trim()) ? 'TRUE' : 'FALSE';
    kept.push(`${httpOnlyPrefix}${domain.trim()}\t${includeSubNorm}\t${pathField}\tTRUE\t${expires.trim()}\t${name.trim()}\t${value}`);
  }
  if (cookieLines === 0) {
    throw new Error('No valid cookies found in that file — export a Netscape cookies.txt and try again.');
  }
  if (store === 'google' && keptCookieLines === 0) {
    throw new Error('No Google sign-in cookies found in that file — export cookies.txt while signed in to Google and try again.');
  }
  return kept.join('\n');
}

export async function importGoogleCookies(cookiesText: string): Promise<GoogleCookiesStatus> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  if (!cookiesText || !cookiesText.trim()) throw new Error('Paste or choose a cookies.txt file first.');
  cookiesText = validateCookieImportText(cookiesText, 'google');
  const body = await workerFetch(cfg, cfg.primaryUrl, '/api/live/google-cookies', {
    method: 'POST',
    body: JSON.stringify({ cookiesText }),
  }, 30000);
  const mirrored = await writeCookieStoreOnSecondary('/api/live/google-cookies', 'POST', cookiesText);
  const status = normalizeGoogleCookiesStatus(body);
  return mirrored ? status : { ...status, secondaryMirrorFailed: true };
}

/** DELETE /api/live/google-cookies — clear the stored Google cookies.
 * R2 M-4: clears the secondary too (best-effort) — otherwise a
 * cleared sign-in would linger there and a failover session would
 * come back signed in after the user deleted it. R3 L-4: a failed
 * secondary clear is recorded for retry and reported
 * (`secondaryMirrorFailed`) — the clear no longer answers as a
 * clean success while the deleted sign-in stays alive on the
 * secondary. */
export async function clearGoogleCookies(): Promise<{ cleared: boolean; secondaryMirrorFailed: boolean }> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  await workerFetch(cfg, cfg.primaryUrl, '/api/live/google-cookies', { method: 'DELETE' }, 15000);
  const mirrored = await writeCookieStoreOnSecondary('/api/live/google-cookies', 'DELETE');
  return { cleared: true, secondaryMirrorFailed: !mirrored };
}

// ---------------------------------------------------------------------------
// All-sites sign-in cookies (Phase 4) — same flow as the Google import,
// without the Google-only filter: the user signs in to ANY site in his
// own Chrome, exports cookies.txt, and imports it here; the worker
// stores it server-side and applies it to every new live session
// before navigation, alongside the Google cookies. Status is
// counts/domains only — values never leave the worker.
// ---------------------------------------------------------------------------

/** GET /api/live/site-cookies — status only (counts/domains, never values).
 * R4 L-1: like the Google status, a pending mirror for this store
 * is reported here so the warning survives a reload. */
export async function getSiteCookiesStatus(): Promise<SiteCookiesStatus> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  const body = await workerFetch(cfg, cfg.primaryUrl, '/api/live/site-cookies', {}, 15000);
  const status = normalizeStoredCookiesStatus(body);
  return hasPendingCookieStoreMirror('site') ? { ...status, secondaryMirrorFailed: true } : status;
}

/** POST /api/live/site-cookies {cookiesText} — import a Netscape cookies.txt.
 * Every valid domain is kept (unlike the Google import).
 * R2 M-4: mirrored to the secondary (best-effort), like the Google import.
 * R3 L-4: a failed mirror is recorded for retry and reported
 * (`secondaryMirrorFailed`), like the Google import. */
export async function importSiteCookies(cookiesText: string): Promise<SiteCookiesStatus> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  if (!cookiesText || !cookiesText.trim()) throw new Error('Paste or choose a cookies.txt file first.');
  cookiesText = validateCookieImportText(cookiesText, 'site');
  const body = await workerFetch(cfg, cfg.primaryUrl, '/api/live/site-cookies', {
    method: 'POST',
    body: JSON.stringify({ cookiesText }),
  }, 30000);
  const mirrored = await writeCookieStoreOnSecondary('/api/live/site-cookies', 'POST', cookiesText);
  const status = normalizeStoredCookiesStatus(body);
  return mirrored ? status : { ...status, secondaryMirrorFailed: true };
}

/** DELETE /api/live/site-cookies — clear the stored all-sites cookies.
 * R2 M-4: clears the secondary too (best-effort), like the Google clear.
 * R3 L-4: a failed secondary clear is recorded for retry and reported
 * (`secondaryMirrorFailed`), like the Google clear. */
export async function clearSiteCookies(): Promise<{ cleared: boolean; secondaryMirrorFailed: boolean }> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  await workerFetch(cfg, cfg.primaryUrl, '/api/live/site-cookies', { method: 'DELETE' }, 15000);
  const mirrored = await writeCookieStoreOnSecondary('/api/live/site-cookies', 'DELETE');
  return { cleared: true, secondaryMirrorFailed: !mirrored };
}

// ---------------------------------------------------------------------------
// Phase 6 — polish: reader view, print/PDF, ad-block toggle, mobile
// viewport. Reader runs through the worker's existing `evaluate` action
// (no new worker verb — same pause-gating as find/copy-text: rejected
// 409 while the user has taken over, and the panel says so plainly).
// Viewport / PDF / ad-block are NEW worker action verbs (Phase 6
// worker change): the site posts them through liveAction like every
// other verb, so they share the same pause-gating.
// ---------------------------------------------------------------------------

/** Desktop viewport (the worker default) and the one-tap mobile width. */
export const DESKTOP_VIEWPORT = { width: 1366, height: 768 };
export const MOBILE_VIEWPORT = { width: 360, height: 800 };

/** Desktop/mobile mode presets: viewport + user agent + touch.
 * The UA strings are chosen here, server-side — never accepted
 * from a caller (see validateLiveAction). */
export type LiveDeviceMode = 'desktop' | 'mobile';
export const DESKTOP_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
export const MOBILE_USER_AGENT = 'Mozilla/5.0 (Linux; Android 14; SM-A075F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

export interface LiveDeviceModePreset {
  mode: LiveDeviceMode;
  width: number;
  height: number;
  userAgent: string;
  isMobile: boolean;
  hasTouch: boolean;
  deviceScaleFactor: number;
}

export function deviceModePreset(mode: LiveDeviceMode): LiveDeviceModePreset {
  return mode === 'mobile'
    ? { mode, ...MOBILE_VIEWPORT, userAgent: MOBILE_USER_AGENT, isMobile: true, hasTouch: true, deviceScaleFactor: 2 }
    : { mode, ...DESKTOP_VIEWPORT, userAgent: DESKTOP_USER_AGENT, isMobile: false, hasTouch: false, deviceScaleFactor: 1 };
}

/** Switch a live session between desktop mode and mobile mode:
 * viewport + user agent + touch in one 'viewport' action (extra
 * fields an older worker simply ignores). The worker that applies
 * the UA echoes deviceMode/userAgentApplied and reloads the page;
 * uaApplied is false when the worker applied the size only, so
 * the panel/agent never claim a UA switch that did not happen. */
export async function liveSetDeviceMode(
  sessionId: string,
  mode: LiveDeviceMode,
): Promise<{ mode: LiveDeviceMode; width: number; height: number; uaApplied: boolean }> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  if (!sessionId) throw new Error('liveSetDeviceMode needs a session id.');
  if (mode !== 'desktop' && mode !== 'mobile') throw new Error('Device mode must be "desktop" or "mobile".');
  const preset = deviceModePreset(mode);
  const result = await liveAction(sessionId, 'viewport', { width: preset.width, height: preset.height, mode });
  if (!isRecord(result) || typeof result.width !== 'number' || typeof result.height !== 'number') {
    throw new Error('Browser worker did not return the applied viewport size.');
  }
  const uaApplied = result.userAgentApplied === true || result.deviceMode === mode;
  return { mode, width: result.width, height: result.height, uaApplied };
}

/** Viewport bounds the worker accepts (ints, 200–2000 each side). */
export const MIN_LIVE_VIEWPORT = 200;
export const MAX_LIVE_VIEWPORT = 2000;

/** Cap for reader text returned by liveReaderText (chars). */
export const MAX_LIVE_READER_CHARS = 8000;

/** Build the article-extraction expression for `evaluate`: picks
 * <article> / <main> / [role=main] when present, else the <div> /
 * <section> with the most paragraph text; strips nav / header /
 * footer / aside / forms / scripts and returns { title, text }.
 * Pure function — exported for tests. The expression stays well under
 * the worker's 4000-char evaluate cap. */
export function buildReaderExpression(): string {
  return `(() => {
  const title = document.title || '';
  const skip = new Set(['SCRIPT','STYLE','NOSCRIPT','NAV','HEADER','FOOTER','ASIDE','FORM','BUTTON','IFRAME','SVG','SELECT','TEXTAREA']);
  const deadline = Date.now() + 1500;
  let root = document.querySelector('article') || document.querySelector('main') || document.querySelector('[role="main"]');
  if (!root) {
    // Pass3 C07-M5: single pass over paragraphs, scoring ancestors —
    // no per-div querySelectorAll/textContent (that was O(n^2)).
    const scores = new Map();
    let scanned = 0;
    for (const p of document.querySelectorAll('p')) {
      if (++scanned > 5000 || (scanned % 512 === 0 && Date.now() > deadline)) break;
      const len = Math.min((p.textContent || '').length, 2000);
      if (len < 20) continue;
      let a = p.parentElement, depth = 0;
      while (a && depth < 6) {
        if (a.tagName === 'DIV' || a.tagName === 'SECTION') {
          const cur = scores.get(a) || { ps: 0, len: 0 };
          cur.ps += 1; cur.len += len;
          scores.set(a, cur);
        }
        a = a.parentElement; depth += 1;
      }
    }
    let best = null, bestScore = 0;
    for (const [el, sc] of scores) {
      if (sc.ps < 2) continue;
      const score = sc.ps * 100 + Math.min(sc.len, 5000);
      if (score > bestScore) { best = el; bestScore = score; }
    }
    root = best || document.body;
  }
  if (!root) return { title, text: '' };
  const visCache = new Map();
  const visible = (el) => {
    if (visCache.has(el)) return visCache.get(el);
    let v = true;
    try {
      if (el.closest && el.closest('[hidden],[aria-hidden="true"]')) v = false;
      else if (el.checkVisibility) v = el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      else { const cs = getComputedStyle(el); v = cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0'; }
    } catch { v = true; }
    visCache.set(el, v);
    return v;
  };
  const cap = ${String(MAX_LIVE_READER_CHARS + 1)};
  const parts = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, { acceptNode: (n) => {
    const p = n.parentElement;
    if (!p) return NodeFilter.FILTER_REJECT;
    let a = p;
    while (a && a !== root) { if (skip.has(a.tagName)) return NodeFilter.FILTER_REJECT; a = a.parentElement; }
    return NodeFilter.FILTER_ACCEPT;
  } });
  let node, collected = 0, nodes = 0;
  while ((node = walker.nextNode())) {
    if (++nodes > 20000 || (nodes % 512 === 0 && Date.now() > deadline)) break;
    const p = node.parentElement;
    if (!p || !visible(p)) continue;
    const t = (node.nodeValue || '').slice(0, cap).trim();
    if (t) { parts.push(t); collected += t.length + 1; if (collected > cap) break; }
  }
  const text = parts.join('\\n').replace(/\\n{3,}/g, '\\n\\n').slice(0, cap);
  return { title, text };
})()`;
}

export interface LiveReaderText { title: string; text: string; length: number; truncated: boolean; }

/** The live page as a clean article (title + body text, capped).
 * Unlike livePageText's raw innerText this drops navigation, ads,
 * headers/footers and forms — the reader view in the Browser tab and
 * the agent's browser_reader tool share it. */
export async function liveReaderText(sessionId: string): Promise<LiveReaderText> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  if (!sessionId) throw new Error('liveReaderText needs a session id.');
  const result = await liveAction(sessionId, 'evaluate', { expression: buildReaderExpression() });
  const inner: unknown = isRecord(result) ? result.result : undefined;
  const title = isRecord(inner) && typeof inner.title === 'string' ? inner.title : '';
  const raw = isRecord(inner) && typeof inner.text === 'string' ? inner.text : '';
  const truncated = raw.length > MAX_LIVE_READER_CHARS;
  const text = truncated ? raw.slice(0, MAX_LIVE_READER_CHARS) : raw;
  return { title, text, length: text.length, truncated };
}

/** Change a live session's viewport (worker 'viewport' action):
 * desktop 1366x768 or mobile 360x800, or any size in 200–2000.
 * Only the layout width changes — the worker is still a desktop
 * Chromium (no touch / mobile UA), so this is a width check, not
 * full mobile emulation. Returns the size the worker applied. */
export async function liveSetViewport(
  sessionId: string,
  width: number,
  height: number,
): Promise<{ width: number; height: number }> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  if (!sessionId) throw new Error('liveSetViewport needs a session id.');
  if (!Number.isInteger(width) || !Number.isInteger(height)
    || width < MIN_LIVE_VIEWPORT || width > MAX_LIVE_VIEWPORT
    || height < MIN_LIVE_VIEWPORT || height > MAX_LIVE_VIEWPORT) {
    throw new Error(`Viewport must be ${String(MIN_LIVE_VIEWPORT)}–${String(MAX_LIVE_VIEWPORT)} px on each side.`);
  }
  const result = await liveAction(sessionId, 'viewport', { width, height });
  // R2-P1-S08-L5: a worker response that omits the applied size is a
  // failure, not a silent success — echoing the requested size would
  // report a resize that never happened.
  if (!isRecord(result) || typeof result.width !== 'number' || typeof result.height !== 'number') {
    throw new Error('Browser worker did not return the applied viewport size.');
  }
  return {
    width: result.width,
    height: result.height,
  };
}

export interface LivePagePdf { bytes: Buffer; size: number; url?: string; }

/** Print the live page to PDF (worker 'pdf' action — Chromium
 * page.pdf, A4, backgrounds on). Returns the raw PDF bytes; the
 * route turns them into a download, the panel into a print view. */
export async function livePagePdf(
  sessionId: string,
  signal?: AbortSignal,
  consume?: (pdf: LivePagePdf) => Promise<void>,
): Promise<LivePagePdf> {
  // R2-P2-S08-M4: one large transfer at a time (see
  // withLargeLiveTransferSlot). R2-P3-S08-L4: disconnect signal as in
  // getLiveDownload. RAM S12: `consume` (the route's res.send,
  // awaited to finish/close) runs inside the slot for the same
  // retained-bytes bound as getLiveDownload.
  return withLargeLiveTransferSlot(async (sig) => {
    const pdf = await livePagePdfInner(sessionId, sig);
    if (consume) await consume(pdf);
    return pdf;
  }, { signal });
}

async function livePagePdfInner(sessionId: string, signal?: AbortSignal): Promise<LivePagePdf> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  if (!sessionId) throw new Error('livePagePdf needs a session id.');
  const result = await liveAction(sessionId, 'pdf', {}, { signal });
  const base64 = isRecord(result) && typeof result.pdfBase64 === 'string' ? result.pdfBase64 : '';
  if (!base64) throw new Error('Browser worker returned no PDF for the live page.');
  // R2-P2-S08-L8: a non-base64 PDF body is a worker failure, not a
  // size that slips past the cap arithmetic.
  if (!isValidBase64(base64)) throw new Error('Browser worker returned a PDF that is not valid base64.');
  // R2-P2-S08-M4: drop the result's reference to the (up to 66M-char)
  // base64 string before decoding, so only one copy is live with the
  // decoded Buffer.
  if (isRecord(result)) result.pdfBase64 = '';
  // A20 H20: reject an oversize PDF from its base64 length BEFORE
  // decoding it into a Buffer — the decode itself was the unbounded
  // allocation. S08 L-3: use the padding-correct size, so a PDF of
  // exactly the cap is admitted.
  if (base64DecodedByteLength(base64) > MAX_LIVE_PDF_BYTES) {
    throw httpError(`Live browser PDF exceeds the ${String(Math.round(MAX_LIVE_PDF_BYTES / 1024 / 1024))} MB cap`, 413);
  }
  const bytes = Buffer.from(base64, 'base64');
  if (!bytes.length) throw new Error('Browser worker returned an empty PDF for the live page.');
  if (bytes.length > MAX_LIVE_PDF_BYTES) {
    throw httpError(`Live browser PDF exceeds the ${String(Math.round(MAX_LIVE_PDF_BYTES / 1024 / 1024))} MB cap`, 413);
  }
  return { bytes, size: bytes.length, url: isRecord(result) ? strField(result, 'url') : undefined };
}

/** Ad-block toggle for one live session (worker 'adblock' action):
 * on = the worker blocks requests to known ad/tracker hosts and
 * reloads the page so it takes effect at once; off = the block is
 * lifted and the page reloads again. Default off, per session —
 * nothing is blocked until the user (or the agent, on request)
 * turns it on. Returns the state the worker applied. */
export async function liveSetAdBlock(sessionId: string, enabled: boolean): Promise<{ enabled: boolean }> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  if (!sessionId) throw new Error('liveSetAdBlock needs a session id.');
  const result = await liveAction(sessionId, 'adblock', { enabled });
  // R2-P1-S08-L5: echoing the requested state when the worker omits
  // adblockEnabled would report ad-block on while nothing changed.
  if (!isRecord(result) || typeof result.adblockEnabled !== 'boolean') {
    throw new Error('Browser worker did not return the applied ad-block state.');
  }
  return { enabled: result.adblockEnabled };
}

/** Third-party cookie toggle for one live session (worker
 * 'third-party-cookies' action). Default OFF/safe: nothing changes
 * until the user turns it on for that tab (some sign-in / embedded
 * flows need third-party cookies; the cost is cross-site tracking
 * inside that tab). Per session only — never a global switch, and
 * the worker must echo the applied state: an older worker without
 * the verb errors, and the toggle honestly stays off. */
export async function liveSetThirdPartyCookies(sessionId: string, enabled: boolean): Promise<{ enabled: boolean }> {
  const cfg = getWorkerConfig();
  if (!cfg) throw new Error('Browser worker is not configured (set BROWSER_WORKER_URL + BROWSER_WORKER_KEY).');
  if (!sessionId) throw new Error('liveSetThirdPartyCookies needs a session id.');
  if (typeof enabled !== 'boolean') throw new Error('liveSetThirdPartyCookies requires enabled (boolean).');
  const result = await liveAction(sessionId, 'third-party-cookies', { enabled });
  if (!isRecord(result) || typeof result.thirdPartyCookiesEnabled !== 'boolean') {
    throw new Error('Browser worker did not return the applied third-party cookie state.');
  }
  return { enabled: result.thirdPartyCookiesEnabled };
}
