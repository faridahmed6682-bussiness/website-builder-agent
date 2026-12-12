// RAM two-service split, Wave 2 S06 — verify RPC executor.
//
// Self-contained on purpose: S05 owns server/worker/internalRoutes.ts with a
// registerVerifyHandler hook; this module has no imports from the agent
// code (no cycles, no heavy graph on the worker). wireExecutors.ts
// wires executeVerifyJob behind the hook, mapping
// VerifyValidationError -> 400 {errorCode:'VERIFY_VALIDATION'},
// VerifyBusyError -> 503 {errorCode:'BUSY'} (distinct from a plain
// wake-class 503, so the client falls back instead of retrying),
// VerifyAbortedError -> 499, and any other throw -> 500.
// internalRoutes authenticates + caps the raw body BEFORE parsing and
// passes a signal that aborts on client disconnect. The API side
// calls remoteVerify() from geminiService runTscNoEmit /
// runProjectScript (remote-first, identical result shape, local
// fallback on null), hardened per P15 via workerClient.ts
// (WORKER_URL allowlist, role=worker health preflight before the
// first secret send, circuit breaker with loud [worker-fallback]).
//
// Contract (DESIGN-two-service.md):
//   POST /internal/verify  {jobId, kind, files:[{path,contentB64}], script?,
//                           timeoutMs?, tsFiles?}
// jobId is a client-generated UUID idempotency key: the worker dedupes
// repeats (in-flight or finished, 10min TTL) so a retry can never
// double-execute a script.
//   -> {exitCode, stdout, stderr, stdoutCapped, stderrCapped,
//       durationMs, timedOut?, command?, errorCode?}
// Built artifacts (dist/) are NOT returned in v1: every caller
// (verifyProjectBuildAndTests, run_build/run_tests tools, compile/lint)
// consumes diagnostics only; preview serves from API-side disk.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  noteInvalidWorkerUrl,
  probeWorkerHealth,
  recordWorkerFailure,
  recordWorkerSuccess,
  validateWorkerUrl,
  workerCircuitOpenMs,
} from './workerClient.ts';

export type VerifyKind = 'tsc' | 'build' | 'test' | 'script';

export interface VerifyFilePayload {
  path: string;
  contentB64: string;
}

export interface VerifyJob {
  /** Client-generated UUID idempotency key (dedupe, H4). */
  jobId?: string;
  kind: VerifyKind;
  files: VerifyFilePayload[];
  /** kind==='script': package.json script name. */
  script?: string;
  timeoutMs?: number;
  /** kind==='tsc' without tsconfig.json: project-relative files to check. */
  tsFiles?: string[];
}

export interface VerifyResult {
  /** Process exit code; -1 when the command never ran / was killed. */
  exitCode: number;
  stdout: string;
  stderr: string;
  /** Aliases named in the design doc; identical to stdout/stderr. */
  stdoutCapped: string;
  stderrCapped: string;
  durationMs: number;
  timedOut?: boolean;
  command?: string;
  /** Deps provenance (P13): copy/install/none + toolchain versions used. */
  deps?: string;
  /** True when a keys-only stub .env was shipped instead of real values. */
  envStubbed?: boolean;
  /**
   * Machine-readable refusal the API side treats as "fall back to local"
   * (INSTALL_FAILED / RUNNER_UNAVAILABLE / BUSY) or mirrors locally
   * (TSCONFIG_OUTSIDE). A genuine script/tsc failure has no errorCode.
   */
  errorCode?: string;
}

export const VERIFY_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
export const VERIFY_MAX_FILES = 2000;
export const VERIFY_OUTPUT_CAP_BYTES = 256 * 1024;
export const VERIFY_WAKE_BUDGET_MS = 75_000;
const VERIFY_INSTALL_TIMEOUT_MS = 120_000;
const VERIFY_MAX_QUEUE = 8;
/** H3: retained payload bytes (queued + running, base64 strings as held
 * in memory) cap. One max-size job is ~43MB of base64, so this admits
 * one large job plus small ones — never 8 large payloads on 512MB. */
export const VERIFY_QUEUE_BYTE_BUDGET = 64 * 1024 * 1024;
export const VERIFY_DEDUPE_TTL_MS = 10 * 60_000;
const VERIFY_RESPONSE_CAP_BYTES = 1024 * 1024;
const SCRIPT_NAME_MAX = 64;

const DEFAULT_TIMEOUT_MS: Record<VerifyKind, number> = {
  tsc: 30_000,
  build: 180_000,
  test: 120_000,
  script: 120_000,
};

export class VerifyValidationError extends Error {
  readonly code = 'VERIFY_VALIDATION';
}
export class VerifyBusyError extends Error {
  readonly code = 'BUSY';
}
export class VerifyAbortedError extends Error {
  readonly code = 'ABORTED';
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Validate one payload path. Returns the normalized relative path. */
export function validateVerifyPath(p: unknown): string {
  if (typeof p !== 'string' || p.length === 0 || p.length > 1024) {
    throw new VerifyValidationError(`invalid file path: ${String(p).slice(0, 80)}`);
  }
  if (p.includes('\0') || p.includes('\\')) {
    throw new VerifyValidationError(`invalid file path (NUL/backslash): ${p.slice(0, 80)}`);
  }
  if (path.posix.isAbsolute(p) || /^[A-Za-z]:/.test(p)) {
    throw new VerifyValidationError(`absolute file path rejected: ${p.slice(0, 80)}`);
  }
  const segments = p.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new VerifyValidationError(`path traversal rejected: ${p.slice(0, 80)}`);
    }
  }
  // Payload must never plant dependencies or VCS internals: the worker
  // supplies node_modules itself (per-job copy or fresh install), and a
  // payload node_modules/.bin could shadow the real runner bins.
  // Any depth: nested node_modules/.git surprise npm workspaces.
  if (segments.includes('node_modules') || segments.includes('.git')) {
    throw new VerifyValidationError(`payload path under node_modules/.git rejected: ${p.slice(0, 80)}`);
  }
  return segments.join('/');
}

const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/** Secret-bearing basenames that must never ship to / be accepted by the
 * worker (M4). .env.example is documentation and stays allowed; a
 * keys-only stub .env (empty values, P13) is allowed worker-side. */
export function isSecretFileName(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower === '.env.example') return false;
  if (/^\.env($|\.)/.test(lower)) return true;
  if (lower === '.npmrc' || lower === '.netrc' || lower === '.envrc') return true;
  if (lower.endsWith('.pem') || lower.endsWith('.key')) return true;
  if (lower.endsWith('.p12') || lower.endsWith('.pfx')) return true;
  if (/^id_(rsa|ed25519|ecdsa|dsa)/.test(lower)) return true;
  if (/^credentials.*\.json$/.test(lower)) return true;
  return false;
}

/** A stub .env carries key names with EMPTY values only — no secret can
 * ride in it, so the worker may accept it despite the .env denylist. */
function isKeysOnlyEnvStub(contentB64: string): boolean {
  const text = Buffer.from(contentB64, 'base64').toString('utf8');
  if (text.length > 64 * 1024) return false;
  return text.split(/\r?\n/).every((line) => {
    const t = line.trim();
    return t === '' || t.startsWith('#') || /^[A-Za-z_][A-Za-z0-9_]*=$/.test(t);
  });
}

const DEP_NAME_RE = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

/** M2: only registry version specs may reach `npm install` on the
 * worker. file:/link:/git+/http-tarball specs are SSRF / local-path
 * reads from the worker's network position — reject before install;
 * the API side then falls back to local (parity for exotic projects). */
export function assertRegistryDepSpecs(pkgJsonText: string): void {
  let parsed: unknown;
  try { parsed = JSON.parse(pkgJsonText) as unknown; } catch { return; }
  if (!isRecord(parsed)) return;
  for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    if (!isRecord(parsed[section])) continue;
    for (const [name, spec] of Object.entries(parsed[section])) {
      if (typeof spec !== 'string') continue;
      const v = spec.trim();
      // npm: alias to a registry package is a registry fetch; check inner.
      const inner = v.startsWith('npm:') ? v.slice(4) : v;
      if (
        /^(file:|link:|portal:|git\+|git:|github:|gitlab:|bitbucket:|https?:|ftp:|\.\.?\/|\/|~\/)/i.test(inner) ||
        inner.includes('://')
      ) {
        throw new VerifyValidationError(
          `non-registry dependency spec rejected (${name}: ${v.slice(0, 60)}) — local fallback`,
        );
      }
    }
  }
}

/** Validate a whole job (caps + paths + base64). Throws VerifyValidationError. */
export function validateVerifyJob(job: unknown): Required<Pick<VerifyJob, 'kind' | 'files'>> & VerifyJob {
  if (!isRecord(job)) throw new VerifyValidationError('verify job must be an object');
  const kind = job.kind;
  if (kind !== 'tsc' && kind !== 'build' && kind !== 'test' && kind !== 'script') {
    throw new VerifyValidationError(`unknown verify kind: ${String(kind).slice(0, 40)}`);
  }
  if (!Array.isArray(job.files)) throw new VerifyValidationError('verify job files must be an array');
  if (job.files.length > VERIFY_MAX_FILES) {
    throw new VerifyValidationError(`too many files: ${String(job.files.length)} > ${String(VERIFY_MAX_FILES)}`);
  }
  let jobId: string | undefined;
  if (job.jobId !== undefined) {
    if (typeof job.jobId !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(job.jobId)) {
      throw new VerifyValidationError('invalid jobId (idempotency key)');
    }
    jobId = job.jobId;
  }
  if (kind === 'script') {
    if (
      typeof job.script !== 'string' ||
      job.script.length === 0 ||
      job.script.length > SCRIPT_NAME_MAX ||
      !/^[A-Za-z0-9:_-]+$/.test(job.script)
    ) {
      throw new VerifyValidationError(`invalid script name: ${String(job.script).slice(0, 40)}`);
    }
  }
  const seen = new Set<string>();
  let total = 0;
  const files: VerifyFilePayload[] = [];
  // Per-string length pre-check bound: a single file can never decode
  // past the total cap, so reject before running B64_RE over megabytes.
  const maxB64Len = Math.ceil(VERIFY_MAX_TOTAL_BYTES / 3) * 4 + 4;
  for (const entry of job.files) {
    if (!isRecord(entry)) throw new VerifyValidationError('file entry must be an object');
    const rel = validateVerifyPath(entry.path);
    if (seen.has(rel)) throw new VerifyValidationError(`duplicate file path: ${rel}`);
    seen.add(rel);
    const b64 = entry.contentB64;
    if (typeof b64 !== 'string' || b64.length > maxB64Len) {
      throw new VerifyValidationError(`invalid/oversized base64 content for ${rel}`);
    }
    // Cumulative decoded-size estimate BEFORE the regex (H3).
    const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
    total += Math.floor(b64.length / 4) * 3 - padding;
    if (total > VERIFY_MAX_TOTAL_BYTES) {
      throw new VerifyValidationError(`payload too large: > ${String(VERIFY_MAX_TOTAL_BYTES)} bytes decoded`);
    }
    if (b64.length % 4 !== 0 || !B64_RE.test(b64)) {
      throw new VerifyValidationError(`invalid base64 content for ${rel}`);
    }
    // Defense in depth (M4): even if collect regresses, secret files
    // are refused worker-side. Only a keys-only stub .env passes.
    const base = rel.split('/').pop() ?? rel;
    if (isSecretFileName(base) && !(base === '.env' && isKeysOnlyEnvStub(b64))) {
      throw new VerifyValidationError(`secret file rejected in payload: ${rel}`);
    }
    files.push({ path: rel, contentB64: b64 });
  }
  // File/dir conflicts (a and a/b) are a validation error, not a 500.
  for (const rel of seen) {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      if (seen.has(parts.slice(0, i).join('/'))) {
        throw new VerifyValidationError(`file/dir conflict in payload: ${rel}`);
      }
    }
  }
  // M2: non-registry dep specs rejected before any install.
  const pkgEntry = files.find((f) => f.path === 'package.json');
  if (pkgEntry) {
    assertRegistryDepSpecs(Buffer.from(pkgEntry.contentB64, 'base64').toString('utf8'));
  }
  const lockEntry = files.find((f) => f.path === 'package-lock.json');
  if (lockEntry && lockEntry.contentB64.length <= 16 * 1024 * 1024) {
    const lockText = Buffer.from(lockEntry.contentB64, 'base64').toString('utf8');
    if (/"resolved"\s*:\s*"(?:file:|link:|git\+|http:\/\/)/.test(lockText)) {
      throw new VerifyValidationError('non-registry resolved URL in package-lock.json — local fallback');
    }
  }
  const tsFiles: string[] = [];
  if (job.tsFiles !== undefined) {
    if (!Array.isArray(job.tsFiles) || job.tsFiles.length > VERIFY_MAX_FILES) {
      throw new VerifyValidationError('tsFiles must be an array within the file cap');
    }
    for (const f of job.tsFiles) {
      const rel = validateVerifyPath(f);
      // M3 flag injection: tsFiles land in tsc argv — a leading '-'
      // segment is a flag, never a file. (Inner also prefixes './'.)
      if (rel.split('/')[0]?.startsWith('-')) {
        throw new VerifyValidationError(`tsFile flag injection rejected: ${rel.slice(0, 80)}`);
      }
      tsFiles.push(rel);
    }
  }
  const timeoutMs =
    typeof job.timeoutMs === 'number' && Number.isFinite(job.timeoutMs)
      ? Math.min(300_000, Math.max(1_000, Math.floor(job.timeoutMs)))
      : DEFAULT_TIMEOUT_MS[kind];
  return {
    ...(jobId ? { jobId } : {}),
    kind,
    files,
    ...(typeof job.script === 'string' ? { script: job.script } : {}),
    ...(tsFiles.length > 0 ? { tsFiles } : {}),
    timeoutMs,
  };
}

/** Scrubbed child env: allowlist only — the worker holds no secrets, and
 * generated code must not inherit whatever the platform injected. */
function scrubbedEnv(tmpDir: string): Record<string, string> {
  const env: Record<string, string> = {};
  // HOME is NOT passed through (H2): the worker's real HOME may hold
  // ~/.npmrc tokens / git credential helpers. Children get the tmp job
  // dir as HOME. NOTE: same-UID /proc/<parent>/environ secret exposure
  // cannot be fixed here — that is bootstrap/sandbox scope (different
  // UID / private /proc) or an explicit owner waiver; env scrubbing
  // alone must not be claimed as secret isolation.
  for (const key of ['PATH', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ', 'SystemRoot', 'windir']) {
    const v = process.env[key];
    if (v) env[key] = v;
  }
  env.HOME = tmpDir;
  env.XDG_CACHE_HOME = path.join(tmpDir, '.cache');
  env.npm_config_userconfig = path.join(tmpDir, '.npmrc-empty-user');
  env.npm_config_globalconfig = path.join(tmpDir, '.npmrc-empty-global');
  // Ignore any payload/project .npmrc registry (M2 SSRF): env config
  // outranks project config in npm precedence.
  env.npm_config_registry = 'https://registry.npmjs.org/';
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.GIT_TERMINAL_PROMPT = '0';
  env.CI = 'true';
  env.NO_COLOR = '1';
  // tsc on this repo is the native (Go) binary: NODE_OPTIONS cannot cap
  // it, GOMEMLIMIT can (R04: 128MiB bound, no measured slowdown).
  env.GOMEMLIMIT = '128MiB';
  // Bound node children (vite/vitest/npm) below the worker's own heap.
  env.NODE_OPTIONS = '--max-old-space-size=128 --max-semi-space-size=8';
  env.npm_config_cache = path.join(tmpDir, '.npm-cache');
  env.npm_config_update_notifier = 'false';
  env.npm_config_fund = 'false';
  env.npm_config_audit = 'false';
  return env;
}

/** The worker's own node_modules (repo root in dev/tsx, parent of
 * dist-server/ in the bundled build, cwd as last resort). */
export function findWorkerNodeModules(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, '..', '..', 'node_modules'),
    path.join(here, '..', 'node_modules'),
    path.join(process.cwd(), 'node_modules'),
  ];
  for (const c of candidates) {
    try {
      if (fsSync.statSync(path.join(c, '.bin', 'tsc')).isFile()) return c;
    } catch { /* next candidate */ }
  }
  return null;
}

interface RunOutcome {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted?: boolean;
  spawnError?: string;
}

/** Cap accumulated output keeping head+tail (diagnostics live at both). */
function capOutput(text: string): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= VERIFY_OUTPUT_CAP_BYTES) return text;
  const half = Math.floor(VERIFY_OUTPUT_CAP_BYTES / 2);
  const head = buf.subarray(0, half).toString('utf8');
  const tail = buf.subarray(buf.length - half).toString('utf8');
  return `${head}\n...[output truncated at ${String(VERIFY_OUTPUT_CAP_BYTES)} bytes]...\n${tail}`;
}

/** Spawn detached (own process group) so a timeout kills the whole tree
 * — npm -> sh -> vite/vitest workers included (R04: local execFile
 * timeout orphans grandchildren). */
function runCommand(
  command: string,
  argv: string[],
  cwd: string,
  timeoutMs: number,
  env: Record<string, string>,
  signal?: AbortSignal,
): Promise<RunOutcome> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;
    const child = spawn(command, argv, {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const append = (current: string, chunk: Buffer): string => {
      const next = current + chunk.toString('utf8');
      // Trim the middle incrementally so a spewing child cannot grow
      // worker memory past ~2x the cap before we cap at the end.
      if (next.length > VERIFY_OUTPUT_CAP_BYTES * 2) {
        const half = Math.floor(VERIFY_OUTPUT_CAP_BYTES / 2);
        return next.slice(0, half) + next.slice(-half);
      }
      return next;
    };
    child.stdout?.on('data', (c: Buffer) => { stdout = append(stdout, c); });
    child.stderr?.on('data', (c: Buffer) => { stderr = append(stderr, c); });
    const killGroup = (signal: NodeJS.Signals): void => {
      try {
        if (child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        try { child.kill(signal); } catch { /* already gone */ }
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup('SIGTERM');
      setTimeout(() => killGroup('SIGKILL'), 3_000).unref();
    }, timeoutMs);
    // Abort propagation (H4): client disconnect kills the running tree.
    const onAbort = (): void => {
      aborted = true;
      killGroup('SIGTERM');
      setTimeout(() => killGroup('SIGKILL'), 3_000).unref();
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    const finish = (outcome: RunOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ ...outcome, stdout: capOutput(outcome.stdout), stderr: capOutput(outcome.stderr) });
    };
    child.on('error', (err) => {
      finish({ exitCode: -1, stdout, stderr: stderr || err.message, timedOut, aborted, spawnError: err.message });
    });
    child.on('close', (code) => {
      // Reap any group members the main child left behind (M1 partial:
      // a setsid/daemon escape still needs a sandbox to close fully).
      killGroup('SIGTERM');
      finish({ exitCode: timedOut || aborted ? -1 : (code ?? -1), stdout, stderr, timedOut, aborted });
    });
  });
}

interface ResultMeta {
  deps?: string;
  envStubbed?: boolean;
}

function resultFrom(
  outcome: RunOutcome,
  startedAt: number,
  command: string,
  errorCode?: string,
  meta?: ResultMeta,
): VerifyResult {
  return {
    exitCode: outcome.exitCode,
    stdout: outcome.stdout,
    stderr: outcome.stderr,
    stdoutCapped: outcome.stdout,
    stderrCapped: outcome.stderr,
    durationMs: Date.now() - startedAt,
    ...(outcome.timedOut ? { timedOut: true } : {}),
    command,
    ...(meta?.deps ? { deps: meta.deps } : {}),
    ...(meta?.envStubbed ? { envStubbed: true } : {}),
    ...(errorCode ? { errorCode } : {}),
  };
}

function refusal(startedAt: number, message: string, errorCode: string, meta?: ResultMeta): VerifyResult {
  return {
    exitCode: -1,
    stdout: '',
    stderr: message,
    stdoutCapped: '',
    stderrCapped: message,
    durationMs: Date.now() - startedAt,
    ...(meta?.deps ? { deps: meta.deps } : {}),
    ...(meta?.envStubbed ? { envStubbed: true } : {}),
    errorCode,
  };
}

/** tsconfig inputs pointing outside the payload are refused, mirroring
 * the local findTsconfigOutsideInputs containment (worker tmp isolation
 * already prevents reading API files; this also stops the worker's own
 * tree leaking into diagnostics). */
function tsconfigOutsideRefusal(files: VerifyFilePayload[]): string | null {
  for (const f of files) {
    if (!/(^|\/)tsconfig(\.[^/]+)?\.json$/.test(f.path)) continue;
    const text = Buffer.from(f.contentB64, 'base64').toString('utf8');
    let parsed: unknown = null;
    try { parsed = JSON.parse(text) as unknown; } catch { /* regex fallback below */ }
    const check = (value: unknown): boolean => {
      if (typeof value === 'string') {
        return path.posix.isAbsolute(value) || value.split('/').includes('..');
      }
      if (Array.isArray(value)) return value.some(check);
      if (isRecord(value)) return Object.values(value).some(check);
      return false;
    };
    if (isRecord(parsed)) {
      for (const key of ['extends', 'files', 'include', 'references']) {
        if (check(parsed[key])) return `${f.path}: "${key}" points outside the project — refused`;
      }
      const opts = isRecord(parsed.compilerOptions) ? parsed.compilerOptions : null;
      if (opts) {
        for (const key of ['paths', 'baseUrl', 'typeRoots', 'rootDirs']) {
          if (check(opts[key])) return `${f.path}: "${key}" points outside the project — refused`;
        }
      }
    } else if (/"(?:extends|files|include|references|paths|baseUrl|typeRoots|rootDirs)"\s*:\s*(?:\[[^\]]*)?(?:\{[^}]*)?"[^"]*(?:\.\.\/|\/)/.test(text)) {
      return `${f.path}: config points outside the project — refused`;
    }
  }
  return null;
}

interface PkgInfo {
  scripts: Record<string, string>;
  declared: string[];
  /** Declared name -> version range (P13 toolchain gate). */
  ranges: Record<string, string>;
  devDeps: Record<string, unknown>;
}

function readPkg(files: VerifyFilePayload[]): PkgInfo | null {
  const entry = files.find((f) => f.path === 'package.json');
  if (!entry) return null;
  try {
    const parsed = JSON.parse(Buffer.from(entry.contentB64, 'base64').toString('utf8')) as unknown;
    if (!isRecord(parsed)) return null;
    const scripts: Record<string, string> = {};
    if (isRecord(parsed.scripts)) {
      for (const [k, v] of Object.entries(parsed.scripts)) {
        if (typeof v === 'string') scripts[k] = v;
      }
    }
    const declared: string[] = [];
    const ranges: Record<string, string> = {};
    for (const section of ['dependencies', 'devDependencies']) {
      if (!isRecord(parsed[section])) continue;
      for (const [name, spec] of Object.entries(parsed[section])) {
        declared.push(name);
        if (typeof spec === 'string') ranges[name] = spec;
      }
    }
    return {
      scripts,
      declared,
      ranges,
      devDeps: isRecord(parsed.devDependencies) ? parsed.devDependencies : {},
    };
  } catch {
    return null;
  }
}

// --- P13 toolchain range gate -------------------------------------------
// Name-only coverage silently verified against the worker's toolchain
// majors (declared TS ^5.9 / vite ^6 vs worker TS 6 / vite 8). For
// toolchain packages the worker version must satisfy the declared
// range, else fail closed to a real install. Ordinary libraries stay
// name-only (minor drift rarely flips a verdict).
const TOOLCHAIN_PACKAGES = new Set([
  'vite', 'typescript', '@vitejs/plugin-react', 'tailwindcss',
  '@tailwindcss/vite', 'react', 'react-dom', 'vitest', 'jest',
]);

function parseVersion(v: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(v.trim());
  if (!m) return null;
  if (m[4]) return null; // prerelease: fail closed
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}
function cmpVer(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

/** Minimal range checker for scaffold shapes (^ ~ >= <= > < = exact
 * x/*, space-AND, npm: alias). Anything else (||, hyphen, dist-tags,
 * prereleases) returns false — fail closed to install. */
export function toolchainRangeSatisfied(range: string, version: string): boolean {
  const ver = parseVersion(version);
  if (!ver) return false;
  let r = range.trim();
  if (r.startsWith('npm:')) {
    const inner = r.slice(4);
    const at = inner.lastIndexOf('@');
    if (at <= 0) return false;
    r = inner.slice(at + 1).trim();
  }
  if (r === '*' || r.toLowerCase() === 'x') return true;
  if (r === '') return false;
  if (r.includes('||') || /\s-\s/.test(r)) return false;
  for (const part of r.split(/\s+/).filter(Boolean)) {
    const m = /^(\^|~|>=|<=|>|<|=)?v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?$/.exec(part);
    if (!m) return false;
    const op = m[1] ?? '=';
    const wild = (x: string | undefined): boolean => x === undefined || x === 'x' || x === 'X' || x === '*';
    if (wild(m[2])) continue;
    const major = Number(m[2]);
    const minor = wild(m[3]) ? null : Number(m[3]);
    const patch = wild(m[4]) ? null : Number(m[4]);
    const base: [number, number, number] = [major, minor ?? 0, patch ?? 0];
    const c = cmpVer(ver, base);
    if (op === '^') {
      // ^0.x pins minor, ^0.0.x pins patch (semver caret rules).
      if (c < 0) return false;
      if (major > 0 && ver[0] !== major) return false;
      if (major === 0 && minor !== null && minor > 0 && (ver[0] !== 0 || ver[1] !== minor)) return false;
      if (major === 0 && minor === 0 && patch !== null && cmpVer(ver, base) !== 0) return false;
    } else if (op === '~') {
      if (c < 0 || ver[0] !== major) return false;
      if (minor !== null && ver[1] !== minor) return false;
    } else if (op === '>=') { if (c < 0) return false; }
    else if (op === '<=') { if (c > 0) return false; }
    else if (op === '>') { if (c <= 0) return false; }
    else if (op === '<') { if (c >= 0) return false; }
    else { // exact / wildcard
      if (ver[0] !== major) return false;
      if (minor !== null && ver[1] !== minor) return false;
      if (patch !== null && ver[2] !== patch) return false;
    }
  }
  return true;
}

const workerVersionCache = new Map<string, string | null>();
function workerPkgVersion(workerNM: string, name: string): string | null {
  const key = `${workerNM}\0${name}`;
  const cached = workerVersionCache.get(key);
  if (cached !== undefined) return cached;
  let version: string | null = null;
  try {
    const parsed = JSON.parse(
      fsSync.readFileSync(path.join(workerNM, ...name.split('/'), 'package.json'), 'utf8'),
    ) as unknown;
    if (isRecord(parsed) && typeof parsed.version === 'string') version = parsed.version;
  } catch { /* missing */ }
  workerVersionCache.set(key, version);
  return version;
}

// --- H1 per-job dependency copy -----------------------------------------
// The old writable symlink into the worker's shared node_modules let
// generated code poison .bin/packages for every later tenant. A full
// node_modules copy is ~645 packages (MCP servers etc.) — far too slow
// per job. Instead copy only the closure actually needed: declared
// deps + toolchain seeds, BFS over dependencies/optionalDependencies
// (wrong-platform optionals filtered by os/cpu), dereferencing
// symlinks so no copied file points back into the shared tree.
// .bin entries are symlinks INTO the tmp copy, so writes through them
// land in the copy. Measured closure for the scaffold toolchain is
// tens of MB after platform filtering (vs 154MB unfiltered / full
// tree far larger); copy cost is reported in deps provenance.
interface CopyStats { packages: number; copyMs: number }

function platformMatches(pkg: Record<string, unknown>): boolean {
  const osList = pkg.os;
  if (Array.isArray(osList) && osList.length > 0) {
    const ok = osList.some((o) =>
      typeof o === 'string' && (o === process.platform || (o.startsWith('!') && o.slice(1) !== process.platform)));
    const negOnly = osList.every((o) => typeof o === 'string' && o.startsWith('!'));
    if (!ok && !negOnly) return false;
    if (osList.includes(`!${process.platform}`)) return false;
  }
  const cpuList = pkg.cpu;
  if (Array.isArray(cpuList) && cpuList.length > 0) {
    if (cpuList.includes(`!${process.arch}`)) return false;
    const positives = cpuList.filter((c) => typeof c === 'string' && !c.startsWith('!'));
    if (positives.length > 0 && !positives.includes(process.arch)) return false;
  }
  return true;
}

/** Copy one package dereferencing symlinks. `cp -aL` is ~20x faster
 * than fs.cp on latency-bound filesystems (measured 11.3s -> ~1s for
 * the tsc seed closure in-sandbox); fs.cp is the portable fallback. */
async function copyPackage(src: string, dest: string): Promise<void> {
  await fs.mkdir(path.dirname(dest), { recursive: true });
  if (process.platform !== 'win32') {
    const ok = await new Promise<boolean>((resolve) => {
      const child = spawn('cp', ['-aL', src, dest], { stdio: 'ignore' });
      child.on('error', () => resolve(false));
      child.on('close', (code) => resolve(code === 0));
    });
    if (ok) return;
    await fs.rm(dest, { recursive: true, force: true }).catch(() => undefined);
  }
  await fs.cp(src, dest, { recursive: true, dereference: true, force: false, errorOnExist: false });
}

async function copyDepsClosure(
  tmpDir: string,
  workerNM: string,
  seeds: string[],
): Promise<CopyStats> {
  const started = Date.now();
  const destNM = path.join(tmpDir, 'node_modules');
  await fs.mkdir(path.join(destNM, '.bin'), { recursive: true });
  // Phase 1: resolve the closure graph (package.json reads only).
  interface Planned { name: string; src: string; dest: string; pkgJson: Record<string, unknown> }
  const planned: Planned[] = [];
  const copied = new Map<string, string>(); // name -> version (top level)
  const queue: Array<{ name: string; parentDest: string | null }> =
    seeds.map((name) => ({ name, parentDest: null }));
  while (queue.length > 0) {
    const { name, parentDest } = queue.shift() as { name: string; parentDest: string | null };
    if (!DEP_NAME_RE.test(name)) continue;
    const candidates = parentDest
      ? [path.join(parentDest, 'node_modules', ...name.split('/')), path.join(workerNM, ...name.split('/'))]
      : [path.join(workerNM, ...name.split('/'))];
    let src: string | null = null;
    let pkgJson: Record<string, unknown> | null = null;
    for (const cand of candidates) {
      try {
        const parsed = JSON.parse(await fs.readFile(path.join(cand, 'package.json'), 'utf8')) as unknown;
        if (isRecord(parsed)) { src = cand; pkgJson = parsed; break; }
      } catch { /* next */ }
    }
    if (!src || !pkgJson) continue;
    const version = typeof pkgJson.version === 'string' ? pkgJson.version : '';
    const topDest = path.join(destNM, ...name.split('/'));
    let dest: string;
    if (!copied.has(name)) {
      dest = topDest;
      copied.set(name, version);
      if (fsSync.existsSync(dest)) continue; // install path already put it there
    } else if (copied.get(name) === version) {
      continue;
    } else if (parentDest) {
      dest = path.join(parentDest, 'node_modules', ...name.split('/'));
      if (fsSync.existsSync(dest) || planned.some((pl) => pl.dest === dest)) continue;
    } else {
      continue;
    }
    planned.push({ name, src, dest, pkgJson });
    for (const section of ['dependencies', 'optionalDependencies']) {
      if (!isRecord(pkgJson[section])) continue;
      for (const depName of Object.keys(pkgJson[section])) {
        if (section === 'optionalDependencies') {
          try {
            const depPkg = JSON.parse(
              await fs.readFile(path.join(workerNM, ...depName.split('/'), 'package.json'), 'utf8'),
            ) as unknown;
            if (isRecord(depPkg) && !platformMatches(depPkg)) continue;
          } catch { continue; }
        }
        queue.push({ name: depName, parentDest: dest });
      }
    }
  }
  // Phase 2: copy packages with bounded parallelism.
  let cursor = 0;
  const workers = Array.from({ length: Math.min(4, planned.length) }, async () => {
    while (cursor < planned.length) {
      const item = planned[cursor];
      cursor += 1;
      await copyPackage(item.src, item.dest);
    }
  });
  await Promise.all(workers);
  // Phase 3: .bin links point into the tmp copy only.
  for (const item of planned) {
    if (item.dest !== path.join(destNM, ...item.name.split('/'))) continue;
    const binField = item.pkgJson.bin;
    const bins: Record<string, string> = {};
    if (typeof binField === 'string') bins[item.name.split('/').pop() ?? item.name] = binField;
    else if (isRecord(binField)) {
      for (const [k, v] of Object.entries(binField)) if (typeof v === 'string') bins[k] = v;
    }
    for (const [binName, binRel] of Object.entries(bins)) {
      if (!/^[A-Za-z0-9._-]+$/.test(binName)) continue;
      const target = path.join(item.dest, binRel);
      const link = path.join(destNM, '.bin', binName);
      try {
        await fs.chmod(target, 0o755).catch(() => undefined);
        await fs.symlink(path.relative(path.dirname(link), target), link);
      } catch { /* bin already linked */ }
    }
  }
  return { packages: planned.length, copyMs: Date.now() - started };
}

interface DepsOutcome {
  error: VerifyResult | null;
  provenance: string;
}

/**
 * Make dependencies available in the tmp project. Copy path (H1) when
 * the worker tree covers every declared dep AND toolchain ranges are
 * satisfied (P13); otherwise a real `npm install --ignore-scripts`
 * (payload .npmrc ignored via env, registry forced, dep specs already
 * validated) with a --legacy-peer-deps retry on ERESOLVE (local
 * parity). Install failure returns an error result -> local fallback.
 */
async function ensureWorkerDeps(
  tmpDir: string,
  pkg: PkgInfo | null,
  env: Record<string, string>,
  startedAt: number,
  kind: VerifyKind,
  scriptText: string,
  signal?: AbortSignal,
): Promise<DepsOutcome> {
  const workerNM = findWorkerNodeModules();
  const declared = (pkg?.declared ?? []).filter((n) => DEP_NAME_RE.test(n));
  const ranges = pkg?.ranges ?? {};
  const toolchainVersions: string[] = [];
  let covered = workerNM !== null;
  if (workerNM) {
    for (const name of declared) {
      const version = workerPkgVersion(workerNM, name);
      if (version === null) { covered = false; break; }
      if (TOOLCHAIN_PACKAGES.has(name)) {
        toolchainVersions.push(`${name}@${version}`);
        const range = ranges[name];
        if (range !== undefined && !toolchainRangeSatisfied(range, version)) {
          covered = false; // skew: fail closed to install (P13)
          break;
        }
      }
    }
  }
  // Seeds beyond declared: tsc bin + types always (tsc kind and
  // `tsc && vite build` scripts), vite/tailwind when the script uses
  // them but the project forgot to declare them (old symlink parity).
  const seeds = new Set<string>(declared);
  // tsc seeds only when tsc will actually run (kind or script shape):
  // copying the TS closure for a plain `node -e` script is pure waste.
  if (kind === 'tsc' || /\btsc\b/.test(scriptText)) {
    for (const extra of ['typescript', '@typescript/native', '@types/node', '@types/react', '@types/react-dom']) {
      seeds.add(extra);
    }
  }
  if (kind === 'build' || /\bvite\b/.test(scriptText)) {
    for (const extra of ['vite', '@vitejs/plugin-react', 'tailwindcss', '@tailwindcss/vite']) seeds.add(extra);
  }
  if (covered && workerNM) {
    const presentSeeds = [...seeds].filter((n) => workerPkgVersion(workerNM, n) !== null);
    try {
      const stats = await copyDepsClosure(tmpDir, workerNM, presentSeeds);
      const prov = `copy(${String(stats.packages)}pkgs,${String(stats.copyMs)}ms)` +
        (toolchainVersions.length > 0 ? ` ${toolchainVersions.join(' ')}` : '');
      return { error: null, provenance: prov };
    } catch {
      // Copy failed: fall through to install / no-deps handling.
      await fs.rm(path.join(tmpDir, 'node_modules'), { recursive: true, force: true }).catch(() => undefined);
    }
  }
  if (declared.length === 0) {
    if (workerNM) {
      const presentSeeds = [...seeds].filter((n) => workerPkgVersion(workerNM, n) !== null);
      try {
        const stats = await copyDepsClosure(tmpDir, workerNM, presentSeeds);
        return { error: null, provenance: `copy(${String(stats.packages)}pkgs,${String(stats.copyMs)}ms)` };
      } catch { /* bins will be missing -> RUNNER_UNAVAILABLE */ }
    }
    return { error: null, provenance: 'none' };
  }
  const installArgs = ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', tmpDir];
  let install = await runCommand('npm', installArgs, tmpDir, VERIFY_INSTALL_TIMEOUT_MS, env, signal);
  if (install.exitCode !== 0 && !install.aborted && /ERESOLVE|peer dep/i.test(install.stdout + install.stderr)) {
    install = await runCommand(
      'npm', [...installArgs, '--legacy-peer-deps'], tmpDir, VERIFY_INSTALL_TIMEOUT_MS, env, signal,
    );
  }
  if (install.aborted) {
    return {
      error: resultFrom({ ...install, exitCode: -1 }, startedAt, 'npm install --ignore-scripts', 'ABORTED', { deps: 'install' }),
      provenance: 'install',
    };
  }
  if (install.exitCode !== 0) {
    return {
      error: resultFrom({ ...install, exitCode: -1 }, startedAt, 'npm install --ignore-scripts', 'INSTALL_FAILED', { deps: 'install' }),
      provenance: 'install',
    };
  }
  // Installed tree may lack the tsc bin/types seeds (not declared):
  // copy just those missing packages in (skipExisting in closure).
  if (workerNM) {
    const seedOnly = [...seeds].filter((n) => !declared.includes(n) && workerPkgVersion(workerNM, n) !== null);
    await copyDepsClosure(tmpDir, workerNM, seedOnly).catch(() => undefined);
  }
  const prov = 'install' + (toolchainVersions.length > 0 ? ` (skew-gate: ${toolchainVersions.join(' ')})` : '');
  return { error: null, provenance: prov };
}

function scriptExtraArgs(script: string, runner: string): string[] {
  const tokens = script.split(/\s+/).filter(Boolean);
  const idx = tokens.findIndex(
    (t) => t === runner || t.endsWith(`/${runner}`) || t === `${runner}.cmd` || t === `${runner}.exe`,
  );
  if (idx < 0) return [];
  return tokens.slice(idx + 1).filter((t) => !/^(--watch|--watchAll)$/.test(t));
}

interface PlannedRun {
  steps: Array<{ command: string; argv: string[] }>;
  label: string;
}

/** Resolve build/test/script to direct bins where the shape is known
 * (saves the ~70MB npm parent, R04), else `npm run <name> --` exactly
 * like the local runner. Returns a refusal result for watch mode /
 * missing script / missing runner. */
function planScriptRun(
  kind: VerifyKind,
  scriptName: string,
  pkg: PkgInfo | null,
  tmpDir: string,
  startedAt: number,
): PlannedRun | VerifyResult {
  const scripts = pkg?.scripts ?? {};
  const script = scripts[scriptName] ?? '';
  const localBin = (name: string): string | null => {
    const bin = path.join(tmpDir, 'node_modules', '.bin', name);
    try {
      return fsSync.statSync(bin).isFile() ? bin : null;
    } catch {
      return null;
    }
  };
  const npmRun: PlannedRun = {
    steps: [{ command: 'npm', argv: ['run', scriptName, '--'] }],
    label: `npm run ${scriptName} --`,
  };
  if (!script) {
    if (kind === 'build' && typeof pkg?.devDeps.vite === 'string') {
      const bin = localBin('vite');
      if (bin) return { steps: [{ command: bin, argv: ['build'] }], label: 'vite build (local bin)' };
      return refusal(startedAt, 'vite is a devDependency but no local vite binary was found after install.', 'RUNNER_UNAVAILABLE');
    }
    return refusal(startedAt, `No "${scriptName}" script in package.json — nothing to run.`, 'NO_SCRIPT');
  }
  if (/(?:^|\s)--watch(All)?\b/.test(script) && !/\bvitest\b/.test(script)) {
    return refusal(
      startedAt,
      `Cannot run ${scriptName} — the script uses --watch mode, which never exits. Remove --watch from the script, then retry.`,
      'NO_RUNNER',
    );
  }
  const hasPrePost = Boolean(scripts[`pre${scriptName}`] || scripts[`post${scriptName}`]);
  if (!hasPrePost) {
    // Known plain shapes run their bins directly, sequentially.
    const parts = script.split('&&').map((s) => s.trim());
    const steps: PlannedRun['steps'] = [];
    let known = parts.length > 0;
    for (const part of parts) {
      const tscMatch = /^tsc(\s+(--noEmit|-b))?$/.exec(part);
      if (tscMatch) {
        const bin = localBin('tsc');
        if (!bin) { known = false; break; }
        steps.push({ command: bin, argv: tscMatch[2] ? [tscMatch[2]] : ['--noEmit'] });
        continue;
      }
      if (part === 'vite build') {
        const bin = localBin('vite');
        if (!bin) { known = false; break; }
        steps.push({ command: bin, argv: ['build'] });
        continue;
      }
      known = false;
      break;
    }
    if (known && steps.length > 0) {
      return { steps, label: `${script} (direct bins)` };
    }
    if (kind === 'test' || scriptName === 'test') {
      if (/\bvitest\b/.test(script) && !/\bvitest\s+run\b/.test(script)) {
        const bin = localBin('vitest');
        if (bin) return { steps: [{ command: bin, argv: ['run', ...scriptExtraArgs(script, 'vitest')] }], label: 'vitest run (local bin)' };
        return refusal(startedAt, 'The test script uses vitest but no local vitest binary was found after install.', 'RUNNER_UNAVAILABLE');
      }
      if (/\bjest\b/.test(script)) {
        const bin = localBin('jest');
        if (bin) return { steps: [{ command: bin, argv: ['--ci', ...scriptExtraArgs(script, 'jest')] }], label: 'jest --ci (local bin)' };
        return refusal(startedAt, 'The test script uses jest but no local jest binary was found after install.', 'RUNNER_UNAVAILABLE');
      }
    }
  }
  return npmRun;
}

// One heavy verify job at a time on the 512MB worker (R04: no global
// semaphore is how two turns blow the cgroup). Queue is byte-budgeted
// (H3): retained payload bytes (queued + running) <= 64MB, checked
// BEFORE heavy validation so a BUSY rejection never pays base64-regex
// cost over ~43MB. Excess -> VerifyBusyError (distinct BUSY errorCode)
// -> API falls back to local instead of stacking children/payloads.
let queueDepth = 0;
let retainedPayloadBytes = 0;
let queueTail: Promise<void> = Promise.resolve();

/** Cheap retained-bytes estimate: base64 string lengths as held in
 * memory. Length reads only — no regex, no decode. */
function estimatePayloadBytes(rawJob: unknown): number {
  if (!isRecord(rawJob) || !Array.isArray(rawJob.files)) return 0;
  let total = 0;
  for (const entry of rawJob.files) {
    if (!isRecord(entry)) continue;
    if (typeof entry.contentB64 === 'string') total += entry.contentB64.length;
    if (typeof entry.path === 'string') total += entry.path.length;
    if (total > VERIFY_QUEUE_BYTE_BUDGET) break;
  }
  return total;
}

// H4 idempotency: jobId -> in-flight/finished promise, 10min TTL from
// settle. A retry with the same jobId returns the same execution's
// result; it never re-runs the script. BUSY/validation throws are NOT
// cached (the job never ran; a later retry may legitimately succeed).
const dedupe = new Map<string, { promise: Promise<VerifyResult>; expiresAt: number }>();
function pruneDedupe(): void {
  const now = Date.now();
  for (const [id, entry] of dedupe) {
    if (entry.expiresAt !== 0 && entry.expiresAt <= now) dedupe.delete(id);
  }
}

/**
 * Worker-side executor. Throws VerifyValidationError / VerifyBusyError
 * / VerifyAbortedError; every run outcome (including script failure,
 * timeout, install failure) is a returned VerifyResult. Tmp dir is
 * always removed. `signal` aborts a queued job before it runs and
 * kills a running job's process group (client-disconnect propagation).
 */
export function executeVerifyJob(
  rawJob: unknown,
  opts?: { signal?: AbortSignal },
): Promise<VerifyResult> {
  pruneDedupe();
  const rawJobId = isRecord(rawJob) && typeof rawJob.jobId === 'string' ? rawJob.jobId : null;
  if (rawJobId && /^[A-Za-z0-9-]{8,64}$/.test(rawJobId)) {
    const hit = dedupe.get(rawJobId);
    if (hit) return hit.promise;
  }
  // BUSY before heavy validation (H3).
  const payloadBytes = estimatePayloadBytes(rawJob);
  if (
    queueDepth >= VERIFY_MAX_QUEUE ||
    retainedPayloadBytes + payloadBytes > VERIFY_QUEUE_BYTE_BUDGET
  ) {
    return Promise.reject(new VerifyBusyError('verify worker busy (byte-budgeted queue full)'));
  }
  let job: Required<Pick<VerifyJob, 'kind' | 'files'>> & VerifyJob;
  try {
    job = validateVerifyJob(rawJob);
  } catch (err) {
    return Promise.reject(err instanceof Error ? err : new Error(String(err)));
  }
  // Reserve synchronously (no await since the BUSY check) so concurrent
  // callers cannot both pass the budget or both miss the dedupe map.
  queueDepth += 1;
  retainedPayloadBytes += payloadBytes;
  const promise = (async (): Promise<VerifyResult> => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const previous = queueTail;
    queueTail = previous.then(() => gate);
    try {
      await previous;
      if (opts?.signal?.aborted) throw new VerifyAbortedError('verify job aborted before start');
      return await executeVerifyJobInner(job, opts?.signal);
    } finally {
      queueDepth -= 1;
      retainedPayloadBytes -= payloadBytes;
      release();
    }
  })();
  if (job.jobId) {
    const entry = { promise, expiresAt: 0 };
    dedupe.set(job.jobId, entry);
    const settle = (): void => {
      entry.expiresAt = Date.now() + VERIFY_DEDUPE_TTL_MS;
      // Don't let a failed/aborted execution poison the key for 10min:
      // only finished results dedupe. (BUSY/validation never cached.)
      promise.then(
        () => undefined,
        () => { if (dedupe.get(job.jobId as string) === entry) dedupe.delete(job.jobId as string); },
      );
    };
    promise.then(settle, settle);
  }
  return promise;
}

async function executeVerifyJobInner(
  job: Required<Pick<VerifyJob, 'kind' | 'files'>> & VerifyJob,
  signal?: AbortSignal,
): Promise<VerifyResult> {
  const startedAt = Date.now();
  const timeoutMs = job.timeoutMs ?? DEFAULT_TIMEOUT_MS[job.kind];
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-verify-'));
  const envStubbed = job.files.some((f) => f.path === '.env');
  try {
    for (const file of job.files) {
      const dest = path.resolve(tmpDir, ...file.path.split('/'));
      // Belt-and-braces containment re-check on the resolved path.
      if (!dest.startsWith(tmpDir + path.sep)) {
        throw new VerifyValidationError(`path escapes tmp dir: ${file.path}`);
      }
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, Buffer.from(file.contentB64, 'base64'));
    }
    const env = scrubbedEnv(tmpDir);
    const pkg = readPkg(job.files);
    const scriptName = job.kind === 'script' ? (job.script as string) : job.kind;
    const scriptText = pkg?.scripts[scriptName] ?? '';

    if (job.kind === 'tsc') {
      const outside = tsconfigOutsideRefusal(job.files);
      if (outside) return refusal(startedAt, outside, 'TSCONFIG_OUTSIDE', { envStubbed });
      const deps = await ensureWorkerDeps(tmpDir, pkg, env, startedAt, job.kind, scriptText, signal);
      if (deps.error) return deps.error;
      const meta: ResultMeta = { deps: deps.provenance, envStubbed };
      // tsc bin from the per-job copy/install, never the shared tree.
      const tscBin = path.join(tmpDir, 'node_modules', '.bin', 'tsc');
      const hasTsConfig = job.files.some((f) => f.path === 'tsconfig.json');
      let argv: string[];
      if (hasTsConfig) {
        argv = ['--noEmit', '-p', 'tsconfig.json'];
      } else {
        const tsFiles = job.tsFiles && job.tsFiles.length > 0
          ? job.tsFiles
          : job.files.map((f) => f.path).filter((p) => /\.(?:ts|tsx|mts|cts)$/i.test(p));
        // Resolve-inside-tmp re-check + './' prefix: argv entries can
        // never be parsed as tsc flags (M3 defense in depth).
        for (const f of tsFiles) {
          const dest = path.resolve(tmpDir, ...f.split('/'));
          if (!dest.startsWith(tmpDir + path.sep)) {
            throw new VerifyValidationError(`tsFile escapes tmp dir: ${f}`);
          }
        }
        const hasJsx = tsFiles.some((f) => /\.(?:tsx|jsx)$/i.test(f));
        const argvBytes = tsFiles.reduce((sum, f) => sum + f.length + 3, 0);
        if (argvBytes <= 100_000) {
          argv = ['--noEmit', ...(hasJsx ? ['--jsx', 'react-jsx'] : []), ...tsFiles.map((f) => `./${f}`)];
        } else {
          // Same argv-bound escape as the local path: temp tsconfig.
          await fs.writeFile(
            path.join(tmpDir, 'tsconfig.verify.json'),
            JSON.stringify({
              compilerOptions: { noEmit: true, ...(hasJsx ? { jsx: 'react-jsx' } : {}) },
              files: tsFiles,
            }),
          );
          argv = ['--noEmit', '-p', 'tsconfig.verify.json'];
        }
      }
      const outcome = await runCommand(tscBin, argv, tmpDir, timeoutMs, env, signal);
      if (outcome.aborted) return resultFrom(outcome, startedAt, 'tsc --noEmit', 'ABORTED', meta);
      if (outcome.spawnError) {
        return resultFrom(outcome, startedAt, 'tsc --noEmit', 'RUNNER_UNAVAILABLE', meta);
      }
      return resultFrom(outcome, startedAt, 'tsc --noEmit', undefined, meta);
    }

    const deps = await ensureWorkerDeps(tmpDir, pkg, env, startedAt, job.kind, scriptText, signal);
    if (deps.error) return deps.error;
    const meta: ResultMeta = { deps: deps.provenance, envStubbed };
    const plan = planScriptRun(job.kind, scriptName, pkg, tmpDir, startedAt);
    if (!('steps' in plan)) return { ...plan, deps: deps.provenance, ...(envStubbed ? { envStubbed: true } : {}) };
    let combinedStdout = '';
    let combinedStderr = '';
    for (const step of plan.steps) {
      if (signal?.aborted) {
        return resultFrom(
          { exitCode: -1, stdout: combinedStdout, stderr: combinedStderr, timedOut: false, aborted: true },
          startedAt, plan.label, 'ABORTED', meta,
        );
      }
      const remaining = timeoutMs - (Date.now() - startedAt);
      if (remaining <= 0) {
        return resultFrom(
          { exitCode: -1, stdout: combinedStdout, stderr: combinedStderr, timedOut: true },
          startedAt,
          plan.label,
          undefined,
          meta,
        );
      }
      const outcome = await runCommand(step.command, step.argv, tmpDir, remaining, env, signal);
      combinedStdout += outcome.stdout;
      combinedStderr += outcome.stderr;
      if (outcome.aborted) {
        return resultFrom(
          { ...outcome, stdout: capOutput(combinedStdout), stderr: capOutput(combinedStderr) },
          startedAt, plan.label, 'ABORTED', meta,
        );
      }
      if (outcome.spawnError) {
        return resultFrom(
          { ...outcome, stdout: capOutput(combinedStdout), stderr: capOutput(combinedStderr) },
          startedAt,
          plan.label,
          'RUNNER_UNAVAILABLE',
          meta,
        );
      }
      if (outcome.exitCode !== 0 || outcome.timedOut) {
        return resultFrom(
          { ...outcome, stdout: capOutput(combinedStdout), stderr: capOutput(combinedStderr) },
          startedAt,
          plan.label,
          undefined,
          meta,
        );
      }
    }
    return resultFrom(
      { exitCode: 0, stdout: capOutput(combinedStdout), stderr: capOutput(combinedStderr), timedOut: false },
      startedAt,
      plan.label,
      undefined,
      meta,
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

// ===========================================================================
// API side
// ===========================================================================

const COLLECT_SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.next', '.cache', 'coverage']);

/**
 * Collect project files for the RPC, stat-first: walk + stat everything
 * (skipping node_modules/.git/dist, symlinks, and secret files per
 * isSecretFileName) and only read contents when the total fits the
 * budget. Returns null when over budget / over caps — caller falls
 * back to local.
 *
 * P13 .env stub: real .env* values never ship, but Vite builds read
 * import.meta.env / loadEnv at config time. When root .env* files are
 * excluded, a keys-only stub `.env` (KEY= empty) is synthesized from
 * their key NAMES so presence asserts pass without leaking values.
 */
export async function collectProjectFiles(
  projectDir: string,
  budgetBytes: number = VERIFY_MAX_TOTAL_BYTES,
  opts?: { onEnvStub?: (keyCount: number) => void },
): Promise<VerifyFilePayload[] | null> {
  const found: Array<{ rel: string; abs: string; size: number }> = [];
  const envStubKeys = new Set<string>();
  let total = 0;
  let entriesSeen = 0;
  const stack: Array<{ rel: string; depth: number }> = [{ rel: '', depth: 0 }];
  while (stack.length > 0) {
    const { rel: relDir, depth } = stack.pop() as { rel: string; depth: number };
    if (depth > 32) return null; // walk caps (M4): depth + entry count
    const absDir = relDir ? path.join(projectDir, ...relDir.split('/')) : projectDir;
    let entries;
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const entry of entries) {
      entriesSeen += 1;
      if (entriesSeen > 20_000) return null;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!COLLECT_SKIP_DIRS.has(entry.name)) stack.push({ rel, depth: depth + 1 });
        continue;
      }
      if (!entry.isFile()) continue;
      // Never ship secrets to the worker (M4 denylist).
      if (isSecretFileName(entry.name)) {
        // Root .env* (not .env.example): harvest key names for the stub.
        if (relDir === '' && /^\.env($|\.)/.test(entry.name)) {
          try {
            const text = await fs.readFile(path.join(projectDir, entry.name), 'utf8');
            for (const line of text.split(/\r?\n/)) {
              const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
              if (m) envStubKeys.add(m[1]);
            }
          } catch { /* stub is best-effort */ }
        }
        continue;
      }
      let size: number;
      try {
        size = (await fs.stat(path.join(projectDir, ...rel.split('/')))).size;
      } catch {
        continue;
      }
      total += size;
      if (total > budgetBytes) return null;
      found.push({ rel, abs: path.join(projectDir, ...rel.split('/')), size });
      if (found.length > VERIFY_MAX_FILES) return null;
    }
  }
  const files: VerifyFilePayload[] = [];
  let readTotal = 0;
  for (const f of found) {
    try {
      const content = await fs.readFile(f.abs);
      readTotal += content.length; // TOCTOU: re-check against budget
      if (readTotal > budgetBytes) return null;
      files.push({ path: f.rel, contentB64: content.toString('base64') });
    } catch {
      return null;
    }
  }
  if (envStubKeys.size > 0 && !files.some((f) => f.path === '.env')) {
    const stub = [...envStubKeys].sort().map((k) => `${k}=`).join('\n') + '\n';
    files.push({ path: '.env', contentB64: Buffer.from(stub, 'utf8').toString('base64') });
    opts?.onEnvStub?.(envStubKeys.size);
  }
  return files;
}

export interface RemoteVerifyOptions {
  workerUrl?: string;
  secret?: string;
  /** Wake-retry budget for health/502/503 (default 75s). Tests shrink it. */
  wakeBudgetMs?: number;
  log?: (message: string) => void;
  /** Caller abort: stops health retries and aborts the in-flight POST. */
  signal?: AbortSignal;
}

function workerConfig(
  opts?: RemoteVerifyOptions,
  log?: (message: string) => void,
): { base: string; secret: string } | null {
  const url = (opts?.workerUrl ?? process.env.WORKER_URL ?? '').trim();
  const secret = (opts?.secret ?? process.env.WORKER_SHARED_SECRET ?? '').trim();
  if (!url || !secret) return null;
  // P15: https + hostname allowlist (*.onrender.com or loopback),
  // no path/query/userinfo — a wrong WORKER_URL must never receive
  // the secret header or project files. Refusal is loud (once per
  // value) and falls back to local execution.
  const validated = validateWorkerUrl(url);
  if (!validated) {
    noteInvalidWorkerUrl(url, log ?? ((m: string) => console.warn(m)));
    return null;
  }
  return { base: validated.base, secret };
}

function combinedSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(Math.max(250, timeoutMs));
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

/** Fire-and-forget wake ping (intent-gated turn start). Never
 * throws. True only when health answers {role:"worker"} — a 200
 * from the wrong service is not a worker (P15 preflight), and the
 * secret is never sent here. Skips while the circuit is open so a
 * down worker is not woken just to fail again. */
export async function pingWorkerHealth(
  opts?: RemoteVerifyOptions & { timeoutMs?: number },
): Promise<boolean> {
  const cfg = workerConfig(opts, opts?.log);
  if (!cfg) return false;
  if (workerCircuitOpenMs(cfg.base) > 0) return false;
  const outcome = await probeWorkerHealth(cfg.base, {
    timeoutMs: opts?.timeoutMs ?? 10_000,
    signal: opts?.signal,
  });
  return outcome === 'worker';
}

const FALLBACK_ERROR_CODES = new Set(['INSTALL_FAILED', 'RUNNER_UNAVAILABLE', 'BUSY']);

/** Read a worker response body with a hard byte cap (M5): a buggy or
 * compromised worker cannot OOM the API box. Null when over cap. */
async function readCappedBody(res: Response, capBytes: number): Promise<string | null> {
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > capBytes) {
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
    if (total > capBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

/**
 * Remote-first verify. Returns the worker result, or null for ANY
 * failure (unconfigured, over budget, worker down after wake-retry,
 * auth/validation refusal, install failure, BUSY) — the caller then
 * runs the identical local path. Never throws into a turn; never logs
 * the secret.
 *
 * Retry discipline (H4): retries happen only BEFORE the job can have
 * been accepted — health-ping failures during wake, and 502/503
 * wake-class gateway responses (distinct from 503 {errorCode:'BUSY'},
 * which falls back immediately) inside the wake budget. Every POST
 * carries the same jobId idempotency key, and the worker dedupes it,
 * so even a wake-class retry that did reach the worker cannot
 * double-execute. 400/401/BUSY and post-POST network errors never
 * retry. Residual: an ambiguous post-POST network failure falls back
 * to local while the remote job may still run — dedupe makes a future
 * result-fetch retry safe, but it is not attempted here.
 */
export async function remoteVerify(
  job: { kind: VerifyKind; projectDir: string; script?: string; timeoutMs?: number; tsFiles?: string[] },
  opts?: RemoteVerifyOptions,
): Promise<VerifyResult | null> {
  const log = opts?.log ?? ((m: string) => console.warn(m));
  try {
    const cfg = workerConfig(opts, log);
    if (!cfg) return null;
    if (opts?.signal?.aborted) return null;
    // P15 circuit breaker: a worker that failed 3x consecutively is
    // skipped for the cooldown — local fallback immediately, loud,
    // no wake budget burned per verify.
    const circuitMs = workerCircuitOpenMs(cfg.base);
    if (circuitMs > 0) {
      log(`[worker-fallback] [verify-rpc] circuit open (${String(Math.ceil(circuitMs / 1000))}s left) — local fallback (${job.kind})`);
      return null;
    }
    let envStubKeys = 0;
    const files = await collectProjectFiles(job.projectDir, VERIFY_MAX_TOTAL_BYTES, {
      onEnvStub: (n) => { envStubKeys = n; },
    });
    if (files === null) {
      log(`[worker-fallback] [verify-rpc] project over payload budget/cap — local fallback (${job.kind})`);
      return null;
    }
    if (envStubKeys > 0) {
      log(`[verify-rpc] shipped keys-only stub .env (${String(envStubKeys)} keys, values withheld) (${job.kind})`);
    }
    const timeoutMs = job.timeoutMs ?? DEFAULT_TIMEOUT_MS[job.kind];
    const jobId = randomUUID();
    const body = JSON.stringify({
      jobId,
      kind: job.kind,
      files,
      ...(job.script ? { script: job.script } : {}),
      ...(job.tsFiles && job.tsFiles.length > 0 ? { tsFiles: job.tsFiles } : {}),
      timeoutMs,
    });
    const wakeBudgetMs = opts?.wakeBudgetMs ?? VERIFY_WAKE_BUDGET_MS;
    const startedAt = Date.now();
    const elapsed = (): number => Date.now() - startedAt;

    // Phase 1 (pre-POST): health-ping until the worker is awake or the
    // wake budget ends. The job has not been sent, so retrying here
    // can never double-execute. If health never answers, fall back
    // without POSTing (worker down / still waking past budget).
    let backoffMs = 2_000;
    for (;;) {
      if (opts?.signal?.aborted) return null;
      // P15 preflight: health must prove role=worker before the
      // secret-bearing POST below is ever sent to this base.
      const health = await probeWorkerHealth(cfg.base, {
        timeoutMs: Math.min(10_000, Math.max(250, wakeBudgetMs - elapsed())),
        signal: opts?.signal,
      });
      if (health === 'worker') break;
      if (health === 'not-worker') {
        // Something answered but it is not a worker (wrong
        // WORKER_URL service / old build): retrying cannot fix it
        // and the secret must not be sent there.
        log(`[worker-fallback] [verify-rpc] health preflight failed (not role=worker) — local fallback (${job.kind})`);
        recordWorkerFailure(cfg.base, 'health-not-worker', log);
        return null;
      }
      if (elapsed() >= wakeBudgetMs) {
        log(`[worker-fallback] [verify-rpc] worker health never answered in ${String(wakeBudgetMs)}ms — local fallback (${job.kind})`);
        recordWorkerFailure(cfg.base, 'health-unreachable', log);
        return null;
      }
      const waitMs = Math.min(backoffMs, wakeBudgetMs - elapsed());
      if (waitMs <= 0) {
        log(`[worker-fallback] [verify-rpc] wake budget exhausted — local fallback (${job.kind})`);
        recordWorkerFailure(cfg.base, 'wake-budget-exhausted', log);
        return null;
      }
      log(`[verify-rpc] worker waking (health), retry in ${String(waitMs)}ms (${job.kind})`);
      await abortableSleep(waitMs, opts?.signal);
      backoffMs = Math.min(backoffMs * 2, 30_000);
    }

    // Phase 2: POST. Retry only 502/503 wake-class (no BUSY code)
    // inside the wake budget, always with the same jobId.
    backoffMs = 2_000;
    for (;;) {
      if (opts?.signal?.aborted) return null;
      const attemptTimeoutMs = wakeBudgetMs + VERIFY_INSTALL_TIMEOUT_MS + timeoutMs + 15_000;
      let res: Response | null = null;
      let networkError = '';
      try {
        res = await fetch(`${cfg.base}/internal/verify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-worker-secret': cfg.secret },
          body,
          redirect: 'error', // secret header must never ride a redirect (M5)
          signal: combinedSignal(attemptTimeoutMs, opts?.signal),
        });
      } catch (err) {
        networkError = err instanceof Error ? err.message : String(err);
      }
      if (res && res.ok) {
        const text = await readCappedBody(res, VERIFY_RESPONSE_CAP_BYTES).catch(() => null);
        let parsed: unknown = null;
        try { parsed = text === null ? null : JSON.parse(text) as unknown; } catch { parsed = null; }
        if (
          isRecord(parsed) &&
          typeof parsed.exitCode === 'number' && Number.isFinite(parsed.exitCode) &&
          typeof parsed.stdout === 'string' &&
          typeof parsed.stderr === 'string'
        ) {
          const stdout = capOutput(parsed.stdout);
          const stderr = capOutput(parsed.stderr);
          const result: VerifyResult = {
            exitCode: Math.trunc(parsed.exitCode),
            stdout,
            stderr,
            stdoutCapped: stdout,
            stderrCapped: stderr,
            durationMs: typeof parsed.durationMs === 'number' && Number.isFinite(parsed.durationMs)
              ? Math.max(0, Math.trunc(parsed.durationMs))
              : elapsed(),
            ...(parsed.timedOut === true ? { timedOut: true } : {}),
            ...(typeof parsed.command === 'string' ? { command: parsed.command.slice(0, 512) } : {}),
            ...(typeof parsed.deps === 'string' ? { deps: parsed.deps.slice(0, 512) } : {}),
            ...(parsed.envStubbed === true ? { envStubbed: true } : {}),
            ...(typeof parsed.errorCode === 'string' ? { errorCode: parsed.errorCode.slice(0, 64) } : {}),
          };
          if (result.deps || result.envStubbed) {
            log(`[verify-rpc] deps=${result.deps ?? '?'}${result.envStubbed ? ' env=stub' : ''} (${job.kind})`);
          }
          // The worker served the job (even a refusal-shaped
          // result): circuit closes.
          recordWorkerSuccess(cfg.base);
          if (result.errorCode && FALLBACK_ERROR_CODES.has(result.errorCode)) {
            log(`[worker-fallback] [verify-rpc] worker ${result.errorCode} — local fallback (${job.kind})`);
            return null;
          }
          return result;
        }
        log(`[worker-fallback] [verify-rpc] malformed/oversized worker response — local fallback (${job.kind})`);
        recordWorkerFailure(cfg.base, 'malformed-response', log);
        return null;
      }
      const status = res?.status ?? 0;
      // BUSY is distinct from wake-503: body {errorCode:'BUSY'} (or a
      // bare 429) falls back immediately, never retries (H3/H4).
      let busy = status === 429;
      if (res && (status === 503 || status === 429)) {
        const text = await readCappedBody(res, 64 * 1024).catch(() => null);
        if (text && /"errorCode"\s*:\s*"BUSY"/.test(text)) busy = true;
      } else if (res) {
        await res.body?.cancel().catch(() => undefined);
      }
      if (busy) {
        // BUSY proves the worker is alive — no circuit failure.
        log(`[worker-fallback] [verify-rpc] worker BUSY — local fallback (${job.kind})`);
        return null;
      }
      const wakeClass = status === 502 || status === 503;
      if (!wakeClass || elapsed() >= wakeBudgetMs) {
        log(
          `[worker-fallback] [verify-rpc] worker unavailable (${networkError || `HTTP ${String(status)}`}) after ${String(elapsed())}ms — local fallback (${job.kind})`,
        );
        // 400/413/429 are job/payload refusals from a live worker;
        // auth/route/5xx/network failures feed the breaker.
        if (status !== 400 && status !== 413 && status !== 429) {
          recordWorkerFailure(cfg.base, networkError ? 'network-error' : `http-${String(status)}`, log);
        }
        return null;
      }
      const waitMs = Math.min(backoffMs, wakeBudgetMs - elapsed());
      if (waitMs <= 0) {
        log(`[worker-fallback] [verify-rpc] wake budget exhausted — local fallback (${job.kind})`);
        recordWorkerFailure(cfg.base, 'wake-budget-exhausted', log);
        return null;
      }
      log(`[verify-rpc] worker waking (HTTP ${String(status)}), retry same jobId in ${String(waitMs)}ms (${job.kind})`);
      await abortableSleep(waitMs, opts?.signal);
      backoffMs = Math.min(backoffMs * 2, 30_000);
    }
  } catch (err) {
    log(`[worker-fallback] [verify-rpc] unexpected failure (${err instanceof Error ? err.message : String(err)}) — local fallback (${job.kind})`);
    return null;
  }
}
