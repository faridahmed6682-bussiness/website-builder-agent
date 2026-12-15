// Antigravity server client (Slice A, 2026-12-03).
//
// Talks to Google's Antigravity agent (Interactions API, @google/genai
// >= 2.3.0) to run a coding task in a remote sandbox and pull the resulting
// files back out as a snapshot tarball.
//
// Verified against Google's official docs 2026-12-03 — do not re-derive:
//  - Client: new GoogleGenAI({ apiKey, httpOptions: { apiVersion: "v1beta" } })
//  - Create: client.interactions.create({ agent, input, environment:
//    "remote", background: true, agent_config: { type: "antigravity",
//    model, max_total_tokens } }, { timeout: 300000 })
//  - Poll GET /interactions/{id} until completed / failed / incomplete /
//    requires_action. "incomplete" means the token budget was hit: it is
//    reported honestly, NEVER as a silent success.
//  - No diff/patch endpoint: download the whole sandbox snapshot as a tar
//    (GET /v1beta/files/environment-{id}:download?alt=media, header
//    x-goog-api-key), extract with tar, list the files, then best-effort
//    DELETE the environment.
//  - Do NOT send generation-config params (temperature/top_p/top_k/
//    stop_sequences/max_output_tokens/thinking_level/thinking_summaries all
//    return 400). Input is text only.
//  - Retention: free-tier interaction storage 1 day; sandbox idle 15 min
//    then snapshot+stop, offline 7 days.
//
// QUOTA REALITY — one interaction can burn 100k-3M tokens; Hydrogen free
// tier is 5 RPM / 250K TPM / 20 RPD per project. The budget guard
// (max_total_tokens, DEFAULT_BUDGET_TOKENS) is mandatory, not optional.
//
// The API key is ALWAYS caller-supplied (the site's Gemini key pool). This
// module never reads keys from disk or env.
//
// The real SDK is loaded lazily (dynamic import) inside the default client
// factory so hermetic tests can inject a mock client without touching the
// network or the SDK. The only static import from "@google/genai" is a
// type-only import, erased at compile time.
import { execFile, spawn } from "node:child_process";
import { mkdir, mkdtemp, open, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { GoogleGenAI } from "@google/genai";
import { scrubbedChildEnv } from "./childEnv.ts";

const execFileAsync = promisify(execFile);

/** Agent id pinned by the Interactions API (Antigravity preview). */
export const ANTIGRAVITY_AGENT_ID = "antigravity-preview-09-2026";
/** The ONLY model this client ever sends. NEVER Carbon/Neon or any paid model. */
export const ANTIGRAVITY_MODEL = "gemini-4-hydrogen";
/** Default per-task token budget guard (Hydrogen free tier: 250K TPM / 20 RPD). */
export const DEFAULT_BUDGET_TOKENS = 100000;
/** Poll interval for GET /interactions/{id}. */
export const DEFAULT_POLL_MS = 5000;
/** Hard wall-clock cap per task; on expiry the interaction is cancelled. */
export const DEFAULT_TIMEOUT_MS = 600000; // 10 min
/** Timeout for the create call itself (per the verified call shape). */
export const CREATE_TIMEOUT_MS = 300000; // 5 min
/** Timeout for each poll GET — a hung poll used to stall the task loop
 * forever (the wall-clock cap only fires between polls). */
export const POLL_GET_TIMEOUT_MS = 30000;
/** Timeout for the snapshot tar download (a whole sandbox archive). */
export const SNAPSHOT_DOWNLOAD_TIMEOUT_MS = 120000;
/** Hard cap on the snapshot tar size — a runaway sandbox must not fill
 * the disk or spike memory (enforced while streaming, before the bytes
 * are extracted — see downloadSnapshot). */
export const MAX_SNAPSHOT_BYTES = 40 * 1024 * 1024; // C18-M6: extracted cap is 32MiB; 40MiB tar ceiling (was 200MiB pure disk/bandwidth burn)
/** Timeout for extracting the snapshot tar. */
export const TAR_TIMEOUT_MS = 60000;
/** R2-P2-S20-M2: ceiling on total EXTRACTED bytes. MAX_SNAPSHOT_BYTES
 * bounds the download only — tar auto-decompresses, so a small
 * archive could expand to gigabytes and fill the disk. */
export const MAX_EXTRACTED_SNAPSHOT_BYTES = 32 * 1024 * 1024; // B18-M5: toward 8MiB collect cap; 8 coders retain <=256MiB

/**
 * R2-P2-S20-M2: validate snapshot tar members BEFORE extraction. The
 * archive is produced by a remote agent acting on model-influenced
 * input, so it is not fully trusted: absolute paths, `..` components,
 * and symlink/hardlink members (a link `a -> /outside` followed by
 * `a/file` extracts through the link, outside the snapshot dir) are
 * rejected, and the summed member sizes must fit the extracted cap.
 * Exported for the slice test.
 */
/** R2-P3-S20-L1: member-count ceiling — the extracted-bytes cap
 * alone let an archive with ~200k tiny files extract 200k inodes
 * and make the collector stat every one sequentially. */
export const MAX_SNAPSHOT_MEMBERS = 20000;

/** RAM Wave2 S11: caps on the tar listing itself. Validation streams
 * `tar -tf` / `tar -tvf` line by line (below) instead of holding both
 * full listing strings (16 MB maxBuffer each) plus their split line
 * arrays; these caps bound the streamed total and any single line
 * (a member path longer than the line cap is rejected, never held). */
export const MAX_SNAPSHOT_LISTING_BYTES = 8 * 1024 * 1024;
export const MAX_SNAPSHOT_LISTING_LINE_CHARS = 64 * 1024;

interface TarNameState { count: number }
function validateTarName(rawName: string, state: TarNameState): void {
  const name = rawName.trim();
  if (!name) return;
  state.count += 1;
  if (state.count > MAX_SNAPSHOT_MEMBERS) {
    throw new Error(
      `Antigravity snapshot tar rejected: too many members (over ${String(MAX_SNAPSHOT_MEMBERS)})`,
    );
  }
  if (path.isAbsolute(name) || name.startsWith("/")) {
    throw new Error(`Antigravity snapshot tar rejected: absolute member path ${name}`);
  }
  if (name.split("/").some((seg) => seg === "..")) {
    throw new Error(`Antigravity snapshot tar rejected: member escapes the snapshot dir: ${name}`);
  }
}

interface TarVerboseState { count: number; totalExtracted: number }
function validateTarVerboseLine(line: string, state: TarVerboseState): void {
  if (!line.trim()) return;
  state.count += 1;
  if (state.count > MAX_SNAPSHOT_MEMBERS) {
    throw new Error(
      `Antigravity snapshot tar rejected: too many members (over ${String(MAX_SNAPSHOT_MEMBERS)})`,
    );
  }
  const type = line[0];
  if (type === "l" || type === "h") {
    throw new Error(`Antigravity snapshot tar rejected: link member ${line.slice(0, 120)}`);
  }
  // R2-P3-S20-L1: only regular files and directories may extract —
  // character/block devices (`c`/`b`) and FIFOs (`p`) used to pass
  // and be handed to `tar -xf` (as root, mknod succeeds).
  if (type !== "-" && type !== "d") {
    throw new Error(
      `Antigravity snapshot tar rejected: special member type '${type}' ${line.slice(0, 120)}`,
    );
  }
  // GNU tar -tv: perms owner/group size date time name
  const fields = line.trim().split(/\s+/);
  const size = Number(fields[2]);
  // R2-P3-S20-L1: an unparseable size used to contribute 0 to the
  // extracted cap — fail validation instead of under-counting.
  if (type === "-" && (!Number.isFinite(size) || size < 0)) {
    throw new Error(
      `Antigravity snapshot tar rejected: unparseable member size ${line.slice(0, 120)}`,
    );
  }
  if (Number.isFinite(size) && size > 0) state.totalExtracted += size;
  if (state.totalExtracted > MAX_EXTRACTED_SNAPSHOT_BYTES) {
    throw new Error(
      `Antigravity snapshot too large when extracted: over ${String(MAX_EXTRACTED_SNAPSHOT_BYTES)} bytes`,
    );
  }
}

/** Pure listing validation (exported for the slice test):
 * `namesOut` is `tar -tf` output, `verboseOut` is `tar -tvf`. */
export function validateSnapshotTarListing(namesOut: string, verboseOut: string): void {
  const nameState: TarNameState = { count: 0 };
  for (const rawName of namesOut.split("\n")) validateTarName(rawName, nameState);
  const verboseState: TarVerboseState = { count: 0, totalExtracted: 0 };
  for (const line of verboseOut.split("\n")) validateTarVerboseLine(line, verboseState);
}

/**
 * S11: stream one tar listing line by line into `onLine`, holding at
 * most one partial line (capped) plus a pipe chunk — never the whole
 * listing string. Total streamed bytes are capped too; exceeding
 * either cap kills tar and rejects. Abort signal and timeout kill
 * the child the same way execFile did.
 */
async function streamTarListing(
  tarPath: string,
  verbose: boolean,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  onLine: (line: string) => void,
): Promise<void> {
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("Antigravity snapshot tar listing aborted");
  }
  await new Promise<void>((resolve, reject) => {
    // Audit5: tar children get the scrubbed env — they used to inherit
    // the full server process.env (every provider key) for a listing.
    const child = spawn("tar", [verbose ? "-tvf" : "-tf", tarPath], {
      env: scrubbedChildEnv(),
      ...(signal ? { signal } : {}),
    });
    let settled = false;
    let failure: Error | null = null;
    let pending = "";
    let totalBytes = 0;
    let stderr = "";
    const fail = (err: Error): void => {
      if (!failure) failure = err;
      child.kill("SIGKILL");
    };
    const timer = setTimeout(() => {
      fail(new Error(`Antigravity snapshot tar listing timed out after ${String(timeoutMs)}ms`));
    }, timeoutMs);
    timer.unref?.();
    const emitLine = (line: string): boolean => {
      if (line.length > MAX_SNAPSHOT_LISTING_LINE_CHARS) {
        fail(new Error(
          `Antigravity snapshot tar rejected: listing line too long (over ${String(MAX_SNAPSHOT_LISTING_LINE_CHARS)} chars)`,
        ));
        return false;
      }
      try {
        onLine(line);
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
        return false;
      }
      return true;
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (failure) return;
      totalBytes += Buffer.byteLength(chunk, "utf8");
      if (totalBytes > MAX_SNAPSHOT_LISTING_BYTES) {
        fail(new Error(
          `Antigravity snapshot tar rejected: listing too large (over ${String(MAX_SNAPSHOT_LISTING_BYTES)} bytes)`,
        ));
        return;
      }
      pending += chunk;
      let idx = pending.indexOf("\n");
      while (idx >= 0) {
        const line = pending.slice(0, idx);
        pending = pending.slice(idx + 1);
        if (!emitLine(line)) return;
        idx = pending.indexOf("\n");
      }
      if (pending.length > MAX_SNAPSHOT_LISTING_LINE_CHARS) {
        fail(new Error(
          `Antigravity snapshot tar rejected: listing line too long (over ${String(MAX_SNAPSHOT_LISTING_LINE_CHARS)} chars)`,
        ));
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 4096) stderr = (stderr + chunk).slice(0, 4096);
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(failure ?? err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (failure) {
        reject(failure);
        return;
      }
      if (pending.length > 0 && !emitLine(pending)) {
        reject(failure ?? new Error("Antigravity snapshot tar listing failed"));
        return;
      }
      if (code !== 0) {
        reject(new Error(
          `tar ${verbose ? "-tvf" : "-tf"} failed (${code === null ? "signal" : String(code)}): ${stderr.trim().slice(0, 500)}`,
        ));
        return;
      }
      resolve();
    });
  });
}

export async function validateSnapshotTar(
  tarPath: string,
  opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<void> {
  const timeout = Math.max(1, Math.min(TAR_TIMEOUT_MS, opts.timeoutMs ?? TAR_TIMEOUT_MS));
  const deadline = Date.now() + timeout;
  const nameState: TarNameState = { count: 0 };
  await streamTarListing(tarPath, false, timeout, opts.signal, (line) => validateTarName(line, nameState));
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('Antigravity snapshot tar validation timed out');
  const verboseState: TarVerboseState = { count: 0, totalExtracted: 0 };
  await streamTarListing(tarPath, true, remaining, opts.signal, (line) => validateTarVerboseLine(line, verboseState));
}

const SNAPSHOT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

/** Terminal statuses the poll loop stops on. */
const TERMINAL_STATUSES = new Set([
  "completed",
  "failed",
  "incomplete",
  "cancelled",
  "budget_exceeded",
  "requires_action",
]);

export interface AntigravityUsage {
  total_tokens: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_cached_tokens: number;
}

export interface AntigravitySnapshotFile {
  /** Path relative to the snapshot root, posix-style. */
  path: string;
  size: number;
}

/** A finished task. "failed" is never returned — it throws (see below). */
export interface AntigravityTaskResult {
  status: "completed" | "incomplete";
  interactionId: string;
  environmentId: string | null;
  outputText: string;
  usage: AntigravityUsage;
  files: AntigravitySnapshotFile[];
  /** Extracted snapshot contents (temp dir; caller owns cleanup). */
  snapshotDir: string;
  snapshotError?: string;
}

export interface AntigravityProgress {
  interactionId: string;
  status: string;
  polls: number;
  elapsedMs: number;
}

/** Minimal shape of an Interaction the client needs (subset of the SDK type). */
export interface AntigravityInteractionLike {
  id: string;
  status: string;
  output_text?: string;
  environment_id?: string;
  usage?: {
    total_tokens?: number;
    total_input_tokens?: number;
    total_output_tokens?: number;
    total_cached_tokens?: number;
  };
  errors?: Array<{ message?: string; code?: string }>;
}

/** Minimal client surface this module uses — satisfied by the real SDK client
 *  and by hermetic mocks. */
export interface AntigravityClientLike {
  interactions: {
    create(
      params: Record<string, unknown>,
      options?: { timeout?: number },
    ): Promise<AntigravityInteractionLike>;
    // The SDK's get is get(id, params?, options?) — the timeout lives
    // in the third arg (options), not the second (params).
    get(id: string, params?: unknown, options?: { timeout?: number }): Promise<AntigravityInteractionLike>;
    cancel(id: string): Promise<AntigravityInteractionLike>;
  };
  environments: {
    delete(id: string): Promise<unknown>;
  };
}

export type AntigravityClientFactory = (
  apiKey: string,
) => Promise<AntigravityClientLike> | AntigravityClientLike;

/** Default factory: builds the real SDK client. Dynamic import only — the
 *  SDK is never loaded at module top-level. */
export async function defaultAntigravityClientFactory(
  apiKey: string,
): Promise<AntigravityClientLike> {
  const { GoogleGenAI } = await import("@google/genai");
  const client: GoogleGenAI = new GoogleGenAI({
    apiKey,
    // ERR-M4: default request bound — the SDK calls that pass no
    // per-call timeout (poll get, cancel, environment delete) used to
    // hang forever on a stalled connection.
    httpOptions: { apiVersion: "v1beta", timeout: 60000 },
  });
  // The SDK's typed client satisfies AntigravityClientLike structurally
  // (its environments.delete is the runtime method name in 2.32.0; the
  // legacy deleteEnvironment name does NOT exist on this client).
  return client;
}

export type FetchLike = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal; redirect?: 'error' },
) => Promise<{
  ok: boolean;
  status: number;
  arrayBuffer(): Promise<ArrayBuffer>;
  /** Streaming body when the implementation provides one (real fetch
   * does); M3 reads through it so the size cap fires while downloading
   * instead of after the whole body is buffered. Absent on mocks that
   * only implement arrayBuffer() — those fall back to the buffered path. */
  body?: ReadableStream<Uint8Array> | null;
}>;

export interface StartAntigravityTaskOptions {
  apiKey: string;
  prompt: string;
  /** Per-task token budget guard. Defaults to DEFAULT_BUDGET_TOKENS. */
  budgetTokens?: number;
  /** Wall-clock cap; the interaction is cancelled on expiry. Defaults to DEFAULT_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Poll interval. Defaults to DEFAULT_POLL_MS. */
  pollMs?: number;
  /** Called after every poll with the latest status. */
  onProgress?: (progress: AntigravityProgress) => void;
  /** Extract the snapshot here instead of a fresh temp dir. */
  snapshotDir?: string;
  /** R2-P2-S02-H1: caller cancellation (Stop / turn deadline). Aborting
   * cancels the remote interaction and rejects promptly — the poll loop,
   * the create call and the snapshot download all honour it instead of
   * running to the wall-clock cap. */
  signal?: AbortSignal;
  /** Injectable for hermetic tests (defaults to the real SDK client). */
  clientFactory?: AntigravityClientFactory;
  /** Injectable for hermetic tests (defaults to global fetch). */
  fetchImpl?: FetchLike;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
const unrefSleep = (ms: number) =>
  new Promise<void>((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });
/** A18-M2/L2: cleanup must not hold abort/timeout rejection hostage. */
async function boundedCleanup(work: Promise<unknown>, ms = 5000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([work.catch(() => undefined), new Promise<void>((r) => { timer = setTimeout(r, ms); timer.unref?.(); })]);
  } finally { if (timer) clearTimeout(timer); }
}
function errorWithUsage(message: string, interaction?: AntigravityInteractionLike): Error {
  const err = new Error(message) as Error & { usage?: AntigravityUsage };
  if (interaction?.usage) err.usage = toUsage(interaction.usage);
  return err;
}

/** R2-P2-S02-H1: the abort error to throw — the signal's own reason when
 * it is an Error (parallelBuild aborts with a named DOMException). */
function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException("Antigravity task aborted", "AbortError");
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}

/** Sleep that rejects the moment the signal aborts (poll waits must not
 * delay a Stop by a whole poll interval). */
function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return sleep(ms);
  throwIfAborted(signal);
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Race a promise against the abort signal so a hung SDK call cannot
 * hold the caller past a Stop. The underlying call keeps running
 * detached; `onLateResolve` lets the caller clean up a result that
 * lands after the abort (e.g. cancel a just-created interaction). */
async function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onLateResolve?: (value: T) => void,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.then((v) => onLateResolve?.(v), () => undefined);
    throw abortError(signal);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      promise.then((v) => onLateResolve?.(v), () => undefined);
      reject(abortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (v) => { signal.removeEventListener("abort", onAbort); resolve(v); },
      (e: unknown) => { signal.removeEventListener("abort", onAbort); reject(e instanceof Error ? e : new Error(String(e))); },
    );
  });
}

function toUsage(
  raw: AntigravityInteractionLike["usage"],
): AntigravityUsage {
  const num = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
  let input = num(raw?.total_input_tokens);
  const output = num(raw?.total_output_tokens);
  let total = num(raw?.total_tokens);
  if (input + output === 0 && total > 0) input = total;
  if (total < input + output) total = input + output;
  return {
    total_tokens: total,
    total_input_tokens: input,
    total_output_tokens: output,
    total_cached_tokens: num(raw?.total_cached_tokens),
  };
}

function failureMessage(interaction: AntigravityInteractionLike): string {
  const fromErrors = (interaction.errors ?? [])
    .map((e) => e.message?.trim())
    .filter((m): m is string => Boolean(m));
  if (fromErrors.length > 0) return fromErrors.join("; ");
  if (interaction.output_text?.trim()) return interaction.output_text.trim();
  return `Antigravity interaction ${interaction.id} failed with no error message`;
}

async function listFilesRecursive(
  dir: string,
  base: string,
  depth = 0,
  budget: { left: number; deadlineAt: number } = { left: 20000, deadlineAt: Date.now() + 10000 },
): Promise<AntigravitySnapshotFile[]> {
  // B18-L8: listing is advisory — depth/unreadable dirs skip, never
  // turn a good extracted snapshot into SNAPSHOT UNAVAILABLE.
  // C18-M6: bounded by entry count AND deadline (was up to 20k
  // sequential stats past the task budget for an unused list).
  if (depth > 32 || budget.left <= 0 || Date.now() > budget.deadlineAt) return [];
  const out: AntigravitySnapshotFile[] = [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (budget.left-- <= 0 || Date.now() > budget.deadlineAt) break;
    const full = path.join(dir, entry.name);
    const rel = path.relative(base, full).split(path.sep).join("/");
    try {
      if (entry.isDirectory()) {
        out.push(...(await listFilesRecursive(full, base, depth + 1, budget)));
      } else if (entry.isFile()) {
        const info = await stat(full);
        out.push({ path: rel, size: info.size });
      }
    } catch { /* skip unreadable entry */ }
  }
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return out;
}

/**
 * Download the whole sandbox snapshot as a tar and extract it.
 * Best-effort callers catch the throw and fall back to an empty file list.
 */
let snapshotDiskActive = 0;
interface SnapshotDiskWaiter { grant: () => void; settled: boolean }
const snapshotDiskWaiters: SnapshotDiskWaiter[] = [];
async function withSnapshotDiskSlot<T>(
  fn: () => Promise<T>,
  opts?: { signal?: AbortSignal; deadlineAt?: number },
): Promise<T> {
  // A14-L2: one snapshot download/extract at a time across coders.
  // B18-M6: queue bound matches max coders (8) x2 runs; waiters drop
  // out on abort/deadline instead of holding a place then failing.
  if (snapshotDiskActive >= 1) {
    if (snapshotDiskWaiters.length >= 16) throw new Error('Antigravity snapshot disk budget busy');
    await new Promise<void>((resolve, reject) => {
      const waiter: SnapshotDiskWaiter = {
        settled: false,
        grant: () => { if (!waiter.settled) { waiter.settled = true; cleanup(); resolve(); } },
      };
      const cleanup = (): void => {
        if (timer) clearTimeout(timer);
        opts?.signal?.removeEventListener('abort', onAbort);
      };
      const drop = (err: Error): void => {
        if (waiter.settled) return;
        waiter.settled = true;
        const idx = snapshotDiskWaiters.indexOf(waiter);
        if (idx >= 0) snapshotDiskWaiters.splice(idx, 1);
        cleanup();
        reject(err);
      };
      const onAbort = (): void => drop(new DOMException('Antigravity snapshot wait aborted', 'AbortError'));
      let timer: NodeJS.Timeout | undefined;
      if (opts?.deadlineAt !== undefined) {
        const waitMs = opts.deadlineAt - Date.now();
        if (waitMs <= 0) { reject(new Error('Antigravity snapshot skipped: task deadline reached while queued')); return; }
        timer = setTimeout(() => drop(new Error('Antigravity snapshot skipped: task deadline reached while queued')), waitMs);
        timer.unref?.();
      }
      if (opts?.signal?.aborted) { reject(new DOMException('Antigravity snapshot wait aborted', 'AbortError')); return; }
      opts?.signal?.addEventListener('abort', onAbort, { once: true });
      snapshotDiskWaiters.push(waiter);
    });
  } else snapshotDiskActive += 1;
  try { return await fn(); } finally {
    const next = snapshotDiskWaiters.shift();
    if (next) next.grant(); else snapshotDiskActive -= 1;
  }
}
async function downloadSnapshot(opts: Parameters<typeof downloadSnapshotInner>[0]): Promise<AntigravitySnapshotFile[]> {
  return withSnapshotDiskSlot(() => downloadSnapshotInner(opts), { signal: opts.signal, deadlineAt: opts.deadlineAt });
}
async function downloadSnapshotInner(opts: {
  apiKey: string;
  environmentId: string;
  snapshotDir: string;
  fetchImpl: FetchLike;
  signal?: AbortSignal;
  /** R2-P3-S20-L2: absolute task deadline — the snapshot phase
   * (download + validation + extraction) must fit inside the time
   * left, not extend the task minutes past timeoutMs. */
  deadlineAt?: number;
}): Promise<AntigravitySnapshotFile[]> {
  const remainingMs = (): number =>
    opts.deadlineAt === undefined
      ? Number.POSITIVE_INFINITY
      : opts.deadlineAt - Date.now();
  if (remainingMs() <= 0) {
    throw new Error("Antigravity snapshot skipped: task deadline already reached");
  }
  const url =
    `${SNAPSHOT_BASE_URL}/files/environment-${encodeURIComponent(opts.environmentId)}:download` +
    `?alt=media`;
  // ERR-M4: bound the download (a hung snapshot fetch used to stall
  // the task forever) and cap the bytes (a runaway sandbox must not
  // fill the disk before extraction).
  const downloadCtl = new AbortController();
  const downloadTimer = setTimeout(() => {
    downloadCtl.abort(new Error('Antigravity snapshot download timed out'));
  }, Math.max(1, Math.min(SNAPSHOT_DOWNLOAD_TIMEOUT_MS, remainingMs())));
  downloadTimer.unref?.();
  const downloadTimeout = downloadCtl.signal;
  const res = await opts.fetchImpl(url, {
    redirect: 'error', // Audit5: x-goog-api-key must never ride a redirect
    headers: { "x-goog-api-key": opts.apiKey },
    // R2-P2-S02-H1: a Stop during the download aborts the fetch too.
    signal: opts.signal ? AbortSignal.any([downloadTimeout, opts.signal]) : downloadTimeout,
  });
  if (!res.ok) {
    throw new Error(
      `Antigravity snapshot download failed: HTTP ${String(res.status)} for environment ${opts.environmentId}`,
    );
  }
  const stageDir = await mkdtemp(path.join(tmpdir(), "antigravity-tar-"));
  try {
    const tarPath = path.join(stageDir, "snapshot.tar");
    // M3 (audit slice 20): enforce MAX_SNAPSHOT_BYTES WHILE streaming —
    // the old `Buffer.from(await res.arrayBuffer())` materialised the
    // whole body in memory before the cap fired, so a runaway snapshot
    // spiked RSS by its full size on the 512 MB Render host. Streamed
    // chunks are written straight to the staging file (memory stays
    // flat); the running byte count aborts over the cap. Mocks without
    // a body keep the buffered path, still capped before the write.
    const body = res.body;
    if (body && typeof body.getReader === "function") {
      const handle = await open(tarPath, "w");
      try {
        const reader = body.getReader();
        let totalBytes = 0;
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            totalBytes += value.byteLength;
            if (totalBytes > MAX_SNAPSHOT_BYTES) {
              try {
                await reader.cancel();
              } catch {
                /* already closed */
              }
              throw new Error(
                `Antigravity snapshot too large: ${String(totalBytes)} bytes exceeds the ${String(MAX_SNAPSHOT_BYTES)} byte cap for environment ${opts.environmentId}`,
              );
            }
            await handle.write(value);
          }
        } finally {
          reader.releaseLock();
        }
      } finally {
        await handle.close();
      }
    } else {
      const tarBytes = Buffer.from(await res.arrayBuffer());
      if (tarBytes.byteLength > MAX_SNAPSHOT_BYTES) {
        throw new Error(
          `Antigravity snapshot too large: ${String(tarBytes.byteLength)} bytes exceeds the ${String(MAX_SNAPSHOT_BYTES)} byte cap for environment ${opts.environmentId}`,
        );
      }
      await writeFile(tarPath, tarBytes);
    }
    // --no-same-owner: a snapshot tar carries the remote sandbox's uid/gid
    // (and a locally-built tar carries the TMPDIR group's gid — e.g. 65534
    // under a nogroup TMPDIR). Extracting as root, GNU tar tries to restore
    // that ownership and fails with EPERM when the gid is not chownable,
    // which made tar exit non-zero and the whole snapshot come back empty
    // even though the files had landed. Ownership from a remote snapshot
    // must never be restored on this server anyway.
    // R2-P2-S20-L13: a caller-supplied snapshotDir may not exist yet —
    // tar -C into a missing dir failed and the snapshot silently came
    // back empty. Create it first.
    await mkdir(opts.snapshotDir, { recursive: true });
    // R2-P2-S20-M2: validate members + extracted size before
    // extracting, and never restore member permissions (setuid /
    // read-only dirs) on this host.
    // R2-P3-S20-L2: validation/extraction honour the abort signal
    // and the remaining task budget — a Stop during extraction used
    // to keep writing files for up to 60 s.
    if (remainingMs() <= 0) {
      throw new Error("Antigravity snapshot skipped: task deadline reached before extraction");
    }
    await validateSnapshotTar(tarPath, { signal: opts.signal, timeoutMs: remainingMs() });
    if (remainingMs() <= 0) {
      throw new Error("Antigravity snapshot skipped: task deadline reached before extraction");
    }
    await execFileAsync(
      "tar",
      ["-xf", tarPath, "-C", opts.snapshotDir, "--no-same-owner", "--no-same-permissions"],
      {
        // Audit5: scrubbed env for the extraction child too.
        env: scrubbedChildEnv(),
        timeout: Math.max(1, Math.min(TAR_TIMEOUT_MS, remainingMs())),
        ...(opts.signal ? { signal: opts.signal } : {}),
      },
    );
  } finally {
    clearTimeout(downloadTimer);
    await rm(stageDir, { recursive: true, force: true });
  }
  return listFilesRecursive(opts.snapshotDir, opts.snapshotDir, 0, { left: 20000, deadlineAt: Math.min(Date.now() + 10000, opts.deadlineAt ?? Number.POSITIVE_INFINITY) });
}

/**
 * Start a background Antigravity task (Hydrogen pinned, budget set), poll to
 * a terminal status, and return the result with the extracted snapshot.
 *
 * - "completed" -> result with status "completed".
 * - "incomplete" / "budget_exceeded" -> result with status "incomplete"
 *   (the token budget was hit). NEVER a silent success.
 * - "failed" -> throws an Error carrying the agent's message.
 * - "requires_action" / "cancelled" -> throws (human input / cancellation
 *   is not something this client can complete).
 * - timeout -> cancels the interaction, then throws.
 */
export async function startAntigravityTask(
  opts: StartAntigravityTaskOptions,
): Promise<AntigravityTaskResult> {
  const { apiKey, prompt } = opts;
  if (!apiKey) throw new Error("startAntigravityTask: apiKey is required");
  if (!prompt.trim()) throw new Error("startAntigravityTask: prompt is required");
  const budgetTokens = opts.budgetTokens ?? DEFAULT_BUDGET_TOKENS;
  if (!Number.isInteger(budgetTokens) || budgetTokens <= 0) {
    throw new Error(
      `startAntigravityTask: budgetTokens must be a positive integer, got ${String(budgetTokens)}`,
    );
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(
      `startAntigravityTask: timeoutMs must be positive, got ${String(timeoutMs)}`,
    );
  }
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  if (!Number.isFinite(pollMs) || pollMs <= 0) {
    throw new Error(
      `startAntigravityTask: pollMs must be positive, got ${String(pollMs)}`,
    );
  }
  const clientFactory = opts.clientFactory ?? defaultAntigravityClientFactory;
  const fetchImpl: FetchLike =
    opts.fetchImpl ?? globalThis.fetch;
  const signal = opts.signal;
  throwIfAborted(signal);
  // R2-P2-S02-H1: the wall clock starts BEFORE create — the old code
  // started it after, so a slow create added up to CREATE_TIMEOUT_MS on
  // top of the caller's cap.
  const startedAt = Date.now();

  const client = await raceWithAbort(Promise.race([
    Promise.resolve(clientFactory(apiKey)),
    unrefSleep(Math.max(1, timeoutMs - (Date.now() - startedAt))).then(() => { throw new Error(`Antigravity client creation timed out after ${String(timeoutMs)}ms`); }),
  ]), signal);
  // NOTE: the SDK types AntigravityAgentConfig.max_total_tokens as a string
  // (int64 wire format); the brief's "<number>" is sent as String(budget).
  const created = await raceWithAbort(
    client.interactions.create(
      {
        agent: ANTIGRAVITY_AGENT_ID,
        input: prompt,
        environment: "remote",
        background: true,
        agent_config: {
          type: "antigravity",
          model: ANTIGRAVITY_MODEL,
          max_total_tokens: String(budgetTokens),
        },
      },
      { timeout: Math.max(1, Math.min(CREATE_TIMEOUT_MS, timeoutMs - (Date.now() - startedAt))) },
    ),
    signal,
    // Aborted while create was in flight: the interaction exists now —
    // cancel it instead of leaving a remote run burning quota.
    // R2-P3-S20-L2: delete its environment too — cancel alone leaked
    // the sandbox on every abort path.
    (late) => {
      void (async () => {
        await cancelAntigravityTask({ apiKey, interactionId: late.id, clientFactory });
        await deleteAntigravityEnvironment({
          apiKey,
          environmentId: late.environment_id ?? null,
          clientFactory,
        });
      })();
    },
  );
  const interactionId = created.id;
  // R2-P2-S20-L13: remember the environment id from create so the
  // timeout / poll-failure cancel paths can delete it too (they used
  // to discard it and leak the sandbox).
  let environmentId: string | null = created.environment_id ?? null;
  let polls = 0;
  // C18-M2: last polled interaction — timeout/poll-failure/abort errors
  // carry its usage instead of dropping the expensive task's tokens.
  let lastInteraction: AntigravityInteractionLike | undefined =
    (created as AntigravityInteractionLike).usage ? (created as AntigravityInteractionLike) : undefined;
  const withLastUsage = (err: Error): Error => {
    if (lastInteraction?.usage) (err as Error & { usage?: AntigravityUsage }).usage = toUsage(lastInteraction.usage);
    return err;
  };

  const ownSnapshotDir = !opts.snapshotDir;
  const snapshotDir =
    opts.snapshotDir ??
    (await mkdtemp(path.join(tmpdir(), "antigravity-snapshot-")));

  // R2-P3-S20-L2: every abort path cancels AND deletes the tracked
  // environment (cancel alone leaked the sandbox on Stop).
  const cancelAndDelete = async (): Promise<void> => {
    await boundedCleanup(Promise.allSettled([
      cancelAntigravityTask({ apiKey, interactionId, clientFactory }),
      deleteAntigravityEnvironment({ apiKey, environmentId, clientFactory }),
    ]));
  };
  const boundedDelete = async (envId: string | null): Promise<void> => {
    await boundedCleanup(deleteAntigravityEnvironment({ apiKey, environmentId: envId, clientFactory }));
  };

  const finishWithSnapshot = async (
    status: "completed" | "incomplete",
    interaction: AntigravityInteractionLike,
  ): Promise<AntigravityTaskResult> => {
    // R2-P3-S20-L2: fall back to the tracked id — a terminal payload
    // omitting environment_id used to skip the snapshot AND the
    // delete even though the id was known from create/polls.
    const envId = interaction.environment_id ?? environmentId;
    let files: AntigravitySnapshotFile[] = [];
    // C18-L9: no environment id = snapshot absence is REPORTED, never
    // narration indistinguishable from an empty workspace.
    let snapshotError: string | undefined = envId
      ? undefined
      : 'terminal payload carried no environment id — snapshot unavailable';
    if (envId) {
      try {
        throwIfAborted(signal);
        try {
          files = await downloadSnapshot({
            apiKey,
            environmentId: envId,
            snapshotDir,
            fetchImpl,
            signal,
            deadlineAt: startedAt + timeoutMs,
          });
        } catch (firstErr) {
          // C18-L9: one retry for a transient download failure before
          // the environment is deleted — the task already completed
          // (and was paid for). Deterministic failures (too large,
          // tar rejected, deadline, abort) do not retry.
          const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
          if (signal?.aborted || /too large|rejected|deadline|busy/i.test(msg)) throw firstErr;
          await abortableSleep(250, signal);
          files = await downloadSnapshot({
            apiKey,
            environmentId: envId,
            snapshotDir,
            fetchImpl,
            signal,
            deadlineAt: startedAt + timeoutMs,
          });
        }
      } catch (err) {
        // R2-P2-S02-H1: an abort is not snapshot loss — clean up the
        // sandbox and propagate the cancellation.
        if (signal?.aborted) {
          await boundedDelete(envId);
          throw withLastUsage(abortError(signal));
        }
        snapshotError = err instanceof Error ? err.message : String(err);
        // Snapshot loss must not turn a real agent result into a throw —
        // report the result with an empty file list instead.
        console.warn(
          `[antigravity] snapshot download failed for ${interactionId}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
      await boundedDelete(envId);
    }
    return {
      status,
      interactionId,
      environmentId: envId,
      outputText: interaction.output_text ?? "",
      usage: toUsage(interaction.usage),
      files,
      snapshotDir,
      ...(snapshotError ? { snapshotError } : {}),
    };
  };

  try {
  for (;;) {
    // R2-P2-S02-H1: Stop / turn deadline — cancel the remote interaction
    // and reject now, not at the wall-clock cap.
    if (signal?.aborted) {
      await cancelAndDelete();
      throw withLastUsage(abortError(signal));
    }
    if (Date.now() - startedAt > timeoutMs) {
      await cancelAndDelete();
      throw withLastUsage(new Error(
        `Antigravity task ${interactionId} timed out after ${String(timeoutMs)}ms; interaction cancelled`,
      ));
    }
    // PAR-M3 (server-core) + ERR-M4 (Phase 2): a transient poll failure
    // (network blip, 5xx) must not kill a minutes-long remote run —
    // retry the GET up to 3 times with backoff, each attempt bounded
    // by POLL_GET_TIMEOUT_MS (a hung GET used to stall the loop past
    // the wall-clock cap). Only after the last attempt fails is the
    // interaction cancelled and the error thrown.
    let current: AntigravityInteractionLike | null = null;
    let pollError: unknown = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        current = await raceWithAbort(
          client.interactions.get(interactionId, undefined, { timeout: Math.max(1, Math.min(POLL_GET_TIMEOUT_MS, timeoutMs - (Date.now() - startedAt))) }),
          signal,
        );
        pollError = null;
        break;
      } catch (err) {
        if (signal?.aborted) {
          await cancelAndDelete();
          throw withLastUsage(abortError(signal));
        }
        pollError = err;
        if (attempt < 3) {
          try {
            await abortableSleep(Math.max(0, Math.min(1000 * attempt, timeoutMs - (Date.now() - startedAt))), signal);
          } catch {
            await cancelAndDelete();
            throw withLastUsage(abortError(signal as AbortSignal));
          }
        }
      }
    }
    if (!current) {
      await cancelAndDelete();
      throw withLastUsage(new Error(
        `Antigravity task ${interactionId} poll failed after 3 attempts: ${pollError instanceof Error ? pollError.message : String(pollError)}`,
      ));
    }
    polls += 1;
    lastInteraction = current;
    if (current.environment_id) environmentId = current.environment_id;
    // R2-P2-S20-L13: a throwing progress callback must not leak the
    // run — it used to propagate out with the remote interaction
    // still running and its environment never cancelled/deleted.
    try {
      opts.onProgress?.({
        interactionId,
        status: current.status,
        polls,
        elapsedMs: Date.now() - startedAt,
      });
    } catch { /* progress reporting must never break the task */ }
    if (TERMINAL_STATUSES.has(current.status)) {
      if ((current.status === "completed" || current.status === "incomplete" || current.status === "budget_exceeded") && Date.now() - startedAt > timeoutMs) {
        await cancelAndDelete();
        throw errorWithUsage(`Antigravity task ${interactionId} timed out after ${String(timeoutMs)}ms; interaction cancelled`, current);
      }
      if (current.status === "completed") {
        return finishWithSnapshot("completed", current);
      }
      if (
        current.status === "incomplete" ||
        current.status === "budget_exceeded"
      ) {
        // Honest incomplete: the budget guard fired, the task did NOT finish.
        return finishWithSnapshot("incomplete", current);
      }
      if (current.status === "failed") {
        await boundedDelete(environmentId);
        throw errorWithUsage(failureMessage(current), current);
      }
      if (current.status === "cancelled") {
        // L8 (audit slice 20): delete the environment on this throw path
        // too — only "failed" did, so cancelled/requires_action runs
        // leaked the remote sandbox until Google-side retention reaped it.
        await boundedDelete(environmentId);
        throw errorWithUsage(
          `Antigravity interaction ${interactionId} was cancelled`, current,
        );
      }
      // requires_action: the agent needs human input this client cannot give.
      await boundedDelete(environmentId);
      throw errorWithUsage(
        `Antigravity interaction ${interactionId} requires action and cannot continue unattended`, current,
      );
    }
    try {
      await abortableSleep(Math.max(0, Math.min(pollMs, timeoutMs - (Date.now() - startedAt))), signal);
    } catch {
      await cancelAndDelete();
      throw withLastUsage(abortError(signal as AbortSignal));
    }
  }
  } catch (err) {
    if (ownSnapshotDir) await rm(snapshotDir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * Cancel a running background interaction. Best-effort: returns false (and
 * never throws) when the cancel itself fails.
 */
export async function cancelAntigravityTask(opts: {
  apiKey: string;
  interactionId: string;
  clientFactory?: AntigravityClientFactory;
}): Promise<boolean> {
  try {
    const factory = opts.clientFactory ?? defaultAntigravityClientFactory;
    const client = await factory(opts.apiKey);
    await client.interactions.cancel(opts.interactionId);
    return true;
  } catch (err) {
    console.warn(
      `[antigravity] cancel failed for ${opts.interactionId}:`,
      err instanceof Error ? err.message : String(err),
    );
    return false;
  }
}

/**
 * Delete a remote sandbox environment. Best-effort: returns false (and never
 * throws) when the delete itself fails. Accepts a null id as a no-op success.
 */
export async function deleteAntigravityEnvironment(opts: {
  apiKey: string;
  environmentId: string | null;
  clientFactory?: AntigravityClientFactory;
}): Promise<boolean> {
  if (!opts.environmentId) return true;
  try {
    const factory = opts.clientFactory ?? defaultAntigravityClientFactory;
    const client = await factory(opts.apiKey);
    await client.environments.delete(opts.environmentId);
    return true;
  } catch (err) {
    console.warn(
      `[antigravity] environment delete failed for ${opts.environmentId}:`,
      err instanceof Error ? err.message : String(err),
    );
    return false;
  }
}
