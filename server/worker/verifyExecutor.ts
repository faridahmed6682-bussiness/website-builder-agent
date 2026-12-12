// RAM two-service split, Wave 2 S06 — verify RPC executor.
//
// Self-contained on purpose: S05 owns server/worker/internalRoutes.ts with a
// registerVerifyHandler hook; this module has no imports from the agent
// code (no cycles, no heavy graph on the worker) so the coordinator can
// wire it as:
//   registerVerifyHandler(async (body) => executeVerifyJob(body))
// mapping VerifyValidationError -> 400, VerifyBusyError -> 503, and any
// other throw -> 500. The API side calls remoteVerify() from
// geminiService runTscNoEmit / runProjectScript (remote-first, identical
// result shape, local fallback on null).
//
// Contract (DESIGN-two-service.md):
//   POST /internal/verify  {kind, files:[{path,contentB64}], script?,
//                           timeoutMs?, tsFiles?}
//   -> {exitCode, stdout, stderr, stdoutCapped, stderrCapped,
//       durationMs, timedOut?, command?, errorCode?}
// Built artifacts (dist/) are NOT returned in v1: every caller
// (verifyProjectBuildAndTests, run_build/run_tests tools, compile/lint)
// consumes diagnostics only; preview serves from API-side disk.

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type VerifyKind = 'tsc' | 'build' | 'test' | 'script';

export interface VerifyFilePayload {
  path: string;
  contentB64: string;
}

export interface VerifyJob {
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
  // supplies node_modules itself (symlink or fresh install), and a
  // payload node_modules/.bin could shadow the real runner bins.
  if (segments[0] === 'node_modules' || segments[0] === '.git') {
    throw new VerifyValidationError(`payload path under ${segments[0]}/ rejected: ${p.slice(0, 80)}`);
  }
  return segments.join('/');
}

const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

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
  if (kind === 'script') {
    if (typeof job.script !== 'string' || !/^[A-Za-z0-9:_-]+$/.test(job.script)) {
      throw new VerifyValidationError(`invalid script name: ${String(job.script).slice(0, 40)}`);
    }
  }
  const seen = new Set<string>();
  let total = 0;
  const files: VerifyFilePayload[] = [];
  for (const entry of job.files) {
    if (!isRecord(entry)) throw new VerifyValidationError('file entry must be an object');
    const rel = validateVerifyPath(entry.path);
    if (seen.has(rel)) throw new VerifyValidationError(`duplicate file path: ${rel}`);
    seen.add(rel);
    const b64 = entry.contentB64;
    if (typeof b64 !== 'string' || b64.length % 4 !== 0 || !B64_RE.test(b64)) {
      throw new VerifyValidationError(`invalid base64 content for ${rel}`);
    }
    // Decoded size without decoding: 3 bytes per 4 chars minus padding.
    const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
    total += (b64.length / 4) * 3 - padding;
    if (total > VERIFY_MAX_TOTAL_BYTES) {
      throw new VerifyValidationError(`payload too large: > ${String(VERIFY_MAX_TOTAL_BYTES)} bytes decoded`);
    }
    files.push({ path: rel, contentB64: b64 });
  }
  const tsFiles: string[] = [];
  if (job.tsFiles !== undefined) {
    if (!Array.isArray(job.tsFiles) || job.tsFiles.length > VERIFY_MAX_FILES) {
      throw new VerifyValidationError('tsFiles must be an array within the file cap');
    }
    for (const f of job.tsFiles) tsFiles.push(validateVerifyPath(f));
  }
  const timeoutMs =
    typeof job.timeoutMs === 'number' && Number.isFinite(job.timeoutMs)
      ? Math.min(300_000, Math.max(1_000, Math.floor(job.timeoutMs)))
      : DEFAULT_TIMEOUT_MS[kind];
  return {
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
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ', 'SystemRoot', 'windir']) {
    const v = process.env[key];
    if (v) env[key] = v;
  }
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
): Promise<RunOutcome> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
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
    const finish = (outcome: RunOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...outcome, stdout: capOutput(outcome.stdout), stderr: capOutput(outcome.stderr) });
    };
    child.on('error', (err) => {
      finish({ exitCode: -1, stdout, stderr: stderr || err.message, timedOut, spawnError: err.message });
    });
    child.on('close', (code) => {
      finish({ exitCode: timedOut ? -1 : (code ?? -1), stdout, stderr, timedOut });
    });
  });
}

function resultFrom(outcome: RunOutcome, startedAt: number, command: string, errorCode?: string): VerifyResult {
  return {
    exitCode: outcome.exitCode,
    stdout: outcome.stdout,
    stderr: outcome.stderr,
    stdoutCapped: outcome.stdout,
    stderrCapped: outcome.stderr,
    durationMs: Date.now() - startedAt,
    ...(outcome.timedOut ? { timedOut: true } : {}),
    command,
    ...(errorCode ? { errorCode } : {}),
  };
}

function refusal(startedAt: number, message: string, errorCode: string): VerifyResult {
  return {
    exitCode: -1,
    stdout: '',
    stderr: message,
    stdoutCapped: '',
    stderrCapped: message,
    durationMs: Date.now() - startedAt,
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
      if (opts && check(opts.paths)) return `${f.path}: "paths" points outside the project — refused`;
    } else if (/"(?:extends|files|include|references)"\s*:\s*(?:\[[^\]]*)?"[^"]*(?:\.\.\/|\/)/.test(text)) {
      return `${f.path}: config points outside the project — refused`;
    }
  }
  return null;
}

interface PkgInfo {
  scripts: Record<string, string>;
  declared: string[];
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
    for (const section of ['dependencies', 'devDependencies']) {
      if (isRecord(parsed[section])) declared.push(...Object.keys(parsed[section]));
    }
    return {
      scripts,
      declared,
      devDeps: isRecord(parsed.devDependencies) ? parsed.devDependencies : {},
    };
  } catch {
    return null;
  }
}

/**
 * Make dependencies available in the tmp project, mirroring the local
 * path (ensureDepsInstalled): symlink the worker's node_modules when it
 * already covers every declared dependency (the common scaffold shape —
 * react/vite/tailwind/lucide are in the repo install), otherwise run a
 * real `npm install --ignore-scripts` in the tmp dir. Returns an error
 * result on install failure (API falls back to local), else null.
 */
async function ensureWorkerDeps(
  tmpDir: string,
  pkg: PkgInfo | null,
  env: Record<string, string>,
  startedAt: number,
): Promise<VerifyResult | null> {
  const workerNM = findWorkerNodeModules();
  const declared = pkg?.declared ?? [];
  const covered = workerNM !== null && declared.every((name) => {
    try {
      return fsSync.statSync(path.join(workerNM, ...name.split('/'))).isDirectory();
    } catch {
      return false;
    }
  });
  if (covered && workerNM) {
    await fs.symlink(workerNM, path.join(tmpDir, 'node_modules'), 'junction');
    return null;
  }
  if (declared.length === 0) {
    // Nothing declared: still link the worker install so tsc/vite bins
    // and @types resolve the way upward resolution does locally.
    if (workerNM) await fs.symlink(workerNM, path.join(tmpDir, 'node_modules'), 'junction');
    return null;
  }
  const install = await runCommand(
    'npm',
    ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--prefix', tmpDir],
    tmpDir,
    VERIFY_INSTALL_TIMEOUT_MS,
    env,
  );
  if (install.exitCode !== 0) {
    return resultFrom(
      { ...install, exitCode: -1 },
      startedAt,
      'npm install --ignore-scripts',
      'INSTALL_FAILED',
    );
  }
  return null;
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
// semaphore is how two turns blow the cgroup). Excess queue -> BUSY ->
// API falls back to local instead of stacking children.
let queueDepth = 0;
let queueTail: Promise<void> = Promise.resolve();

/**
 * Worker-side executor. Throws VerifyValidationError / VerifyBusyError;
 * every run outcome (including script failure, timeout, install
 * failure) is a returned VerifyResult. Tmp dir is always removed.
 */
export async function executeVerifyJob(rawJob: unknown): Promise<VerifyResult> {
  const job = validateVerifyJob(rawJob);
  if (queueDepth >= VERIFY_MAX_QUEUE) {
    throw new VerifyBusyError('verify worker queue full');
  }
  queueDepth += 1;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const previous = queueTail;
  queueTail = previous.then(() => gate);
  await previous;
  try {
    return await executeVerifyJobInner(job);
  } finally {
    queueDepth -= 1;
    release();
  }
}

async function executeVerifyJobInner(
  job: Required<Pick<VerifyJob, 'kind' | 'files'>> & VerifyJob,
): Promise<VerifyResult> {
  const startedAt = Date.now();
  const timeoutMs = job.timeoutMs ?? DEFAULT_TIMEOUT_MS[job.kind];
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nexus-verify-'));
  try {
    for (const file of job.files) {
      const dest = path.join(tmpDir, ...file.path.split('/'));
      // Belt-and-braces containment re-check on the resolved path.
      if (!dest.startsWith(tmpDir + path.sep)) {
        throw new VerifyValidationError(`path escapes tmp dir: ${file.path}`);
      }
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, Buffer.from(file.contentB64, 'base64'));
    }
    const env = scrubbedEnv(tmpDir);
    const pkg = readPkg(job.files);

    if (job.kind === 'tsc') {
      const outside = tsconfigOutsideRefusal(job.files);
      if (outside) return refusal(startedAt, outside, 'TSCONFIG_OUTSIDE');
      const depError = await ensureWorkerDeps(tmpDir, pkg, env, startedAt);
      if (depError) return depError;
      const workerNM = findWorkerNodeModules();
      const tscBin = workerNM ? path.join(workerNM, '.bin', 'tsc') : path.join(tmpDir, 'node_modules', '.bin', 'tsc');
      const hasTsConfig = job.files.some((f) => f.path === 'tsconfig.json');
      let argv: string[];
      if (hasTsConfig) {
        argv = ['--noEmit', '-p', 'tsconfig.json'];
      } else {
        const tsFiles = job.tsFiles && job.tsFiles.length > 0
          ? job.tsFiles
          : job.files.map((f) => f.path).filter((p) => /\.(?:ts|tsx|mts|cts)$/i.test(p));
        const hasJsx = tsFiles.some((f) => /\.(?:tsx|jsx)$/i.test(f));
        const argvBytes = tsFiles.reduce((sum, f) => sum + f.length + 1, 0);
        if (argvBytes <= 100_000) {
          argv = ['--noEmit', ...(hasJsx ? ['--jsx', 'react-jsx'] : []), ...tsFiles];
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
      const outcome = await runCommand(tscBin, argv, tmpDir, timeoutMs, env);
      if (outcome.spawnError) {
        return resultFrom(outcome, startedAt, 'tsc --noEmit', 'RUNNER_UNAVAILABLE');
      }
      return resultFrom(outcome, startedAt, 'tsc --noEmit');
    }

    const scriptName = job.kind === 'script' ? (job.script as string) : job.kind;
    const depError = await ensureWorkerDeps(tmpDir, pkg, env, startedAt);
    if (depError) return depError;
    const plan = planScriptRun(job.kind, scriptName, pkg, tmpDir, startedAt);
    if (!('steps' in plan)) return plan;
    let combinedStdout = '';
    let combinedStderr = '';
    for (const step of plan.steps) {
      const remaining = timeoutMs - (Date.now() - startedAt);
      if (remaining <= 0) {
        return resultFrom(
          { exitCode: -1, stdout: combinedStdout, stderr: combinedStderr, timedOut: true },
          startedAt,
          plan.label,
        );
      }
      const outcome = await runCommand(step.command, step.argv, tmpDir, remaining, env);
      combinedStdout += outcome.stdout;
      combinedStderr += outcome.stderr;
      if (outcome.spawnError) {
        return resultFrom(
          { ...outcome, stdout: capOutput(combinedStdout), stderr: capOutput(combinedStderr) },
          startedAt,
          plan.label,
          'RUNNER_UNAVAILABLE',
        );
      }
      if (outcome.exitCode !== 0 || outcome.timedOut) {
        return resultFrom(
          { ...outcome, stdout: capOutput(combinedStdout), stderr: capOutput(combinedStderr) },
          startedAt,
          plan.label,
        );
      }
    }
    return resultFrom(
      { exitCode: 0, stdout: capOutput(combinedStdout), stderr: capOutput(combinedStderr), timedOut: false },
      startedAt,
      plan.label,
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
 * (skipping node_modules/.git/dist, symlinks, and .env* secrets) and
 * only read contents when the total fits the budget. Returns null when
 * over budget / over the file cap — caller falls back to local.
 */
export async function collectProjectFiles(
  projectDir: string,
  budgetBytes: number = VERIFY_MAX_TOTAL_BYTES,
): Promise<VerifyFilePayload[] | null> {
  const found: Array<{ rel: string; abs: string; size: number }> = [];
  let total = 0;
  const stack: string[] = [''];
  while (stack.length > 0) {
    const relDir = stack.pop() as string;
    const absDir = relDir ? path.join(projectDir, ...relDir.split('/')) : projectDir;
    let entries;
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!COLLECT_SKIP_DIRS.has(entry.name)) stack.push(rel);
        continue;
      }
      if (!entry.isFile()) continue;
      // Never ship secrets to the worker; .env.example is documentation.
      if (/^\.env($|\.)/.test(entry.name) && entry.name !== '.env.example') continue;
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
  for (const f of found) {
    try {
      const content = await fs.readFile(f.abs);
      files.push({ path: f.rel, contentB64: content.toString('base64') });
    } catch {
      return null;
    }
  }
  return files;
}

export interface RemoteVerifyOptions {
  workerUrl?: string;
  secret?: string;
  /** Wake-retry budget for network/502/503 (default 75s). Tests shrink it. */
  wakeBudgetMs?: number;
  log?: (message: string) => void;
}

function workerConfig(opts?: RemoteVerifyOptions): { base: string; secret: string } | null {
  const url = (opts?.workerUrl ?? process.env.WORKER_URL ?? '').trim();
  const secret = (opts?.secret ?? process.env.WORKER_SHARED_SECRET ?? '').trim();
  if (!url || !secret) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return { base: url.replace(/\/+$/, ''), secret };
  } catch {
    return null;
  }
}

/** Fire-and-forget wake ping (turn start). Never throws. */
export async function pingWorkerHealth(
  opts?: RemoteVerifyOptions & { timeoutMs?: number },
): Promise<boolean> {
  const cfg = workerConfig(opts);
  if (!cfg) return false;
  try {
    const res = await fetch(`${cfg.base}/internal/health`, {
      signal: AbortSignal.timeout(Math.max(250, opts?.timeoutMs ?? 10_000)),
    });
    return res.ok;
  } catch {
    return false;
  }
}

const FALLBACK_ERROR_CODES = new Set(['INSTALL_FAILED', 'RUNNER_UNAVAILABLE', 'BUSY']);

/**
 * Remote-first verify. Returns the worker result, or null for ANY
 * failure (unconfigured, over budget, worker down after wake-retry,
 * auth/validation refusal, install failure) — the caller then runs the
 * identical local path. Never throws into a turn; never logs the secret.
 */
export async function remoteVerify(
  job: { kind: VerifyKind; projectDir: string; script?: string; timeoutMs?: number; tsFiles?: string[] },
  opts?: RemoteVerifyOptions,
): Promise<VerifyResult | null> {
  const log = opts?.log ?? ((m: string) => console.warn(m));
  try {
    const cfg = workerConfig(opts);
    if (!cfg) return null;
    const files = await collectProjectFiles(job.projectDir);
    if (files === null) {
      log(`[verify-rpc] project over payload budget/cap — local fallback (${job.kind})`);
      return null;
    }
    const timeoutMs = job.timeoutMs ?? DEFAULT_TIMEOUT_MS[job.kind];
    const body = JSON.stringify({
      kind: job.kind,
      files,
      ...(job.script ? { script: job.script } : {}),
      ...(job.tsFiles && job.tsFiles.length > 0 ? { tsFiles: job.tsFiles } : {}),
      timeoutMs,
    });
    const wakeBudgetMs = opts?.wakeBudgetMs ?? VERIFY_WAKE_BUDGET_MS;
    const startedAt = Date.now();
    // Health ping first: starts the Render wake clock before the POST.
    // Bounded by the wake budget so a dead worker cannot eat it twice.
    await pingWorkerHealth({
      ...opts, workerUrl: cfg.base, secret: cfg.secret,
      timeoutMs: Math.min(10_000, wakeBudgetMs),
    }).catch(() => false);
    let backoffMs = 2_000;
    for (;;) {
      const elapsed = Date.now() - startedAt;
      // One attempt may legitimately take wake + install + job time.
      const attemptTimeoutMs = wakeBudgetMs + VERIFY_INSTALL_TIMEOUT_MS + timeoutMs + 15_000;
      let res: Response | null = null;
      let networkError = '';
      try {
        res = await fetch(`${cfg.base}/internal/verify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-worker-secret': cfg.secret },
          body,
          signal: AbortSignal.timeout(attemptTimeoutMs),
        });
      } catch (err) {
        networkError = err instanceof Error ? err.message : String(err);
      }
      if (res && res.ok) {
        const parsed = (await res.json().catch(() => null)) as unknown;
        if (
          isRecord(parsed) &&
          typeof parsed.exitCode === 'number' &&
          typeof parsed.stdout === 'string' &&
          typeof parsed.stderr === 'string'
        ) {
          const result: VerifyResult = {
            exitCode: parsed.exitCode,
            stdout: parsed.stdout,
            stderr: parsed.stderr,
            stdoutCapped: parsed.stdout,
            stderrCapped: parsed.stderr,
            durationMs: typeof parsed.durationMs === 'number' ? parsed.durationMs : Date.now() - startedAt,
            ...(parsed.timedOut === true ? { timedOut: true } : {}),
            ...(typeof parsed.command === 'string' ? { command: parsed.command } : {}),
            ...(typeof parsed.errorCode === 'string' ? { errorCode: parsed.errorCode } : {}),
          };
          if (result.errorCode && FALLBACK_ERROR_CODES.has(result.errorCode)) {
            log(`[verify-rpc] worker ${result.errorCode} — local fallback (${job.kind})`);
            return null;
          }
          return result;
        }
        log(`[verify-rpc] malformed worker response — local fallback (${job.kind})`);
        return null;
      }
      const status = res?.status ?? 0;
      const retryable = networkError !== '' || status === 502 || status === 503 || status === 504;
      // Retry only inside the wake window: a failure after the job has
      // plausibly run must not double-execute it — fall back instead.
      if (!retryable || elapsed >= wakeBudgetMs) {
        log(
          `[verify-rpc] worker unavailable (${networkError || `HTTP ${String(status)}`}) after ${String(elapsed)}ms — local fallback (${job.kind})`,
        );
        return null;
      }
      const waitMs = Math.min(backoffMs, wakeBudgetMs - elapsed);
      if (waitMs <= 0) {
        log(`[verify-rpc] wake budget exhausted — local fallback (${job.kind})`);
        return null;
      }
      log(`[verify-rpc] worker waking (${networkError || `HTTP ${String(status)}`}), retry in ${String(waitMs)}ms (${job.kind})`);
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      backoffMs = Math.min(backoffMs * 2, 30_000);
      // Re-ping health between attempts to keep the wake progressing.
      await pingWorkerHealth({
        ...opts, workerUrl: cfg.base, secret: cfg.secret,
        timeoutMs: Math.max(250, Math.min(10_000, wakeBudgetMs - (Date.now() - startedAt))),
      }).catch(() => false);
    }
  } catch (err) {
    log(`[verify-rpc] unexpected failure (${err instanceof Error ? err.message : String(err)}) — local fallback (${job.kind})`);
    return null;
  }
}
